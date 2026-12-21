import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import test from 'node:test';
import { compileObjectFlowToSpec } from '../../scripts/assistant-object-flow.mjs';

// Cache settings are captured at module load. Neither policy needs a Redis server.
async function loadBackend(classAccess) {
  const settings = {
    CMDBDYNAMIC_REDIS_ENABLED: 'false',
    CMDBDYNAMIC_REDIS_REQUIRED: 'false',
    CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: classAccess
  };
  const previous = Object.keys(settings).map((name) => [name, process.env[name]]);
  try {
    Object.assign(process.env, settings);
    return await import('../../scripts/dev-proxy-server.mjs?class-access=' + classAccess);
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

const { reportRefreshServerEvidence, validateTemplateTransferTarget, executeTemplateRunWithCache } = await loadBackend('1');
const { executeTemplateRunWithCache: runWithCardProbe } = await loadBackend('0');

test('report capture records only cache counters and known states, not keys or dependencies', () => {
  for (const mode of ['Basic', 'Verbose']) {
    const result = reportRefreshServerEvidence({ status: { mode }, phase: 'run',
      cacheDecisions: { accessConfirmed: 2, generationsRotated: 1, sourcesRetired: 1, secret: 'private-value' } }, 200, {
      success: true, cache: { status: 'refresh', resultStatus: 'built', scope: 'endpoint', sourceStatus: 'miss',
        key: 'private-key', bytes: 810, rows: 12, dependencies: { classes: 2, domains: 1, fields: 4, names: ['private-class'] },
        params: { selector: 'private-input' } }
    });
    assert.deepEqual(result.resultCache, { status: 'built', scope: 'endpoint', sourceStatus: 'miss',
      bytes: 810, rows: 12, dependencies: { classes: 2, domains: 1, fields: 4 } });
    assert.deepEqual(result.cacheDecisions, { accessConfirmed: 2, generationsRotated: 1, sourcesRetired: 1 });
    assert.doesNotMatch(JSON.stringify(result), /private-/);
  }
});

test('source proof diagnostics never include card content, and only Verbose names the step', () => {
  const counts = { issue: 'invalid_relation', received: 4, matched: 3, total: null, pages: 2, probes: 1 };
  const context = { stepLabel: 'Office sites', domain: 'At', className: 'Asset', direction: 'direct' };
  const sourceDetail = { ...counts, ...context, url: 'private-url', data: 'private-record', id: 'private-id' };
  for (const mode of ['Basic', 'Verbose']) {
    const capture = { status: { mode }, phase: 'rows', page: {}, cacheDecisions: { relationPages: 2, sourceDetail } };
    const result = reportRefreshServerEvidence(capture, 200, {
      table: { rows: [] }, pageCache: { status: 'view', sourceDetail }, cache: { resultStatus: 'bypass', sourceDetail }
    });
    for (const section of [result.cacheDecisions, result.pageCache, result.resultCache]) {
      assert.deepEqual(section.sourceDetail, mode === 'Basic' ? counts : { ...counts, ...context });
    }
    assert.equal(result.cacheDecisions.relationPages, 2);
    assert.doesNotMatch(JSON.stringify(result), /private-/);
    assert.equal(reportRefreshServerEvidence(capture, 200, {
      pageCache: { sourceDetail: { issue: 'private-value' } }
    }).pageCache.sourceDetail, undefined);
  }
});

test('optional source verification reports the budget or a failed check without exposing aliases', () => {
  for (const mode of ['Basic', 'Verbose']) {
    for (const issue of ['verification_budget', 'probe_failed']) {
      const counts = { issue, pages: 3, ...(issue === 'verification_budget' && { requiredCalls: 3, remainingCalls: 0 }) };
      const sourceDetail = { ...counts, stepAlias: 'privateAlias',
        stepLabel: issue === 'verification_budget' ? 'Inventory' : 'privateAlias', data: 'private-record' };
      const capture = { status: { mode }, phase: 'rows', page: {}, cacheDecisions: { sourceDetail } };
      const result = reportRefreshServerEvidence(capture, 200, {
        table: { rows: [] }, pageCache: { status: 'view', resultStatus: 'bypass', sourceStatus: 'not_read', sourceDetail },
        cache: { resultStatus: 'bypass', reason: 'incomplete_source', sourceDetail }
      });
      for (const section of [result.cacheDecisions, result.pageCache, result.resultCache]) {
        assert.deepEqual(section.sourceDetail, mode === 'Verbose' && issue === 'verification_budget'
          ? { ...counts, stepLabel: 'Inventory' } : counts);
      }
      assert.doesNotMatch(JSON.stringify(result), /private/);
    }
    const sourceDetail = { issue: 'verification_budget', requiredCalls: '3', remainingCalls: -1 };
    const capture = { status: { mode }, phase: 'rows', cacheDecisions: { sourceDetail } };
    assert.deepEqual(reportRefreshServerEvidence(capture, 200, { table: { rows: [] } }).cacheDecisions.sourceDetail,
      { issue: 'verification_budget' });
  }
});

test('a strict 422 keeps the changed source in diagnostics without reporting a prepared page', () => {
  const counts = { issue: 'source_changed', pages: 2, received: 5 };
  const sourceDetail = { ...counts, stepLabel: 'Office sites', stepAlias: 'privateAlias', data: 'private-record' };
  for (const mode of ['Basic', 'Verbose']) {
    const capture = { status: { mode }, phase: 'rows', page: {}, cacheDecisions: { sourceDetail } };
    const result = reportRefreshServerEvidence(capture, 422, { success: false, reason: 'table_result_incomplete' });
    assert.equal(result.outcome, 'rejected');
    assert.equal(result.code, 'table_result_incomplete');
    assert.equal(result.pageCache, undefined);
    assert.deepEqual(result.cacheDecisions.sourceDetail, mode === 'Verbose' ? { ...counts, stepLabel: 'Office sites' } : counts);
    assert.doesNotMatch(JSON.stringify(result), /private/);
  }
});

test('cache evidence separates a stored result, a refused source, and LRU evictions without recording values', () => {
  for (const mode of ['Basic', 'Verbose']) {
    const sourceLimit = { unit: 'bytes', limitName: 'maxEntryMiB', observed: 1048577, limit: 1048576 };
    const counters = { sourcesEvicted: 3, sourceWriteFailures: 1 };
    const result = reportRefreshServerEvidence({ status: { mode }, phase: 'access', cacheDecisions: counters }, 200,
      { success: true, cache: { resultStatus: 'built', sourceStatus: 'mixed', sourceReason: 'entry_too_large',
        sourceLimit: { ...sourceLimit, key: 'private-key', data: 'private-payload' } } });
    assert.equal(result.resultCache.status, 'built');
    assert.equal(result.resultCache.sourceReason, 'entry_too_large');
    assert.deepEqual(result.resultCache.sourceLimit, sourceLimit);
    assert.deepEqual(result.cacheDecisions, counters);
    assert.doesNotMatch(JSON.stringify(result), /private-/);
  }
});

test('lookup access evidence exposes counts and allowed failure categories but no catalog samples', () => {
  for (const mode of ['Basic', 'Verbose']) {
    const dependencies = { classes: 1, domains: 0, lookups: 2, samples: [['private-lookup', '85102']] };
    const capture = { status: { mode }, phase: 'run', cacheDecisions: {
      lookupChecks: 2, lookupConfirmed: 1, lookupCheckMs: 11, lookupFailure: 'denied', classAccess: { mode: 'permissionOnly', dependencies }
    } };
    const result = reportRefreshServerEvidence(capture, 200, { success: true, cache: {
      resultStatus: 'bypass', reason: 'lookup_access_unconfirmed', dependencies
    } });
    assert.deepEqual(result.cacheDecisions, { lookupChecks: 2, lookupConfirmed: 1, lookupCheckMs: 11, lookupFailure: 'denied' });
    assert.equal(result.classAccess.dependencies.lookups, 2);
    assert.equal(result.resultCache.dependencies.lookups, 2);
    assert.equal(result.resultCache.reason, 'lookup_access_unconfirmed');
    assert.doesNotMatch(JSON.stringify(result), /private-lookup|85102/);
    capture.cacheDecisions.lookupFailure = 'private-lookup';
    assert.equal(reportRefreshServerEvidence(capture, 200, {}).cacheDecisions.lookupFailure, undefined);
  }
});

const rest = '/cmdbuild/services/rest/v3';
const root = 'Cst_QueryTool';
const assetPath = `${rest}/classes/Asset`;
const assetAttributes = [
  { name: 'Location', type: 'reference', targetClass: 'Site', active: true },
  { name: 'Status', type: 'lookup', lookupType: 'AssetStatus', active: true }
];

function mockCmdbuild(t, respond) {
  const paths = [];
  for (const transport of [http, https]) t.mock.method(transport, 'request', (options, callback) => {
    assert.equal(options.method, 'GET');
    const url = new URL(options.path, 'http://mock.invalid');
    paths.push(url);
    const { statusCode = 200, data, meta } = respond(url);
    return Object.assign(new EventEmitter(), {
      setTimeout() {},
      end() {
        const response = Object.assign(new EventEmitter(), { statusCode });
        callback(response);
        response.emit('data', Buffer.from(JSON.stringify({ data, meta })));
        response.emit('end');
      }
    });
  });
  return paths;
}

for (const statusCode of [401, 403]) {
  test(`cache permission probe preserves ${statusCode} without retrying cards or running the template`, async (t) => {
    const paths = mockCmdbuild(t, (url) => {
      switch (url.pathname) {
        case `${rest}/classes`: return { data: [{ name: 'Asset', active: true }], meta: { total: 1 } };
        case `${assetPath}/attributes`: return { data: assetAttributes };
        case `${assetPath}/cards`: return url.searchParams.has('attributes')
          ? { statusCode } : { data: [{ _id: 1, Location: 9 }] };
        default: assert.fail(url.pathname);
      }
    });
    const spec = {
      version: 1,
      cache: { scopeMode: 'permissionOnly' },
      steps: [{ type: 'selectCards', as: 'assets', className: 'Asset', columns: ['Location'] }],
      result: { tables: [{ name: 'assets', columns: ['Location'] }] }
    };
    await assert.rejects(runWithCardProbe('mock', root, { code: 'Probe', spec }, {}, {}, { maxRows: 10 }),
      { cmdbuildStatus: statusCode });
    assert.deepEqual(paths.map((url) => url.pathname), [`${rest}/classes`, `${assetPath}/attributes`, `${assetPath}/cards`]);
    assert.equal(paths.at(-1).searchParams.get('attributes'), 'Location');
  });
}

function mixedAccessFixture(t) {
  const code = { name: 'Code', type: 'string', active: true, _can_read: true };
  const description = { ...code, name: 'Description', _can_read: false };
  const attributes = [{ name: 'Unused', type: 'string', active: true }, code, description];
  const asset = { name: 'Asset', active: true, _can_read: true };
  let reads = 0;
  mockCmdbuild(t, ({ pathname }) => {
    switch (pathname) {
      case `${rest}/classes`: return { data: [asset], meta: { total: 1 } };
      case assetPath: return { data: asset };
      case `${assetPath}/attributes`: return { data: attributes, meta: { total: attributes.length } };
      case `${assetPath}/cards`: return {
        data: [{ _id: 1, Code: 'visible-' + ++reads, Description: 'denied-value' }], meta: { total: 1 }
      };
      default: assert.fail(pathname);
    }
  });
  const runSpec = (spec) => executeTemplateRunWithCache('mock', root, { id: 1, code: 'Mixed', spec }, {},
    { username: 'reader', tenant: t.name }, { maxRows: 10 });
  const run = (scopeMode, columns = ['Code', 'Description'], filters = []) => runSpec({
    version: 1, cache: { scopeMode },
    steps: [{ type: 'selectCards', as: 'assets', className: 'Asset', filters }],
    result: { tables: [{ name: 'assets', columns }] }
  });
  return { run, runSpec, code, asset, reads: () => reads };
}

test('prepared views retain the original result decision and expiry on a build and a cache hit', async (t) => {
  const { run, reads } = mixedAccessFixture(t);
  const cold = await run('permissionOnly', ['Code']);
  const warm = await run('permissionOnly', ['Code']);
  assert.equal(cold.viewEvidence.pageEvidence.resultStatus, 'built');
  assert.equal(warm.viewEvidence.pageEvidence.resultStatus, 'hit');
  assert.deepEqual(cold.viewEvidence.tableCache, { createdAt: cold.cache.generatedAt, expiresAt: cold.cache.expiresAt });
  assert.deepEqual(warm.viewEvidence.tableCache, cold.viewEvidence.tableCache);
  assert.equal(reads(), 1);
});

for (const mode of ['permissionOnly', 'visibilityHash']) {
  test(`${mode} enforces Description access despite an unrelated missing read flag`, async (t) => {
    const { run, reads } = mixedAccessFixture(t);
    if (mode === 'permissionOnly') {
      await assert.rejects(run(mode), { cmdbuildStatus: 403 });
      assert.equal(reads(), 0);
    } else {
      const { result } = await run(mode);
      assert.deepEqual(result.reportAccess, { partial: true });
      assert.deepEqual(result.tables[0].rows, [{ Code: 'visible-1' }]);
      assert.doesNotMatch(JSON.stringify(result), /denied-value/);
    }
  });

  test(`${mode} rejects denied structural fields and classes before reading cards`, async (t) => {
    const { run, asset, reads } = mixedAccessFixture(t);
    await assert.rejects(run(mode, ['Code'], [{ path: 'Description', op: 'exists' }]), { cmdbuildStatus: 403 });
    asset._can_read = false;
    await assert.rejects(run(mode, ['Code']), { cmdbuildStatus: 403 });
    assert.equal(reads(), 0);
  });

  test(`${mode} respects the cache policy for an absent field flag without masking a denial`, async (t) => {
    const { run, code, reads } = mixedAccessFixture(t);
    delete code._can_read;
    await assert.rejects(run(mode), { cmdbuildStatus: 403 });
    assert.equal(reads(), 0, 'the original spec would expose Description');
    if (mode === 'permissionOnly') {
      for (const expected of ['built', 'hit']) {
        const { result, cache } = await run(mode, ['Code']);
        assert.equal(cache.resultStatus, expected);
        assert.equal(cache.accessIssue, undefined);
        assert.deepEqual(result.tables[0].rows, [{ Code: 'visible-1' }]);
      }
      code._can_read = false;
      await assert.rejects(run(mode, ['Code']), { cmdbuildStatus: 403 });
      assert.equal(reads(), 1);
      return;
    }
    for (const value of ['visible-1', 'visible-2']) {
      const { result, cache } = await run(mode, ['Code']);
      assert.equal(cache.resultStatus, 'bypass');
      assert.equal(cache.sourceStatus, 'bypass');
      assert.deepEqual(result.tables[0].rows, [{ Code: value }]);
      assert.doesNotMatch(JSON.stringify(result), /denied-value/);
    }
  });
}

test('privateUser still bypasses the result without a confirmed field grant', async (t) => {
  const { run, code } = mixedAccessFixture(t);
  delete code._can_read;
  const { cache } = await run('privateUser', ['Code']);
  assert.equal(cache.resultStatus, 'bypass');
  assert.equal(cache.accessIssue.mode, 'privateUser');
});

test('an unsupported block cannot authorize a rejected sibling in the original visibilityHash plan', async (t) => {
  const { runSpec, reads } = mixedAccessFixture(t);
  const select = { type: 'selectCards', as: 'assets', className: 'Asset' };
  const spec = {
    version: 1, cache: { scopeMode: 'visibilityHash' },
    steps: [select, { type: 'enrichRows', as: 'derived', from: 'assets', columns: [{ path: 'Code', as: 'Label' }] },
      { ...select, as: 'restricted', filters: [{ path: 'Description', op: 'exists' }] }],
    result: { tables: [{ name: 'derived', columns: ['Label'] }, { name: 'restricted', columns: ['Code'] }] }
  };
  await assert.rejects(runSpec(spec), { cmdbuildStatus: 403 });
  delete spec.steps[2].filters;
  spec.result.tables[1].columns = ['Description'];
  await assert.rejects(runSpec(spec), { reason: 'report_class_access_unconfirmed', statusCode: 422 });
  assert.equal(reads(), 0);
});

test('privateUser does not bypass an unconfirmed structural field', async (t) => {
  const { run, reads } = mixedAccessFixture(t);
  await assert.rejects(run('privateUser', ['Code'], [{ path: 'MissingField', op: 'exists' }]),
    { reason: 'report_class_access_unconfirmed', statusCode: 422 });
  assert.equal(reads(), 0);
});

function mockTransferCatalog(t) {
  return mockCmdbuild(t, (url) => {
    switch (url.pathname) {
      case `${rest}/classes/Cst_QueryToolConfig/cards`: return { data: [] };
      case assetPath: return { data: { name: 'Asset', active: true } };
      case `${assetPath}/attributes`: return { data: assetAttributes };
      case `${rest}/classes/Site/cards/9`: return { data: { _id: 9 } };
      case `${rest}/lookup_types/AssetStatus/values/7`: return { data: { _id: 7 } };
      case `${rest}/lookup_types/AssetStatus/values/8`: return { statusCode: 404 };
      default: assert.fail(url.pathname);
    }
  });
}

const idReferences = (result) => result.environmentReferences.filter(({ kind }) => kind === 'card' || kind === 'lookup');
const idReads = (paths) => paths.map(({ pathname }) => pathname).filter((path) => /\/(cards|values)\/\d+$/.test(path));

test('transfer validates raw filter fields without treating text operands as IDs', async (t) => {
  const paths = mockTransferCatalog(t);
  const spec = {
    version: 1,
    params: { prefix: { type: 'string', default: 'North' } },
    steps: [
      { type: 'selectCards', as: 'assets', className: 'Asset', filters: [
        { attribute: 'Location', op: 'contains', value: 'central' },
        { attribute: 'Status', op: 'startsWith', value: '77' }
      ] },
      { type: 'filterRows', as: 'filtered', from: 'assets', filters: [
        { column: 'Location', op: 'startsWith', valueParam: 'prefix' },
        { column: 'Status', op: 'endsWith', value: 'active' },
        { column: 'Location', value: 9 },
        { column: 'Status', op: 'in', values: [7, 8] }
      ] }
    ]
  };
  const validation = await validateTemplateTransferTarget('mock', root, spec);
  assert.deepEqual(idReferences(validation).map(({ value }) => value), [9, 7, 8]);
  assert.deepEqual(validation.issues.map(({ code, path }) => [code, path]), [
    ['template_transfer_lookup_unavailable', '$.spec.steps[1].filters[3].values[1]']
  ]);
  assert.deepEqual(idReads(paths), [`${rest}/classes/Site/cards/9`, `${rest}/lookup_types/AssetStatus/values/7`, `${rest}/lookup_types/AssetStatus/values/8`]);
});

test('transfer excludes managed text rules and their compiled mirrors from ID checks', async (t) => {
  const paths = mockTransferCatalog(t);
  const spec = compileObjectFlowToSpec({ version: 1, steps: [] }, { version: 1, operations: [], selections: [{
    id: 'selection:assets', name: 'Assets', alias: 'assets', className: 'Asset', columns: ['Location', 'Status'], rules: [
      { action: 'include', path: 'Location', op: 'startsWith', rightExpression: 'North' },
      { action: 'include', path: 'Status', op: 'endsWith', rightExpression: '77' },
      { action: 'exclude', path: 'Location', op: 'notEquals', rightExpression: '9' },
      { action: 'include', path: 'Status', op: 'in', rightExpression: '7,8' }
    ]
  }] });
  const validation = await validateTemplateTransferTarget('mock', root, spec);
  const refs = idReferences(validation);
  assert.equal(refs.length, 4);
  assert.deepEqual([...new Set(refs.map(({ value }) => value))].sort(), ['7,8', '9']);
  assert.ok(refs.every(({ path }) => path.startsWith('$.spec.visualModels[')));
  assert.deepEqual(new Set(validation.issues.map(({ code }) => code)), new Set(['template_transfer_lookup_unavailable']));
  assert.deepEqual(idReads(paths), [`${rest}/classes/Site/cards/9`, `${rest}/lookup_types/AssetStatus/values/7`, `${rest}/lookup_types/AssetStatus/values/8`]);
});
