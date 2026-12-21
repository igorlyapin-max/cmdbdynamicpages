import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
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
    { name: 'dependent', columns: ['Code'] }, { name: 'dependentPaged', title: 'Choice [${param.chosen}]',
      columns: ['Code'], presentation: { largeTable: { mode: 'all' } } }] }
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

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function redisFixture(t) {
  const epochs = new Map();
  const verifiedSources = new Map();
  let sequence = 0;
  const templateEpochs = new Map();
  const templateMutations = new Map();
  const resultGenerations = new Map();
  const results = new Map();
  const generationIndexes = new Map();
  const faults = { missingEpoch: false, delayedStore: false, invalidTemplateEpoch: false, exportStore: false };
  let generationWrites = 0;
  let templateEpochWrites = 0;
  const sourceEpochs = [];
  const sockets = new Set();
  const bulk = (value) => `$${Buffer.byteLength(value)}\r\n${value}\r\n`;
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let buffer = Buffer.alloc(0);
    socket.on('data', (data) => {
      buffer = Buffer.concat([buffer, data]);
      for (;;) {
        const header = buffer.indexOf('\r\n');
        if (header < 0) return;
        const parts = [];
        let offset = header + 2;
        const length = Number(buffer.subarray(1, header));
        for (let i = 0; i < length; i++) {
          const end = buffer.indexOf('\r\n', offset);
          if (end < 0) return;
          const size = Number(buffer.subarray(offset + 1, end));
          offset = end + 2 + size + 2;
          if (offset > buffer.length) return;
          parts.push(buffer.subarray(end + 2, offset - 2).toString());
        }
        buffer = buffer.subarray(offset);
        const [command, , , key, action, cooldown, id] = parts;
        if (command === 'EVAL' && (key.includes(':report-source-epoch:') || key.includes(':runtime-viewer-refresh:'))) {
          if (key.includes(':report-source-epoch:')) sourceEpochs.push(key);
          if (faults.missingEpoch) { socket.write('$-1\r\n'); continue; }
          let epoch = epochs.get(key);
          let status = 'read';
          let wait = 0;
          if (action !== '0') {
            status = epoch && action === '1' ? 'refresh-wait' : 'refresh';
            wait = Number(cooldown);
            if (status === 'refresh') epoch = `${Date.now()}:${id}`;
          }
          epoch ||= `0:${id}`;
          if (action !== '0') epochs.set(key, epoch);
          socket.write('*3\r\n' + bulk(epoch) + bulk(status) + ':' + wait + '\r\n');
        } else if (command === 'EVAL' && key.includes(':verified-v2:source-v2:')) {
          const args = parts.slice(3 + Number(parts[2]));
          const entry = verifiedSources.get(args[0]);
          if (key.includes(':lease:') || parts[1].includes('verified-v2:result')) socket.write(':1\r\n');
          else if (parts[1].includes('version ~= ARGV[i + 1]')) {
            const current = args.every((id, i) => i % 2 || verifiedSources.get(id)?.version === args[i + 1]);
            socket.write(current ? ':1\r\n' : ':0\r\n');
          } else if (parts[1].includes('verified-v2:put')) {
            verifiedSources.set(args[0], { ...JSON.parse(args[11]), retainUntil: Number(args[2]) });
            socket.write(bulk('stored'));
          } else if (parts[1].includes('return version')) {
            socket.write(entry && entry.startedAt >= Number(args[1] || 0) ? bulk(entry.version) : '$-1\r\n');
          } else if (entry && entry.startedAt >= Number(args[3] || 0) && (!args[2] || entry.version === args[2])) {
            socket.write('*2\r\n' + bulk(JSON.stringify(entry)) + ':' + entry.retainUntil + '\r\n');
          } else socket.write('$-1\r\n');
        } else if (command === 'EVAL' && key.includes(':source-v1:') && parts.length === 8) {
          if (faults.delayedStore) setTimeout(() => socket.write(bulk('stored')), 1100).unref();
          else socket.write(bulk('stored'));
        } else if (command === 'EVAL' && key.includes(':runtime-result-generation:')) {
          generationWrites++;
          const count = Number(parts[2]);
          const args = parts.slice(3 + count);
          if (count === 2 || count === 3) {
            const [token, , rotate, logicalId] = args;
            const generation = rotate === '1' ? token + (count === 3 ? ':' + ++sequence : '') : resultGenerations.get(key) || token;
            if (!generationIndexes.has(parts[4])) generationIndexes.set(parts[4], new Set());
            generationIndexes.get(parts[4]).add(logicalId);
            resultGenerations.set(key, generation);
            socket.write(bulk(generation));
          } else {
            assert.ok(count === 5 || count === 6);
            assert.match(parts[7], /:cache-policy-revision:/);
            if (faults.exportStore) { socket.write('-ERR fixture store unavailable\r\n'); continue; }
            const [generation, payload, , , , touch] = args;
            const storageKey = parts[4];
            const stored = resultGenerations.get(key) === generation && (touch !== '1' || results.has(storageKey));
            if (stored) results.set(storageKey, payload);
            socket.write(stored ? ':1\r\n' : ':0\r\n');
          }
        } else if (command === 'EVAL' && key.includes(':runtime-result-generation-index:')) {
          assert.equal(Number(parts[2]), 1);
          for (const id of generationIndexes.get(key) || []) resultGenerations.delete(parts[4] + id);
          socket.write(generationIndexes.delete(key) ? ':1\r\n' : ':0\r\n');
        } else if (command === 'SET' && parts[1].includes(':template-cache-mutation:')) {
          if (templateMutations.has(parts[1])) socket.write('$-1\r\n');
          else {
            templateMutations.set(parts[1], parts[2]);
            socket.write('+OK\r\n');
          }
        } else if (command === 'EVAL' && key.includes(':template-cache-mutation:')) {
          const released = templateMutations.get(key) === parts[4] && templateMutations.delete(key);
          socket.write(released ? ':1\r\n' : ':0\r\n');
        } else if (command === 'EVAL' && key.includes(':template-cache-epoch:')) {
          assert.equal(Number(parts[2]), 1);
          const [expected, next] = parts.slice(4);
          const changed = (templateEpochs.get(key) || '') === expected;
          if (changed) {
            templateEpochs.set(key, next);
            templateEpochWrites++;
          }
          socket.write(changed ? ':1\r\n' : ':0\r\n');
        } else if (command === 'GET' && parts[1].includes(':template-cache-epoch:')) {
          const epoch = faults.invalidTemplateEpoch ? 'unconfirmed' : templateEpochs.get(parts[1]);
          socket.write(epoch ? bulk(epoch) : '$-1\r\n');
        } else if (command === 'SET' && parts[1].includes(':template-cache-epoch:')) {
          templateEpochs.set(parts[1], parts[2]);
          socket.write('+OK\r\n');
        } else if (command === 'GET' && resultGenerations.has(parts[1])) {
          socket.write(bulk(resultGenerations.get(parts[1])));
        } else if (command === 'GET' && results.has(parts[1])) {
          const payload = results.get(parts[1]);
          const entry = faults.expireExportOnRecheck && JSON.parse(payload);
          if (entry?.data) {
            faults.exportExpiresAt = Date.now() + 500;
            socket.write(bulk(JSON.stringify({ ...entry, expiresAt: faults.exportExpiresAt })));
          } else socket.write(bulk(payload));
        } else if (command === 'PING') socket.write('+PONG\r\n');
        else if (command === 'INCR') socket.write(':' + ++sequence + '\r\n');
        else if (command === 'SET') socket.write('+OK\r\n');
        else if (command === 'SADD' || command === 'EXPIRE') socket.write(':1\r\n');
        else socket.write('$-1\r\n');
      }
    });
  });
  const port = await listen(server);
  t.after(() => new Promise((resolve) => {
    for (const socket of sockets) socket.destroy();
    server.close(resolve);
  }));
  return { faults, sourceEpochs, get generationWrites() { return generationWrites; },
    get templateEpochWrites() { return templateEpochWrites; }, url: 'redis://127.0.0.1:' + port };
}

function matchesFilter(rule, card) {
  if (rule.and) return rule.and.every((child) => matchesFilter(child, card));
  const { attribute, operator, value } = rule.simple;
  assert.equal(operator, 'equal');
  return value.includes(String(card[attribute]));
}

async function startViewer(t, redis, upstream, classAccess = '0', restCap = 10000) {
  const upstreamPort = upstream.listening ? upstream.address().port : await listen(upstream, t);
  const reservation = http.createServer();
  const port = await listen(reservation);
  await new Promise((resolve) => reservation.close(resolve));
  const origin = 'http://127.0.0.1:' + port;
  const bff = spawn(process.execPath, ['scripts/dev-proxy-server.mjs'], { env: {
    ...process.env, NODE_ENV: 'test', PROXY_HOST: '127.0.0.1', PROXY_PORT: String(port), CMDBUILD_ORIGIN: 'http://127.0.0.1:' + upstreamPort,
    CMDBDYNAMIC_REDIS_ENABLED: 'true', CMDBDYNAMIC_REDIS_URL: redis.url, CMDBDYNAMIC_REDIS_TIMEOUT_MS: '2500',
    CMDBDYNAMIC_REDIS_REQUIRED: 'false', CMDBDYNAMIC_HEALTH_REDIS_REQUIRED: 'false',
    CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: classAccess,
    CMDP_REPORT_REST_CAP: String(restCap),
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
  return async function call(path, { args, token = 'one', method = 'GET', body, csrf } = {}) {
    const response = await fetch(`${origin}${api}/${path}?${new URLSearchParams({ root, ...args })}`, {
      method, headers: { cookie: 'CMDBuild-Authorization=' + token,
        ...(csrf ? { origin, 'x-cmdbdynamicpages-csrf': csrf, 'content-type': 'application/json' } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(8000)
    });
    return { status: response.status, body: await response.json() };
  };
}

test('dynamic shell defers only selector-dependent blocks and resolves scoped, typed keys', async (t) => {
  const redis = await redisFixture(t);
  const templates = { [name]: spec,
    TableTitle: { version: 1, params: {
      system: { type: 'string', default: 'Default system' },
      optional: { type: 'string', required: false }
    }, steps: [select('independent', 'Independent', [
      { path: 'Code', op: 'equals', valueParam: 'optional', skipIfParamMissing: true }
    ])], result: { tables: [{
      ...spec.result.tables[0], title: 'NAT for ${param.system} [${param.optional}]', presentation: { largeTable: { mode: 'all' } }
    }] } },
    OrdinaryRefresh: { version: 1, cache: { scopeMode: 'privateUser' },
      steps: [spec.steps[0]], result: { tables: [spec.result.tables[0]] } },
    ExpiringSelector: { ...spec, cache: { ttlSeconds: 1 } },
    MissingOwner: { ...spec, steps: [...spec.steps,
    select('other', 'Asset', [{ path: 'Enabled', op: 'equals', valueParam: 'outside' }])],
  params: { ...spec.params, outside: { required: true, type: 'boolean' } },
  result: { tables: [...spec.result.tables, { name: 'other', columns: ['Code'] }] } } };
  const reads = [];
  const writes = [];
  let configUnavailable = false;
  let options = [{ _id: 1, Code: 'Off', Enabled: false }, { _id: 2, Code: 'On', Enabled: true }];
  const attributes = [{ name: 'Code', type: 'string' }, { name: 'Enabled', type: 'boolean' }, { name: 'Description', type: 'string' }]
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
  const call = await startViewer(t, redis, upstream);
  const get = (action, args, token, code = name) => call(`templates/${code}/${action}`, { args, token });
  const shell = (args, token, code) => get('run', { cmdpTableShell: '1', ...args }, token, code);
  const page = (query, args, code) => get('table-page', { cmdpTable: JSON.stringify({ table: 'keyed', ...query }), ...args }, 'one', code);
  const update = (selections, args, token, changed = ['keyed']) => shell({
    cmdpTable: JSON.stringify({ op: 'dependents', changed, selections }), ...args
  }, token);

  const cold = await shell();
  assert.equal(cold.status, 200, JSON.stringify(cold.body));
  assert.equal(cold.body.tableView.kind, 'dynamic');
  assert.equal(cold.body.cache.configuredScopeMode, 'permissionOnly');
  assert.equal(cold.body.cache.resultScopeReason, 'paged_viewer');
  assert.equal(cold.body.cache.status, 'ready');
  assert.equal(cold.body.cache.scopeMode, undefined);
  const initial = cold.body.result.tables;
  assert.deepEqual(initial.map(({ name }) => name), ['independent', 'keyed', 'dependent', 'dependentPaged']);
  assert.deepEqual(initial[0].rows, [{ Code: 'Independent row' }]);
  assert.equal(initial[1].presentation.largeTable.mode, 'key');
  assert.equal(initial[2].awaitingSelection, true);
  assert.equal(initial[3].awaitingSelection, true);
  assert.equal(initial[3].title, 'Choice []');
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
  assert.equal(changed.body.result.tables.find((table) => table.name === 'dependentPaged').title, 'Choice [false]');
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

  for (const code of ['OrdinaryRefresh', name]) {
    const scopeReason = code === name ? 'paged_viewer' : 'configured_private';
    const refresh = (args) => shell({ refresh: '1', ...args }, 'one', code);
    const beforeUnavailable = reads.length;
    redis.faults.missingEpoch = true;
    const unavailable = await refresh();
    assert.equal(unavailable.status, 503, JSON.stringify(unavailable.body));
    assert.equal(unavailable.body.reason, 'runtime_cache_unavailable');
    assert.equal(unavailable.body.result, undefined);
    assert.equal(reads.length, beforeUnavailable);
    redis.faults.missingEpoch = false;
    const refreshed = await refresh();
    assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
    assert.equal(refreshed.body.cache.status, 'refresh');
    assert.equal(refreshed.body.cache.resultScopeReason, scopeReason);
    assert.ok(refreshed.body.result);
    const beforeWait = reads.length;
    const waiting = await refresh({ maxRows: '7' });
    assert.equal(waiting.status, 200, JSON.stringify(waiting.body));
    assert.equal(waiting.body.cache.status, 'refresh-wait');
    assert.equal(waiting.body.cache.resultScopeReason, scopeReason);
    assert.ok(Date.parse(waiting.body.cache.nextRefreshAllowedAt) > Date.now());
    assert.equal(waiting.body.result, undefined);
    assert.equal(reads.length, beforeWait);
    const bypass = await shell({ refresh: '1', noCache: '1' }, 'one', code);
    assert.equal(bypass.status, 200, JSON.stringify(bypass.body));
    assert.equal(bypass.body.cache.status, 'refresh');
    assert.equal(bypass.body.cache.resultStatus, 'bypass');
    assert.equal(bypass.body.cache.reason, 'disabled');
  }

  redis.faults.delayedStore = true;
  const expiredOptions = await page({ op: 'options' }, {}, 'ExpiringSelector');
  assert.equal(expiredOptions.status, 404, JSON.stringify(expiredOptions.body));
  assert.equal(expiredOptions.body.reason, 'table_key_unavailable');
  assert.deepEqual(expiredOptions.body.diagnostics, { selectorOwner: { table: 'keyed', parameter: 'chosen' } });
  assert.equal(expiredOptions.body.items, undefined);
  redis.faults.delayedStore = false;
  const freshOptions = await page({ op: 'options' }, {}, 'ExpiringSelector');
  assert.equal(freshOptions.status, 200, JSON.stringify(freshOptions.body));
  const freshRows = await page({ op: 'rows', key: freshOptions.body.items[0].key }, {}, 'ExpiringSelector');
  assert.equal(freshRows.status, 200, JSON.stringify(freshRows.body));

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

  for (const [params, expected] of [
    [[], 'NAT for Default system []'],
    [[['system', 'Database system'], ['optional', 'prod']], 'NAT for Database system [prod]']
  ]) {
    const titled = await shell({ snapshotParams: JSON.stringify(params) }, 'one', 'TableTitle');
    assert.equal(titled.status, 200, JSON.stringify(titled.body));
    assert.equal(titled.body.result.tables[0].title, expected);
    assert.deepEqual(titled.body.result.tables[0].rows, []);
  }
  assert.equal(reads.length, beforeConflict, 'rendering a paged title must not read data');
});

test('class-checked Viewer verifies new views but never re-probes prepared indexes during paging', async (t) => {
  const redis = await redisFixture(t);
  const names = ['Choice', 'Independent', 'Asset'];
  const attributes = [{ name: 'Code', type: 'string' }, { name: 'Enabled', type: 'boolean' }]
    .map((field) => ({ ...field, active: true, _can_read: true }));
  const cards = {
    Choice: [{ _id: 1, Enabled: false, Code: 'Off' }, { _id: 2, Enabled: true, Code: 'On' }],
    Independent: [{ _id: 1, Code: 'Independent row' }],
    Asset: [{ _id: 1, Enabled: false, Code: 'Disabled asset', privateField: 'DO NOT LEAK' }]
  };
  const partialSpec = {
    ...spec, cache: { scopeMode: 'visibilityHash' },
    result: { tables: spec.result.tables.map((table) => table.name === 'dependentPaged'
      ? { ...table, columns: ['Code', 'privateField'] } : table) }
  };
  const groupedSpec = {
    ...spec, cache: { enabled: false },
    result: { tables: spec.result.tables.map((table) => table.name === 'dependentPaged'
      ? { ...table, presentation: { largeTable: { mode: 'all', groupKeys: ['Code'] } } } : table) }
  };
  const independentSelectorSpec = {
    ...spec, steps: [...spec.steps, select('choices', 'Choice')],
    result: { tables: spec.result.tables.map((table) => table === selectorTable ? {
      ...table, presentation: { largeTable: { mode: 'key',
        selector: { ...selectorTable.presentation.largeTable.selector, kind: 'result', source: 'choices' } } }
    } : table) }
  };
  const templates = { [name]: spec, PersonalShell: { ...spec, cache: { shareMode: 'user' } },
    PartialShell: partialSpec, LegacyGrouped: groupedSpec, ExpiringShell: { ...spec, cache: { ttlSeconds: 2 } },
    ResultSelector: independentSelectorSpec };
  const reads = [];
  const upstreamPaths = [];
  let denied = '';
  let assetProbesUntilDenial = 0;
  let onTemplateRead;
  let onAssetRead;
  const upstream = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://fixture');
    const { pathname } = url;
    upstreamPaths.push(pathname);
    const className = pathname.match(/\/classes\/([^/]+)/)?.[1];
    const token = req.headers['cmdbuild-authorization'];
    const tenantUnconfirmed = token.startsWith('tenant-reader-');
    let data = [];
    if (pathname.endsWith('/sessions/current')) {
      data = { username: token, role: 'Reader', ...(tenantUnconfirmed ? { availableTenants: ['north', 'south'] } : {}) };
    } else if (pathname.endsWith('/Cst_QueryTemplate/cards')) {
      data = Object.entries(templates).map(([code, entry]) => ({
        _id: code, Code: code, Description: code, Active: true, _can_read: true, _can_update: true,
        SpecJson: JSON.stringify(entry)
      }));
      if (onTemplateRead) data = await onTemplateRead(data, token);
    } else if (pathname.endsWith('/Cst_QueryToolConfig/cards')) {
      data = [{ _id: 1, Code: root, RootCode: root, Active: true, RuntimeConfigJson: '{}' }];
    } else if (pathname.endsWith('/classes')) {
      data = names.map((name) => ({ name, active: true }));
    } else if (names.includes(className)) {
      if (pathname.endsWith('/attributes')) data = className === 'Asset'
        ? [...attributes, { name: 'privateField', type: 'string', active: true, _can_read: false }] : attributes;
      else if (pathname.endsWith('/cards')) {
        reads.push(className);
        const filter = JSON.parse(url.searchParams.get('filter'));
        data = filter ? cards[className].filter((card) => matchesFilter(filter.attribute, card)) : cards[className];
        if (tenantUnconfirmed && ['Asset', 'Independent'].includes(className)) {
          data = data.map((card) => ({ ...card, Code: token }));
        }
        if (className === 'Asset' && onAssetRead) await onAssetRead(token);
      } else {
        if (className === 'Asset' && assetProbesUntilDenial > 0 && --assetProbesUntilDenial === 0) denied = className;
        data = { name: className, active: true, _can_read: className !== denied };
      }
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ success: true, data, meta: { total: Array.isArray(data) ? data.length : 1 } }));
  });
  const call = await startViewer(t, redis, upstream, '1');
  const shell = (options = {}, token, code = name) => call(`templates/${code}/run`, {
    args: { cmdpTableShell: '1', ...options }, token
  });
  const page = (query, token, code = name, argumentsFromUrl = {}) => call(`templates/${code}/table-page`, {
    args: { cmdpTable: JSON.stringify(query), ...argumentsFromUrl }, token
  });
  const options = (token) => page({ op: 'options', table: 'keyed' }, token);
  const update = (selections, token) => shell({
    cmdpTable: JSON.stringify({ op: 'dependents', changed: ['keyed'], selections })
  }, token);
  const ok = (result) => {
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body;
  };

  const initialShell = ok(await shell());
  assert.equal(initialShell.cache.status, 'miss', JSON.stringify([initialShell.cache, initialShell.result.trace]));
  assert.equal(ok(await shell({}, 'two')).cache.status, 'hit');
  assert.deepEqual(reads, ['Independent']);
  for (const token of ['one', 'two']) assert.equal(ok(await shell({}, token, 'PersonalShell')).cache.status, 'miss');
  assert.equal(ok(await shell({}, 'one', 'PersonalShell')).cache.status, 'hit');
  assert.equal(ok(await shell({ refresh: '1' }, 'one', 'PersonalShell')).cache.status, 'refresh');
  assert.equal(ok(await shell({}, 'two', 'PersonalShell')).cache.status, 'hit');

  const [{ key }] = ok(await options()).items;
  const selections = [['keyed', key]];
  const unowned = await update(selections, 'two');
  assert.equal(unowned.status, 404, JSON.stringify(unowned.body));
  assert.equal(ok(await options('two')).items[0].key, key);
  assert.equal(reads.filter((item) => item === 'Choice').length, 1);
  assert.equal(ok(await update(selections)).cache.status, 'miss');
  assert.equal(ok(await update(selections, 'two')).cache.status, 'hit');

  const [{ key: resultKey }] = ok(await page({ op: 'options', table: 'keyed' }, 'one', 'ResultSelector')).items;
  const choiceReads = reads.filter((item) => item === 'Choice').length;
  const resultPage = ok(await page({ op: 'rows', table: 'keyed', key: resultKey }, 'one', 'ResultSelector'));
  assert.deepEqual(resultPage.table.rows, [{ Code: 'Disabled asset', Enabled: 'false' }]);
  assert.equal(reads.filter((item) => item === 'Choice').length, choiceReads,
    'independent selector steps belong to the permission proof, not row execution');

  const rows = { op: 'rows', table: 'dependentPaged', selections };
  const first = ok(await page(rows));
  const cached = ok(await page(rows, 'two'));
  assert.deepEqual(cached.table.rows, [{ Code: 'Disabled asset' }]);
  assert.notEqual(cached.viewId, first.viewId, 'an index hit mints a new session-bound view');
  assert.equal(reads.filter((item) => item === 'Asset').length, 2,
    'the dependent table and its paged index reuse the same source; a different selector filter is separate');
  assert.equal((await page({ ...rows, viewId: first.viewId }, 'two')).status, 409);
  const beforePaging = upstreamPaths.length;
  const beforeFenceWrites = redis.generationWrites;
  const narrowed = ok(await page({ ...rows, viewId: cached.viewId, search: 'Disabled', sort: 'Code', limit: 1 }, 'two'));
  assert.equal(narrowed.viewId, cached.viewId);
  assert.deepEqual(narrowed.table.rows, cached.table.rows);
  const nextPage = ok(await page({ ...rows, viewId: cached.viewId, offset: 1 }, 'two'));
  assert.deepEqual(nextPage.table.rows, []);
  assert.ok(upstreamPaths.slice(beforePaging).every((path) => /\/(?:sessions\/current|Cst_QueryTemplate\/cards)$/.test(path)));
  assert.equal(redis.generationWrites, beforeFenceWrites, 'paging must not touch or rotate any result generation');
  assert.ok(first.tableCache, 'the initial persisted index reports tableCache');
  const { bytes, rows: count, dependencies } = first.pageCache;
  assert.ok(bytes > 0 && dependencies.classes > 0 && dependencies.fields > 0);
  assert.equal(count, 1);
  const { sourceCreatedAt, sourceExpiresAt } = first.pageCache;
  assert.ok(Date.parse(sourceCreatedAt) <= Date.now());
  const evidence = { bytes, rows: count, dependencies, scope: 'endpoint', sourceCreatedAt, sourceExpiresAt };
  assert.equal(first.pageCache.status, 'built');
  assert.equal(first.pageCache.sourceStatus, 'hit');
  assert.ok(Date.parse(first.pageCache.sourceExpiresAt) > Date.now());
  assert.deepEqual(cached.pageCache, { ...evidence, status: 'hit', sourceStatus: 'not_read' });
  assert.deepEqual(nextPage.pageCache, { ...evidence, status: 'view', resultStatus: 'hit', sourceStatus: 'not_read' });
  const { createdAt, expiresAt } = first.tableCache;
  for (const [field, value] of Object.entries({ createdAt, expiresAt })) {
    assert.equal(typeof value, 'string', `tableCache.${field} must be an ISO timestamp`);
    const timestamp = Date.parse(value);
    assert.ok(Number.isFinite(timestamp), `tableCache.${field} must be a valid timestamp`);
    assert.equal(value, new Date(timestamp).toISOString(), `tableCache.${field} must use ISO format`);
  }
  assert.ok(Date.parse(expiresAt) > Date.parse(createdAt), 'the cached index expires after creation');
  assert.deepEqual(cached.tableCache, first.tableCache, 'reopening reuses the persisted timestamps');
  assert.deepEqual(narrowed.tableCache, first.tableCache, 'search and sort preserve the view timestamps');
  assert.deepEqual(nextPage.tableCache, first.tableCache, 'paging preserves the view timestamps');
  assert.equal((await page({ ...rows, viewId: cached.viewId, selections: [] }, 'two')).status, 409);
  templates[name] = { ...spec, cache: { ttlSeconds: 601 } };
  assert.equal((await page({ ...rows, viewId: cached.viewId }, 'two')).status, 409);
  templates[name] = spec;

  const bypass = ok(await page(rows, 'two', name, { noCache: '1' }));
  assert.deepEqual(bypass.table.rows, cached.table.rows);
  assert.equal(Object.hasOwn(bypass, 'tableCache'), false, 'noCache omits tableCache even with a persisted index');
  assert.equal(bypass.pageCache.reason, 'disabled');

  const partialQuery = (query, token) => page({ op: 'rows', table: 'dependentPaged', ...query }, token,
    'PartialShell', { snapshotParams: JSON.stringify([['chosen', false]]) });
  const partial = ok(await partialQuery({}));
  const sharedPartial = ok(await partialQuery({}, 'two'));
  for (const result of [partial, sharedPartial, ok(await partialQuery({ viewId: sharedPartial.viewId }, 'two'))]) {
    assert.deepEqual(result.reportAccess, { partial: true });
    assert.deepEqual(result.table.columns, ['Code']);
    assert.doesNotMatch(JSON.stringify(result), /privateField|DO NOT LEAK/);
  }

  const beforeRecheck = reads.length;
  assetProbesUntilDenial = 2;
  const midHitDenial = await page(rows, 'two');
  assert.equal(midHitDenial.status, 403, JSON.stringify(midHitDenial.body));
  assert.equal(midHitDenial.body.table, undefined);
  assert.equal(reads.length, beforeRecheck, 'a denied hit does not recalculate or return cached rows');
  for (const result of [await update(selections, 'two'), await page(rows, 'two')]) {
    assert.equal(result.status, 403, JSON.stringify(result.body));
    assert.equal(result.body.table, undefined);
  }
  assert.equal(ok(await page({ ...rows, viewId: cached.viewId }, 'two')).viewId, cached.viewId,
    'fresh dependency denial applies to new indexes, not to an already authorized bounded view');
  denied = '';
  assert.equal(ok(await shell({ refresh: '1' })).cache.status, 'refresh');
  assert.equal(ok(await shell({ refresh: '1' })).cache.status, 'refresh-wait');
  assert.equal((await page({ ...rows, viewId: cached.viewId }, 'two')).status, 409);
  assert.equal((await update(selections, 'two')).status, 404);

  const csrf = ok(await call('csrf')).token;
  const clear = async (code) => {
    const expectedSpecHash = ok(await call(`templates/${code}`)).template.specHash;
    return ok(await call(`templates/${code}/cache/clear`, { method: 'POST', csrf, body: { expectedSpecHash, params: {} } }));
  };
  const pageParams = { snapshotParams: JSON.stringify([['chosen', false]]) };
  for (const code of [name, 'LegacyGrouped']) {
    const [{ key }] = ok(await page({ op: 'options', table: 'keyed' }, 'one', code)).items;
    const query = { ...rows, selections: [['keyed', key]] };
    const existing = ok(await page(query, 'one', code));
    if (code === 'LegacyGrouped') {
      const beforeDetails = upstreamPaths.length;
      assert.deepEqual(ok(await page({ ...query, op: 'details', group: existing.groupIds[0], viewId: existing.viewId },
        'one', code)).table.rows, [{ Code: 'Disabled asset' }]);
      assert.ok(upstreamPaths.slice(beforeDetails).every((path) => /\/(?:sessions\/current|Cst_QueryTemplate\/cards)$/.test(path)));
    }
    redis.faults.invalidTemplateEpoch = true;
    assert.equal((await page({ ...query, viewId: existing.viewId }, 'one', code)).status, 503);
    redis.faults.invalidTemplateEpoch = false;
    assert.equal((await clear(code)).mode, 'dynamicUser');
    const expired = await page({ ...query, viewId: existing.viewId }, 'one', code);
    assert.equal(expired.status, 409);
    assert.equal(expired.body.reason, 'table_view_expired');
    assert.equal((await page(query, 'one', code)).status, 404, 'a stale selector token cannot build another view');
    if (code === name) {
      assert.equal((await update([['keyed', key]], 'one')).status, 404, 'dependents also reject selectors issued before Clear');
      assert.equal(ok(await shell()).cache.status, 'miss', 'a cache hit from before Clear cannot serve the shell');
    }
    assert.equal(ok(await page({ op: 'options', table: 'keyed' }, 'one', code)).items[0].key, key);
    assert.notEqual(ok(await page(query, 'one', code)).viewId, existing.viewId);
  }

  for (const token of ['tenant-reader-one', 'tenant-reader-two', 'tenant-reader-one']) {
    const response = ok(await shell({}, token));
    assert.equal(response.cache.status, 'bypass');
    assert.deepEqual(response.result.tables.find(({ name }) => name === 'independent').rows, [{ Code: token }]);
    assert.deepEqual(ok(await page({ ...rows, selections: [] }, token, name, pageParams)).table.rows, [{ Code: token }]);
  }

  const savedHash = ok(await call(`templates/${name}`)).template.specHash;
  const clearSaved = (client, token, csrf) => client(`templates/${name}/cache/clear`, {
    method: 'POST', token, csrf, body: { expectedSpecHash: savedHash }
  });
  for (const [change, status, cause] of [
    [{ _id: 'replaced-template' }, 409, 'template_identity_changed'],
    [{ SpecJson: JSON.stringify({ ...spec, cache: { ttlSeconds: 601 } }) }, 409, 'spec_hash_changed'],
    [{ Active: false }, 409, 'template_activity_changed'],
    [{ _can_update: false }, 403],
    [{ _can_read: false }, 403]
  ]) {
    const before = redis.templateEpochWrites;
    let checks = 0;
    onTemplateRead = (data) => ++checks === 2
      ? data.map((card) => card.Code === name ? { ...card, ...change } : card) : data;
    const lateChange = await clearSaved(call, 'one', csrf);
    assert.equal(lateChange.status, status, JSON.stringify(lateChange.body));
    if (cause) assert.equal(lateChange.body.diagnostics?.cause, cause);
    assert.equal(redis.templateEpochWrites, before);
  }

  const other = await startViewer(t, redis, upstream, '1');
  const otherCsrf = ok(await other('csrf')).token;
  const entered = deferred();
  const release = deferred();
  let currentReads = 0;
  onTemplateRead = async (data, token) => {
    if (token === 'one' && ++currentReads === 2) {
      entered.resolve();
      await release.promise;
    }
    return data;
  };
  const beforeRace = redis.templateEpochWrites;
  const waitingClear = clearSaved(call, 'one', csrf);
  try {
    await Promise.race([entered.promise, waitingClear.then((result) => assert.fail(JSON.stringify(result)))]);
    const competing = await clearSaved(other, 'one', otherCsrf);
    assert.equal(competing.status, 409, JSON.stringify(competing.body));
    assert.equal(competing.body.reason, 'template_cache_mutation_busy');
  } finally {
    release.resolve();
  }
  assert.equal(ok(await waitingClear).mode, 'dynamicUser');
  assert.equal(redis.templateEpochWrites, beforeRace + 1);
  onTemplateRead = null;

  const drawing = deferred();
  const drawn = deferred();
  onAssetRead = async (token) => {
    if (token === 'two') {
      drawing.resolve();
      await drawn.promise;
    }
  };
  const oldRows = page({ ...rows, selections: [] }, 'two', name, { ...pageParams, noCache: '1' });
  try {
    await Promise.race([drawing.promise, oldRows.then((result) => assert.fail(JSON.stringify(result)))]);
    assert.equal(ok(await clearSaved(other, 'one', otherCsrf)).mode, 'dynamicUser');
  } finally {
    drawn.resolve();
  }
  const staleRows = await oldRows;
  assert.equal(staleRows.status, 409);
  assert.equal(staleRows.body.viewId, undefined);
  onAssetRead = null;

  const shortPage = (query = {}) => page({ ...rows, selections: [], ...query }, 'one', 'ExpiringShell', pageParams);
  const short = ok(await shortPage());
  const shortExpiry = Date.parse(short.tableCache.expiresAt);
  assert.ok(shortExpiry > Date.now());
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, shortExpiry - Date.now() - 1500)));
  const shortNext = ok(await shortPage({ viewId: short.viewId }));
  assert.equal(shortNext.viewId, short.viewId);
  assert.equal(shortNext.tableCache.expiresAt, short.tableCache.expiresAt);
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, shortExpiry - Date.now() + 50)));
  assert.equal((await shortPage({ viewId: short.viewId })).status, 409, 'paging does not extend reported view lifetime');
  assert.deepEqual(redis.sourceEpochs, []);
});

async function startReportCallFixture(t, { restLimit = 20, classAccess = '1', redisUrl,
  executionTimeoutMs, localPrecheckDelayMs = 0, assetReadDelayMs = 0 } = {}) {
  const redis = redisUrl ? { url: redisUrl } : await redisFixture(t);
  const output = {
    className: 'Asset', fields: [{ name: 'Class', type: 'string' }, { name: '_id', type: 'id' },
      { name: 'Code', type: 'string' }], keys: ['Class', '_id']
  };
  const exported = { name: 'assetRows', source: 'assets', ...output };
  const child = {
    version: 1, params: { childEnabled: { type: 'boolean', required: true } },
    steps: [select('assets', 'Asset', [{ path: 'Enabled', op: 'equals', valueParam: 'childEnabled' }])],
    reportExports: [exported], result: { tables: [{ name: 'assets', columns: ['Code'] }] }
  };
  const callReport = {
    type: 'callReport', as: 'imported', reportCode: 'AssetExport', exportName: exported.name,
    bindings: { childEnabled: { param: 'parentEnabled' } }, output
  };
  const parent = {
    version: 1, params: { parentEnabled: { type: 'boolean', required: true } },
    steps: [callReport], result: { tables: [{ name: 'imported', columns: ['Code'] }] }
  };
  const templates = {
    AssetExport: child, AssetCaller: parent,
    LiteralCaller: { ...parent, params: {}, steps: [{ ...callReport, bindings: { childEnabled: { value: false } } }] }
  };
  const reads = [];
  const classChecks = [];
  let assetReadable = true;
  let assetMetadataReadable = true;
  let failAssetRead = false;
  let localReadable = true;
  let revokeLocalAfterRead = false;
  let localReads = 0;
  let localChecks = 0;
  const cards = [
    { _id: 1, Class: 'Asset', Code: 'Disabled asset', Enabled: false, Address: '192.0.2.1' },
    { _id: 2, Class: 'Asset', Code: 'Enabled asset', Enabled: true, Address: '192.0.2.2' }
  ];
  const attributes = [{ name: 'Code', type: 'string' }, { name: 'Description', type: 'string' },
    { name: 'Enabled', type: 'boolean' }, { name: 'Address', type: 'ipAddress' },
    { name: 'Site', type: 'reference', targetClass: 'Asset' }]
    .map((field) => ({ ...field, active: true, _can_read: true }));
  const upstream = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://fixture');
    const { pathname } = url;
    const token = req.headers['cmdbuild-authorization'];
    let data = [];
    let delayMs = 0;
    if (pathname.endsWith('/sessions/current')) {
      data = { username: token, role: 'Reader' };
    } else if (pathname.endsWith('/Cst_QueryTemplate/cards')) {
      data = Object.entries(templates).map(([code, entry]) => ({
        _id: code, Code: code, Description: code, Active: true, _can_read: true,
        SpecJson: JSON.stringify(entry)
      }));
    } else if (pathname.endsWith('/Cst_QueryToolConfig/cards')) {
      data = [{ _id: 1, Code: root, RootCode: root, Active: true,
        RuntimeConfigJson: JSON.stringify({ executionLimits: {
          executionTimeoutMs
        } }) }];
    } else if (pathname.endsWith('/domains')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: true, data: [{ name: 'Membership' }], meta: { total: 2 } }));
      return;
    } else if (pathname.endsWith('/domains/Membership')) {
      data = { name: 'Membership' };
    } else if (pathname.endsWith('/classes')) {
      data = ['Asset', 'Local'].map((name) => ({ name, active: true }));
    } else if (pathname.endsWith('/classes/Asset')) {
      classChecks.push(token);
      data = { name: 'Asset', active: true, _can_read: assetReadable && assetMetadataReadable };
      if (redis.faults?.exportExpiresAt) {
        const wait = Math.max(0, redis.faults.exportExpiresAt - Date.now() + 10);
        delete redis.faults.exportExpiresAt;
        setTimeout(() => res.end(JSON.stringify({ success: true, data })), wait);
        return;
      }
    } else if (pathname.endsWith('/classes/Asset/attributes')) {
      data = attributes;
    } else if (pathname.endsWith('/classes/Local')) {
      localChecks++;
      if (localChecks % 2 === 1) delayMs = localPrecheckDelayMs;
      data = { name: 'Local', active: true, _can_read: localReadable };
    } else if (pathname.endsWith('/classes/Local/attributes')) {
      data = attributes;
    } else if (pathname.endsWith('/classes/Local/cards')) {
      localReads++;
      if (revokeLocalAfterRead) localReadable = false;
      data = [{ _id: 3, Class: 'Local', Code: 'Local row' }];
    } else if (pathname.endsWith('/classes/Asset/cards')) {
      if (!assetReadable) { res.writeHead(403).end(); return; }
      if (failAssetRead) { res.writeHead(502).end(); return; }
      delayMs = assetReadDelayMs;
      const filter = JSON.parse(url.searchParams.get('filter'));
      reads.push({ token, filter });
      data = filter ? cards.filter((card) => matchesFilter(filter.attribute, { ...card, Id: card._id })) : cards;
    }
    const send = () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: true, data, meta: { total: Array.isArray(data) ? data.length : 1 } }));
    };
    if (delayMs) setTimeout(send, delayMs);
    else send();
  });
  const call = await startViewer(t, redis, upstream, classAccess, restLimit);
  const run = (code, params = [], args) => call(`templates/${code}/run`, {
    args: { ...(params.length ? { snapshotParams: JSON.stringify(params) } : {}), ...args }, token: 'report-reader'
  });
  return { run, reads, classChecks, templates, child, exported, callReport, cards, redis,
    denyAssets: () => { assetReadable = false; }, failAssets: () => { failAssetRead = true; },
    denyAssetMetadata: () => { assetMetadataReadable = false; },
    localAccess: (allowed, revokeAfterRead = false) => { localReadable = allowed; revokeLocalAfterRead = revokeAfterRead; },
    localCounts: () => ({ reads: localReads, checks: localChecks }) };
}

function reportCallResult(response) {
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.result;
}

test('callReport reuses the standalone export under the same class-checked session', async (t) => {
  const { run, reads, classChecks } = await startReportCallFixture(t);
  const child = reportCallResult(await run('AssetExport', [['childEnabled', true]]));
  assert.deepEqual(child.tables[0].rows, [{ Code: 'Enabled asset' }]);
  assert.ok(reads.length > 0, 'standalone execution must read the export source');
  const warmedReads = reads.length;
  const warmedChecks = classChecks.length;

  const parent = reportCallResult(await run('AssetCaller', [['parentEnabled', true]]));
  assert.deepEqual(parent.tables[0].rows, [{ Code: 'Enabled asset' }]);
  assert.ok(classChecks.length > warmedChecks, 'a warm export still rechecks class access');
  assert.ok(classChecks.every((token) => token === 'report-reader'));
  assert.equal(reads.length, warmedReads, 'the caller must not reread the warmed export source');
});

test('callReport and standalone follow the latest compatible executable export', async (t) => {
  const { run, reads, templates, child } = await startReportCallFixture(t);
  const inputs = [['parentEnabled', true]];
  const first = reportCallResult(await run('AssetCaller', inputs));
  assert.deepEqual(first.tables[0].rows, [{ Code: 'Enabled asset' }]);
  const firstCalls = reads.length;
  const standalone = reportCallResult(await run('AssetExport', [['childEnabled', true]]));
  assert.equal(standalone.tables[0].rows[0].Code, 'Enabled asset');
  assert.equal(reads.length, firstCalls, 'a standalone table can reuse the same verified source as an export');

  templates.AssetExport = { ...child, steps: [select('assets', 'Asset', [{ path: 'Enabled', op: 'equals', value: false }])] };
  const updated = reportCallResult(await run('AssetCaller', inputs));
  assert.deepEqual(updated.tables[0].rows, [{ Code: 'Disabled asset' }]);
  assert.ok(reads.length > firstCalls, 'the recalculated source must not return the former cache entry');
});

test('callReport executes a cold literal binding with its own REST budget', async (t) => {
  const { run, reads } = await startReportCallFixture(t);
  const result = reportCallResult(await run('LiteralCaller', [], { maxRestCalls: '1' }));
  assert.deepEqual(result.tables[0].rows, [{ Code: 'Disabled asset' }]);
  const { reportCall } = result.trace.find(({ as }) => as === 'imported');
  assert.equal(reportCall.restLimit, 20);
  assert.ok(reportCall.restCalls > 1, 'child execution must exceed the parent override');
  assert.ok(reads.length > 0, 'the cold child must read its source');
});

test('callReport leaf limits and caller ID enrichment use independent counters', async (t) => {
  const { run, reads, templates } = await startReportCallFixture(t);
  const caller = templates.LiteralCaller;
  templates.LiteralCaller = { ...caller, steps: [...caller.steps, {
    type: 'selectCards', as: 'addresses', className: 'Asset', from: 'imported',
    filters: [{ path: '_id', op: 'equals', compareAs: 'id', valueColumn: '_id' }]
  }], result: { tables: [{ name: 'addresses', columns: ['Address'] }] } };
  const result = reportCallResult(await run('LiteralCaller', [], { maxRestCalls: '4' }));
  assert.deepEqual(result.tables[0].rows, [{ Address: '192.0.2.1' }], JSON.stringify({ reads, trace: result.trace }));
  const call = result.trace.find(({ as }) => as === 'imported');
  const enrichment = result.trace.find(({ as }) => as === 'addresses');
  assert.equal(call.restCalls, 0);
  assert.ok(call.reportCall.restCalls + result.limits.restCalls > 4);
  assert.ok(enrichment.restCalls > 0 && result.limits.restCalls <= 4);
  assert.ok(reads.at(-1).filter, 'the local read is restricted by card ID');
  const limited = await run('LiteralCaller', [], { maxRestCalls: '1' });
  assert.equal(limited.status, 422, JSON.stringify(limited.body));
  assert.ok(limited.body.diagnostics.limits.some(({ stepAlias, limitName }) => stepAlias === 'addresses' && limitName === 'maxRestCalls'));
  assert.equal(limited.body.diagnostics.reportCall, undefined);
});

test('callReport reports the child limit without consuming the parent allowance', async (t) => {
  const { run } = await startReportCallFixture(t, { restLimit: 1, classAccess: '0' });
  const response = await run('LiteralCaller', [], { maxRestCalls: '20' });
  assert.equal(response.status, 422, JSON.stringify(response.body));
  assert.equal(response.body.diagnostics.reportCall.restLimit, 1);
  assert.equal(response.body.diagnostics.reportCall.restCalls, 1);
  assert.ok(response.body.diagnostics.limits.some(({ stepAlias, limitName }) => stepAlias === 'assets' && limitName === 'maxRestCalls'));
});

test('callReport keeps the permission REST budget separate from data reads', async (t) => {
  const { run, classChecks } = await startReportCallFixture(t, { restLimit: 4 });
  const report = reportCallResult(await run('LiteralCaller', [], { maxRestCalls: '1' }));
  const { reportCall } = report.trace.find(({ as }) => as === 'imported');
  assert.ok(reportCall.restCalls > 0 && reportCall.accessRestCalls > 0);
  assert.equal(reportCall.restLimit, 4);
  assert.equal(classChecks.length, 3, 'pre-read, post-read and parent publication proofs');
  assert.equal(reportCall.accessRestLimit, 3 * reportCall.restLimit);
  assert.ok(reportCall.accessRestCalls > 2 * reportCall.restLimit && reportCall.accessRestCalls <= reportCall.accessRestLimit);
  assert.equal(report.limits.restCalls, 0);
  assert.ok(reportCall.restCalls + reportCall.accessRestCalls > 4);
});

test('callReport returns fully read rows when Redis rejects a cache write', async (t) => {
  const { run, redis } = await startReportCallFixture(t);
  redis.faults.exportStore = true;
  const report = reportCallResult(await run('LiteralCaller'));
  assert.deepEqual(report.tables[0].rows, [{ Code: 'Disabled asset' }]);
});

test('callReport passes reference IDs to a dependent selection after a cache hit', async (t) => {
  const { run, child, exported, templates, cards, reads } = await startReportCallFixture(t);
  cards[0].Site = { _id: 2, description: 'Reference label' };
  const fields = [...exported.fields, { name: 'Site', type: 'reference' }];
  templates.AssetExport = { ...child, reportExports: [{ ...exported, fields }] };
  const parent = templates.LiteralCaller;
  const [step] = parent.steps;
  templates.LiteralCaller = { ...parent, steps: [{ ...step, output: { ...step.output, fields } }, {
    type: 'selectCards', as: 'linked', className: 'Asset', from: 'imported',
    filters: [{ path: '_id', op: 'equals', compareAs: 'id', valueColumn: 'Site' }]
  }], result: { tables: [{ name: 'linked', columns: ['Code'] }] } };
  for (const status of ['miss', 'hit']) {
    const report = reportCallResult(await run('LiteralCaller'));
    assert.equal(report.trace.find(({ as }) => as === 'imported').reportCall.cache, status);
    assert.deepEqual(report.tables[0].rows, [{ Code: 'Enabled asset' }], JSON.stringify(reads));
    assert.doesNotMatch(JSON.stringify(report), /rawFields/);
  }
});

test('callReport never serves a warmed export or skips the access proof with noCache', async (t) => {
  const { run, classChecks, denyAssets } = await startReportCallFixture(t);
  reportCallResult(await run('AssetExport', [['childEnabled', true]]));
  denyAssets();
  for (const args of [{}, { noCache: '1' }]) {
    const count = classChecks.length;
    const response = await run('AssetCaller', [['parentEnabled', true]], args);
    assert.equal(response.status, 403, JSON.stringify(response.body));
    assert.equal(response.body.result, undefined);
    assert.ok(classChecks.length > count);
  }
});

test('composed runtime proves only executed parent sources before and after reading them', async (t) => {
  const { run, templates, localAccess, localCounts } = await startReportCallFixture(t);
  const parent = templates.LiteralCaller;
  const local = select('local', 'Local', []);
  templates.LiteralCaller = { ...parent, steps: [...parent.steps, local] };
  localAccess(false);
  reportCallResult(await run('LiteralCaller', [], { noCache: '1' }));
  assert.deepEqual(localCounts(), { reads: 0, checks: 0 });

  templates.LiteralCaller.result = { tables: [...parent.result.tables, { name: local.as, columns: ['Code'] }] };
  const deniedBefore = await run('LiteralCaller', [], { noCache: '1' });
  assert.equal(deniedBefore.status, 403, JSON.stringify(deniedBefore.body));
  assert.equal(localCounts().reads, 0);

  localAccess(true, true);
  const deniedAfter = await run('LiteralCaller', [], { noCache: '1' });
  assert.equal(deniedAfter.status, 403, JSON.stringify(deniedAfter.body));
  assert.equal(deniedAfter.body.result, undefined);
  assert.deepEqual(localCounts(), { reads: 1, checks: 3 });
});

test('checked parent requires child access with either child cache or request cache disabled', async (t) => {
  const { run, child, templates, reads, classChecks, denyAssetMetadata } = await startReportCallFixture(t);
  templates.AssetExport = { ...child, cache: { enabled: false } };
  const result = reportCallResult(await run('LiteralCaller'));
  assert.equal(result.trace.find(({ as }) => as === 'imported').reportCall.cache, 'bypass');
  assert.ok(classChecks.length >= 2);
  const before = reads.length;
  denyAssetMetadata();
  for (const args of [{}, { noCache: '1' }]) {
    const denied = await run('LiteralCaller', [], args);
    assert.equal(denied.status, 403, JSON.stringify(denied.body));
    assert.equal(denied.body.result, undefined);
  }
  assert.equal(reads.length, before);
});

test('class-checked paged Viewer shell verifies composed ordinary blocks, not unopened paged tables', async (t) => {
  const { run, templates, localAccess, localCounts } = await startReportCallFixture(t);
  const parent = templates.LiteralCaller;
  templates.LiteralCaller = { ...parent, steps: [...parent.steps,
    select('ordinary', 'Local', []), select('paged', 'Asset', [])],
  result: { tables: [...parent.result.tables, { name: 'ordinary', columns: ['Code'] },
    { name: 'paged', columns: ['Code'], presentation: { largeTable: { mode: 'all' } } }] } };
  localAccess(true);
  const payload = reportCallResult(await run('LiteralCaller', [], { cmdpTableShell: '1', noCache: '1' }));
  assert.deepEqual(payload.tables.find(({ name }) => name === 'ordinary').rows, [{ Code: 'Local row' }]);
  assert.deepEqual(localCounts(), { reads: 1, checks: 2 });
  localAccess(false);
  const denied = await run('LiteralCaller', [], { cmdpTableShell: '1', noCache: '1' });
  assert.equal(denied.status, 403, JSON.stringify(denied.body));
  assert.equal(denied.body.result, undefined);
  assert.deepEqual(localCounts(), { reads: 1, checks: 3 });
});

test('callReport does not return an export whose TTL elapses during the final access proof', async (t) => {
  const { run, redis } = await startReportCallFixture(t);
  reportCallResult(await run('LiteralCaller'));
  redis.faults.expireExportOnRecheck = true;
  const response = await run('LiteralCaller');
  assert.equal(response.status, 409, JSON.stringify(response.body));
  assert.equal(response.body.code, 'runtime_cache_generation_changed');
  assert.equal(response.body.result, undefined);
});

test('composed run and paged Viewer preserve the parent post-proof budget across a slow child', async (t) => {
  const { run, templates, localCounts } = await startReportCallFixture(t, {
    executionTimeoutMs: 1800, localPrecheckDelayMs: 650, assetReadDelayMs: 1400
  });
  const parent = templates.LiteralCaller;
  const local = select('local', 'Local', []);
  templates.LiteralCaller = { ...parent, steps: [...parent.steps, local],
    result: { tables: [...parent.result.tables, { name: local.as, columns: ['Code'] }] } };
  const ordinary = reportCallResult(await run('LiteralCaller', [], { noCache: '1' }));
  assert.deepEqual(ordinary.tables.find(({ name }) => name === local.as).rows, [{ Code: 'Local row' }]);
  assert.deepEqual(localCounts(), { reads: 1, checks: 2 });

  templates.LiteralCaller.steps.push(select('paged', 'Asset', []));
  templates.LiteralCaller.result.tables.push({ name: 'paged', columns: ['Code'], presentation: { largeTable: { mode: 'all' } } });
  const viewer = reportCallResult(await run('LiteralCaller', [], { cmdpTableShell: '1', noCache: '1' }));
  assert.deepEqual(viewer.tables.find(({ name }) => name === local.as).rows, [{ Code: 'Local row' }]);
  assert.deepEqual(localCounts(), { reads: 2, checks: 4 });
});

async function assertFreshReportCall(t, redisUrl) {
  const { run, cards, reads, failAssets, templates } = await startReportCallFixture(t, { redisUrl });
  const inputs = [['parentEnabled', true]];
  const read = (args) => run('AssetCaller', inputs, args);
  assert.deepEqual(reportCallResult(await read()).tables[0].rows, [{ Code: 'Enabled asset' }]);
  const warmReads = reads.length;
  cards[1].Code = 'Updated asset';
  assert.deepEqual(reportCallResult(await read()).tables[0].rows, [{ Code: 'Enabled asset' }]);
  assert.equal(reads.length, warmReads);
  const refreshed = await read({ refresh: '1' });
  assert.equal(refreshed.body.cache?.status, 'refresh', JSON.stringify(refreshed.body));
  assert.deepEqual(reportCallResult(refreshed).tables[0].rows, [{ Code: 'Updated asset' }]);
  assert.deepEqual(reportCallResult(await read()).tables[0].rows, [{ Code: 'Updated asset' }]);
  templates.AssetCaller = { ...templates.AssetCaller, cache: { ttlSeconds: 10 } };
  failAssets();
  const failed = await read({ refresh: '1' });
  assert.ok(failed.status >= 400, JSON.stringify(failed.body));
  assert.notEqual(failed.body.cache?.status, 'refresh');
}

test('callReport refresh acknowledges only the newly read result, bypassing the warmed export', async (t) => {
  await assertFreshReportCall(t);
});

test('callReport refresh rotates the export in real Redis', { skip: !process.env.CMDP_TEST_CALL_REPORT_REDIS_URL }, async (t) => {
  await assertFreshReportCall(t, process.env.CMDP_TEST_CALL_REPORT_REDIS_URL);
});

test('callReport reuses verified sources and refreshes dependent exports only for the changed filter', async (t) => {
  const { run, reads, cards, templates, child, callReport } = await startReportCallFixture(t);
  templates.OtherExport = { ...child, cache: { scopeMode: 'visibilityHash' } };
  templates.OtherCaller = { ...templates.AssetCaller, steps: [{ ...callReport, reportCode: 'OtherExport' }] };
  const read = async (code, enabled, args) => reportCallResult(await run(code, [['parentEnabled', enabled]], args));
  const cache = (result) => result.trace.find(({ reportCall }) => reportCall).reportCall.cache;
  assert.equal(cache(await read('AssetCaller', true)), 'miss');
  assert.equal(cache(await read('AssetCaller', false)), 'miss');
  const warm = reads.length;
  assert.equal(cache(await read('OtherCaller', true)), 'miss');
  assert.equal(reads.length, warm, 'a different export can reuse the same verified source');
  cards[1].Code = 'Updated asset';
  assert.equal(cache(await read('OtherCaller', true, { refresh: '1' })), 'miss');
  const refreshed = reads.length;
  assert.ok(refreshed > warm);
  const changed = await read('AssetCaller', true);
  assert.equal(cache(changed), 'miss');
  assert.deepEqual(changed.tables[0].rows, [{ Code: 'Updated asset' }]);
  assert.equal(cache(await read('AssetCaller', false)), 'hit');
  assert.equal(reads.length, refreshed);
});

test('callReport accepts an empty selection and rejects a silently truncated catalog', async (t) => {
  const { run, cards, templates, child } = await startReportCallFixture(t, { classAccess: '0' });
  cards.splice(0);
  const result = reportCallResult(await run('LiteralCaller'));
  assert.deepEqual(result.tables[0].rows, []);
  assert.deepEqual(result.tables[0].columns, ['Code']);

  const output = { fields: [{ name: 'Domain', type: 'string' }], keys: ['Domain'] };
  templates.AssetExport = { ...child, params: {}, steps: [{ type: 'listDomains', as: 'catalog' }],
    reportExports: [{ ...output, name: 'domains', source: 'catalog' }], result: { tables: [{ name: 'catalog' }] } };
  templates.LiteralCaller = { ...templates.LiteralCaller, steps: [{ type: 'callReport', as: 'imported',
    reportCode: 'AssetExport', exportName: 'domains', bindings: {}, output }],
  result: { tables: [{ name: 'imported', columns: ['Domain'] }] } };
  const limited = await run('LiteralCaller');
  assert.equal(limited.status, 422, JSON.stringify(limited.body));
  assert.equal(limited.body.code, 'report_call_incomplete');
  assert.ok(limited.body.diagnostics.limits.some(({ limitName, stepAlias, total }) =>
    limitName === 'maxDomains' && stepAlias === 'catalog' && total === 2), JSON.stringify(limited.body));
});

test('callReport rejects incompatible and nested exports before reading cards', async (t) => {
  const { run, reads, templates, child, exported, callReport } = await startReportCallFixture(t);
  const changedFields = exported.fields.map((field) => field.name === 'Code' ? { ...field, type: 'integer' } : field);
  for (const [entry, reason] of [
    [{ ...child, reportExports: [{ ...exported, fields: changedFields }] }, 'report_call_contract_changed'],
    [{ ...child, reportExports: [{ ...exported, source: 'missingSource' }] }, 'report_call_contract_changed'],
    [{ ...child, steps: [...child.steps, { ...callReport, reportCode: 'AnotherReport' }] }, 'report_call_nested']
  ]) {
    templates.AssetExport = entry;
    const response = await run('AssetCaller', [['parentEnabled', true]]);
    assert.equal(response.status, 422, JSON.stringify(response.body));
    assert.equal(response.body.code, reason, JSON.stringify(response.body));
    const { report, exportName, stepAlias } = response.body.diagnostics.reportCall;
    assert.deepEqual({ report, exportName, stepAlias }, {
      report: 'AssetExport', exportName: 'assetRows', stepAlias: 'imported'
    });
    assert.deepEqual(reads, [], reason);
  }
});
