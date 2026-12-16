import { CACHE_LIMIT_RANGES } from './report-cache-policy.mjs';

const BATCH_SIZE = 512;
const STATS_TTL_MS = 600 * 60 * 60 * 1000;
// Sweep, backfill and trim a registry up to twice the payload count.
export const VERIFIED_MAX_PASSES = Math.ceil(7 * CACHE_LIMIT_RANGES.maxEntries[1] / BATCH_SIZE) + 8;

// The registry is separate from the payload hash. All keys share the namespace hash tag.
export function verifiedKeys(hash, lease) {
  const keys = [hash, ...['payload', 'lru', 'expires', 'sizes', 'version-expiry', 'stats'].map((suffix) => hash + ':' + suffix)];
  if (lease) keys.push(lease);
  keys.push(hash + ':version-lru');
  return keys;
}

export function verifiedLimits(limits) {
  const { maxSourceMiB, maxEntries, maxEntryMiB } = limits ?? {};
  for (const field of ['maxSourceMiB', 'maxEntries', 'maxEntryMiB']) {
    const [min, max] = CACHE_LIMIT_RANGES[field];
    const value = limits?.[field];
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new TypeError('Invalid verified cache limits.');
  }
  return [maxSourceMiB * 1024 * 1024, maxEntries, maxEntryMiB * 1024 * 1024];
}

const CLOCK = `
  local time = redis.call('TIME')
  local now = time[1] * 1000 + math.floor(time[2] / 1000)
`;

// Redis time gives all workers the same buckets. Only the metrics hash is
// scanned by Designer; neither the data nor the version registry is scanned.
const METRICS = `
  local minute = math.floor(now / 60000)
  local function hourly(field, delta, bucket)
    bucket = bucket or minute
    if delta == 0 or bucket <= minute - 60 then return end
    local key = 'm:' .. bucket .. ':' .. field
    if type(redis.pcall('HINCRBY', stats, key, delta)) ~= 'number' then return end
    local expiry = redis.pcall('HPEXPIREAT', stats, (bucket + 60) * 60000, 'FIELDS', 1, key)
    if expiry[1] ~= 1 then redis.pcall('HDEL', stats, key) end
  end
  local function increment(field, delta)
    local count = redis.pcall('HINCRBY', stats, field, delta or 1)
    redis.pcall('PEXPIRE', stats, ${STATS_TTL_MS})
    return count
  end
`;

const READ_VERSION = `
  local function readVersion(id)
    local meta = redis.call('HGET', KEYS[1], id)
    if not meta then return nil end
    local start, order, deadline, uuid = string.match(meta, '^(%d+):(%d+):(%d+):([%x%-]+)$')
    if not uuid or tonumber(deadline) <= now then return nil end
    return uuid, tonumber(start), tonumber(order), tonumber(deadline)
  end
`;

export const VERIFIED_VERSION = `-- verified-v2:version
  ${CLOCK}${READ_VERSION}
  local version, startedAt = readVersion(ARGV[1])
  if not version or (ARGV[2] and startedAt < tonumber(ARGV[2])) then return nil end
  return version
`;

const VERSION_TOUCH = `
  local function nextScore(index)
    local last = redis.call('ZREVRANGE', index, 0, 0, 'WITHSCORES')
    return math.max(0, tonumber(last[2]) or 0) + 1
  end
  local function syncExpiry(index)
    local deadline = redis.call('PEXPIRETIME', KEYS[1])
    if deadline > 0 then redis.call('PEXPIREAT', index, deadline) end
  end
`;

export const VERIFIED_CHECK = `-- verified-v2:check
  ${CLOCK}${READ_VERSION}${VERSION_TOUCH}
  for i = 1, #ARGV, 2 do
    local version = readVersion(ARGV[i])
    if version ~= ARGV[i + 1] then return 0 end
  end
  -- A rejected dependency set must not warm even its valid prefix.
  local score = nextScore(KEYS[2])
  for i = 1, #ARGV, 2 do
    redis.call('ZADD', KEYS[2], score, ARGV[i])
    score = score + 1
  end
  syncExpiry(KEYS[2])
  return 1
`;

const PAYLOAD = `
  local registry, data, lru, expires, sizes, deadlines, stats = unpack(KEYS, 1, 7)
  ${VERSION_TOUCH}
  ${METRICS}
  local evictions, removals = 0, 0
  local function touch(id)
    redis.call('ZADD', lru, redis.call('HINCRBY', data, 'sequence', 1), id)
    redis.call('ZADD', versionsLru, nextScore(versionsLru), id)
  end
  local function removeData(id, evict)
    -- The payload may already have expired; the size index still accounts for it.
    local size = redis.call('ZSCORE', sizes, id)
    redis.call('HDEL', data, id)
    redis.call('ZREM', expires, id)
    redis.call('ZREM', lru, id)
    if size then
      redis.call('ZREM', sizes, id)
      redis.call('HINCRBY', data, 'bytes', -tonumber(size))
      if evict then evictions = evictions + 1 end
    end
  end
`;

export const VERIFIED_GET = `-- verified-v2:get
  local versionsLru = KEYS[8]
  ${CLOCK}${READ_VERSION}${PAYLOAD}
  local id = ARGV[1]
  local version, startedAt, _, versionUntil = readVersion(id)
  local function miss()
    increment('misses')
    hourly('misses', 1)
    return nil
  end
  if not version or (ARGV[3] ~= '' and version ~= ARGV[3])
      or (ARGV[4] ~= '' and startedAt < tonumber(ARGV[4])) then return miss() end
  local untilMs = tonumber(redis.call('ZSCORE', expires, id))
  if not untilMs or untilMs <= now or untilMs > versionUntil
      or not redis.call('ZSCORE', sizes, id) or not redis.call('ZSCORE', lru, id) then return miss() end
  local payload = redis.call('HGET', data, id)
  -- Check a fixed JSON prefix, never decode or scan a multi-MiB document in Lua.
  local prefix = '{"version":"' .. version .. '"'
  if not payload or string.sub(payload, 1, #prefix) ~= prefix then return miss() end
  local retainForMs = tonumber(ARGV[2])
  if retainForMs then
    local target = math.min(versionUntil, startedAt + retainForMs)
    if target > untilMs then
      local stamp = string.format('%.0f', target)
      local changed = redis.call('HPEXPIREAT', data, stamp, 'FIELDS', 1, id)
      if changed[1] ~= 1 then return miss() end
      redis.call('ZADD', expires, stamp, id)
      for _, key in ipairs({data, lru, expires, sizes}) do redis.call('PEXPIREAT', key, target + 3600000, 'GT') end
      untilMs = target
    end
  end
  touch(id)
  syncExpiry(versionsLru)
  increment('hits')
  hourly('hits', 1)
  return {payload, untilMs}
`;

// Bound the work of any single EVAL, including after a large reduction in quota.
const MAINTAIN = `
  local batch = ${BATCH_SIZE}
  local function bytes() return tonumber(redis.call('HGET', data, 'bytes') or '0') end
  local function removeVersion(id)
    redis.call('HDEL', registry, id)
    redis.call('ZREM', deadlines, id)
    redis.call('ZREM', versionsLru, id)
  end
  local function maintain(maxVersions, maxEntry, protected)
    -- Loss of an entire Redis key must not leave unaccounted payloads or orphan versions.
    local entries = redis.call('ZCARD', sizes)
    if redis.call('ZCARD', lru) ~= entries or redis.call('ZCARD', expires) ~= entries
        or (entries > 0 and redis.call('HEXISTS', data, 'bytes') == 0) then
      redis.call('UNLINK', data, lru, expires, sizes)
    end
    if redis.call('EXISTS', registry) ~= redis.call('EXISTS', deadlines) then
      redis.call('UNLINK', registry, deadlines, versionsLru, data, lru, expires, sizes)
    end
    local expired = redis.call('ZRANGEBYSCORE', expires, '-inf', now, 'WITHSCORES', 'LIMIT', 0, batch + 1)
    local buckets = {}
    for i = 1, math.min(#expired, batch * 2), 2 do
      local bucket = math.floor(tonumber(expired[i+1]) / 60000)
      buckets[bucket] = (buckets[bucket] or 0) + 1
      removeData(expired[i], false)
    end
    for bucket, count in pairs(buckets) do hourly('expired', count, bucket) end
    local old = redis.call('ZRANGEBYSCORE', deadlines, '-inf', now, 'LIMIT', 0, batch)
    for _, id in ipairs(old) do removeVersion(id) end
    -- Finish sweeping stale entries before choosing a live victim.
    if #expired > batch * 2 or #old == batch then return true end
    local wide = redis.call('ZRANGEBYSCORE', sizes, '(' .. maxEntry, '+inf', 'LIMIT', 0, batch)
    for _, id in ipairs(wide) do removeData(id, true) end
    removals = evictions
    if #wide == batch then return true end
    local total = redis.call('ZCARD', deadlines)
    local excess = total - maxVersions
    -- Existing v2 registries have no recency index. Backfill cold scores
    -- without overwriting concurrent touches. Restart at zero after a sweep.
    if redis.call('ZCARD', versionsLru) > total then redis.call('UNLINK', versionsLru) end
    if redis.call('ZCARD', versionsLru) < total then
      local offset = tonumber(redis.call('HGET', registry, 'backfill') or '0')
      if offset >= total then offset = 0 end
      local page = redis.call('ZRANGE', deadlines, offset, offset + batch - 1, 'WITHSCORES')
      for i = 1, #page, 2 do
        redis.call('ZADD', versionsLru, 'NX', tonumber(page[i+1]) - 1e15, page[i])
      end
      if redis.call('ZCARD', versionsLru) < total then
        redis.call('HSET', registry, 'backfill', offset + batch)
        -- Ordinary writes migrate one page. Never select a victim from
        -- a partial index; stats also finish migration before reporting.
        return not protected or excess > 0
      end
    end
    redis.call('HDEL', registry, 'backfill')
    if excess > 0 then
      local count = math.min(excess + (protected and 1 or 0), batch)
      for _, id in ipairs(redis.call('ZRANGE', versionsLru, 0, count - 1)) do
        if id ~= protected then
          removeData(id, true)
          removeVersion(id)
          excess = excess - 1
          if excess == 0 then break end
        end
      end
    end
    removals = evictions
    return excess > 0
  end
  local function trim(maxBytes, maxEntries, protected)
    local entries = redis.call('ZCARD', lru)
    local used = bytes()
    if entries <= maxEntries and used <= maxBytes then return nil end
    local count = used > maxBytes and batch or math.min(entries - maxEntries + (protected and 1 or 0), batch)
    for _, id in ipairs(redis.call('ZRANGE', lru, 0, count - 1)) do
      if id ~= protected then
        used = used - tonumber(redis.call('ZSCORE', sizes, id))
        entries = entries - 1
        removeData(id, true)
        if entries <= maxEntries and used <= maxBytes then return nil end
      end
    end
    if entries > maxEntries then return 'capacity_entries' end
    if used > maxBytes then return 'capacity_bytes' end
  end
  local function expireKeys(index, keys, grace)
    local last = redis.call('ZREVRANGE', index, 0, 0, 'WITHSCORES')
    if not last[2] then
      redis.call('UNLINK', unpack(keys))
    else
      for _, key in ipairs(keys) do redis.call('PEXPIREAT', key, tonumber(last[2]) + grace) end
    end
  end
  local function finish()
    if evictions > 0 then
      increment('evictions', evictions)
      hourly('evictions', evictions - removals)
      hourly('removals', removals)
    end
    -- Bodies still have their own HPEXPIREAT. Retain only accounting
    -- metadata long enough to observe the last expiration after an idle gap.
    expireKeys(expires, {data, lru, expires, sizes}, 3600000)
    expireKeys(deadlines, {registry, deadlines, versionsLru}, 0)
  end
`;

export const VERIFIED_PUT = `-- verified-v2:put
  if KEYS[10] then
    local revision = redis.call('GET', KEYS[10])
    if revision and revision ~= '' and revision ~= ARGV[13] then return 'policy_changed' end
  end
  local versionsLru = KEYS[9]
  ${CLOCK}${READ_VERSION}${PAYLOAD}${MAINTAIN}
  local id, start, fresh, deadline, version, token, order = unpack(ARGV, 1, 7)
  local maxBytes, maxEntries, maxEntry = tonumber(ARGV[8]), tonumber(ARGV[9]), tonumber(ARGV[10])
  local size, payload = tonumber(ARGV[11]), ARGV[12]
  local owner = redis.call('GET', KEYS[8])
  if (owner or '') ~= token then return 'superseded' end
  local previous, priorStart, priorOrder = readVersion(id)
  if previous then
    if previous == version or (priorOrder > 0 and tonumber(order) <= priorOrder)
        or (priorOrder == 0 and (tonumber(start) < priorStart
          or (tonumber(start) == priorStart and tonumber(order) == 0))) then return 'superseded' end
  end
  local function failed(reason, limit, observed, unit)
    increment('writeFailures')
    hourly('failure:' .. reason, 1)
    finish()
    return {reason, evictions, limit, observed, unit}
  end
  local function putField(key, value, untilMs)
    redis.call('HSET', key, id, value)
    local reply = redis.pcall('HPEXPIREAT', key, untilMs, 'FIELDS', 1, id)
    if reply[1] ~= 1 then
      redis.call('HDEL', key, id)
      error('Verified report cache requires hash field expiry')
    end
  end
  local expired = tonumber(fresh) <= now or tonumber(deadline) <= now
  local store = not expired and size <= math.min(maxEntry, maxBytes)
  local reserve = (previous or expired) and 0 or 1
  local pending = maintain(2 * maxEntries - reserve, maxEntry, id)
  -- Account for replacement without dropping the old fence between passes.
  local prior = redis.call('ZSCORE', sizes, id)
  if pending or trim(maxBytes + (tonumber(prior) or 0) - (store and size or 0),
      maxEntries + (prior and 1 or 0) - (store and 1 or 0), id) then
    finish()
    return {'more', evictions}
  end
  removeData(id, false)
  removeVersion(id)
  if expired then
    return failed('expired', math.max(0, tonumber(fresh) - tonumber(start)), math.max(0, now - tonumber(start)), 'ms')
  end
  putField(registry, start .. ':' .. order .. ':' .. deadline .. ':' .. version, deadline)
  redis.call('ZADD', deadlines, deadline, id)
  if not store then
    redis.call('ZADD', versionsLru, nextScore(versionsLru), id)
    if size > maxEntry then return failed('entry_too_large', maxEntry, size, 'bytes') end
    return failed('capacity_bytes', maxBytes, size, 'bytes')
  end
  putField(data, payload, fresh)
  redis.call('HINCRBY', data, 'bytes', size)
  redis.call('ZADD', sizes, size, id)
  redis.call('ZADD', expires, fresh, id)
  touch(id)
  finish()
  if evictions > 0 then return {'stored', evictions} end
  return 'stored'
`;

export const VERIFIED_STATS = `-- verified-v2:stats
  local revision = redis.call('GET', KEYS[9])
  if revision and revision ~= ARGV[4] then return 'policy_changed' end
  local versionsLru = KEYS[8]
  ${CLOCK}${PAYLOAD}${MAINTAIN}
  local maxBytes, maxEntries, maxEntry = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3])
  local pending = maintain(2 * maxEntries, maxEntry) or trim(maxBytes, maxEntries)
  finish()
  if pending then return 'more' end
  local function counter(field) return tonumber(redis.call('HGET', stats, field) or '0') end
  return {bytes(), redis.call('ZCARD', sizes), redis.call('ZCARD', deadlines), counter('evictions'),
    counter('writeFailures'), counter('hits'), counter('misses'), counter('resultHits'), counter('resultMisses')}
`;

export const VERIFIED_RESULT = `-- verified-v2:result
  local stats = KEYS[1]
  ${CLOCK}${METRICS}
  local metric = ARGV[6] == 'refresh' and 'refreshes' or ARGV[1]
  local count = increment(metric)
  hourly(metric, 1)
  if ARGV[1] == 'resultMisses' then hourly('rebuilds', 1) end
  if ARGV[4] and ARGV[4] ~= '' then
    increment('writeFailures')
    hourly('failure:' .. ARGV[4], 1)
  end
  if ARGV[2] and ARGV[2] ~= '' then
    hourly(metric .. ':' .. ARGV[2], 1)
    hourly('bytes:' .. ARGV[2], tonumber(ARGV[3]))
    hourly('writeFailures:' .. ARGV[2], tonumber(ARGV[5]))
  end
  return count
`;

export const VERIFIED_HOUR = `-- verified-v2:hour
  ${CLOCK}
  local page = redis.call('HSCAN', KEYS[1], ARGV[1], 'MATCH', 'm:*', 'COUNT', 2048)
  return {math.floor(now / 60000), page[1], page[2]}
`;
