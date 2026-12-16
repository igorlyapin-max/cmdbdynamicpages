import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { CACHE_LIMIT_RANGES, REPORT_CACHE_LIMITS } from './report-cache-policy.mjs';

const MAX_ENTRY_BYTES = REPORT_CACHE_LIMITS.maxResultMiB * 1024 * 1024;
const ABSOLUTE_BYTES = CACHE_LIMIT_RANGES.maxResultMiB[1] * 1024 * 1024;
const INLINE_BYTES = 32 * 1024 * 1024;
const PART_BYTES = 1024 * 1024;

function digest(data) {
  return createHash('sha256').update(data).digest('hex');
}

function partPrefix(namespace, key, id) {
  return `${namespace}:report-page:v1:{${digest(key)}}:${id}:`;
}

function fresh(entry) {
  return Number.isSafeInteger(entry?.expiresAt) && entry.expiresAt > Date.now();
}

export async function storePageEntry({ key, entry, ttlMs, publish, redis, namespace, maxBytes = MAX_ENTRY_BYTES, onOversize, onSize }) {
  if (!fresh(entry) || !Number.isSafeInteger(ttlMs) || ttlMs <= 0) return false;
  const expiresAt = Math.min(entry.expiresAt, Date.now() + ttlMs);
  const record = expiresAt === entry.expiresAt ? entry : { ...entry, expiresAt };
  const json = JSON.stringify(record);
  const bytes = Buffer.byteLength(json);
  onSize?.(bytes);
  if (bytes > maxBytes || bytes > ABSOLUTE_BYTES) {
    onOversize?.(bytes);
    return false;
  }

  // Only publish through the caller's generation fence, with the remaining lifetime.
  const commit = async (value) => {
    const remaining = expiresAt - Date.now();
    return remaining > 0 && await publish(value, remaining) === true && expiresAt > Date.now();
  };
  if (!redis || bytes <= INLINE_BYTES) return commit(record);

  const data = Buffer.from(json);
  const id = randomBytes(16).toString('hex');
  const prefix = partPrefix(namespace, key, id);
  const keys = [];
  let published = false;
  try {
    for (let start = 0; start < bytes;) {
      // redisCommand encodes and decodes strings, so never split a UTF-8 sequence.
      let end = Math.min(start + PART_BYTES, bytes);
      while (end < bytes && (data[end] & 0xc0) === 0x80) end--;
      const part = data.toString('utf8', start, end);
      const remaining = expiresAt - Date.now();
      if (remaining <= 0) return false;
      const partKey = prefix + keys.length;
      keys.push(partKey);
      if (await redis(['SET', partKey, part, 'PX', remaining]) !== 'OK') return false;
      start = end;
    }
    published = await commit({ pageChunks: 1, id, bytes, count: keys.length, sha256: digest(data), expiresAt });
    return published;
  } finally {
    if (!published && keys.length) {
      // This attempt has its own immutable keys. PX also bounds abandoned writes.
      try { await redis(['DEL', ...keys]); } catch { /* Best effort after a failed write. */ }
    }
  }
}

export async function loadPageEntry({ key, value, redis, namespace, maxBytes = MAX_ENTRY_BYTES }) {
  if (!fresh(value)) return null;
  if (!Object.hasOwn(value, 'pageChunks')) {
    // Memory entries never use chunks, even above the Redis inline threshold.
    if ((!redis || maxBytes < INLINE_BYTES) && Buffer.byteLength(JSON.stringify(value)) > maxBytes) return null;
    return value;
  }
  const { id, bytes, count, sha256, expiresAt } = value;
  if (!redis || value.pageChunks !== 1 || typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id) ||
      typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256) ||
      !Number.isSafeInteger(bytes) || bytes <= INLINE_BYTES || bytes > maxBytes || bytes > ABSOLUTE_BYTES ||
      !Number.isSafeInteger(count) || count < Math.ceil(bytes / PART_BYTES) ||
      count > Math.ceil(bytes / (PART_BYTES - 3))) return null;

  const prefix = partPrefix(namespace, key, id);
  const data = Buffer.alloc(bytes);
  let offset = 0;
  for (let i = 0; i < count; i++) {
    if (!fresh(value)) return null;
    const part = await redis(['GET', prefix + i]);
    if (typeof part !== 'string' || !part || part.length > PART_BYTES) return null;
    const size = Buffer.byteLength(part);
    if (size > PART_BYTES || offset + size > bytes || (i < count - 1 && size < PART_BYTES - 3)) return null;
    offset += data.write(part, offset);
  }
  if (offset !== bytes || digest(data) !== sha256) return null;
  try {
    const entry = JSON.parse(data.toString('utf8'));
    return entry?.expiresAt === expiresAt && fresh(entry) ? entry : null;
  } catch {
    // JSON.parse errors may expose cached row contents.
    return null;
  }
}

// Local waiters receive a completion signal, never another request's value or error.
const flights = new Map();
const RELEASE_LEASE = `
  if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
  return redis.call('DEL', KEYS[1])
`;

function timeoutError() {
  return Object.assign(new Error('Report cache deadline exceeded.'), {
    code: 'draft_preview_timeout', statusCode: 504
  });
}

export async function withCacheFlight({ key, redis, namespace, deadlineAt, read, build }) {
  const deadline = Number.isFinite(deadlineAt) ? deadlineAt : Date.now() + 300_000;
  const remaining = () => {
    const ms = Math.floor(deadline - Date.now());
    if (ms <= 0) throw timeoutError();
    return ms;
  };
  const lease = key && `${namespace}:report-page:v1:lease:${digest(key)}`;
  const waitMs = remaining();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(timeoutError()), waitMs);
  });
  const run = async (action) => {
    remaining();
    const result = await Promise.race([action(), timeout]);
    remaining();
    return result;
  };
  try {
    if (!lease) return await run(build);
    while (flights.has(lease)) {
      await run(() => flights.get(lease));
      const hit = await run(read);
      if (hit != null) return hit;
    }

    let notify;
    flights.set(lease, new Promise((resolve) => { notify = resolve; }));
    const token = randomUUID();
    let owned = false;
    try {
      const hit = await run(read);
      if (hit != null) return hit;
      if (redis) {
        do {
          const reply = await run(() => redis(['SET', lease, token, 'NX', 'PX', remaining()]));
          if (reply !== 'OK' && reply !== null) throw new Error('Invalid report cache lease response.');
          owned = reply === 'OK';
          if (!owned) await delay(Math.min(50, remaining()));
          // A different worker may have published between our miss and SET NX.
          const current = await run(read);
          if (current != null) return current;
        } while (!owned);
      }
      return await run(() => build(owned ? { key: lease, token } : undefined));
    } finally {
      if (owned) {
        try { await run(() => redis(['EVAL', RELEASE_LEASE, 1, lease, token])); }
        catch { /* Expiration releases an unreachable lease. */ }
      }
      flights.delete(lease);
      notify();
    }
  } finally {
    clearTimeout(timer);
  }
}
