import { createHash, randomUUID } from 'node:crypto';
import { CACHE_LIMIT_RANGES } from './report-cache-policy.mjs';
import {
  VERIFIED_CHECK, VERIFIED_GET, VERIFIED_HOUR, VERIFIED_MAX_PASSES, VERIFIED_PUT, VERIFIED_RESULT, VERIFIED_STATS, VERIFIED_VERSION,
  verifiedKeys, verifiedLimits
} from './report-source-redis-v2.mjs';

const MAX_ENTRY_BYTES = 8 * 1024 * 1024;
const MAX_NAMESPACE_BYTES = 64 * 1024 * 1024;
const MAX_ENTRIES = 1024;
const PUT_RESULTS = new Set(['stored', 'entry_too_large', 'capacity', 'superseded', 'expired']);
const VERIFIED_PUT_RESULTS = new Set(['stored', 'entry_too_large', 'capacity_bytes', 'capacity_entries',
  'version_capacity', 'superseded', 'expired', 'policy_changed']);
const VERIFIED_STATS_FIELDS = ['bytes', 'entries', 'versions', 'evictions', 'writeFailures', 'hits', 'misses',
  'resultHits', 'resultMisses'];
const SOURCE_VERSION = /^[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;

const REDIS_TIME = `
  local time = redis.call('TIME')
  local now = time[1] * 1000 + math.floor(time[2] / 1000)
`;

// Keep version and freshness in bounded metadata so a version check never loads rows.
const READ_SOURCE_STATE = `
  local function readState(key, id, now)
    local dataField, metaField = 'd:' .. id, 'm:' .. id
    local expiry = redis.call('HPEXPIRETIME', key, 'FIELDS', 2, dataField, metaField)
    local retainUntil = expiry[1]
    if not retainUntil or retainUntil <= now or retainUntil ~= expiry[2] then return nil end
    local meta = redis.call('HGET', key, metaField)
    if not meta then return nil end
    local start, fresh, cap, version = string.match(meta, '^(%d+):(%d+):(%d+):([%x%-]+)$')
    local freshUntil, retentionCap = tonumber(fresh), tonumber(cap)
    if version and (freshUntil > retainUntil or retainUntil > retentionCap) then return nil end
    if not version and not tonumber(meta) then return nil end
    return retainUntil, version, freshUntil, retentionCap, dataField, metaField, tonumber(start)
  end
`;

const GET_SOURCE = `${READ_SOURCE_STATE}${REDIS_TIME}
  local key = KEYS[1]
  local retainUntil, version, freshUntil, retentionCap, dataField, metaField, startedAt = readState(key, ARGV[1], now)
  if not retainUntil then return nil end
  if ARGV[3] and ARGV[3] ~= '' and version ~= ARGV[3] then return nil end
  if ARGV[4] and (not startedAt or startedAt < tonumber(ARGV[4])) then return nil end
  if not version then
    return redis.call('HGET', key, dataField)
  end
  if freshUntil <= now then return nil end

  local retainForMs = tonumber(ARGV[2])
  if retainForMs then
    local target = math.max(retainUntil, math.min(retentionCap, now + retainForMs))
    if target > retainUntil then
      local targetArg = string.format('%.0f', target)
      local keyExpiry = redis.call('PEXPIRETIME', key)
      local changed = redis.call('HPEXPIREAT', key, targetArg, 'FIELDS', 2, dataField, metaField)
      if changed[1] ~= 1 or changed[2] ~= 1 then
        return redis.error_reply('ERR Report source field expiration was not extended')
      end
      if keyExpiry < target then redis.call('PEXPIREAT', key, targetArg) end
      retainUntil = target
    end
  end
  return {redis.call('HGET', key, dataField), retainUntil}
`;

const GET_SOURCE_VERSION = `${READ_SOURCE_STATE}${REDIS_TIME}
  local _, version, freshUntil, _, _, _, startedAt = readState(KEYS[1], ARGV[1], now)
  if not version or freshUntil <= now then return nil end
  if ARGV[2] and startedAt < tonumber(ARGV[2]) then return nil end
  return version
`;

export const REPORT_SOURCE_VERSION_PREDICATE = `${READ_SOURCE_STATE}
  local function sourceVersionsCurrent(key, firstArg, now)
    for i = firstArg, #ARGV, 2 do
      local _, version, freshUntil = readState(key, ARGV[i], now)
      if version ~= ARGV[i + 1] or freshUntil <= now then return false end
    end
    return true
  end
`;

const CHECK_SOURCE_VERSIONS = `${REPORT_SOURCE_VERSION_PREDICATE}${REDIS_TIME}
  return sourceVersionsCurrent(KEYS[1], 1, now) and 1 or 0
`;

export function reportSnapshotCommitScript(checkSources) {
  return `
    ${checkSources ? REPORT_SOURCE_VERSION_PREDICATE : ''}
    local state = redis.call('GET', KEYS[1])
    local current = redis.call('GET', KEYS[2])
    local matches = (state or '') == ARGV[1]
      and ((ARGV[5] == 'missing' and not current) or (ARGV[5] == 'value' and current == ARGV[6]))
    ${REDIS_TIME}
    if now >= tonumber(ARGV[4]) then return -1 end
    if not matches then return 0 end
    ${checkSources ? `
    local checked, sourcesCurrent = pcall(sourceVersionsCurrent, KEYS[4], 8, now)
    if not checked then
      local failure = tostring(sourcesCurrent)
      if string.find(failure, 'NOPERM', 1, true) or string.find(failure, 'ACL failure', 1, true) then return -4 end
      return -3
    end
    local checkedAt = redis.call('TIME')
    if checkedAt[1] * 1000 + math.floor(checkedAt[2] / 1000) >= tonumber(ARGV[4]) then return -1 end
    if not sourcesCurrent then return -2 end
    ` : ''}
    redis.call('SADD', KEYS[3], ARGV[3])
    redis.call('SET', KEYS[2], ARGV[2])
    if not state then redis.call('SET', KEYS[1], ARGV[7]) end
    return 1
  `;
}

const RELEASE_SOURCE_LEASE = `
  if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
  return redis.call('DEL', KEYS[1])
`;

// One hash keeps quota and data together under Redis key eviction. The scan reads
// only field names and small metadata values, not the stored report sources.
const PUT_SOURCE = `${REDIS_TIME}
  local key = KEYS[1]
  local dataField, metaField = 'd:' .. ARGV[1], 'm:' .. ARGV[1]
  local startedAt, freshUntil = tonumber(ARGV[2]), tonumber(ARGV[3])
  local retainArg, metadata = ARGV[5] or ARGV[3], ARGV[6] or ARGV[2]
  local retainUntil = tonumber(retainArg)
  local payload = ARGV[4]
  if KEYS[2] and redis.call('GET', KEYS[2]) ~= ARGV[7] then return 'superseded' end
  -- A completed verified read supersedes the previous UUID even if the
  -- replacement cannot be retained. Only the current lease holder can retire it.
  local function notStored(reason)
    if KEYS[2] and ARGV[8] == 'ordered' then redis.call('HDEL', key, dataField, metaField) end
    return reason
  end
  if payload == '' or #payload > ${MAX_ENTRY_BYTES} then return notStored('entry_too_large') end
  if freshUntil <= now then return notStored('expired') end

  -- Probe with a field that is never stored, before HSET can leave unexpiring data.
  local probe = redis.pcall('HPEXPIREAT', key, retainArg, 'FIELDS', 1, 'source-expiry-probe')
  if probe.err then return redis.error_reply('ERR Report source requires HPEXPIREAT (Redis 7.4+)') end

  local fields = redis.call('HKEYS', key)
  local present, retired = {}, {}
  for _, field in ipairs(fields) do present[field] = true end
  local count, bytes, lastExpiry = 1, #payload, retainUntil
  local superseded = false
  for _, field in ipairs(fields) do
    local kind, id = string.sub(field, 1, 2), string.sub(field, 3)
    if kind == 'd:' then
      local meta = 'm:' .. id
      local expiry = redis.call('HPEXPIRETIME', key, 'FIELDS', 2, field, meta)
      if not expiry[1] or expiry[1] <= now or expiry[1] ~= expiry[2] then
        retired[#retired + 1] = field
        retired[#retired + 1] = meta
      elseif field == dataField then
        local prior = redis.call('HGET', key, meta)
        local priorStartedAt = tonumber(prior) or tonumber(string.match(prior, '^(%d+):'))
        superseded = ARGV[8] ~= 'ordered' and priorStartedAt and priorStartedAt >= startedAt
      else
        count = count + 1
        bytes = bytes + redis.call('HSTRLEN', key, field)
        lastExpiry = math.max(lastExpiry, expiry[1])
      end
    elseif kind == 'm:' and not present['d:' .. id] then
      retired[#retired + 1] = field
    end
  end
  if #retired > 0 then redis.call('HDEL', key, unpack(retired)) end
  if superseded then return 'superseded' end
  if count > ${MAX_ENTRIES} or bytes > ${MAX_NAMESPACE_BYTES} then return notStored('capacity') end

  redis.call('HSET', key, metaField, metadata, dataField, payload)
  local expiry = redis.pcall('HPEXPIREAT', key, retainArg, 'FIELDS', 2, dataField, metaField)
  if expiry[1] ~= 1 or expiry[2] ~= 1 then
    redis.call('HDEL', key, dataField, metaField)
    if expiry[1] == 2 and expiry[2] == 2 then return 'expired' end
    return redis.error_reply('ERR Report source field expiration was not set')
  end
  -- Keep the hash eligible for volatile eviction policies as well.
  redis.call('PEXPIREAT', key, string.format('%.0f', lastExpiry))
  return 'stored'
`;

function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

function isTimestamp(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function isSourceVersion(value) {
  return typeof value === 'string' && SOURCE_VERSION.test(value);
}

function verifiedV2(namespace) {
  return namespace?.version === 'v2';
}

function sourceHash(namespace) {
  // Plain prefixes used by snapshot checks always address v1, regardless of their text.
  const { name, version } = typeof namespace === 'string' ? { name: namespace, version: 'v1' } : namespace ?? {};
  if (!isNonEmptyString(name)) throw new TypeError('Report source namespace must be a non-empty string.');
  if (version !== 'v1' && version !== 'v2') throw new TypeError('Invalid report source namespace version.');
  return `${name}:source-${version}:{${digest(name)}}`;
}

function sourceAddress(namespace, key) {
  if (!isNonEmptyString(key)) throw new TypeError('Report source key must be a non-empty string.');
  return [sourceHash(namespace), digest(key)];
}

export async function getReportSource(redisCommand, namespace, key, { retainForMs, expectedVersion, startedAfter } = {}) {
  const [hash, id] = sourceAddress(namespace, key);
  if (retainForMs !== undefined && !isTimestamp(retainForMs)) {
    throw new TypeError('Report source retention duration must be a non-negative integer in milliseconds.');
  }
  if (expectedVersion !== undefined && !isSourceVersion(expectedVersion)) throw new TypeError('Report source version must be a UUID.');
  if (startedAfter !== undefined && !isTimestamp(startedAfter)) throw new TypeError('Invalid report source start boundary.');
  const verified = verifiedV2(namespace);
  const keys = verified ? verifiedKeys(hash) : [hash];
  const args = ['EVAL', verified ? VERIFIED_GET : GET_SOURCE, keys.length, ...keys, id];
  if (verified || retainForMs !== undefined || expectedVersion !== undefined || startedAfter !== undefined) args.push(retainForMs ?? '');
  if (verified || expectedVersion !== undefined || startedAfter !== undefined) args.push(expectedVersion ?? '');
  if (verified || startedAfter !== undefined) args.push(startedAfter ?? '');
  const reply = await redisCommand(args);
  if (reply === null) return null;
  const payload = Array.isArray(reply) ? reply[0] : reply;
  if (typeof payload === 'string') {
    try {
      const entry = JSON.parse(payload);
      if (isTimestamp(entry?.startedAt) && isTimestamp(entry.expiresAt)) {
        if (typeof reply === 'string' && !verified) return entry;
        const retainUntil = reply[1];
        if (reply.length === 2 && entry.freshUntil === entry.expiresAt && isSourceVersion(entry.version) &&
            isTimestamp(entry.retentionCap) && isTimestamp(retainUntil) &&
            entry.freshUntil <= retainUntil && retainUntil <= entry.retentionCap) {
          if (verified) {
            if (expectedVersion && expectedVersion !== entry.version) return null;
            return { ...entry, freshUntil: retainUntil, expiresAt: retainUntil, retainUntil };
          }
          return { ...entry, retainUntil };
        }
      }
    } catch {
      // A JSON parse error can contain fragments of the cached source.
    }
  }
  throw new Error('Invalid Redis report source entry.');
}

async function putVerifiedSource(redisCommand, hash, id, record, freshUntil, retention) {
  const { versionUntil, version = randomUUID(), leaseToken, limits, retainUntil = freshUntil } = retention ?? {};
  const [maxBytes, maxEntries, maxEntry] = verifiedLimits(limits);
  if (retainUntil !== freshUntil || !isTimestamp(versionUntil) || versionUntil < freshUntil) {
    throw new TypeError('Verified source requires freshUntil = retainUntil <= versionUntil.');
  }
  if (!isSourceVersion(version)) throw new TypeError('Report source version must be a UUID.');
  if (leaseToken !== undefined && !isNonEmptyString(leaseToken)) throw new TypeError('Report source lease requires a token.');
  if (record.readOrder !== undefined && (!Number.isSafeInteger(record.readOrder) || record.readOrder <= 0)) {
    throw new TypeError('Invalid verified source read order.');
  }
  Object.assign(record, { version, freshUntil, retentionCap: versionUntil });
  delete record.retainUntil;
  // VERIFIED_GET compares this exact prefix with the registry before extending the TTL.
  const payload = JSON.stringify({ version, ...record });
  const size = Buffer.byteLength(payload);
  const keys = verifiedKeys(hash, sourceLeaseKey(hash, id));
  const { policyKey, policyRevision } = retention;
  if (policyKey !== undefined) {
    if (!isNonEmptyString(policyKey)) throw new TypeError('Invalid verified cache policy fence.');
    keys.push(policyKey);
  }
  // A metadata-only write still fences the previous UUID under the same lease.
  const args = ['EVAL', VERIFIED_PUT, keys.length, ...keys, id, record.startedAt,
    freshUntil, versionUntil, version, leaseToken ?? '', record.readOrder ?? 0, maxBytes, maxEntries,
    maxEntry, size, size > Math.min(maxBytes, maxEntry) ? '' : payload];
  if (policyKey !== undefined) args.push(String(policyRevision ?? ''));
  let reply;
  for (let pass = 0; pass < VERIFIED_MAX_PASSES; pass++) {
    reply = await redisCommand(args);
    if (!Array.isArray(reply) || reply[0] !== 'more') break;
    if (!isTimestamp(reply[1])) throw new Error('Invalid Redis verified maintenance result.');
    if (reply[1]) retention.onEvict?.(reply[1]);
    if (pass + 1 === VERIFIED_MAX_PASSES) throw new Error('Redis verified cache maintenance did not converge.');
  }
  const [reason, evictions = 0, limit, observed, unit] = Array.isArray(reply) ? reply : [reply];
  if (!VERIFIED_PUT_RESULTS.has(reason) || !isTimestamp(evictions) ||
      (limit !== undefined && (!isTimestamp(limit) || !isTimestamp(observed) ||
        !['bytes', 'entries', 'versions', 'ms'].includes(unit)))) {
    throw new Error('Invalid Redis verified source write result.');
  }
  if (evictions) retention.onEvict?.(evictions);
  if (limit !== undefined) retention.onDecision?.({ reason, limit, observed, unit });
  return reason;
}

const WRITE_REASONS = new Set(['capacity_entries', 'capacity_bytes', 'entry_too_large', 'version_capacity',
  'version_unconfirmed', 'policy_changed', 'source_reference_limit', 'result_too_large', 'expired', 'redis_unavailable', 'unavailable']);

function validTemplateLabel(value) {
  return isNonEmptyString(value) && value.length <= 256 && !/\p{Cc}/u.test(value);
}

export async function countVerifiedResult(redisCommand, namespace, hit, detail) {
  if (!verifiedV2(namespace) || typeof hit !== 'boolean') throw new TypeError('Invalid verified cache result counter.');
  const stats = sourceHash(namespace) + ':stats';
  const args = ['EVAL', VERIFIED_RESULT, 1, stats, hit ? 'resultHits' : 'resultMisses'];
  if (detail) {
    const { root, templateCode, bytes, failure, sourceFailures } = detail;
    const label = validTemplateLabel(root) && validTemplateLabel(templateCode) ? JSON.stringify([root, templateCode]) : '';
    const reason = !hit && failure ? (WRITE_REASONS.has(failure) ? failure : 'other') : '';
    args.push(label, !hit && isTimestamp(bytes) ? bytes : 0, reason,
      (reason ? 1 : 0) + (!hit && isTimestamp(sourceFailures) ? sourceFailures : 0),
      detail.refresh && !hit ? 'refresh' : '');
  }
  const count = await redisCommand(args);
  if (!isTimestamp(count)) throw new Error('Invalid Redis verified result count.');
  return count;
}

// HSCAN may yield a field twice as the hash changes. Deduplicate before
// aggregating and use the minute of the last page for the rolling window.
export async function getVerifiedCacheHour(redisCommand, namespace) {
  if (!verifiedV2(namespace)) throw new TypeError('Cache history requires a verified-v2 namespace.');
  const stats = sourceHash(namespace) + ':stats';
  const fields = new Map();
  let cursor = '0';
  let minute;
  do {
    const reply = await redisCommand(['EVAL', VERIFIED_HOUR, 1, stats, cursor]);
    if (!Array.isArray(reply) || !isTimestamp(reply[0]) || typeof reply[1] !== 'string' ||
        !/^\d+$/.test(reply[1]) || !Array.isArray(reply[2]) || reply[2].length % 2) {
      throw new Error('Invalid Redis cache history.');
    }
    [minute, cursor] = reply;
    const page = reply[2];
    for (let i = 0; i < page.length; i += 2) fields.set(page[i], Number(page[i + 1]));
  } while (cursor !== '0');

  const hour = { minutes: 60, hits: 0, misses: 0, resultHits: 0, resultMisses: 0, evictions: 0,
    expired: 0, removals: 0, rebuilds: 0, refreshes: 0, writeFailures: 0, failures: {} };
  const templates = new Map();
  for (const [field, value] of fields) {
    const match = /^m:(\d+):(\w+)(?::(.+))?$/su.exec(field);
    if (!match || !isTimestamp(value) || +match[1] > minute || +match[1] <= minute - hour.minutes) continue;
    const [, , name, label] = match;
    if (!label) {
      if (['hits', 'misses', 'resultHits', 'resultMisses', 'evictions', 'expired', 'removals', 'rebuilds', 'refreshes'].includes(name)) {
        hour[name] += value;
      }
    } else if (name === 'failure') {
      const reason = WRITE_REASONS.has(label) ? label : 'other';
      hour.failures[reason] = (hour.failures[reason] ?? 0) + value;
      hour.writeFailures += value;
    } else if (['resultHits', 'resultMisses', 'refreshes', 'bytes', 'writeFailures'].includes(name)) {
      if (!templates.has(label)) {
        const pair = JSON.parse(label);
        if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(validTemplateLabel)) continue;
        templates.set(label, { root: pair[0], templateCode: pair[1], runs: 0, hits: 0, misses: 0, bytes: 0, writeFailures: 0 });
      }
      const row = templates.get(label);
      if (name === 'refreshes') row.runs += value;
      else if (name === 'resultHits' || name === 'resultMisses') {
        row.runs += value;
        row[name === 'resultHits' ? 'hits' : 'misses'] += value;
      } else row[name] += value;
    }
  }
  hour.templates = [...templates.values()].sort((a, b) => b.bytes - a.bytes || b.writeFailures - a.writeFailures ||
    a.root.localeCompare(b.root) || a.templateCode.localeCompare(b.templateCode)).slice(0, 20);
  return hour;
}

export async function getVerifiedCacheStats(redisCommand, namespace, limits, { policyKey, policyRevision } = {}) {
  if (!verifiedV2(namespace)) throw new TypeError('Verified cache statistics require a verified-v2 namespace.');
  if (!isNonEmptyString(policyKey) || !isNonEmptyString(policyRevision)) throw new TypeError('Invalid verified cache policy fence.');
  const keys = verifiedKeys(sourceHash(namespace));
  keys.push(policyKey);
  const args = ['EVAL', VERIFIED_STATS, keys.length, ...keys, ...verifiedLimits(limits), policyRevision];
  // Each pass releases the Redis event loop before continuing a large quota reduction.
  for (let pass = 0; pass < VERIFIED_MAX_PASSES; pass++) {
    const reply = await redisCommand(args);
    if (reply === 'more') continue;
    if (reply === 'policy_changed') return reply;
    if (!Array.isArray(reply) || reply.length !== VERIFIED_STATS_FIELDS.length || !reply.every(isTimestamp)) {
      throw new Error('Invalid Redis verified cache statistics.');
    }
    return Object.fromEntries(VERIFIED_STATS_FIELDS.map((name, i) => [name, reply[i]]));
  }
  throw new Error('Redis verified cache maintenance did not converge.');
}

export async function putReportSource(redisCommand, namespace, key, entry, freshUntil, retention) {
  const [hash, id] = sourceAddress(namespace, key);
  const startedAt = entry?.startedAt;
  if (!isTimestamp(startedAt) || !isTimestamp(freshUntil)) {
    throw new TypeError('Report source timestamps must be integer Unix milliseconds.');
  }
  const record = { ...entry, startedAt, expiresAt: freshUntil };
  if (verifiedV2(namespace)) return putVerifiedSource(redisCommand, hash, id, record, freshUntil, retention);
  const args = [];
  const keys = [hash];
  if (retention !== undefined) {
    const { retainUntil = freshUntil, retentionCap = retainUntil, version = randomUUID(), leaseToken } = retention;
    if (!isTimestamp(retainUntil) || !isTimestamp(retentionCap) ||
        freshUntil > retainUntil || retainUntil > retentionCap) {
      throw new TypeError('Report source retention must satisfy freshUntil <= retainUntil <= retentionCap.');
    }
    if (!isSourceVersion(version)) throw new TypeError('Report source version must be a UUID.');
    Object.assign(record, { version, freshUntil, retentionCap });
    delete record.retainUntil;
    args.push(retainUntil, `${startedAt}:${freshUntil}:${retentionCap}:${version}`);
    if (leaseToken !== undefined) {
      if (!isNonEmptyString(leaseToken)) throw new TypeError('Report source lease requires a token.');
      keys.push(sourceLeaseKey(hash, id));
      args.push(leaseToken);
      if (Number.isSafeInteger(entry.readOrder) && entry.readOrder > 0) args.push('ordered');
    }
  }
  const payload = JSON.stringify(record);
  const tooLarge = Buffer.byteLength(payload) > MAX_ENTRY_BYTES;
  if (tooLarge && args[3] !== 'ordered') return 'entry_too_large';
  const result = await redisCommand(['EVAL', PUT_SOURCE, keys.length, ...keys, id, startedAt, freshUntil, tooLarge ? '' : payload, ...args]);
  if (!PUT_RESULTS.has(result)) throw new Error('Invalid Redis report source write result.');
  return result;
}

export async function getReportSourceVersion(redisCommand, namespace, key, { startedAfter } = {}) {
  const [hash, id] = sourceAddress(namespace, key);
  if (startedAfter !== undefined && !isTimestamp(startedAfter)) throw new TypeError('Invalid report source start boundary.');
  const args = ['EVAL', verifiedV2(namespace) ? VERIFIED_VERSION : GET_SOURCE_VERSION, 1, hash, id];
  if (startedAfter !== undefined) args.push(startedAfter);
  const result = await redisCommand(args);
  if (result === null || isSourceVersion(result)) return result;
  throw new Error('Invalid Redis report source version result.');
}

export function reportSourceVersionCheckArgs(namespace, refs) {
  const maximum = verifiedV2(namespace) ? CACHE_LIMIT_RANGES.maxDependencies[1] : MAX_ENTRIES;
  if (!Array.isArray(refs) || refs.length > maximum) {
    throw new TypeError(`Report source version checks require an array of at most ${maximum} references.`);
  }
  const hash = sourceHash(namespace);
  const args = [];
  for (const ref of refs) {
    if (!Array.isArray(ref) || ref.length !== 2 || !isNonEmptyString(ref[0]) || !isSourceVersion(ref[1])) {
      throw new TypeError('Report source version reference must be a [key, UUID] pair.');
    }
    args.push(digest(ref[0]), ref[1]);
  }
  return { hash, args };
}

export async function areReportSourceVersionsCurrent(redisCommand, namespace, refs) {
  const { hash, args } = reportSourceVersionCheckArgs(namespace, refs);
  if (args.length === 0) return true;
  const result = await redisCommand(verifiedV2(namespace)
    ? ['EVAL', VERIFIED_CHECK, 2, hash, hash + ':version-lru', ...args]
    : ['EVAL', CHECK_SOURCE_VERSIONS, 1, hash, ...args]);
  if (result === 0 || result === 1) return result === 1;
  throw new Error('Invalid Redis report source version check result.');
}

function sourceLeaseKey(hash, id) {
  return `${hash}:lease:${id}`;
}

export async function takeReportSourceLease(redisCommand, namespace, key, token, leaseMs) {
  if (!isNonEmptyString(token) || !isTimestamp(leaseMs) || leaseMs === 0) {
    throw new TypeError('Report source lease requires a unique token and a positive integer duration in milliseconds.');
  }
  const result = await redisCommand(['SET', sourceLeaseKey(...sourceAddress(namespace, key)), token, 'NX', 'PX', leaseMs]);
  if (result === 'OK' || result === null) return result === 'OK';
  throw new Error('Invalid Redis report source lease acquisition result.');
}

export async function releaseReportSourceLease(redisCommand, namespace, key, token) {
  if (!isNonEmptyString(token)) throw new TypeError('Report source lease requires a token.');
  const result = await redisCommand(['EVAL', RELEASE_SOURCE_LEASE, 1, sourceLeaseKey(...sourceAddress(namespace, key)), token]);
  if (result === 0 || result === 1) return result === 1;
  throw new Error('Invalid Redis report source lease release result.');
}
