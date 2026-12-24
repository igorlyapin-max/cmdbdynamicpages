import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

import {
  DEFAULT_TEMPLATE_CACHE_TTL_SEC,
  defaultRuntimeConfig,
  dependencyMapWithHash,
  normalizeRuntimeCacheConfig,
  normalizeTemplateCacheConfig,
  reportParamsFromUrl,
  runtimeCacheKeyParts,
  runtimeCacheMeta,
  validateTemplateSpecForStorage
} from '../../scripts/dev-proxy-server.mjs';

const executionOptions = {
  maxRows: 25,
  maxClasses: 10,
  maxDomains: 10,
  maxRestCalls: 50,
  maxTraversalDepth: 1
};

const baseSpec = {
  version: 1,
  steps: [
    {
      type: 'selectCards',
      className: 'Router',
      as: 'Selection1',
      filters: [{ attribute: 'City', op: 'equals', valueParam: 'city' }],
      columns: ['Code', 'Description', 'City']
    }
  ],
  result: {
    tables: [{ name: 'Selection1', columns: ['Code', 'Description', 'City'] }]
  }
};

test('template cache defaults are endpoint-scoped with a 600-hour TTL', () => {
  const runtimeCache = normalizeRuntimeCacheConfig(defaultRuntimeConfig());
  const config = normalizeTemplateCacheConfig({}, runtimeCache);

  if (!process.env.CMDBDYNAMIC_TEMPLATE_CACHE_TTL_HOURS) {
    assert.equal(DEFAULT_TEMPLATE_CACHE_TTL_SEC, 2_160_000);
  }
  assert.equal(config.enabled, true);
  assert.equal(config.scopeMode, 'permissionOnly');
  assert.equal(config.probeMode, 'usedFieldsOnly');
  assert.equal(config.shareMode, 'endpoint');
  assert.equal(config.ttlSeconds, DEFAULT_TEMPLATE_CACHE_TTL_SEC);
  assert.equal(config.allowManualRefresh, true);
});

test('template cache TTL keeps explicit seconds and caps the effective runtime TTL at 600 hours', () => {
  const runtimeCache = normalizeRuntimeCacheConfig(defaultRuntimeConfig());
  for (const [ttlSeconds, expected] of [[1, 1], [601, 601], [28_800, 28_800], [2_160_000, 2_160_000], [2_160_001, 2_160_000]]) {
    const spec = { ...baseSpec, cache: { ttlSeconds } };
    assert.equal(normalizeTemplateCacheConfig(spec, runtimeCache).ttlSeconds, expected);
    assert.equal(validateTemplateSpecForStorage(spec).some(({ path }) => path === '$.cache.ttlSeconds'), ttlSeconds !== expected);
  }
});

test('template cache TTL hours env override sets the default, subject to the same cap', () => {
  const moduleUrl = new URL('../../scripts/dev-proxy-server.mjs', import.meta.url).href;
  const script = `
    import { normalizeTemplateCacheConfig } from ${JSON.stringify(moduleUrl)};
    console.log(JSON.stringify([
      normalizeTemplateCacheConfig({}).ttlSeconds,
      normalizeTemplateCacheConfig({ cache: { ttlSeconds: 601 } }).ttlSeconds
    ]));
  `;
  for (const [hours, expected] of [['36.5', 131_400], ['900', 2_160_000]]) {
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8', env: { ...process.env, CMDBDYNAMIC_TEMPLATE_CACHE_TTL_HOURS: hours }
    });
    assert.deepEqual(JSON.parse(output), [expected, 601]);
  }
});

test('privateUser cache mode is separated by current CMDBuild user', () => {
  const runtimeCache = normalizeRuntimeCacheConfig(defaultRuntimeConfig());
  const dependencyMap = dependencyMapWithHash(baseSpec);
  const template = { code: 'CacheProbe', active: true, spec: baseSpec };
  const config = normalizeTemplateCacheConfig({ cache: { scopeMode: 'privateUser' } }, runtimeCache);

  const alice = runtimeCacheKeyParts('Cst_QueryTool', template, { city: 'city49' }, { username: 'alice' }, executionOptions, runtimeCache, config, dependencyMap, {});
  const bob = runtimeCacheKeyParts('Cst_QueryTool', template, { city: 'city49' }, { username: 'bob' }, executionOptions, runtimeCache, config, dependencyMap, {});

  assert.equal(alice.cacheScope, 'per-user');
  assert.equal(bob.cacheScope, 'per-user');
  assert.notEqual(alice.key, bob.key);
});

test('permissionOnly cache mode shares a key across users after successful access probing', () => {
  const runtimeCache = normalizeRuntimeCacheConfig(defaultRuntimeConfig());
  const dependencyMap = dependencyMapWithHash(baseSpec);
  const template = { code: 'CacheProbe', active: true, spec: baseSpec };
  const config = normalizeTemplateCacheConfig({ cache: { scopeMode: 'permissionOnly' } }, runtimeCache);

  const alice = runtimeCacheKeyParts('Cst_QueryTool', template, { city: 'city49' }, { username: 'alice' }, executionOptions, runtimeCache, config, dependencyMap, {});
  const bob = runtimeCacheKeyParts('Cst_QueryTool', template, { city: 'city49' }, { username: 'bob' }, executionOptions, runtimeCache, config, dependencyMap, {});

  assert.equal(alice.cacheScope, 'endpoint');
  assert.equal(bob.cacheScope, 'endpoint');
  assert.equal(alice.key, bob.key);
  assert.equal(Object.prototype.hasOwnProperty.call(alice.keyPayload, 'userScopeHash'), false);
});

test('runtime cache keys separate otherwise identical templates under different roots', () => {
  const runtimeCache = normalizeRuntimeCacheConfig(defaultRuntimeConfig());
  const config = normalizeTemplateCacheConfig(baseSpec, runtimeCache);
  const dependencyMap = dependencyMapWithHash(baseSpec);
  const template = { code: 'CacheProbe', active: true, spec: baseSpec };
  const keyFor = (root) => runtimeCacheKeyParts(root, template, { city: 'city49' }, { username: 'alice' }, executionOptions, runtimeCache, config, dependencyMap, {}).key;

  assert.notEqual(keyFor('Cst_QueryTool'), keyFor('Acme_QueryTool'));
});

test('dynamic results and prepared tables cannot reuse v14 keys from before the lookup display fix', () => {
  const runtimeCache = normalizeRuntimeCacheConfig(defaultRuntimeConfig());
  const config = normalizeTemplateCacheConfig(baseSpec, runtimeCache);
  const template = { code: 'CacheProbe', spec: baseSpec };
  const contexts = [{}, { part: ['report', '', true, false, {}] },
    { part: ['rows', 'Selection1', '', 'rowsHash'] }, { part: ['options', 'Selection1'] }];

  for (const context of contexts) {
    const { key, keyPayload } = runtimeCacheKeyParts('Cst_QueryTool', template, {}, { username: 'alice' },
      executionOptions, runtimeCache, config, null, {}, context);
    const previous = { ...keyPayload, reportRuntimeResultVersion: 14 };
    const previousKey = createHash('sha256').update(JSON.stringify(previous, Object.keys(previous).sort())).digest('hex');
    assert.notEqual(key, previousKey, context.part?.[0] || 'runtime');
    assert.ok(keyPayload.reportRuntimeResultVersion > 14);
  }
});

test('only CMDB model view adds the HTML renderer version to the runtime cache key', () => {
  const runtimeCache = normalizeRuntimeCacheConfig(defaultRuntimeConfig());
  const keyPayload = (spec) => runtimeCacheKeyParts('Cst_QueryTool', { code: 'Template', spec }, {}, { username: 'alice' },
    executionOptions, runtimeCache, normalizeTemplateCacheConfig(spec, runtimeCache), dependencyMapWithHash(spec), {}).keyPayload;

  assert.equal(keyPayload({ version: 1, kind: 'cmdbBuildView' }).modelViewHtmlVersion, 4);
  assert.equal(keyPayload(baseSpec).modelViewHtmlVersion, undefined);
});

test('changing effective execution limits cannot reuse results computed under the old settings', () => {
  const runtimeCache = normalizeRuntimeCacheConfig(defaultRuntimeConfig());
  const cacheConfig = normalizeTemplateCacheConfig(baseSpec, runtimeCache);
  const template = { code: 'CacheProbe', active: true, spec: baseSpec };
  const dependencyMap = dependencyMapWithHash(baseSpec);
  const key = (options) => runtimeCacheKeyParts('Cst_QueryTool', template, { city: 'west' }, { username: 'alice' },
    options, runtimeCache, cacheConfig, dependencyMap, {}).key;
  const base = { ...executionOptions, maxSelectionScanRows: 2000, maxRelationsPerCard: 50,
    traversalDepthDefault: 1, executionDeadlineTimeoutMs: 60000 };
  for (const [name, value] of Object.entries({ maxSelectionScanRows: 3000, maxRelationsPerCard: 100,
    traversalDepthDefault: 2, executionDeadlineTimeoutMs: 120000 })) {
    assert.notEqual(key(base), key({ ...base, [name]: value }), name);
  }
  assert.equal(key({ ...base, executionDeadlineAt: 100 }), key({ ...base, executionDeadlineAt: 200 }));
});

test('execution dependencies mark relation steps and indirect CMDBuild paths, not direct fields', () => {
  assert.equal(dependencyMapWithHash(baseSpec).relationSensitive, undefined);
  for (const type of ['expandRelations', 'existsRelatedRows', 'traverseDomains', 'listDomains']) {
    const steps = [...baseSpec.steps, { type, from: 'Selection1', as: 'related' }];
    assert.equal(dependencyMapWithHash({ ...baseSpec, steps }).relationSensitive, true, type);
  }

  const path = 'Location.{LocationOwner:Person}.Code';
  const selection = baseSpec.steps[0];
  for (const steps of [
    [{ ...selection, columns: [{ path, as: 'OwnerCode' }] }],
    [{ ...selection, filters: [{ path, op: 'exists' }] }],
    [selection, { type: 'enrichRows', from: 'Selection1', as: 'enriched', fields: [{ path: 'Location.Code', as: 'LocationCode' }] }]
  ]) {
    assert.equal(dependencyMapWithHash({ ...baseSpec, steps }).relationSensitive, true);
  }
});

test('cache metadata exposes refresh cooldown and refresh permission', () => {
  const entry = {
    keyShort: 'abcdef1234567890',
    contentHash: 'content-hash',
    cacheScope: 'endpoint',
    scopeMode: 'permissionOnly',
    createdAt: 1_000,
    lastServedAt: 2_000,
    expiresAt: 61_000,
    refreshCooldownMs: 180_000,
    userScopeHash: 'user-scope',
    dependencyMapHash: 'dependency-map'
  };

  const cooling = runtimeCacheMeta(entry, 'hit', 3_000);
  assert.equal(cooling.refreshAllowed, false);
  assert.equal(cooling.nextRefreshAllowedAt, new Date(182_000).toISOString());
  assert.equal(cooling.sharedAcrossUsers, true);
  assert.equal(cooling.status, 'hit');

  const ready = runtimeCacheMeta(entry, 'refresh', 182_000);
  assert.equal(ready.refreshAllowed, true);
});

test('public snapshot URL params exclude the root selector and runtime cache control switches', () => {
  const url = new URL('http://127.0.0.1:8093/cmdbuild/custom-api/public-snapshots/test/run?city=city49&root=Acme_QueryTool&lang=ru&d2=true&diagram=infra&refresh=1&noCache=1&forceRefresh=1&bypassRefreshCooldown=1');

  assert.deepEqual(reportParamsFromUrl(url), { city: 'city49' });
});

test('D2 renderer policy participates in runtime cache key context', () => {
  const runtimeCache = normalizeRuntimeCacheConfig(defaultRuntimeConfig());
  const dependencyMap = dependencyMapWithHash(baseSpec);
  const template = { code: 'CacheProbe', active: true, spec: baseSpec };
  const config = normalizeTemplateCacheConfig({ cache: { scopeMode: 'permissionOnly' } }, runtimeCache);

  const dagre = runtimeCacheKeyParts('Cst_QueryTool', template, { city: 'city49' }, { username: 'alice' }, executionOptions, runtimeCache, config, dependencyMap, {}, {
    d2: {
      enabled: true,
      layout: 'dagre',
      layoutAllowlist: ['dagre', 'elk'],
      maxInputBytes: 2097152,
      maxOutputBytes: 10485760,
      maxDiagrams: 8,
      concurrency: 2
    }
  });
  const elk = runtimeCacheKeyParts('Cst_QueryTool', template, { city: 'city49' }, { username: 'alice' }, executionOptions, runtimeCache, config, dependencyMap, {}, {
    d2: {
      enabled: true,
      layout: 'elk',
      layoutAllowlist: ['dagre', 'elk'],
      maxInputBytes: 2097152,
      maxOutputBytes: 10485760,
      maxDiagrams: 8,
      concurrency: 2
    }
  });

  assert.notEqual(dagre.key, elk.key);
  assert.notEqual(dagre.contextHash, elk.contextHash);
});
