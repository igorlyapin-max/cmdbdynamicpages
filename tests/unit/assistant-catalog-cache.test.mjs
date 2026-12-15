import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import test from 'node:test';

const token = 'fixture-session';
const root = 'Cst_QueryTool';
const item = (name, extra) => ({ name, active: true, ...extra });
let instance = 0;

async function loadServer(env = {}) {
  const settings = {
    CMDBUILD_ORIGIN: 'http://fixture.invalid', CMDBUILD_RETRY_ENABLED: 'false',
    CMDBDYNAMIC_REDIS_ENABLED: 'true', CMDBDYNAMIC_REDIS_URL: 'redis://fixture.invalid/0',
    CMDBDYNAMIC_REDIS_PASSWORD: '', CMDBDYNAMIC_REDIS_PASSWORD_FILE: '',
    CMDP_CATALOG_CACHE_TTL_SEC: '', CMDP_REPORT_CATALOG_CAP: '1200', ...env
  };
  const previous = new Map(Object.keys(settings).map((key) => [key, process.env[key]]));
  Object.assign(process.env, settings);
  try {
    return await import(`../../scripts/dev-proxy-server.mjs?assistant-catalog=${++instance}`);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function fixture(t) {
  const state = {
    session: { username: 'private-user', role: 'Reader', rolePrivileges: { view: true }, grants: ['private-grant'] },
    classes: [item('Device', { _description_translation: 'Translated', help: 'private-help' })],
    domains: [item('Link', { sources: ['Device'], destinations: ['Device'] })],
    calls: [], commands: [], values: new Map(), published: new Map(), orders: new Map()
  };
  t.mock.method(http, 'request', (options, callback) => {
    assert.equal(options.method, 'GET');
    const { pathname, searchParams } = new URL(options.path, 'http://fixture.invalid');
    const path = pathname.slice('/cmdbuild/services/rest/v3/'.length);
    const start = Number(searchParams.get('start'));
    state.calls.push({ path, start, token: options.headers['CMDBuild-Authorization'] });
    let reply = state.override?.(path, start);
    if (!reply) {
      if (path === 'sessions/current') reply = { data: state.session };
      else if (path === 'classes' || path === 'domains') {
        assert.equal(searchParams.get('detailed'), 'true');
        assert.equal(searchParams.has('scope'), false);
        const rows = state[path];
        const size = Math.min(127, Number(searchParams.get('limit')));
        reply = { data: rows.slice(start, start + size), meta: { start, total: rows.length } };
      } else if (['lookup_types', 'classes/Cst_QueryToolConfig/cards'].includes(path)) reply = { data: [] };
      else assert.fail('Unexpected request: ' + path);
    }
    const { statusCode = 200, ...data } = reply;
    return Object.assign(new EventEmitter(), {
      setTimeout() {},
      end() {
        const send = () => {
          const response = Object.assign(new EventEmitter(), { statusCode });
          callback(response);
          response.emit('data', Buffer.from(JSON.stringify(data)));
          response.emit('end');
        };
        if (state.schedule) state.schedule(path, send);
        else send();
      }
    });
  });
  // Exercise the production Redis command encoder, reply parser and deadline without a listener.
  const bulk = (value) => value === undefined ? '$-1\r\n' : `$${Buffer.byteLength(value)}\r\n${value}\r\n`;
  t.mock.method(net, 'createConnection', () => {
    const socket = Object.assign(new EventEmitter(), {
      destroy() {},
      write(buffer) {
        const parts = buffer.toString().split('\r\n').slice(2, -1).filter((_, index) => index % 2 === 0);
        state.commands.push(parts);
        const [operation] = parts;
        if (state.offline === true || state.offline === operation) return socket.emit('error', new Error('offline'));
        const reply = (data) => socket.emit('data', Buffer.from(data));
        if (operation === 'INCR') {
          const order = (state.orders.get(parts[1]) || 0) + 1;
          state.orders.set(parts[1], order);
          reply(`:${order}\r\n`);
        } else if (operation === 'MGET') {
          const [, key, publishedKey] = parts;
          const response = '*2\r\n' + bulk(state.values.get(key)) + bulk(state.published.get(publishedKey));
          state.onGet?.();
          reply(response);
        } else if (operation === 'EVAL') {
          const [, , , key, publishedKey, mode, generation, value] = parts;
          const published = state.published.get(publishedKey) ?? '0';
          if (mode === 'refresh') {
            if (Number(generation) <= Number(published)) return reply(':0\r\n');
            state.published.set(publishedKey, generation);
          } else {
            if (generation !== published) return reply(':0\r\n');
            if (state.values.has(key)) return reply('$-1\r\n');
          }
          state.values.set(key, value);
          reply('+OK\r\n');
        } else assert.fail(operation);
      }
    });
    queueMicrotask(() => socket.emit('connect'));
    return socket;
  });
  return state;
}

test('complete paginated metadata is permission-filtered before caching; stats survive a cache hit', async (t) => {
  const { readAssistantCatalog } = await loadServer();
  const f = fixture(t);
  for (const kind of ['classes', 'domains']) {
    f[kind].push(item('PrivateA', { _can_read: false }), item('PrivateB', { permissions: { _can_read: false } }),
      item('PrivateC', { canRead: false }), ...Array.from({ length: 500 }, (_, i) => item('Visible' + i)));
  }
  const fresh = await readAssistantCatalog(token, { root });
  assert.equal(fresh.source, 'cmdbuild');
  assert.ok(fresh.elapsedMs >= 0);
  assert.deepEqual(fresh.classCatalog, { fetched: 504, total: 504, visible: 501, denied: 3, pages: 4 });
  for (const kind of ['classes', 'domains']) {
    assert.deepEqual(f.calls.filter(({ path }) => path === kind).map(({ start }) => start), [0, 127, 254, 381]);
    assert.deepEqual(fresh[kind], [f[kind][0], ...f[kind].slice(4)]);
  }
  assert.ok(f.calls.every((call) => call.token === token && !call.path.includes('cards')));
  assert.deepEqual(f.commands.map(([op]) => op), ['MGET', 'EVAL']);
  const [, key, publishedKey] = f.commands[0];
  assert.match(key, /:model-catalog:v3:/);
  assert.equal(publishedKey, key + ':published');
  assert.deepEqual(f.commands[1].slice(2, 7), ['2', key, publishedKey, 'fill', '0']);
  assert.match(f.commands[1][1], /'EX', ARGV\[4\], 'NX'/);
  assert.equal(f.commands[1][8], '900');
  assert.doesNotMatch(JSON.stringify(f.commands), /fixture-session|private-|PrivateA|Cst_QueryTool/);
  f.calls.length = 0;
  const cached = await readAssistantCatalog(token, { root });
  assert.deepEqual(cached, { ...fresh, source: 'redis', elapsedMs: cached.elapsedMs });
  assert.deepEqual(f.calls.map(({ path }) => path), ['sessions/current']);
});

test('an entry is bound to origin, root, token and current grants, not just username', async (t) => {
  const { readAssistantCatalog: read } = await loadServer();
  const other = await loadServer({ CMDBUILD_ORIGIN: 'http://other.invalid' });
  const f = fixture(t);
  await read(token, { root });
  const [[key, value]] = f.values;
  assert.equal((await read('other-session', { root })).source, 'cmdbuild');
  assert.equal((await read(token, { root: 'Other' })).source, 'cmdbuild');
  assert.equal((await other.readAssistantCatalog(token, { root })).source, 'cmdbuild');
  f.session.rolePrivileges.view = false;
  assert.equal((await read(token, { root })).source, 'cmdbuild');
  f.session.grants = [];
  assert.equal((await read(token, { root })).source, 'cmdbuild');
  assert.equal(f.values.size, 6);
  f.classes = [item('Restricted')];
  f.values.set([...f.values.keys()].at(-1), value);
  assert.deepEqual((await read(token, { root })).classes, f.classes);
  assert.equal(f.values.get(key), value);
});

test('scoped reads fetch only the requested kind and never seed a partial catalog', async (t) => {
  const { readAssistantCatalog: read } = await loadServer();
  const f = fixture(t);
  f.override = (path, start) => path === 'classes' ? { data: f.classes.slice(start) } : null;
  const onlyDomains = await read(token, { includeClasses: false });
  assert.deepEqual(onlyDomains.classes, []);
  assert.deepEqual(onlyDomains.domains, f.domains);
  const onlyClasses = await read(token, { includeDomains: false });
  assert.deepEqual(onlyClasses.domains, []);
  assert.deepEqual(onlyClasses.classCatalog, { fetched: 1, total: 1, visible: 1, denied: 0, pages: 2 });
  assert.deepEqual(f.calls.map(({ path }) => path), ['sessions/current', 'domains', 'sessions/current', 'classes', 'classes']);
  assert.equal(f.values.size, 0);
  await read(token);
  const hit = await read(token, { includeClasses: false });
  assert.equal(hit.source, 'redis');
  assert.deepEqual(hit.classes, []);
  assert.equal(hit.classCatalog.fetched, 0);
});

test('missing, conflicting, repeated and over-cap pages fail with diagnostics and no write', async (t) => {
  const { readAssistantCatalog: read } = await loadServer();
  const f = fixture(t);
  for (const next of [{ data: [] }, { data: [item('Other')], meta: { total: 3 } },
    { data: [item('link')] }, { data: [item('Other')], meta: { start: 0 } }]) {
    f.override = (path, start) => path !== 'domains' ? null : start ? next : { data: f.domains, meta: { total: 2 } };
    await assert.rejects(read(token), (error) => {
      assert.equal(error.code, 'report_catalog_incomplete');
      assert.equal(error.diagnostics.limits[0].limitName, 'maxDomains');
      return true;
    });
  }
  f.override = (path) => path === 'classes' ? { data: f.classes, meta: { total: 1201 } } : null;
  await assert.rejects(read(token), { code: 'report_catalog_incomplete' });
  f.override = (path) => path === 'classes' ? { data: f.classes } : null;
  await assert.rejects(read(token), { code: 'report_catalog_incomplete' });
  assert.ok(f.commands.every(([op]) => op === 'MGET'));
});

test('alternate catalog totals prevent publishing a short class or domain read to Redis', async (t) => {
  const { readAssistantCatalog: read } = await loadServer();
  const f = fixture(t);
  for (const kind of ['classes', 'domains']) {
    for (const total of [{ total: 2 }, { totalCount: '2' }, { total_count: 2 },
      { meta: { totalCount: 2 } }, { meta: { total_count: '2' } }, { total: 2, meta: { total: 1 } }]) {
      f.override = (path, start) => path !== kind ? null : start ? { data: [] } : { data: f[kind], ...total };
      await assert.rejects(read(token, { root }), { code: 'report_catalog_incomplete' });
    }
  }
  assert.equal(f.values.size, 0);
  assert.ok(f.commands.every(([op]) => op === 'MGET'));
  f.override = null;
  assert.equal((await read(token, { root })).source, 'cmdbuild');
  assert.equal((await read(token, { root })).source, 'redis');
});

test('a denied second page stops before domain reads and never caches the first page', async (t) => {
  const { readAssistantCatalog: read } = await loadServer();
  const f = fixture(t);
  f.override = (path, start) => path !== 'classes' ? null : start ? { statusCode: 403 } : { data: f.classes };
  await assert.rejects(read(token), { code: 'data_access_denied', cmdbuildStatus: 403 });
  assert.deepEqual(f.calls.map(({ path }) => path), ['sessions/current', 'classes', 'classes']);
  assert.equal(f.values.size, 0);
});

test('a single deadline covers all pages and prevents a late write', async (t) => {
  const { readAssistantCatalog: read } = await loadServer();
  const f = fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  await assert.rejects(read(token, { deadlineAt: now }), { code: 'draft_preview_timeout' });
  assert.equal(f.calls.length, 0);
  f.override = (path) => { if (path !== 'sessions/current') now += 100; };
  await assert.rejects(read(token, { deadlineAt: now + 1000, timeoutMs: 150 }), { code: 'draft_preview_timeout' });
  assert.deepEqual(f.calls.map(({ path }) => path), ['sessions/current', 'classes', 'domains']);
  assert.equal(f.values.size, 0);
});

test('a Redis hit arriving past the deadline cannot be returned or trigger more reads', async (t) => {
  const { readAssistantCatalog: read } = await loadServer();
  const f = fixture(t);
  await read(token);
  f.calls.length = 0;
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  f.onGet = () => { now += 101; };
  await assert.rejects(read(token, { deadlineAt: now + 100 }), { code: 'draft_preview_timeout' });
  assert.deepEqual(f.calls.map(({ path }) => path), ['sessions/current']);
  assert.deepEqual(f.commands.map(([op]) => op), ['MGET', 'EVAL', 'MGET']);
});

async function editorFixture(t, env) {
  const create = t.mock.method(http, 'createServer');
  const worker = () => editorWorker(create, env);
  return { ...await worker(), f: fixture(t), worker };
}

async function editorWorker(create, env) {
  const { readAssistantCatalog: read } = await loadServer(env);
  const server = create.mock.calls.at(-1).result;
  const editor = (query = '') => new Promise((resolve) => {
    const req = { method: 'GET', headers: { cookie: 'CMDBuild-Authorization=' + token },
      url: '/cmdbuild/custom-api/model/catalog?root=' + root + '&includeAttributes=false' + query };
    const res = Object.assign(new EventEmitter(), {
      setHeader() {},
      writeHead(status) { this.statusCode = status; },
      end(body) { resolve({ status: this.statusCode, ...JSON.parse(body) }); }
    });
    server.emit('request', req, res);
  });
  return { read, editor };
}

function holdNextDomains(f) {
  return new Promise((resolve) => {
    f.schedule = (path, send) => {
      if (path !== 'domains') return send();
      f.schedule = null;
      resolve(send);
    };
  });
}

for (const manual of [true, false]) {
  test(`a late ${manual ? 'manual sync' : 'cold miss'} cannot replace a newer successful sync`, async (t) => {
    const { f, editor, read, worker } = await editorFixture(t);
    const other = await worker();
    const held = holdNextDomains(f);
    const earlier = manual ? editor('&refreshCatalog=1') : read(token, { root });
    const release = await held;
    f.classes = [item('Updated')];
    f.domains = [item('UpdatedLink', { sources: ['Updated'], destinations: ['Updated'] })];
    try {
      assert.equal((await other.editor('&refreshCatalog=1')).status, 200);
    } finally {
      release();
    }
    const result = await earlier;
    if (manual) assert.equal(result.status, 200);
    else assert.equal(result.source, 'cmdbuild');
    assert.deepEqual(f.commands.map(([op]) => op), [manual ? 'INCR' : 'MGET', 'INCR', 'EVAL', 'EVAL']);
    assert.deepEqual(f.commands.slice(2).map((parts) => parts[6]), manual ? ['2', '1'] : ['1', '0']);
    const hit = await read(token, { root });
    assert.equal(hit.source, 'redis');
    assert.deepEqual(hit.classes, f.classes);
    assert.deepEqual(hit.domains, f.domains);
  });
}

test('a failed later sync keeps the warm pair and does not supersede a successful in-flight sync', async (t) => {
  const { f, read, editor } = await editorFixture(t);
  const warm = await read(token);
  f.classes = [item('Complete')];
  const held = holdNextDomains(f);
  const earlier = editor('&refreshCatalog=1');
  const release = await held;
  try {
    f.override = (path) => path === 'domains' ? { data: [], meta: { total: 1 } } : null;
    assert.equal((await editor('&refreshCatalog=1')).status, 422);
    const retained = await read(token);
    assert.equal(retained.source, 'redis');
    assert.deepEqual(retained.classes, warm.classes);
    assert.deepEqual(retained.domains, warm.domains);
  } finally {
    release();
  }
  assert.equal((await earlier).status, 200);
  const hit = await read(token);
  assert.equal(hit.source, 'redis');
  assert.deepEqual(hit.classes, f.classes);
});

test('a slow cold miss cannot resurrect stale data after the synced value expires', async (t) => {
  const { f, read, editor } = await editorFixture(t, { CMDP_CATALOG_CACHE_TTL_SEC: '1' });
  const held = holdNextDomains(f);
  const earlier = read(token);
  const release = await held;
  try {
    f.classes = [item('Updated')];
    assert.equal((await editor('&refreshCatalog=1')).status, 200);
    const [, , , key, , , , , ttl, fenceTtl] = f.commands.at(-1);
    assert.equal(ttl, '1');
    assert.ok(Number(fenceTtl) > Number(ttl));
    assert.ok(f.values.delete(key));
  } finally {
    release();
  }
  await earlier;
  assert.equal(f.values.size, 0);
  const fresh = await read(token);
  assert.equal(fresh.source, 'cmdbuild');
  assert.deepEqual(fresh.classes, f.classes);
  assert.equal((await read(token)).source, 'redis');
});

test('a Redis publication error leaves the previous complete catalog and permits direct reads', async (t) => {
  const { f, read, editor } = await editorFixture(t);
  const warm = await read(token);
  f.classes.push(item('Uncached'));
  f.offline = 'EVAL';
  const synced = await editor('&refreshCatalog=1');
  assert.equal(synced.status, 200);
  assert.equal(synced.catalog.counts.classes, 2);
  assert.equal(f.commands.at(-1)[0], 'EVAL');
  const hit = await read(token);
  assert.equal(hit.source, 'redis');
  assert.deepEqual(hit.classes, warm.classes);
  assert.deepEqual(hit.domains, warm.domains);
});

test('editor and assistant share metadata; manual sync replaces only on complete reads', async (t) => {
  const { f, read, editor } = await editorFixture(t, { CMDP_CATALOG_CACHE_TTL_SEC: '37' });
  assert.equal((await editor()).status, 200);
  assert.equal((await read(token, { root })).source, 'redis');
  f.classes.push(item('NewDevice'));
  assert.equal((await editor()).catalog.counts.classes, 1);
  const synced = await editor('&refreshCatalog=1');
  assert.equal(synced.status, 200);
  assert.equal(synced.success, true);
  assert.equal(synced.catalog.counts.classes, 2);
  assert.deepEqual(synced.cmdbuildStatus, { session: 200, classes: 200, domains: 200, lookupTypes: 200 });
  assert.equal(f.commands.at(-1)[8], '37');
  const hit = await read(token, { root });
  assert.equal(hit.source, 'redis');
  assert.deepEqual(hit.classes, f.classes);
  f.override = (path) => path === 'domains' ? { data: [], meta: { total: 1 } } : null;
  const failed = await editor('&refreshCatalog=1');
  assert.equal(failed.status, 422);
  assert.equal(failed.code, 'report_catalog_incomplete');
  assert.equal(failed.diagnostics.limits[0].limitName, 'maxDomains');
  assert.equal(failed.catalog, undefined);
  const retained = await read(token, { root });
  assert.equal(retained.source, 'redis');
  assert.deepEqual(retained.classes, hit.classes);
  assert.deepEqual(retained.domains, hit.domains);
  assert.equal(f.commands.filter(([op]) => op === 'EVAL').length, 2);
});

test('denied session prevents Redis access even when warm or refreshing', async (t) => {
  const { f, read, editor } = await editorFixture(t);
  await read(token, { root });
  f.commands.length = 0;
  f.calls.length = 0;
  for (const statusCode of [401, 403]) {
    f.override = (path) => path === 'sessions/current' ? { statusCode } : null;
    await assert.rejects(read(token, { root }), { cmdbuildStatus: statusCode });
    const result = await editor('&refreshCatalog=1');
    assert.equal(result.status, statusCode);
    assert.equal(result.success, false);
    assert.equal(result.catalog, undefined);
  }
  f.override = () => ({ success: false, data: f.session });
  await assert.rejects(read(token), { code: 'cmdbuild_session_invalid' });
  assert.deepEqual(f.commands, []);
  assert.ok(f.calls.every(({ path }) => path === 'sessions/current' || path === 'classes/Cst_QueryToolConfig/cards'));
});

for (const enabled of [false, true]) {
  test('editor and assistant still work with Redis ' + (enabled ? 'offline' : 'disabled'), async (t) => {
    const { f, read, editor } = await editorFixture(t, { CMDBDYNAMIC_REDIS_ENABLED: String(enabled) });
    f.offline = true;
    const result = await editor('&refreshCatalog=1');
    assert.equal(result.status, 200);
    assert.equal(result.catalog.classes[0].description, 'Translated');
    assert.deepEqual(result.catalog.classes[0].attributes, []);
    assert.equal((await read(token)).source, 'cmdbuild');
    assert.deepEqual(f.commands.map(([op]) => op), enabled ? ['INCR', 'MGET'] : []);
  });
}

test('D2 mapping hydrates only reachable metadata, with inherited fields, subclasses and bounded reference hops', async (t) => {
  const { readAssistantCatalog, readAssistantDiagramMappingCatalog, assistantDataSemanticModel } = await loadServer();
  const f = fixture(t);
  const stages = [{ id: 'assets', className: 'Router', domain: 'Installed',
    cardSources: [{ id: 'current', className: 'Router' }, { id: 'source', className: 'Region' }] }];
  f.classes = [item('Device'), item('Router', { parent: 'Device' }), item('Child', { parent: 'Router' }),
    item('Sibling', { parent: 'Device' }), item('Region'), item('Site'), item('Building', { parent: 'Site' }),
    item('Blocked', { parent: 'Site' }), item('Vendor'), item('Country'), item('Hidden'), item('Unrelated')];
  f.domains = [item('Installed'), item('Elsewhere', { source: 'Unrelated' }),
    item('Disabled', { source: 'Device', disabledSourceDescendants: ['Router', 'Child'] })];
  const fields = {
    Device: [item('Serial'), item('Secret', { type: 'reference', targetClass: 'Hidden' })],
    Router: [item('Maker', { type: 'reference', targetClass: 'Vendor' }),
      item('Secret', { permissions: { _can_read: false }, type: 'reference', targetClass: 'Hidden' })],
    Vendor: [item('Location', { type: 'foreignkey', targetType: 'Country' })],
    Country: [item('CountryCode')],
    Building: [item('Floor')]
  };
  f.override = (path) => {
    if (path === 'domains/Installed') return { data: item('Installed', {
      source: 'Device', destination: 'Site', disabledDestinationDescendants: ['Blocked']
    }) };
    const match = /^classes\/(\w+)\/attributes$/.exec(path);
    if (match) return { data: fields[match[1]] || [] };
  };
  await readAssistantCatalog(token, { root });
  f.calls.length = 0;
  const first = await readAssistantDiagramMappingCatalog(token, { root, stages, depth: 1 });
  const expected = ['Device', 'Router', 'Child', 'Region', 'Vendor', 'Site', 'Building'];
  assert.deepEqual(first.classes.map(({ name }) => name).sort(), expected.slice().sort());
  assert.deepEqual(f.calls.map(({ path }) => path).sort(),
    ['sessions/current', 'domains/Installed', ...expected.map((name) => 'classes/' + name + '/attributes')].sort());
  assert.deepEqual(first.domains.map(({ name }) => name), ['Installed']);
  const second = await readAssistantDiagramMappingCatalog(token, { root, stages, depth: 2 });
  const model = assistantDataSemanticModel(stages, second, {
    depth: 2, queries: ['Serial, Maker.Location.CountryCode, {Installed:Building}.Floor, Secret']
  });
  const paths = model.fieldCatalog.map(({ path }) => path);
  assert.ok(paths.includes('Serial'));
  assert.ok(paths.includes('Maker.Location.CountryCode'));
  assert.ok(paths.includes('{Installed:Building}.Floor'));
  assert.equal(paths.includes('Secret'), false);
  assert.equal(f.calls.filter(({ path }) => path === 'domains/Installed').length, 2);
});

test('D2 mapping limits detail concurrency to five and reuses complete domain endpoints', async (t) => {
  const { readAssistantDiagramMappingCatalog: read } = await loadServer();
  const f = fixture(t);
  f.classes = Array.from({ length: 12 }, (_, i) => item('Node' + i));
  f.domains = [item('Pair', { sources: ['Node0'], destinations: ['Node1'] })];
  const stages = f.classes.map(({ name }) => ({ className: name, connection: { domain: 'Pair' } }));
  let inFlight = 0, peak = 0;
  f.override = (path) => path.endsWith('/attributes') ? { data: [] } : null;
  f.schedule = (path, send) => {
    if (!path.endsWith('/attributes')) return send();
    peak = Math.max(peak, ++inFlight);
    setImmediate(() => { inFlight--; send(); });
  };
  const catalog = await read(token, { stages });
  assert.equal(peak, 5);
  assert.equal(catalog.classes.length, 12);
  assert.equal(catalog.domains.length, 1);
  assert.equal(f.calls.some(({ path }) => path.startsWith('domains/')), false);
});

test('D2 mapping fails closed on unavailable required metadata and shares catalog and detail budgets', async (t) => {
  const { readAssistantDiagramMappingCatalog: read } = await loadServer({ CMDBDYNAMIC_REDIS_ENABLED: 'false' });
  const f = fixture(t);
  const stages = [{ className: 'Device', domain: 'Link' }];
  const incomplete = { code: 'diagram_import_catalog_incomplete', assistantPhase: 'catalog' };
  await assert.rejects(read(token, { stages: [{ className: 'Unavailable' }] }), incomplete);
  await assert.rejects(read(token, { stages: [{ className: 'Device', domain: 'Unknown' }] }), incomplete);
  for (const reply of [{ data: null }, { success: false, data: [] }, { data: [], meta: { total: 1 } }]) {
    f.override = (path) => path.endsWith('/attributes') ? reply : null;
    await assert.rejects(read(token, { stages }), incomplete);
  }
  f.domains = [item('Link')];
  f.override = (path) => path.endsWith('/attributes') ? { data: [] } : path === 'domains/Link' ? { data: item('Link') } : null;
  await assert.rejects(read(token, { stages }), incomplete);
  await assert.rejects(read(token, { stages, maxRestCalls: 2 }), { code: 'report_execution_limit' });
  f.override = (path) => path.endsWith('/attributes') ? { statusCode: 403 } : null;
  await assert.rejects(read(token, { stages }), { code: 'data_access_denied', statusCode: 403 });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  f.calls.length = 0;
  f.override = (path) => {
    now += 100;
    if (path.endsWith('/attributes')) return { data: [] };
  };
  await assert.rejects(read(token, { stages, timeoutMs: 250 }), { code: 'draft_preview_timeout', assistantPhase: 'catalog' });
  assert.deepEqual(f.calls.map(({ path }) => path), ['classes', 'domains', 'classes/Device/attributes']);
});
