import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import test from 'node:test';
import { createTemplateTransferPackage } from '../../scripts/template-transfer.mjs';

const root = 'Cst_QueryTool';
const name = 'SelectorShell';
const selectorTable = { name: 'keyed', columns: ['Code', 'Enabled'], presentation: { largeTable: {
  mode: 'key', selector: { kind: 'class', source: 'Choice', idField: 'Enabled', labelField: 'Code', matchField: 'Enabled', parameter: 'chosen' }
} } };
const select = (as, className, filters) => ({ type: 'selectCards', as, className, ...(filters ? { filters } : {}) });
const spec = {
  version: 1, params: { chosen: { type: 'boolean', required: true } },
  steps: [select('independent', 'Independent'), ...['keyed', 'dependent', 'dependentPaged'].map((as) =>
    select(as, 'Asset', [{ path: 'Enabled', op: 'equals', valueParam: 'chosen' }]))],
  result: { tables: [{ name: 'independent', columns: ['Code'] }, selectorTable,
    { name: 'dependent', columns: ['Code'] }, { name: 'dependentPaged', columns: ['Code'], presentation: { largeTable: { mode: 'all' } } }] }
};
const duplicateOwnerSpec = { ...spec, result: { tables: spec.result.tables.map((table) =>
  table.name === 'dependent' ? { ...selectorTable, name: 'dependent' } : table) } };
const api = '/cmdbuild/custom-api';

async function listen(server, t) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  if (t) t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  return server.address().port;
}

function matchesFilter(rule, card) {
  if (rule.and) return rule.and.every((child) => matchesFilter(child, card));
  const { attribute, operator, value } = rule.simple;
  assert.equal(operator, 'equal');
  return value.includes(String(card[attribute]));
}

test('dynamic shell defers only selector-dependent blocks and resolves scoped, typed keys', async (t) => {
  const templates = { [name]: spec, MissingOwner: { ...spec, steps: [...spec.steps,
    select('other', 'Asset', [{ path: 'Enabled', op: 'equals', valueParam: 'outside' }])],
  params: { ...spec.params, outside: { required: true, type: 'boolean' } },
  result: { tables: [...spec.result.tables, { name: 'other', columns: ['Code'] }] } } };
  const reads = [];
  const writes = [];
  let configUnavailable = false;
  let options = [{ _id: 1, Code: 'Off', Enabled: false }, { _id: 2, Code: 'On', Enabled: true }];
  const attributes = [{ name: 'Code', type: 'string' }, { name: 'Enabled', type: 'boolean' }]
    .map((definition) => ({ ...definition, active: true, _can_read: true }));
  const upstream = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://fixture');
    const { pathname } = url;
    if (req.method !== 'GET') writes.push([req.method, pathname]);
    let data = [];
    if (pathname.endsWith('/sessions/current')) data = {
      username: req.headers['cmdbuild-authorization'] === 'one-clone' ? 'one' : req.headers['cmdbuild-authorization'], role: 'Reader'
    };
    else if (pathname.endsWith('/classes/Cst_QueryTemplate')) data = { _can_create: true };
    else if (pathname.endsWith('/Cst_QueryTemplate/cards')) data = Object.entries(templates).map(([code, entry]) => ({
      _id: code, Code: code, Description: code, SpecJson: JSON.stringify(entry), Active: true, _can_read: true, _can_update: true
    }));
    else if (pathname.endsWith('/Cst_QueryToolConfig/cards')) {
      if (configUnavailable) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ success: false }));
        return;
      }
      data = [{ _id: 1, Code: root, RootCode: root, Active: true, RuntimeConfigJson: '{}' }];
    }
    else if (pathname.endsWith('/attributes')) data = attributes;
    else if (pathname.endsWith('/classes')) data = ['Choice', 'Independent', 'Asset'].map((name) => ({ name, active: true }));
    else {
      const source = /\/classes\/(Choice|Independent|Asset)\/cards$/.exec(pathname)?.[1];
      if (source) {
        const filter = JSON.parse(url.searchParams.get('filter'));
        reads.push([source, filter]);
        if (source === 'Independent') data = [{ _id: 1, Code: 'Independent row' }];
        if (source === 'Choice') data = options;
        if (source === 'Asset') {
          data = [{ _id: 5, Code: 'Disabled asset', Enabled: false }, { _id: 6, Code: 'Enabled asset', Enabled: true }];
          if (filter) data = data.filter((card) => matchesFilter(filter.attribute, card));
        }
      }
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ success: true, data, meta: { total: Array.isArray(data) ? data.length : 1 } }));
  });
  const upstreamPort = await listen(upstream, t);
  const reservation = http.createServer();
  const port = await listen(reservation);
  await new Promise((resolve) => reservation.close(resolve));
  const origin = 'http://127.0.0.1:' + port;
  const bff = spawn(process.execPath, ['scripts/dev-proxy-server.mjs'], { env: {
    ...process.env, NODE_ENV: 'test', PROXY_HOST: '127.0.0.1', PROXY_PORT: String(port), CMDBUILD_ORIGIN: 'http://127.0.0.1:' + upstreamPort,
    CMDBDYNAMIC_REDIS_ENABLED: 'false', CMDBDYNAMIC_REDIS_REQUIRED: 'false', CMDBDYNAMIC_HEALTH_REDIS_REQUIRED: 'false',
    CMDBDYNAMICPAGES_CSRF_SECRET: 'selector-test-csrf', CMDP_LOG_TARGET: 'stdout', CMDP_LOG_LEVEL: 'silent'
  }, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  bff.stderr.on('data', (data) => { stderr += data; });
  t.after(async () => {
    if (bff.exitCode !== null || bff.signalCode !== null) return;
    const exited = once(bff, 'exit');
    bff.kill('SIGTERM');
    await exited;
  });
  const deadline = Date.now() + 8000;
  for (;;) {
    try { if ((await fetch(origin + '/health/live', { signal: AbortSignal.timeout(250) })).ok) break; } catch { /* Starting. */ }
    assert.ok(Date.now() < deadline && bff.exitCode === null, stderr);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  async function call(path, { args, token = 'one', method = 'GET', body, csrf } = {}) {
    const response = await fetch(`${origin}${api}/${path}?${new URLSearchParams({ root, ...args })}`, {
      method, headers: { cookie: 'CMDBuild-Authorization=' + token,
        ...(csrf ? { origin, 'x-cmdbdynamicpages-csrf': csrf, 'content-type': 'application/json' } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(8000)
    });
    return { status: response.status, body: await response.json() };
  }
  const get = (action, args, token, code = name) => call(`templates/${code}/${action}`, { args, token });
  const shell = (args, token, code) => get('run', { cmdpTableShell: '1', ...args }, token, code);
  const page = (query, args) => get('table-page', { cmdpTable: JSON.stringify({ table: 'keyed', ...query }), ...args });
  const update = (selections, args, token, changed = ['keyed']) => shell({
    cmdpTable: JSON.stringify({ op: 'dependents', changed, selections }), ...args
  }, token);

  const cold = await shell();
  assert.equal(cold.status, 200, JSON.stringify(cold.body));
  assert.equal(cold.body.tableView.kind, 'dynamic');
  const initial = cold.body.result.tables;
  assert.deepEqual(initial.map(({ name }) => name), ['independent', 'keyed', 'dependent', 'dependentPaged']);
  assert.deepEqual(initial[0].rows, [{ Code: 'Independent row' }]);
  assert.equal(initial[1].presentation.largeTable.mode, 'key');
  assert.equal(initial[2].awaitingSelection, true);
  assert.equal(initial[3].awaitingSelection, true);
  assert.deepEqual(reads, [['Independent', null]]);

  const missing = await shell({}, 'one', 'MissingOwner');
  assert.equal(missing.status, 422, JSON.stringify(missing.body));
  assert.equal(missing.body.code, 'report_source_parameter_required');
  assert.equal(missing.body.diagnostics.sourceRead.stepAlias, 'other');
  assert.equal(reads.length, 1);

  const firstOptions = await page({ op: 'options', limit: 1 });
  assert.equal(firstOptions.status, 200, JSON.stringify(firstOptions.body));
  const [{ key }] = firstOptions.body.items;
  assert.equal(firstOptions.body.items[0].label, 'Off');
  const selection = [['keyed', key]];
  for (const [invalid, status] of [
    [await update([['keyed', false]]), 400], [await update(selection.concat(selection)), 400],
    [await update(selection, {}, 'another'), 404], [await update(selection, {}, 'one-clone'), 404],
    [await update(selection, { snapshotParams: JSON.stringify([['chosen', false]]) }), 404],
    [await update([['keyed', 'k_' + 'x'.repeat(43)]]), 404], [await update(selection, {}, 'one', ['not-a-selector']), 400]
  ]) {
    assert.equal(invalid.status, status, JSON.stringify(invalid.body));
    if (status === 404) {
      assert.equal(invalid.body.code, 'table_key_unavailable');
      assert.deepEqual(invalid.body.diagnostics, { selectorOwner: { table: 'keyed', parameter: 'chosen' } });
    }
  }
  assert.equal(reads.filter(([source]) => source === 'Asset').length, 0);

  const changed = await update(selection);
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  assert.equal(changed.body.result.tables.some((table) => table.name === 'independent'), false);
  const completed = changed.body.result.tables.find((table) => table.name === 'dependent');
  assert.equal(completed.awaitingSelection, false);
  assert.deepEqual(completed.rows, [{ Code: 'Disabled asset' }]);
  const paged = await page({ op: 'rows', table: 'dependentPaged', selections: selection });
  assert.equal(paged.status, 200, JSON.stringify(paged.body));
  assert.deepEqual(paged.body.table.rows, [{ Code: 'Disabled asset' }]);
  assert.equal(reads.filter(([source]) => source === 'Independent').length, 1, 'selection must not recalculate independent blocks');
  assert.ok(reads.filter(([source]) => source === 'Asset').every(([, filter]) => filter.attribute.simple.value[0] === 'false'));

  const beforeConfigFailure = reads.length;
  configUnavailable = true;
  for (const failure of [await shell(), await update(selection)]) {
    assert.equal(failure.status, 502, JSON.stringify(failure.body));
    assert.equal(failure.body.reason, 'report_runtime_config_unavailable');
  }
  assert.equal(reads.length, beforeConfigFailure, 'no business data is read with unverified runtime limits');
  configUnavailable = false;

  options = [{ _id: 2, Code: 'First page', Enabled: true }, { _id: 1, Code: 'Renamed choice', Enabled: false }];
  assert.equal((await page({ op: 'options', limit: 1 })).body.items[0].label, 'First page');
  const reopened = await page({ op: 'rows', key });
  assert.equal(reopened.status, 200, JSON.stringify(reopened.body));
  assert.deepEqual(reopened.body.selectedOption, { key, label: 'Renamed choice' });
  options = options.slice(0, 1);
  await page({ op: 'options' });
  const missingKey = await page({ op: 'rows', key });
  assert.equal(missingKey.status, 404);
  assert.equal(missingKey.body.reason, 'table_key_unavailable');
  const missingDependentKey = await page({ op: 'rows', table: 'dependentPaged', selections: selection });
  assert.equal(missingDependentKey.status, 404);
  for (const failure of [missingKey, missingDependentKey]) {
    assert.deepEqual(failure.body.diagnostics, { selectorOwner: { table: 'keyed', parameter: 'chosen' } });
  }
  const cleared = await update([]);
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
  assert.equal(cleared.body.result.tables.find((table) => table.name === 'dependent').awaitingSelection, true);

  const beforeConflict = reads.length;
  const csrf = (await call('csrf')).body.token;
  assert.ok(csrf);
  const imported = createTemplateTransferPackage({ code: 'ImportedReport', spec: duplicateOwnerSpec }, { producerVersion: 'test' });
  const save = { code: name, spec: duplicateOwnerSpec };
  const writeConflicts = [
    await call('templates', { method: 'POST', body: save, csrf }),
    await call(`templates/${name}`, { method: 'PUT', body: save, csrf }),
    await call('template-transfer/prepare', { method: 'POST', body: { package: imported, mode: 'new' }, csrf })
  ];
  templates[name] = duplicateOwnerSpec;
  const runtimeConflicts = [await shell(), await update(selection),
    await page({ op: 'rows', table: 'dependentPaged', viewId: paged.body.viewId, selections: selection })];
  for (const failure of [...writeConflicts, ...runtimeConflicts]) {
    assert.equal(failure.status, writeConflicts.includes(failure) ? 400 : 422, JSON.stringify(failure.body));
    assert.equal(failure.body.code, 'table_selector_parameter_conflict');
    assert.equal(failure.body.reason, failure.body.code);
    assert.deepEqual(failure.body.diagnostics, { selectorOwner: { parameter: 'chosen', tables: ['keyed', 'dependent'] } });
    assert.ok(failure.body.errors.some(({ path, code }) =>
      path === '$.result.tables[2].presentation.largeTable.selector.parameter' && code === failure.body.code));
  }
  assert.deepEqual(writes, [], 'conflicts must not write a CMDBuild card');
  assert.equal(reads.length, beforeConflict, 'conflicts must not read business data or reuse a prepared view');
});
