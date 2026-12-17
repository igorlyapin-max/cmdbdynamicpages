import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { REPORT_CACHE_LIMITS } from '../../scripts/report-cache-policy.mjs';
import { verifiedKeys } from '../../scripts/report-source-redis-v2.mjs';
import {
  areReportSourceVersionsCurrent, countVerifiedResult, getReportSource, getReportSourceVersion, getVerifiedCacheStats, getVerifiedCacheHour, putReportSource,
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

const verifiedNamespace = { name: 'test:verified-v2', version: 'v2' };
const limits = { ...REPORT_CACHE_LIMITS, maxSourceMiB: 16, maxEntries: 100, maxEntryMiB: 1 };
const MiB = 1024 * 1024;

test('a configured :verified-v2 suffix cannot switch ordinary sources, leases or snapshot checks to v2', async () => {
  const prefix = 'demo:verified-v2';
  const namespace = { name: prefix, version: 'v1' };
  const refs = [['key', randomUUID()]];
  const calls = [];
  const command = async (args) => { calls.push(args); return 'stored'; };
  assert.equal(await putReportSource(command, namespace, 'key', makeEntry(100), 300), 'stored');
  assert.equal(await putReportSource(command, prefix, 'key', makeEntry(100), 300), 'stored');
  assert.deepEqual(calls[1], calls[0]);
  const [, script, count, hash, id, , , payload] = calls[0];
  assert.equal(count, 1);
  assert.match(hash, /^demo:verified-v2:source-v1:\{[a-f0-9]{64}\}$/);
  assert.doesNotMatch(script, /verified-v2:put/);
  assert.deepEqual(await getReportSource(async (args) => {
    assert.deepEqual(args.slice(2), [1, hash, id]);
    return payload;
  }, namespace, 'key'), { ...makeEntry(100), expiresAt: 300 });
  assert.deepEqual(reportSourceVersionCheckArgs(prefix, refs), { hash, args: [id, refs[0][1]] });
  assert.equal(await areReportSourceVersionsCurrent(async (args) => {
    assert.deepEqual(args.slice(2), [1, hash, id, refs[0][1]]);
    return 1;
  }, prefix, refs), true);
  assert.equal(await takeReportSourceLease(async (args) => {
    assert.equal(args[1], hash + ':lease:' + id);
    return 'OK';
  }, namespace, 'key', 'owner', 500), true);
  assert.throws(() => reportSourceVersionCheckArgs(namespace, Array(1025).fill(refs[0])), /at most 1024/);
  assert.throws(() => reportSourceVersionCheckArgs({ name: prefix, version: 'v3' }, refs), /version/);
  await assert.rejects(getVerifiedCacheHour(command, prefix), /verified-v2/);
  assert.equal(calls.length, 2);
});

test('verified-v2: binds the payload to its UUID and propagates extended freshness only up to versionUntil', async () => {
  const version = randomUUID();
  const entry = { ...makeEntry(100), readOrder: 7, version: randomUUID() };
  const retention = { limits, version, versionUntil: 600, retainUntil: 300, leaseToken: 'owner' };
  const calls = [];
  let reply = 'OK';
  const command = async (args) => { calls.push(args); return reply; };
  assert.equal(await takeReportSourceLease(command, verifiedNamespace, 'key', 'owner', 500), true);
  reply = 'stored';
  assert.equal(await putReportSource(command, verifiedNamespace, 'key', entry, 300, retention), 'stored');
  const [, script, keyCount, hash, ...rest] = calls[1];
  assert.equal(keyCount, 9);
  assert.match(hash, /^test:verified-v2:source-v2:\{[a-f0-9]{64}\}$/);
  assert.doesNotMatch(script, /HKEYS|HGETALL/);
  const id = rest[8];
  assert.equal(rest[7], hash + ':version-lru');
  assert.deepEqual(rest.slice(0, 7), ['payload', 'lru', 'expires', 'sizes', 'version-expiry', 'stats',
    'lease:' + id].map((suffix) => hash + ':' + suffix));
  assert.equal(rest[6], calls[0][1]);
  const payload = rest.at(-1);
  assert.deepEqual(rest.slice(9, -1), [100, 300, 600, version, 'owner', 7, 16 * MiB, 100, MiB, Buffer.byteLength(payload)]);
  assert.ok(payload.startsWith('{"version":"' + version + '"'));
  assert.notEqual(entry.version, version);
  reply = [payload, 600];
  const options = { retainForMs: 900, expectedVersion: version, startedAfter: 99 };
  assert.deepEqual(await getReportSource(command, verifiedNamespace, 'key', options), {
    ...entry, version, retentionCap: 600, freshUntil: 600, expiresAt: 600, retainUntil: 600
  });
  assert.deepEqual(calls[2].slice(2), [8, hash, ...rest.slice(0, 6), rest[7], id, 900, version, 99]);
  assert.match(calls[2][1], /string.sub\(payload[\s\S]*math.min\(versionUntil, startedAt \+ retainForMs\)[\s\S]*HPEXPIREAT/);
  reply = [payload.replace(version, randomUUID()), 500];
  assert.equal(await getReportSource(command, verifiedNamespace, 'key', options), null);
  reply = [payload, 601];
  await assert.rejects(getReportSource(command, verifiedNamespace, 'key'), /Invalid Redis/);
  await assert.rejects(putReportSource(command, verifiedNamespace, 'key', entry, 300,
    { ...retention, versionUntil: 299 }), /versionUntil/);
  await assert.rejects(putReportSource(command, verifiedNamespace, 'key', entry, 300,
    { ...retention, limits: { ...limits, maxEntries: 99 } }), /limits/);
  assert.equal(calls.length, 5);
});

test('verified-v2: reports evictions and refusal metrics, still registers an oversized UTF-8 source', async () => {
  const version = randomUUID();
  const decisions = [];
  const evictions = [];
  const retention = { limits, versionUntil: 600, version,
    onDecision: (decision) => decisions.push(decision), onEvict: (count) => evictions.push(count) };
  let observed;
  const result = await putReportSource(async (args) => {
    assert.equal(args.at(-1), '');
    assert.equal(args.at(-8), version);
    observed = args.at(-2);
    assert.ok(observed > MiB);
    return ['entry_too_large', 2, MiB, observed, 'bytes'];
  }, verifiedNamespace, 'key', makeEntry(100, '\u00e9'.repeat(MiB / 2)), 300, retention);
  assert.equal(result, 'entry_too_large');
  assert.deepEqual(decisions, [{ reason: result, observed, limit: MiB, unit: 'bytes' }]);
  for (const [reason, limit, measured, unit] of [
    ['capacity_bytes', 16 * MiB, 16 * MiB + 1, 'bytes'], ['capacity_entries', 100, 101, 'entries'],
    ['version_capacity', 200, 201, 'versions'], ['expired', 200, 201, 'ms']
  ]) {
    const command = async () => [reason, 0, limit, measured, unit];
    assert.equal(await putReportSource(command, verifiedNamespace, 'key', makeEntry(100), 300, retention), reason);
    assert.deepEqual(decisions.at(-1), { reason, limit, observed: measured, unit });
  }
  for (const reply of [['stored', 3], 'superseded']) {
    assert.equal(await putReportSource(async () => reply, verifiedNamespace, 'key', makeEntry(100), 300, retention),
      Array.isArray(reply) ? reply[0] : reply);
  }
  assert.deepEqual(evictions, [2, 3]);
  assert.equal(decisions.length, 5);
});

test('verified-v2: checks up to 100000 UUID references without accessing payloads', async () => {
  const version = randomUUID();
  const refs = Array(100000).fill(['source', version]);
  const { hash, args: [id] } = reportSourceVersionCheckArgs(verifiedNamespace, refs.slice(0, 1));
  const command = async (args) => {
    assert.doesNotMatch(args[1], /payload|HKEYS|HGETALL/);
    if (args.length === 6) {
      assert.deepEqual(args.slice(2, 5), [1, hash, id]);
      assert.equal(args[5], 123);
      return version;
    }
    assert.deepEqual(args.slice(2, 6), [2, hash, hash + ':version-lru', id]);
    assert.equal(args.length, 200005);
    assert.equal(args.at(-1), version);
    return 1;
  };
  assert.equal(await getReportSourceVersion(command, verifiedNamespace, 'source', { startedAfter: 123 }), version);
  assert.equal(await areReportSourceVersionsCurrent(command, verifiedNamespace, refs), true);
  await assert.rejects(areReportSourceVersionsCurrent(command, verifiedNamespace, [...refs, refs[0]]), /at most 100000/);
});

test('verified-v2: records result counters separately and finishes bounded quota cleanup before returning stats', async () => {
  const calls = [];
  const replies = [1, 2, 'more', [512, 1, 3, 4, 5, 6, 7, 1, 2]];
  const command = async (args) => { calls.push(args); return replies.shift(); };
  assert.equal(await countVerifiedResult(command, verifiedNamespace, true), 1);
  assert.equal(await countVerifiedResult(command, verifiedNamespace, false), 2);
  const fence = { policyKey: 'policy', policyRevision: 'first' };
  assert.deepEqual(await getVerifiedCacheStats(command, verifiedNamespace, limits, fence), {
    bytes: 512, entries: 1, versions: 3, evictions: 4, writeFailures: 5, hits: 6, misses: 7, resultHits: 1, resultMisses: 2
  });
  assert.deepEqual(calls[2], calls[3]);
  assert.equal(calls[2][2], 9);
  assert.deepEqual(calls[2].slice(-6), [calls[2][3] + ':version-lru', 'policy', 16 * MiB, 100, MiB, 'first']);
  const statsKey = calls[2].at(-7);
  assert.match(statsKey, /:stats$/);
  assert.deepEqual(calls[0].slice(2), [1, statsKey, 'resultHits']);
  assert.deepEqual(calls[1].slice(2), [1, statsKey, 'resultMisses']);
  await assert.rejects(countVerifiedResult(command, verifiedNamespace, 1), /Invalid verified/);
  await assert.rejects(getVerifiedCacheStats(command, 'test', limits, fence), /verified-v2/);
  await assert.rejects(getVerifiedCacheStats(async () => [0, 'invalid'], verifiedNamespace, limits, fence), /Invalid Redis/);
  assert.equal(calls.length, 4);
});

test('verified-v2: stats stop at policy_changed and never request an unfenced maintenance pass', async () => {
  const fence = { policyKey: 'policy', policyRevision: 'first' };
  const calls = [];
  const command = async (args) => {
    calls.push([...args]);
    return calls.length === 1 ? 'more' : 'policy_changed';
  };
  for (const invalid of [undefined, { ...fence, policyKey: '' }, { ...fence, policyRevision: '' }]) {
    await assert.rejects(getVerifiedCacheStats(command, verifiedNamespace, limits, invalid), /policy fence/);
  }
  assert.equal(calls.length, 0);
  assert.equal(await getVerifiedCacheStats(command, verifiedNamespace, limits, fence), 'policy_changed');
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], calls[1]);
});

test('verified hour rolls by Redis minute, deduplicates scan pages and ranks 20 templates across roots', async () => {
  const label = JSON.stringify(['Root', 'Code:1']);
  const other = JSON.stringify(['Other', 'Code:1']);
  const pages = [
    [100, '8', ['m:41:hits', '999', 'm:42:hits', '1', 'm:99:failure:version_capacity', '7',
      'm:100:resultHits:' + label, '3', 'm:100:bytes:' + label, '200',
      'm:100:bytes:' + other, '299', 'm:100:writeFailures:' + other, '4']],
    [101, '0', ['m:42:hits', '2', 'm:101:resultMisses:' + label, '2', 'm:101:bytes:' + label, '100',
      'm:101:refreshes:' + label, '1', 'm:101:failure:unexpected', '2', 'm:101:failure:policy_changed', '1', 'm:101:rebuilds', '3',
      ...Array.from({ length: 25 }, (_, i) => ['m:101:bytes:' + JSON.stringify(['Root', 'T' + i]), String(i + 1)]).flat()]]
  ];
  const hour = await getVerifiedCacheHour(async (args) => {
    assert.match(args[3], /:stats$/);
    assert.equal(args.at(-1), pages.length === 2 ? '0' : '8');
    return pages.shift();
  }, verifiedNamespace);
  assert.equal(hour.hits, 2);
  assert.equal(hour.rebuilds, 3);
  assert.equal(hour.writeFailures, 10);
  assert.deepEqual(hour.failures, { version_capacity: 7, policy_changed: 1, other: 2 });
  assert.equal(hour.templates.length, 20);
  assert.deepEqual(hour.templates[0], { root: 'Root', templateCode: 'Code:1', runs: 6,
    hits: 3, misses: 2, bytes: 300, writeFailures: 0 });
  assert.equal(hour.templates[1].root, 'Other');
  assert.equal(hour.templates[1].writeFailures, 4);
  assert.equal(hour.templates.at(-1).bytes, 8);
  await assert.rejects(getVerifiedCacheHour(async () => [101, '0', ['m:101:hits']], verifiedNamespace), /history/);
});

test('verified counters never transmit parameters or count cached bytes on hits', async () => {
  const command = async (args) => {
    assert.deepEqual(args.slice(4), ['resultHits', '["R","Test"]', 0, '', 0, '']);
    return 1;
  };
  await countVerifiedResult(command, verifiedNamespace, true, { root: 'R', templateCode: 'Test',
    params: { name: 'private' }, bytes: 92, refresh: true, failure: 'unknown', sourceFailures: 4 });
  await countVerifiedResult(async (args) => {
    assert.deepEqual(args.slice(4), ['resultMisses', '["R","Test"]', 0, 'policy_changed', 1, '']);
    return 1;
  }, verifiedNamespace, false, { root: 'R', templateCode: 'Test', failure: 'policy_changed' });
});

// Short TTL tests must not spend their entire lifetime starting docker exec
// processes. The separate local load-test opt-in uses the actual BFF transport.
const direct = process.env.CMDP_CACHE_LOAD_TEST === '1' && process.env.CMDBDYNAMIC_REDIS_URL === 'redis://127.0.0.1:6379/0';
const container = process.env.CMDP_REPORT_SOURCE_REDIS_TEST_CONTAINER || (direct ? 'local' : undefined);
const legacyContainer = process.env.CMDP_REPORT_SOURCE_REDIS_LEGACY_TEST_CONTAINER;
const client = direct && container === 'local'
  ? (await import('../../scripts/dev-proxy-server.mjs')).createVerifiedSourceCache('fixture', 'root', {}, { username: 'fixture' },
    { enabled: true, scopeMode: 'privateUser', ttlSeconds: 300 })
  : null;

function redisCli(args, target = container) {
  if (client && target === 'local') return client.command(args);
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

const testVerifiedNamespace = () => ({ name: 'test-report-' + randomUUID() + ':verified-v2', version: 'v2' });
const testFence = (hash) => ({ policyKey: hash + ':policy', policyRevision: 'first' });

test('real Redis: ordinary v1 and verified v2 isolate the same source under an identical :verified-v2 name', {
  skip: !container, timeout: 30_000
}, async (t) => {
  const verified = testVerifiedNamespace();
  const ordinary = { name: verified.name, version: 'v1' };
  const { hash } = reportSourceVersionCheckArgs(verified, []);
  const { hash: plainHash } = reportSourceVersionCheckArgs(ordinary, []);
  assert.equal(plainHash, hash.replace(':source-v2:', ':source-v1:'));
  t.after(() => redisCli(['DEL', plainHash, ...verifiedKeys(hash)]));
  const now = Date.now();
  const until = now + 60_000;
  assert.equal(await putReportSource(redisCli, ordinary, 'same', makeEntry(now, 'ordinary'), until), 'stored');
  assert.equal(await getReportSource(redisCli, verified, 'same'), null);
  assert.equal(await putReportSource(redisCli, verified, 'same', makeEntry(now, 'verified'), until,
    { limits, versionUntil: until }), 'stored');
  assert.deepEqual((await getReportSource(redisCli, ordinary, 'same')).rows, ['ordinary']);
  assert.deepEqual((await getReportSource(redisCli, verified, 'same')).rows, ['verified']);
});

test('real Redis: verified-v2 evicts payloads independently of versions and extends only matching data', {
  skip: !container, timeout: 60_000
}, async (t) => {
  const namespace = testVerifiedNamespace();
  const versions = [randomUUID(), randomUUID(), randomUUID()];
  const refs = versions.map((version, index) => ['row' + index, version]);
  const { hash, args: [id] } = reportSourceVersionCheckArgs(namespace, refs);
  const payload = hash + ':payload';
  t.after(() => redisCli(['DEL', hash, payload, ...['lru', 'sizes', 'expires', 'version-expiry', 'version-lru', 'stats', 'lease:' + id]
    .map((suffix) => hash + ':' + suffix)]));
  const [seconds, micros] = await redisCli(['EVAL', "return redis.call('TIME')", 0, 'sample']);
  const startedAt = Number(seconds) * 1000 + Math.floor(Number(micros) / 1000);
  const fresh = startedAt + 90_000;
  const versionUntil = startedAt + 180_000;
  const quotas = { ...limits, maxEntryMiB: 8 };
  const evicted = [];
  const entry = { ...makeEntry(startedAt, 'x'.repeat(6 * MiB)), readOrder: 1 };
  const put = (index) => putReportSource(redisCli, namespace, refs[index][0], entry, fresh, {
    version: versions[index], versionUntil, limits: quotas, onEvict: (count) => evicted.push(count)
  });
  assert.equal(await put(0), 'stored');
  assert.equal(await put(1), 'stored');
  const extended = await getReportSource(redisCli, namespace, 'row0', { retainForMs: 120_000 });
  assert.equal(extended.freshUntil, startedAt + 120_000);
  assert.equal(await put(2), 'stored');
  assert.deepEqual(evicted, [1]);
  assert.equal(await getReportSource(redisCli, namespace, 'row1'), null);
  assert.equal(await areReportSourceVersionsCurrent(redisCli, namespace, refs), true);
  assert.equal((await getReportSource(redisCli, namespace, 'row0', { retainForMs: 300_000 })).retainUntil, versionUntil);
  assert.deepEqual(await redisCli(['HPEXPIRETIME', payload, 'FIELDS', 1, id]), [versionUntil]);
  await redisCli(['HSET', payload, id, JSON.stringify({ version: randomUUID() })]);
  assert.equal(await getReportSource(redisCli, namespace, 'row0', { expectedVersion: versions[0] }), null);
  await countVerifiedResult(redisCli, namespace, true);
  await countVerifiedResult(redisCli, namespace, false);
  assert.deepEqual(await getVerifiedCacheStats(redisCli, namespace, limits, testFence(hash)), {
    bytes: 0, entries: 0, versions: 3, evictions: 3, writeFailures: 0, hits: 2, misses: 2, resultHits: 1, resultMisses: 1
  });
  const counts = await getVerifiedCacheHour(redisCli, namespace);
  assert.equal(counts.evictions, 1);
  assert.equal(counts.removals, 2);
  assert.equal(counts.expired, 0);
  assert.equal(counts.hits, 2);
  assert.equal(counts.misses, 2);
  assert.equal(await areReportSourceVersionsCurrent(redisCli, namespace, refs), true);
  assert.equal(await takeReportSourceLease(redisCli, namespace, 'row0', 'owner', 30_000), true);
  const version = randomUUID();
  const replace = (leaseToken, readOrder, until) => putReportSource(redisCli, namespace, 'row0',
    { ...entry, readOrder }, until, { version, versionUntil, limits, leaseToken });
  assert.equal(await replace('late', 2, fresh), 'superseded');
  assert.equal(await replace('owner', 1, fresh), 'superseded');
  assert.equal(await areReportSourceVersionsCurrent(redisCli, namespace, refs), true);
  assert.equal(await replace('owner', 2, fresh), 'entry_too_large');
  assert.equal(await getReportSourceVersion(redisCli, namespace, 'row0'), version);
  assert.equal(await areReportSourceVersionsCurrent(redisCli, namespace, refs), false);
  assert.equal(await putReportSource(redisCli, namespace, 'row0', { ...makeEntry(startedAt - 100), readOrder: 3 },
    startedAt, { versionUntil, limits, leaseToken: 'owner' }), 'expired');
  assert.equal(await getReportSourceVersion(redisCli, namespace, 'row0'), null);
  const failures = await getVerifiedCacheHour(redisCli, namespace);
  assert.deepEqual(failures.failures, { entry_too_large: 1, expired: 1 });
});

test('real Redis: verified-v2 backfills cold versions, touches only complete L2 hits and removes the victim body', {
  skip: !container, timeout: 30_000
}, async (t) => {
  const namespace = testVerifiedNamespace();
  const refs = ['hot', 'cold'].map((key) => [key, randomUUID()]);
  const { hash, args: [hot, , cold] } = reportSourceVersionCheckArgs(namespace, refs);
  const lru = hash + ':version-lru';
  const deadline = Date.now() + 120_000;
  t.after(() => redisCli(['DEL', ...verifiedKeys(hash)]));
  for (const [key, version] of refs) {
    assert.equal(await putReportSource(redisCli, namespace, key, makeEntry(Date.now()), deadline - 1000,
      { version, versionUntil: deadline, limits }), 'stored');
  }
  await redisCli(['EVAL', `
    redis.call('DEL', KEYS[3])
    for i = 1, 1025 do
      redis.call('HSET', KEYS[1], i, '1:0:' .. ARGV[1] .. ':' .. ARGV[2])
      redis.call('HPEXPIREAT', KEYS[1], ARGV[1], 'FIELDS', 1, i)
      redis.call('ZADD', KEYS[2], ARGV[1], i)
    end
    return 1`, 3, hash, hash + ':version-expiry', lru, deadline - 2000, randomUUID()]);
  assert.equal(await areReportSourceVersionsCurrent(redisCli, namespace, [refs[0]]), true);
  assert.equal(await areReportSourceVersionsCurrent(redisCli, namespace, [refs[1], ['hot', randomUUID()]]), false);
  assert.equal(await redisCli(['ZSCORE', lru, cold]), null);
  assert.equal(await putReportSource(redisCli, namespace, 'during-migration', makeEntry(Date.now()), deadline - 1000,
    { version: randomUUID(), versionUntil: deadline, limits: { ...limits, maxEntries: 1000 } }), 'stored');
  assert.equal(await redisCli(['ZCARD', lru]), 514);
  const stats = await getVerifiedCacheStats(redisCli, namespace, limits, testFence(hash));
  assert.equal(stats.versions, 200);
  assert.equal(await redisCli(['ZCARD', lru]), 200);
  assert.deepEqual(await redisCli(['HPEXPIRETIME', hash, 'FIELDS', 1, hot]), [deadline]);
  // Only the L2 check rescues the oldest version. L1 ranks the other body newest.
  await redisCli(['ZADD', lru, '-2000000000000001', hot, '-2000000000000000', cold]);
  assert.equal(await areReportSourceVersionsCurrent(redisCli, namespace, [refs[0]]), true);
  assert.equal(await areReportSourceVersionsCurrent(redisCli, namespace, [refs[1], ['hot', randomUUID()]]), false);
  await redisCli(['ZADD', hash + ':lru', 999, cold]);
  assert.equal(await putReportSource(redisCli, namespace, 'next', makeEntry(Date.now()), deadline - 1000,
    { version: randomUUID(), versionUntil: deadline, limits }), 'stored');
  assert.equal(await getReportSourceVersion(redisCli, namespace, 'cold'), null);
  assert.equal(await redisCli(['HEXISTS', hash + ':payload', cold]), 0);
  assert.equal(await areReportSourceVersionsCurrent(redisCli, namespace, [refs[0]]), true);
  assert.equal((await getVerifiedCacheStats(redisCli, namespace, limits, testFence(hash))).versions, 200);
});

test('real Redis: verified-v2 stats fence every eviction batch, including the first after policy creation', {
  skip: !container, timeout: 30_000
}, async (t) => {
  const namespace = testVerifiedNamespace();
  const { hash } = reportSourceVersionCheckArgs(namespace, []);
  const fence = testFence(hash);
  t.after(() => redisCli(['DEL', ...verifiedKeys(hash), fence.policyKey]));
  await redisCli(['EVAL', `
    for i = 1, 614 do
      redis.call('HSET', KEYS[1], i, 'x')
      redis.call('ZADD', KEYS[2], i, i)
      redis.call('ZADD', KEYS[3], ARGV[1], i)
      redis.call('ZADD', KEYS[4], 1, i)
    end
    return redis.call('HSET', KEYS[1], 'bytes', 614)`, 4,
    ...['payload', 'lru', 'expires', 'sizes'].map((suffix) => hash + ':' + suffix), Date.now() + 120_000]);

  const initial = await getVerifiedCacheStats(redisCli, namespace, { ...limits, maxEntries: 613 }, fence);
  assert.equal(initial.entries, 613);
  assert.equal(initial.evictions, 1);
  assert.equal(await redisCli(['GET', fence.policyKey]), null);
  for (const revision of ['', 'second']) {
    await redisCli(['SET', fence.policyKey, revision]);
    assert.equal(await getVerifiedCacheStats(redisCli, namespace, limits, fence), 'policy_changed');
    assert.equal(await redisCli(['ZCARD', hash + ':sizes']), 613);
  }

  await redisCli(['SET', fence.policyKey, 'first']);
  const replies = [];
  const interrupt = async (args) => {
    const reply = await redisCli(args);
    replies.push(reply);
    if (reply === 'more') await redisCli(['SET', fence.policyKey, 'second']);
    return reply;
  };
  assert.equal(await getVerifiedCacheStats(interrupt, namespace, limits, fence), 'policy_changed');
  assert.deepEqual(replies, ['more', 'policy_changed']);
  assert.equal(await redisCli(['ZCARD', hash + ':sizes']), 101);
  assert.equal(await redisCli(['HEXISTS', hash + ':payload', 514]), 1);
  assert.equal(await redisCli(['GET', fence.policyKey]), 'second');
  const resumed = await getVerifiedCacheStats(redisCli, namespace, limits, { ...fence, policyRevision: 'second' });
  assert.equal(resumed.entries, 100);
  assert.equal(resumed.evictions, 514);
  assert.equal(await redisCli(['HEXISTS', hash + ':payload', 514]), 0);
});

test('real Redis: verified-v2 rechecks policy and lease between oversized sweeps before trimming live bodies', {
  skip: !container, timeout: 30_000
}, async (t) => {
  const namespace = testVerifiedNamespace();
  const version = randomUUID();
  const { hash, args: [id] } = reportSourceVersionCheckArgs(namespace, [['live', version]]);
  const policyKey = hash + ':policy';
  const lease = hash + ':lease:' + id;
  const start = Date.now();
  const deadline = start + 120_000;
  t.after(() => redisCli(['DEL', ...verifiedKeys(hash, lease), policyKey]));
  const retention = { limits, versionUntil: deadline, policyKey, policyRevision: 'first' };
  assert.equal(await putReportSource(redisCli, namespace, 'live', makeEntry(start), deadline,
    { ...retention, version }), 'stored');
  await redisCli(['EVAL', `
    for i = 1, 1650 do
      redis.call('ZADD', KEYS[2], i + 1, i)
      redis.call('ZADD', KEYS[3], ARGV[1], i)
      redis.call('ZADD', KEYS[4], 1048577, i)
    end
    return redis.call('HINCRBY', KEYS[1], 'bytes', 1650 * 1048577)`, 4,
    ...['payload', 'lru', 'expires', 'sizes'].map((suffix) => hash + ':' + suffix), deadline]);
  assert.equal(await takeReportSourceLease(redisCli, namespace, 'live', 'owner', 60_000), true);
  const replace = (command) => putReportSource(command, namespace, 'live', makeEntry(start + 1), deadline,
    { ...retention, leaseToken: 'owner', version: randomUUID() });
  const interrupt = (key, value) => async (args) => {
    const reply = await redisCli(args);
    if (reply[0] === 'more') await redisCli(['SET', key, value]);
    return reply;
  };
  assert.equal(await replace(interrupt(policyKey, 'second')), 'policy_changed');
  assert.equal(await redisCli(['ZCARD', hash + ':sizes']), 1651 - 512);
  assert.equal(await getReportSourceVersion(redisCli, namespace, 'live'), version);
  await redisCli(['SET', policyKey, 'first']);
  assert.equal(await replace(interrupt(lease, 'other')), 'superseded');
  assert.equal(await redisCli(['ZCARD', hash + ':sizes']), 1651 - 1024);
  assert.equal((await getReportSource(redisCli, namespace, 'live')).version, version);
  assert.equal(await putReportSource(redisCli, namespace, 'new', makeEntry(start), deadline, retention), 'stored');
  assert.equal((await getReportSource(redisCli, namespace, 'live')).version, version);
  assert.equal((await getVerifiedCacheStats(redisCli, namespace, limits, retention)).entries, 2);
});

test('real Redis: verified-v2 reclaims multiple batches of expired indexes before a live LRU source', {
  skip: !container, timeout: 30_000
}, async (t) => {
  const namespace = testVerifiedNamespace();
  const version = randomUUID();
  const { hash } = reportSourceVersionCheckArgs(namespace, [['first', version]]);
  const keys = ['payload', 'lru', 'expires', 'sizes'].map((suffix) => hash + ':' + suffix);
  t.after(() => redisCli(['DEL', hash, ...keys, hash + ':stats', hash + ':version-expiry', hash + ':version-lru']));
  const start = Date.now();
  assert.equal(await putReportSource(redisCli, namespace, 'first', makeEntry(start), start + 60_000, {
    version, versionUntil: start + 90_000, limits
  }), 'stored');
  // Redis has already expired the bodies. The one live body ranks oldest by recency.
  await redisCli(['EVAL', `
    for i = 1, 1025 do
      redis.call('ZADD', KEYS[2], i + 1, i)
      redis.call('ZADD', KEYS[3], ARGV[1] - (i == 1 and 3700000 or 1), i)
      redis.call('ZADD', KEYS[4], 1, i)
    end
    return redis.call('HINCRBY', KEYS[1], 'bytes', 1025)`, 4, ...keys, start]);
  const stats = await getVerifiedCacheStats(redisCli, namespace, limits, testFence(hash));
  assert.equal(stats.entries, 1);
  assert.equal(stats.evictions, 0);
  assert.equal((await getVerifiedCacheHour(redisCli, namespace)).expired, 1024);
  assert.equal((await getReportSource(redisCli, namespace, 'first')).version, version);
});

test('real Redis: verified-v2 tracks the last TTL expiry, counts refresh separately and tolerates unavailable metrics', {
  skip: !container, timeout: 30_000
}, async (t) => {
  const namespace = testVerifiedNamespace();
  const { hash } = reportSourceVersionCheckArgs(namespace, [['one', randomUUID()]]);
  const stats = hash + ':stats';
  t.after(() => redisCli(['DEL', hash, stats, ...['payload', 'lru', 'sizes', 'expires', 'version-expiry', 'version-lru']
    .map((suffix) => hash + ':' + suffix)]));
  const start = Date.now();
  const until = start + 1800;
  assert.equal(await putReportSource(redisCli, namespace, 'one', makeEntry(start), until, {
    version: randomUUID(), versionUntil: start + 60_000, limits
  }), 'stored');
  const detail = { root: 'Root', templateCode: 'Report' };
  await countVerifiedResult(redisCli, namespace, false, { ...detail, bytes: 452, failure: 'result_too_large' });
  await countVerifiedResult(redisCli, namespace, false, { ...detail, bytes: 100, refresh: true });
  await countVerifiedResult(redisCli, namespace, true, detail);
  await delay(Math.max(0, until - Date.now() + 20));
  assert.equal((await getVerifiedCacheStats(redisCli, namespace, limits, testFence(hash))).entries, 0);
  const hour = await getVerifiedCacheHour(redisCli, namespace);
  assert.equal(hour.evictions, 0);
  assert.equal(hour.expired, 1);
  assert.equal(hour.resultHits, 1);
  assert.equal(hour.resultMisses, 1);
  assert.equal(hour.rebuilds, 2);
  assert.equal(hour.refreshes, 1);
  assert.deepEqual(hour.failures, { result_too_large: 1 });
  assert.deepEqual(hour.templates, [{ ...detail, runs: 3, hits: 1, misses: 1, bytes: 552, writeFailures: 1 }]);
  await countVerifiedResult(redisCli, namespace, false, { ...detail, failure: 'policy_changed' });
  assert.deepEqual((await getVerifiedCacheHour(redisCli, namespace)).failures, { result_too_large: 1, policy_changed: 1 });
  const fields = (await redisCli(['HKEYS', stats])).filter((key) => key.startsWith('m:'));
  assert.ok((await redisCli(['HPTTL', stats, 'FIELDS', fields.length, ...fields])).every((ttl) => ttl > 0 && ttl <= 3600000));
  await redisCli(['SET', stats, 'wrong-type', 'EX', 60]);
  assert.equal(await putReportSource(redisCli, namespace, 'two', makeEntry(start), start + 50_000, {
    version: randomUUID(), versionUntil: start + 60_000, limits
  }), 'stored');
  assert.ok(await getReportSource(redisCli, namespace, 'two'));
});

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
