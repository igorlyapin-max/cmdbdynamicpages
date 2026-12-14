import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { resolve } from 'node:path';
import test from 'node:test';
import { compileObjectFlowToSpec } from '../../scripts/assistant-object-flow.mjs';

process.env.CMDBUILD_ORIGIN = 'http://mock.invalid';
process.env.CMDBDYNAMIC_REDIS_ENABLED = 'false';
process.env.CMDBDYNAMIC_REDIS_REQUIRED = 'false';
process.env.CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE = '1';
process.env.CMDP_D2_RENDER_ENABLED = 'true';
process.env.CMDP_D2_BINARY = resolve('tests/fixtures/d2-render-stub.mjs');
process.env.CMDP_D2_IMPORT_BINARY = resolve('tests/fixtures/d2-import-stub.mjs');
const { executeTemplateRunWithCache, sanitizeTemplateCard, renderPrometheusMetrics, normalizeDiagramImportIr,
  createDiagramImportProposal, applyDiagramImportProposal } = await import('../../scripts/dev-proxy-server.mjs');

const output = { className: 'Asset', keys: ['Class', '_id'], fields: [
  { name: 'Class', type: 'string' }, { name: '_id', type: 'id' },
  { name: 'Code', type: 'string' }, { name: 'Description', type: 'string' }
] };
const params = { branch: { type: 'string', required: true } };
const operation = { id: 'callReport:remote', type: 'callReport', as: 'remote', reportCode: 'Assets',
  exportName: 'items', bindings: { branch: { param: 'branch' } }, output };

function diagramSpec() {
  const spec = compileObjectFlowToSpec({ version: 1, params }, { operations: [operation], publishedAlias: 'remote' });
  spec.result.tables[0].columns = ['Code'];
  const source = 'asset: Asset';
  const ir = normalizeDiagramImportIr({
    version: 4, elements: { nodes: [{ id: 'asset', label: 'Asset', classKeys: ['asset'], pathSegments: ['asset'] }] },
    classes: [{ key: 'asset', usageKeys: ['asset'] }]
  }, source);
  const proposal = createDiagramImportProposal(spec, ir, { sourceText: source });
  const tree = structuredClone(proposal.structureTree);
  const item = tree.items.find(({ roleId }) => roleId === proposal.roles.find(({ key }) => key === 'asset').id);
  item.mapping = { ...item.mapping, materialization: { kind: 'stage', stageId: operation.id } };
  return applyDiagramImportProposal(spec, proposal, [], [], tree);
}

function renderCount() {
  return Number(/^cmdp_d2_render_seconds_count\{[^}]+\} (\d+)$/m.exec(renderPrometheusMetrics())?.[1] || 0);
}

function fixture(t, parentMode = 'permissionOnly', childMode = 'permissionOnly') {
  const spec = { ...diagramSpec(), cache: { scopeMode: parentMode } };
  const child = { version: 1, params, cache: { scopeMode: childMode },
    steps: [{ type: 'selectCards', as: 'assets', className: 'Asset' }],
    reportExports: [{ name: 'items', source: 'assets', ...output }],
    result: { tables: [{ name: 'assets', columns: ['Code'] }] } };
  const parentCard = { _id: 1, Active: true, Code: 'Parent', SpecJson: JSON.stringify(spec) };
  const childCard = { _id: 2, Active: true, Code: 'Assets', SpecJson: JSON.stringify(child), _can_read: true };
  const row = { _id: 10, Class: 'Asset', Code: 'A', Description: 'Asset' };
  const field = { name: 'Code', type: 'string', active: true, _can_read: true };
  const stats = { reads: 0, proofs: 0 };
  t.mock.method(http, 'request', (options, callback) => {
    const { pathname } = new URL(options.path, 'http://mock.invalid');
    let data;
    if (pathname.endsWith('/Cst_QueryTemplate/cards')) data = [childCard];
    else if (pathname.endsWith('/Cst_QueryToolConfig/cards')) data = [];
    else if (pathname.endsWith('/classes')) data = [{ name: 'Asset', active: true }];
    else if (pathname.endsWith('/classes/Asset')) {
      stats.proofs++;
      stats.onProof?.();
      data = { name: 'Asset', active: true, _can_read: true };
    } else if (pathname.endsWith('/Asset/attributes')) data = [field, { ...field, name: 'Description', _can_read: true }];
    else if (pathname.endsWith('/Asset/cards')) {
      stats.reads++;
      data = [row];
    } else assert.fail(pathname);
    return Object.assign(new EventEmitter(), {
      setTimeout() {},
      end() {
        const response = Object.assign(new EventEmitter(), { statusCode: 200 });
        callback(response);
        response.emit('data', Buffer.from(JSON.stringify({ success: true, data, meta: { total: Array.isArray(data) ? data.length : 1 } })));
        response.emit('end');
      }
    });
  });
  const execute = async (role, branch = 'first', options = {}) => {
    const session = { username: 'user-' + role, role, tenant: t.name, availableRoles: [role] };
    return executeTemplateRunWithCache('session-' + role, 'Cst_QueryTool', sanitizeTemplateCard(parentCard),
      { branch }, session, { executionScope: 'report', executionDeadlineAt: Date.now() + 5000 }, options);
  };
  const run = async (role, branch = 'first', options = {}) => {
    const { cache, result } = await execute(role, branch, options);
    assert.equal(cache.status, options.forceRefreshRequested ? 'force-refresh' : 'bypass');
    assert.equal(result.diagrams[0]?.svg?.rendered, true);
    assert.equal(result.diagrams[0].nodes[0].businessId, '10');
    return result.trace.find(({ reportCall }) => reportCall).reportCall;
  };
  return { run, execute, stats, childCard, parentCard, field, row };
}

for (const change of ['revision', 'permission proof']) {
  test(`composed D2 discards a pending render if the child ${change} changes before publication`, async (t) => {
    const { run, stats, childCard, field } = fixture(t);
    const before = renderCount();
    stats.onProof = () => {
      if (renderCount() === before) return;
      if (change === 'revision') childCard.UpdatedAt = '2026-01-02T00:00:00Z';
      else field.type = 'text';
    };
    await assert.rejects(run('Reader'), { statusCode: 409,
      reason: change === 'revision' ? 'report_call_changed' : 'report_class_access_changed' });
    assert.equal(renderCount(), before + 1);
    delete stats.onProof;
    delete childCard.UpdatedAt;
    field.type = 'string';
    assert.equal((await run('Reader')).cache, 'hit');
    assert.equal(renderCount(), before + 2, 'the failed render was not published');
  });
}

test('composed D2 rejects an export whose TTL elapses after rendering', async (t) => {
  const { run, stats, childCard } = fixture(t);
  const child = JSON.parse(childCard.SpecJson);
  child.cache.ttlSeconds = 1;
  childCard.SpecJson = JSON.stringify(child);
  const before = renderCount();
  const now = Date.now;
  let elapsed = 0;
  t.mock.method(Date, 'now', () => now() + elapsed);
  stats.onProof = () => {
    if (renderCount() > before) elapsed = 1500;
  };
  await assert.rejects(run('Reader'), { statusCode: 409, reason: 'runtime_cache_generation_changed' });
  assert.equal(renderCount(), before + 1);
});

test('composed reports pin the same child revision even for different inputs', async (t) => {
  const { execute, parentCard, childCard, stats } = fixture(t);
  const steps = [operation, { ...operation, id: 'callReport:other', as: 'other', bindings: { branch: { value: 'other' } } }];
  parentCard.SpecJson = JSON.stringify({ version: 1, params, steps, result: {
    tables: steps.map(({ as }) => ({ name: as, columns: ['Code'] }))
  } });
  let lookups = 0;
  Object.defineProperty(childCard, 'UpdatedAt', {
    enumerable: true, get: () => ++lookups > 2 ? '2026-01-02T00:00:00Z' : null
  });
  await assert.rejects(execute('Reader', 'first', { cacheDisabled: true }), { statusCode: 409, reason: 'report_call_changed' });
  assert.equal(stats.reads, 1);
});

test('composed noCache pins one complete export per effective input, with independent projections', async (t) => {
  const { execute, stats, parentCard, row } = fixture(t);
  const aliases = ['first', 'again', 'other'];
  const steps = aliases.map((as, index) => ({ ...operation, as, id: 'callReport:' + as,
    bindings: index ? { branch: { value: index === 1 ? 'first' : 'second' } } : operation.bindings,
    output: index ? output : { ...output, fields: output.fields.slice(0, 3) } }));
  parentCard.SpecJson = JSON.stringify({ version: 1, params, steps, result: {
    tables: aliases.map((name, index) => ({ name, columns: index ? ['Code', 'Description'] : ['Code'] }))
  } });
  stats.onProof = () => { row.Code = 'read-' + stats.reads; };
  for (const offset of [0, 2]) {
    const { result } = await execute('Reader', 'first', { cacheDisabled: true });
    assert.equal(stats.reads, offset + 2);
    assert.deepEqual(result.tables.map((table) => table.rows[0]), [
      { Code: 'read-' + offset }, { Code: 'read-' + offset, Description: 'Asset' },
      { Code: 'read-' + (offset + 1), Description: 'Asset' }
    ]);
    assert.equal(result.trace[1].reportCall.restCalls, 0);
    assert.equal(result.trace[1].reportCall.stepAlias, 'again');
  }
});

for (const mode of ['permissionOnly', 'visibilityHash']) {
  test(`composed ${mode} shares an export and D2 across roles, rechecking access even on hits`, async (t) => {
    const { run, stats, field } = fixture(t, mode, mode);
    const before = renderCount();
    assert.equal((await run('Reader')).cache, 'miss');
    const { reads, proofs } = stats;
    assert.ok(reads > 0 && proofs >= 2);
    const hit = await run('Operator');
    assert.equal(hit.cache, 'hit');
    assert.equal(hit.restCalls, 0);
    assert.ok(hit.accessRestCalls > 0 && stats.proofs >= proofs + 2);
    assert.equal(stats.reads, reads);
    assert.equal(renderCount(), before + 1);
    field._can_read = false;
    await assert.rejects(run('Operator'), { reason: 'report_call_access_denied' });
    assert.equal(stats.reads, reads);
    assert.equal(renderCount(), before + 1);
  });
}

test('composed D2 follows template and parameter-specific export versions even for identical D2 source', async (t) => {
  const { run, childCard, parentCard } = fixture(t, 'visibilityHash');
  const before = renderCount();
  await run('Reader', 'a');
  await run('Reader', 'b');
  assert.equal((await run('Reader', 'a', { forceRefreshRequested: true })).cache, 'miss');
  assert.equal((await run('Reader', 'b')).cache, 'hit');
  assert.equal(renderCount(), before + 3);
  childCard.UpdatedAt = '2026-01-02T00:00:00Z';
  assert.equal((await run('Reader', 'b')).cache, 'miss');
  parentCard.UpdatedAt = '2026-01-03T00:00:00Z';
  assert.equal((await run('Reader', 'b')).cache, 'hit');
  assert.equal(renderCount(), before + 5);
});

test('composed noCache bypasses both layers and a different field proof cannot reuse either entry', async (t) => {
  const { run, field } = fixture(t);
  const before = renderCount();
  assert.equal((await run('Reader')).cache, 'miss');
  assert.equal((await run('Reader', 'first', { cacheDisabled: true })).cache, 'bypass');
  assert.equal((await run('Reader')).cache, 'hit');
  assert.equal(renderCount(), before + 2);
  field.type = 'text';
  assert.equal((await run('Reader')).cache, 'miss');
  assert.equal(renderCount(), before + 3);
});

for (const [parent, child] of [['privateUser', 'permissionOnly'], ['permissionOnly', 'privateUser']]) {
  test(`composed ${parent}/${child} isolates the export and render by user`, async (t) => {
    const { run } = fixture(t, parent, child);
    const before = renderCount();
    assert.equal((await run('Reader')).cache, 'miss');
    assert.equal((await run('Operator')).cache, 'miss');
    assert.equal((await run('Reader')).cache, 'hit');
    assert.equal(renderCount(), before + 2);
  });
}
