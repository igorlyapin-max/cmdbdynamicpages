import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createVerifiedSourceCache } from '../../scripts/dev-proxy-server.mjs';
import { REPORT_CACHE_LIMITS } from '../../scripts/report-cache-policy.mjs';
import { areReportSourceVersionsCurrent, getReportSource, getVerifiedCacheStats, putReportSource } from '../../scripts/report-source-redis.mjs';

// Opt-in: use only a development Redis. All test keys use one unique namespace.
test('Redis 7.4 verified source scaling, LRU and registry fencing', {
  skip: process.env.CMDP_CACHE_LOAD_TEST !== '1', timeout: 240000
}, async (t) => {
  const namespace = { name: 'test-' + randomUUID() + ':verified-v2', version: 'v2' };
  const fence = { policyKey: namespace.name + ':policy', policyRevision: 'first' };
  const state = createVerifiedSourceCache('fixture', 'root', {}, { username: 'fixture' },
    { enabled: true, scopeMode: 'privateUser', ttlSeconds: 300 }, { deadlineAt: Date.now() + 240000 });
  const keys = new Set();
  const command = (parts) => {
    assert.equal(parts[0], 'EVAL');
    for (const key of parts.slice(3, 3 + parts[2])) {
      if (key === fence.policyKey) continue;
      assert.ok(key.startsWith(namespace.name + ':source-v2:'));
      if (!key.includes(':lease:')) keys.add(key);
    }
    return state.command(parts);
  };
  t.after(async () => { if (keys.size) await state.command(['UNLINK', ...keys]); });
  const refs = [];
  const write = async (i) => {
    const startedAt = Date.now();
    const version = randomUUID();
    const id = 'source-' + i;
    assert.equal(await putReportSource(command, namespace, id,
      { startedAt, value: { rows: [{ Code: 'test' }] } }, startedAt + 300000,
      { version, versionUntil: startedAt + 360000, limits: REPORT_CACHE_LIMITS }), 'stored');
    refs[i] = [id, version];
  };
  for (const count of [1000, 10000, 50000]) {
    const from = refs.length;
    const start = performance.now();
    for (let i = from; i < count; i += 10) {
      await Promise.all(Array.from({ length: 10 }, (_, j) => write(i + j)));
    }
    const writeMs = performance.now() - start;
    const stats = await getVerifiedCacheStats(command, namespace, REPORT_CACHE_LIMITS, fence);
    assert.equal(stats.entries, count);
    assert.equal(stats.versions, count);
    assert.equal(stats.writeFailures, 0);
    const checkStart = performance.now();
    assert.equal(await areReportSourceVersionsCurrent(command, namespace, refs), true);
    t.diagnostic(JSON.stringify({ count, writes: count - from, concurrency: 10,
      writeMs: Math.round(writeMs), versionCheckMs: Math.round(performance.now() - checkStart), bytes: stats.bytes }));
  }
  await write(50000);
  const stats = await getVerifiedCacheStats(command, namespace, REPORT_CACHE_LIMITS, fence);
  assert.equal(stats.entries, 50000);
  assert.equal(stats.evictions, 1);
  assert.equal(stats.versions, 50001);
  assert.equal(await areReportSourceVersionsCurrent(command, namespace, refs), true);
  const first = await Promise.all(refs.slice(0, 10).map(([id]) => getReportSource(command, namespace, id)));
  assert.equal(first.filter((entry) => !entry).length, 1);
  const prior = refs[50000];
  await write(50000);
  assert.equal(await areReportSourceVersionsCurrent(command, namespace, [prior]), false);
});
