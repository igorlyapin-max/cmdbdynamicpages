import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  areReportSourceVersionsCurrent, getReportSource, getReportSourceVersion, putReportSource,
  releaseReportSourceLease, reportSnapshotCommitScript, reportSourceVersionCheckArgs, REPORT_SOURCE_VERSION_PREDICATE,
  takeReportSourceLease
} from '../../scripts/report-source-redis.mjs';

const ENTRY_LIMIT = 8 * 1024 * 1024;
const makeEntry = (startedAt, text = 'row') => ({ startedAt, rows: [text], savedRestCalls: 1 });

function fullEntry(startedAt, expiresAt) {
  const base = makeEntry(startedAt, '');
  const overhead = Buffer.byteLength(JSON.stringify({ ...base, expiresAt }));
  return makeEntry(startedAt, 'x'.repeat(ENTRY_LIMIT - overhead));
}

test('passes isolated source keys, normalizes the expiry and returns Redis statuses', async () => {
  const entry = { ...makeEntry(100), expiresAt: 200 };
  const calls = [];
  let reply;
  const command = async (parts) => { calls.push(parts); return reply; };

  for (reply of ['stored', 'entry_too_large', 'capacity', 'superseded', 'expired']) {
    assert.equal(await putReportSource(command, 'test', 'key', entry, 300), reply);
  }
  const [operation, , numKeys, hash, id, start, expiry, payload] = calls[0];
  assert.equal(operation, 'EVAL');
  assert.equal(numKeys, 1);
  assert.match(hash, /^test:source-v1:\{[a-f0-9]{64}\}$/);
  assert.match(id, /^[a-f0-9]{64}$/);
  assert.deepEqual([start, expiry], [100, 300]);
  assert.deepEqual(JSON.parse(payload), { ...entry, expiresAt: 300 });
  assert.equal(entry.expiresAt, 200);

  reply = payload;
  assert.deepEqual(await getReportSource(command, 'test', 'key'), { ...entry, expiresAt: 300 });
  assert.deepEqual(calls.at(-1).slice(2), [1, hash, id]);
  reply = null;
  assert.equal(await getReportSource(command, 'other', 'key'), null);
  assert.notEqual(calls.at(-1)[3], hash);
  assert.equal(calls.at(-1)[4], id);
  assert.equal(await getReportSource(command, 'test', 'other'), null);
  assert.equal(calls.at(-1)[3], hash);
  assert.notEqual(calls.at(-1)[4], id);
});

test('limits serialized UTF-8 bytes before sending a write', async () => {
  const expiresAt = 300;
  let calls = 0;
  const command = async (parts) => {
    calls += 1;
    assert.equal(Buffer.byteLength(parts.at(-1)), ENTRY_LIMIT);
    return 'stored';
  };
  assert.equal(await putReportSource(command, 'test', 'key', fullEntry(100, expiresAt), expiresAt), 'stored');
  const wideEntry = makeEntry(100, '\u00e9'.repeat(ENTRY_LIMIT / 2));
  assert.equal(await putReportSource(command, 'test', 'key', wideEntry, expiresAt), 'entry_too_large');
  assert.equal(calls, 1);
});

test('Redis errors propagate without fallback; malformed replies do not expose the payload', async () => {
  const error = new Error('offline');
  const unavailable = async () => { throw error; };
  await assert.rejects(getReportSource(unavailable, 'test', 'key'), (err) => err === error);
  await assert.rejects(putReportSource(unavailable, 'test', 'key', makeEntry(100), 300), (err) => err === error);
  await assert.rejects(getReportSource(async () => 'broken-private-source', 'test', 'key'), {
    message: 'Invalid Redis report source entry.'
  });
  await assert.rejects(putReportSource(async () => 1, 'test', 'key', makeEntry(100), 300), /invalid redis report source write/i);
  await assert.rejects(putReportSource(unavailable, 'test', 'key', makeEntry('100'), 300), /integer Unix milliseconds/);
});

test('normalizes retained writes and rejects invalid durations before contacting Redis', async () => {
  const entry = { ...makeEntry(100), freshUntil: 999, retainUntil: 999, version: 'caller-version' };
  let calls = 0;
  const command = async (args) => {
    calls += 1;
    const [, , , , , startedAt, freshUntil, data, retainUntil, metadata] = args;
    assert.deepEqual([startedAt, freshUntil, retainUntil], [100, 300, 400]);
    const record = JSON.parse(data);
    assert.match(record.version, /^[a-f\d-]{36}$/);
    assert.deepEqual(record, {
      ...makeEntry(100), freshUntil: 300, expiresAt: 300, retentionCap: 500, version: record.version
    });
    assert.equal(metadata, `100:300:500:${record.version}`);
    return 'stored';
  };
  assert.equal(await putReportSource(command, 'ns', 'key', entry, 300, { retainUntil: 400, retentionCap: 500 }), 'stored');
  await assert.rejects(putReportSource(command, 'ns', 'key', entry, 300, { retainUntil: 299 }), /retention must satisfy/);
  await assert.rejects(putReportSource(command, 'ns', 'key', entry, 300, { retainUntil: 400, retentionCap: 399 }), /retention must satisfy/);
  await assert.rejects(putReportSource(command, 'ns', 'key', entry, 300, { version: 'not-uuid' }), /version must be a UUID/);
  await assert.rejects(putReportSource(command, 'ns', 'key', entry, 300, { leaseToken: '' }), /requires a token/);
  await assert.rejects(getReportSource(command, 'ns', 'key', { retainForMs: -1 }), /retention duration/);
  await assert.rejects(takeReportSourceLease(command, 'ns', 'key', 'owner', 0), /positive integer duration/);
  await assert.rejects(releaseReportSourceLease(command, 'ns', 'key', ''), /requires a token/);
  assert.equal(calls, 1);
  assert.equal(entry.version, 'caller-version');
});

test('validates up to 1024 source version references in one metadata-only call', async () => {
  const version = randomUUID();
  const ref = ['entry', version];
  let calls = 0;
  const command = async (args) => {
    calls += 1;
    assert.equal(args[0], 'EVAL');
    assert.equal(args[2], 1);
    assert.equal(args.length, 4 + 2 * 1024);
    assert.match(args[4], /^[a-f0-9]{64}$/);
    assert.equal(args[5], version);
    assert.equal(args.at(-1), version);
    assert.match(args[1], /HGET', key, metaField/);
    assert.doesNotMatch(args[1], /HGET', key, dataField/);
    assert.ok(args[1].includes(REPORT_SOURCE_VERSION_PREDICATE), 'the read-only fence uses the snapshot CAS predicate');
    assert.match(args[1], /redis.call\('TIME'\)/);
    return 1;
  };
  assert.equal(await areReportSourceVersionsCurrent(command, 'ns', []), true);
  assert.equal(await areReportSourceVersionsCurrent(command, 'ns', Array(1024).fill(ref)), true);
  await assert.rejects(areReportSourceVersionsCurrent(command, 'ns', Array(1025).fill(ref)), /at most 1024/);
  await assert.rejects(areReportSourceVersionsCurrent(command, 'ns', [['entry', 'not-uuid']]), /UUID/);
  assert.equal(calls, 1);
});

test('prepares the snapshot CAS fence with the same hash and ordered UUID references as a read-only check', async () => {
  const refs = [['first', randomUUID()], ['second', randomUUID()]];
  const { hash, args } = reportSourceVersionCheckArgs('ns', refs);
  assert.match(hash, /^ns:source-v1:\{[a-f0-9]{64}\}$/);
  assert.notEqual(args[0], args[2]);
  assert.deepEqual([args[1], args[3]], refs.map(([, version]) => version));
  assert.deepEqual(reportSourceVersionCheckArgs('ns', []), { hash, args: [] });
  assert.equal(await areReportSourceVersionsCurrent(async (parts) => {
    assert.deepEqual(parts.slice(2), [1, hash, ...args]);
    return 0;
  }, 'ns', refs), false);
  const unavailable = new Error('connection closed');
  await assert.rejects(areReportSourceVersionsCurrent(async () => { throw unavailable; }, 'ns', refs),
    (error) => error === unavailable);
  await assert.rejects(areReportSourceVersionsCurrent(async () => '0', 'ns', refs), /Invalid Redis/);
});

test('waits by scan start and reads only the exact selected version', async () => {
  const version = randomUUID();
  const boundary = 200;
  await getReportSourceVersion(async ([, script, , , , start]) => {
    assert.equal(start, boundary);
    assert.match(script, /startedAt < tonumber\(ARGV\[2\]\)/);
    assert.doesNotMatch(script, /HGET', key, dataField/);
    return version;
  }, 'ns', 'key', { startedAfter: boundary });
  assert.equal(await getReportSource(async ([, script, , , , retain, expected, start]) => {
    assert.deepEqual([retain, expected, start], [500, version, boundary]);
    assert.match(script, /version ~= ARGV\[3\][\s\S]*startedAt < tonumber\(ARGV\[4\]\)[\s\S]*HGET', key, dataField/);
    return null;
  }, 'ns', 'key', { retainForMs: 500, expectedVersion: version, startedAfter: boundary }), null);
});

const container = process.env.CMDP_REPORT_SOURCE_REDIS_TEST_CONTAINER;
const legacyContainer = process.env.CMDP_REPORT_SOURCE_REDIS_LEGACY_TEST_CONTAINER;

function redisCli(args, target = container) {
  // redis-cli -x uses stdin for the last argument, including an 8 MiB payload.
  return new Promise((resolve, reject) => {
    const child = execFile('docker', ['exec', '-i', target, 'redis-cli', '--json', '-x', ...args.slice(0, -1).map(String)],
      { maxBuffer: 16 * 1024 * 1024, timeout: 15_000 }, (error, stdout) => {
        if (error) return reject(error);
        try {
          if (stdout.startsWith('error:')) return reject(new Error(JSON.parse(stdout.slice(6))));
          resolve(JSON.parse(stdout));
        } catch (parseError) { reject(parseError); }
      });
    child.stdin.on('error', reject);
    child.stdin.end(String(args.at(-1)));
  });
}

test('real Redis: snapshot EVAL atomically fences shared versions, freshness and deadline', {
  skip: !container, timeout: 30_000
}, async (t) => {
  const namespace = `test-report-source-cas-${randomUUID()}`;
  const keys = ['state', 'snapshot', 'index'].map((key) => `${namespace}:${key}`);
  const [stateKey, snapshotKey, indexKey] = keys;
  const version = randomUUID();
  const replacement = randomUUID();
  const refs = (expected) => reportSourceVersionCheckArgs(namespace, [['source', expected]]);
  const { hash, args: [id] } = refs(version);
  t.after(() => redisCli(['DEL', ...keys, hash]));
  const [seconds, micros] = await redisCli(['EVAL', "return redis.call('TIME')", 0, 'sample']);
  const now = Number(seconds) * 1000 + Math.floor(Number(micros) / 1000);
  const freshUntil = now + 60_000;
  const retainUntil = now + 120_000;
  const put = (startedAt, sourceVersion) => putReportSource(redisCli, namespace, 'source', makeEntry(startedAt), freshUntil,
    { version: sourceVersion, retainUntil });
  assert.equal(await put(now, version), 'stored');
  const script = reportSnapshotCommitScript(true);
  const generation = 'ready:initial';
  const commit = ({ expected = version, current = null, next, deadline = freshUntil }) =>
    redisCli(['EVAL', script, 4, ...keys, hash, current === null ? '' : generation,
      next, next, deadline, current === null ? 'missing' : 'value', current ?? '', generation, ...refs(expected).args]);
  const assertOriginal = async () => {
    assert.deepEqual(await redisCli(['MGET', stateKey, snapshotKey]), [generation, 'original']);
    assert.deepEqual(await redisCli(['SMEMBERS', indexKey]), ['original']);
  };
  assert.equal(await commit({ expected: replacement, next: 'rejected-first-write' }), -2);
  assert.equal(await redisCli(['EXISTS', ...keys]), 0);
  assert.equal(await commit({ next: 'original' }), 1);
  assert.equal(await put(now + 1, replacement), 'stored');
  assert.equal(await commit({ current: 'original', next: 'rotated' }), -2);
  await assertOriginal();
  assert.equal(await commit({ current: 'original', next: 'timeout', deadline: now }), -1,
    'deadline wins over a stale version');
  await assertOriginal();
  assert.equal(await commit({ current: 'wrong-revision', next: 'conflict', expected: replacement }), 0);
  await assertOriginal();

  // Backdate freshness only, then restore the metadata field expiry reset by HSET.
  const metaField = `m:${id}`;
  await redisCli(['HSET', hash, metaField, `${now + 1}:${now - 1}:${retainUntil}:${replacement}`]);
  assert.deepEqual(await redisCli(['HPEXPIREAT', hash, retainUntil, 'FIELDS', 1, metaField]), [1]);
  assert.deepEqual(await redisCli(['HPEXPIRETIME', hash, 'FIELDS', 2, `d:${id}`, metaField]), [retainUntil, retainUntil]);
  assert.equal(await commit({ current: 'original', next: 'expired-but-retained', expected: replacement }), -2);
  await assertOriginal();
  await redisCli(['SET', hash, 'wrong-type']);
  assert.equal(await commit({ current: 'original', next: 'invalid-source', expected: replacement }), -3);
  await assertOriginal();
});

test('real Redis: source quota, freshness, namespace isolation and absolute expiry', {
  skip: !container, timeout: 60_000
}, async (t) => {
  const prefix = `test-report-source-${randomUUID()}`;
  const hashes = new Set();
  const command = (parts) => { hashes.add(parts[3]); return redisCli(parts); };
  t.after(async () => { if (hashes.size) await redisCli(['DEL', ...hashes]); });

  await t.test('a 600-hour source TTL does not wrap at the signed 32-bit millisecond boundary', async () => {
    const namespace = `${prefix}:long-ttl`;
    const startedAt = Date.now();
    const expiresAt = startedAt + 600 * 3600 * 1000;
    assert.equal(await putReportSource(command, namespace, 'entry', makeEntry(startedAt), expiresAt), 'stored');
    assert.equal((await getReportSource(command, namespace, 'entry')).expiresAt, expiresAt);
    const [hash] = hashes;
    const fields = await redisCli(['HKEYS', hash]);
    assert.equal(await redisCli(['PEXPIRETIME', hash]), expiresAt);
    assert.deepEqual(await redisCli(['HPEXPIRETIME', hash, 'FIELDS', 2, ...fields]), [expiresAt, expiresAt]);
  });

  await t.test('refresh wins and reads and rejected writes never extend expiry', async () => {
    const namespace = `${prefix}:freshness`;
    const now = Date.now();
    const expiresAt = now + 2_000;
    assert.equal(await putReportSource(command, namespace, 'entry', makeEntry(now - 2), now + 10_000), 'stored');
    const fresh = makeEntry(now - 1, 'fresh');
    assert.equal(await putReportSource(command, namespace, 'entry', fresh, expiresAt), 'stored');
    const hash = [...hashes].at(-1);
    assert.equal(await putReportSource(command, namespace, 'entry', makeEntry(now - 2), now + 10_000), 'superseded');
    assert.equal(await putReportSource(command, namespace, 'entry', makeEntry(now - 1), now + 10_000), 'superseded');
    assert.equal(await putReportSource(command, namespace, 'other', makeEntry(now - 2), now - 1), 'expired');
    assert.deepEqual(await getReportSource(command, namespace, 'entry'), { ...fresh, expiresAt });
    assert.equal(await getReportSource(command, `${namespace}:isolated`, 'entry'), null);
    assert.equal(await redisCli(['PEXPIRETIME', hash]), expiresAt);
    const fields = await redisCli(['HKEYS', hash]);
    assert.equal(fields.length, 2);
    assert.deepEqual(await redisCli(['HPEXPIRETIME', hash, 'FIELDS', 2, ...fields]), [expiresAt, expiresAt]);
    const keeper = makeEntry(now, 'keeper');
    const keeperExpiry = now + 20_000;
    assert.equal(await putReportSource(command, namespace, 'keeper', keeper, keeperExpiry), 'stored');
    await delay(Math.max(0, expiresAt - Date.now() + 25));
    assert.deepEqual(await redisCli(['HPEXPIRETIME', hash, 'FIELDS', 2, ...fields]), [-2, -2]);
    assert.equal(await getReportSource(command, namespace, 'entry'), null);
    assert.deepEqual(await getReportSource(command, namespace, 'keeper'), { ...keeper, expiresAt: keeperExpiry });
  });

  await t.test('concurrent admission stays at 64 MiB, replacement and expiration release bytes', async () => {
    const namespace = `${prefix}:quota`;
    const now = Date.now();
    const expiresAt = now + 60_000;
    const full = fullEntry(now, expiresAt);
    for (let index = 0; index < 7; index += 1) {
      assert.equal(await putReportSource(command, namespace, `base-${index}`, full, expiresAt), 'stored');
    }
    const keys = ['race-1', 'race-2', 'race-3'];
    const results = await Promise.all(keys.map((key) => putReportSource(command, namespace, key, full, expiresAt)));
    assert.deepEqual(results.toSorted(), ['capacity', 'capacity', 'stored']);
    const winner = keys[results.indexOf('stored')];
    assert.equal(await putReportSource(command, namespace, 'extra', makeEntry(now), expiresAt), 'capacity');
    assert.equal(await putReportSource(command, namespace, winner, makeEntry(now + 1), expiresAt), 'stored');
    assert.equal(await putReportSource(command, namespace, 'extra', makeEntry(now), expiresAt), 'stored');

    const shortExpiry = Date.now() + 2_000;
    assert.equal(await putReportSource(command, namespace, 'base-0', fullEntry(now + 1, shortExpiry), shortExpiry), 'stored');
    assert.equal(await putReportSource(command, namespace, 'extra-large', full, expiresAt), 'capacity');
    await delay(Math.max(0, shortExpiry - Date.now() + 25));
    assert.equal(await putReportSource(command, namespace, 'extra-large', full, expiresAt), 'stored');
    assert.equal(await getReportSource(command, namespace, 'base-0'), null);
  });

  await t.test('metadata is bounded and an orphan payload is deleted before admitting a write', async () => {
    const namespace = `${prefix}:count`;
    const now = Date.now();
    const expiresAt = now + 60_000;
    const capture = (parts) => { hashes.add(parts[3]); return 'stored'; };
    await putReportSource(capture, namespace, 'capture-address', makeEntry(now), expiresAt);
    const hash = [...hashes].at(-1);
    // Seed the bounded hash in one Redis call instead of spawning 1024 CLIs.
    const seed = `for i = 1, 1024 do
        redis.call('HSET', KEYS[1], 'm:' .. i, ARGV[1], 'd:' .. i, ARGV[3])
        redis.call('HPEXPIREAT', KEYS[1], ARGV[2], 'FIELDS', 2, 'm:' .. i, 'd:' .. i)
      end
      return redis.call('PEXPIREAT', KEYS[1], ARGV[2])`;
    assert.equal(await redisCli(['EVAL', seed, 1, hash, now, expiresAt, '{}']), 1);
    assert.equal(await putReportSource(command, namespace, 'entry', makeEntry(now), expiresAt), 'capacity');
    assert.equal(await redisCli(['HLEN', hash]), 2048);
    assert.equal(await redisCli(['HDEL', hash, 'm:1']), 1);
    assert.equal(await putReportSource(command, namespace, 'entry', makeEntry(now), expiresAt), 'stored');
    assert.equal(await redisCli(['HEXISTS', hash, 'd:1']), 0);
    assert.equal(await redisCli(['HLEN', hash]), 2048);
  });
});

test('real Redis: concurrent reads extend retention, preserve versions and never serve stale sources', {
  skip: !container, timeout: 15_000
}, async (t) => {
  const namespace = `test-report-source-${randomUUID()}:retention`;
  let hash;
  let id;
  const command = (parts) => { [, , , hash, id] = parts; return redisCli(parts); };
  t.after(async () => { if (hash) await redisCli(['DEL', hash]); });
  const startedAt = Date.now();
  const freshUntil = startedAt + 2_000;
  const retainUntil = freshUntil + 400;
  const retentionCap = freshUntil + 2_500;
  const entry = makeEntry(startedAt);

  assert.equal(await putReportSource(command, namespace, 'entry', entry, freshUntil, { retainUntil, retentionCap }), 'stored');
  const first = await getReportSource(command, namespace, 'entry');
  assert.deepEqual(first, { ...entry, expiresAt: freshUntil, freshUntil, retainUntil, retentionCap, version: first.version });
  assert.equal(await getReportSourceVersion(command, namespace, 'entry'), first.version);
  const [long, short] = await Promise.all([
    getReportSource(command, namespace, 'entry', { retainForMs: 60_000 }),
    getReportSource(command, namespace, 'entry', { retainForMs: 1 })
  ]);
  assert.deepEqual(long, { ...first, retainUntil: retentionCap });
  assert.equal(short.version, first.version);
  assert.ok(short.retainUntil === retainUntil || short.retainUntil === retentionCap);
  assert.equal((await getReportSource(command, namespace, 'entry', { retainForMs: 1 })).retainUntil, retentionCap);
  const entryId = id;
  const expiry = () => redisCli(['HPEXPIRETIME', hash, 'FIELDS', 2, `d:${entryId}`, `m:${entryId}`]);
  assert.deepEqual(await expiry(), [retentionCap, retentionCap]);
  assert.equal(await redisCli(['PEXPIRETIME', hash]), retentionCap);
  assert.equal(await putReportSource(command, namespace, 'keeper', makeEntry(startedAt), retentionCap + 20_000), 'stored');
  assert.equal(await getReportSourceVersion(command, namespace, 'keeper'), null);

  await delay(Math.max(0, freshUntil - Date.now() + 25));
  assert.equal(await getReportSource(command, namespace, 'entry', { retainForMs: 60_000 }), null);
  assert.equal(await getReportSource(command, namespace, 'entry'), null);
  assert.equal(await getReportSourceVersion(command, namespace, 'entry'), null);
  assert.equal(await areReportSourceVersionsCurrent(command, namespace, [['entry', first.version]]), false);
  assert.deepEqual(await expiry(), [retentionCap, retentionCap]);
  await delay(Math.max(0, retentionCap - Date.now() + 25));
  assert.equal(await getReportSourceVersion(command, namespace, 'entry'), null);
  assert.equal(await areReportSourceVersionsCurrent(command, namespace, [['entry', first.version]]), false);
  assert.deepEqual(await expiry(), [-2, -2]);

  const newExpiry = Date.now() + 10_000;
  assert.equal(await putReportSource(command, namespace, 'entry', entry, newExpiry, {}), 'stored');
  const replacement = await getReportSource(command, namespace, 'entry', { retainForMs: 60_000 });
  assert.notEqual(replacement.version, first.version);
  assert.equal(replacement.retainUntil, newExpiry);
  assert.equal(await redisCli(['PEXPIRETIME', hash]), retentionCap + 20_000);
});

test('real Redis: leases admit one owner and a late release cannot delete a successor', {
  skip: !container, timeout: 15_000
}, async (t) => {
  const namespace = `test-report-source-${randomUUID()}:lease`;
  const keys = new Set();
  const command = (parts) => {
    if (parts[0] === 'SET') keys.add(parts[1]);
    else for (const key of parts.slice(3, 3 + parts[2])) keys.add(key);
    return redisCli(parts);
  };
  t.after(async () => { if (keys.size) await redisCli(['DEL', ...keys]); });
  const leaseMs = 1_500;
  const attempts = await Promise.all(['first', 'second'].map((token) =>
    takeReportSourceLease(command, namespace, 'entry', token, leaseMs)));
  assert.equal(attempts.filter(Boolean).length, 1);
  const winner = attempts[0] ? 'first' : 'second';
  const loser = attempts[0] ? 'second' : 'first';
  assert.equal(await releaseReportSourceLease(command, namespace, 'entry', loser), false);
  const [leaseKey] = keys;
  const ttl = await redisCli(['PTTL', leaseKey]);
  assert.ok(ttl > 0 && ttl <= leaseMs);
  await delay(ttl + 25);
  assert.equal(await takeReportSourceLease(command, namespace, 'entry', 'successor', 5_000), true);
  assert.equal(await releaseReportSourceLease(command, namespace, 'entry', winner), false);
  assert.equal(await takeReportSourceLease(command, namespace, 'entry', loser, 5_000), false);
  const startedAt = Date.now();
  const freshUntil = startedAt + 10_000;
  const version = randomUUID();
  assert.equal(await putReportSource(command, namespace, 'entry', { ...makeEntry(startedAt), completedAt: startedAt + 2 }, freshUntil,
    { version, leaseToken: 'successor' }), 'stored');
  assert.equal(await putReportSource(command, namespace, 'entry', makeEntry(startedAt + 1), freshUntil,
    { leaseToken: winner }), 'superseded');
  assert.equal(await getReportSourceVersion(command, namespace, 'entry'), version);
  assert.equal(await getReportSourceVersion(command, namespace, 'entry', { startedAfter: startedAt + 1 }), null);
  assert.equal(await getReportSource(command, namespace, 'entry', { startedAfter: startedAt + 1 }), null);
  assert.equal(await getReportSource(command, namespace, 'entry', { expectedVersion: randomUUID() }), null);
  assert.equal((await getReportSource(command, namespace, 'entry', { expectedVersion: version, startedAfter: startedAt })).version, version);
  const otherVersion = randomUUID();
  assert.equal(await putReportSource(command, namespace, 'other', makeEntry(startedAt), freshUntil, { version: otherVersion }), 'stored');
  assert.equal(await areReportSourceVersionsCurrent(command, namespace, [['entry', version], ['other', otherVersion]]), true);
  assert.equal(await areReportSourceVersionsCurrent(command, namespace, [['entry', version], ['other', version]]), false);
  const ordered = { ...makeEntry(startedAt), readOrder: 12 };
  const updated = randomUUID();
  assert.equal(await putReportSource(command, namespace, 'entry', ordered, freshUntil,
    { version: updated, leaseToken: 'successor' }), 'stored', 'same millisecond refresh must replace the source');
  const oversized = { ...ordered, readOrder: 13, value: 'z'.repeat(8 * 1024 * 1024) };
  assert.equal(await putReportSource(command, namespace, 'entry', oversized, freshUntil,
    { leaseToken: winner }), 'superseded');
  assert.equal(await getReportSourceVersion(command, namespace, 'entry'), updated);
  assert.equal(await putReportSource(command, namespace, 'entry', oversized, freshUntil,
    { leaseToken: 'successor' }), 'entry_too_large');
  assert.equal(await getReportSourceVersion(command, namespace, 'entry'), null);
  assert.equal(await areReportSourceVersionsCurrent(command, namespace, [['entry', updated]]), false);
  assert.equal(await getReportSourceVersion(command, namespace, 'other'), otherVersion);
  assert.equal(await releaseReportSourceLease(command, namespace, 'entry', 'successor'), true);
  assert.equal(await releaseReportSourceLease(command, namespace, 'entry', 'successor'), false);
  assert.equal(await putReportSource(command, namespace, 'entry', makeEntry(startedAt + 1), freshUntil,
    { leaseToken: 'successor' }), 'superseded');
});

// Use Redis < 7.4 or a disposable Redis with both hash-expiry commands disabled.
test('real Redis without hash field expiry: fails closed without retaining any payload', {
  skip: !legacyContainer, timeout: 20_000
}, async () => {
  const namespace = `test-report-source-unsupported-${randomUUID()}`;
  let hash;
  const command = (parts) => { hash = parts[3]; return redisCli(parts, legacyContainer); };
  const now = Date.now();
  await assert.rejects(putReportSource(command, namespace, 'entry', makeEntry(now), now + 20_000), /requires HPEXPIREAT/);
  assert.equal(await redisCli(['EXISTS', hash], legacyContainer), 0);
  await assert.rejects(getReportSource(command, namespace, 'entry'), /Unknown Redis command/i);
});
