import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { loadPageEntry, storePageEntry, withCacheFlight } from '../../scripts/report-page-storage.mjs';
import { withCacheFlight as peerFlight } from '../../scripts/report-page-storage.mjs?peer';

const MiB = 1024 * 1024;
const scope = { namespace: 'test', key: 'report' };
// The opt-in Docker run starts a separate redis-cli process for every part.
const ttlMs = 300_000;

function entryOfSize(bytes) {
  const entry = { value: ['', '\u00e9', ''], refs: [], expiresAt: Date.now() + ttlMs };
  // The first byte of the two-byte character is the last byte of a 1 MiB block.
  entry.value[0] = 'x'.repeat(MiB - Buffer.byteLength('{"value":["","') - 1);
  entry.value[2] = 'y'.repeat(bytes - Buffer.byteLength(JSON.stringify(entry)));
  return entry;
}

function signal() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function storage() {
  const parts = new Map();
  const redis = async ([command, key, ...args]) => {
    if (command === 'GET') return parts.get(key) ?? null;
    if (command === 'DEL') return [key, ...args].filter((id) => parts.delete(id)).length;
    assert.equal(command, 'SET');
    const [payload, px, ttl] = args;
    assert.equal(px, 'PX');
    assert.ok(ttl > 0 && ttl <= ttlMs);
    assert.ok(Buffer.byteLength(payload) <= MiB);
    parts.set(key, payload);
    return 'OK';
  };
  return { parts, redis };
}

test('inline and memory entries use the same fence and cannot extend the source lifetime', async () => {
  const entry = entryOfSize(32 * MiB);
  let value;
  const publish = (record, remaining) => {
    assert.ok(remaining > 0 && remaining <= ttlMs);
    value = record;
    return true;
  };
  assert.equal(await storePageEntry({ ...scope, entry, ttlMs, redis: assert.fail, publish }), true);
  assert.ok(value === entry);
  assert.ok(await loadPageEntry({ ...scope, value, redis: assert.fail }) === entry);
  const larger = entryOfSize(32 * MiB + 1);
  assert.equal(await storePageEntry({ ...scope, entry: larger, ttlMs: 10_000, redis: null, publish }), true);
  assert.ok(value.expiresAt < larger.expiresAt);
  assert.ok(await loadPageEntry({ ...scope, value, redis: null }) === value);
  assert.equal(await loadPageEntry({ ...scope, value, redis: null, maxBytes: 32 * MiB }), null);
  let observed;
  assert.equal(await storePageEntry({ ...scope, entry: larger, ttlMs, redis: null, maxBytes: 32 * MiB,
    onOversize: (bytes) => { observed = bytes; }, publish: assert.fail }), false);
  assert.equal(observed, 32 * MiB + 1);
  assert.equal(await storePageEntry({ ...scope, entry, ttlMs: 0, publish: assert.fail }), false);
  const stale = { expiresAt: Date.now(), value: {} };
  assert.equal(await storePageEntry({ ...scope, entry: stale, ttlMs, publish: assert.fail }), false);
  assert.equal(await loadPageEntry({ ...scope, value: stale }), null);
});

test('64 MiB of UTF-8 round trips through immutable parts; missing, corrupt and foreign parts miss', async () => {
  const { parts, redis } = storage();
  const entry = entryOfSize(64 * MiB);
  let value;
  const publish = (manifest, remaining) => {
    assert.equal(parts.size, manifest.count);
    assert.ok(parts.size > 1 && remaining > 0 && remaining <= ttlMs);
    assert.equal(manifest.bytes, 64 * MiB);
    assert.equal(manifest.expiresAt, entry.expiresAt);
    assert.ok(Buffer.byteLength(JSON.stringify(manifest)) < 512);
    value = manifest;
    return true;
  };
  assert.equal(await storePageEntry({ ...scope, entry, ttlMs, redis, publish }), true);
  const read = (options) => loadPageEntry({ ...scope, value, redis, ...options });
  const loaded = await read();
  assert.ok(loaded?.value.every((part, i) => part === entry.value[i]));
  assert.equal(await read({ key: 'other' }), null);
  assert.equal(await read({ namespace: 'other' }), null);
  assert.equal(await read({ redis: null }), null);
  for (const invalid of [{ bytes: 64 * MiB + 1 }, { count: 999 }, { expiresAt: 0 }, { id: 'foreign:key' }]) {
    assert.equal(await read({ value: { ...value, ...invalid }, redis: assert.fail }), null);
  }
  const first = parts.keys().next().value;
  parts.set(first, parts.get(first).replace('x', 'z'));
  assert.equal(await read(), null);
  parts.delete(first);
  assert.equal(await read(), null);
  entry.value[2] += 'x';
  assert.equal(await storePageEntry({ ...scope, entry, ttlMs, redis: assert.fail, publish: assert.fail }), false);
});

test('interrupted or expired writes never publish; a rejected generation only removes its own parts', async (t) => {
  const { parts, redis } = storage();
  const entry = entryOfSize(32 * MiB + 1);
  const write = (publish, command = redis) => storePageEntry({ ...scope, entry, ttlMs, redis: command, publish });
  assert.equal(await write(assert.fail, (args) => args[0] === 'SET' && parts.size === 1 ? null : redis(args)), false);
  assert.equal(parts.size, 0);
  assert.equal(await write(() => true), true);
  const existing = [...parts.keys()];
  assert.equal(await write(() => false), false);
  assert.deepEqual([...parts.keys()], existing);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  assert.equal(await write(assert.fail, (args) => {
    now = entry.expiresAt;
    return redis(args);
  }), false);
  assert.deepEqual([...parts.keys()], existing);
});

test('same verified key coalesces in memory; each waiter rechecks access and returns its own outcome', async () => {
  const ready = signal();
  const release = signal();
  const flight = (read, build = assert.fail) => withCacheFlight({ ...scope, redis: null, read, build });
  const leader = flight(() => null, async () => {
    ready.resolve();
    await release.promise;
    return 'leader-only';
  });
  await ready.promise;
  const checks = [];
  const other = flight(() => { checks.push('other'); return 'own-hit'; });
  const denied = flight(() => { checks.push('denied'); throw new Error('access denied'); });
  const different = await withCacheFlight({ ...scope, namespace: 'separate', read: () => null, build: () => 'own' });
  assert.equal(different, 'own');
  assert.deepEqual(checks, []);
  release.resolve();
  await assert.rejects(denied, /access denied/);
  assert.equal(await other, 'own-hit');
  assert.equal(await leader, 'leader-only');
  assert.deepEqual(checks.sort(), ['denied', 'other']);
});

test('a failed leader wakes waiters to re-elect, without passing its rejection or result', async () => {
  const release = signal();
  const read = () => null;
  const leader = withCacheFlight({ ...scope, read, build: async () => {
    await release.promise;
    throw new Error('leader-only failure');
  } });
  let reads = 0;
  const waiter = withCacheFlight({ ...scope, read: () => { reads++; return null; }, build: () => 'rebuilt' });
  release.resolve();
  await assert.rejects(leader, /leader-only failure/);
  assert.equal(await waiter, 'rebuilt');
  assert.ok(reads > 0);
});

test('a waiter deadline neither cancels nor unlocks the current build', async () => {
  const release = signal();
  const leader = withCacheFlight({ ...scope, read: () => null, build: () => release.promise });
  for (const ms of [-1, 20]) {
    await assert.rejects(withCacheFlight({ ...scope, deadlineAt: Date.now() + ms, read: assert.fail, build: assert.fail }),
      { code: 'draft_preview_timeout', statusCode: 504 });
  }
  const waiting = withCacheFlight({ ...scope, read: () => 'after', build: assert.fail });
  release.resolve('own');
  assert.equal(await leader, 'own');
  assert.equal(await waiting, 'after');
});

test('a Redis lease holder reads again after acquisition to close the miss/lock race', async () => {
  let published = false;
  let token;
  let released = false;
  const redis = async (args) => {
    if (args[0] === 'SET') {
      assert.deepEqual(args.slice(3, 5), ['NX', 'PX']);
      assert.ok(args[5] > 0 && args[5] <= ttlMs);
      token = args[2];
      published = true;
      return 'OK';
    }
    assert.equal(args[0], 'EVAL');
    assert.equal(args[4], token);
    released = true;
    return 1;
  };
  const result = await withCacheFlight({ ...scope, redis, deadlineAt: Date.now() + ttlMs,
    read: () => published ? 'verified' : null, build: assert.fail });
  assert.equal(result, 'verified');
  assert.equal(released, true);
});

const container = process.env.CMDP_REPORT_PAGE_REDIS_TEST_CONTAINER;
function redisCli(parts) {
  // Pass large SET arguments via stdin without exceeding the operating system's argv limit.
  const args = parts.map(String);
  const payload = args[0] === 'SET' ? args[2] : undefined;
  if (payload !== undefined) args[2] = 'payload_stdin';
  const input = payload !== undefined ? ['-X', 'payload_stdin'] : [];
  return new Promise((resolve, reject) => {
    const child = execFile('docker', ['exec', '-i', container, 'redis-cli', '--json', '-e', ...input, ...args],
      { timeout: 10_000, maxBuffer: 4 * MiB }, (error, stdout) => {
        if (error) return reject(error);
        try { resolve(JSON.parse(stdout)); } catch { reject(new Error('Invalid redis-cli response.')); }
      });
    child.stdin.on('error', reject);
    child.stdin.end(payload);
  });
}

test('Redis publishes a complete manifest, expires every part, and misses after eviction', { skip: !container }, async () => {
  const namespace = randomUUID();
  const target = namespace + ':runtime:page';
  const keys = [];
  const address = { namespace, key: 'page', redis: (args) => {
    if (args[0] === 'SET') keys.push(args[1]);
    return redisCli(args);
  } };
  const entry = entryOfSize(32 * MiB + 1);
  const publish = async (value, remaining) => {
    assert.equal(await redisCli(['GET', target]), null);
    return await redisCli(['SET', target, JSON.stringify(value), 'PX', remaining]) === 'OK';
  };
  try {
    assert.equal(await storePageEntry({ ...address, entry, ttlMs, publish }), true);
    const value = JSON.parse(await redisCli(['GET', target]));
    assert.equal(value.count, keys.length);
    const ttls = await redisCli(['EVAL', "local t={} for i,k in ipairs(KEYS) do t[i]=redis.call('PTTL',k) end return t",
      keys.length + 1, target, ...keys]);
    assert.ok(ttls.every((ttl) => ttl > 0 && ttl <= ttlMs));
    const loaded = await loadPageEntry({ ...address, value });
    assert.ok(loaded?.value.every((part, i) => part === entry.value[i]));
    await redisCli(['DEL', keys[0]]);
    assert.equal(await loadPageEntry({ ...address, value }), null);
  } finally {
    await redisCli(['DEL', target, ...keys]);
  }
});

test('independent workers use one Redis build and a late release cannot delete the next lease', { skip: !container }, async () => {
  const namespace = randomUUID();
  const ready = signal();
  const contended = signal();
  const release = signal();
  let lease;
  const options = { namespace, key: 'page', deadlineAt: Date.now() + 15_000, redis: async (args) => {
    const result = await redisCli(args);
    if (args[0] === 'SET') {
      lease = args[1];
      if (result === null) contended.resolve();
    }
    return result;
  } };
  let published = false;
  const leader = withCacheFlight({ ...options, read: () => null, build: async () => {
    ready.resolve();
    await release.promise;
    published = true;
    return 'leader';
  } });
  try {
    await Promise.race([ready.promise, leader]);
    const waiter = peerFlight({ ...options, read: () => published ? 'own-read' : null, build: assert.fail });
    await Promise.race([contended.promise, waiter, leader]);
    assert.ok(await redisCli(['PTTL', lease]) > 0);
    await redisCli(['SET', lease, 'successor', 'PX', 10_000]);
    release.resolve();
    assert.deepEqual(await Promise.all([leader, waiter]), ['leader', 'own-read']);
    assert.equal(await redisCli(['GET', lease]), 'successor');
  } finally {
    release.resolve();
    if (lease) await redisCli(['DEL', lease]);
  }
});
