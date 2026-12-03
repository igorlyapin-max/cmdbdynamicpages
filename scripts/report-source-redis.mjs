import { createHash } from 'node:crypto';

const MAX_ENTRY_BYTES = 8 * 1024 * 1024;
const MAX_NAMESPACE_BYTES = 64 * 1024 * 1024;
const MAX_ENTRIES = 1024;
const PUT_RESULTS = new Set(['stored', 'entry_too_large', 'capacity', 'superseded', 'expired']);

const REDIS_TIME = `
  local time = redis.call('TIME')
  local now = time[1] * 1000 + math.floor(time[2] / 1000)
`;

const GET_SOURCE = `${REDIS_TIME}
  local dataField = 'd:' .. ARGV[1]
  local expiry = redis.call('HPEXPIRETIME', KEYS[1], 'FIELDS', 2, dataField, 'm:' .. ARGV[1])
  if not expiry[1] or expiry[1] <= now or expiry[1] ~= expiry[2] then return nil end
  return redis.call('HGET', KEYS[1], dataField)
`;

// One hash keeps quota and data together under Redis key eviction. The scan reads
// only field names and small metadata values, not the stored report sources.
const PUT_SOURCE = `${REDIS_TIME}
  local key = KEYS[1]
  local dataField, metaField = 'd:' .. ARGV[1], 'm:' .. ARGV[1]
  local startedAt, expiresAt = tonumber(ARGV[2]), tonumber(ARGV[3])
  local payload = ARGV[4]
  if #payload > ${MAX_ENTRY_BYTES} then return 'entry_too_large' end
  if expiresAt <= now then return 'expired' end

  -- Probe with a field that is never stored, before HSET can leave unexpiring data.
  local probe = redis.pcall('HPEXPIREAT', key, ARGV[3], 'FIELDS', 1, 'source-expiry-probe')
  if probe.err then return redis.error_reply('ERR Report source requires HPEXPIREAT (Redis 7.4+)') end

  local fields = redis.call('HKEYS', key)
  local present, retired = {}, {}
  for _, field in ipairs(fields) do present[field] = true end
  local count, bytes, lastExpiry = 1, #payload, expiresAt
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
        superseded = tonumber(redis.call('HGET', key, meta)) >= startedAt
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
  if count > ${MAX_ENTRIES} or bytes > ${MAX_NAMESPACE_BYTES} then return 'capacity' end

  redis.call('HSET', key, metaField, ARGV[2], dataField, payload)
  local expiry = redis.pcall('HPEXPIREAT', key, ARGV[3], 'FIELDS', 2, dataField, metaField)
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

function sourceAddress(namespace, key) {
  if (typeof namespace !== 'string' || !namespace || typeof key !== 'string' || !key) {
    throw new TypeError('Report source namespace and key must be non-empty strings.');
  }
  return [`${namespace}:source-v1:{${digest(namespace)}}`, digest(key)];
}

function isTimestamp(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

export async function getReportSource(redisCommand, namespace, key) {
  const [hash, id] = sourceAddress(namespace, key);
  const reply = await redisCommand(['EVAL', GET_SOURCE, 1, hash, id]);
  if (reply === null) return null;
  if (typeof reply === 'string') {
    try {
      const entry = JSON.parse(reply);
      if (isTimestamp(entry?.startedAt) && isTimestamp(entry.expiresAt)) return entry;
    } catch {
      // A JSON parse error can contain fragments of the cached source.
    }
  }
  throw new Error('Invalid Redis report source entry.');
}

export async function putReportSource(redisCommand, namespace, key, entry, expiresAt) {
  const [hash, id] = sourceAddress(namespace, key);
  const startedAt = entry?.startedAt;
  if (!isTimestamp(startedAt) || !isTimestamp(expiresAt)) {
    throw new TypeError('Report source timestamps must be integer Unix milliseconds.');
  }
  const payload = JSON.stringify({ ...entry, startedAt, expiresAt });
  if (Buffer.byteLength(payload) > MAX_ENTRY_BYTES) return 'entry_too_large';
  const result = await redisCommand(['EVAL', PUT_SOURCE, 1, hash, id, startedAt, expiresAt, payload]);
  if (!PUT_RESULTS.has(result)) throw new Error('Invalid Redis report source write result.');
  return result;
}
