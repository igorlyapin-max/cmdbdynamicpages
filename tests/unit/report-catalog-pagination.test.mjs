import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import test from 'node:test';
import { prepareReportClassAccess } from '../../scripts/report-class-access.mjs';

const environment = { CMDBDYNAMIC_REDIS_ENABLED: 'false', CMDP_REPORT_CATALOG_CAP: '1200', CMDP_REPORT_REST_CAP: '2000' };
const previous = Object.fromEntries(Object.keys(environment).map((key) => [key, process.env[key]]));
Object.assign(process.env, environment);
const { buildModelCatalog, configuredModelCatalogRequestUrl, executeTemplateRunWithCache } =
  await import('../../scripts/dev-proxy-server.mjs?catalog-pagination');
for (const [key, value] of Object.entries(previous)) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

const rest = '/cmdbuild/services/rest/v3';
const root = 'Cst_QueryTool';
const entry = (name, extra) => ({ name, active: true, _can_read: true, ...extra });
const classes = Array.from({ length: 503 }, (_, i) => entry('Item' + i));
const domains = classes.map(({ name }, i) => entry('Link' + i, {
  source: name, destination: 'Target', sources: [name], destinations: ['Target'], cardinality: '1:N'
}));
const list = { type: 'listDomains', as: 'links' };
const select = { type: 'selectCards', as: 'assets', className: 'Asset' };

function page(rows, start, size = 127) {
  const data = rows.slice(start, start + size);
  return { data, meta: { start, total: String(rows.length), count: data.length } };
}

function domainDetail(path) {
  const match = /^\/domains\/Link(\d+)$/.exec(path);
  assert.ok(match, path);
  return { data: domains[Number(match[1])] };
}

function upstream(t, respond) {
  const calls = [];
  for (const transport of [http, https]) t.mock.method(transport, 'request', (options, callback) => {
    assert.equal(options.method, 'GET');
    const { pathname, searchParams } = new URL(options.path, 'http://fixture.invalid');
    const path = pathname.slice(rest.length);
    const start = Number(searchParams.get('start'));
    calls.push({ path, start, searchParams });
    const { statusCode = 200, ...body } = respond(path, start, searchParams);
    return Object.assign(new EventEmitter(), {
      setTimeout() {},
      end() {
        const response = Object.assign(new EventEmitter(), { statusCode });
        callback(response);
        response.emit('data', Buffer.from(JSON.stringify(body)));
        response.emit('end');
      }
    });
  });
  return calls;
}

async function run(steps, columns, options = {}) {
  const spec = { version: 1, cache: { enabled: false }, steps, result: { tables: [{ name: steps.at(-1).as, columns }] } };
  const { result } = await executeTemplateRunWithCache('mock', root, { code: 'Catalog', spec }, {}, {}, {
    maxRows: 1000, maxClasses: 1, maxDomains: 1, maxClassesMax: 1, maxDomainsMax: 1,
    executionDeadlineAt: Date.now() + 10000, ...options
  }, { cacheDisabled: true });
  return result;
}

test('the designer catalog is complete regardless of query and assistant sizes', async (t) => {
  const calls = upstream(t, (path, start) => {
    if (path === '/classes/Cst_QueryToolConfig/cards') return { data: [{ Code: root, RootCode: root, Active: true,
      RuntimeConfigJson: JSON.stringify({ assistant: { mcp: { maxClasses: 1, maxDomains: 1 } } }) }] };
    if (path === '/sessions/current') return { data: {} };
    if (path === '/classes') return page(classes, start);
    if (path === '/domains') return page(domains, start);
    if (path === '/lookup_types') return { data: [] };
    assert.fail(path);
  });
  const url = new URL('http://fixture.invalid/model/catalog?maxClasses=1&maxDomains=1&includeAttributes=false');
  const configured = await configuredModelCatalogRequestUrl('mock', root, url);
  const { catalog } = await buildModelCatalog('mock', configured);
  assert.equal(catalog.counts.classes, 503);
  assert.equal(catalog.counts.domains, 503);
  assert.equal(catalog.classes.at(-1).name, 'Item502');
  assert.equal(catalog.domains.at(-1).name, 'Link502');
  for (const kind of ['/classes', '/domains']) {
    const pages = calls.filter(({ path }) => path === kind);
    assert.deepEqual(pages.map(({ start }) => start), [0, 127, 254, 381]);
    assert.ok(pages.every(({ searchParams }) => Number(searchParams.get('limit')) <= 500 && searchParams.get('detailed') === 'true'));
  }
});

test('listDomains reads short pages without a total until an empty page, charging every call', async (t) => {
  const calls = upstream(t, (path, start) => {
    if (path !== '/domains') return domainDetail(path);
    return { data: domains.slice(start, start + 100) };
  });
  const result = await run([list], ['Domain', 'Source']);
  assert.deepEqual(calls.filter(({ path }) => path === '/domains').map(({ start }) => start), [0, 100, 200, 300, 400, 500, 503]);
  assert.equal(result.trace[0].restCalls, 7 + domains.length);
  assert.equal(result.tables[0].rows.length, 503);
  assert.equal(result.tables[0].rows.at(-1).Domain, 'Link502');
});

test('attribute scan and traversal reach the class and domain after entry 500', async (t) => {
  const calls = upstream(t, (path, start) => {
    if (path === '/classes') return page(classes, start);
    if (path.endsWith('/attributes')) return { data: [entry('Code', { type: path.includes('/Item502/') ? 'string' : 'integer' })] };
    if (path === '/domains') return page(domains, start);
    return domainDetail(path);
  });
  const result = await run([
    { type: 'findClassesByAttributeType', attributeType: 'string', as: 'items' },
    { type: 'traverseDomains', from: 'items', as: 'related', direction: 'source', depth: 1 }
  ], ['Class', 'Domain', 'RelatedClass']);
  assert.deepEqual(result.tables[0].rows, [{ Class: 'Item502', Domain: 'Link502', RelatedClass: 'Target' }]);
  assert.equal(calls.filter(({ path }) => path === '/domains').length, 4);
  assert.equal(calls.filter(({ path }) => path.startsWith('/domains/')).length, domains.length);
});

test('class comparison includes the last class instead of slicing the input', async (t) => {
  upstream(t, (path, start) => {
    if (path === '/domains') return page(domains, start);
    if (path.endsWith('/attributes')) return { data: [entry('Code', { type: 'string' })] };
    return domainDetail(path);
  });
  const result = await run([list, { type: 'compareClassAttributes', as: 'pairs', from: 'links',
    classColumn: 'Source', referenceClass: 'Item0' }], ['Class', 'ComparedClass']);
  assert.equal(result.tables[0].rows.length, 502);
  assert.equal(result.tables[0].rows.at(-1).ComparedClass, 'Item502');
});

for (const strict of [false, true]) {
  test('selection sees descendants after 500 entries, service scope: ' + strict, async (t) => {
    const asset = entry('Asset', { prototype: true });
    const hierarchy = [asset, ...classes, entry('Desktop', { parent: 'Asset' })];
    const calls = upstream(t, (path, start, query) => {
      if (path === '/classes') {
        assert.equal(query.get('scope'), strict ? 'service' : null);
        return page(hierarchy, start, 500);
      }
      if (path === '/classes/Asset') return { data: asset };
      if (path === '/classes/Desktop/cards') return page([{ _id: 1, Code: 'late' }], start);
      if (path.endsWith('/attributes')) return { data: [entry('Code', { type: 'string' })] };
      assert.fail(path);
    });
    const result = await run([select], ['Code'], strict
      ? { strictDataReads: true, reportLimitContext: { limits: [], phase: 'rows', table: 'assets' } } : {});
    assert.deepEqual(result.tables[0].rows.map(({ Code }) => Code), ['late']);
    assert.deepEqual(calls.filter(({ path }) => path === '/classes').map(({ start }) => start), [0, 500]);
  });
}

test('malformed, repeated, empty or inconsistent pages cannot yield a partial report', async (t) => {
  let second;
  const calls = upstream(t, (path, start) => {
    assert.equal(path, '/domains');
    return start ? second : page(domains, 0, 1);
  });
  for (second of [
    { data: [entry('link0')] }, { data: [] }, { data: [{ name: '' }] }, { success: false, data: [] },
    { data: {} }, { data: [domains[1]], meta: { start: 0 } }, { data: [domains[1]], meta: { total: 502 } },
    { data: [domains[1]], meta: { count: 504 } }, { data: [domains[1]], meta: { total: 'unknown' } }
  ]) {
    calls.length = 0;
    await assert.rejects(run([list], ['Domain']), { code: 'report_catalog_incomplete' });
    assert.deepEqual(calls.map(({ start }) => start), [0, 1]);
  }
});

test('catalog paging reconciles total aliases across pages without treating count as total', async (t) => {
  let first = { total_count: '2', meta: { count: 1, total: null } };
  let next = { meta: { totalCount: 2, count: 1 } };
  const calls = upstream(t, (path, start) => path !== '/domains' ? domainDetail(path)
    : { data: [domains[start]], ...(start ? next : first) });
  const result = await run([list], ['Domain']);
  assert.deepEqual(result.tables[0].rows.map((row) => row.Domain), ['Link0', 'Link1']);
  assert.deepEqual(calls.filter(({ path }) => path === '/domains').map(({ start }) => start), [0, 1]);
  for (next of [{ total: 3 }, { totalCount: false }, { total_count: -2 }, { meta: { total_count: 2.5 } },
    { total: 2, meta: { totalCount: '3' } }]) {
    calls.length = 0;
    await assert.rejects(run([list], ['Domain']), { code: 'report_catalog_incomplete' });
    assert.deepEqual(calls.map(({ start }) => start), [0, 1]);
  }
  first = { totalCount: '1201' };
  calls.length = 0;
  await assert.rejects(run([list], ['Domain']), (error) => error.reportLimits[0].reason === 'limit_exceeded');
  assert.equal(calls.length, 1);
});

test('a rejected second class page never falls back to reading the requested class', async (t) => {
  const calls = upstream(t, (path, start) => start ? { statusCode: 403 } : page(classes, start));
  await assert.rejects(run([select], ['Code']), { cmdbuildStatus: 403 });
  assert.deepEqual(calls.map(({ path }) => path), ['/classes', '/classes']);
});

test('a catalog over the deployment ceiling fails before any detail read', async (t) => {
  const calls = upstream(t, () => ({ data: [domains[0]], meta: { total: 1201 } }));
  const context = { limits: [], phase: 'rows', table: 'links' };
  await assert.rejects(run([list], ['Domain'], { reportLimitContext: context }), { code: 'table_result_incomplete' });
  assert.equal(calls.length, 1);
  const [issue] = context.limits;
  assert.equal(issue.limitName, 'maxDomains');
  assert.equal(issue.effectiveLimit, 1200);
  assert.equal(issue.total, 1201);
  assert.equal(issue.stepAlias, 'links');
  assert.equal(issue.source, 'product');
  assert.equal(issue.configKey, undefined);
});

test('without a total the exact catalog ceiling requires one empty lookahead, even for a one-row report', async (t) => {
  const rows = Array.from({ length: 1200 }, (_, i) => entry('Link' + i));
  const calls = upstream(t, (path, start, query) => path === '/domains'
    ? { data: rows.slice(start, start + Number(query.get('limit'))) } : domainDetail(path));
  const result = await run([list], ['Domain'], { maxRows: 1 });
  assert.equal(result.tables[0].rows[0].Domain, 'Link0');
  assert.deepEqual(calls.filter(({ path }) => path === '/domains').map(({ start, searchParams }) =>
    [start, Number(searchParams.get('limit'))]), [[0, 500], [500, 500], [1000, 200], [1200, 1]]);
  rows.push(entry('Link1200'));
  calls.length = 0;
  await assert.rejects(run([list], ['Domain'], { maxRows: 1 }), (error) => {
    assert.equal(error.reportLimits[0].reason, 'limit_exceeded');
    assert.equal(error.reportLimits[0].observed, 1201);
    return true;
  });
  assert.equal(calls.length, 4);
  assert.ok(calls.every(({ path }) => path === '/domains'));
});

test('REST and time budgets are shared across catalog pages', async (t) => {
  const now = Date.now();
  let elapsed = 0;
  t.mock.method(Date, 'now', () => now + elapsed);
  const calls = upstream(t, (path, start) => {
    elapsed += 100;
    return page(domains, start);
  });
  await assert.rejects(run([list], ['Domain'], { maxRestCalls: 2 }), (error) => {
    assert.equal(error.code, 'report_execution_limit');
    assert.equal(error.reportLimits[0].restCallsByOperation.schema, 2);
    return true;
  });
  assert.equal(calls.length, 2);
  calls.length = 0;
  await assert.rejects(run([list], ['Domain'], { executionDeadlineAt: Date.now() + 150 }), { code: 'draft_preview_timeout' });
  assert.equal(calls.length, 2);
});

test('dependency proof checks the last descendant and stops on a cap or an explicit denial', async () => {
  const hierarchy = [entry('Asset'), ...classes, entry('Desktop', { parent: 'Asset' })];
  const spec = { version: 1, steps: [select], result: { tables: [{ name: 'assets', columns: ['Code'] }] } };
  const paths = [];
  const request = async (path) => {
    const { pathname, searchParams } = new URL(path, 'http://fixture.invalid');
    paths.push(pathname);
    const json = pathname.endsWith('/classes') ? page(hierarchy, Number(searchParams.get('start')), 100)
      : pathname.endsWith('/attributes') ? page([entry('Code', { type: 'string' })], 0)
        : { data: entry(pathname.split('/').at(-1)) };
    return { ok: true, statusCode: 200, json };
  };
  const prove = (maxClasses) => prepareReportClassAccess({ spec, request, maxClasses, mode: 'visibilityHash' });
  assert.equal((await prove(500)).ok, false);
  assert.equal(paths.length, 1);
  assert.deepEqual((await prove(505)).dependencies.classes, ['Asset', 'Desktop']);
  hierarchy.at(-1)._can_read = false;
  assert.equal((await prove(505)).denied, true);
  assert.ok(!paths.some((path) => path.endsWith('/cards')));
});
