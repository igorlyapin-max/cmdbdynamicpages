import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { chromium } from 'playwright';
import { createAssistantDiagnosticsUi } from '../../scripts/assistant-diagnostics-ui.mjs';
import { reportCsvChunks } from '../../scripts/report-csv.mjs';
import { buildLargeTableIndex, LARGE_TABLE_DEFAULT_PAGE_SIZE, LARGE_TABLE_MAX_PAGE_SIZE, queryLargeTableExport, queryLargeTablePage } from '../../scripts/report-table-pages.mjs';
import { coerceReportParameterValue, resolveTemplateParameters, staticSnapshotParamPairs } from '../../scripts/template-parameters.mjs';
import { createUiRequestDiagnostics } from '../../scripts/ui-request-diagnostics.mjs';
import { REPORT_EXECUTION_CAPS, tablePageResult } from '../../scripts/dev-proxy-server.mjs';
import { bindViewLargeExecutionHelpers } from '../fixtures/view-large-execution-helpers.mjs';
import { initializeCmdbModelView } from '../../src/special-renderers/cmdb-model-view-client.mjs';

const source = readFileSync(new URL('../../scripts/dev-proxy-server.mjs', import.meta.url), 'utf8');
const first = source.indexOf('function renderDynamicPagesShell(');
const last = source.indexOf('\nfunction isCollectionLimitedAuthoringRequest(', first);
assert.ok(first >= 0 && last > first);
const escapeSource = source.slice(source.indexOf('function htmlEscape('), source.indexOf('function extractDesignerSection('));
const shellSource = source.slice(first, last).replace('  function reportLimitSummary(diagnostic) {',
  '  window.reportLimitTest = { summary: reportLimitSummary, fields: renderExecutionLimitFields, view: renderViewLargeTable, actionResult: renderActionResult, cache: renderCacheEditor };\n' +
  '  function reportLimitSummary(diagnostic) {');
// Render the actual embedded script and stylesheet without starting the backend.
const shellBindings = Object.fromEntries([...shellSource.matchAll(/(?<!\\)\$\{(?:JSON\.stringify\()?([A-Z][A-Z0-9_]+)\b/g)].map(([, name]) => [name, 1]));
Object.assign(shellBindings, {
  ...Object.fromEntries([...shellSource.slice(0, shellSource.indexOf('  const headerHtml')).matchAll(/\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/g)].map(([name]) => [name, 1])),
  BACKEND_PREFIX: '/cmdbuild/custom-api',
  DEFAULT_TECHNICAL_ROOT: 'Root_A',
  APPLICATION_VERSION: 'test',
  LARGE_TABLE_DEFAULT_PAGE_SIZE,
  LARGE_TABLE_MAX_PAGE_SIZE,
  DRAFT_PREVIEW_TIMEOUT_MS: 5000,
  DRAFT_PREVIEW_UI_GRACE_MS: 5000,
  REPORT_EXECUTION_CAPS,
  REPORT_ROW_LIMITS: { ordinary: 1800, paged: 8000, recommendedOrdinary: 2000, recommendedPaged: 10000 },
  DEFAULT_EMPTY_RESULT_TEXT: 'Nothing to display.',
  SNAPSHOT_MISSING_TEXT: 'Страница отсутствует для загрузки',
  DEFAULT_PERMISSION_DENIED_TEXT: 'Denied',
  assistantStatus: () => ({}),
  renderViewLargeExecutionHelpers: bindViewLargeExecutionHelpers(source),
  initializeCmdbModelView,
  createAssistantDiagnosticsUi, createUiRequestDiagnostics, coerceReportParameterValue, resolveTemplateParameters, staticSnapshotParamPairs
});
const renderShell = Function(...Object.keys(shellBindings), escapeSource + shellSource + '\nreturn renderDynamicPagesShell;')(...Object.values(shellBindings));

const api = '/cmdbuild/custom-api';
const origin = 'https://report-table.test';
const typed = JSON.stringify([['region', 42], ['enabled', false]]);
const table = (name, mode) => ({ name, title: name, columns: ['value'], columnLabels: { value: 'Value' },
  presentation: mode ? { largeTable: { mode } } : {}, rows: [] });
const keyed = table('Linked objects', 'key');
const all = table('All objects', 'all');
const grouped = (item) => ({ ...item, presentation: { largeTable: { ...item.presentation.largeTable, groupKeys: ['value'] } } });
const ordinary = { ...table('Ordinary'), published: true, rows: [{ value: 'Ordinary row' }] };
const diagram = { name: 'Topology', nodes: [{ id: '1', label: 'System' }], edges: [], d2: { source: 'system' } };
const collection = (kind) => kind === 'public' ? 'public-snapshots' : 'templates';
const shellPayload = (tableView, tables = [keyed], other = {}) => ({ success: true, template: { code: 'Report' }, tableView,
  result: { tables, diagrams: [diagram] }, ...other });
const rowPage = (q, values, other = {}) => ({ table: { ...table(q.table), rows: values.map((value) => ({ value })) },
  total: values.length, unfilteredTotal: other.total ?? values.length, offset: q.offset, limit: q.limit, ...other });
const action = (root, name) => root.locator('[data-large-action="' + name + '"]');
const viewGroup = (root, name = 'Table view') => root.getByRole('group', { name, exact: true }).and(root.locator('[data-large-view-control]'));
const viewButton = (group, view, name) => group.getByRole('button', { name, exact: true })
  .and(action(group, 'table-view')).and(group.locator('[data-large-view="' + view + '"]'));
const tableQuery = (request) => request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/table-page')
  ? request.postDataJSON() : JSON.parse(new URL(request.url()).searchParams.get('cmdpTable'));
const refreshReceiptPath = api + '/templates/Report/refresh-diagnostics';
const capturedRefreshHeaders = { 'X-CMDP-Refresh-Captured': '1' };
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function waitForRefreshReceipt(page) {
  return page.waitForResponse((response) => new URL(response.url()).pathname === refreshReceiptPath);
}

function assertRefreshReceipt(calls, primary, outcome, phase, reason, related, timing) {
  assert.match(primary.refreshId, uuid);
  assert.equal(primary.requestId, primary.refreshId);
  const receipts = calls.filter((call) => call.path === refreshReceiptPath && call.refreshId === primary.refreshId);
  assert.equal(receipts.length, 1);
  const [receipt] = receipts;
  assert.equal(receipt.method, 'POST');
  assert.equal(receipt.params.root, 'Root_A');
  assert.equal(receipt.csrf, 'fixture');
  assert.deepEqual(receipt.body, { outcome, phase, reason, ...(related ? { httpRequestId: related.requestId } : {}), ...timing });
  const requests = calls.filter((call) => call.refreshId === primary.refreshId);
  assert.ok(requests.every((call) => uuid.test(call.requestId)));
  assert.equal(new Set(requests.map(({ requestId }) => requestId)).size, requests.length);
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function assertViewMode(summary, rows, mode) {
  assert.equal(await summary.getAttribute('aria-pressed'), String(mode === 'summary'));
  assert.equal(await rows.getAttribute('aria-pressed'), String(mode === 'rows'));
}

async function assertVisibleInWidth(locator, width) {
  await locator.waitFor({ state: 'visible' });
  const bounds = await locator.boundingBox();
  assert.ok(bounds && bounds.width > 0 && bounds.height > 0 && bounds.x >= 0 && bounds.x + bounds.width <= width);
}

async function withViewer({ kind, mode = 'runtime', snapshotRefreshSessionPresent = false, locale = 'en', viewport = { width: 1280, height: 900 },
  embedded = false, fixedTime, pauseClock = false, openId, openRoute, noCache, snapshotOnly, respond }, run) {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || '/usr/bin/google-chrome' });
  try {
    const page = await browser.newPage({ viewport });
    if (pauseClock) {
      await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
      await page.clock.pauseAt(new Date('2026-01-01T00:01:00Z'));
    }
    if (fixedTime !== undefined) await page.clock.setFixedTime(fixedTime);
    page.setDefaultTimeout(5000);
    const errors = [];
    const calls = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.route(origin + '/**', async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: renderShell({
        mode, session: mode === 'designer' ? { username: 'fixture' } : null,
        templateCode: 'Report', root: 'Root_A', publicRuntime: kind === 'public', snapshotRefreshSessionPresent, openId, openRoute
      }) });
      if (url.pathname === api + '/client-log') return route.fulfill({ status: 204 });
      const headers = route.request().headers();
      const call = { path: url.pathname, method: route.request().method(), params: Object.fromEntries(url.searchParams),
        refreshId: headers['x-cmdp-refresh-id'], requestId: headers['x-request-id'], csrf: headers['x-cmdbdynamicpages-csrf'],
        pageTimeoutMs: headers['x-cmdp-page-timeout-ms'],
        query: tableQuery(route.request()), body: route.request().postData() ? route.request().postDataJSON() : null };
      if (headers['x-cmdp-open-id']) call.openId = headers['x-cmdp-open-id'];
      calls.push(call);
      if (call.path.endsWith('/csrf')) return route.fulfill({ json: { success: true, token: 'fixture' } });
      if (call.path === refreshReceiptPath) return route.fulfill({ status: 202, json: { success: true } });
      const answer = await respond(call);
      if (answer.csv) return route.fulfill({ contentType: 'text/csv; charset=utf-8', body: answer.csv });
      if (answer.delayMs) await page.clock.fastForward(answer.delayMs);
      if (answer.abort) return route.abort('failed');
      await route.fulfill({ status: answer.status || 200, json: answer.body || answer, headers: answer.headers }).catch((error) => {
        if (!/aborted|closed|interception/i.test(error.message)) throw error;
      });
    });
    const url = new URL(origin);
    url.searchParams.set('snapshotParams', typed);
    url.searchParams.set('region', 'url-value');
    url.searchParams.set('lang', locale);
    if (noCache) url.searchParams.set('noCache', '1');
    if (snapshotOnly) url.hash = 'cmdp-current-snapshot';
    if (embedded) {
      await page.setContent('<body style="margin:0;min-height:200vh"><iframe name="report-viewer" title="Report" ' +
        'style="display:block;width:100%;height:100vh;border:0" src="' + url.href.replaceAll('&', '&amp;') + '"></iframe></body>');
    } else {
      await page.goto(url.href);
    }
    try {
      const viewer = embedded ? page.frame({ name: 'report-viewer' }) : page;
      assert.ok(viewer);
      await run(viewer, calls, page);
    } catch (error) {
      assert.deepEqual(errors, [], 'Viewer raised a browser error before the assertion');
      throw error;
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

const openId = '77d24d4e-65e9-4f88-a810-14467931aedd';
const missingSnapshot = { success: true, snapshotFound: false, cache: { status: 'snapshot-miss', scope: 'staticSnapshot' },
  result: { tables: [], emptyText: 'Страница отсутствует для загрузки' } };

test('Viewer direct URL recovers a protected paged report with an API-only session; noCache and opening ID reach both reads', async () => {
  await withViewer({ kind: 'public', openRoute: 'anonymous', openId, noCache: true, respond(call) {
    if (call.path.includes('public-snapshots')) return missingSnapshot;
    if (call.path.endsWith('/session')) return { success: true, session: { username: 'Reader' } };
    if (call.path.endsWith('/run')) return shellPayload({ kind: 'dynamic', pageSize: 1 }, [all]);
    return rowPage(call.query, ['Server']);
  } }, async (page, calls) => {
    await page.getByText('Server', { exact: true }).waitFor();
    assert.deepEqual(calls.map(({ path }) => path.slice(api.length)), [
      '/public-snapshots/Report/run', '/session', '/templates/Report/run', '/templates/Report/table-page'
    ]);
    for (const call of calls.slice(2)) {
      assert.equal(call.openId, openId);
      assert.equal(call.params.noCache, '1');
      assert.equal(call.params.region, 'url-value');
      assert.equal(call.params.snapshotParams, typed);
      assert.equal(call.refreshId, undefined);
    }
    assert.equal(calls[0].params.noCache, undefined);
  });
});

test('Viewer direct URL does not request a protected template when the session is unavailable', async () => {
  await withViewer({ kind: 'public', locale: 'ru', openRoute: 'anonymous', openId, respond(call) {
    return call.path.endsWith('/session') ? { status: 401, body: { success: false } } : missingSnapshot;
  } }, async (page, calls) => {
    const text = await page.getByRole('alert').innerText();
    assert.match(text, /войдите в CMDBuild/);
    assert.ok(text.includes(openId));
    assert.deepEqual(calls.map(({ path }) => path.slice(api.length)), ['/public-snapshots/Report/run', '/session']);
  });
});

test('Viewer direct URL distinguishes a failed session check from anonymous access', async () => {
  await withViewer({ kind: 'public', locale: 'ru', openRoute: 'anonymous', openId, respond(call) {
    return call.path.endsWith('/session') ? { status: 502, body: { success: false, cmdbuildStatus: 503 } } : missingSnapshot;
  } }, async (page, calls) => {
    const text = await page.getByRole('alert').innerText();
    assert.match(text, /Не удалось проверить сессию/);
    assert.ok(text.includes(openId));
    assert.doesNotMatch(text, /войдите|Страница отсутствует/i);
    assert.equal(calls.length, 2);
  });
});

test('Viewer direct URL keeps explicit snapshot links separate from empty dynamic results', async () => {
  await withViewer({ kind: 'dynamic', locale: 'ru', openRoute: 'session', snapshotOnly: true, openId,
    respond: () => missingSnapshot }, async (page, calls) => {
    assert.match(await page.getByRole('alert').innerText(), /статический снимок не опубликован/);
    assert.deepEqual(calls.map(({ path }) => path.slice(api.length)), ['/public-snapshots/Report/run']);
  });
  await withViewer({ kind: 'dynamic', locale: 'ru', openRoute: 'session', openId, respond: () => ({
    success: true, result: { tables: [], emptyText: 'Страница отсутствует для загрузки' }
  }) }, async (page) => {
    await page.getByText('По заданным условиям записи не найдены.', { exact: true }).waitFor();
    assert.doesNotMatch(await page.locator('body').innerText(), /Страница отсутствует/);
  });
});

test('Viewer direct URL explains which relation prevented caching and labels a warm shared result', async () => {
  let warm = false;
  await withViewer({ kind: 'dynamic', locale: 'ru', openRoute: 'session', openId, respond(call) {
    if (call.path.endsWith('/run')) return shellPayload({ kind: 'dynamic', pageSize: 1 }, [all], {
      cache: { enabled: true, status: 'ready', resultScopeReason: 'paged_viewer', configuredScopeMode: 'permissionOnly' }
    });
    return rowPage(call.query, ['Server'], { viewId: 'view', pageCache: warm
      ? { status: 'hit', scope: 'endpoint', dependencies: { classes: 2, domains: 1 }, sourceStatus: 'not_read' }
      : { status: 'bypass', reason: 'unsupported_plan', accessIssue: { kind: 'plan', issue: 'unproven_identity',
        mode: 'permissionOnly', stepLabel: 'Серверы', stepAlias: 'hiddenAlias', stepType: 'expandRelations',
        stepIndex: 1, setting: 'from', domain: 'ServerDomain' } } });
  } }, async (page) => {
    const tooltip = page.locator('[data-runtime-cache-tooltip]');
    for (const expected of [/Связанные объекты.*Серверы.*класс и ID.*ServerDomain.*from/, /Зависимости: классов 2, доменов 1/]) {
      await page.getByText('Server', { exact: true }).waitFor();
      await page.locator('[data-action="runtime-refresh"]').focus();
      const text = await tooltip.innerText();
      assert.ok(text.includes(openId));
      assert.match(text, expected);
      assert.doesNotMatch(text, /hiddenAlias|unsupported_plan/);
      if (!warm) {
        warm = true;
        await page.reload();
      }
    }
  });
});

async function readCsvDownload(page, button) {
  const ready = page.waitForEvent('download');
  await button.click();
  const download = await ready;
  assert.match(download.suggestedFilename(), /^Report-\d{4}-\d{2}-\d{2}\.csv$/);
  return readFileSync(await download.path(), 'utf8');
}

test('Viewer array display, exact values, copied search and filtered CSV agree', async () => {
  const report = { ...ordinary, rows: [{ value: ['A', 'B'] }, { value: 'C' }] };
  await withViewer({ kind: 'dynamic',
    respond: () => shellPayload(undefined, [], { result: { presentation: { csvExport: true }, tables: [report] } })
  }, async (page) => {
    const text = await page.getByRole('cell', { name: 'A,B', exact: true }).innerText();
    await page.locator('[data-viewer-column-filter]').click();
    const master = page.locator('[data-filter-all]');
    const state = () => master.evaluate((el) => [el.checked, el.indeterminate]);
    const first = page.locator('[data-filter-option][value="A,B"]');
    const second = page.locator('[data-filter-option][value="C"]');
    await first.uncheck();
    assert.deepEqual(await state(), [false, true]);
    await second.uncheck();
    assert.deepEqual(await state(), [false, false]);
    await master.check();
    await master.uncheck();
    await first.check();
    await second.check();
    assert.deepEqual(await state(), [true, false]);
    await second.uncheck();
    await page.locator('[data-filter-apply]').click();
    await page.locator('[data-result-filter]').fill(text);
    assert.deepEqual(await page.getByRole('cell').allTextContents(), [text]);
    await page.locator('[data-viewer-csv]').click();
    assert.equal(await readCsvDownload(page, page.locator('[data-csv-choice="filtered"]')), '\ufeff"Value"\r\n"A,B"\r\n');
  });
});

test('Viewer facet pager keeps keyboard focus at the last page and Escape returns to the header', async () => {
  const report = { ...ordinary, rows: Array.from({ length: 51 }, (_, value) => ({ value })) };
  await withViewer({ kind: 'dynamic', respond: () => shellPayload(undefined, [report]) }, async (page) => {
    const trigger = page.locator('[data-viewer-column-filter]');
    await trigger.click();
    await page.locator('[data-next]').press('Enter');
    await page.locator('[data-filter-option][value="50"]').waitFor();
    assert.ok(await page.locator('[data-prev]').evaluate((el) => el === document.activeElement));
    await page.keyboard.press('Escape');
    assert.ok(await trigger.evaluate((el) => el === document.activeElement));
  });
});

for (const paged of [false, true]) {
  test('Viewer CSV retains ordinary sort and hidden group projection for either export; autoPage=' + paged, async () => {
    const report = { ...ordinary, presentation: { splitSubtables: true, groupBy: 'source', hideGroupColumn: true },
      columns: ['source', 'value'], rows: ['Alpha', 'Beta', '=Formula', 'Zed'].map((value) => ({ source: 'Group', value, secret: 'hidden' })),
      ...(paged ? { autoPageSize: 1 } : {}) };
    await withViewer({ kind: 'dynamic', locale: 'ru', viewport: { width: 390, height: 840 },
      respond: () => shellPayload(undefined, [], { result: { presentation: { csvExport: true }, tables: [report] } })
    }, async (page, calls) => {
      const button = page.getByRole('button', { name: 'Скачать CSV', exact: true });
      await assertVisibleInWidth(button, 390);
      await page.locator('[data-result-filter]').fill('a');
      await page.locator('[data-viewer-column-filter="value"]').click();
      await page.locator('[data-filter-option][value="=Formula"]').uncheck();
      await page.locator('[data-filter-apply]').click();
      await page.locator('[data-result-sort]').first().click();
      await page.getByRole('cell', { name: 'Beta' }).waitFor();
      await page.getByText('Показано 2 из 4', { exact: true }).waitFor();
      if (paged) await action(page, 'rows-next').click();
      await page.getByRole('cell', { name: 'Alpha' }).waitFor();
      await button.click();
      const filtered = page.locator('[data-csv-choice="filtered"]');
      await assertVisibleInWidth(filtered, 390);
      assert.equal(await readCsvDownload(page, filtered), '\ufeff"Value"\r\n"Beta"\r\n"Alpha"\r\n');
      await button.click();
      const csv = await readCsvDownload(page, page.locator('[data-csv-choice="all"]'));
      assert.equal(csv, '\ufeff"Value"\r\n"Zed"\r\n"Beta"\r\n"Alpha"\r\n"\'=Formula"\r\n');
      await page.locator('[data-result-filter]').fill('missing');
      await button.click();
      assert.equal(await filtered.isDisabled(), true);
      assert.equal(await page.locator('[data-csv-choice="all"]').isEnabled(), true);
      assert.equal(calls.filter(({ query }) => query).length, 0);
    });
  });
}

test('Viewer CSV focuses Close when both choices are empty and Escape returns to the trigger', async () => {
  await withViewer({ kind: 'dynamic', viewport: { width: 390, height: 640 },
    respond: () => shellPayload(undefined, [], { result: { presentation: { csvExport: true }, tables: [{ ...ordinary, rows: [] }] } })
  }, async (page) => {
    await page.locator('[data-result-filter]').fill('needle');
    const csv = page.locator('[data-viewer-csv]');
    await csv.press('Enter');
    const close = page.locator('.viewer-filter-menu [data-close]');
    await assertVisibleInWidth(close, 390);
    assert.equal(await page.locator('[data-csv-choice]:disabled').count(), 2);
    assert.ok(await close.evaluate((button) => button === document.activeElement));
    await page.keyboard.press('Escape');
    await close.waitFor({ state: 'detached' });
    assert.ok(await csv.evaluate((button) => button === document.activeElement));
    assert.equal(await csv.getAttribute('aria-expanded'), 'false');
  });
});

test('Viewer CSV downloads all selected rows in current order and refuses to recreate an expired index', async () => {
  const key = 'k_' + 'A'.repeat(43);
  const csv = '\ufeff"Value"\r\n"A"\r\n"B"\r\n';
  let expired = false;
  await withViewer({ kind: 'dynamic', respond: ({ query }) => {
    if (!query) return shellPayload({ kind: 'dynamic', pageSize: 1 }, [], {
      result: { presentation: { csvExport: true }, tables: [grouped(keyed)] }
    });
    if (query.op === 'options') return { items: [{ key, label: 'Object A' }], offset: 0, limit: 10, total: 1 };
    if (query.op === 'exportCsv') return expired
      ? { status: 409, body: { reason: 'table_view_expired', recoverable: true } } : { csv };
    return rowPage(query, [query.search ? 'filtered' : query.sort ? 'sorted' : query.view || 'summary'], { viewId: 'current' });
  } }, async (page, calls) => {
    const button = page.getByRole('button', { name: 'Download CSV', exact: true });
    assert.ok(await button.isDisabled());
    await action(page, 'picker').click();
    await action(page, 'option').click();
    await page.getByRole('cell', { name: 'summary' }).waitFor();
    await viewButton(viewGroup(page), 'rows', 'Rows').click();
    await page.getByRole('cell', { name: 'rows' }).waitFor();
    await action(page, 'sort').click();
    await page.getByRole('cell', { name: 'sorted' }).waitFor();
    await page.locator('[data-large-row-search]').fill('A');
    await page.getByRole('cell', { name: 'filtered' }).waitFor();
    await button.click();
    assert.equal(await readCsvDownload(page, page.locator('[data-csv-choice="all"]')), csv);
    const exported = calls.find(({ query }) => query?.op === 'exportCsv');
    assert.equal(exported.params.region, 'url-value');
    assert.deepEqual(exported.query, { table: keyed.name, key, op: 'exportCsv', viewId: 'current',
      view: 'rows', sort: 'value', direction: 'asc' });
    expired = true;
    const count = calls.length;
    await button.click();
    await page.locator('[data-csv-choice="all"]').click();
    await action(page, 'reopen').waitFor();
    assert.equal(calls.length, count + 1);
    assert.ok(await button.isDisabled());
  });
});

for (const kind of ['dynamic', 'public']) {
  test('Viewer column facets find the last of 15000 rows and export the entire selection: ' + kind, async () => {
    const report = { ...all, columns: ['value', 'team'], columnLabels: { value: 'Name', team: 'Team' } };
    const rows = Array.from({ length: 15000 }, (_, i) => ({ value: 'item ' + i, team: i >= 14997 ? 'Target' : 'Other' }));
    const index = buildLargeTableIndex({ ...report, rows }, [], { maxRows: rows.length });
    const snapshot = kind === 'public';
    const viewport = snapshot ? { width: 390, height: 840 } : { width: 1280, height: 900 };
    const scope = snapshot ? { snapshotRevision: 'rev' } : { viewId: 'view' };
    await withViewer({ kind, viewport, locale: snapshot ? 'ru' : 'en', respond: ({ query }) => {
      if (!query) return shellPayload({ kind, pageSize: 2, ...scope }, [], {
        ...(snapshot ? { snapshotFound: true, cache: { scope: 'staticSnapshot', ...scope } } : {}),
        result: { presentation: { csvExport: true }, tables: [report] }
      });
      if (query.op === 'exportCsv') return { csv: queryLargeTableExport(index, query).rows.map((r) => r.value).join(';') };
      return { ...queryLargeTablePage(index, query), ...scope };
    } }, async (page, calls) => {
      const name = page.locator('[data-viewer-column-filter="value"]');
      const team = page.locator('[data-viewer-column-filter="team"]');
      const menu = page.locator('.viewer-filter-menu');
      const csv = page.locator('[data-viewer-csv]');
      const filtered = page.locator('[data-csv-choice="filtered"]');
      const allRows = page.locator('[data-csv-choice="all"]');
      await name.click();
      await menu.locator('[data-filter-option]').last().waitFor();
      assert.equal(await menu.locator('[data-filter-option]').count(), 50);
      await menu.locator('[data-next]').press('Enter');
      await menu.locator('[data-filter-option][value="item 50"]').waitFor();
      assert.ok(await menu.locator('[data-next]').evaluate((el) => el === document.activeElement));
      await menu.locator('[data-filter-values-search]').fill('ITEM 14999');
      await menu.locator('[data-filter-option][value="item 14999"]').waitFor();
      assert.equal(await menu.locator('[data-filter-option]').count(), 1);
      await page.keyboard.press('Escape');
      assert.ok(await name.evaluate((el) => el === document.activeElement));
      await team.click();
      await assertVisibleInWidth(menu, viewport.width);
      await menu.locator('[data-filter-all]').uncheck();
      await menu.locator('[data-filter-option][value="Target"]').check();
      if (process.env.CMDP_VIEWER_SCREENSHOTS) await page.screenshot({ path: '/tmp/cmdp-filter-' + kind + '.png' });
      await menu.locator('[data-filter-apply]').click();
      await page.getByRole('cell', { name: 'item 14997' }).waitFor();
      assert.equal(await team.getAttribute('aria-pressed'), 'true');
      assert.ok(await team.evaluate((el) => el === document.activeElement));
      assert.match((await page.locator('[data-filter-summary]').innerText()).replace(/[^0-9]/g, ''), /^315000$/);
      await action(page, 'rows-next').click();
      await page.getByRole('cell', { name: 'item 14999' }).waitFor();
      await csv.click();
      await assertVisibleInWidth(menu, viewport.width);
      assert.match(await filtered.innerText(), /3/);
      assert.match((await allRows.innerText()).replace(/[^0-9]/g, ''), /^15000$/);
      if (process.env.CMDP_VIEWER_SCREENSHOTS) await page.screenshot({ path: '/tmp/cmdp-csv-' + kind + '.png' });
      assert.equal(await readCsvDownload(page, filtered), 'item 14997;item 14998;item 14999');
      const filteredCalls = calls.filter(({ query }) => query?.op === 'filterValues' || query?.columnFilters);
      assert.ok(filteredCalls.length >= 7);
      for (const call of filteredCalls) {
        assert.equal(call.method, 'POST');
        assert.equal(call.params.cmdpTable, undefined);
        assert.equal(call.csrf, snapshot ? undefined : 'fixture');
        assert.equal(call.query[snapshot ? 'snapshotRevision' : 'viewId'], snapshot ? 'rev' : 'view');
      }
      await name.click();
      await menu.locator('[data-filter-contains]').fill('absent');
      await menu.locator('[data-filter-apply]').click();
      await page.locator('[data-viewer-column-filter="value"][data-active]').waitFor();
      assert.equal(await page.getByRole('cell').count(), 0);
      await csv.click();
      assert.ok(await filtered.isDisabled());
      assert.equal((await readCsvDownload(page, allRows)).split(';').length, 15000);
      await page.locator('[data-filter-list]').click();
      await menu.locator('[data-remove="1"]').click();
      await page.getByRole('cell', { name: 'item 14997' }).waitFor();
      await page.locator('[data-filter-clear]').click();
      await page.getByRole('cell', { name: 'item 0', exact: true }).waitFor();
      assert.equal(calls.filter(({ query, path }) => !query && !path.endsWith('/csrf')).length, 1);
    });
  });
}

test('Viewer keeps column filters on refresh, resets on a change of view, and never silently rebuilds a filtered index', async () => {
  let version = 1;
  let expired = false;
  await withViewer({ kind: 'dynamic', respond({ query, params }) {
    if (!query) {
      if (params.refresh === '1') version++;
      return shellPayload({ kind: 'dynamic', viewId: 'v' + version }, [grouped(all)], {
        cache: { enabled: true, status: version > 1 ? 'refresh' : 'ready' }
      });
    }
    if (query.op === 'filterValues') return { items: [], total: 0, limit: 50, offset: 0 };
    if (expired) return expiredView;
    const filtered = query.columnFilters?.[0]?.contains;
    return rowPage(query, [(query.view || 'summary') + ' v' + version + ' ' + (filtered || 'all')], { viewId: 'v' + version });
  } }, async (page, calls) => {
    const apply = async () => {
      await page.locator('[data-viewer-column-filter]').click();
      await page.locator('[data-filter-contains]').fill('chosen');
      await page.locator('[data-filter-apply]').click();
    };
    await apply();
    await page.getByRole('cell', { name: 'summary v1 chosen' }).waitFor();
    await page.locator('[data-action="runtime-refresh"]').click();
    await page.getByRole('cell', { name: 'summary v2 chosen' }).waitFor();
    await viewButton(viewGroup(page), 'rows', 'Rows').click();
    await page.getByRole('cell', { name: 'rows v2 all' }).waitFor();
    assert.equal(await page.locator('[data-filter-list]').isVisible(), false);
    expired = true;
    const before = calls.length;
    await apply();
    await action(page, 'reopen').waitFor();
    assert.deepEqual(calls.slice(before).filter((call) => call.query).map((call) => call.query.viewId), ['v2', 'v2']);
    await page.locator('[data-filter-clear]').click();
    assert.ok(await action(page, 'reopen').isVisible());
  });
});

test('Viewer CSV keeps the displayed sort after a failed sort and commits the retry', async () => {
  let fail = true;
  await withViewer({ kind: 'dynamic', respond: ({ query }) => {
    if (!query) return shellPayload({ kind: 'dynamic', viewId: 'current' }, [], {
      result: { presentation: { csvExport: true }, tables: [all] }
    });
    const values = query.direction === 'asc' ? ['A', 'Z'] : ['Z', 'A'];
    if (query.op === 'exportCsv') return { csv: values.join(';') };
    if (query.direction === 'desc' && fail) {
      fail = false;
      return { status: 502, body: { success: false } };
    }
    return rowPage(query, values);
  } }, async (page) => {
    const csv = page.locator('[data-viewer-csv]');
    const sort = action(page, 'sort');
    await sort.click();
    await page.locator('th[aria-sort="ascending"]').waitFor();
    await sort.click();
    const retry = action(page, 'rows-retry');
    await assertVisibleInWidth(retry, 1280);
    assert.deepEqual(await page.getByRole('cell').allTextContents(), ['A', 'Z']);
    assert.equal(await readCsvDownload(page, csv), 'A;Z');
    await retry.click();
    await page.locator('th[aria-sort="descending"]').waitFor();
    assert.deepEqual(await page.getByRole('cell').allTextContents(), ['Z', 'A']);
    assert.equal(await readCsvDownload(page, csv), 'Z;A');
  });
});

test('Viewer CSV continues through row search and stays unavailable on incomplete pages', async () => {
  const pending = deferred();
  await withViewer({ kind: 'dynamic', respond: async ({ query }) => {
    if (!query) return shellPayload({ kind: 'dynamic', viewId: 'current' }, [], {
      result: { presentation: { csvExport: true }, tables: [all] }
    });
    if (query.op === 'exportCsv') {
      await pending.promise;
      return { csv: 'Alpha\r\nBeta\r\n' };
    }
    return rowPage(query, query.search ? [query.search] : ['Alpha', 'Beta'], { incomplete: query.search === 'Beta' });
  } }, async (page, calls) => {
    const csv = page.locator('[data-viewer-csv]');
    const search = page.locator('[data-large-row-search]');
    const status = page.locator('[data-viewer-csv-status]');
    await Promise.all([page.waitForRequest((request) => tableQuery(request)?.op === 'exportCsv'), csv.click()]);
    await search.fill('Alpha');
    await page.getByRole('cell', { name: 'Beta' }).waitFor({ state: 'detached' });
    await page.getByRole('cell', { name: 'Alpha' }).waitFor();
    await assertVisibleInWidth(status, 1280);
    assert.match(await status.innerText(), /Preparing CSV/);
    assert.ok(await csv.isDisabled());
    const download = page.waitForEvent('download');
    pending.resolve();
    assert.equal(readFileSync(await (await download).path(), 'utf8'), 'Alpha\r\nBeta\r\n');
    assert.equal(calls.filter(({ query }) => query?.op === 'exportCsv').length, 1);
    await search.fill('Beta');
    await page.getByRole('cell', { name: 'Beta' }).waitFor();
    assert.ok(await csv.isDisabled());
    assert.match(await csv.getAttribute('title'), /incomplete/);
  }).finally(() => pending.resolve());
});

for (const reason of ['csv_export_disabled', 'data_access_denied']) {
  test('Viewer CSV handles HTTP 403 for ' + reason, async () => {
    await withViewer({ kind: 'dynamic', locale: 'ru', viewport: { width: 390, height: 840 }, respond: ({ query }) => {
      if (!query) return shellPayload({ kind: 'dynamic', viewId: 'current' }, [], {
        result: { presentation: { csvExport: true }, tables: [all] }
      });
      if (query.op === 'exportCsv') return { status: 403, body: { success: false, reason } };
      return rowPage(query, [query.offset ? 'Next row' : 'Visible row'], { total: 51 });
    } }, async (page) => {
      const csv = page.getByRole('button', { name: 'Скачать CSV' });
      const row = page.getByRole('cell', { name: 'Visible row' });
      await csv.click();
      if (reason === 'data_access_denied') {
        await assertVisibleInWidth(page.getByRole('alert'), 390);
        assert.equal(await row.count(), 0);
        return;
      }
      await assertVisibleInWidth(page.locator('[data-viewer-csv-status]').filter({ hasText: /CSV.*отключено/ }), 390);
      await assertVisibleInWidth(row, 390);
      assert.ok(await page.locator('[data-viewer-csv]').isHidden());
      await action(page, 'rows-next').click();
      await page.getByRole('cell', { name: 'Next row' }).waitFor();
      assert.ok(await page.locator('[data-viewer-csv]').isHidden());
    });
  });
}

for (const kind of ['dynamic', 'public']) {
  test('Viewer CSV cancels with notice on mode, object and refresh changes: ' + kind, async () => {
    const pending = deferred();
    const refreshing = deferred();
    const items = ['A', 'B'].map((label) => ({ label, key: 'k_' + label.repeat(43) }));
    const isPublic = kind === 'public';
    let revision = 0;
    await withViewer({ kind, respond: async ({ query }) => {
      if (!query) {
        revision++;
        if (revision > 1) await refreshing.promise;
        const snapshotRevision = 'revision-' + revision;
        return shellPayload(isPublic ? { kind, snapshotRevision } : { kind }, [], {
          snapshotFound: isPublic,
          cache: isPublic ? { scope: 'staticSnapshot', snapshotRevision } :
            { enabled: true, status: revision > 1 ? 'refresh' : 'ready' },
          result: { presentation: { csvExport: true }, tables: [grouped(keyed)] }
        });
      }
      if (query.op === 'options') return { items, offset: 0, limit: 10, total: items.length };
      if (query.op === 'exportCsv') {
        if (revision > 1) return { csv: 'New report' };
        await pending.promise;
        return { status: 409, body: { reason: 'table_view_expired' } };
      }
      return rowPage(query, [[query.key.at(-1), query.view || 'summary', revision].join(' ')],
        isPublic ? {} : { viewId: 'view-' + revision });
    } }, async (page) => {
      const csv = page.locator('[data-viewer-csv]');
      const notice = page.locator('[data-viewer-csv-status]').filter({ hasText: 'CSV download cancelled' });
      const choose = async (label) => {
        await action(page, 'picker').click();
        await page.getByRole('button', { name: label, exact: true }).click();
      };
      const cancel = async (change) => {
        const [request] = await Promise.all([
          page.waitForRequest((request) => tableQuery(request)?.op === 'exportCsv'), csv.click()
        ]);
        const [failed] = await Promise.all([
          page.waitForEvent('requestfailed', (event) => event === request), change()
        ]);
        assert.match(failed.failure().errorText, /abort/i);
        await assertVisibleInWidth(notice, 1280);
      };
      await choose('A');
      await page.getByRole('cell', { name: 'A summary 1' }).waitFor();
      await cancel(() => viewButton(viewGroup(page), 'rows', 'Rows').click());
      await page.getByRole('cell', { name: 'A rows 1' }).waitFor();
      await cancel(() => choose('B'));
      await page.getByRole('cell', { name: /^B .* 1$/ }).waitFor();
      await cancel(() => page.locator(isPublic ? '[data-action="snapshot-reload"]' : '[data-action="runtime-refresh"]').click());
      assert.ok(await csv.isDisabled());
      refreshing.resolve();
      await page.getByRole('cell', { name: /^B .* 2$/ }).waitFor();
      await assertVisibleInWidth(notice, 1280);
      assert.equal(await readCsvDownload(page, csv), 'New report');
      assert.equal(await notice.count(), 0);
    }).finally(() => {
      pending.resolve();
      refreshing.resolve();
    });
  });
}

test('mobile public CSV uses the opened snapshot revision and selected key for all summary pages', async () => {
  const key = 'k_' + 'B'.repeat(43);
  const snapshotRevision = 'csv-public';
  const csv = '\ufeff"Value"\r\n"first"\r\n"second"\r\n';
  await withViewer({ kind: 'public', viewport: { width: 360, height: 760 }, respond: ({ query }) => {
    if (!query) return shellPayload({ kind: 'public', snapshotRevision, pageSize: 1 }, [], {
      snapshotFound: true, cache: { scope: 'staticSnapshot', snapshotRevision },
      result: { presentation: { csvExport: true }, tables: [grouped(keyed)] }
    });
    if (query.op === 'options') return { items: [{ key, label: 'Object B' }], offset: 0, limit: 10, total: 1 };
    if (query.op === 'exportCsv') return { csv };
    return rowPage(query, [query.offset ? 'second' : 'first'], { total: 2 });
  } }, async (page, calls) => {
    const toolbar = page.locator('.snapshot-toolbar');
    const button = toolbar.getByRole('button', { name: 'Download CSV' });
    await assertVisibleInWidth(button, 360);
    await assertVisibleInWidth(viewButton(viewGroup(toolbar), 'summary', 'Summary'), 360);
    await assertVisibleInWidth(viewButton(viewGroup(toolbar), 'rows', 'Rows'), 360);
    assert.ok(await button.isDisabled());
    await action(page, 'picker').click();
    await action(page, 'option').click();
    await action(page, 'rows-next').click();
    await page.getByRole('cell', { name: 'second' }).waitFor();
    assert.equal(await readCsvDownload(page, button), csv);
    const exported = calls.find(({ query }) => query?.op === 'exportCsv');
    assert.equal(exported.path, api + '/public-snapshots/Report/table-page');
    assert.deepEqual(exported.query, { table: keyed.name, key, op: 'exportCsv', snapshotRevision });
    assert.equal(exported.params.snapshotParams, typed);
  });
});

test('Viewer CSV is opt-in, and unavailable for diagram-only or truncated output', async () => {
  for (const presentation of [{}, { csvExport: true, outputMode: 'diagrams' }, { csvExport: true }]) {
    await withViewer({ kind: 'dynamic', respond: () => shellPayload(undefined, [], {
      result: { presentation, tables: [{ ...ordinary, truncated: true }], diagrams: [diagram] }
    }) }, async (page) => {
      await page.locator('[data-viewer-header]').waitFor();
      const button = page.locator('[data-viewer-csv]');
      if (!presentation.csvExport || presentation.outputMode === 'diagrams') assert.equal(await button.count(), 0);
      else assert.ok(await button.isDisabled());
    });
  }
});

for (const { name, paged, embedded } of [
  { name: 'mobile paged snapshot', paged: true },
  { name: 'mobile paged snapshot in iframe', paged: true, embedded: true },
  { name: 'desktop ordinary report', paged: false }
]) {
  test(`Viewer scroll: ${name}`, async () => {
    const viewport = paged ? { width: 390, height: 840 } : { width: 1280, height: 900 };
    const columns = ['value', ...Array.from({ length: 30 }, (_, i) => 'Column ' + (i + 1))];
    const rows = Array.from({ length: 50 }, (_, i) => Object.fromEntries(
      columns.map((column) => [column, column === 'value' ? 'Scroll row ' + (i + 1) : 'Sample value'])
    ));
    const reportTable = paged ? { ...all, columns } : { ...ordinary, columns, rows };
    const revision = 'scroll-revision';
    await withViewer({
      kind: paged ? 'public' : 'dynamic',
      snapshotRefreshSessionPresent: paged,
      viewport,
      embedded,
      respond: ({ path, query }) => {
        if (path.endsWith('/refresh-snapshot')) return { available: true, mode: 'personal', snapshotRevision: revision };
        if (query) return { table: { ...reportTable, rows }, total: rows.length, offset: query.offset, limit: rows.length };
        const payload = shellPayload(paged ? { kind: 'public', snapshotRevision: revision, pageSize: rows.length } : undefined,
          [reportTable], paged
            ? { snapshotFound: true, cache: { scope: 'staticSnapshot', snapshotRevision: revision } }
            : { cache: { enabled: true, status: 'ready' } });
        payload.result.diagrams = [];
        return payload;
      }
    }, async (viewer, _calls, page) => {
      const header = viewer.locator('[data-viewer-header]');
      const grid = viewer.locator('[data-viewer-rows]');
      const collapsed = viewer.locator('[data-viewer-header][data-collapsed]');
      const heading = header.getByRole('heading', { name: 'Report', exact: true });
      const refresh = paged ? ['Reload snapshot', 'Refresh for me'] : ['Refresh'];
      await assertVisibleInWidth(heading, viewport.width);
      for (const name of refresh) {
        await assertVisibleInWidth(header.getByRole('button', { name, exact: true }), viewport.width);
      }
      await grid.getByText('Scroll row 1', { exact: true }).waitFor();
      assert.equal(await grid.evaluate((node) => node.classList.contains('runtime-large-scroll')), paged);
      const metrics = () => grid.evaluate((node) => {
        const th = node.querySelector('thead th');
        return {
          x: node.scrollLeft, y: node.scrollTop, overflowX: node.scrollWidth - node.clientWidth,
          overflowY: node.scrollHeight - node.clientHeight, sticky: getComputedStyle(th).position,
          thTop: th.getBoundingClientRect().top - node.getBoundingClientRect().top
        };
      });
      const initial = await metrics();
      const viewerY = await viewer.evaluate(() => window.scrollY);
      assert.equal(initial.y, 0);
      assert.ok(initial.overflowY >= 96, 'Rows must overflow the actual scroll container');
      assert.equal(initial.sticky, 'sticky');
      assert.equal(await collapsed.count(), 0);

      if (embedded) {
        await page.evaluate(() => window.scrollTo(0, 48));
        await page.waitForFunction(() => window.scrollY === 48);
        await viewer.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        assert.equal(await collapsed.count(), 0, 'Parent scroll must not collapse the frame header');
        assert.equal(await viewer.evaluate(() => window.scrollY), viewerY);
        assert.equal((await metrics()).y, initial.y);
        await page.evaluate(() => window.scrollTo(0, 0));
        await page.waitForFunction(() => window.scrollY === 0);
      }

      const wheel = async (x, y) => {
        const bounds = await grid.boundingBox();
        assert.ok(bounds);
        const top = Math.max(0, bounds.y);
        const bottom = Math.min(viewport.height, bounds.y + bounds.height);
        assert.ok(bottom > top, 'Rows must be in the viewport to receive wheel input');
        await page.mouse.move(bounds.x + bounds.width / 2, (top + bottom) / 2);
        await page.mouse.wheel(x, y);
      };
      const waitForOffset = (axis, minimum, maximum) => viewer.waitForFunction(
        ({ axis, minimum, maximum }) => {
          const offset = document.querySelector('[data-viewer-rows]')?.[axis];
          return offset >= minimum && offset <= maximum;
        }, { axis, minimum, maximum }
      );
      await grid.evaluate((node) => { node.scrollTop = 48; });
      await waitForOffset('scrollTop', 48, 48);
      await viewer.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await collapsed.count(), 0, 'Programmatic grid scroll must not collapse the header');
      await grid.evaluate((node) => { node.scrollTop = 0; });
      if (paged) {
        assert.ok(initial.overflowX >= 48, 'Mobile table must overflow horizontally');
        await wheel(48, 0);
        await waitForOffset('scrollLeft', 48, initial.overflowX);
        await viewer.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        assert.equal(await collapsed.count(), 0, 'Horizontal scroll must not collapse the header');
        assert.equal((await metrics()).y, 0);
      }
      await wheel(0, 24);
      await waitForOffset('scrollTop', 24, initial.overflowY);
      await collapsed.waitFor({ state: 'attached' });
      await viewer.waitForFunction(() => {
        const title = document.querySelector('[data-viewer-header] h1');
        return title?.getBoundingClientRect().bottom <= 0;
      });

      await wheel(0, 72);
      await waitForOffset('scrollTop', 96, initial.overflowY);
      const down = await metrics();
      assert.ok(Math.abs(down.thTop - initial.thTop) <= 2, 'Column header stays pinned to its scrollport');

      await wheel(0, -24);
      await waitForOffset('scrollTop', 1, down.y - 24);
      await collapsed.waitFor({ state: 'detached' });
      assert.ok((await metrics()).y > 0, 'The header returns before reaching the first row');
      await assertVisibleInWidth(heading, viewport.width);
      assert.equal(await viewer.evaluate(() => window.scrollY), viewerY, 'Grid wheel input must not scroll the Viewer document');
      if (embedded) assert.equal(await page.evaluate(() => window.scrollY), 0, 'Grid wheel input must not scroll the parent page');
      if (!paged) {
        const before = (await metrics()).y;
        await wheel(0, 48);
        await waitForOffset('scrollTop', before + 48, initial.overflowY);
        await collapsed.waitFor({ state: 'attached' });
        await grid.evaluate((node) => { node.scrollTop = 0; });
        await viewer.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        assert.equal(await collapsed.count(), 1, 'Programmatic reset must not reopen the header');
        const focusedOffset = (await metrics()).y;
        const refreshButton = header.getByRole('button', { name: 'Refresh', exact: true });
        await refreshButton.focus();
        await collapsed.waitFor({ state: 'detached' });
        assert.equal((await metrics()).y, focusedOffset, 'Revealing a focused action must not reset the grid position');
      }
    });
  });
}

test('Designer action results do not inherit the Viewer scroll container', async () => {
  await withViewer({ mode: 'designer', respond: () => ({ success: true }) }, async (page) => {
    const sections = await page.evaluate((tables) => {
      const fixture = document.createElement('template');
      fixture.innerHTML = window.reportLimitTest.actionResult({ ok: true, json: { result: { tables } } });
      return Array.from(fixture.content.querySelectorAll('[data-result-table]')).map((node) => ({
        scrollRegion: Boolean(node.querySelector('[data-viewer-rows]')),
        actions: node.querySelector('.result-table-actions')?.textContent || ''
      }));
    }, [ordinary]);
    assert.deepEqual(sections, [{ scrollRegion: false, actions: '' }]);
  });
});

test('Viewer scroll: Shift+Tab reveals a link under pinned columns', async () => {
  const reportTable = { ...all, presentation: { ...all.presentation,
    columnLinks: { value: { mode: 'link', urlTemplate: '/cmdbuild/ui/#classes/ARM/cards/1' } }
  } };
  const rows = Array.from({ length: 50 }, (_, i) => ({ value: 'Row ' + i }));
  const cellLinks = Object.fromEntries(rows.map((_, i) => [i, { value: {
    href: '/cmdbuild/ui/#classes/ARM/cards/' + i, text: 'Open ' + i, target: 'blank'
  } }]));
  await withViewer({ kind: 'public', viewport: { width: 390, height: 840 }, respond: ({ query }) => query
    ? { table: { ...reportTable, rows, cellLinks }, total: 50, offset: 0, limit: 50 }
    : shellPayload({ kind: 'public', snapshotRevision: 'r' }, [reportTable], {
      snapshotFound: true, cache: { scope: 'staticSnapshot', snapshotRevision: 'r' }
    })
  }, async (viewer, _calls, page) => {
    const grid = viewer.locator('[data-viewer-rows]');
    const nextLink = grid.getByRole('link', { name: 'Open 11', exact: true });
    await nextLink.waitFor();
    await grid.focus();
    await page.keyboard.press('PageDown');
    await viewer.locator('[data-viewer-header][data-collapsed]').waitFor({ state: 'attached' });
    await nextLink.focus();
    await grid.evaluate((node) => {
      const row = node.querySelectorAll('tbody tr')[10];
      node.scrollTop += row.getBoundingClientRect().top - node.getBoundingClientRect().top + 3;
    });
    await page.keyboard.press('Shift+Tab');
    await viewer.waitForFunction(() => {
      const focused = document.activeElement;
      if (focused?.textContent !== 'Open 10') return false;
      const rect = focused.getBoundingClientRect();
      return document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === focused;
    });
  });
});

test('Viewer scroll: paging keeps the first row readable in a short iframe', async () => {
  const columns = Array.from({ length: 18 }, (_, i) => 'Column ' + i);
  const reportTable = { ...all, columns };
  await withViewer({ kind: 'public', embedded: true, snapshotRefreshSessionPresent: true,
    viewport: { width: 320, height: 240 }, respond: ({ query, path }) => {
      if (path.endsWith('/refresh-snapshot')) return { available: true, mode: 'personal', snapshotRevision: 'r' };
      if (query) {
        const rows = Array.from({ length: 50 }, (_, i) => Object.fromEntries(
          columns.map((column) => [column, 'Wide label for row ' + (query.offset + i)])
        ));
        return { table: { ...reportTable, rows }, total: 150, offset: query.offset, limit: 50 };
      }
      const result = shellPayload({ kind: 'public', snapshotRevision: 'r', pageSize: 50 }, [reportTable], {
        snapshotFound: true, cache: { scope: 'staticSnapshot', snapshotRevision: 'r' }
      });
      result.template.description = 'Quarterly infrastructure capacity report for distributed environments, service availability and lifecycle management';
      result.result.diagrams = [];
      return result;
    }
  }, async (viewer, _calls, page) => {
    const grid = viewer.locator('[data-viewer-rows]');
    await grid.locator('tbody tr').first().waitFor();
    const header = viewer.locator('[data-viewer-header][data-collapsed]');
    await viewer.evaluate(() => window.scrollTo(0, document.scrollingElement.scrollHeight));
    await viewer.waitForFunction(() => window.scrollY > 0);
    await viewer.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await header.count(), 0, 'Programmatic document scroll must not collapse the header');
    await viewer.evaluate(() => window.scrollTo(0, 0));
    await grid.focus();
    await page.keyboard.press('PageDown');
    await header.waitFor({ state: 'attached' });
    const next = viewer.getByRole('button', { name: 'Next page', exact: true });
    await next.click();
    await viewer.waitForFunction(() => {
      const grid = document.querySelector('[data-viewer-rows]');
      const first = grid?.querySelector('tbody td');
      if (!first?.textContent.includes('Wide label for row 50') || grid.scrollTop !== 0) return false;
      const cell = first.getBoundingClientRect();
      const port = grid.getBoundingClientRect();
      const x = (Math.max(port.left, cell.left) + Math.min(port.right, cell.right)) / 2;
      const y = Math.max(0, cell.top, port.top) + 12;
      return y < Math.min(window.innerHeight, cell.bottom, port.bottom) &&
        document.elementFromPoint(x, y)?.closest('td') === first;
    });
    assert.equal(await header.count(), 1, 'Paging must not expand a collapsed header');
    assert.equal(await next.evaluate((button) => button === document.activeElement), true);
    assert.equal(await page.evaluate(() => window.scrollY), 0);
  });
});

test('Viewer scroll: short last page restores the header and usable refresh control', async () => {
  const rows = Array.from({ length: 50 }, (_, i) => 'Row ' + i);
  await withViewer({ kind: 'dynamic', embedded: true, viewport: { width: 390, height: 840 }, respond({ query }) {
    if (query) return rowPage(query, query.offset ? ['Last row'] : rows, {
      total: 51, viewId: 'view', pageCache: query.offset ? { status: 'view', sourceStatus: 'not_read' } :
        { status: 'bypass', reason: 'metadata_unconfirmed', sourceStatus: 'bypass', sourceReason: 'access' }
    });
    const shell = shellPayload({ kind: 'dynamic', pageSize: 50 }, [all], { cache: { enabled: true, status: 'ready' } });
    shell.result.diagrams = [];
    return shell;
  } }, async (viewer, calls, page) => {
    const grid = viewer.locator('[data-viewer-rows]');
    const header = viewer.locator('[data-viewer-header]');
    await grid.getByText('Row 0', { exact: true }).waitFor();
    const notice = viewer.locator('[data-large-status]').filter({ hasText: 'not saved to the cache' });
    await assertVisibleInWidth(notice, 390);
    await header.getByRole('button', { name: 'Refresh', exact: true }).focus();
    assert.match(await viewer.getByRole('tooltip').innerText(), /Class metadata could not be verified/);
    await grid.focus();
    await page.keyboard.press('PageDown');
    await viewer.locator('[data-viewer-header][data-collapsed]').waitFor({ state: 'attached' });
    await action(viewer, 'rows-next').click();
    await grid.getByText('Last row', { exact: true }).waitFor();
    assert.equal(await notice.count(), 0);
    assert.equal(await grid.evaluate((node) => node.scrollHeight <= node.clientHeight), true);
    await viewer.waitForFunction(() => {
      const header = document.querySelector('[data-viewer-header]');
      return !header.hasAttribute('data-collapsed') && header.getBoundingClientRect().top >= 0;
    });
    await assertVisibleInWidth(header.getByRole('heading', { name: 'Report' }), 390);
    const refresh = header.getByRole('button', { name: 'Refresh', exact: true });
    await assertVisibleInWidth(refresh, 390);
    assert.equal(await refresh.evaluate((button) => {
      const rect = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
    }), true);
    assert.deepEqual(calls.filter(({ query }) => query).map(({ query }) => query.offset), [0, 50]);
  });
});

test('public paged cells use the resolved link for the current row and do not revive unresolved links', async () => {
  const pageTable = {
    ...all,
    presentation: { ...all.presentation, columnLinks: {
      value: { mode: 'link', urlTemplate: '/cmdbuild/ui/#classes/${mysource.sourceClass}/cards/${mysource.sourceId}' }
    } }
  };
  const rows = [{ value: 'Beta', id: 22 }, { value: 'Alpha', id: 11 }, { value: 'Missing', id: null }];
  await withViewer({ kind: 'public', respond: ({ query: q }) => {
    if (!q) return shellPayload({ kind: 'public', snapshotRevision: 'revision-1', pageSize: 1 }, [pageTable],
      { snapshotFound: true, cache: { snapshotRevision: 'revision-1' } });
    const ordered = q.sort ? [...rows].sort((a, b) => a.value.localeCompare(b.value)) : rows;
    const row = ordered[q.offset];
    const cellLinks = row.id ? { 0: { value: {
      href: '/cmdbuild/ui/#classes/ARM/cards/' + row.id, text: 'Open ' + row.value, target: 'blank'
    } } } : {};
    return { ...rowPage(q, [row.value]), total: rows.length, limit: 1, table: {
      ...pageTable, rows: [{ value: row.value }], cellLinks
    } };
  } }, async (page) => {
    const region = page.getByRole('region', { name: all.name });
    const link = (name) => region.getByRole('link', { name: 'Open ' + name });
    await link('Beta').waitFor();
    assert.equal(await link('Beta').getAttribute('href'), '/cmdbuild/ui/#classes/ARM/cards/22');
    await action(region, 'sort').click();
    await link('Alpha').waitFor();
    assert.equal(await link('Alpha').getAttribute('href'), '/cmdbuild/ui/#classes/ARM/cards/11');
    assert.equal(await link('Alpha').getAttribute('target'), '_blank');
    await action(region, 'rows-next').click();
    await link('Beta').waitFor();
    await action(region, 'rows-next').click();
    await region.getByText('Missing', { exact: true }).waitFor();
    assert.equal(await region.getByRole('link').count(), 0);
  });
});

test('public paged cells do not interpolate legacy templates in the browser', async () => {
  const pageTable = { ...all, presentation: {
    ...all.presentation, columnLinks: { value: { mode: 'link', urlTemplate: '/cards/${mysource.sourceId}' } }
  } };
  await withViewer({ kind: 'public', respond: ({ query: q }) => !q
    ? shellPayload({ kind: 'public', snapshotRevision: 'revision-1' }, [pageTable],
      { snapshotFound: true, cache: { snapshotRevision: 'revision-1' } })
    : { ...rowPage(q, ['No source']), table: { ...pageTable, rows: [{ value: 'No source' }] } }
  }, async (page) => {
    const region = page.getByRole('region', { name: all.name });
    await region.getByText('No source', { exact: true }).waitFor();
    assert.equal(await region.getByRole('link').count(), 0);
  });
});

test('public grouped Summary and Rows render safe server-resolved links without source-row controls', async () => {
  const pageTable = { ...all, columns: ['value', 'Card', 'Unsafe'], presentation: {
    largeTable: { mode: 'all', groupKeys: ['value'] }, columnLinks: {
      value: { mode: 'link', urlTemplate: '/search?q=${mysource.value}&region=${param.region}' },
      Card: { mode: 'link', urlTemplate: '/cards/${mysource.sourceId}' },
      Unsafe: { mode: 'link', urlTemplate: 'javascript:${mysource.value}' }
    }
  } };
  const index = buildLargeTableIndex({ ...pageTable, rows: [
    { value: 'West', Card: 'First', Unsafe: 'Unsafe' }, { value: 'West', Card: 'Second', Unsafe: 'Unsafe' }
  ] });
  await withViewer({ kind: 'public', respond: ({ query: q }) => {
    if (!q) return shellPayload({ kind: 'public', snapshotRevision: 'revision-1', pageSize: 1 }, [pageTable],
      { snapshotFound: true, cache: { scope: 'staticSnapshot', snapshotRevision: 'revision-1' } });
    const result = tablePageResult(index, q, { region: 42 });
    if (q.op === 'rows' && !q.view) assert.match(result.groupIds?.[0] ?? '', /\S/);
    return result;
  } }, async (page, calls) => {
    const region = page.getByRole('region', { name: all.name });
    async function assertLink(container) {
      const link = container.getByRole('link', { name: 'West', exact: true });
      await assertVisibleInWidth(link, 1280);
      assert.equal(await link.getAttribute('href'), '/search?q=West&region=42');
      assert.equal(await container.getByRole('link').count(), 1);
    }
    await assertLink(region);
    assert.equal(await region.getByRole('columnheader').count(), pageTable.columns.length);
    assert.equal(await region.getByRole('button', { name: /^Source rows\b/ }).count(), 0);
    assert.equal(await action(region, 'details').count(), 0);
    await viewButton(viewGroup(page), 'rows', 'Rows').click();
    await region.getByRole('cell', { name: 'First', exact: true }).waitFor();
    await assertLink(region);
    await action(region, 'rows-next').click();
    await region.getByRole('cell', { name: 'Second', exact: true }).waitFor();
    await assertLink(region);
    assert.equal(await action(region, 'details').count(), 0);
    assert.deepEqual(calls.filter(({ query }) => query?.op === 'details'), []);
  });
});

test('a cold mixed Viewer loads independent results and fences rapid selections across rows and diagrams', async () => {
  const late = deferred();
  const keyA = 'k_' + 'A'.repeat(43);
  const keyB = 'k_' + 'B'.repeat(43);
  const metadata = (id) => ({ viewerBlock: id, viewerSelectors: [keyed.name] });
  const dependent = { ...table('Dependent table'), published: true, ...metadata('table-1') };
  const dependentDiagram = { ...diagram, name: 'Dependent diagram', ...metadata('diagram-1') };
  const independentDiagram = { ...diagram, name: 'Independent diagram', nodes: [{ id: 'independent', label: 'Independent node' }] };
  const first = shellPayload({ kind: 'dynamic' }, [keyed, { ...dependent, awaitingSelection: true }], {
    cache: { enabled: true, status: 'hit', scope: 'endpoint' }
  });
  first.result.presentation = { csvExport: true };
  first.result.diagrams = [independentDiagram, { ...dependentDiagram, nodes: [], awaitingSelection: true }];
  try {
    await withViewer({ kind: 'dynamic', respond: async ({ query: q }) => {
      if (!q) return first;
      if (q.op === 'options') return { items: [{ key: keyA, label: 'Object A' }, { key: keyB, label: 'Object B' }], total: 2, offset: 0, limit: q.limit };
      const key = q.op === 'dependents' ? q.selections[0][1] : q.key;
      if (key === keyA) await late.promise;
      const suffix = key === keyA ? 'A' : 'B';
      if (q.op === 'rows') return rowPage(q, ['Keyed ' + suffix], { viewId: 'view-' + suffix });
      const changed = shellPayload({ kind: 'dynamic' }, [{ ...dependent, rows: [{ value: 'Table ' + suffix }] }]);
      changed.cache = key === keyA ? { enabled: true, status: 'bypass', reason: 'redis_unavailable' } :
        { enabled: true, status: 'built', scope: 'per-user' };
      changed.result.diagrams = [{ ...dependentDiagram, nodes: [{ id: suffix, label: 'Diagram ' + suffix }] }];
      return changed;
    } }, async (page, calls) => {
      const width = 1280;
      const region = page.getByRole('region', { name: keyed.name });
      const picker = action(region, 'picker');
      const independent = page.locator('[data-result-diagram]').filter({ hasText: 'Independent diagram' });
      await assertVisibleInWidth(independent.getByText('Independent node', { exact: true }), width);
      for (const id of ['table-1', 'diagram-1']) {
        await assertVisibleInWidth(page.locator('[data-viewer-block="' + id + '"]').getByRole('status'), width);
      }
      assert.equal(calls.some(({ query }) => query?.op === 'rows' || query?.op === 'dependents'), false);
      await independent.evaluate((node) => { node.dataset.preserved = 'yes'; });
      const select = async (name) => {
        await picker.click();
        await region.getByRole('button', { name, exact: true }).and(action(region, 'option')).click();
      };
      const csv = page.getByRole('button', { name: 'Download CSV' });
      assert.ok(await csv.isDisabled());
      await Promise.all([page.waitForRequest((req) => tableQuery(req)?.op === 'dependents'), select('Object A')]);
      assert.ok(await csv.isDisabled());
      await select('Object B');
      await assertVisibleInWidth(page.getByRole('cell', { name: 'Keyed B' }), width);
      await assertVisibleInWidth(page.getByRole('cell', { name: 'Table B' }), width);
      await assertVisibleInWidth(page.getByText('Diagram B', { exact: true }), width);
      assert.equal(await readCsvDownload(page, csv), '\ufeff"Value"\r\n"Table B"\r\n');
      late.resolve();
      assert.equal(await independent.getAttribute('data-preserved'), 'yes');
      const updates = calls.filter(({ query }) => query?.op === 'dependents');
      assert.deepEqual(updates.map(({ query }) => [query.changed, query.selections]), [
        [[keyed.name], [[keyed.name, keyA]]], [[keyed.name], [[keyed.name, keyB]]]
      ]);
      assert.deepEqual(updates.map(({ params }) => params.snapshotParams), [typed, typed]);
      assert.equal(await page.getByText(/^(Table|Keyed|Diagram) A$/).count(), 0);
      await page.locator('[data-action="runtime-refresh"]').focus();
      const tooltip = page.locator('[data-runtime-cache-tooltip]');
      await assertVisibleInWidth(tooltip, width);
      const text = await tooltip.innerText();
      assert.match(text, /Diagram: Loaded from cache/);
      assert.match(text, /Diagram \(Dependent diagram\): The result was generated again and saved to the cache.*Personal cache/);
      assert.match(text, /Table \(Dependent table\): The result was generated again and saved to the cache.*Personal cache/);
      assert.doesNotMatch(text, /Redis|redis_unavailable/);
    });
  } finally { late.resolve(); }
});

test('report limit controls and remediation use deployment values in both locales', async () => {
  for (const [locale, source, action, clear] of [
    ['ru', /Итоговые данные → Источник данных/, /Максимум карточек на выборку/, /уменьшите значение или очистите поле/i],
    ['en', /Final data → Data source/, /Maximum cards per selection/, /lower the value or clear the field/i]
  ]) {
    await withViewer({ kind: 'dynamic', locale, respond: () => shellPayload(null, [ordinary]) }, async (page) => {
      const summary = await page.evaluate(() => {
        const fixture = document.createElement('section');
        fixture.id = 'row-limit-fixture';
        fixture.innerHTML = window.reportLimitTest.fields({ maxRowsMax: 1800,
          maxSelectionScanRowsDefault: 8000, maxPagedRows: 8000 }) +
          window.reportLimitTest.view({ sourceAlias: 'chosen' }, [], {});
        document.body.append(fixture);
        const ordinary = { reason: 'row_limit_configuration_conflict', phase: 'rows', sourceLabel: 'Source label',
          stepAlias: 'internal_alias', stepLabel: 'Step label', requested: 5000, effectiveLimit: 1800,
          rowLimitMode: 'ordinary', rowLimitCauses: ['ordinaryCeiling'], canUseLargeTable: true };
        return {
          access: window.reportLimitTest.summary({ diagnostics: { limits: [{ phase: 'access', reason: 'limit_exceeded',
            limitName: 'maxRestCalls', effectiveLimit: 100, observed: 101 }] } }),
          ordinary: window.reportLimitTest.summary({ diagnostics: { limits: [{ ...ordinary, phase: 'selector' }, ordinary] } }),
          paged: window.reportLimitTest.summary({ diagnostics: { limits: [{ ...ordinary, reason: 'limit_exceeded',
            rowLimitMode: 'paged', rowLimitCauses: ['pagedCeiling'], effectiveLimit: 8000, observed: 8001, canUseLargeTable: false }] } })
        };
      });
      assert.match(summary.access, locale === 'ru' ? /Проверка прав доступа к классам/ : /Class access check/);
      assert.match(summary.access, /101/);
      assert.match(summary.ordinary, source);
      assert.match(summary.ordinary, action);
      assert.match(summary.ordinary, clear);
      assert.equal(summary.ordinary.split('Step label.').length, 2);
      assert.doesNotMatch(summary.ordinary, /internal_alias/);
      assert.match(summary.paged, action);
      assert.match(summary.paged, /8001/);
      assert.equal(await page.locator('[data-report-limit-controls] input').count(), 3);
      assert.equal(await page.locator('#cmdp-runtime-report-page-size').textContent(), '50');
      assert.equal(await page.locator('#cmdp-report-timeout').inputValue(), '5');
      assert.equal(await page.locator('#cmdp-report-timeout').isEditable(), true);
      assert.equal(await page.locator('#cmdp-runtime-max-paged-rows').textContent(), '8000');
      assert.equal(await page.locator('#cmdp-runtime-max-rows-max').inputValue(), '1800');
      assert.equal(await page.locator('#cmdp-runtime-max-rows-max').getAttribute('max'), String(REPORT_EXECUTION_CAPS.maxRowsMax));
      assert.equal(await page.locator('#cmdp-runtime-max-selection-scan-rows-default').inputValue(), '8000');
      const help = await page.locator('#cmdp-view-large-mode-help').textContent();
      for (const value of ['1800', '8000']) assert.match(help, new RegExp(value));
    });
  }
});

const privateCacheLabel = /личн|персональн|пользовател/iu;
const sharedCacheLabel = /общ|совмест|разделяем/iu;
const cacheTooltipCases = [
  { name: 'shared', scope: 'endpoint', scopeMode: 'permissionOnly', result: sharedCacheLabel },
  { name: 'configured private', scopeMode: 'privateUser', configured: 'privateUser',
    resultScopeReason: 'configured_private', result: privateCacheLabel, why: privateCacheLabel },
  { name: 'relation visibility', scopeMode: 'privateUser',
    resultScopeReason: 'relation_visibility', result: privateCacheLabel, why: /связ/iu },
  { name: 'shared source', scopeMode: 'privateUser',
    resultScopeReason: 'shared_source_scope', result: privateCacheLabel, why: /исходн.*данн|источник/iu },
  { name: 'visibility unconfirmed', scopeMode: 'privateUser', configured: 'visibilityHash',
    resultScopeReason: 'visibility_unconfirmed', result: privateCacheLabel, why: /видимост|права|доступ/iu },
  { name: 'verified class access', scope: 'endpoint', scopeMode: 'visibilityHash', configured: 'visibilityHash',
    resultScopeReason: 'verified_class_access', result: sharedCacheLabel, why: /дополнительно подтверждены текущие права на классы/iu },
  { name: 'bypass', status: 'bypass', scope: 'disabled', scopeMode: 'disabled',
    reason: 'source_restriction_policy', why: /ограничен|фильтр/iu },
  { name: 'ready paged viewer (ru)', status: 'ready', resultScopeReason: 'paged_viewer',
    pagedText: 'Страницы берутся из подготовленной таблицы без повторного чтения карточек. При открытии отчёта таблица может быть загружена из кэша.' },
  { name: 'ready paged viewer (en)', locale: 'en', status: 'ready', resultScopeReason: 'paged_viewer',
    pagedText: 'Pages use the prepared table without reading the cards again. When the report opens, the table may be loaded from the cache.' }
];

for (const scenario of cacheTooltipCases) {
  test(`Refresh tooltip explains the cache without a request: ${scenario.name}`, async () => {
    const { scope = 'per-user', scopeMode, configured = 'permissionOnly', status = 'hit', resultScopeReason, reason,
      locale = 'ru', pagedText } = scenario;
    const paged = resultScopeReason === 'paged_viewer';
    const cache = { enabled: true, status, ...(!paged ? { scope, scopeMode } : {}), configuredScopeMode: configured,
      ...(resultScopeReason ? { resultScopeReason } : {}), ...(reason ? { reason } : {}) };
    await withViewer({
      kind: 'dynamic', locale,
      ...(paged ? { viewport: { width: 390, height: 840 } } : {}),
      respond: ({ query }) => query ? rowPage(query, ['Fixture row']) :
        shellPayload(paged ? { kind: 'dynamic' } : undefined, paged ? [all] : [ordinary], { cache })
    }, async (page, calls) => {
      await page.getByText(paged ? 'Fixture row' : 'Ordinary row', { exact: true }).waitFor();
      const refresh = page.locator('[data-action="runtime-refresh"]');
      const tooltip = page.locator('[data-runtime-cache-tooltip][role="tooltip"]');
      await tooltip.waitFor({ state: 'hidden' });
      const baseline = calls.length;
      const focused = () => refresh.evaluate((button) => button === document.activeElement);
      for (let index = 0; index < 20 && !await focused(); index++) await page.keyboard.press('Tab');
      assert.equal(await focused(), true, 'refresh remains reachable via Tab');
      await tooltip.waitFor({ state: 'visible' });
      const tooltipId = await tooltip.getAttribute('id');
      assert.ok(tooltipId);
      assert.ok((await refresh.getAttribute('aria-describedby'))?.split(/\s+/).includes(tooltipId));
      const text = await tooltip.innerText();
      if (paged) {
        assert.match(text, locale === 'ru' ? /Настройка шаблона: Только проверка прав/u :
          /Template setting: Permission checks only/u);
        assert.equal(await tooltip.getByText(pagedText, { exact: true }).isVisible(), true);
        assert.doesNotMatch(text, /Кэш готового результата|Не используется|Почему|Report result cache|Not used|\bWhy\b/iu);
        assert.doesNotMatch(text, /рассчитан заново|построено|\bRecalculated\b|\bGenerated\b/iu);
        const bounds = await tooltip.boundingBox();
        assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 390 && bounds.y >= 0 && bounds.y + bounds.height <= 840);
      } else {
        const line = (prefix) => text.split('\n').find((value) => value.startsWith(prefix + ':')) || '';
        assert.match(line('Настройка шаблона'), configured === 'privateUser' ? privateCacheLabel : /прав|доступ|видимост/iu);
        if (status === 'bypass') {
          assert.match(text, /Результат не сохранён в кэше/u);
          assert.doesNotMatch(text, /Общий кэш|Персональный кэш|сформирован заново/u);
        } else {
          assert.match(line('Кэш готового результата'), scenario.result);
          assert.match(text, /Загружено из кэша/u);
        }
        if (scenario.why) {
          assert.match(line('Почему'), scenario.why);
        } else assert.doesNotMatch(text, /Почему/u);
      }
      for (const token of [configured, scopeMode, resultScopeReason, reason].filter(Boolean)) {
        assert.ok(!text.includes(token), `technical cache token ${token} must not be shown as a label`);
      }
      assert.equal(await focused(), true, 'the tooltip must not take focus');
      await page.keyboard.press('Tab');
      assert.equal(await focused(), false);
      await tooltip.waitFor({ state: 'hidden' });
      assert.equal(calls.length, baseline, 'inspection must not request a run, refresh, or additional table pages');
    });
  });
}

for (const locale of ['ru', 'en']) {
  test(`Cache settings describe matching permissions for both shared modes (${locale})`, async () => {
    await withViewer({ mode: 'designer', locale, respond: () => ({ success: true }) }, async (page) => {
      await page.evaluate(() => document.body.insertAdjacentHTML('beforeend', window.reportLimitTest.cache({ spec: {} })));
      const editor = page.locator('#cmdp-cache-editor');
      const notice = editor.locator('.notice');
      await assertVisibleInWidth(notice, 1280);
      const help = await notice.innerText();
      for (const mode of ['permissionOnly', 'visibilityHash']) {
        assert.ok(help.includes(await editor.locator('option[value="' + mode + '"]').textContent()));
      }
      assert.match(help, locale === 'ru' ? /классы, поля и домены.*независимо от роли/u : /classes, fields and domains.*roles differ/u);
      assert.match(help, locale === 'ru' ? /полного пути.*доступ ко всей цепочке справочников/u : /Full lookup paths.*access to the lookup chain/u);
      assert.match(help, locale === 'ru' ? /наследует право класса.*явное разрешение/u : /inherit class access.*explicit field access/u);
      assert.equal(await editor.locator('.warning').count(), 0);
      assert.doesNotMatch(await editor.innerText(), /построчн|record-level|прежних прав|earlier access|CMDBDYNAMIC_/iu);
    });
  });

  test(`Refresh tooltip keeps access scope but hides lookup counters for report, table and view (${locale})`, async () => {
    const ru = locale === 'ru';
    const cache = { enabled: true, status: 'hit', resultStatus: 'hit', configuredScopeMode: 'permissionOnly',
      scope: 'per-user', reason: 'explicit_user_scope', lookupChecks: 2, lookupConfirmed: 2,
      dependencies: { classes: 3, domains: 0, lookups: 2, extra: 'not_for_display' } };
    const report = { ...ordinary, presentation: { lookupDisplay: { value: 'fullPath' } } };
    await withViewer({ kind: 'dynamic', locale, viewport: { width: 390, height: 840 }, respond: ({ query }) => {
      if (!query) return shellPayload({ kind: 'dynamic', pageSize: 1 }, [report, all], { cache });
      return rowPage(query, ['Lookup ' + query.offset], { total: 2, viewId: 'index', pageCache: {
        status: query.offset ? 'view' : 'built', scope: 'per-user',
        ...(query.offset ? { lookupChecks: 5, lookupConfirmed: 5 } : {}),
        reason: 'explicit_user_scope', dependencies: { classes: 4, domains: 1, lookups: 5 }
      } });
    } }, async (page, calls) => {
      const refresh = page.locator('[data-action="runtime-refresh"]');
      const tooltip = page.locator('[data-runtime-cache-tooltip]');
      const pages = tooltip.locator('[data-runtime-table-cache-status]');
      for (const offset of [0, 1]) {
        if (offset) {
          await page.keyboard.press('Escape');
          await action(page, 'rows-next').click();
        }
        await page.getByText('Lookup ' + offset, { exact: true }).waitFor();
        const baseline = calls.length;
        await refresh.focus();
        await assertVisibleInWidth(tooltip, 390);
        const text = await tooltip.innerText();
        const details = await pages.innerText();
        assert.equal(text.split(ru ? 'Настройка шаблона: Только проверка прав' : 'Template setting: Permission checks only').length, 2);
        assert.match(text, ru ? /Кэш готового результата: Персональный кэш/ : /Report result cache: Personal cache/);
        assert.doesNotMatch(text, /Зависимости:|Dependencies:|Доступ к справочникам подтвержден|Lookup access confirmed|\d/);
        assert.match(details, ru ? /Кэш явно ограничен текущим пользователем/ :
          /The cache is explicitly restricted to the current user/);
        if (offset) {
          assert.match(details, ru ? /Из подготовленной таблицы/ : /From the prepared table/);
        } else assert.match(details, ru ? /Персональный кэш/ : /Personal cache/);
        assert.doesNotMatch(details, /Общий кэш|Shared cache/);
        assert.doesNotMatch(text, /permissionOnly|privateUser|explicit_user_scope|not_for_display|fullPath/);
        assert.equal(calls.length, baseline);
      }
    });
  });

  test(`Refresh tooltip distinguishes page reads from preparation and preserves the result lifetime (${locale})`, async () => {
    const ru = locale === 'ru';
    const now = Date.now();
    const tableCache = { createdAt: new Date(now - 3600000).toISOString(), expiresAt: new Date(now + 7200000).toISOString() };
    const sources = { sourceStatusByKind: { cards: 'hit', relations: 'bypass' }, sourceReason: 'capacity_entries',
      sourceLimit: { observed: 72, limit: 71 } };
    await withViewer({ kind: 'dynamic', locale, fixedTime: now, viewport: { width: 390, height: 840 }, respond: ({ query }) => {
      if (!query) return shellPayload({ kind: 'dynamic', pageSize: 1 }, [all], {
        cache: { enabled: true, status: 'read', resultScopeReason: 'paged_viewer' } });
      return rowPage(query, ['Prepared ' + query.offset], { total: 2, viewId: 'index', tableCache,
        pageCache: { ...sources, scope: 'endpoint', reason: sources.sourceReason,
          ...(query.offset ? { status: 'view', resultStatus: 'built', sourceStatus: 'not_read' } :
            { status: 'built', sourceStatus: 'mixed' }) } });
    } }, async (page) => {
      for (const offset of [0, 1]) {
        if (offset) await action(page, 'rows-next').click();
        await page.getByText('Prepared ' + offset, { exact: true }).waitFor();
        await page.locator('[data-action="runtime-refresh"]').focus();
        await assertVisibleInWidth(page.getByRole('tooltip'), 390);
        const text = await page.locator('[data-runtime-table-cache-status]').innerText();
        assert.equal(text.includes(ru ? 'повторно не читались' : 'were not read again'), Boolean(offset));
        if (offset) assert.match(text, ru ? /Из подготовленной таблицы.*При подготовке таблицы: Результат сформирован заново.*Источники при подготовке/ :
          /From the prepared table.*When preparing the table: The result was generated again.*Sources used to prepare/);
        assert.match(text, ru ? /сохранён в кэше.*Карточки: из кэша.*Связи: без кэша.*Фактически: 72.*Лимит: 71/ :
          /saved to the cache.*Cards: loaded from cache.*Relations: cache bypassed.*Actual: 72.*Limit: 71/);
        assert.doesNotMatch(text, /не сохранён|not saved|capacity_entries/);
        assert.match(await page.locator('[data-runtime-table-cache-timing]').innerText(),
          ru ? /закэшированы 1.*истекает через 2/ : /cached 1.*expires in 2/);
        await page.keyboard.press('Escape');
      }
    });
  });

  test(`Refresh tooltip keeps the original cache hit and expiry when paging a warm table (${locale})`, async () => {
    const ru = locale === 'ru';
    const now = Date.now();
    const tableCache = { createdAt: new Date(now - 3600000).toISOString(), expiresAt: new Date(now + 7200000).toISOString() };
    await withViewer({ kind: 'dynamic', locale, fixedTime: now, viewport: { width: 390, height: 840 }, respond: ({ query }) => {
      if (!query) return shellPayload({ kind: 'dynamic', pageSize: 1 }, [all], {
        cache: { enabled: true, status: 'read', resultScopeReason: 'paged_viewer' } });
      return rowPage(query, ['Warm ' + query.offset], { total: 2, viewId: 'cached', tableCache,
        pageCache: { scope: 'per-user', sourceStatus: 'not_read',
          ...(query.offset ? { status: 'view', resultStatus: 'hit' } : { status: 'hit' }) } });
    } }, async (page, calls) => {
      await page.getByText('Warm 0', { exact: true }).waitFor();
      await action(page, 'rows-next').click();
      await page.getByText('Warm 1', { exact: true }).waitFor();
      assert.equal(calls.at(-1).query.viewId, 'cached');
      await page.locator('[data-action="runtime-refresh"]').focus();
      await assertVisibleInWidth(page.getByRole('tooltip'), 390);
      const text = await page.locator('[data-runtime-table-cache-status]').innerText();
      assert.match(text, ru ? /Из подготовленной таблицы.*При подготовке таблицы: Загружено из кэша.*Персональный кэш/ :
        /From the prepared table.*When preparing the table: Loaded from cache.*Personal cache/);
      assert.doesNotMatch(text, /сохранён|сформирован|saved|generated/);
      assert.equal(text.split(ru ? 'повторно не читались' : 'were not read again').length, 2);
      assert.match(await page.locator('[data-runtime-table-cache-timing]').innerText(),
        ru ? /закэшированы 1.*истекает через 2/ : /cached 1.*expires in 2/);
    });
  });

  test(`Refresh tooltip distinguishes optional source verification failures without showing aliases (${locale})`, async () => {
    const ru = locale === 'ru';
    const cases = {
      Budget: { issue: 'verification_budget', requiredCalls: 3, remainingCalls: 0, stepLabel: 'Inventory', stepAlias: 'hiddenAlias' },
      Changed: { issue: 'source_changed', stepAlias: 'hiddenAlias', stepLabel: 'hiddenAlias' },
      Failed: { issue: 'probe_failed', stepAlias: 'hiddenAlias' }
    };
    const tables = Object.keys(cases).map((name) => table(name, 'all'));
    await withViewer({ kind: 'dynamic', locale, respond: ({ query }) => {
      if (!query) return shellPayload({ kind: 'dynamic' }, tables, {
        cache: { enabled: true, status: 'read', resultScopeReason: 'paged_viewer' } });
      return rowPage(query, ['Row ' + query.table], { pageCache: { status: 'bypass', reason: 'incomplete_source',
        sourceStatus: 'bypass', sourceReason: 'incomplete_source', sourceDetail: cases[query.table] } });
    } }, async (page) => {
      for (const item of tables) await page.getByText('Row ' + item.name, { exact: true }).waitFor();
      await page.locator('[data-action="runtime-refresh"]').focus();
      const status = page.locator('[data-runtime-table-cache-status]');
      await assertVisibleInWidth(status, 1280);
      const text = await status.innerText();
      assert.match(text, ru ? /Budget: .*не хватает доступных REST-запросов.*Шаг: Inventory.*Требуется REST-запросов: 3.*Осталось REST-запросов: 0/ :
        /Budget: .*Not enough REST calls.*Step: Inventory.*REST calls required: 3.*REST calls remaining: 0/);
      assert.match(text, ru ? /Changed: .*Данные источника изменились/ : /Changed: .*source data changed/);
      assert.match(text, ru ? /Failed: .*Не удалось проверить источник/ : /Failed: .*source check failed/);
      assert.doesNotMatch(text, /hiddenAlias|verification_budget|source_changed|probe_failed|Источник прочитан не полностью|Incomplete source data/);
      assert.equal(await page.locator('[data-runtime-table-cache-timing]').textContent(), '');
    });
  });

  for (const [initial, refreshed] of [['known', 'unknown'], ['unknown', 'known']]) {
    test(`Refresh tooltip keeps ${initial} source details across pages and switches to ${refreshed} on refresh (${locale})`, async () => {
      const ru = locale === 'ru';
      const details = {
        known: { issue: 'total_missing', stepLabel: 'Inventory', className: 'Asset', domain: 'AssetSite', direction: 'direct',
          requested: 50, received: 11, total: null, matched: 0, pages: 2, probes: 1, extra: 'not_for_display' },
        unknown: { issue: 'unknown_issue', stepLabel: 'not_for_display' }
      };
      await withViewer({ kind: 'dynamic', locale, respond: ({ query, refreshId }) => {
        if (!query) return shellPayload({ kind: 'dynamic', pageSize: 1 }, [all], {
          cache: { enabled: true, status: refreshId ? 'refresh' : 'read', resultScopeReason: 'paged_viewer' } });
        const viewId = query.viewId || (refreshId ? refreshed : initial);
        return rowPage(query, [viewId + ' ' + query.offset], { total: 2, viewId, pageCache: {
          reason: 'incomplete_source', sourceReason: 'incomplete_source', sourceDetail: details[viewId],
          ...(query.viewId ? { status: 'view', resultStatus: 'bypass', sourceStatus: 'not_read' } :
            { status: 'bypass', sourceStatus: 'bypass' }) } });
      } }, async (page, calls) => {
        const status = page.locator('[data-runtime-table-cache-status]');
        const refresh = page.locator('[data-action="runtime-refresh"]');
        const checkTooltip = async (viewId, offset) => {
          await page.getByRole('cell', { name: viewId + ' ' + offset, exact: true }).waitFor();
          if (offset) assert.equal(calls.at(-1).query.viewId, viewId);
          await refresh.focus();
          await assertVisibleInWidth(status, 1280);
          const text = await status.innerText();
          assert.equal(text.includes(ru ? 'повторно не читались' : 'were not read again'), Boolean(offset));
          const fallback = ru ? /Источник прочитан не полностью/ : /Incomplete source data/;
          if (viewId === 'unknown') {
            assert.match(text, fallback);
            assert.doesNotMatch(text, /Inventory|Asset|не передал общее количество|did not return the total count/);
          } else {
            assert.doesNotMatch(text, fallback);
            assert.match(text, ru ? /не передал общее количество.*Шаг: Inventory.*Класс: Asset.*Домен: AssetSite/ :
              /did not return the total count.*Step: Inventory.*Class: Asset.*Domain: AssetSite/);
            assert.match(text, ru ? /Направление: direct/ : /Direction: direct/);
            assert.match(text, ru ? /Запрошено: 50.*Получено: 11.*Всего: неизвестно.*Совпадений: 0.*Страниц: 2.*Проверок: 1/ :
              /Requested: 50.*Received: 11.*Total: unknown.*Matched: 0.*Pages: 2.*Checks: 1/);
          }
          assert.doesNotMatch(text, /unknown_issue|total_missing|incomplete_source|not_for_display|null/);
          assert.equal(await page.locator('[data-runtime-table-cache-timing]').textContent(), '');
          await page.keyboard.press('Escape');
        };
        await checkTooltip(initial, 0);
        await action(page, 'rows-next').click();
        await checkTooltip(initial, 1);
        await refresh.press('Enter');
        await checkTooltip(refreshed, 0);
      });
    });
  }

  test(`Refresh tooltip separates a source quota refusal from a stored result (${locale})`, async () => {
    await withViewer({ kind: 'dynamic', locale, respond: ({ query }) => {
      if (!query) return shellPayload({ kind: 'dynamic', pageSize: 1 }, [all], {
        cache: { enabled: true, status: 'read', resultScopeReason: 'paged_viewer' } });
      return rowPage(query, ['Quota record'], { total: 1, pageCache: { status: 'built', scope: 'endpoint',
        sourceStatus: 'bypass', sourceReason: 'entry_too_large', sourceLimit: {
          limitName: 'maxEntryMiB', unit: 'bytes', observed: 2097152, limit: 1048576 } } });
    } }, async (page) => {
      await page.getByText('Quota record', { exact: true }).waitFor();
      await page.locator('[data-action="runtime-refresh"]').focus();
      const tooltip = page.locator('[data-runtime-cache-tooltip]');
      await tooltip.waitFor({ state: 'visible' });
      const text = await tooltip.innerText();
      assert.match(text, locale === 'ru' ? /Результат сформирован заново и сохранён в кэше.*Общий кэш/ :
        /The result was generated again and saved to the cache.*Shared cache/);
      assert.match(text, locale === 'ru' ? /Исходные данные.*Фактически: 2 МиБ.*Лимит: 1 МиБ/ :
        /Source data.*Actual: 2 MiB.*Limit: 1 MiB/);
      assert.doesNotMatch(text, /entry_too_large|maxEntryMiB|Designer/i);
    });
  });

  test(`Refresh tooltip shows the diagram cache lifetime only for stored results (${locale})`, async () => {
    const ru = locale === 'ru';
    const now = Date.now();
    const cache = {
      enabled: true, status: 'hit', scope: 'endpoint', generatedAt: new Date(now - 7200000).toISOString(),
      expiresAt: new Date(now + 3600000).toISOString(), key: 'internal_key', backend: 'redis',
      sourceStatus: 'bypass', sourceReason: 'redis_unavailable', sourceExpiresAt: new Date(now + 86400000).toISOString()
    };
    await withViewer({ kind: 'dynamic', locale, fixedTime: now, viewport: { width: 390, height: 640 },
      respond: () => shellPayload(undefined, [], { cache, result: { outputMode: 'diagrams', diagrams: [diagram] } })
    }, async (page, calls) => {
      const tooltip = page.getByRole('tooltip');
      async function inspect() {
        await assertVisibleInWidth(page.locator('[data-result-diagram]'), 390);
        const before = calls.length;
        await page.locator('[data-action="runtime-refresh"]').focus();
        await assertVisibleInWidth(tooltip, 390);
        const bounds = await tooltip.boundingBox();
        assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= 640);
        const text = await tooltip.innerText();
        assert.doesNotMatch(text, /internal_key|redis_unavailable|L[12]|Designer|sourceStatus|resultStatus/);
        assert.equal(calls.length, before);
        return text;
      }
      const hit = await inspect();
      assert.match(hit, ru ? /Диаграмма: Загружено из кэша.*Общий кэш/s : /Diagram: Loaded from cache.*Shared cache/s);
      assert.match(hit, ru ? /Данные закэшированы 2.*назад.*Кэш истекает через 1/s : /Data cached 2.*ago.*Cache expires in 1/s);
      assert.doesNotMatch(hit, /redis|источник|source/i);
      Object.assign(cache, { status: 'refresh', resultStatus: 'bypass', sourceReason: 'entry_too_large',
        sourceLimit: { limitName: 'maxEntryMiB', unit: 'bytes', observed: 2097152, limit: 1048576 } });
      for (const reason of ['redis_unavailable', 'unavailable', 'internal_failure']) {
        cache.reason = reason;
        await page.reload();
        const text = await inspect();
        assert.match(text, ru ? /Диаграмма: Результат не сохранён в кэше/ : /Diagram: The result was not saved to the cache/);
        if (reason === 'redis_unavailable') assert.match(text, ru ? /Redis недоступен\. Данные получены заново/ :
          /Redis is unavailable\. The data was fetched again/);
        else {
          assert.match(text, ru ? /неизвестная ошибка/ : /unknown error/);
          assert.doesNotMatch(text, /Redis/i);
        }
        assert.doesNotMatch(text, /internal_failure|Общий кэш|Shared cache|истекает|expires|назад|ago/);
        assert.match(text, ru ? /Исходные данные.*2 МиБ.*1 МиБ/ : /Source data.*2 MiB.*1 MiB/);
        assert.doesNotMatch(text, /entry_too_large|maxEntryMiB/i);
      }
    });
  });

  test(`Refresh tooltip explains only the applicable refusal limit for reports and pages (${locale})`, async () => {
    const ru = locale === 'ru';
    const admin = ru ? 'Для изменения ограничения обратитесь к администратору.' : 'Contact your administrator to change this limit.';
    const createdAt = '2026-01-01T00:00:00Z';
    const expiresAt = '2026-01-01T00:20:00Z';
    const cache = { enabled: true, status: 'refresh', resultStatus: 'bypass', reason: 'result_too_large',
      generatedAt: createdAt, expiresAt, sourceCreatedAt: createdAt, sourceExpiresAt: expiresAt,
      resultLimit: { limitName: 'maxResultMiB', unit: 'bytes', observed: 2097152, limit: 1048576 },
      sourceReason: 'capacity_entries', sourceLimit: { limitName: 'maxEntries', unit: 'entries', observed: 345, limit: 344 } };
    const cases = {
      Sources: { reason: 'source_reference_limit', sourceLimit: { limitName: 'maxDependencies', unit: 'entries', observed: 75, limit: 74 } },
      Versions: { reason: 'version_capacity', sourceLimit: { limitName: 'maxVersions', unit: 'versions', limit: 81 } },
      Size: { reason: 'result_too_large', resultLimit: { ...cache.resultLimit, observed: 1048577 } },
      Entries: { reason: 'capacity_entries', sourceLimit: { observed: 'internal', limit: -15 } }
    };
    const tables = Object.keys(cases).map((name) => table(name, 'all'));
    await withViewer({ kind: 'dynamic', locale, respond: ({ query }) => {
      if (!query) return shellPayload({ kind: 'dynamic' }, [], { cache, result: { tables: [ordinary, ...tables] } });
      return rowPage(query, ['Row ' + query.table], { tableCache: { createdAt, expiresAt },
        pageCache: { status: 'bypass', scope: 'endpoint', ...cases[query.table] } });
    } }, async (page) => {
      for (const item of tables) await page.getByText('Row ' + item.name, { exact: true }).waitFor();
      await page.locator('[data-action="runtime-refresh"]').focus();
      const tooltip = page.locator('[data-runtime-cache-tooltip]');
      await assertVisibleInWidth(tooltip, 1280);
      const text = await tooltip.innerText();
      assert.match(text, ru ? /Отчёт: Результат не сохранён в кэше/ : /Report: The result was not saved to the cache/);
      assert.match(text, ru ? /Превышен размер готового результата\. Фактически: 2 МиБ\. Лимит: 1 МиБ/ :
        /The prepared result is larger than its cache limit\. Actual: 2 MiB\. Limit: 1 MiB/);
      assert.match(text, ru ? /Sources: .*число источников.*Фактически: 75\. Лимит: 74/ : /Sources: .*too many data sources.*Actual: 75\. Limit: 74/);
      assert.match(text, ru ? /Versions: .*Лимит: 81/ : /Versions: .*Limit: 81/);
      assert.match(text, ru ? /Size: .*1\s048\s577 Б.*1\s048\s576 Б/ : /Size: .*1,048,577 bytes.*1,048,576 bytes/);
      assert.match(text, ru ? /Entries: .*предел количества записей/ : /Entries: .*Source entry limit reached/);
      assert.equal(text.split(admin).length - 1, 5);
      assert.doesNotMatch(text, /345|344|-15|internal|Designer|L[12]|max[A-Z]|_limit|_large|зависимост|dependencies|Общий кэш|Shared cache/i);
      assert.doesNotMatch(text, /2026|закэшированы|истекает|истёк|Data cached|expires|expired/);
      assert.equal(await tooltip.locator('[data-runtime-table-cache-timing]').textContent(), '');
    });
  });

  test(`Refresh tooltip keeps the result refusal on subsequent prepared pages (${locale})`, async () => {
    const ru = locale === 'ru';
    const cases = [
      { reason: 'result_too_large', resultLimit: { limitName: 'maxResultMiB', unit: 'bytes', observed: 2097152, limit: 1048576 },
        expected: ru ? /Превышен размер готового результата.*2 МиБ.*1 МиБ/ : /prepared result is larger.*2 MiB.*1 MiB/ },
      { reason: 'source_reference_limit', sourceLimit: { limitName: 'maxDependencies', unit: 'entries', observed: 95, limit: 94 },
        expected: ru ? /число источников.*95.*94/ : /too many data sources.*95.*94/ },
      { reason: 'version_capacity', sourceLimit: { limitName: 'maxVersions', unit: 'versions', observed: 91, limit: 90 },
        expected: ru ? /лимит сохранённых версий.*91.*90/ : /limit on saved data versions.*91.*90/ }
    ];
    let index = 0;
    await withViewer({ kind: 'dynamic', locale, respond: ({ query }) => {
      if (!query) return shellPayload({ kind: 'dynamic', pageSize: 1 }, [all], {
        cache: { enabled: true, status: 'ready', resultScopeReason: 'paged_viewer' }
      });
      const { expected, ...refusal } = cases[index];
      const pageCache = query.search ? { status: 'hit', scope: 'per-user' } : {
        ...refusal, ...(query.offset ? { status: 'view', resultStatus: 'bypass' } : { status: 'bypass' })
      };
      return rowPage(query, [query.search ? 'Recovered' : 'Row ' + query.offset], {
        total: 2, viewId: query.search ? 'another-view' : 'same-view', pageCache
      });
    } }, async (page, calls) => {
      const details = page.locator('[data-runtime-table-cache-status]');
      const refresh = page.locator('[data-action="runtime-refresh"]');
      for (; index < cases.length; index++) {
        if (index) await page.reload();
        for (const offset of [0, 1]) {
          if (offset) await action(page, 'rows-next').click();
          await page.getByText('Row ' + offset, { exact: true }).waitFor();
          if (offset) assert.equal(calls.at(-1).query.viewId, 'same-view');
          await refresh.focus();
          await assertVisibleInWidth(details, 1280);
          const text = await details.innerText();
          if (offset) assert.match(text, ru ? /Из подготовленной таблицы/ : /From the prepared table/);
          assert.match(text, ru ? /Результат не сохранён в кэше/ : /The result was not saved to the cache/);
          assert.match(text, cases[index].expected);
          assert.match(text, ru ? /Для изменения ограничения обратитесь к администратору/ : /Contact your administrator/);
          assert.doesNotMatch(text, /max[A-Z]|_limit|_capacity|_large|Загружено из кэша|Loaded from cache/);
          assert.equal(await page.locator('[data-runtime-table-cache-timing]').textContent(), '');
          await page.keyboard.press('Escape');
        }
        await page.locator('[data-large-row-search]').fill('recovered');
        await page.getByText('Recovered', { exact: true }).waitFor();
        await refresh.focus();
        assert.match(await details.innerText(), ru ? /Загружено из кэша.*Персональный кэш/ : /Loaded from cache.*Personal cache/);
        assert.doesNotMatch(await details.innerText(), /администратор|administrator|\d/);
      }
    });
  });

  test(`Refresh tooltip localizes lookup bypass reasons without stale cache evidence (${locale})`, async () => {
    const ru = locale === 'ru';
    const cache = { enabled: true, status: 'refresh', resultStatus: 'bypass', configuredScopeMode: 'visibilityHash',
      reason: 'lookup_access_unconfirmed', dependencies: { classes: 1, domains: 0, lookups: 1 }, lookupChecks: 2, lookupConfirmed: 1 };
    await withViewer({ kind: 'dynamic', locale, respond: ({ query }) => {
      if (!query) return shellPayload({ kind: 'dynamic', pageSize: 1 }, [ordinary, all], { cache });
      return rowPage(query, ['Record ' + query.offset], { total: 2, viewId: 'index', pageCache: {
        status: query.offset ? 'view' : 'bypass', reason: 'lookup_incomplete',
        dependencies: { classes: 1, domains: 0, lookups: 1 }, lookupChecks: 1, lookupConfirmed: 1
      } });
    } }, async (page) => {
      const refresh = page.locator('[data-action="runtime-refresh"]');
      const tooltip = page.locator('[data-runtime-cache-tooltip]');
      const pages = tooltip.locator('[data-runtime-table-cache-status]');
      await page.getByText('Record 0', { exact: true }).waitFor();
      await refresh.focus();
      await tooltip.waitFor({ state: 'visible' });
      const text = await tooltip.innerText();
      assert.match(text, ru ? /Почему: Не удалось подтвердить доступ к цепочке справочников/ :
        /Why: Could not verify access to the lookup chain/);
      assert.match(await pages.innerText(), ru ? /Результат не сохранён в кэше.*Иерархия справочника неполная/ :
        /The result was not saved to the cache.*The lookup hierarchy is incomplete/);
      const misleading = /Общий кэш|Shared cache|Проверено:|Verified:|Зависимости:|Dependencies:|Доступ к справочникам подтвержден|Lookup access confirmed|lookup_/;
      assert.doesNotMatch(text, misleading);
      await page.keyboard.press('Escape');
      await action(page, 'rows-next').click();
      await page.getByText('Record 1', { exact: true }).waitFor();
      await refresh.focus();
      const next = await pages.innerText();
      assert.match(next, ru ? /Из подготовленной таблицы.*Иерархия справочника неполная/ :
        /From the prepared table.*The lookup hierarchy is incomplete/);
      assert.doesNotMatch(next, misleading);
    });
  });

  test(`Refresh tooltip never infers successful probes from a lookup count or a supplied path (${locale})`, async () => {
    const ru = locale === 'ru';
    const dependencies = { classes: 2, domains: 1, lookups: 2 };
    const scenarios = [
      { status: 'hit', scope: 'per-user', reason: 'lookup_policy_disabled' },
      { status: 'miss', resultStatus: 'built', scope: 'endpoint', dependencies, lookupChecks: 0, lookupConfirmed: 0 },
      { status: 'hit', scope: 'endpoint', dependencies, lookupChecks: 1.5, lookupConfirmed: 1.5 },
      { status: 'hit', scope: 'endpoint', dependencies, lookupChecks: 2, lookupConfirmed: '2' },
      { status: 'refresh', resultStatus: 'bypass', reason: 'size', dependencies, lookupChecks: 2, lookupConfirmed: 2 },
      { status: 'bypass', resultStatus: 'bypass', reason: 'lookup_supplied_unverified', dependencies, lookupChecks: 1, lookupConfirmed: 1 }
    ];
    let index = 0;
    await withViewer({ kind: 'dynamic', locale, respond: () => shellPayload(undefined, [ordinary], {
      cache: { enabled: true, configuredScopeMode: 'visibilityHash', ...scenarios[index] }
    }) }, async (page) => {
      const tooltip = page.locator('[data-runtime-cache-tooltip]');
      for (; index < scenarios.length; index++) {
        if (index) await page.reload();
        await page.locator('[data-action="runtime-refresh"]').focus();
        await assertVisibleInWidth(tooltip, 1280);
        const text = await tooltip.innerText();
        assert.doesNotMatch(text, /Доступ к справочникам подтвержден|Lookup access confirmed|lookup_|visibilityHash/);
        if (!index) {
          assert.match(text, ru ? /Персональный кэш/ : /Personal cache/);
          assert.match(text, ru ? /Проверка по классам отключена/ : /Class-based checks are disabled/);
        } else if (scenarios[index].reason === 'lookup_supplied_unverified') {
          assert.ok(text.includes(ru ? 'Источник передал готовый путь без подтверждённой цепочки справочников. Результат не кэшируется.' :
            'The source supplied a full path without a verified lookup chain. The result is not cached.'));
          assert.doesNotMatch(text, /Зависимости:|Dependencies:/);
        } else if (scenarios[index].scope === 'endpoint') {
          assert.match(text, ru ? /Общий кэш/ : /Shared cache/);
          assert.doesNotMatch(text, /Зависимости:|Dependencies:/);
        }
      }
    });
  });

  test(`Refresh tooltip separates source decisions from result lifetime (${locale})`, async () => {
    const now = Date.now();
    const hours = (count) => new Date(now + count * 3600000).toISOString();
    const ru = locale === 'ru';
    const cache = { enabled: true, status: 'refresh', resultStatus: 'built', rows: 4, bytes: 312,
      configuredScopeMode: 'permissionOnly', scope: 'endpoint', key: 'internal_key', backend: 'internal_storage',
      missReason: 'version_unconfirmed', sourcesEvicted: 134,
      generatedAt: hours(-1), expiresAt: hours(4), sourceStatus: 'mixed', sourceReason: 'row_budget',
      sourceCreatedAt: hours(-3), sourceExpiresAt: hours(1) };
    await withViewer({ kind: 'dynamic', locale, fixedTime: now, viewport: { width: 390, height: 840 }, respond: ({ query: q }) => {
      if (!q) return shellPayload({ kind: 'dynamic', pageSize: 1 }, [ordinary, all], { cache });
      return rowPage(q, ['Table row ' + q.offset], {
        total: 2, viewId: 'index', tableCache: { createdAt: hours(-1), expiresAt: hours(3) },
        pageCache: q.offset ? { status: 'view', scope: 'endpoint', sourceStatus: 'not_read', rows: 0, bytes: 0 } :
          { status: 'built', scope: 'per-user', rows: 27, bytes: 8192, sourceStatus: 'hit',
            sourceCreatedAt: hours(-5), sourceExpiresAt: hours(2) }
      });
    } }, async (page, calls) => {
      await page.getByText('Table row 0', { exact: true }).waitFor();
      const refresh = page.locator('[data-action="runtime-refresh"]');
      const tooltip = page.locator('[data-runtime-cache-tooltip]');
      const pages = tooltip.locator('[data-runtime-table-cache-status]');
      const baseline = calls.length;
      await refresh.focus();
      await assertVisibleInWidth(tooltip, 390);
      const bounds = await tooltip.boundingBox();
      assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= 840);
      const text = await tooltip.innerText();
      assert.match(text, ru ? /Кэш готового результата: Общий кэш/u : /Report result cache: Shared cache/u);
      assert.match(text, ru ? /Таблицы и диаграммы: Результат сформирован заново и сохранён в кэше/u :
        /Tables and diagrams: The result was generated again and saved to the cache/u);
      assert.doesNotMatch(text, /Строк:|Rows:|Байт:|Bytes:|134|312|internal_|верси|version|вытеснен|evict|лимит|limit/i);
      assert.match(text, ru ? /Место в кэше освобождено автоматически/ : /Cache space was freed automatically/);
      const expires = (n) => new RegExp((ru ? 'Кэш истекает через ' : 'Cache expires in ') + n);
      const age = (n) => new RegExp((ru ? 'Данные закэшированы ' : 'Data cached ') + n);
      assert.match(await tooltip.locator('[data-runtime-cache-live-age]').innerText(), age(1));
      assert.match(await tooltip.locator('[data-runtime-cache-live-expires]').innerText(), expires(4));
      const timing = tooltip.locator('[data-runtime-table-cache-timing]');
      assert.match(await timing.innerText(), expires(3));
      assert.match(await timing.innerText(), age(1));
      const status = await pages.innerText();
      assert.match(status, ru ? /Таблица: Результат сформирован заново.*Персональный кэш/u :
        /Table: The result was generated again and saved to the cache.*Personal cache/u);
      assert.match(status, ru ? /Исходные данные получены из кэша/ : /Source data loaded from cache/);
      assert.doesNotMatch(status, /\d/u);
      assert.doesNotMatch(text, /per-user|endpoint|mixed|row_budget|permissionOnly/);
      await page.clock.setFixedTime(new Date(hours(1)));
      await timing.filter({ hasText: expires(2) }).waitFor();
      assert.match(await timing.innerText(), age(2));
      assert.match(await tooltip.locator('[data-runtime-cache-live-age]').innerText(), age(2));
      assert.match(await tooltip.locator('[data-runtime-cache-live-expires]').innerText(), expires(3));
      assert.equal(calls.length, baseline);
      await page.keyboard.press('Escape');
      await action(page, 'rows-next').click();
      await page.getByText('Table row 1', { exact: true }).waitFor();
      await refresh.focus();
      assert.match(await pages.innerText(), ru ? /Из подготовленной таблицы.*Общий кэш/u : /From the prepared table.*Shared cache/u);
      assert.doesNotMatch(await pages.innerText(), /\d|Персональный кэш|Personal cache/u);
    });
  });

  test(`Refresh tooltip explains the result access issue separately from sources and clears it on success (${locale})`, async () => {
    const ru = locale === 'ru';
    const accessIssue = { mode: 'permissionOnly', kind: 'attribute', className: 'Asset', field: 'Site_Code',
      issue: 'missing_read', value: 'not_for_display' };
    await withViewer({ kind: 'dynamic', locale, respond: ({ params }) => {
      const refreshed = params.refresh === '1';
      return shellPayload(undefined, [{ ...ordinary, rows: [{ value: refreshed ? 'New row' : 'Initial row' }] }], {
        cache: { enabled: true, configuredScopeMode: 'permissionOnly', status: 'refresh', accessIssue,
          reason: 'metadata_permission_unconfirmed', resultStatus: refreshed ? 'built' : 'bypass',
          sourceStatus: refreshed ? 'hit' : 'bypass', ...(!refreshed && { sourceReason: 'access' }) }
      });
    } }, async (page) => {
      const refresh = page.locator('[data-action="runtime-refresh"]');
      const tooltip = page.locator('[data-runtime-cache-tooltip]');
      await refresh.focus();
      await assertVisibleInWidth(tooltip, 1280);
      const text = await tooltip.innerText();
      assert.equal(text.split(ru ? 'Только проверка прав' : 'Permission checks only').length, 2);
      assert.match(text, ru ? /Почему: Атрибут Asset\.Site_Code: CMDBuild не подтвердил право на чтение/ :
        /Why: Attribute Asset\.Site_Code: CMDBuild did not confirm read access/);
      assert.match(text, ru ? /Результат не сохранён в кэше/ : /The result was not saved to the cache/);
      assert.doesNotMatch(text, /метаданным классов|class metadata|not_for_display|permissionOnly|missing_read|_can_read|Источники отчёта|Report sources/);
      await refresh.press('Enter');
      await page.getByText('New row', { exact: true }).waitFor();
      await refresh.focus();
      const updated = await tooltip.innerText();
      assert.match(updated, ru ? /сформирован заново и сохранён в кэше/ : /generated again and saved to the cache/);
      assert.doesNotMatch(updated, /Почему:|Why:|Site_Code|_can_read/);
    });
  });

  test(`Refresh tooltip explains a missing domain sample and clears it after verification (${locale})`, async () => {
    const ru = locale === 'ru';
    await withViewer({ kind: 'dynamic', locale, viewport: { width: 390, height: 840 }, respond: ({ params }) => {
      const refreshed = params.refresh === '1';
      return shellPayload(undefined, [{ ...ordinary, rows: [{ value: refreshed ? 'Verified row' : 'Fresh row' }] }], {
        cache: { enabled: true, configuredScopeMode: 'permissionOnly', status: refreshed ? 'refresh' : 'bypass',
          resultStatus: refreshed ? 'built' : 'bypass', ...(!refreshed && { reason: 'metadata_permission_unconfirmed',
            accessIssue: { mode: 'permissionOnly', kind: 'domain', domain: 'Owns', issue: 'domain_sample_missing' } }) }
      });
    } }, async (page) => {
      const refresh = page.locator('[data-action="runtime-refresh"]');
      const tooltip = page.locator('[data-runtime-cache-tooltip]');
      await refresh.focus();
      await assertVisibleInWidth(tooltip, 390);
      const text = await tooltip.innerText();
      assert.match(text, ru ? /Домен Owns: Пока нет контрольной связи.*при следующем запуске/ :
        /Domain Owns: No relation is available yet.*the next run/);
      assert.doesNotMatch(text, /_can_read|domain_sample_missing/);
      await refresh.press('Enter');
      await page.getByText('Verified row', { exact: true }).waitFor();
      await refresh.focus();
      assert.doesNotMatch(await tooltip.innerText(), /Owns|_can_read/);
    });
  });

  test(`Refresh tooltip switches access issues from options to rows and clears them on the next page (${locale})`, async () => {
    const ru = locale === 'ru';
    const failure = { status: 'bypass', reason: 'metadata_permission_unconfirmed', sourceStatus: 'hit' };
    await withViewer({ kind: 'dynamic', locale, viewport: { width: 390, height: 840 }, respond: ({ query }) => {
      if (!query) return shellPayload({ kind: 'dynamic', pageSize: 1 }, [keyed], {
        cache: { enabled: true, status: 'ready', resultScopeReason: 'paged_viewer' }
      });
      if (query.op === 'options') return { items: [{ key: 'one', label: 'First' }], total: 1, offset: 0, limit: 10,
        pageCache: { ...failure, accessIssue: { mode: 'visibilityHash', kind: 'class', className: 'Site', issue: 'missing_active' } } };
      return rowPage(query, ['Record ' + query.offset], { viewId: 'view', total: 2, pageCache: query.offset ?
        { status: 'view', sourceStatus: 'not_read' } : { ...failure,
          accessIssue: { mode: 'privateUser', kind: 'domain', domain: 'AssetSite', issue: 'invalid_read' } } });
    } }, async (page) => {
      const refresh = page.locator('[data-action="runtime-refresh"]');
      const evidence = page.locator('[data-runtime-table-cache-status]');
      await action(page, 'picker').click();
      await action(page, 'option').waitFor();
      await page.keyboard.press('Escape');
      await refresh.focus();
      await assertVisibleInWidth(evidence, 390);
      const options = await evidence.innerText();
      assert.match(options, ru ? /Варианты: Результат не сохранён в кэше.*Проверка видимости полей.*Класс Site: CMDBuild не подтвердил, активен/ :
        /Options: The result was not saved to the cache.*Check field visibility.*Class Site: CMDBuild did not confirm whether this item is active/);
      await page.keyboard.press('Escape');
      await action(page, 'picker').click();
      await action(page, 'option').click();
      await page.getByText('Record 0', { exact: true }).waitFor();
      await refresh.focus();
      const rows = await evidence.innerText();
      assert.match(rows, ru ? /Таблица: Результат не сохранён в кэше.*Персонально на пользователя.*Домен AssetSite: CMDBuild передал некорректные сведения о праве на чтение/ :
        /Table: The result was not saved to the cache.*Private per user.*Domain AssetSite: CMDBuild returned invalid read access information/);
      assert.doesNotMatch(rows, /Исходные данные:|Source data:|Варианты:|Options:|_can_read/);
      assert.doesNotMatch(options + rows, /метаданным классов|class metadata|visibilityHash|privateUser|missing_active|invalid_read/);
      await page.keyboard.press('Escape');
      await action(page, 'rows-next').click();
      await page.getByText('Record 1', { exact: true }).waitFor();
      await refresh.focus();
      assert.doesNotMatch(await evidence.innerText(), /CMDBuild|AssetSite|_can_read/);
    });
  });

  test(`Refresh tooltip filters access issue names and rejects unknown codes (${locale})`, async () => {
    const ru = locale === 'ru';
    const issue = { mode: 'permissionOnly', kind: 'class', issue: 'invalid_active' };
    const cases = {
      Markup: { ...issue, className: '<b>hidden</b>' },
      Oversized: { ...issue, kind: 'attribute', issue: 'invalid_permissions', className: ['hidden'], field: 'hidden'.repeat(22) },
      Path: { ...issue, kind: 'domain', domain: 'hidden.value' },
      Mode: { ...issue, mode: 'hidden' }, Kind: { ...issue, kind: 'hidden' }, Code: { ...issue, issue: 'hidden' },
      Size: { ...issue, className: 'hidden' }
    };
    const tables = Object.keys(cases).map((name) => table(name, 'all'));
    await withViewer({ kind: 'dynamic', locale, respond: ({ query }) => {
      if (!query) return shellPayload({ kind: 'dynamic' }, tables, {
        cache: { enabled: true, status: 'ready', resultScopeReason: 'paged_viewer' }
      });
      return rowPage(query, ['Row ' + query.table], { pageCache: { status: 'bypass',
        reason: query.table === 'Size' ? 'size' : 'metadata_permission_unconfirmed', accessIssue: cases[query.table] } });
    } }, async (page) => {
      for (const item of tables) await page.getByText('Row ' + item.name, { exact: true }).waitFor();
      await page.locator('[data-action="runtime-refresh"]').focus();
      const evidence = page.locator('[data-runtime-table-cache-status]');
      await assertVisibleInWidth(evidence, 1280);
      const text = await evidence.innerText();
      assert.match(text, ru ? /Класс: CMDBuild передал некорректные сведения об активности/ : /Class: CMDBuild returned an invalid activity status/);
      assert.match(text, ru ? /Атрибут: CMDBuild передал некорректные сведения о правах/ : /Attribute: CMDBuild returned invalid access information/);
      assert.match(text, ru ? /Домен: CMDBuild/ : /Domain: CMDBuild/);
      assert.match(text, ru ? /Размер результата превышает лимит кэша/ : /The result exceeds the cache size limit/);
      assert.equal(text.match(ru ? /Не удалось подтвердить доступ к метаданным классов/g :
        /Access to class metadata could not be verified/g)?.length, 3);
      assert.doesNotMatch(text, /hidden|invalid_active|invalid_permissions/);
    });
  });

  test(`Viewer explains ambiguous domain direction without a cache mode and rejects invalid modes (${locale})`, async () => {
    const issue = { kind: 'domain', domain: 'AssetSite', issue: 'domain_direction_ambiguous', sourceClass: 'Asset',
      targetClass: 'Site', stepAlias: 'internalRelation' };
    const detail = locale === 'ru' ? 'Домен AssetSite: Не удалось однозначно определить направление связи' :
      'Domain AssetSite: Could not determine the relationship direction unambiguously';
    const modes = [{}, { mode: 'unknown' }, { mode: null }, { mode: '' }];
    let index = 0;
    await withViewer({ kind: 'dynamic', locale, respond: () => {
      if (index < modes.length) return { status: 422, body: { reason: 'report_class_access_unconfirmed',
        diagnostics: { classAccess: { accessIssue: { ...issue, ...modes[index] } } } } };
      return shellPayload(undefined, [ordinary], { cache: { enabled: true, status: 'bypass', configuredScopeMode: 'permissionOnly',
        reason: 'domain_endpoints_unconfirmed', accessIssue: { ...issue, stepLabel: issue.stepAlias } } });
    } }, async (page) => {
      const alert = page.getByRole('alert');
      assert.ok((await alert.innerText()).includes(detail));
      assert.doesNotMatch(await alert.innerText(), /Режим доступа:|Access mode:|domain_direction_ambiguous|internalRelation|Шаг:|Step:/);
      while (++index < modes.length) {
        await page.reload();
        const text = await alert.innerText();
        assert.match(text, locale === 'ru' ? /Не удалось проверить классы, связанные доменом/ :
          /The classes linked by the domain could not be verified/);
        assert.doesNotMatch(text, /AssetSite|unknown|null|domain_direction_ambiguous/);
      }
      await page.reload();
      await page.locator('[data-action="runtime-refresh"]').focus();
      const tooltip = await page.locator('[data-runtime-cache-tooltip]').innerText();
      assert.ok(tooltip.includes(detail));
      assert.doesNotMatch(tooltip, /Режим доступа:|Access mode:|domain_direction_ambiguous|internalRelation|Шаг:|Step:/);
    });
  });

  test(`Viewer explains ordinary report domain failures once on load and refresh (${locale})`, async () => {
    const ru = locale === 'ru';
    const stepLabel = (ru ? 'Связанные площадки ' : 'Related sites ') + 'X'.repeat(64);
    const failure = { status: 422, body: { success: false, reason: 'report_class_access_unconfirmed',
      message: 'hidden server message', diagnostics: { classAccess: { reason: 'domain_endpoints_unconfirmed',
        accessIssue: { kind: 'domain', mode: 'permissionOnly', issue: 'domain_direction_mismatch',
          domain: 'AssetSite', sourceClass: 'Asset', targetClass: 'Site', stepAlias: 'findSite', stepLabel } } } } };
    let failed = true;
    await withViewer({ kind: 'dynamic', locale, respond: ({ params }) => {
      if (params.refresh === '1') return failure;
      if (failed) return { ...failure, headers: { 'X-Request-ID': 'ordinary-request' } };
      return shellPayload(undefined, [ordinary], { cache: { enabled: true, status: 'ready' } });
    } }, async (page, calls) => {
      const alert = page.getByRole('alert');
      async function checkFailure(id) {
        await assertVisibleInWidth(alert, 1280);
        const text = await alert.innerText();
        assert.match(text, ru ? /Домен AssetSite: Направление связи/ : /Domain AssetSite: The relationship direction/);
        assert.match(text, ru ? /Исходный класс: Asset.*Целевой класс: Site.*Шаг: Связанные площадки/ :
          /Source class: Asset.*Target class: Site.*Step: Related sites/);
        assert.ok(text.includes(stepLabel));
        assert.equal(text.split(id).length, 2, text);
        assert.doesNotMatch(text, /hidden|domain_|permissionOnly|findSite/);
        await page.setViewportSize({ width: 390, height: 840 });
        await assertVisibleInWidth(alert, 390);
        assert.ok(await alert.evaluate((node) => node.scrollWidth <= node.clientWidth));
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        await page.setViewportSize({ width: 1280, height: 900 });
      }
      await checkFailure('ordinary-request');
      assert.match(await alert.innerText(), ru ? /Идентификатор запроса: ordinary-request/ : /Request ID: ordinary-request/);
      failed = false;
      await page.reload();
      const row = page.getByText('Ordinary row', { exact: true });
      await row.waitFor();
      await page.locator('[data-action="runtime-refresh"]').click();
      await alert.waitFor();
      const refresh = calls.find(({ params }) => params.refresh === '1');
      assert.equal(refresh.requestId, refresh.refreshId);
      await checkFailure(refresh.requestId);
      assert.equal(await row.isVisible(), true);
      assert.equal(calls.some(({ query }) => query), false);
    });
  });

  test(`Viewer explains domain endpoint failures on page load and retry without stale cache details (${locale})`, async () => {
    const ru = locale === 'ru';
    const issues = [
      ['domain_root_missing', ru ? /корневой класс/i : /root class/i],
      ['domain_target_missing', ru ? /целевой класс не найден/i : /target class was not found/i],
      ['domain_inheritance_unconfirmed', ru ? /наследование классов/i : /class inheritance/i],
      ['domain_endpoint_disabled', ru ? /класс отключён/i : /class is disabled/i],
      ['domain_direction_mismatch', ru ? /направление связи/i : /relationship direction/i],
      ['domain_metadata_invalid', ru ? /некорректные метаданные/i : /invalid metadata/i]
    ];
    const context = { kind: 'domain', mode: 'permissionOnly', domain: 'AssetSite', sourceClass: 'Asset',
      targetClass: 'Site', className: 'Office', stepAlias: 'internalRelation', stepLabel: ru ? 'Связи офиса' : 'Office links',
      side: 'destination', direction: 'source' };
    let attempt = 0;
    await withViewer({ kind: 'dynamic', locale, viewport: { width: 390, height: 840 }, respond: ({ query }) => {
      if (!query) return shellPayload({ kind: 'dynamic', pageSize: 1 }, [all], {
        cache: { enabled: true, status: 'ready', resultScopeReason: 'paged_viewer' }
      });
      const issue = issues[attempt++]?.[0];
      if (issue) return { status: 422, headers: { 'X-Request-ID': 'page-' + attempt }, body: {
        reason: 'report_class_access_unconfirmed', message: 'hidden',
        diagnostics: { classAccess: { reason: 'domain_endpoints_unconfirmed', accessIssue: { ...context, issue } } }
      } };
      return rowPage(query, ['Record ' + query.offset], { viewId: 'view', total: 2,
        pageCache: query.offset ? { status: 'hit' } : { status: 'bypass', reason: 'domain_endpoints_unconfirmed',
          accessIssue: { ...context, issue: 'domain_root_missing' } } });
    } }, async (page) => {
      const refresh = page.locator('[data-action="runtime-refresh"]');
      const tooltip = page.locator('[data-runtime-cache-tooltip]');
      for (const [index, [, reason]] of issues.entries()) {
        const alert = page.getByRole('alert').filter({ hasText: 'page-' + (index + 1) });
        await assertVisibleInWidth(alert, 390);
        const text = await alert.innerText();
        assert.match(text, reason);
        assert.match(text, ru ? /Домен AssetSite/ : /Domain AssetSite/);
        assert.match(text, ru ? /Исходный класс: Asset.*Целевой класс: Site/ : /Source class: Asset.*Target class: Site/);
        assert.match(text, /Office/);
        assert.match(text, ru ? /Шаг: Связи офиса/ : /Step: Office links/);
        assert.doesNotMatch(text, /hidden|domain_|permissionOnly|destination|internalRelation/);
        if (!index) {
          await refresh.focus();
          await assertVisibleInWidth(tooltip, 390);
          assert.match(await tooltip.innerText(), reason);
          await page.keyboard.press('Escape');
        }
        await action(page, 'rows-retry').click();
      }
      await page.getByText('Record 0', { exact: true }).waitFor();
      await refresh.focus();
      assert.match(await tooltip.innerText(), issues[0][1]);
      assert.ok((await tooltip.innerText()).includes(context.stepLabel));
      assert.doesNotMatch(await tooltip.innerText(), /page-6|domain_|hidden|internalRelation/);
      await page.keyboard.press('Escape');
      await action(page, 'rows-next').click();
      await page.getByText('Record 1', { exact: true }).waitFor();
      await refresh.focus();
      assert.doesNotMatch(await tooltip.innerText(), /AssetSite|Office|Связи офиса|internalRelation/);
    });
  });

  test(`Viewer refresh filters domain diagnostics and keeps request IDs and access behavior (${locale})`, async () => {
    const ru = locale === 'ru';
    let denied = false;
    await withViewer({ kind: 'dynamic', locale, respond: ({ query, refreshId }) => {
      if (!query) return shellPayload({ kind: 'dynamic' }, [all], {
        cache: { enabled: true, status: refreshId ? 'refresh' : 'ready' }
      });
      if (!refreshId) return rowPage(query, ['Original'], { viewId: 'initial' });
      if (denied) return { status: 403, body: { reason: 'data_access_denied' } };
      return { status: 422, headers: { 'X-Request-ID': 'child-page' }, body: { code: 'report_class_access_unconfirmed',
        diagnostics: { classAccess: { accessIssue: { mode: 'privateUser', kind: 'domain', issue: 'domain_metadata_invalid',
          domain: 'hidden.path', className: '__hidden', stepAlias: 'hiddenAlias', stepLabel: '<b>hidden</b>', sourceClass: ['hidden'],
          targetClass: 'hidden'.repeat(22), direction: 'hidden', side: 'hidden' } } }
      } };
    } }, async (page, calls) => {
      const refresh = page.locator('[data-action="runtime-refresh"]');
      const row = page.getByText('Original', { exact: true });
      await row.waitFor();
      await refresh.click();
      const alert = page.getByRole('alert');
      await assertVisibleInWidth(alert, 1280);
      const message = await alert.innerText();
      assert.match(message, ru ? /некорректные метаданные/i : /invalid metadata/i);
      assert.match(message, ru ? /Идентификатор запроса: child-page/ : /Request ID: child-page/);
      assert.equal(await alert.locator('[data-runtime-refresh-id]').innerText(), calls.at(-1).refreshId);
      assert.doesNotMatch(message, /hidden|domain_|privateUser/);
      assert.equal(await row.isVisible(), true);
      await refresh.focus();
      const tooltip = page.getByRole('tooltip').filter({ hasText: 'child-page' });
      await assertVisibleInWidth(tooltip, 1280);
      assert.doesNotMatch(await tooltip.innerText(), /hidden|domain_|privateUser/);
      await page.keyboard.press('Escape');
      denied = true;
      await refresh.click();
      await row.waitFor({ state: 'detached' });
      assert.equal(await refresh.count(), 0);
      assert.match(await alert.innerText(), ru ? /CMDBuild запретил чтение данных/ : /CMDBuild denied access to data/);
      assert.doesNotMatch(await alert.innerText(), /домен|domain|child-page/i);
    });
  });

  test(`Viewer keeps independent rows and options failures until each retry succeeds (${locale})`, async () => {
    const ru = locale === 'ru';
    const retryOptions = deferred();
    const retryRows = deferred();
    const nextObject = deferred();
    let options = 0;
    let rows = 0;
    const failure = (domain, id) => ({ status: 422, headers: { 'X-Request-ID': id }, body: {
      reason: 'report_class_access_unconfirmed', diagnostics: { classAccess: { reason: 'domain_endpoints_unconfirmed',
        accessIssue: { kind: 'domain', mode: 'permissionOnly', issue: 'domain_endpoint_disabled', domain } } }
    } });
    await withViewer({ kind: 'dynamic', locale, async respond({ query }) {
      if (!query) return shellPayload({ kind: 'dynamic', pageSize: 1 }, [keyed], {
        cache: { enabled: true, status: 'ready', resultScopeReason: 'paged_viewer' }
      });
      if (query.op === 'options') {
        if (++options === 2) return failure('OptionsDomain', 'options-request');
        if (options === 3) await retryOptions.promise;
        return { items: [{ key: 'one', label: 'One' }, { key: 'two', label: 'Two' }], total: 2, offset: 0, limit: 10 };
      }
      if (query.key === 'two') await nextObject.promise;
      else if (++rows === 2 || rows === 4) return failure('RowsDomain', 'rows-request');
      else if (rows === 3) await retryRows.promise;
      return rowPage(query, [query.key + '-' + query.offset], { viewId: query.key, total: 2, pageCache: { status: 'hit' } });
    } }, async (page) => {
      const status = page.locator('[data-runtime-table-cache-status]');
      const picker = action(page, 'picker');
      const rowRetry = action(page, 'rows-retry');
      const optionRetry = action(page, 'options-retry');
      const rowIssue = ru ? /Таблица: Домен RowsDomain.*Идентификатор запроса: rows-request/ :
        /Table: Domain RowsDomain.*Request ID: rows-request/;
      const optionIssue = ru ? /Варианты: Домен OptionsDomain.*Идентификатор запроса: options-request/ :
        /Options: Domain OptionsDomain.*Request ID: options-request/;
      try {
        await picker.click();
        await action(page, 'option').first().click();
        await action(page, 'rows-next').click();
        await rowRetry.waitFor();
        await picker.click();
        await optionRetry.waitFor();
        assert.match(await status.textContent(), rowIssue);
        assert.match(await status.textContent(), optionIssue);
        await optionRetry.click();
        assert.match(await status.textContent(), optionIssue);
        retryOptions.resolve();
        await action(page, 'option').first().waitFor();
        await page.keyboard.press('Escape');
        await page.locator('[data-action="runtime-refresh"]').focus();
        await status.waitFor();
        const text = await status.innerText();
        assert.match(text, rowIssue);
        assert.doesNotMatch(text, /OptionsDomain|options-request|Загружено из кэша|Loaded from cache/);
        await page.keyboard.press('Escape');
        await rowRetry.click();
        assert.match(await status.textContent(), rowIssue);
        retryRows.resolve();
        await page.getByText('one-1', { exact: true }).waitFor();
        assert.doesNotMatch(await status.textContent(), /RowsDomain|rows-request/);
        await action(page, 'rows-prev').click();
        await rowRetry.waitFor();
        assert.match(await status.textContent(), rowIssue);
        await picker.click();
        await action(page, 'option').last().click();
        assert.doesNotMatch(await status.textContent(), /RowsDomain|rows-request/);
        assert.equal(await rowRetry.count(), 0);
        nextObject.resolve();
        await page.getByText('two-0', { exact: true }).waitFor();
      } finally {
        retryOptions.resolve();
        retryRows.resolve();
        nextObject.resolve();
      }
    });
  });

  test(`Viewer retains an options error through rows retry and clears it on report replacement (${locale})`, async () => {
    let options = 0;
    let rows = 0;
    await withViewer({ kind: 'dynamic', locale, respond: ({ query, refreshId }) => {
      if (!query) return shellPayload({ kind: 'dynamic' }, [refreshId ? table(keyed.name, 'all') : keyed], {
        cache: { enabled: true, status: refreshId ? 'refresh' : 'ready', resultScopeReason: 'paged_viewer' }
      });
      if (refreshId) return rowPage(query, ['Updated']);
      if (query.op === 'options' && !options++) return { items: [{ key: 'one', label: 'One' }], total: 1, offset: 0, limit: 10 };
      if (query.op === 'rows' && rows++) return rowPage(query, ['Recovered']);
      return { status: 502, headers: { 'X-Request-ID': query.op + '-failed' }, body: { success: false } };
    } }, async (page) => {
      const status = page.locator('[data-runtime-table-cache-status]');
      const picker = action(page, 'picker');
      await picker.click();
      await action(page, 'option').click();
      await action(page, 'rows-retry').waitFor();
      await picker.click();
      await action(page, 'options-retry').waitFor();
      await page.keyboard.press('Escape');
      assert.match(await status.textContent(), /rows-failed/);
      await action(page, 'rows-retry').click();
      await page.getByText('Recovered', { exact: true }).waitFor();
      assert.doesNotMatch(await status.textContent(), /rows-failed/);
      assert.match(await status.textContent(), locale === 'ru' ? /Варианты: .*Идентификатор запроса: options-failed/ :
        /Options: .*Request ID: options-failed/);
      await page.locator('[data-action="runtime-refresh"]').click();
      await page.getByText('Updated', { exact: true }).waitFor();
      assert.doesNotMatch(await status.textContent(), /options-failed|rows-failed/);
    });
  });

  test(`Viewer keeps options retry reachable at 844x270 with long domain diagnostics (${locale})`, async () => {
    const viewport = { width: 844, height: 270 };
    let failed = true;
    await withViewer({ kind: 'dynamic', locale, viewport, respond: ({ query }) => {
      if (!query) return shellPayload({ kind: 'dynamic' }, [keyed], { cache: { enabled: true, status: 'ready' } });
      if (!failed) return { items: [{ key: 'one', label: 'One' }], total: 1, offset: 0, limit: 10 };
      return { status: 422, body: { reason: 'report_class_access_unconfirmed', diagnostics: { classAccess: {
        reason: 'domain_endpoints_unconfirmed', accessIssue: { kind: 'domain', mode: 'permissionOnly',
          issue: 'domain_endpoint_disabled', domain: 'AssetInventoryToEquipmentCategory',
          className: 'InfrastructureEquipmentProductCategory', sourceClass: 'EnterpriseInventoryEquipmentClass',
          targetClass: 'EnterpriseInventoryNetworkEquipmentCategory', stepAlias: 'internalRelation',
          stepLabel: 'ManagedServicesInventoryRelationshipCheck' }
      } } } };
    } }, async (page, calls) => {
      await action(page, 'picker').click();
      const retry = action(page, 'options-retry');
      await retry.waitFor();
      const box = await retry.boundingBox();
      assert.ok(box.y >= 0 && box.y + box.height <= viewport.height, JSON.stringify(box));
      assert.equal(await retry.innerText(), locale === 'ru' ? 'Повторить' : 'Retry');
      const alert = page.getByRole('alert');
      assert.ok((await alert.innerText()).includes(calls.find(({ query }) => query?.op === 'options').requestId));
      await alert.focus();
      await page.keyboard.press('End');
      await page.waitForFunction(() => document.querySelector('[data-large-option-status]').scrollTop > 0);
      await page.keyboard.press('Tab');
      assert.ok(await retry.evaluate((button) => document.activeElement === button));
      failed = false;
      await retry.click();
      await action(page, 'option').waitFor();
      assert.equal(await alert.count(), 0);
    });
  });

  test(`Viewer handles unnamed domain failures in options and leaves ordinary 403 unchanged (${locale})`, async () => {
    const ru = locale === 'ru';
    let denied = false;
    await withViewer({ kind: 'dynamic', locale, respond: ({ query }) => {
      if (!query) return shellPayload({ kind: 'dynamic' }, [keyed], { cache: { enabled: true, status: 'ready' } });
      if (denied) return { status: 403, body: { reason: 'data_access_denied' } };
      return { status: 422, body: { reason: 'report_class_access_unconfirmed', diagnostics: { classAccess: {
        reason: 'domain_endpoints_unconfirmed', accessIssue: { kind: 'domain', mode: 'visibilityHash', issue: 'domain_endpoint_disabled' }
      } } } };
    } }, async (page, calls) => {
      await action(page, 'picker').click();
      const alert = page.getByRole('alert');
      await assertVisibleInWidth(alert, 1280);
      const text = await alert.innerText();
      assert.match(text, ru ? /Домен: Класс отключён/ : /Domain: The class is disabled/);
      assert.ok(text.includes(calls.find(({ query }) => query?.op === 'options').requestId));
      assert.doesNotMatch(text, /undefined|null|domain_|visibilityHash/);
      denied = true;
      await action(page, 'options-retry').click();
      await action(page, 'picker').waitFor({ state: 'detached' });
      assert.match(await alert.innerText(), ru ? /CMDBuild запретил чтение данных/ : /CMDBuild denied access to data/);
      assert.doesNotMatch(await alert.innerText(), /домен|domain/i);
    });
  });

  test(`Refresh tooltip shows confirmed table cache age and expiry (${locale})`, async () => {
    const now = Date.now();
    const hour = 3600000;
    const tableCache = { createdAt: new Date(now - 2 * hour).toISOString(), expiresAt: new Date(now + 3 * hour).toISOString() };
    const uncached = table('Uncached', 'all');
    await withViewer({ kind: 'dynamic', locale, fixedTime: now, viewport: { width: 390, height: 840 }, respond: ({ query }) => {
      if (!query) return shellPayload({ kind: 'dynamic' }, [all, uncached], {
        cache: { enabled: true, status: 'ready', resultScopeReason: 'paged_viewer' }
      });
      return query.table === all.name && !query.search ? rowPage(query, ['Cached row'], { tableCache,
        pageCache: { status: 'hit', sourceStatus: 'not_read' } }) :
        rowPage(query, [query.search ? 'Fresh row' : 'Uncached row']);
    } }, async (page, calls) => {
      await page.getByText('Cached row', { exact: true }).waitFor();
      await page.getByText('Uncached row', { exact: true }).waitFor();
      const timing = page.locator('[data-runtime-table-cache-timing]');
      const refresh = page.locator('[data-action="runtime-refresh"]');
      const baseline = calls.length;
      await refresh.focus();
      const text = await timing.innerText();
      const cacheStatus = await page.locator('[data-runtime-table-cache-status]').innerText();
      assert.match(cacheStatus, locale === 'ru' ? /Загружено из кэша/u : /Loaded from cache/u);
      assert.doesNotMatch(cacheStatus, /Повторного чтения не было|No new source read|not_read/u);
      assert.match(cacheStatus, locale === 'ru' ? /Состояние кэша не получено/u : /Cache status not received/u);
      assert.match(text, locale === 'ru' ? /Данные закэшированы 2.*назад.*Кэш истекает через 3\s*ч/u :
        /Data cached 2.*ago.*Cache expires in 3\s*hr/u);
      assert.ok(text.startsWith(all.name + ': '));
      assert.doesNotMatch(text, /Uncached/u);
      await page.clock.setFixedTime(new Date(tableCache.expiresAt));
      await timing.getByText(locale === 'ru' ? /Срок действия кэша истёк/u : /Cache has expired/u).waitFor();
      assert.equal(calls.length, baseline);
      const tableNode = page.getByRole('region', { name: all.name, exact: true });
      await tableNode.locator('[data-large-row-search]').fill('fresh');
      await page.getByText('Fresh row', { exact: true }).waitFor();
      assert.equal((await timing.textContent()).trim(), '');
    });
  });

  test(`Viewer scopes partial access to the current table page (${locale})`, async () => {
    const warning = locale === 'ru' ? 'Недостаточно прав на полный отчёт. Часть полей скрыта.' :
      'You do not have access to the full report. Some fields are hidden.';
    const independent = table('Independent table', 'all');
    await withViewer({ kind: 'dynamic', locale, respond: ({ query }) => {
      if (!query) return shellPayload({ kind: 'dynamic', pageSize: 1 }, [all, independent], { cache: {
        enabled: true, status: 'hit', configuredScopeMode: 'visibilityHash', resultScopeReason: 'verified_class_access'
      } });
      const restricted = query.table === all.name;
      const filtered = query.search === 'complete';
      return {
        ...rowPage(query, [restricted ? (filtered ? 'Complete page' : 'Visible row ' + (query.offset + 1)) : 'Independent row']),
        total: restricted && !filtered ? 2 : 1,
        viewId: restricted ? 'restricted-view' : 'independent-view',
        ...(restricted && !filtered ? { reportAccess: { partial: true } } : {})
      };
    } }, async (page, calls) => {
      const limited = page.getByRole('region', { name: all.title, exact: true });
      const other = page.getByRole('region', { name: independent.title, exact: true });
      const notice = limited.getByRole('status').filter({ hasText: warning });
      const visibleWarnings = page.getByRole('status').filter({ hasText: warning });
      await limited.getByText('Visible row 1', { exact: true }).waitFor();
      await other.getByText('Independent row', { exact: true }).waitFor();
      await notice.waitFor();
      assert.equal(await visibleWarnings.count(), 1);
      assert.equal(await other.getByRole('status').filter({ hasText: warning }).count(), 0);
      const initialCount = calls.length;
      await page.locator('[data-action="runtime-refresh"]').focus();
      const tooltip = page.getByRole('tooltip').and(page.locator('[data-runtime-cache-tooltip]'));
      assert.match(await tooltip.innerText(), locale === 'ru' ? /Почему: Дополнительно подтверждены текущие права на классы/iu :
        /Why: Current access rights to the report classes were also verified/iu);
      assert.equal(calls.length, initialCount);
      await action(limited, 'rows-next').press('Enter');
      await limited.getByText('Visible row 2', { exact: true }).waitFor();
      assert.equal(await notice.isVisible(), true);
      assert.equal(await visibleWarnings.count(), 1);
      assert.deepEqual(await limited.getByRole('columnheader').allTextContents(), ['Value']);
      assert.deepEqual(calls.slice(initialCount).map(({ query }) => [query.op, query.table, query.offset, query.viewId]), [
        ['rows', all.name, 1, 'restricted-view']
      ]);
      await limited.locator('[data-large-row-search]').fill('complete');
      await limited.getByText('Complete page', { exact: true }).waitFor();
      assert.equal(await visibleWarnings.count(), 0, 'a later page without the flag clears only the table warning');
      assert.equal(await other.getByText('Independent row', { exact: true }).isVisible(), true);
    });
  });

  test(`Viewer warns about hidden fields after a partial report refresh (${locale})`, async () => {
    const warning = locale === 'ru' ? 'Недостаточно прав на полный отчёт. Часть полей скрыта.' :
      'You do not have access to the full report. Some fields are hidden.';
    const configured = locale === 'ru' ? /Настройка шаблона: Проверка видимости полей/u :
      /Template setting: Check field visibility/u;
    const effective = locale === 'ru' ? /Кэш готового результата: Персональный кэш/u :
      /Report result cache: Personal cache/u;
    const reason = locale === 'ru' ? /Почему: Не удалось подтвердить одинаковую видимость данных и полей/u :
      /Why: Matching data and field visibility could not be confirmed/u;
    const full = { ...ordinary, columns: ['value', 'restricted'], columnLabels: { value: 'Value', restricted: 'Restricted field' },
      rows: [{ value: 'Ordinary row', restricted: 'Restricted value' }] };
    await withViewer({ kind: 'dynamic', locale, respond(call) {
      const partial = call.params.refresh === '1';
      const payload = shellPayload(undefined, [partial ? ordinary : full], { cache: {
        enabled: true, status: partial ? 'refresh' : 'hit', configuredScopeMode: 'visibilityHash',
        ...(partial ? { scope: 'per-user', scopeMode: 'privateUser', resultScopeReason: 'visibility_unconfirmed' } :
          { scope: 'endpoint', scopeMode: 'visibilityHash' })
      } });
      if (partial) payload.result.reportAccess = { partial: true };
      return { body: payload, ...(partial ? { headers: capturedRefreshHeaders } : {}) };
    } }, async (page, calls) => {
      const notice = page.getByRole('status').filter({ hasText: warning });
      await page.getByText('Restricted value', { exact: true }).waitFor();
      assert.equal(await notice.count(), 0);
      const refresh = page.locator('[data-action="runtime-refresh"]');
      const requestCount = calls.length;
      await Promise.all([waitForRefreshReceipt(page), refresh.click()]);
      await notice.waitFor();
      assert.equal(await notice.count(), 1);
      await page.getByText('Ordinary row', { exact: true }).waitFor();
      assert.equal(await page.getByRole('columnheader', { name: 'Restricted field', exact: true }).count(), 0);
      assert.doesNotMatch(await page.locator('#app').innerHTML(), /Restricted field|Restricted value|\brestricted\b/);
      const refreshCalls = calls.slice(requestCount);
      assert.deepEqual(refreshCalls.map(({ method, path }) => [method, path]), [
        ['GET', api + '/templates/Report/run'], ['GET', api + '/csrf'], ['POST', refreshReceiptPath]
      ], 'the only requests are the explicit refresh and its existing diagnostic receipt flow');
      const beforeInspection = calls.length;
      await refresh.focus();
      const tooltip = page.locator('[data-runtime-cache-tooltip]');
      await tooltip.waitFor({ state: 'visible' });
      const details = await tooltip.innerText();
      assert.match(details, configured);
      assert.match(details, effective);
      assert.match(details, reason);
      assert.doesNotMatch(details, /visibilityHash|privateUser|visibility_unconfirmed/u);
      assert.equal(calls.length, beforeInspection, 'reading the warning and tooltip does not fetch anything');
    });
  });
}

for (const locale of ['en', 'ru']) {
  test(`Viewer keeps noCache=1 and its tooltip across consecutive manual refreshes (${locale})`, async () => {
    let version = 0;
    await withViewer({ kind: 'dynamic', locale, noCache: true, respond({ params }) {
      assert.equal(params.noCache, '1');
      if (params.refresh === '1') version++;
      return shellPayload(undefined, [{ ...ordinary, rows: [{ value: 'Version ' + version }] }], {
        cache: { noCache: true, enabled: false, allowManualRefresh: true, status: version ? 'refresh' : 'bypass',
          resultStatus: 'bypass', reason: 'disabled', sourceStatus: 'bypass', sourceReason: 'disabled' }
      });
    } }, async (page) => {
      const button = page.locator('[data-action="runtime-refresh"]');
      const tooltip = page.locator('[data-runtime-cache-tooltip]');
      for (let i = 0; i <= 2; i++) {
        await page.getByText('Version ' + i, { exact: true }).waitFor();
        await button.focus();
        assert.equal(await button.isEnabled(), true);
        await assertVisibleInWidth(tooltip, 1280);
        assert.match(await tooltip.innerText(), locale === 'ru' ? /открыт с параметром noCache=1/ : /opened with the noCache=1 parameter/);
        assert.equal(await page.locator('[data-runtime-cache-notice]').count(), 0);
        if (i < 2) await button.press('Enter');
      }
    });
  });

  test(`Viewer refresh stays available after bypass and announces uncached success (${locale})`, async () => {
    const release = deferred();
    const ru = locale === 'ru';
    const now = Date.now();
    let count = 0;
    try {
      await withViewer({ kind: 'dynamic', locale, fixedTime: now, async respond({ params }) {
        if (params.refresh === '1') {
          count++;
          await release.promise;
        }
        return shellPayload(undefined, [{ ...ordinary, rows: [{ value: 'Version ' + count }] }], {
          cache: { enabled: true, allowManualRefresh: count < 2, status: count ? 'refresh' : 'bypass',
            resultStatus: 'bypass', reason: 'unsupported_plan', sourceStatus: 'bypass', sourceReason: 'access',
            ...(count === 1 ? { nextRefreshAllowedAt: new Date(now + 3000).toISOString() } : {}) }
        });
      } }, async (page) => {
        const button = page.locator('[data-action="runtime-refresh"]');
        const tooltip = page.locator('[data-runtime-cache-tooltip]');
        const notice = page.locator('[data-runtime-cache-notice]');
        await assertVisibleInWidth(notice, 1280);
        assert.equal(await button.isEnabled(), true);
        await button.focus();
        assert.match(await tooltip.innerText(), ru ? /проверить зависимости отчёта/ : /verify report dependencies/);
        await Promise.all([page.waitForRequest((request) => new URL(request.url()).searchParams.get('refresh') === '1'),
          button.press('Enter')]);
        assert.equal(await button.isDisabled(), true);
        assert.match(await tooltip.innerText(), ru ? /Обновляется/ : /Refreshing/);
        await button.press('Enter');
        assert.equal(count, 1);
        release.resolve();
        await page.getByText('Version 1', { exact: true }).waitFor();
        await assertVisibleInWidth(notice, 1280);
        assert.match(await notice.innerText(), ru ? /не сохранён в кэше/ : /not saved to the cache/);
        assert.equal(await button.evaluate((node) => document.activeElement === node), true);
        assert.equal(await button.isDisabled(), true);
        assert.match(await tooltip.innerText(), ru ? /Обновление доступно через/ : /Refresh is available in/);
        await page.clock.setFixedTime(now + 4000);
        await page.locator('[data-action="runtime-refresh"][aria-disabled="false"]').waitFor();
        await button.press('Enter');
        await page.getByText('Version 2', { exact: true }).waitFor();
        assert.equal(await button.isDisabled(), true);
        assert.match(await tooltip.innerText(), ru ? /Ручное обновление отключено/ : /Manual refresh is disabled/);
        assert.equal(count, 2);
      });
    } finally { release.resolve(); }
  });
}

test('Refresh tooltip explains a bypassed result without offering a disabled refresh', async () => {
  const cache = { enabled: false, configuredScopeMode: 'visibilityHash', status: 'refresh', resultStatus: 'bypass',
    reason: 'unavailable', scope: 'endpoint', sourceStatus: 'bypass', sourceReason: 'result_only' };
  await withViewer({ kind: 'dynamic', respond: () => shellPayload(undefined, [ordinary], { cache }) }, async (page, calls) => {
    await page.getByText('Ordinary row', { exact: true }).waitFor();
    const refresh = page.locator('[data-action="runtime-refresh"]');
    const baseline = calls.length;
    await refresh.focus();
    const tooltip = page.getByRole('tooltip');
    await assertVisibleInWidth(tooltip, 1280);
    const text = await tooltip.innerText();
    assert.match(text, /Why: An unknown error occurred while saving the result/);
    assert.match(text, /The result was not saved to the cache/);
    assert.doesNotMatch(text, /Redis|Report sources:|result_only/);
    assert.match(text, /Manual refresh is disabled/);
    assert.doesNotMatch(text, /Shared cache|Refresh is available|Recalculated/);
    assert.equal(await refresh.getAttribute('aria-disabled'), 'true');
    await refresh.press('Enter');
    assert.equal(calls.length, baseline);
  });
});

test('Refresh tooltip localizes a recalculated personal result and Escape keeps focus', async () => {
  const cache = { enabled: true, status: 'miss', scope: 'per-user', scopeMode: 'privateUser',
    configuredScopeMode: 'permissionOnly', resultScopeReason: 'relation_visibility' };
  await withViewer({ kind: 'dynamic', locale: 'en',
    respond: () => shellPayload(undefined, [ordinary], { cache }) }, async (page, calls) => {
    await page.getByText('Ordinary row', { exact: true }).waitFor();
    const refresh = page.getByRole('button', { name: 'Refresh', exact: true });
    const tooltip = page.locator('[data-runtime-cache-tooltip]');
    const baseline = calls.length;
    await refresh.focus();
    await tooltip.waitFor({ state: 'visible' });
    const text = await tooltip.innerText();
    assert.match(text, /Template setting: Permission/iu);
    assert.match(text, /Report result cache: Personal cache/u);
    assert.match(text, /Why: This report reads relations/u);
    assert.match(text, /The result was generated again and saved to the cache/u);
    assert.doesNotMatch(text, /Cached result/u);
    await page.keyboard.press('Escape');
    await tooltip.waitFor({ state: 'hidden' });
    assert.equal(await refresh.evaluate((button) => document.activeElement === button), true);
    assert.equal(calls.length, baseline);
  });
});

for (const [paged, revoked] of [[false, 401], [true, 403], [true, 409]]) test(`${paged ? 'paged' : 'ordinary'} refresh retains rows without an ACK and removes them on HTTP ${revoked}`, async () => {
  let actionResult = 'fail';
  let version = 'old-view';
  await withViewer({ kind: 'dynamic', respond(call) {
    if (call.query) return rowPage(call.query, [version], { viewId: version });
    if (call.params.refresh === '1') {
      const headers = capturedRefreshHeaders;
      if (actionResult === 'fail') return { status: 502, headers, body: { success: false } };
      if (actionResult === 'incomplete') return { status: 422, headers, body: { success: false, code: 'table_result_incomplete' } };
      if (actionResult === 'malformed') return { headers, body: { success: true, cache: { status: 'refresh' }, result: {} } };
      if (actionResult === 'denied') return { status: revoked, headers,
        body: { success: false, reason: { 401: 'cmdbuild_session_invalid', 403: 'data_access_denied', 409: 'report_class_access_changed' }[revoked] } };
      if (actionResult === 'wait') return { headers, body: { success: true,
        cache: { status: 'refresh-wait', nextRefreshAllowedAt: new Date(Date.now() + 60_000).toISOString() } } };
      version = 'new-view';
    }
    return shellPayload(paged ? { kind: 'dynamic' } : undefined, paged ? [all] : [{ ...ordinary, rows: [{ value: version }] }],
      { cache: { enabled: true, status: version === 'old-view' ? 'ready' : 'refresh' } });
  } }, async (page, calls) => {
    const oldRow = page.getByText('old-view', { exact: true });
    const refresh = page.getByRole('button', { name: 'Refresh', exact: true });
    const primary = () => calls.findLast(({ params }) => params.refresh === '1');
    const attempt = async (outcome, reason) => {
      await Promise.all([waitForRefreshReceipt(page), refresh.click()]);
      assertRefreshReceipt(calls, primary(), outcome, 'run', reason, primary());
    };
    await assertVisibleInWidth(oldRow, 1280);
    await attempt('display_preserved', 'http_error');
    await assertVisibleInWidth(page.getByRole('alert').filter({ hasText: 'Could not confirm the refresh' }), 1280);
    assert.equal(await page.locator('[data-runtime-refresh-id]').innerText(), primary().refreshId);
    assert.match(await page.getByRole('alert').innerText(), /Refresh ID:/);
    assert.equal(await oldRow.isVisible(), true);
    actionResult = 'incomplete';
    await attempt('display_preserved', 'http_error');
    await assertVisibleInWidth(page.getByRole('alert').filter({ hasText: 'Could not confirm the refresh' }), 1280);
    assert.equal(await oldRow.isVisible(), true);
    actionResult = 'malformed';
    await attempt('display_preserved', 'unexpected_response');
    await assertVisibleInWidth(page.getByRole('alert').filter({ hasText: 'Could not confirm the refresh' }), 1280);
    assert.equal(await oldRow.isVisible(), true);
    actionResult = 'wait';
    await attempt('refresh_wait', 'none');
    await assertVisibleInWidth(page.locator('[data-runtime-refresh-notice="wait"]'), 1280);
    assert.equal(await oldRow.isVisible(), true);
    assert.equal(calls.filter(({ query }) => query?.op === 'rows').length, Number(paged));
    await page.locator('[data-runtime-cache]').evaluate((bar) => bar.setAttribute('data-next-refresh', ''));
    await page.locator('[data-runtime-refresh-notice="wait"]').waitFor({ state: 'detached' });
    actionResult = 'refresh';
    await refresh.click();
    await assertVisibleInWidth(page.getByText('new-view', { exact: true }), 1280);
    assert.equal(await oldRow.count(), 0);
    const uncapturedRefresh = primary().refreshId;
    if (paged) assert.equal(calls.filter(({ query }) => query?.op === 'rows').at(-1).query.viewId, undefined);
    actionResult = 'denied';
    await attempt('access_denied', 'http_error');
    await assertVisibleInWidth(page.getByRole('alert'), 1280);
    assert.equal(await page.getByText('new-view', { exact: true }).count(), 0);
    assert.equal(await refresh.count(), 0);
    assert.equal(await page.locator('[data-runtime-refresh-id]').innerText(), primary().refreshId);
    assert.equal(calls.some((call) => call.path === refreshReceiptPath && call.refreshId === uncapturedRefresh), false);
    assert.equal(calls.filter(({ params }) => params.refresh === '1').length, 6, 'manual Refresh must not retry automatically');
    assert.equal(new Set(calls.filter(({ params }) => params.refresh === '1').map(({ refreshId }) => refreshId)).size, 6);
  });
});

const initialExecutionMs = 20_000;
const refreshedExecutionMs = 35_000;
const initialPageMs = initialExecutionMs + shellBindings.DRAFT_PREVIEW_UI_GRACE_MS;
const refreshedPageMs = refreshedExecutionMs + shellBindings.DRAFT_PREVIEW_UI_GRACE_MS;

function timedTableViewer({ expireInitial, expireRefresh } = {}) {
  const selector = { kind: 'result', source: 'regions', idField: 'id', labelField: 'name', matchField: 'region' };
  const index = (version) => buildLargeTableIndex({
    ...keyed, presentation: { largeTable: { mode: 'key', selector } },
    rows: Array.from({ length: 5000 }, (_, i) => ({ region: 42, value: version + ' row ' + (i + 1) }))
  }, [{ id: 42, name: 'North' }]);
  const initial = index('Original');
  const updated = index('Updated');
  return { kind: 'dynamic', pauseClock: true, respond({ params, query, refreshId }) {
    if (!query) {
      const refresh = params.refresh === '1';
      const executionTimeoutMs = refresh ? refreshedExecutionMs : initialExecutionMs;
      const body = shellPayload({ kind: 'dynamic', pageSize: 50, executionTimeoutMs }, [keyed],
        { cache: { enabled: true, status: refresh ? 'refresh' : 'ready' } });
      return refresh ? { body, headers: capturedRefreshHeaders } : body;
    }
    const page = tablePageResult(refreshId ? updated : initial, query);
    if (query.op === 'rows') page.viewId = refreshId ? 'updated-view' : 'original-view';
    // Deliver a valid page one millisecond before the deadline, or let the browser timer fire first.
    const expires = query.op === (refreshId ? expireRefresh : expireInitial);
    const delayMs = (refreshId ? refreshedPageMs : initialPageMs) - (expires ? 0 : 1);
    return { body: page, delayMs };
  } };
}

async function selectTimedTable(page) {
  await action(page, 'picker').click();
  await page.getByRole('button', { name: 'North', exact: true }).click();
  await assertVisibleInWidth(page.getByRole('cell', { name: 'Original row 1', exact: true }), 1280);
}

async function assertPageTimeout(page, call, timeoutMs) {
  assert.equal(call.pageTimeoutMs, String(timeoutMs));
  assert.match(call.requestId, uuid);
  const alert = page.getByRole('alert');
  await assertVisibleInWidth(alert, 1280);
  const message = await alert.innerText();
  assert.ok(message.includes(`The browser timed out after ${timeoutMs / 1000} s.`), message);
  assert.ok(message.includes('Request ID: ' + call.requestId), message);
}

test('Viewer page timeout: automatic rows use the report cap when tableView omits executionTimeoutMs', async () => {
  const timeoutMs = REPORT_EXECUTION_CAPS.executionTimeoutMs + shellBindings.DRAFT_PREVIEW_UI_GRACE_MS;
  await withViewer({ kind: 'dynamic', pauseClock: true, respond: ({ query }) => query
    ? { body: rowPage(query, ['Automatic row'], { viewId: 'auto' }), delayMs: timeoutMs - 1 }
    : shellPayload({ kind: 'dynamic' }, [all])
  }, async (page, calls) => {
    await assertVisibleInWidth(page.getByRole('cell', { name: 'Automatic row' }), 1280);
    assert.equal(calls.find(({ query }) => query?.op === 'rows').pageTimeoutMs, String(timeoutMs));
  });
});

test('Viewer page timeout: initial and refreshed options and rows survive delays over 15 s on a 5000-row report', async () => {
  await withViewer(timedTableViewer(), async (page, calls) => {
    await selectTimedTable(page);
    const range = page.getByText('1–50 of 5000', { exact: true });
    await assertVisibleInWidth(range, 1280);
    await Promise.all([waitForRefreshReceipt(page), page.getByRole('button', { name: 'Refresh', exact: true }).click()]);
    const primary = calls.find(({ params }) => params.refresh === '1');
    const pages = calls.filter(({ path }) => path.endsWith('/table-page'));
    assert.deepEqual(pages.map(({ query, refreshId, pageTimeoutMs }) => [query.op, refreshId, pageTimeoutMs]), [
      ['options', undefined, String(initialPageMs)], ['rows', undefined, String(initialPageMs)],
      ['options', primary.refreshId, String(refreshedPageMs)], ['rows', primary.refreshId, String(refreshedPageMs)]
    ]);
    assertRefreshReceipt(calls, primary, 'display_replaced', 'render', 'none');
    await assertVisibleInWidth(page.getByRole('cell', { name: 'Updated row 1', exact: true }), 1280);
    await assertVisibleInWidth(range, 1280);
    assert.equal(await page.getByRole('cell').count(), 50);
    assert.equal(await page.getByRole('alert').count(), 0);
  });
});

for (const op of ['options', 'rows']) {
  test(`Viewer page timeout: initial ${op} shows the browser deadline and request ID`, async () => {
    await withViewer(timedTableViewer({ expireInitial: op }), async (page, calls) => {
      const picker = action(page, 'picker');
      if (op === 'rows') await picker.click();
      const trigger = op === 'options' ? picker : page.getByRole('button', { name: 'North', exact: true });
      const [failed] = await Promise.all([
        page.waitForEvent('requestfailed', (request) => tableQuery(request)?.op === op),
        trigger.click()
      ]);
      assert.match(failed.failure().errorText, /abort/i);
      const call = calls.find(({ query }) => query?.op === op);
      await assertPageTimeout(page, call, initialPageMs);
      await assertVisibleInWidth(action(page, op + '-retry'), 1280);
      assert.equal(calls.some(({ path }) => path === refreshReceiptPath), false);
    });
  });

  test(`Viewer page timeout: refresh ${op} reports request_timeout and preserves the displayed page`, async () => {
    await withViewer(timedTableViewer({ expireRefresh: op }), async (page, calls) => {
      await selectTimedTable(page);
      const old = page.getByRole('cell', { name: 'Original row 1', exact: true });
      await old.evaluate((cell) => { cell.dataset.retained = 'yes'; });
      const [failed] = await Promise.all([
        page.waitForEvent('requestfailed', (request) => tableQuery(request)?.op === op),
        waitForRefreshReceipt(page),
        page.getByRole('button', { name: 'Refresh', exact: true }).click()
      ]);
      assert.match(failed.failure().errorText, /abort/i);
      const primary = calls.find(({ params }) => params.refresh === '1');
      const children = calls.filter((call) => call.query && call.refreshId === primary.refreshId);
      assert.deepEqual(children.map(({ query }) => query.op), op === 'options' ? ['options'] : ['options', 'rows']);
      const child = children.at(-1);
      assertRefreshReceipt(calls, primary, 'display_preserved', op, 'request_timeout', child,
        { clientTimeoutMs: refreshedPageMs, clientDurationMs: refreshedPageMs });
      await assertPageTimeout(page, child, refreshedPageMs);
      assert.equal(await page.locator('[data-runtime-refresh-id]').innerText(), primary.refreshId);
      await assertVisibleInWidth(old, 1280);
      assert.equal(await old.getAttribute('data-retained'), 'yes');
      assert.equal(await action(page, 'picker').innerText(), 'North');
      assert.equal(await page.getByRole('cell', { name: /^Updated row/ }).count(), 0);
    });
  });
}

async function reloadDiscarded(page, calls) {
  // Install only after interacting with the live document. Its pagehide saves the actual state.
  await page.addInitScript(() => {
    if (performance.getEntriesByType('navigation')[0]?.type === 'reload') {
      Object.defineProperty(document, 'wasDiscarded', { value: true });
    }
  });
  calls.length = 0;
  await page.reload();
  assert.equal(await page.evaluate(() => document.wasDiscarded), true);
}

function restoreIndex(version, count = 6, available = true) {
  const selector = { kind: 'result', source: 'regions', idField: 'id', labelField: 'name', matchField: 'region' };
  return buildLargeTableIndex({
    ...keyed, presentation: { largeTable: { mode: 'key', selector, groupKeys: ['value'] } },
    rows: Array.from({ length: count }, (_, i) => ({ region: 12, value: version + ' row ' + (i + 1) }))
  }, Array.from({ length: available ? 12 : 11 }, (_, i) => ({ id: i + 1, name: version + ' object ' + (i + 1) })));
}

async function selectLastObject(page) {
  const region = page.getByRole('region', { name: keyed.name });
  await action(region, 'picker').click();
  await action(region, 'options-next').click();
  await region.getByRole('button', { name: 'Old object 12', exact: true }).click();
  await region.getByRole('cell', { name: 'Old row 1', exact: true }).waitFor();
  return region;
}

test('discarded Viewer restores the current key, dependent blocks and filtered Rows offset using ordinary noCache reads', async () => {
  const dependent = { ...ordinary, viewerBlock: 'table-1', viewerSelectors: [keyed.name] };
  const remote = { ...all, viewerBlock: 'table-2', viewerSelectors: [keyed.name] };
  const topology = { ...diagram, viewerBlock: 'diagram-1', viewerSelectors: [keyed.name] };
  const waiting = (block) => ({ ...block, awaitingSelection: true });
  let index = restoreIndex('Old');
  let version = 'Old';
  const key = index.options[11].key;
  await withViewer({ kind: 'dynamic', noCache: true, respond({ query: q }) {
    if (!q) {
      const shell = shellPayload({ kind: 'dynamic', pageSize: 2 }, [grouped(keyed), waiting(dependent), waiting(remote)]);
      shell.result.diagrams = [waiting(topology)];
      return shell;
    }
    if (q.op === 'dependents') {
      const blocks = shellPayload({ kind: 'dynamic' }, [{ ...dependent, rows: [{ value: version + ' dependent' }] }, remote]);
      blocks.result.diagrams = [{ ...topology, nodes: [{ id: '1', label: version + ' diagram' }] }];
      return blocks;
    }
    if (q.table === remote.name) {
      const total = version === 'Old' ? 4 : 1;
      return rowPage(q, q.offset < total ? [version + ' remote ' + q.offset] : [], { total, viewId: version + '-remote' });
    }
    const page = tablePageResult(index, q);
    if (q.op === 'rows') page.viewId = version + '-index';
    return page;
  } }, async (page, calls) => {
    const region = await selectLastObject(page);
    const remoteRegion = page.getByRole('region', { name: remote.name });
    await action(remoteRegion, 'rows-next').click();
    await remoteRegion.getByText('Old remote 2').waitFor();
    const rows = viewButton(viewGroup(region), 'rows', 'Rows');
    const search = region.getByRole('searchbox', { name: 'Search table' });
    await rows.click();
    await region.getByText('Rows: 1–2 of 6', { exact: true }).waitFor();
    await Promise.all([page.waitForResponse((response) => tableQuery(response.request())?.search === 'row'), search.fill('row')]);
    await action(region, 'sort').click();
    await region.locator('[aria-sort="ascending"]').waitFor();
    await region.locator('[data-viewer-column-filter]').click();
    await page.locator('[data-filter-contains]').fill('row');
    await page.locator('[data-filter-apply]').click();
    await region.locator('[data-viewer-column-filter][aria-pressed="true"]').waitFor();
    await action(region, 'rows-next').click();
    await region.getByText('Old row 3').waitFor();
    version = 'New';
    index = restoreIndex(version);
    await reloadDiscarded(page, calls);

    for (const label of ['New row 3', 'New remote 0', 'New dependent', 'New diagram']) {
      await assertVisibleInWidth(page.getByText(label, { exact: true }), 1280);
    }
    assert.equal(await action(region, 'picker').textContent(), 'New object 12');
    assert.equal(await rows.getAttribute('aria-pressed'), 'true');
    assert.equal(await search.inputValue(), 'row');
    assert.ok(calls.every((call) => !call.refreshId && !call.params.refresh && !call.params.forceRefresh));
    const reads = calls.filter(({ path }) => path.endsWith('/run') || path.endsWith('/table-page'));
    assert.ok(reads.every(({ params }) => params.noCache === '1'));
    assert.deepEqual(reads.map(({ query }) => query?.op), [undefined, 'options', 'dependents', 'rows', 'rows', 'rows', 'rows']);
    const [, options, update, summary, detail, other, corrected] = reads.map(({ query }) => query);
    assert.equal(options.key, key);
    assert.deepEqual(update.selections, [[keyed.name, key]]);
    assert.deepEqual([summary.key, summary.view, summary.viewId], [key, undefined, undefined]);
    assert.deepEqual([detail.key, detail.view, detail.viewId, detail.offset, detail.search, detail.sort, detail.direction],
      [key, 'rows', 'New-index', 2, 'row', 'value', 'asc']);
    assert.equal(detail.columnFilters[0].contains, 'row');
    assert.deepEqual([other.selections, other.offset, other.viewId], [[[keyed.name, key]], 2, undefined]);
    assert.deepEqual([corrected.selections, corrected.offset, corrected.viewId], [[[keyed.name, key]], 0, 'New-remote']);
  });
});

for (const operation of ['options', 'dependents']) {
  test('discarded Viewer isolates a failed ' + operation + ' read from independent blocks', async () => {
    const dependent = { ...ordinary, viewerBlock: 'table-1', viewerSelectors: [keyed.name] };
    const remote = { ...all, viewerBlock: 'table-2', viewerSelectors: [keyed.name] };
    const separate = table('Independent', 'all');
    const index = restoreIndex('Old');
    let failing = false;
    await withViewer({ kind: 'dynamic', respond({ query: q }) {
      if (!q) return shellPayload({ kind: 'dynamic' }, [grouped(keyed), dependent, remote, separate]);
      if (failing && q.op === operation) {
        return { status: 422, headers: { 'X-Request-ID': 'failed-block' }, body: { success: false } };
      }
      if (q.op === 'dependents') return shellPayload({ kind: 'dynamic' }, [
        { ...dependent, rows: [{ value: 'Selected value' }] }, remote
      ]);
      if (q.table === separate.name) return rowPage(q, ['Independent row']);
      if (q.table === remote.name) return rowPage(q, [q.selections ? 'Selected page' : 'Unfiltered page']);
      return tablePageResult(index, q);
    } }, async (page, calls) => {
      await selectLastObject(page);
      await page.getByText('Selected page', { exact: true }).waitFor();
      failing = true;
      await reloadDiscarded(page, calls);
      await page.getByText('Independent row', { exact: true }).waitFor();
      const errors = page.locator('[role=alert]').filter({ hasText: 'failed-block' });
      assert.equal(await errors.count(), operation === 'options' ? 3 : 2);
      assert.equal(await page.getByText('Ordinary row', { exact: true }).count(), 0);
      assert.equal(calls.some(({ query }) => query?.table === remote.name), false);
      if (operation === 'options') assert.equal(calls.some(({ query }) => query?.op === 'dependents'), false);
      failing = false;
      await errors.first().getByRole('button', { name: 'Retry' }).click();
      await page.getByText('Selected value', { exact: true }).waitFor();
      await page.getByText('Selected page', { exact: true }).waitFor();
      assert.ok(calls.every(call => !call.refreshId && !call.params.refresh));
    });
  });
}

test('discarded Viewer keeps local keys out of dependents on restore and manual refresh', async () => {
  const local = table('Local', 'key');
  const dependent = { ...ordinary, viewerBlock: 'table-2', viewerSelectors: [keyed.name] };
  const keys = { [keyed.name]: 'k_' + 'A'.repeat(43), [local.name]: 'k_' + 'B'.repeat(43) };
  let version = 'Initial';
  await withViewer({ kind: 'dynamic', respond({ query: q, params }) {
    if (!q) return shellPayload({ kind: 'dynamic' }, [keyed, local, { ...dependent, awaitingSelection: true }], {
      cache: { enabled: true, status: params.refresh === '1' ? 'refresh' : 'ready' }
    });
    if (q.op === 'dependents') {
      return shellPayload({ kind: 'dynamic' }, [{ ...dependent, rows: [{ value: version + ' dependent' }] }]);
    }
    if (q.op === 'options') {
      const option = { key: keys[q.table], label: q.table + ' choice' };
      return { items: [option], total: 1, offset: 0, limit: q.limit, selectedOption: q.key ? option : undefined };
    }
    return rowPage(q, [version + ' ' + q.table], { viewId: q.table });
  } }, async (page, calls) => {
    const region = (item) => page.getByRole('region', { name: item.name, exact: true });
    for (const item of [local, keyed]) {
      await action(region(item), 'picker').click();
      await action(region(item), 'option').click();
      await region(item).getByText('Initial ' + item.name, { exact: true }).waitFor();
    }
    await page.getByText('Initial dependent', { exact: true }).waitFor();
    for (version of ['Restored', 'Refreshed']) {
      if (version === 'Restored') await reloadDiscarded(page, calls);
      else {
        calls.length = 0;
        await page.locator('[data-action="runtime-refresh"]').click();
      }
      await page.getByText(version + ' dependent', { exact: true }).waitFor();
      const queries = calls.map(({ query }) => query).filter(Boolean);
      assert.deepEqual(queries.filter((q) => q.op === 'dependents'), [
        { op: 'dependents', changed: [keyed.name], selections: [[keyed.name, keys[keyed.name]]] }
      ]);
      for (const item of [local, keyed]) {
        assert.equal(await action(region(item), 'picker').textContent(), item.name + ' choice');
        assert.equal(queries.find((q) => q.op === 'rows' && q.table === item.name).key, keys[item.name]);
        await region(item).getByText(version + ' ' + item.name, { exact: true }).waitFor();
      }
    }
  });
});

test('discarded Viewer retains filters and sort when only the page supplies columns', async () => {
  const index = buildLargeTableIndex({ ...all, rows: [{ value: 'Other' }, { value: 'Match B' }, { value: 'Match A' }] });
  let changedSchema = false;
  await withViewer({ kind: 'dynamic', respond({ query, params }) {
    if (!query) return shellPayload({ kind: 'dynamic', pageSize: 2 }, [{ ...all, columns: [] }], {
      cache: { enabled: true, status: params.refresh === '1' ? 'refresh' : 'ready' }
    });
    if (changedSchema) return { headers: { 'X-Request-ID': 'changed-projection' }, body: rowPage(query, ['Unexpected'], {
      table: { ...all, columns: ['newField'], rows: [{ newField: 'Unexpected' }] }, viewId: 'changed'
    }) };
    return { ...tablePageResult(index, query), viewId: 'actual' };
  } }, async (page, calls) => {
    await action(page, 'sort').click();
    await page.locator('th[aria-sort="ascending"]').waitFor();
    await page.locator('[data-viewer-column-filter]').click();
    await page.locator('[data-filter-contains]').fill('Match');
    await page.locator('[data-filter-apply]').click();
    await page.locator('[data-viewer-column-filter][aria-pressed="true"]').waitFor();
    await reloadDiscarded(page, calls);
    await action(page, 'sort').waitFor();
    const query = calls.find((call) => call.query?.op === 'rows').query;
    assert.deepEqual(query.columnFilters, [{ column: 'value', contains: 'Match' }]);
    assert.equal(query.sort, 'value');
    assert.equal(query.direction, 'asc');
    assert.deepEqual(await page.getByRole('cell').allTextContents(), ['Match A', 'Match B']);
    assert.equal(await page.locator('th').getAttribute('aria-sort'), 'ascending');
    assert.equal(await page.locator('[data-viewer-column-filter]').getAttribute('aria-pressed'), 'true');

    changedSchema = true;
    calls.length = 0;
    await page.locator('[data-action="runtime-refresh"]').click();
    await page.locator('[data-runtime-refresh-notice="failed"]').waitFor();
    assert.deepEqual(calls.filter((call) => call.query?.op === 'rows').map((call) => call.query), [query]);
    assert.deepEqual(await page.getByRole('cell').allTextContents(), ['Match A', 'Match B']);
    await reloadDiscarded(page, calls);
    await page.locator('[role=alert]').filter({ hasText: 'changed-projection' }).waitFor();
    assert.equal(await page.getByText('Unexpected', { exact: true }).count(), 0);
    assert.deepEqual(calls.filter((call) => call.query?.op === 'rows').map((call) => call.query), [query]);
  });
});

test('discarded Viewer aligns the saved offset to the new public page size', async () => {
  let pageSize = 2;
  const index = buildLargeTableIndex({ ...all, rows: Array.from({ length: 9 }, (_, i) => ({ value: 'Row ' + (i + 1) })) });
  await withViewer({ kind: 'public', respond({ query }) {
    const snapshotRevision = pageSize === 2 ? 'old' : 'new';
    if (!query) return shellPayload({ kind: 'public', pageSize, snapshotRevision }, [all], {
      snapshotFound: true, cache: { scope: 'staticSnapshot', snapshotRevision }
    });
    return tablePageResult(index, query, {});
  } }, async (page, calls) => {
    for (const n of [3, 5]) {
      await action(page, 'rows-next').click();
      await page.getByText('Row ' + n, { exact: true }).waitFor();
    }
    pageSize = 3;
    await reloadDiscarded(page, calls);
    await action(page, 'rows-prev').waitFor();
    const cells = page.getByRole('cell');
    assert.deepEqual(await cells.allTextContents(), ['Row 4', 'Row 5', 'Row 6']);
    await action(page, 'rows-prev').click();
    await page.getByText('Row 1', { exact: true }).waitFor();
    assert.deepEqual(await cells.allTextContents(), ['Row 1', 'Row 2', 'Row 3']);
    await action(page, 'rows-next').click();
    await page.getByText('Row 4', { exact: true }).waitFor();
    assert.deepEqual(await cells.allTextContents(), ['Row 4', 'Row 5', 'Row 6']);
    assert.deepEqual(calls.filter(({ query }) => query).map(({ query }) => [query.offset, query.limit]), [[3, 3], [0, 3], [3, 3]]);
  });
});

test('discarded Viewer uses the new public revision and corrects an out-of-range offset only once', async () => {
  let revision = 'old';
  let index = restoreIndex('Old');
  await withViewer({ kind: 'public', viewport: { width: 390, height: 840 }, respond({ query }) {
    if (!query) return shellPayload({ kind: 'public', snapshotRevision: revision, pageSize: 2 }, [grouped(keyed)], {
      snapshotFound: true, cache: { scope: 'staticSnapshot', snapshotRevision: revision }
    });
    const page = tablePageResult(index, query, {});
    if (query.op === 'options' && query.key) {
      assert.deepEqual(page.selectedOption, { key: query.key, label: 'New object 12' });
      assert.equal(page.items.some(({ key }) => key === query.key), false);
    }
    return page;
  } }, async (page, calls) => {
    const region = await selectLastObject(page);
    await viewButton(viewGroup(page), 'rows', 'Rows').click();
    await region.getByText('Rows: 1–2 of 6', { exact: true }).waitFor();
    for (const n of [3, 5]) {
      await action(region, 'rows-next').click();
      await region.getByText('Old row ' + n).waitFor();
    }
    revision = 'new';
    index = restoreIndex('New', 3);
    await reloadDiscarded(page, calls);
    await assertVisibleInWidth(region.getByText('New row 3'), 390);
    assert.equal(await action(region, 'picker').textContent(), 'New object 12');
    assert.ok(calls.every((call) => !call.refreshId && call.path.startsWith(api + '/public-snapshots/')));
    const queries = calls.map(({ query }) => query).filter(Boolean);
    assert.ok(queries.every((q) => q.snapshotRevision === 'new' && q.key === index.options[11].key && !q.viewId));
    assert.deepEqual(queries.map((q) => [q.op, q.view, q.offset]),
      [['options', undefined, 0], ['rows', 'rows', 4], ['rows', 'rows', 2]]);
  });
});

for (const kind of ['dynamic', 'public']) {
  test('discarded Viewer resets a missing ' + kind + ' key without loading unselected rows', async () => {
    let index = restoreIndex('Old');
    await withViewer({ kind, respond({ query }) {
      if (!query) return shellPayload({ kind, pageSize: 2, snapshotRevision: 'rev' }, [grouped(keyed)], { snapshotFound: true });
      return tablePageResult(index, query, kind === 'public' ? {} : undefined);
    } }, async (page, calls) => {
      const region = await selectLastObject(page);
      index = restoreIndex('New', 0, false);
      await reloadDiscarded(page, calls);
      const choose = action(region, 'choose');
      await assertVisibleInWidth(choose, 1280);
      assert.equal(await action(region, 'picker').textContent(), 'Select an object');
      assert.deepEqual(calls.map(({ query }) => query?.op).filter(Boolean), ['options']);
      await choose.click();
      await assertVisibleInWidth(action(region, 'option').first(), 1280);
    });
  });
}

for (const status of [401, 403]) {
  test('discarded Viewer clears the shell after HTTP ' + status + ' during page preparation', async () => {
    let denied = false;
    await withViewer({ kind: 'dynamic', respond({ query }) {
      if (!query) return shellPayload({ kind: 'dynamic' }, [ordinary, all]);
      return denied ? { status, body: { success: false } } : rowPage(query, ['Initial row']);
    } }, async (page, calls) => {
      await page.getByText('Initial row').waitFor();
      denied = true;
      await reloadDiscarded(page, calls);
      await assertVisibleInWidth(page.getByRole('alert'), 1280);
      assert.equal(await page.locator('[data-result-table]').count(), 0);
      assert.equal(calls.filter(({ query }) => query?.op === 'rows').length, 1);
    });
  });
}

test('dynamic refresh commits active pages together and clears visible data on table-page access change', async () => {
  const failedPage = deferred();
  const readyPage = deferred();
  const deniedPage = deferred();
  const obsolete = deferred();
  const key = 'k_' + 'A'.repeat(43);
  const dependent = { ...ordinary, viewerBlock: 'table-1', viewerSelectors: [keyed.name] };
  let version = 'old';
  let next = 'failed';
  try {
    await withViewer({ kind: 'dynamic', respond: async ({ params, query: q }) => {
      if (!q) {
        if (params.refresh === '1') version = next;
        const body = shellPayload({ kind: 'dynamic', pageSize: 3 }, [all, grouped(keyed), { ...dependent, awaitingSelection: true }], {
          cache: { enabled: true, status: params.refresh === '1' ? 'refresh' : 'ready' }
        });
        return params.refresh === '1' ? { body, headers: capturedRefreshHeaders } : body;
      }
      if (q.op === 'options') return version === 'old'
        ? { items: [{ key, label: 'Chosen object' }], total: 1, offset: 0, limit: q.limit }
        : { items: Array.from({ length: 10 }, (_, i) => ({ key: 'k_' + String(i).repeat(43), label: 'Other object ' + i })),
          total: 11, offset: 0, limit: q.limit };
      if (q.op === 'dependents') return shellPayload({ kind: 'dynamic' }, [
        { ...dependent, rows: [{ value: 'Dependent ' + version }] }
      ]);
      if (q.table === all.name) {
        if (q.offset === 3) {
          await obsolete.promise;
          return rowPage(q, ['Obsolete row'], { viewId: 'all-old' });
        }
        return rowPage(q, ['All ' + version], { viewId: 'all-' + version, total: 6 });
      }
      const current = version;
      if (q.view === 'rows' && current === 'failed') {
        await failedPage.promise;
        return { status: 502, body: { success: false } };
      }
      if (q.view === 'rows' && current === 'ready') await readyPage.promise;
      if (q.view === 'rows' && current === 'denied') {
        await deniedPage.promise;
        return { status: 409, body: { reason: 'report_class_access_changed' } };
      }
      return rowPage(q, [[q.view || 'summary', current, q.search || '-', q.sort || '-'].join(' ')], {
        viewId: 'keyed-' + current, selectedOption: { key, label: 'Chosen object ' + current }
      });
    } }, async (page, calls) => {
      const region = page.getByRole('region', { name: keyed.name });
      const allRegion = page.getByRole('region', { name: all.name });
      const rows = viewButton(viewGroup(region), 'rows', 'Rows');
      const picker = action(region, 'picker');
      const search = region.getByRole('searchbox', { name: 'Search table' });
      const refresh = page.locator('[data-action="runtime-refresh"]');
      const row = (name) => page.getByRole('cell', { name, exact: true });
      const primary = () => calls.findLast(({ params }) => params.refresh === '1');
      const children = () => calls.filter(({ query, refreshId }) => query && refreshId === primary().refreshId);
      const startRefresh = () => Promise.all([
        page.waitForRequest((req) => {
          const q = tableQuery(req);
          return q?.table === keyed.name && q.view === 'rows';
        }),
        refresh.click()
      ]);
      await picker.click();
      await region.getByRole('button', { name: 'Chosen object', exact: true }).click();
      await row('summary old - -').waitFor();
      await search.fill('needle');
      await row('summary old needle -').waitFor();
      await action(region, 'sort').click();
      await row('summary old needle value').waitFor();
      await rows.click();
      const old = row('rows old needle value');
      await assertVisibleInWidth(old, 1280);
      await assertVisibleInWidth(row('Dependent old'), 1280);
      await old.evaluate((cell) => { cell.dataset.retained = 'yes'; });
      const [outdated] = await Promise.all([
        page.waitForRequest((req) => tableQuery(req)?.table === all.name && tableQuery(req)?.offset === 3),
        action(allRegion, 'rows-next').click()
      ]);

      const [failed] = await startRefresh();
      assert.deepEqual(tableQuery(failed), { table: keyed.name, op: 'rows', limit: 3, key, viewId: 'keyed-failed',
        offset: 0, search: 'needle', view: 'rows', sort: 'value', direction: 'asc' });
      assert.equal(await refresh.getAttribute('aria-disabled'), 'true');
      await assertVisibleInWidth(old, 1280);
      await assertVisibleInWidth(row('All old'), 1280);
      assert.equal(await row('All failed').count(), 0);
      const failedReceipt = waitForRefreshReceipt(page);
      failedPage.resolve();
      await failedReceipt;
      await assertVisibleInWidth(page.getByRole('alert').filter({ hasText: 'The refresh was confirmed' }), 1280);
      assert.deepEqual(children().map(({ query }) => query.op), ['options', 'dependents', 'rows', 'rows', 'rows']);
      assertRefreshReceipt(calls, primary(), 'display_preserved', 'rows', 'http_error', children().at(-1));
      assert.equal(await page.locator('[data-runtime-refresh-id]').innerText(), primary().refreshId);
      assert.equal(await old.getAttribute('data-retained'), 'yes');
      await assertVisibleInWidth(row('Dependent old'), 1280);

      next = 'ready';
      await startRefresh();
      await assertVisibleInWidth(old, 1280);
      assert.equal(await row('All ready').count(), 0);
      const cancelled = page.waitForEvent('requestfailed', (req) => req === outdated);
      const successReceipt = waitForRefreshReceipt(page);
      readyPage.resolve();
      await assertVisibleInWidth(row('rows ready needle value'), 1280);
      await assertVisibleInWidth(row('All ready'), 1280);
      await assertVisibleInWidth(row('Dependent ready'), 1280);
      await successReceipt;
      assertRefreshReceipt(calls, primary(), 'display_replaced', 'render', 'none');
      assert.match((await cancelled).failure().errorText, /abort/i);
      obsolete.resolve();
      assert.equal(await row('Obsolete row').count(), 0);
      assert.equal(await old.count(), 0);
      assert.equal(await rows.getAttribute('aria-pressed'), 'true');
      assert.equal(await search.inputValue(), 'needle');
      assert.equal(await picker.innerText(), 'Chosen object ready');

      next = 'denied';
      await startRefresh();
      await assertVisibleInWidth(row('rows ready needle value'), 1280);
      const deniedReceipt = waitForRefreshReceipt(page);
      deniedPage.resolve();
      await assertVisibleInWidth(page.getByRole('alert').filter({ hasText: /access/i }), 1280);
      await deniedReceipt;
      assertRefreshReceipt(calls, primary(), 'access_denied', 'rows', 'http_error', children().at(-1));
      assert.equal(await page.locator('[data-runtime-refresh-id]').innerText(), primary().refreshId);
      assert.equal(await page.locator('[data-result-table], [data-result-diagram]').count(), 0);
      assert.equal(await refresh.count(), 0);
      assert.equal(calls.filter(({ params }) => params.refresh === '1').length, 3);
    });
  } finally {
    failedPage.resolve();
    readyPage.resolve();
    deniedPage.resolve();
    obsolete.resolve();
  }
});

test('dynamic refresh sends a network-failure receipt when the primary response is lost', async () => {
  await withViewer({ kind: 'dynamic', respond: ({ params }) => params.refresh === '1' ? { abort: true } :
    shellPayload(undefined, [ordinary], { cache: { enabled: true, status: 'ready' } })
  }, async (page, calls) => {
    await assertVisibleInWidth(page.getByText('Ordinary row', { exact: true }), 1280);
    await Promise.all([waitForRefreshReceipt(page), page.getByRole('button', { name: 'Refresh', exact: true }).click()]);
    const primary = calls.find(({ params }) => params.refresh === '1');
    assertRefreshReceipt(calls, primary, 'display_preserved', 'run', 'network_error', primary);
    assert.equal(await page.locator('[data-runtime-refresh-id]').innerText(), primary.refreshId);
    assert.equal(await page.getByText('Ordinary row', { exact: true }).isVisible(), true);
  });
});

for (const status of [404, 410]) test(`dynamic refresh reports a cleared display after HTTP ${status}`, async () => {
  await withViewer({ kind: 'dynamic', respond: ({ params }) => params.refresh === '1' ? {
    status, headers: capturedRefreshHeaders, body: { success: false }
  } : shellPayload(undefined, [ordinary], { cache: { enabled: true, status: 'ready' } }) }, async (page, calls) => {
    await assertVisibleInWidth(page.getByText('Ordinary row', { exact: true }), 1280);
    await Promise.all([waitForRefreshReceipt(page), page.getByRole('button', { name: 'Refresh', exact: true }).click()]);
    const primary = calls.find(({ params }) => params.refresh === '1');
    assertRefreshReceipt(calls, primary, 'display_cleared', 'run', 'http_error', primary);
    assert.equal(await page.getByText('Ordinary row', { exact: true }).count(), 0);
    assert.equal(await page.locator('[data-runtime-refresh-id]').innerText(), primary.refreshId);
  });
});

test('dynamic refresh reports an unconfirmed display if render fails after replacing the DOM', async () => {
  await withViewer({ kind: 'dynamic', respond: ({ params }) => params.refresh === '1' ? {
    headers: capturedRefreshHeaders, body: shellPayload(undefined, [{ ...ordinary, rows: [{ value: 'New row' }] }], {
      cache: { enabled: true, status: 'refresh' }
    })
  } : shellPayload(undefined, [ordinary], { cache: { enabled: true, status: 'ready' } }) }, async (page, calls) => {
    await assertVisibleInWidth(page.getByText('Ordinary row', { exact: true }), 1280);
    await page.locator('#app').evaluate((app) => {
      app.querySelectorAll = function (selector) {
        if (selector === '[data-cmdp-model-view]' && this.textContent.includes('New row')) {
          delete this.querySelectorAll;
          throw new Error('Test render failure after DOM replacement');
        }
        return Element.prototype.querySelectorAll.call(this, selector);
      };
    });
    await Promise.all([waitForRefreshReceipt(page), page.getByRole('button', { name: 'Refresh', exact: true }).click()]);
    const primary = calls.find(({ params }) => params.refresh === '1');
    assertRefreshReceipt(calls, primary, 'display_unconfirmed', 'render', 'unexpected_response');
    await assertVisibleInWidth(page.getByRole('alert').filter({ hasText: 'Could not display the refreshed report' }), 1280);
    assert.equal(await page.getByText('Ordinary row', { exact: true }).count(), 0);
    assert.equal(await page.locator('[data-runtime-refresh-id]').innerText(), primary.refreshId);
  });
});

test('dynamic refresh reports cancellation when filters change during page preparation', async () => {
  const holdPage = deferred();
  try {
    await withViewer({ kind: 'dynamic', async respond(call) {
      if (!call.query) return { body: shellPayload({ kind: 'dynamic' }, [all], {
        cache: { enabled: true, status: call.refreshId ? 'refresh' : 'ready' }
      }), headers: call.refreshId ? capturedRefreshHeaders : undefined };
      if (call.refreshId) await holdPage.promise;
      return rowPage(call.query, [call.refreshId ? 'Obsolete refresh' : call.query.search || 'Original row']);
    } }, async (page, calls) => {
      await page.getByText('Original row', { exact: true }).waitFor();
      await Promise.all([
        page.waitForRequest((request) => tableQuery(request)?.op === 'rows' && request.headers()['x-cmdp-refresh-id']),
        page.getByRole('button', { name: 'Refresh', exact: true }).click()
      ]);
      const primary = calls.find(({ params }) => params.refresh === '1');
      await page.getByRole('searchbox', { name: 'Search table' }).fill('New filter');
      await page.getByText('New filter', { exact: true }).waitFor();
      const receipt = waitForRefreshReceipt(page);
      holdPage.resolve();
      await receipt;
      const child = calls.find(({ query, refreshId }) => query?.op === 'rows' && refreshId === primary.refreshId);
      assert.ok(child);
      assertRefreshReceipt(calls, primary, 'cancelled', 'rows', 'none', child);
      await assertVisibleInWidth(page.getByRole('alert').filter({ hasText: 'Refresh cancelled' }), 1280);
      assert.equal(await page.getByText('Obsolete refresh', { exact: true }).count(), 0);
    });
  } finally {
    holdPage.resolve();
  }
});

for (const missingAt of ['dependents', 'rows']) {
  test('dynamic Refresh recovers a disappeared selector reported by ' + missingAt, async () => {
    const oldKey = 'k_' + 'A'.repeat(43);
    const newKey = 'k_' + 'B'.repeat(43);
    const owner = grouped(keyed);
    const dependent = { ...ordinary, viewerBlock: 'table-2', viewerSelectors: [owner.name] };
    const block = (value, awaitingSelection) => ({ ...dependent, rows: [{ value }], awaitingSelection });
    const unavailable = { status: 404, body: { code: 'table_key_unavailable', diagnostics: { selectorOwner: { table: owner.name } } } };
    let refreshed = false;
    await withViewer({ kind: 'dynamic', respond: ({ params, query: q }) => {
      if (!q) {
        refreshed ||= params.refresh === '1';
        return shellPayload({ kind: 'dynamic' }, [all, owner, block('No selection', true)], {
          cache: { enabled: true, status: refreshed ? 'refresh' : 'ready' }
        });
      }
      if (q.op === 'options') return { items: [refreshed ? { key: newKey, label: 'Replacement' } : { key: oldKey, label: 'Old object' }],
        total: 1, offset: q.offset, limit: q.limit };
      if (q.op === 'dependents') {
        const key = q.selections[0]?.[1];
        if (refreshed && key === oldKey && missingAt === 'dependents') return unavailable;
        return shellPayload({ kind: 'dynamic' }, [block(key === newKey ? 'Replacement dependent' : 'Old dependent', !key)]);
      }
      if (q.table === all.name) return rowPage(q, [refreshed ? 'Independent fresh' : 'Independent old'], { viewId: 'all' });
      if (refreshed && q.key === oldKey) return unavailable;
      return rowPage(q, [q.key === newKey ? 'Replacement rows' : 'Old rows'], { viewId: 'keyed' });
    } }, async (page, calls) => {
      const region = page.getByRole('region', { name: owner.name });
      const cell = (name) => page.getByRole('cell', { name, exact: true });
      const picker = action(region, 'picker');
      const rows = viewButton(viewGroup(region), 'rows', 'Rows');
      await picker.click();
      await region.getByRole('button', { name: 'Old object', exact: true }).click();
      await cell('Old rows').waitFor();
      await cell('Old dependent').waitFor();
      await rows.click();
      await cell('Old rows').waitFor();
      const start = calls.length;
      await page.locator('[data-action="runtime-refresh"]').press('Enter');
      const choose = action(region, 'choose');
      await assertVisibleInWidth(choose, 1280);
      assert.equal(await choose.evaluate((button) => button === document.activeElement), true);
      assert.equal(await picker.getAttribute('aria-expanded'), 'false');
      assert.equal(await picker.textContent(), 'Select an object');
      await assertViewMode(viewButton(viewGroup(region), 'summary', 'Summary'), rows, 'summary');
      assert.equal(await rows.isDisabled(), true);
      await assertVisibleInWidth(cell('Independent fresh'), 1280);
      assert.equal(await cell('Old rows').count(), 0);
      assert.equal(await cell('Old dependent').count(), 0);
      assert.equal(await page.locator('[data-runtime-refresh-notice="failed"]').count(), 0);
      const queries = calls.slice(start).map(({ query }) => query).filter(Boolean);
      assert.deepEqual(queries.filter(({ op }) => op === 'dependents').map(({ changed, selections }) => [changed, selections]),
        [[[owner.name], [[owner.name, oldKey]]], [[owner.name], []]]);
      assert.equal(queries.filter(({ key }) => key === oldKey).length, missingAt === 'rows' ? 1 : 0);
      assert.equal(queries.filter(({ op }) => op === 'options').length, 1);
      await choose.press('Enter');
      await region.getByRole('button', { name: 'Replacement', exact: true }).press('Enter');
      await assertVisibleInWidth(cell('Replacement rows'), 1280);
      await assertVisibleInWidth(cell('Replacement dependent'), 1280);
    });
  });
}

test('dynamic Refresh retains the other selection when only the second selector expired', async () => {
  const left = table('First selector', 'key');
  const right = table('Second selector', 'key');
  const keys = { [left.name]: 'k_' + 'A'.repeat(43), [right.name]: 'k_' + 'B'.repeat(43) };
  const block = { ...ordinary, viewerBlock: 'table-2', viewerSelectors: [left.name, right.name] };
  const dependent = (selections) => ({ ...block, awaitingSelection: selections.length !== 2 });
  let refreshed = false;
  await withViewer({ kind: 'dynamic', respond: ({ params, query }) => {
    if (!query) {
      refreshed ||= params.refresh === '1';
      return shellPayload({ kind: 'dynamic' }, [left, right, dependent([])], {
        cache: { enabled: true, status: refreshed ? 'refresh' : 'ready' }
      });
    }
    if (query.op === 'options') return {
      items: [{ key: keys[query.table], label: query.table + ' choice' }], total: 1, offset: query.offset, limit: query.limit
    };
    if (query.op === 'dependents') {
      if (refreshed && query.selections.some(([name]) => name === right.name)) return { status: 404, body: {
        reason: 'table_key_unavailable', diagnostics: { selectorOwner: { table: right.name } }
      } };
      return shellPayload({ kind: 'dynamic' }, [dependent(query.selections)]);
    }
    return rowPage(query, [query.table + (refreshed ? ' fresh' : ' original')], { viewId: query.table });
  } }, async (page, calls) => {
    const region = (owner) => page.getByRole('region', { name: owner.name });
    for (const owner of [left, right]) {
      await action(region(owner), 'picker').click();
      await region(owner).getByRole('button', { name: owner.name + ' choice' }).click();
      await region(owner).getByRole('cell', { name: owner.name + ' original' }).waitFor();
    }
    const start = calls.length;
    await page.locator('[data-action="runtime-refresh"]').press('Enter');
    await region(left).getByRole('cell', { name: left.name + ' fresh' }).waitFor();
    assert.equal(await action(region(left), 'picker').textContent(), left.name + ' choice');
    assert.equal(await action(region(right), 'picker').textContent(), 'Select an object');
    const refreshQueries = calls.slice(start).map(({ query }) => query).filter((query) => query?.op === 'dependents');
    assert.deepEqual(refreshQueries.map((query) => query.selections), [
      [[left.name, keys[left.name]], [right.name, keys[right.name]]],
      [[left.name, keys[left.name]]]
    ]);
  });
});

test('dynamic viewer separates table views and rejects late keyed rows', async () => {
  let expire = false;
  let unblockFirst;
  let finishFirst;
  const firstFinished = new Promise((resolve) => { finishFirst = resolve; });
  let startedFirst;
  const firstStarted = new Promise((resolve) => { startedFirst = resolve; });
  const slow = new Promise((resolve) => { unblockFirst = resolve; });
  await withViewer({ kind: 'dynamic', async respond(call) {
    const q = call.query;
    if (!q) return shellPayload({ kind: 'dynamic', viewId: 'root-view' }, [ordinary, keyed, all]);
    if (q.op === 'options') {
      const items = q.search ? [{ key: 'typed:&+/', label: 'Second' }] : [{ key: 'slow', label: 'First' }];
      return { items, total: q.search ? 1 : 400, offset: q.offset, limit: q.limit };
    }
    if (q.table === all.name) return rowPage(q, ['All table data'], { viewId: 'all-view' });
    if (q.key === 'slow') { startedFirst(); await slow; finishFirst(); return rowPage(q, ['Late row'], { viewId: 'slow-view' }); }
    if (expire && q.viewId) return { status: 409, body: { reason: 'table_view_expired' } };
    return rowPage(q, ['Keyed row ' + q.offset], { viewId: 'keyed-view', total: 61, groupIds: ['group-' + q.offset], incomplete: Boolean(q.search) });
  } }, async (page, calls) => {
    const scoped = page.getByRole('region', { name: keyed.name });
    await page.getByText('All table data', { exact: true }).waitFor();
    await page.getByText('Ordinary row', { exact: true }).waitFor();
    assert.equal(calls.some((call) => call.query?.table === keyed.name), false);
    assert.equal(calls[0].params.cmdpTableShell, '1');
    assert.equal(calls.find((call) => call.query?.table === all.name).query.viewId, 'root-view');
    const d2 = new URL(await page.locator('[data-d2-source-download]').getAttribute('href'), origin);
    assert.equal(d2.searchParams.has('cmdpTableShell'), false);
    assert.equal(d2.searchParams.get('snapshotParams'), typed);
    await action(scoped, 'picker').click();
    await action(scoped, 'options-next').click();
    await scoped.getByText('11–20 of 400', { exact: true }).waitFor();
    const optionSearch = scoped.getByRole('searchbox', { name: 'Search objects' });
    await optionSearch.press('ArrowDown');
    await scoped.getByRole('button', { name: 'First' }).press('Enter');
    await firstStarted;
    await action(scoped, 'picker').click();
    await optionSearch.fill('second');
    await scoped.getByRole('button', { name: 'Second' }).click();
    await scoped.getByText('Keyed row 0', { exact: true }).waitFor();
    unblockFirst();
    await firstFinished;
    await action(scoped, 'rows-next').click();
    await scoped.getByText('Keyed row 50', { exact: true }).waitFor();
    assert.equal(await page.getByText('Late row', { exact: true }).count(), 0);
    await action(scoped, 'sort').click();
    await scoped.locator('[aria-sort="ascending"]').waitFor();
    await scoped.getByRole('searchbox', { name: 'Search table' }).fill('tcp');
    await scoped.getByText('The table is incomplete.', { exact: false }).waitFor();
    const queries = calls.filter((call) => call.query);
    assert.ok(queries.every((call) => call.path === api + '/templates/Report/table-page' && call.method === 'GET' &&
      call.params.snapshotParams === typed && call.params.region === 'url-value' && call.params.root === 'Root_A' &&
      !('key' in call.params) && !('offset' in call.params) && !('cmdpTableShell' in call.params) &&
      call.query.limit === (call.query.op === 'options' ? 10 : 50)));
    const keyedRows = queries.filter(({ query }) => query.table === keyed.name && query.op === 'rows');
    assert.deepEqual(keyedRows.slice(0, 3).map(({ query: q }) => [q.key, q.offset, q.viewId]), [
      ['slow', 0, undefined], ['typed:&+/', 0, undefined], ['typed:&+/', 50, 'keyed-view']
    ]);
    assert.deepEqual(keyedRows.slice(-2).map(({ query: q }) => [q.sort, q.direction, q.search, q.viewId]), [
      ['value', 'asc', '', 'keyed-view'], ['value', 'asc', 'tcp', 'keyed-view']
    ]);
    expire = true;
    await action(scoped, 'rows-next').click();
    await scoped.getByText('This table view has expired.', { exact: false }).waitFor();
    await action(scoped, 'reopen').click();
    await scoped.getByText('Keyed row 0', { exact: true }).waitFor();
    const reopened = calls.findLast((call) => call.query?.table === keyed.name && call.query.op === 'rows').query;
    assert.deepEqual([reopened.key, reopened.search, reopened.viewId], ['typed:&+/', 'tcp', undefined]);
    assert.deepEqual(calls.filter(({ query }) => query?.op === 'details'), []);
  });
});

test('Viewer keeps the domain failure in the tooltip during keyed selection recovery until retry', async () => {
  let options = 0;
  await withViewer({ kind: 'dynamic', respond: ({ query }) => {
    if (!query) return shellPayload({ kind: 'dynamic', pageSize: 1 }, [keyed], {
      cache: { enabled: true, status: 'ready', resultScopeReason: 'paged_viewer' }
    });
    if (query.op === 'options') {
      if (++options === 2) return { status: 422, headers: { 'X-Request-ID': 'recovery-options' }, body: {
        reason: 'report_class_access_unconfirmed', diagnostics: { classAccess: {
          reason: 'domain_endpoints_unconfirmed',
          accessIssue: { kind: 'domain', mode: 'permissionOnly', domain: 'AssetSite', issue: 'domain_endpoint_disabled' }
        } }
      } };
      return { items: [{ key: 'one', label: 'First' }], total: 1, offset: query.offset, limit: query.limit };
    }
    if (query.offset) return { status: 409, body: { reason: 'table_view_expired' } };
    return rowPage(query, [options === 1 ? 'Original row' : 'Restored row'], {
      viewId: 'keyed-view', total: 2, pageCache: { status: 'hit' }
    });
  } }, async (page) => {
    await action(page, 'picker').click();
    await page.getByRole('button', { name: 'First', exact: true }).click();
    await page.getByText('Original row', { exact: true }).waitFor();
    await action(page, 'rows-next').click();
    await action(page, 'reopen').click();
    const alert = page.getByRole('alert').filter({ hasText: 'recovery-options' });
    await alert.waitFor();
    assert.match(await alert.innerText(), /Domain AssetSite: The class is disabled/);
    const refresh = page.locator('[data-action="runtime-refresh"]');
    const tooltip = page.locator('[data-runtime-cache-tooltip]');
    await refresh.focus();
    await assertVisibleInWidth(tooltip, 1280);
    assert.match(await tooltip.innerText(), /Options: Domain AssetSite: The class is disabled.*recovery-options/);
    await page.keyboard.press('Escape');
    await action(page, 'reopen').click();
    await page.getByText('Restored row', { exact: true }).waitFor();
    await refresh.focus();
    assert.match(await tooltip.innerText(), /Table: Loaded from cache/);
    assert.doesNotMatch(await tooltip.innerText(), /AssetSite|recovery-options/);
  });
});

test('diagram-only output does not mount or load paged tables', async () => {
  await withViewer({ kind: 'dynamic', async respond(call) {
    assert.equal(call.query, null);
    return shellPayload({ kind: 'dynamic' }, [], { result: { outputMode: 'diagrams', tables: [keyed, all], diagrams: [diagram] } });
  } }, async (page, calls) => {
    const output = page.locator('[data-result-diagram]');
    await output.waitFor();
    assert.ok((await output.boundingBox()).height > 0);
    assert.equal(await page.locator('[data-large-table]').count(), 0);
    assert.equal(calls.filter((call) => call.query).length, 0);
  });
});

test('Viewer presentation: hideTitle keeps ordinary and paged regions named and controls visible', async () => {
  const regular = { ...ordinary, title: 'Local inventory', presentation: { hideTitle: true } };
  const paged = grouped(all);
  paged.title = 'Full inventory';
  paged.presentation.hideTitle = true;
  await withViewer({ kind: 'dynamic', respond: ({ query }) => query
    ? rowPage(query, ['Paged row'], { viewId: 'view' })
    : shellPayload({ kind: 'dynamic' }, [regular, paged])
  }, async (page) => {
    const regions = page.getByRole('region', { name: /\S/ });
    const local = regions.and(page.locator('[data-viewer-rows]'));
    const remote = regions.and(page.locator('[data-large-table]'));
    const rows = remote.getByRole('group', { name: /\S/ }).and(remote.locator('[data-viewer-rows]'));
    await assertVisibleInWidth(local.getByText('Ordinary row'), 1280);
    assert.equal(await local.getAttribute('tabindex'), '0');
    await assertVisibleInWidth(page.locator('[data-result-filter]'), 1280);
    await assertVisibleInWidth(local.getByRole('button', { name: /^Value/ }), 1280);
    await assertVisibleInWidth(rows.getByText('Paged row'), 1280);
    assert.equal(await rows.getAttribute('tabindex'), '0');
    await assertVisibleInWidth(viewGroup(remote), 1280);
    await assertVisibleInWidth(remote.getByRole('searchbox', { name: 'Search table' }), 1280);
    await assertVisibleInWidth(action(remote, 'sort'), 1280);
    await assertVisibleInWidth(action(remote, 'rows-next'), 1280);
    const titles = page.locator('[data-result-table] h3').or(page.getByText(regular.title)).or(page.getByText(paged.title));
    // Playwright also considers a clipped 1px screen-reader label visible.
    const visibleTitles = await titles.filter({ visible: true }).evaluateAll((nodes) =>
      nodes.filter((node) => node.offsetWidth > 1 && node.offsetHeight > 1).map((node) => node.textContent));
    assert.deepEqual(visibleTitles, []);
  });
});

for (const paged of [false, true]) {
  test('Viewer local filters combine full-model facets, exact and empty values; autoPage=' + paged, async () => {
    const report = { ...ordinary, columns: ['site', 'Code', 'value'], ...(paged ? { autoPageSize: 2 } : {}),
      presentation: { splitSubtables: true, groupBy: 'site', hideGroupColumn: true, sortable: false },
      rows: [
        { site: 'West', Code: 'A', value: 'Alpha' }, { site: 'West', Code: 'A', value: 'Beta' },
        { site: 'West', Code: 'a', value: 'Beta' }, { site: 'West', Code: null, value: 'Blank' },
        { site: 'West', Code: 'B', value: 'Gamma' }, { site: 'East', Code: 'C', value: 'Beta' }
      ] };
    await withViewer({ kind: 'dynamic', respond: () => shellPayload(undefined, [report]) }, async (page, calls) => {
      const search = page.locator('[data-result-filter]');
      const summary = page.locator('[data-filter-summary]');
      const code = page.locator('[data-viewer-column-filter="Code"]:visible').first();
      const options = page.locator('[data-filter-option]');
      const apply = page.locator('[data-filter-apply]');
      const cells = () => page.getByRole('cell').allTextContents();
      await search.fill('\uff37EST');
      assert.equal(await summary.textContent(), 'Showing 5 of 6');
      assert.equal(await page.locator('[data-viewer-column-filter="site"], [data-result-sort]').count(), 0);
      if (paged) await action(page, 'rows-next').click();
      await code.click();
      await options.first().waitFor();
      assert.deepEqual(await options.evaluateAll((nodes) => nodes.map((node) =>
        [node.value, node.checked, node.parentElement.querySelector('small').textContent])), [
        ['', true, '1'], ['A', true, '2'], ['a', true, '1'], ['B', true, '1']
      ]);
      await page.locator('[data-filter-all]').uncheck();
      await page.locator('[data-filter-option][value="a"]').check();
      await apply.click();
      assert.deepEqual(await cells(), ['a', 'Beta']);
      assert.equal(await summary.textContent(), 'Showing 1 of 6');
      assert.equal(await code.getAttribute('aria-pressed'), 'true');
      if (paged) assert.equal(await action(page, 'rows-prev').isDisabled(), true);
      await page.locator('[data-viewer-column-filter="value"]:visible').click();
      await page.locator('[data-filter-contains]').fill('\uff22ET');
      await apply.click();
      await code.click();
      await options.first().waitFor();
      assert.deepEqual(await options.evaluateAll((nodes) => nodes.map((node) => [node.value, node.checked])), [['A', false], ['a', true]]);
      await page.locator('[data-filter-option][value="a"]').uncheck();
      await apply.click();
      assert.deepEqual(await cells(), []);
      assert.equal(await summary.textContent(), 'Showing 0 of 6');
      await page.getByText('No matching rows.', { exact: true }).waitFor();
      assert.equal(await code.evaluate((button) => button === document.activeElement), true);
      assert.equal(await page.locator('.result-subtitle:visible').count(), 0);
      await page.locator('[data-filter-clear]').click();
      assert.equal(await search.inputValue(), '');
      assert.equal(await summary.textContent(), 'Showing 6 of 6');
      await code.click();
      await page.locator('[data-filter-all]').uncheck();
      await page.locator('[data-filter-option][value=""]').check();
      await apply.click();
      assert.deepEqual(await cells(), ['', 'Blank']);
      await code.click();
      await page.locator('[data-filter-values-search]').fill('\uff23');
      await page.locator('[data-filter-option][value="C"]').waitFor();
      assert.equal(await options.count(), 1);
      await page.keyboard.press('Escape');
      await search.fill('x'.repeat(257));
      assert.equal((await search.inputValue()).length, 256);
      assert.equal(await summary.textContent(), 'Showing 0 of 6');
      assert.ok(calls.every((call) => !call.query));
    });
  });
}

test('Viewer local refresh reapplies search, column filters and sort to new rows until filtering is disabled', async () => {
  let refresh = 0;
  await withViewer({ kind: 'dynamic', respond({ params }) {
    if (params.refresh === '1') refresh++;
    const values = ['Asset 1', 'Asset 2', 'Other 2', 'Asset 12'];
    const report = { ...ordinary, rows: values.map((value) => ({ value: value + ' v' + refresh })),
      ...(refresh === 1 ? { autoPageSize: 1 } : {}), presentation: { filters: refresh < 2 } };
    return shellPayload(undefined, [report], { cache: { enabled: true, status: refresh ? 'refresh' : 'ready' } });
  } }, async (page) => {
    const search = page.locator('[data-result-filter]');
    const reload = page.locator('[data-action="runtime-refresh"]');
    await search.fill('Asset');
    await page.locator('[data-viewer-column-filter="value"]').click();
    await page.locator('[data-filter-contains]').fill('2');
    await page.locator('[data-filter-apply]').click();
    await page.locator('[data-result-sort]').click();
    assert.deepEqual(await page.getByRole('cell').allTextContents(), ['Asset 12 v0', 'Asset 2 v0']);
    await reload.click();
    await page.getByRole('cell', { name: 'Asset 12 v1' }).waitFor();
    assert.equal(await search.inputValue(), 'Asset');
    assert.equal(await page.locator('[data-filter-summary]').textContent(), 'Showing 2 of 4');
    assert.equal(await page.locator('th').getAttribute('aria-sort'), 'descending');
    await action(page, 'rows-next').click();
    assert.deepEqual(await page.getByRole('cell').allTextContents(), ['Asset 2 v1']);
    await reload.click();
    await page.getByRole('cell', { name: 'Other 2 v2' }).waitFor();
    assert.equal(await page.getByRole('cell').count(), 4);
    assert.equal(await page.locator('th').getAttribute('aria-sort'), 'descending');
    assert.equal(await page.locator('[data-result-filter], [data-viewer-column-filter], [data-filter-summary]').count(), 0);
  });
});

test('Viewer refresh across the automatic paging threshold keeps filters, order, counts and CSV both ways', async () => {
  const versions = ['initial', 'paged', 'fresh'];
  let revision = 0;
  let index;
  await withViewer({ kind: 'dynamic', respond({ params, query }) {
    if (query?.op === 'exportCsv') return { csv: Array.from(reportCsvChunks(queryLargeTableExport(index, query))).join('') };
    if (query) return { ...queryLargeTablePage(index, query), viewId: 'paged' };
    if (params.refresh === '1') revision++;
    const values = ['Asset 2', 'Asset 12', 'Other 2', 'Asset 4'];
    if (revision === 1) values.push('Asset 22');
    const rows = values.map((value) => ({ value: value + ' ' + versions[revision] }));
    const paged = rows.length > 4;
    const report = paged ? { ...ordinary, rows: [], autoPageThreshold: 4, presentation: all.presentation } : { ...ordinary, rows };
    if (paged) index = buildLargeTableIndex({ ...report, rows }, []);
    return shellPayload(paged ? { kind: 'dynamic', pageSize: 2, viewId: 'paged' } : undefined, [], {
      cache: { enabled: true, status: revision ? 'refresh' : 'ready' },
      result: { presentation: { csvExport: true }, tables: [report] }
    });
  } }, async (page) => {
    const refresh = page.locator('[data-action="runtime-refresh"]');
    const search = page.locator('[data-result-filter], [data-large-row-search]');
    const filter = page.locator('[data-viewer-column-filter="value"]');
    async function check(rev, numbers, total, order) {
      const values = numbers.map((number) => 'Asset ' + number + ' ' + versions[rev]);
      await assertVisibleInWidth(search, 1280);
      assert.equal(await search.inputValue(), 'Asset');
      assert.equal(await filter.getAttribute('aria-pressed'), 'true');
      assert.equal(await page.locator('th').getAttribute('aria-sort'), order);
      assert.deepEqual(await page.getByRole('cell').allTextContents(), values.slice(0, 2));
      assert.equal(await page.locator('[data-filter-summary]').innerText(), 'Showing ' + values.length + ' of ' + total);
      await page.locator('[data-viewer-csv]').click();
      const filtered = page.locator('[data-csv-choice="filtered"]');
      assert.equal(await filtered.locator('strong').innerText(), String(values.length));
      assert.equal(await page.locator('[data-csv-choice="all"] strong').innerText(), String(total));
      assert.equal(await readCsvDownload(page, filtered), '\ufeff"Value"\r\n' + values.map((value) => '"' + value + '"\r\n').join(''));
    }
    await search.fill('Asset');
    await filter.click();
    await page.locator('[data-filter-contains]').fill('2');
    await page.locator('[data-filter-apply]').click();
    await page.locator('[data-result-sort]').click();
    await check(0, [12, 2], 4, 'descending');
    await refresh.click();
    await page.locator('[data-large-rows] td').first().waitFor();
    await check(1, [22, 12, 2], 5, 'descending');
    await action(page, 'sort').click();
    await page.locator('th[aria-sort="ascending"]').waitFor();
    await refresh.click();
    await page.locator('[data-result-sort]').waitFor();
    await check(2, [2, 12], 4, 'ascending');
  });
});

test('Viewer refresh drops removed column filters and sort before the first automatic page request', async () => {
  const report = { ...ordinary, columns: ['value', 'team'], rows: [{ value: 'Asset 1', team: 'Blue' }, { value: 'Asset 2', team: 'Red' }] };
  const paged = { ...all, name: report.name, autoPageThreshold: 2 };
  const index = buildLargeTableIndex({ ...paged, rows: [...report.rows, { value: 'Asset 12' }] }, []);
  await withViewer({ kind: 'dynamic', respond({ params, query }) {
    if (query) return { ...queryLargeTablePage(index, query), viewId: 'paged' };
    const refreshed = params.refresh === '1';
    return shellPayload(refreshed ? { kind: 'dynamic', pageSize: 2, viewId: 'paged' } : undefined, [refreshed ? paged : report],
      { cache: { enabled: true, status: refreshed ? 'refresh' : 'ready' } });
  } }, async (page, calls) => {
    for (const [column, text] of [['team', 'Blue'], ['value', '1']]) {
      await page.locator('[data-viewer-column-filter="' + column + '"]').click();
      await page.locator('[data-filter-contains]').fill(text);
      await page.locator('[data-filter-apply]').click();
    }
    await page.locator('[data-result-sort="team"]').click();
    await page.locator('[data-action="runtime-refresh"]').click();
    await assertVisibleInWidth(page.getByRole('cell', { name: 'Asset 12' }), 1280);
    const first = calls.find(({ query }) => query?.op === 'rows').query;
    assert.deepEqual(first.columnFilters, [{ column: 'value', contains: '1' }]);
    assert.equal(first.sort, undefined);
    assert.equal(first.direction, undefined);
    assert.equal(await page.locator('[data-filter-summary]').innerText(), 'Showing 2 of 3');
  });
});

test('Viewer refresh discards a pending automatic page when the local search changes', async () => {
  const pending = deferred();
  try {
    await withViewer({ kind: 'dynamic', async respond({ params, query }) {
      if (query) {
        await pending.promise;
        return rowPage(query, ['Obsolete page']);
      }
      if (params.refresh === '1') return shellPayload({ kind: 'dynamic', viewId: 'paged' },
        [{ ...all, name: ordinary.name, autoPageThreshold: 1 }], { cache: { enabled: true, status: 'refresh' } });
      return shellPayload(undefined, [ordinary], { cache: { enabled: true, status: 'ready' } });
    } }, async (page) => {
      await Promise.all([
        page.waitForRequest((request) => tableQuery(request)?.op === 'rows'),
        page.locator('[data-action="runtime-refresh"]').click()
      ]);
      const search = page.locator('[data-result-filter]');
      await search.fill('Ordinary');
      pending.resolve();
      await assertVisibleInWidth(page.getByRole('alert').filter({ hasText: 'Refresh cancelled' }), 1280);
      assert.equal(await search.inputValue(), 'Ordinary');
      assert.deepEqual(await page.getByRole('cell').allTextContents(), ['Ordinary row']);
    });
  } finally {
    pending.resolve();
  }
});

test('Viewer local and paged dependent filters survive refresh for the same object but reset for a new selection', async () => {
  const items = ['A', 'B'].map((id) => ({ key: 'k_' + id.repeat(43), label: 'Object ' + id }));
  const dependent = { ...ordinary, viewerBlock: 'table-1', viewerSelectors: [keyed.name] };
  const remote = { ...all, viewerBlock: 'table-2', viewerSelectors: [keyed.name] };
  let generation = 0;
  await withViewer({ kind: 'dynamic', respond({ query, params }) {
    if (!query) return shellPayload({ kind: 'dynamic' }, [keyed, { ...dependent, awaitingSelection: true }, { ...remote, awaitingSelection: true }], {
      cache: { enabled: true, status: params.refresh === '1' ? 'refresh' : 'ready' }
    });
    if (query.op === 'options') return { items, total: items.length, offset: 0, limit: query.limit };
    if (query.op === 'dependents') {
      const label = query.selections[0][1] === items[0].key ? 'A' : 'B';
      const rows = [{ value: label + ' visible ' + (++generation) }, { value: label + ' other' }];
      return shellPayload({ kind: 'dynamic' }, [{ ...dependent, rows }, remote]);
    }
    if (query.op === 'filterValues') return { items: [], total: 0, offset: 0, limit: 50 };
    if (query.table === remote.name) return rowPage(query, ['Page ' + generation + (query.columnFilters ? ' filtered' : ' all')], { viewId: 'remote' });
    return rowPage(query, ['Owner row'], { viewId: 'keyed' });
  } }, async (page) => {
    const owner = page.getByRole('region', { name: keyed.name });
    const grid = page.getByRole('region', { name: remote.name });
    const block = page.locator('[data-viewer-block="table-1"]');
    const search = block.locator('[data-result-filter]');
    const column = block.locator('[data-viewer-column-filter="value"]');
    async function select(label) {
      await action(owner, 'picker').click();
      await owner.getByRole('button', { name: label, exact: true }).and(action(owner, 'option')).click();
    }
    await select('Object A');
    await grid.locator('[data-viewer-column-filter]').click();
    await page.locator('[data-filter-contains]').fill('Page');
    await page.locator('[data-filter-apply]').click();
    await grid.getByText('Page 1 filtered').waitFor();
    await search.fill('A');
    await column.click();
    await page.locator('[data-filter-contains]').fill('visible');
    await page.locator('[data-filter-apply]').click();
    await page.locator('[data-action="runtime-refresh"]').click();
    await block.getByText('A visible 2', { exact: true }).waitFor();
    await grid.getByText('Page 2 filtered').waitFor();
    assert.equal(await search.inputValue(), 'A');
    assert.equal(await column.getAttribute('aria-pressed'), 'true');
    assert.equal(await block.getByRole('cell').count(), 1);
    await select('Object B');
    await block.getByText('B other', { exact: true }).waitFor();
    await grid.getByText('Page 3 all').waitFor();
    assert.equal(await search.inputValue(), '');
    assert.equal(await column.getAttribute('aria-pressed'), 'false');
    assert.deepEqual(await block.getByRole('cell').allTextContents(), ['B visible 3', 'B other']);
  });
});

test('Viewer presentation: hideGroupColumn keeps subtitles, row links, sorting and filtering in split tables', async () => {
  const report = { ...ordinary, columns: ['site', 'value', 'rank'], columnLabels: { site: 'Site', value: 'Value', rank: 'Rank' },
    presentation: { splitSubtables: true, groupBy: 'site', hideGroupColumn: true, groupTitleTemplate: 'Site: ${site}',
      columnLinks: { value: { mode: 'link', urlTemplate: '/inventory/${row.site}/${row.value}' } } },
    rows: [{ site: 'West', value: 'Bravo', rank: 1 }, { site: 'West', value: 'Alpha', rank: 2 },
      { site: 'East', value: 'Charlie', rank: 3 }] };
  await withViewer({ kind: 'dynamic', respond: () => shellPayload(undefined, [report]) }, async (page) => {
    const groups = page.locator('[data-result-group]');
    const west = groups.filter({ hasText: 'Site: West' });
    await assertVisibleInWidth(west.getByText('Site: West', { exact: true }), 1280);
    await assertVisibleInWidth(groups.getByText('Site: East', { exact: true }), 1280);
    assert.deepEqual(await groups.locator('th').allTextContents(), ['Value', 'Rank', 'Value', 'Rank']);
    assert.deepEqual(await groups.locator('td').allTextContents(), ['Bravo', '1', 'Alpha', '2', 'Charlie', '3']);
    assert.equal(await west.getByRole('link', { name: 'Alpha' }).getAttribute('href'), '/inventory/West/Alpha');
    const rank = west.getByRole('button', { name: /^Rank/ });
    assert.equal(await rank.getAttribute('data-column-index'), '1');
    await rank.click();
    assert.deepEqual(await west.getByRole('link').allTextContents(), ['Alpha', 'Bravo']);
    const filter = page.locator('[data-result-filter]');
    await filter.fill('bravo');
    assert.deepEqual(await groups.getByRole('cell').allTextContents(), ['Bravo', '1']);
    assert.equal(await groups.getByText('Site: East').isVisible(), false);
    await filter.fill('east');
    assert.deepEqual(await groups.getByRole('cell').allTextContents(), ['Charlie', '3']);
  });
});

test('Auto paging: Viewer searches and sorts entire split tables without losing original links or hidden fields', async () => {
  const rows = [
    { site: 'West', value: 'Alpha', rank: 5 }, { site: 'East', value: 'Delta', rank: 2 },
    { site: 'West', value: 'Bravo', rank: 4 }, { site: 'West', value: 'Charlie', rank: 3 },
    { site: 'East', value: 'Echo', rank: 1 }
  ];
  const report = { ...ordinary, autoPageSize: 2, autoPageThreshold: 3, rows,
    columns: ['site', 'value', 'rank'], columnLabels: { value: 'Value', rank: 'Rank' },
    cellMeta: rows.map((row, index) => ({ value: { autoHref: '/cards/' + index }, rank: { sourceId: index, label: 6 - row.rank } })),
    presentation: { splitSubtables: true, groupBy: 'site', hideGroupColumn: true, groupTitleTemplate: 'Site: ${site}',
      columnLinks: { rank: { mode: 'link', urlTemplate: '/rank/${row.site}/${mysource.sourceId}', textTemplate: '${mysource.label}' } } } };
  await withViewer({ kind: 'dynamic', locale: 'ru', viewport: { width: 390, height: 750 },
    respond: () => ({ success: true, template: { code: 'Report' }, result: { tables: [report], trace: [{ type: 'callReport' }] } })
  }, async (page, calls) => {
    const grid = page.locator('[data-viewer-rows]');
    const next = page.getByRole('button', { name: 'Следующая страница' });
    const prev = page.getByRole('button', { name: 'Предыдущая страница' });
    const notice = 'Найдено 5 строк. Включён постраничный вывод, поскольку количество строк превышает 3.';
    await assertVisibleInWidth(page.getByText(notice, { exact: true }), 390);
    await assertVisibleInWidth(next, 390);
    assert.equal(await prev.isDisabled(), true);
    const values = () => grid.locator('tbody tr td:first-child').allTextContents();
    assert.deepEqual(await values(), ['Alpha', 'Bravo']);
    assert.deepEqual(await grid.locator('th').allTextContents(), ['Value', 'Rank']);
    await next.press('Enter');
    assert.deepEqual(await values(), ['Charlie', 'Delta']);
    assert.deepEqual(await grid.locator('.result-subtitle').allTextContents(), ['Site: West', 'Site: East']);
    assert.equal(await grid.getByRole('link', { name: 'Charlie' }).getAttribute('href'), '/cards/3');
    assert.equal(await grid.getByRole('link', { name: '4' }).getAttribute('href'), '/rank/East/1');
    assert.equal(await next.evaluate((button) => button === document.activeElement), true);
    await grid.getByRole('button', { name: /^Rank/ }).first().click();
    assert.deepEqual(await values(), ['Charlie', 'Bravo']);
    assert.equal(await prev.isDisabled(), true);
    await next.click();
    assert.deepEqual(await values(), ['Alpha', 'Echo']);
    await next.click();
    assert.deepEqual(await values(), ['Delta']);
    assert.equal(await next.isDisabled(), true);
    assert.equal(await prev.evaluate((button) => button === document.activeElement), true);
    const filter = page.locator('[data-result-filter]');
    await filter.fill('EAST');
    assert.deepEqual(await values(), ['Echo', 'Delta']);
    await page.getByText('1–2 из 2', { exact: true }).waitFor();
    await filter.fill('missing');
    await grid.getByText('Строки не найдены.').waitFor();
    assert.equal(await next.count(), 0);
    await filter.fill('');
    assert.deepEqual(await values(), ['Charlie', 'Bravo']);
    await grid.getByRole('button', { name: /^Rank/ }).click();
    assert.deepEqual(await values(), ['Alpha', 'Bravo']);
    assert.equal(await grid.getByRole('link', { name: 'Bravo' }).getAttribute('href'), '/cards/2');
    await grid.locator('[data-viewer-column-filter="rank"]').click();
    await page.locator('[data-filter-all]').uncheck();
    await page.locator('[data-filter-option][value="2"]').check();
    await page.locator('[data-filter-apply]').click();
    assert.deepEqual(await values(), ['Bravo']);
    assert.equal(await grid.getByRole('link', { name: '2' }).getAttribute('href'), '/rank/West/2');
    assert.ok(calls.every((call) => !call.query));
  });
});

test('Viewer sort parity: ordinary, automatic and server pages keep natural order and stable ties', async () => {
  const rows = ['A10', 'a2', null, ['A2'], 'A3', 'A2'].map((value, id) => ({ value, id }));
  const settings = { columns: ['value', 'id'], presentation: { sortColumn: 'value', sortDirection: 'asc' } };
  const local = { ...ordinary, ...settings, rows };
  const auto = { ...local, name: 'Auto', title: 'Auto', autoPageSize: 3 };
  const remote = { ...all, ...settings, presentation: { ...settings.presentation, ...all.presentation } };
  const index = buildLargeTableIndex({ ...remote, rows });
  const ids = (root) => root.locator('tbody tr td:last-child').allTextContents();
  const asc = ['1', '5', '4', '0', '3', '2'];
  const desc = ['2', '3', '0', '4', '1', '5'];
  for (const report of [local, auto, remote]) {
    await withViewer({ kind: 'dynamic', respond: ({ query }) => query
      ? { ...queryLargeTablePage(index, query), viewId: 'sort-view' }
      : shellPayload(report === remote ? { kind: 'dynamic', viewId: 'sort-view', pageSize: 3 } : undefined, [report])
    }, async (page) => {
      const root = report === remote ? page.locator('[data-large-rows]') :
        page.locator('[data-result-table]').filter({ has: page.getByRole('heading', { name: report.title, exact: true }) });
      const header = root.getByRole('button', { name: /^Value/ });
      const limit = report === local ? rows.length : 3;
      await assertVisibleInWidth(header, 1280);
      await root.locator('th[aria-sort="ascending"]').waitFor();
      assert.deepEqual(await ids(root), asc.slice(0, limit));
      await header.click();
      await root.locator('th[aria-sort="descending"]').waitFor();
      assert.deepEqual(await ids(root), desc.slice(0, limit));
      if (report !== local) {
        await action(report === remote ? page.locator('[data-large-pager]') : root, 'rows-next').click();
        await root.getByRole('cell', { name: '4', exact: true }).waitFor();
        assert.deepEqual(await ids(root), desc.slice(limit));
      }
      await header.click();
      await root.locator('th[aria-sort="ascending"]').waitFor();
      assert.deepEqual(await ids(root), asc.slice(0, limit));
    });
  }
});

test('Auto paging: merged rows restart on each page and keep grouping controls disabled', async () => {
  const report = { ...ordinary, columns: ['site', 'rack', 'value'], autoPageSize: 2, autoPageThreshold: 2,
    presentation: { rowGroupBy: ['site', 'rack'] },
    rows: ['a', 'a', 'a', 'b'].map((rack, index) => ({ site: 'West', rack, value: index + 1 })) };
  await withViewer({ kind: 'dynamic', respond: () => shellPayload(undefined, [report]) }, async (page) => {
    const grid = page.locator('[data-viewer-rows]');
    await grid.getByText('West').waitFor();
    assert.equal(await page.locator('[data-result-filter], [data-result-sort], [data-viewer-column-filter], [data-filter-summary]').count(), 0);
    const spans = () => grid.locator('[rowspan]').evaluateAll((cells) => cells.map((cell) => [cell.textContent, cell.rowSpan]));
    assert.deepEqual(await spans(), [['West', 2], ['a', 2]]);
    await page.getByRole('button', { name: 'Next page' }).click();
    assert.deepEqual(await spans(), [['West', 2], ['a', 1], ['b', 1]]);
    assert.deepEqual(await grid.locator('tr td:last-child').allTextContents(), ['3', '4']);
  });
});

test('Auto paging: keyValue keeps absolute record numbers and metadata on later pages', async () => {
  const report = { ...ordinary, mode: 'keyValue', autoPageSize: 1, autoPageThreshold: 1,
    rows: [{ value: 'First' }, { value: 'Last' }], cellMeta: { 1: { value: { autoHref: '/asset/2' } } } };
  await withViewer({ kind: 'dynamic', respond: () => shellPayload(undefined, [report]) }, async (page) => {
    await page.getByRole('button', { name: 'Next page' }).click();
    const grid = page.locator('[data-viewer-rows]');
    await assertVisibleInWidth(grid.getByRole('heading', { name: '#2' }), 1280);
    assert.equal(await page.locator('[data-result-filter], [data-viewer-column-filter], [data-filter-summary]').count(), 0);
    assert.deepEqual(await grid.locator('td').allTextContents(), ['Last']);
    assert.equal(await grid.getByRole('link', { name: 'Last' }).getAttribute('href'), '/asset/2');
  });
});

test('Auto paging: Viewer accepts up to 100 rows per page only on ordinary marked responses', async () => {
  const rows = Array.from({ length: 101 }, (_, index) => ({ value: index + 1 }));
  const report = { ...ordinary, rows, autoPageSize: 100, autoPageThreshold: 100 };
  await withViewer({ kind: 'dynamic', respond: () => shellPayload(undefined, [report]) }, async (page) => {
    const next = page.getByRole('button', { name: 'Next page' });
    await assertVisibleInWidth(next, 1280);
    assert.equal(await page.locator('[data-result-row]').count(), 100);
    await next.click();
    assert.deepEqual(await page.locator('[data-result-row]').allTextContents(), ['101']);
    const invalid = await page.evaluate((report) => {
      const cases = [undefined, '1', 0, -1, 2.5, 101].map((autoPageSize) => ({ table: { ...report, autoPageSize } }));
      cases.push({ table: { ...report, presentation: { largeTable: { mode: 'all' } } } });
      // A sibling table can have a server view; that must not disable local pagination.
      const mixed = document.createElement('template');
      mixed.innerHTML = window.reportLimitTest.actionResult({ ok: true,
        json: { tableView: { kind: 'dynamic' }, result: { tables: [report] } } });
      if (!mixed.content.querySelector('[data-auto-pager]')) return -1;
      return cases.filter(({ table, tableView }) => {
        const fixture = document.createElement('template');
        fixture.innerHTML = window.reportLimitTest.actionResult({ ok: true, json: { tableView, result: { tables: [table] } } });
        return fixture.content.querySelector('[data-auto-pager]') || fixture.content.querySelectorAll('[data-result-row]').length !== 101;
      }).length;
    }, report);
    assert.equal(invalid, 0);
  });
});

test('Auto paging: Designer Run and Extraction page the full draft even with explicit largeTable', async () => {
  const output = { name: 'assets', columns: ['Code'], presentation: { largeTable: { mode: 'all' } } };
  const template = { id: 1, code: 'Report', description: 'Report', active: true, spec: {
    version: 1, steps: [{ type: 'selectCards', className: 'Asset', as: 'assets' }], result: { tables: [output] }
  } };
  const report = { ...output, presentation: { ...output.presentation, sortColumn: 'Code', sortDirection: 'asc' },
    autoPageSize: 1, rows: ['A10', 'A3', 'A2'].map((Code) => ({ Code })) };
  await withViewer({ mode: 'designer', respond: ({ path, params }) => {
    if (path === api + '/templates') return { success: true, data: [template] };
    if (path === api + '/session') return { success: true, session: { username: 'fixture', role: 'fixture' } };
    if (path === api + '/draft/preview') return { success: true, result: {
      tables: [params.extractionSource ? { ...report, autoPageThreshold: 2 } : report]
    } };
    return { success: true, data: [] };
  } }, async (page, calls) => {
    await page.locator('[data-action="select-template"][data-code="Report"]').click();
    for (const [section, name, root] of [['run', 'visualize-editor', '#cmdp-result-section'], ['extraction', 'extract-template', '#cmdp-extraction-output']]) {
      await page.locator('a[data-designer-section="' + section + '"]').click();
      await page.locator('[data-action="' + name + '"]').click();
      const result = page.locator(root);
      const next = result.getByRole('button', { name: 'Next page' });
      await assertVisibleInWidth(next, 1280);
      if (section === 'extraction') {
        await assertVisibleInWidth(result.getByText('Found 3 rows. Pagination is enabled because the row count exceeds 2.'), 1280);
      } else {
        assert.equal(await result.getByText(/Pagination is enabled/).count(), 0);
      }
      const cells = result.locator('table tbody td');
      // Extraction shows the raw source order, Run applies presentation settings.
      assert.deepEqual(await cells.allTextContents(), [section === 'extraction' ? 'A10' : 'A2']);
      assert.equal(await result.locator('[data-viewer-rows], [data-viewer-column-filter], [data-filter-summary]').count(), 0);
      await next.click();
      await next.click();
      assert.deepEqual(await cells.allTextContents(), [section === 'extraction' ? 'A2' : 'A10']);
      assert.equal(await next.isDisabled(), true);
      await result.getByRole('button', { name: 'Previous page' }).click();
      assert.deepEqual(await cells.allTextContents(), ['A3']);
      if (section === 'run') {
        await result.getByRole('button', { name: /^Code/ }).click();
        assert.deepEqual(await cells.allTextContents(), ['A10']);
      } else {
        assert.equal(await result.locator('[data-result-sort]').count(), 0);
      }
    }
    assert.deepEqual(calls.filter((call) => call.path.endsWith('/draft/preview')).map((call) => call.params.extractionSource), [undefined, 'assets']);
    assert.ok(calls.every((call) => !call.query));
  });
});

test('Auto paging: server Viewer reports page.total only above threshold and preserves incomplete status', async () => {
  const report = { ...all, autoPageThreshold: 10 };
  await withViewer({ kind: 'dynamic', locale: 'ru', respond: ({ query }) => query
    ? rowPage(query, ['server row'], { total: query.search ? 10 : 555, incomplete: true })
    : shellPayload({ kind: 'dynamic', pageSize: 1 }, [report])
  }, async (page) => {
    const status = page.locator('[data-large-status]');
    const notice = 'Найдено 555 строк. Включён постраничный вывод, поскольку количество строк превышает 10.';
    await assertVisibleInWidth(status.filter({ hasText: notice }), 1280);
    assert.match(await status.innerText(), /Таблица неполная/);
    await page.locator('[data-large-row-search]').fill('test');
    await page.locator('[data-large-pager]').getByText('1–1 из 10').waitFor();
    assert.doesNotMatch(await status.innerText(), /Включён постраничный/);
    assert.equal(await page.locator('[data-auto-pager]').count(), 0);
  });
});

test('Viewer presentation: hideGroupColumn retains the only column and the default title', async () => {
  const report = { ...ordinary, presentation: { splitSubtables: true, groupBy: 'value', hideGroupColumn: true } };
  await withViewer({ kind: 'dynamic', respond: () => shellPayload(undefined, [report]) }, async (page) => {
    await assertVisibleInWidth(page.getByRole('heading', { name: report.title, exact: true }), 1280);
    const group = page.locator('[data-result-group]');
    await assertVisibleInWidth(group.getByRole('columnheader', { name: /Value/ }), 1280);
    await assertVisibleInWidth(group.getByRole('cell', { name: 'Ordinary row' }), 1280);
  });
});

test('paged tables use global, named and local flags in the same order as final tables', async () => {
  const named = table('Named', 'all');
  const local = { ...table('Local', 'all'), presentation: { largeTable: { mode: 'all' }, filters: false, sortable: true } };
  for (const kind of ['dynamic', 'public']) await withViewer({ kind, async respond(call) {
    if (!call.query) return { ...shellPayload({ kind, snapshotRevision: 'rev' }), result: {
      tables: [all, named, local], presentation: { filters: false, sortable: false, tables: [
        { name: named.name, filters: true, sortable: true }, { name: local.name, filters: true, sortable: false }
      ] }
    } };
    return rowPage(call.query, ['Rows for ' + call.query.table]);
  } }, async (page) => {
    for (const [name, filters, sortable] of [[all.name, false, false], [named.name, true, true], [local.name, false, true]]) {
      const region = page.getByRole('region', { name });
      await region.getByText('Rows for ' + name, { exact: true }).waitFor();
      assert.equal(await region.getByRole('searchbox', { name: 'Search table' }).count(), Number(filters), name);
      assert.equal(await action(region, 'sort').count(), Number(sortable), name);
    }
  });
});

test('with multiple visible tables, only grouped tables have separate header controls', async () => {
  const plain = table('Plain paged table', 'all');
  for (const tables of [[ordinary, grouped(all), plain], [ordinary, grouped(all), grouped(keyed), plain]]) {
    await withViewer({ kind: 'public', respond(call) {
      if (!call.query) return shellPayload({ kind: 'public', snapshotRevision: 'fixture-revision' }, tables, {
        snapshotFound: true, cache: { scope: 'staticSnapshot', snapshotRevision: 'fixture-revision' }
      });
      return rowPage(call.query, [(call.query.view === 'rows' ? 'Rows for ' : 'Data for ') + call.query.table]);
    } }, async (page, calls) => {
      await page.getByText('Ordinary row', { exact: true }).waitFor();
      const toolbar = page.locator('.snapshot-toolbar');
      await toolbar.waitFor();
      assert.equal(await viewGroup(toolbar).count(), 0);
      const visibleGrouped = tables.filter((item) => item.presentation.largeTable?.groupKeys?.length);
      assert.equal(await page.locator('[data-large-view-control]').count(), visibleGrouped.length);
      for (const item of visibleGrouped) {
        const header = page.getByRole('region', { name: item.name }).locator('.result-table-header');
        const group = viewGroup(header);
        await assertVisibleInWidth(group, 1280);
        await assertViewMode(viewButton(group, 'summary', 'Summary'), viewButton(group, 'rows', 'Rows'), 'summary');
      }
      const group = viewGroup(page.getByRole('region', { name: all.name }));
      await viewButton(group, 'rows', 'Rows').click();
      await page.getByText('Rows for ' + all.name, { exact: true }).waitFor();
      const switched = calls.filter(({ query }) => query?.view === 'rows');
      assert.deepEqual(switched.map(({ query }) => [query.table, query.op, query.snapshotRevision]), [
        [all.name, 'rows', 'fixture-revision']
      ]);
      if (visibleGrouped.length === 2) {
        const other = viewGroup(page.getByRole('region', { name: keyed.name }));
        await assertViewMode(viewButton(other, 'summary', 'Summary'), viewButton(other, 'rows', 'Rows'), 'summary');
      }
    });
  }
});

test('dynamic grouped view reuses its index when switching and aborts obsolete rows', async () => {
  const pendingSummary = deferred();
  let holdSummary = false;
  const key = 'typed:&+/';
  const viewId = 'selected-index';
  try {
    await withViewer({ kind: 'dynamic', respond: async ({ query: q }) => {
      if (!q) return shellPayload({ kind: 'dynamic', pageSize: 3 }, [grouped(keyed)]);
      if (q.op === 'options') return { items: [{ key, label: 'Selected object' }], total: 1, offset: q.offset, limit: q.limit };
      if (holdSummary && !q.view) {
        holdSummary = false;
        await pendingSummary.promise;
        return rowPage(q, ['Obsolete summary'], { viewId, groupIds: ['old-group'] });
      }
      const label = [q.view === 'rows' ? 'Row' : 'Group', q.offset, q.search || 'unfiltered', q.sort || 'unsorted'].join(' ');
      return rowPage(q, [label], { total: 8, viewId, ...(!q.view ? { groupIds: ['group-' + q.offset] } : {}) });
    } }, async (page, calls) => {
      const region = page.getByRole('region', { name: keyed.name });
      const group = viewGroup(region.locator('.result-table-header'));
      const summary = viewButton(group, 'summary', 'Summary');
      const rows = viewButton(group, 'rows', 'Rows');
      const picker = action(region, 'picker');
      const search = region.getByRole('searchbox', { name: 'Search table' });
      await group.waitFor();
      assert.equal(await summary.isDisabled(), true);
      assert.equal(await rows.isDisabled(), true);
      await picker.click();
      await region.getByRole('button', { name: 'Selected object' }).click();
      await region.getByText('Group 0 unfiltered unsorted', { exact: true }).waitFor();
      assert.equal(await rows.isEnabled(), true);
      await assertViewMode(summary, rows, 'summary');
      await search.fill('needle');
      await region.getByText('Group 0 needle unsorted', { exact: true }).waitFor();
      await action(region, 'sort').click();
      await region.getByText('Group 0 needle value', { exact: true }).waitFor();
      await action(region, 'rows-next').click();
      await region.getByText('Group 3 needle value', { exact: true }).waitFor();
      await region.getByText('Groups: 4–6 of 8', { exact: true }).waitFor();
      assert.equal(await region.getByRole('columnheader').count(), keyed.columns.length);
      assert.equal(await action(region, 'details').count(), 0);

      await summary.focus();
      await page.keyboard.press('Tab');
      assert.equal(await rows.evaluate((button) => button === document.activeElement), true);
      await page.keyboard.press('Space');
      await region.getByText('Row 0 needle value', { exact: true }).waitFor();
      await region.getByText('Rows: 1–3 of 8', { exact: true }).waitFor();
      await assertViewMode(summary, rows, 'rows');
      assert.equal(await search.inputValue(), 'needle');
      assert.equal(await picker.innerText(), 'Selected object');
      assert.equal(await region.locator('[aria-sort="ascending"]').count(), 1);
      assert.equal(await rows.evaluate((button) => button === document.activeElement), true);

      holdSummary = true;
      const [oldRequest] = await Promise.all([
        page.waitForRequest((request) => {
          const q = tableQuery(request);
          return q?.op === 'rows' && !q.view && q.offset === 0;
        }),
        summary.press('Enter')
      ]);
      await region.locator('[data-large-rows][aria-busy="true"]').waitFor({ state: 'attached' });
      await assertViewMode(summary, rows, 'summary');
      const [cancelledSummary] = await Promise.all([
        page.waitForEvent('requestfailed', (request) => request === oldRequest),
        rows.press('Enter')
      ]);
      assert.match(cancelledSummary.failure().errorText, /abort/i);
      await region.getByText('Row 0 needle value', { exact: true }).waitFor();
      pendingSummary.resolve();
      await region.locator('[data-large-rows][aria-busy]').waitFor({ state: 'detached' });
      await assertViewMode(summary, rows, 'rows');
      assert.equal(await region.getByText(/^Obsolete /).count(), 0);
      assert.deepEqual(calls.filter(({ query }) => query?.op === 'details'), []);
      const requests = calls.filter(({ query }) => query?.op === 'rows');
      assert.ok(requests.every(({ path, method, query }) => path === api + '/templates/Report/table-page' &&
        method === 'GET' && query.key === key && query.limit === 3 && !Object.hasOwn(query, 'snapshotRevision')));
      assert.deepEqual(requests.map(({ query: q }) => [q.offset, q.view, q.viewId, q.search, q.sort, q.direction]), [
        [0, undefined, undefined, '', undefined, undefined],
        [0, undefined, viewId, 'needle', undefined, undefined],
        [0, undefined, viewId, 'needle', 'value', 'asc'],
        [3, undefined, viewId, 'needle', 'value', 'asc'],
        [0, 'rows', viewId, 'needle', 'value', 'asc'],
        [0, undefined, viewId, 'needle', 'value', 'asc'],
        [0, 'rows', viewId, 'needle', 'value', 'asc']
      ]);
    });
  } finally {
    pendingSummary.resolve();
  }
});

const expiredView = { status: 409, body: { reason: 'table_view_expired', recoverable: true } };

test('automatic lookup expiry reopens the original report without requesting an unbound page', async () => {
  let runs = 0;
  const report = { ...all, autoPageThreshold: 1 };
  await withViewer({ kind: 'dynamic', respond: ({ query }) => {
    if (!query) return shellPayload({ kind: 'dynamic', pageSize: 1, viewId: 'view-' + ++runs }, [report]);
    if (!query.viewId) return { status: 404, body: { reason: 'table_not_available' } };
    if (query.viewId === 'view-1' && query.offset) return expiredView;
    return rowPage(query, [query.viewId === 'view-1' ? 'Old path' : 'Current path'], { viewId: query.viewId, total: 2 });
  } }, async (page, calls) => {
    await page.getByRole('cell', { name: 'Old path' }).waitFor();
    await action(page, 'rows-next').press('Enter');
    const reopen = action(page, 'reopen');
    await assertVisibleInWidth(reopen, 1280);
    assert.equal(await page.getByText('Old path').count(), 0);
    assert.equal(runs, 1);
    await reopen.press('Enter');
    await assertVisibleInWidth(page.getByRole('cell', { name: 'Current path' }), 1280);
    const shells = calls.filter(({ path }) => path.endsWith('/run'));
    assert.equal(shells.length, 2);
    assert.equal(shells[0].params.region, 'url-value');
    assert.deepEqual(shells[1].params, shells[0].params);
    assert.deepEqual(calls.filter(({ query }) => query).map(({ query }) => query.viewId), ['view-1', 'view-1', 'view-2']);
  });
});

for (const rows of [false, true]) test('dynamic expiry restores the requested ' + (rows ? 'rows' : 'summary') + ' page once', async () => {
  const key = 'typed:&+/';
  await withViewer({ kind: 'dynamic', respond: ({ query: q }) => {
    if (!q) return shellPayload({ kind: 'dynamic', pageSize: 3 }, [grouped(keyed)]);
    if (q.op === 'options') return { items: [{ key, label: 'Selected object' }], total: 1, offset: 0, limit: q.limit };
    if (q.offset && q.viewId === 'old') return expiredView;
    const viewId = q.viewId || (q.offset ? 'new' : 'old');
    return rowPage(q, [[viewId, q.view || 'summary', q.offset, q.search, q.sort].join(' ').trim()], {
      viewId, total: 9, ...(q.offset && !q.viewId ? { selectedOption: { key, label: 'Updated object' } } : {})
    });
  } }, async (page, calls) => {
    const region = page.getByRole('region', { name: keyed.name });
    const search = region.getByRole('searchbox', { name: 'Search table' });
    const cell = (name) => region.getByRole('cell', { name, exact: true });
    const mode = rows ? 'rows' : 'summary';
    await action(region, 'picker').click();
    await action(region, 'option').click();
    await cell('old summary 0').waitFor();
    await search.fill('needle');
    await cell('old summary 0 needle').waitFor();
    await action(region, 'sort').click();
    await cell('old summary 0 needle value').waitFor();
    if (rows) await viewButton(viewGroup(region), 'rows', 'Rows').click();
    await cell('old ' + mode + ' 0 needle value').waitFor();
    const before = calls.length;
    await action(region, 'rows-next').press('Enter');
    await assertVisibleInWidth(cell('new ' + mode + ' 3 needle value'), 1280);
    const base = { table: keyed.name, key, op: 'rows', offset: 3, limit: 3, search: 'needle', sort: 'value', direction: 'asc' };
    assert.deepEqual(calls.slice(before).map(({ query }) => query), [
      { ...base, viewId: 'old', ...(rows ? { view: 'rows' } : {}) }, base,
      ...(rows ? [{ ...base, view: 'rows', viewId: 'new' }] : [])
    ]);
    for (const { params } of calls.slice(before)) assert.deepEqual(params, { ...calls[before].params, cmdpTable: params.cmdpTable });
    assert.equal(await action(region, 'picker').innerText(), 'Updated object');
    assert.equal(await search.inputValue(), 'needle');
    assert.equal(await region.locator('[aria-sort="ascending"]').count(), 1);
    assert.equal(await region.locator('[data-large-view="' + mode + '"]').getAttribute('aria-pressed'), 'true');
    assert.equal(await action(region, 'reopen').count(), 0);
    await action(region, 'rows-next').click();
    await cell('new ' + mode + ' 6 needle value').waitFor();
    assert.equal(calls.at(-1).query.viewId, 'new');
  });
});

test('dynamic expiry does not recover twice if the new Rows index also expires', async () => {
  let builds = 0;
  await withViewer({ kind: 'dynamic', respond: ({ query: q }) => {
    if (!q) return shellPayload({ kind: 'dynamic' }, [grouped(all)]);
    if (q.viewId) return expiredView;
    return rowPage(q, ['Summary'], { viewId: 'index-' + ++builds });
  } }, async (page, calls) => {
    await page.getByRole('cell', { name: 'Summary' }).waitFor();
    await viewButton(viewGroup(page), 'rows', 'Rows').press('Enter');
    await assertVisibleInWidth(action(page, 'reopen'), 1280);
    assert.deepEqual(calls.slice(1).map(({ query }) => [query.viewId, query.view]), [
      [undefined, undefined], ['index-1', 'rows'], [undefined, undefined], ['index-2', 'rows']
    ]);
  });
});

test('dynamic expiry during refresh keeps one refresh transaction and commits only the requested rows', async () => {
  let builds = 0;
  await withViewer({ kind: 'dynamic', respond: ({ query: q, refreshId }) => {
    if (!q) return { headers: capturedRefreshHeaders, body: shellPayload({ kind: 'dynamic' }, [grouped(all)], {
      cache: { enabled: true, status: refreshId ? 'refresh' : 'ready' }
    }) };
    if (!refreshId) return rowPage(q, [q.view ? 'Old rows' : 'Old summary'], { viewId: 'old' });
    if (!q.view) return rowPage(q, ['New summary'], { viewId: 'fresh-' + ++builds });
    return q.viewId === 'fresh-1' ? expiredView : rowPage(q, ['New rows'], { viewId: q.viewId });
  } }, async (page, calls) => {
    await page.getByRole('cell', { name: 'Old summary' }).waitFor();
    await viewButton(viewGroup(page), 'rows', 'Rows').click();
    await page.getByRole('cell', { name: 'Old rows' }).waitFor();
    await Promise.all([waitForRefreshReceipt(page), page.locator('[data-action="runtime-refresh"]').click()]);
    await assertVisibleInWidth(page.getByRole('cell', { name: 'New rows' }), 1280);
    const primary = calls.filter(({ params }) => params.refresh === '1');
    assert.equal(primary.length, 1);
    assertRefreshReceipt(calls, primary[0], 'display_replaced', 'render', 'none');
    assert.deepEqual(calls.filter(({ query, refreshId }) => query && refreshId === primary[0].refreshId)
      .map(({ query }) => [query.view, query.viewId]), [
      [undefined, undefined], ['rows', 'fresh-1'], [undefined, undefined], ['rows', 'fresh-2']
    ]);
  });
});

test('dynamic expiry cancels the intermediate Summary when a newer search wins', async () => {
  const pending = deferred();
  try {
    await withViewer({ kind: 'dynamic', respond: async ({ query: q }) => {
      if (!q) return shellPayload({ kind: 'dynamic', viewId: 'old' }, [grouped(all)]);
      if (q.viewId === 'old' && q.view) return expiredView;
      if (!q.viewId && !q.search) {
        await pending.promise;
        return rowPage(q, ['Obsolete summary'], { viewId: 'obsolete' });
      }
      return rowPage(q, [q.view ? 'New rows' : 'Original summary'], { viewId: q.viewId || 'current' });
    } }, async (page, calls) => {
      await page.getByRole('cell', { name: 'Original summary' }).waitFor();
      const [request] = await Promise.all([
        page.waitForRequest((req) => tableQuery(req)?.op === 'rows' && !tableQuery(req).viewId),
        viewButton(viewGroup(page), 'rows', 'Rows').click()
      ]);
      const cancelled = page.waitForEvent('requestfailed', (req) => req === request);
      await page.getByRole('searchbox', { name: 'Search table' }).fill('new');
      assert.match((await cancelled).failure().errorText, /abort/i);
      pending.resolve();
      await assertVisibleInWidth(page.getByRole('cell', { name: 'New rows' }), 1280);
      assert.equal(calls.some(({ query }) => query?.viewId === 'obsolete'), false);
      assert.deepEqual(calls.at(-1).query, { table: all.name, op: 'rows', view: 'rows', viewId: 'current',
        search: 'new', limit: LARGE_TABLE_DEFAULT_PAGE_SIZE, offset: 0 });
    });
  } finally {
    pending.resolve();
  }
});

test('dynamic expiry requires the exact reason, a boolean opt-in and an existing view', async () => {
  const failures = new Map([
    ['Not recoverable', { reason: 'table_view_expired', recoverable: false }],
    ['Wrong type', { reason: 'table_view_expired', recoverable: 'true' }],
    ['Code only', { code: 'table_view_expired', recoverable: true }],
    ['Other conflict', { reason: 'runtime_cache_generation_changed', recoverable: true }]
  ]);
  const tables = Array.from(failures.keys(), (name) => table(name, 'all'));
  await withViewer({ kind: 'dynamic', respond: ({ query }) => query ?
    { status: 409, body: failures.get(query.table) } : shellPayload({ kind: 'dynamic', viewId: 'current' }, tables)
  }, async (page, calls) => {
    for (const { name } of tables) await action(page.getByRole('region', { name, exact: true }), 'reopen').waitFor();
    assert.equal(calls.length, tables.length + 1);
  });
  await withViewer({ kind: 'dynamic', respond: ({ query }) => query ? expiredView : shellPayload({ kind: 'dynamic' }, [all]) },
    async (page, calls) => {
      await action(page, 'reopen').waitFor();
      assert.equal(calls.length, 2);
    });
});

test('dynamic expiry cannot override an access denial', async () => {
  await withViewer({ kind: 'dynamic', respond: ({ query }) => query
    ? { status: 409, body: { ...expiredView.body, permissionDenied: true } }
    : shellPayload({ kind: 'dynamic', viewId: 'current' }, [ordinary, all])
  }, async (page, calls) => {
    await assertVisibleInWidth(page.getByRole('alert'), 1280);
    assert.equal(await page.locator('[data-result-table]').count(), 0);
    assert.equal(calls.length, 2);
  });
});

test('dynamic grouped view resets on key change and does not calculate automatically after expiry', async () => {
  const secondIndex = deferred();
  const reopenedIndex = deferred();
  const expiredResponse = deferred();
  let expire = false;
  try {
    await withViewer({ kind: 'dynamic', respond: async ({ query: q }) => {
      if (!q) return shellPayload({ kind: 'dynamic' }, [grouped(keyed)]);
      if (q.op === 'options') return { items: [{ key: 'one', label: 'First object' }, { key: 'two', label: 'Second object' }],
        total: 2, offset: q.offset, limit: q.limit };
      if (expire && q.viewId) {
        await expiredResponse.promise;
        return { status: 409, body: { reason: 'table_view_expired' } };
      }
      if (!q.viewId && q.key === 'two') await (expire ? reopenedIndex.promise : secondIndex.promise);
      return rowPage(q, [(q.view === 'rows' ? 'Rows for ' : 'Summary for ') + q.key], {
        viewId: q.viewId || (expire ? 'reopened' : 'index-' + q.key),
        ...(expire && !q.viewId ? { selectedOption: { key: 'two', label: 'Renamed second object' } } : {})
      });
    } }, async (page, calls) => {
      const region = page.getByRole('region', { name: keyed.name });
      const group = viewGroup(region);
      const summary = viewButton(group, 'summary', 'Summary');
      const rows = viewButton(group, 'rows', 'Rows');
      const select = async (name) => {
        await action(region, 'picker').click();
        await region.getByRole('button', { name, exact: true }).click();
      };
      await select('First object');
      await region.getByText('Summary for one', { exact: true }).waitFor();
      await rows.click();
      await region.getByText('Rows for one', { exact: true }).waitFor();

      await select('Second object');
      await region.locator('[data-large-rows][aria-busy="true"]').waitFor({ state: 'attached' });
      await assertViewMode(summary, rows, 'summary');
      assert.equal(await summary.isDisabled(), true);
      assert.equal(await rows.isDisabled(), true);
      secondIndex.resolve();
      await region.getByText('Summary for two', { exact: true }).waitFor();

      expire = true;
      const before = calls.length;
      await Promise.all([
        page.waitForRequest((request) => tableQuery(request)?.view === 'rows'),
        rows.press('Enter')
      ]);
      const search = region.getByRole('searchbox', { name: 'Search table' });
      await search.focus();
      expiredResponse.resolve();
      await region.getByRole('alert').filter({ hasText: 'This table view has expired.' }).waitFor();
      const reopen = action(region, 'reopen');
      await reopen.waitFor();
      assert.equal(await summary.isDisabled(), true);
      assert.equal(await rows.isDisabled(), true);
      assert.equal(await search.evaluate((input) => document.activeElement === input), true,
        'the error must not move focus after the user has left the view control');
      // Observe automatic follow-up requests, including those after the table's search debounce.
      await assert.rejects(page.waitForRequest((request) => {
        const url = new URL(request.url());
        return url.pathname.startsWith(api + '/templates/Report/');
      }, { timeout: 400 }), { name: 'TimeoutError' });
      assert.deepEqual(calls.slice(before).map(({ query: q }) => [q?.op, q?.key, q?.view, q?.viewId]), [
        ['rows', 'two', 'rows', 'index-two']
      ]);

      await reopen.click();
      await region.locator('[data-large-rows][aria-busy="true"]').waitFor({ state: 'attached' });
      await assertViewMode(summary, rows, 'summary');
      assert.equal(await rows.isDisabled(), true);
      reopenedIndex.resolve();
      await region.getByText('Summary for two', { exact: true }).waitFor();
      assert.equal(await rows.isEnabled(), true);
      assert.equal(await action(region, 'picker').textContent(), 'Renamed second object');
      const requests = calls.filter(({ query }) => query?.op === 'rows');
      assert.deepEqual(requests.map(({ query: q }) => [q.key, q.offset, q.view, q.viewId]), [
        ['one', 0, undefined, undefined], ['one', 0, 'rows', 'index-one'], ['two', 0, undefined, undefined],
        ['two', 0, 'rows', 'index-two'], ['two', 0, undefined, undefined]
      ]);
      assert.deepEqual(calls.slice(before).map(({ query }) => query?.op || 'shell'), ['rows', 'shell', 'options', 'rows']);
      const shell = calls[before + 1];
      assert.deepEqual([shell.method, shell.path, shell.params.cmdpTableShell, shell.params.snapshotParams, shell.params.refresh],
        ['GET', api + '/templates/Report/run', '1', typed, undefined]);
    });
  } finally {
    secondIndex.resolve();
    reopenedIndex.resolve();
    expiredResponse.resolve();
  }
});

test('an expired keyed view recovers after selecting the same object from refreshed options', async () => {
  const recovery = deferred();
  let optionLoads = 0;
  let expired = false;
  try {
    await withViewer({ kind: 'dynamic', viewport: { width: 390, height: 740 }, respond: async ({ query: q }) => {
      if (!q) return shellPayload({ kind: 'dynamic', pageSize: 3 }, [grouped(keyed)]);
      if (q.op === 'options') {
        optionLoads++;
        if (optionLoads === 2) return { items: [{ key: 'two', label: 'Different object' }], total: 1, offset: q.offset, limit: q.limit };
        return { items: [{ key: 'one', label: 'Only object' }], total: 1, offset: q.offset, limit: q.limit };
      }
      if (expired && q.viewId === 'original') return { status: 409, body: { reason: 'table_view_expired' } };
      if (expired && !q.viewId && optionLoads === 2) return { status: 404, body: {
        reason: 'table_key_unavailable', diagnostics: { selectorOwner: { table: keyed.name } }
      } };
      if (expired && !q.viewId) await recovery.promise;
      const viewId = expired ? 'recovered' : 'original';
      const label = [viewId, q.view || 'summary', q.search || '-', q.sort || '-'].join(' ');
      return rowPage(q, [label], { viewId });
    } }, async (page, calls) => {
      const region = page.getByRole('region', { name: keyed.name });
      const group = viewGroup(region);
      const summary = viewButton(group, 'summary', 'Summary');
      const rows = viewButton(group, 'rows', 'Rows');
      const picker = action(region, 'picker');
      const search = region.getByRole('searchbox', { name: 'Search table' });
      const object = region.getByRole('button', { name: 'Only object', exact: true }).and(action(region, 'option'));
      await assertVisibleInWidth(group, 390);
      await picker.click();
      await object.click();
      await region.getByText('original summary - -', { exact: true }).waitFor();
      await search.fill('needle');
      await region.getByText('original summary needle -', { exact: true }).waitFor();
      await action(region, 'sort').click();
      await region.getByText('original summary needle value', { exact: true }).waitFor();

      expired = true;
      const before = calls.filter(({ query }) => query?.op === 'rows').length;
      await rows.press('Enter');
      const reopen = action(region, 'reopen');
      await assertVisibleInWidth(reopen, 390);
      assert.equal(await reopen.evaluate((button) => document.activeElement === button), true);
      assert.equal(await rows.isDisabled(), true);
      assert.equal(calls.filter(({ query }) => query?.op === 'rows').length, before + 1);

      await reopen.press('Enter');
      const choose = action(region, 'choose');
      await assertVisibleInWidth(choose, 390);
      assert.equal(await picker.textContent(), 'Select an object');
      assert.equal(await region.locator('[data-large-rows]').textContent(), '');
      assert.equal(await search.count(), 0, 'row search is hidden until a replacement object is selected');
      await choose.press('Enter');
      await object.waitFor();
      assert.equal(calls.filter(({ query }) => query?.op === 'rows').length, before + 2,
        'opening the refreshed list must not recalculate the report');

      const [opening] = await Promise.all([
        page.waitForRequest((request) => tableQuery(request)?.op === 'rows'),
        object.press('Enter')
      ]);
      const q = tableQuery(opening);
      assert.deepEqual([q.key, q.view, q.viewId, q.search, q.sort, q.direction, q.offset, q.limit],
        ['one', undefined, undefined, 'needle', 'value', 'asc', 0, 3]);
      await assertViewMode(summary, rows, 'summary');
      assert.equal(await rows.isDisabled(), true);
      recovery.resolve();
      await region.getByText('recovered summary needle value', { exact: true }).waitFor();
      await rows.press('Enter');
      await region.getByText('recovered rows needle value', { exact: true }).waitFor();
      const last = calls.filter(({ query }) => query?.op === 'rows').at(-1).query;
      assert.deepEqual([last.key, last.view, last.viewId], ['one', 'rows', 'recovered']);

      await picker.click();
      await object.waitFor();
      const noDuplicate = assert.rejects(page.waitForRequest((request) => tableQuery(request)?.op === 'rows',
        { timeout: 350 }), { name: 'TimeoutError' });
      await object.press('Enter');
      await noDuplicate;
      await assertViewMode(summary, rows, 'rows');
    });
  } finally {
    recovery.resolve();
  }
});

for (const retry of [false, true]) test('a dependent rows error resets the selector owner and preserves independent results' +
  (retry ? ' after view expiry' : ''), async () => {
  const width = 1280;
  const key = 'k_' + 'A'.repeat(43);
  const block = { ...grouped(table('Dependent rows', 'all')), viewerBlock: 'table-2', viewerSelectors: [keyed.name] };
  let optionsReads = 0;
  let expire = false;
  await withViewer({ kind: 'dynamic', respond: ({ query: q }) => {
    if (!q) return shellPayload({ kind: 'dynamic' }, [ordinary, keyed, { ...block, awaitingSelection: true }]);
    if (q.op === 'options') {
      optionsReads++;
      return { items: [{ key, label: 'Only object' }], total: 1, offset: q.offset, limit: q.limit };
    }
    if (q.op === 'dependents') {
      return shellPayload({ kind: 'dynamic' }, [{
        ...block, title: q.selections.length ? 'Dependent rows for Only object' : block.title,
        awaitingSelection: !q.selections.length
      }]);
    }
    if (q.table === block.name && expire && retry && q.viewId) return expiredView;
    if (q.table === block.name && expire) return { status: 404, body: {
      reason: 'table_key_unavailable', diagnostics: { selectorOwner: { table: keyed.name, parameter: 'choice' } }
    } };
    return rowPage(q, [q.table + ' ' + optionsReads], { viewId: q.table + optionsReads });
  } }, async (page, calls) => {
    const owner = page.getByRole('region', { name: keyed.name });
    const dependent = page.getByRole('region', { name: /^Dependent rows/ });
    const independent = page.getByRole('cell', { name: 'Ordinary row' });
    await independent.evaluate((cell) => { cell.dataset.retained = 'yes'; });
    await action(owner, 'picker').click();
    const option = owner.getByRole('button', { name: 'Only object', exact: true });
    await option.click();
    await assertVisibleInWidth(dependent.getByRole('cell', { name: 'Dependent rows 1' }), width);
    await assertVisibleInWidth(dependent.getByRole('heading', { name: 'Dependent rows for Only object', exact: true }), width);

    expire = true;
    await viewButton(viewGroup(dependent), 'rows', 'Rows').press('Enter');
    const choose = action(owner, 'choose');
    await assertVisibleInWidth(choose, width);
    assert.equal(await choose.evaluate((node) => node === document.activeElement), true);
    assert.equal(await action(owner, 'picker').textContent(), 'Select an object');
    assert.equal(await owner.locator('[data-large-rows]').textContent(), '');
    assert.equal(await dependent.locator('[data-large-rows]').textContent(), '');
    assert.equal(await independent.getAttribute('data-retained'), 'yes');
    assert.equal(optionsReads, 1, 'recovery must not open the picker automatically');
    if (retry) {
      const rebuilt = calls.filter(({ query }) => query?.table === block.name).at(-1).query;
      assert.equal(rebuilt.viewId, undefined);
      assert.equal(rebuilt.view, undefined);
      assert.deepEqual(rebuilt.selections, [[keyed.name, key]]);
    }

    expire = false;
    await choose.press('Enter');
    await option.press('Enter');
    await assertVisibleInWidth(dependent.getByRole('cell', { name: 'Dependent rows 2' }), width);
    assert.deepEqual(calls.filter(({ query }) => query?.op === 'dependents').map(({ query }) => query.selections),
      [[[keyed.name, key]], [], [[keyed.name, key]]]);
    assert.equal(calls.filter(({ query }) => !query).length, 1, 'independent results must not be reloaded');
  });
});

test('reopening a dynamic report replaces the table shell when grouping is removed or added', async () => {
  let revision = 1;
  let failShell = true;
  const finishShell = deferred();
  try {
    await withViewer({ kind: 'dynamic', async respond({ query: q }) {
      const current = revision;
      if (!q) {
        if (current === 2 && failShell) {
          failShell = false;
          return { status: 502, body: { success: false } };
        }
        if (current === 2) await finishShell.promise;
        return shellPayload({ kind: 'dynamic', pageSize: 3 }, [current === 2 ? all : grouped(all)]);
      }
      if (q.viewId && q.viewId !== 'view-' + current) return { status: 409, body: { reason: 'table_view_expired' } };
      return rowPage(q, [`Revision ${current}: ${q.view || 'default'}`], { viewId: 'view-' + current });
    } }, async (page, calls) => {
      const region = page.getByRole('region', { name: all.name });
      const group = viewGroup(region);
      const rows = viewButton(group, 'rows', 'Rows');
      const search = region.getByRole('searchbox', { name: 'Search table' });
      await region.getByText('Revision 1: default', { exact: true }).waitFor();
      revision = 2;
      await rows.press('Enter');
      const reopen = action(region, 'reopen');
      await reopen.waitFor();
      await search.fill('needle');
      assert.equal(await reopen.isVisible(), true, 'editing the search does not clear the recovery action');
      await reopen.press('Enter');
      await region.getByRole('alert').waitFor();
      assert.equal(await reopen.isEnabled(), true, 'an unavailable replacement shell leaves recovery retryable');
      assert.equal(await rows.isDisabled(), true);
      await reopen.press('Enter');
      await page.waitForFunction(() => document.querySelector('[data-large-action="reopen"]')?.disabled);
      assert.equal(calls.filter(({ query }) => query?.op === 'rows').length, 2, 'wait for the replacement shell before requesting rows');
      finishShell.resolve();
      await region.getByText('Revision 2: default', { exact: true }).waitFor();
      assert.equal(await group.count(), 0);
      assert.equal(await search.inputValue(), 'needle');
      assert.equal(calls.at(-1).query.viewId, undefined);
      assert.equal(calls.at(-1).query.search, 'needle');

      revision = 3;
      await action(region, 'sort').click();
      await reopen.press('Enter');
      await region.getByText('Revision 3: default', { exact: true }).waitFor();
      await assertViewMode(viewButton(group, 'summary', 'Summary'), rows, 'summary');
      assert.deepEqual([calls.at(-1).query.search, calls.at(-1).query.sort], ['needle', 'value']);
      await rows.press('Enter');
      await region.getByText('Revision 3: rows', { exact: true }).waitFor();
      assert.deepEqual([calls.at(-1).query.viewId, calls.at(-1).query.view], ['view-3', 'rows']);
      assert.equal(calls.filter(({ query }) => query === null).length, 4);
    });
  } finally {
    finishShell.resolve();
  }
});

test('object picker contains search, scrolling options and pager at 390x450', async () => {
  await withViewer({ kind: 'dynamic', viewport: { width: 390, height: 450 }, async respond(call) {
    if (!call.query) return { ...shellPayload({ kind: 'dynamic' }, [keyed]), result: { tables: [keyed] } };
    assert.equal(call.query.op, 'options');
    return { total: 400, limit: call.query.limit, offset: call.query.offset, items: Array.from({ length: call.query.limit }, (_, index) => ({
      key: 'key-' + (call.query.offset + index), label: 'Object ' + (call.query.offset + index)
    })) };
  } }, async (page) => {
    const region = page.getByRole('region', { name: keyed.name });
    const trigger = action(region, 'picker');
    await region.evaluate((node) => { node.style.marginTop = '290px'; });
    const triggerBefore = await trigger.boundingBox();
    assert.ok(triggerBefore.y >= 240, JSON.stringify(triggerBefore));
    const scrollBefore = await page.evaluate(() => ({ y: window.scrollY, height: document.documentElement.scrollHeight }));
    await trigger.click();
    const panel = region.locator('[data-large-picker]');
    const list = region.locator('[data-large-options]');
    const next = action(region, 'options-next');
    await next.waitFor();
    const [popup, pager] = await Promise.all([panel.boundingBox(), next.boundingBox()]);
    assert.ok(popup.x >= 0 && popup.y >= 0 && popup.x + popup.width <= 390 && popup.y + popup.height <= 450, JSON.stringify(popup));
    assert.ok(popup.y + popup.height <= triggerBefore.y, JSON.stringify({ popup, triggerBefore }));
    assert.ok(pager.y >= popup.y && pager.y + pager.height <= 450 && pager.height >= 44, JSON.stringify(pager));
    assert.ok(await list.evaluate((node) => node.scrollHeight > node.clientHeight && node.clientHeight >= 44));
    await list.evaluate((node) => { node.scrollTop = 200; });
    assert.equal(await list.evaluate((node) => node.scrollTop), 200);
    assert.equal(await panel.evaluate((node) => node.scrollTop), 0);
    assert.deepEqual(await page.evaluate(() => ({ y: window.scrollY, height: document.documentElement.scrollHeight })), scrollBefore);
    await next.click();
    await region.getByText('11–20 of 400', { exact: true }).waitFor();
    assert.equal(await list.evaluate((node) => node.scrollTop), 0);
    await region.getByRole('searchbox', { name: 'Search objects' }).press('Escape');
    assert.equal(await trigger.evaluate((node) => document.activeElement === node), true);
  });
});

test('published object picker shows ten choices and searches beyond the first page', async () => {
  const options = Array.from({ length: 36 }, (_, index) => ({
    key: 'key-' + index, label: (index < 24 ? 'Object ' : 'Match ') + index
  }));
  await withViewer({ kind: 'public', respond(call) {
    const q = call.query;
    if (!q) return shellPayload({ kind: 'public', snapshotRevision: 'rev', pageSize: 17 }, [keyed], { snapshotFound: true });
    if (q.op === 'rows') return rowPage(q, ['Rows for ' + q.key]);
    return queryLargeTablePage({ table: keyed, options }, q);
  } }, async (page, calls) => {
    const region = page.getByRole('region', { name: keyed.name });
    const trigger = action(region, 'picker');
    const search = region.getByRole('searchbox', { name: 'Search objects' });
    const list = region.locator('[data-large-options]');
    await trigger.waitFor();
    assert.equal(calls.some(({ query }) => query), false);
    await trigger.click();
    await region.getByText('1–10 of 36', { exact: true }).waitFor();
    assert.equal(await search.inputValue(), '');
    assert.equal(await action(list, 'option').count(), 10);
    assert.equal(await action(list, 'option').first().textContent(), 'Object 0');
    assert.equal(calls.some(({ query }) => query?.op === 'rows'), false);

    await search.fill('match');
    await region.getByText('1–10 of 12', { exact: true }).waitFor();
    assert.equal(await action(list, 'option').first().textContent(), 'Match 24');
    assert.equal(await action(list, 'option').count(), 10);
    await action(region, 'options-next').click();
    await region.getByText('11–12 of 12', { exact: true }).waitFor();
    assert.equal(await action(list, 'option').count(), 2);
    assert.equal(calls.some(({ query }) => query?.op === 'rows'), false);

    await search.press('ArrowDown');
    assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Match 34');
    await page.keyboard.press('Enter');
    await region.getByText('Rows for key-34', { exact: true }).waitFor();
    assert.equal(await trigger.textContent(), 'Match 34');
    assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
    assert.equal(await trigger.evaluate((node) => document.activeElement === node), true);
    await trigger.click();
    await region.getByText('1–10 of 36', { exact: true }).waitFor();
    assert.equal(await search.inputValue(), '');
    assert.equal(await trigger.textContent(), 'Match 34');

    const queries = calls.filter(({ query }) => query);
    assert.ok(queries.every(({ path, method, query }) => path === api + '/public-snapshots/Report/table-page' &&
      method === 'GET' && query.snapshotRevision === 'rev' && !query.viewId));
    assert.deepEqual(queries.filter(({ query }) => query.op === 'options').map(({ query }) => [
      query.search, query.offset, query.limit, query.key
    ]), [['', 0, 10, undefined], ['match', 0, 10, undefined], ['match', 10, 10, undefined], ['', 0, 10, undefined]]);
    assert.deepEqual(queries.filter(({ query }) => query.op === 'rows').map(({ query }) => [
      query.key, query.offset, query.limit
    ]), [['key-34', 0, 17]]);
  });
});

test('public reload and personal refresh keep their transport, selected key and Rows mode', async () => {
  let revision = 'before';
  await withViewer({ kind: 'public', snapshotRefreshSessionPresent: true, locale: 'ru', viewport: { width: 390, height: 840 }, async respond(call) {
    const path = call.path;
    const q = call.query;
    if (path.endsWith('/csrf')) return { success: true, token: 'fixture' };
    if (path.endsWith('/refresh-snapshot')) {
      if (call.method === 'GET') return { available: true, mode: 'personal', snapshotRevision: revision };
      return { headers: capturedRefreshHeaders, body: shellPayload({ kind: 'personal', viewId: 'personal-id' }, [grouped(keyed)], {
        snapshotFound: true, action: 'refresh-snapshot', mode: 'personal', template: { code: 'Report', active: true }, cache: null
      }) };
    }
    if (!q) return shellPayload({ kind: 'public', snapshotRevision: revision }, [grouped(keyed)], {
      snapshotFound: true, cache: { scope: 'staticSnapshot', snapshotRevision: revision }
    });
    const personal = path.startsWith(api + '/templates/');
    if (!personal && q.snapshotRevision !== revision) return { status: 409, body: { reason: 'table_snapshot_changed' } };
    if (q.op === 'options') return { items: [{ key: 'one', label: 'Первая' }, { key: 'two', label: 'Вторая' }], total: 2, offset: 0, limit: q.limit };
    return rowPage(q, [personal ? 'Личный результат ' + q.key : 'Снимок ' + revision + (q.view === 'rows' ? ' строки' : '')], { total: 51 });
  } }, async (page, calls) => {
    const scoped = page.getByRole('region', { name: keyed.name });
    const picker = action(scoped, 'picker');
    const toolbar = page.locator('.snapshot-toolbar');
    const refresh = toolbar.getByRole('button', { name: 'Обновить для себя', exact: true });
    const group = viewGroup(toolbar, 'Вид таблицы');
    const summary = viewButton(group, 'summary', 'Сводка');
    const rows = viewButton(group, 'rows', 'Строки');
    for (const locator of [refresh, group, summary, rows]) await assertVisibleInWidth(locator, 390);
    assert.equal(await scoped.locator('[data-large-view-control]').count(), 0);
    assert.equal(await page.locator('[data-large-view-control]').count(), 1);
    await assertViewMode(summary, rows, 'summary');
    await picker.click();
    const search = scoped.getByRole('searchbox', { name: 'Поиск объектов' });
    const bounds = await search.boundingBox();
    assert.ok(bounds && bounds.height >= 44 && bounds.x + bounds.width <= 390);
    await search.press('Escape');
    assert.equal(await picker.evaluate((el) => document.activeElement === el), true);
    await picker.click();
    await scoped.getByRole('button', { name: 'Первая' }).click();
    await scoped.getByText('Снимок before', { exact: true }).waitFor();
    await rows.press('Enter');
    await scoped.getByText('Снимок before строки', { exact: true }).waitFor();
    await assertViewMode(summary, rows, 'rows');
    revision = 'after';
    await action(scoped, 'rows-next').click();
    await scoped.getByText('Снимок изменился или истёк. Перечитайте снимок.', { exact: false }).waitFor();
    await action(scoped, 'reload').click();
    await scoped.getByText('Снимок after строки', { exact: true }).waitFor();
    assert.ok(calls.every(({ refreshId }) => !refreshId), 'Public reload and its page requests must not be correlated.');
    await assertViewMode(summary, rows, 'rows');
    await Promise.all([waitForRefreshReceipt(page), refresh.click()]);
    await scoped.getByText('Личный результат one', { exact: true }).waitFor();
    await assertViewMode(summary, rows, 'rows');
    assert.equal(await page.locator('[data-d2-source-download]').count(), 0);
    await picker.click();
    await scoped.getByRole('button', { name: 'Вторая' }).click();
    await scoped.getByText('Личный результат two', { exact: true }).waitFor();
    assert.ok(calls.filter((call) => call.path.endsWith('/run') || call.method === 'POST' && call.path.endsWith('/refresh-snapshot'))
      .every((call) => call.params.cmdpTableShell === '1'));
    const personalCalls = calls.filter((call) => call.query && call.path === api + '/templates/Report/table-page');
    const primary = calls.find((call) => call.method === 'POST' && call.path.endsWith('/refresh-snapshot'));
    assertRefreshReceipt(calls, primary, 'display_replaced', 'render', 'none');
    assert.deepEqual(personalCalls.map(({ refreshId }) => refreshId), [primary.refreshId, primary.refreshId, undefined, undefined]);
    assert.deepEqual(personalCalls.map(({ query: q }) => [q.op, q.key, q.viewId, q.view]), [
      ['options', undefined, 'personal-id', undefined], ['rows', 'one', 'personal-id', 'rows'],
      ['options', undefined, 'personal-id', undefined], ['rows', 'two', 'personal-id', 'rows']
    ]);
    const publicCalls = calls.filter((call) => call.query && call.path === api + '/public-snapshots/Report/table-page');
    assert.ok(publicCalls.every(({ query: q }) => q.snapshotRevision && !q.viewId));
    assert.deepEqual(publicCalls.filter(({ query: q }) => q.op === 'rows').map(({ query: q }) => [q.key, q.snapshotRevision, q.offset, q.view]), [
      ['one', 'before', 0, undefined], ['one', 'before', 0, 'rows'], ['one', 'before', 50, 'rows'], ['one', 'after', 0, 'rows']
    ]);
  });
});

test('shared refresh permission check failure leaves the old snapshot and reports a definite failure', async () => {
  const snapshotRevision = 'a'.repeat(64);
  await withViewer({ kind: 'public', snapshotRefreshSessionPresent: true, respond(call) {
    if (call.path.endsWith('/csrf')) return { success: true, token: 'fixture' };
    if (call.path.endsWith('/refresh-snapshot')) {
      if (call.method === 'GET') return { available: true, mode: 'shared', snapshotRevision };
      return { status: 502, body: { success: false, action: 'refresh-snapshot', reason: 'template_permission_check_failed' } };
    }
    return shellPayload(undefined, [{ ...ordinary, rows: [{ value: 'Published row' }] }], {
      snapshotFound: true, cache: { scope: 'staticSnapshot', snapshotRevision }
    });
  } }, async (page, calls) => {
    await page.getByText('Published row', { exact: true }).waitFor();
    page.once('dialog', (dialog) => dialog.accept());
    await page.getByRole('button', { name: 'Refresh shared snapshot' }).click();
    await page.getByText('Could not verify permission to replace the shared snapshot.', { exact: false }).waitFor();
    assert.equal(await page.getByText('Published row', { exact: true }).isVisible(), true);
    assert.equal(await page.locator('[data-snapshot-current-check]').innerText(), '');
    assert.deepEqual(calls.filter(({ method }) => method === 'POST').map(({ body }) => body),
      [{ expectedMode: 'shared', expectedSnapshotRevision: snapshotRevision }]);
  });
});

for (const revisionChanged of [false, true]) {
  test('shared refresh rechecks capability without replaying POST: ' + (revisionChanged ? 'revision changed' : 'personal allowed'), async () => {
    const snapshotRevision = 'a'.repeat(64);
    let denied = false;
    await withViewer({ kind: 'public', snapshotRefreshSessionPresent: true, respond(call) {
      if (call.path.endsWith('/csrf')) return { success: true, token: 'fixture' };
      if (call.path.endsWith('/refresh-snapshot')) {
        if (call.method === 'GET') return { available: true, mode: denied ? 'personal' : 'shared',
          snapshotRevision: denied && revisionChanged ? 'b'.repeat(64) : snapshotRevision };
        denied = true;
        return { status: 403, body: { success: false, action: 'refresh-snapshot', reason: 'template_update_forbidden' } };
      }
      return shellPayload(undefined, [{ ...ordinary, rows: [{ value: 'Published row' }] }], {
        snapshotFound: true, cache: { scope: 'staticSnapshot', snapshotRevision }
      });
    } }, async (page, calls) => {
      const shared = page.getByRole('button', { name: 'Refresh shared snapshot' });
      const personal = page.getByRole('button', { name: 'Refresh for me' });
      page.once('dialog', (dialog) => dialog.accept());
      await shared.click();
      if (revisionChanged) {
        await page.locator('[data-snapshot-status]').filter({ hasText: 'The template or snapshot changed. Reload the snapshot and try again.' }).waitFor();
        assert.equal(await personal.count(), 0);
      } else {
        await personal.waitFor();
        assert.equal(await personal.isEnabled(), true);
      }
      assert.equal(await shared.count(), 0);
      assert.equal(await page.getByText('Published row', { exact: true }).isVisible(), true);
      assert.deepEqual(calls.filter(({ path }) => path.endsWith('/refresh-snapshot')).map(({ method }) => method),
        ['GET', 'POST', 'GET']);
    });
  });
}

const sharedSnapshotCache = (snapshotRevision, status) => ({
  scope: 'staticSnapshot', status, enabled: true, sharedAcrossUsers: true, backend: 'redis',
  key: 'a'.repeat(16), publishedAt: '2026-11-26T06:00:00Z', specHash: 'c'.repeat(64), paramsHash: 'any', snapshotRevision
});

for (const [locale, width, message, reloadLabel] of [
  ['ru', 390, 'Снимок обновлён для всех пользователей. Данные на экране не заменены, поскольку изменились условия просмотра.', 'Перечитать снимок'],
  ['en', 1280, 'The snapshot was updated for all users. The displayed data was not replaced because the viewing conditions changed.', 'Reload snapshot']
]) {
  test('shared refresh preserves changed Viewer controls after a delayed POST: ' + locale, async () => {
    const before = 'a'.repeat(64);
    const after = 'b'.repeat(64);
    const post = deferred();
    let revision = before;
    let readRevision = before;
    const snapshot = (snapshotRevision, published) => shellPayload({ kind: 'public', snapshotRevision }, [all], {
      snapshotFound: true, action: published ? 'refresh-snapshot' : 'run', mode: 'shared', template: { code: 'Report', active: true },
      cache: sharedSnapshotCache(snapshotRevision, published ? 'snapshot-published' : 'snapshot-hit')
    });
    await withViewer({ kind: 'public', snapshotRefreshSessionPresent: true, locale, viewport: { width, height: 840 }, async respond(call) {
      if (call.path.endsWith('/refresh-snapshot')) {
        if (call.method === 'GET') return { available: true, mode: 'shared', snapshotRevision: revision };
        await post.promise;
        revision = after;
        return { headers: capturedRefreshHeaders, body: snapshot(after, true) };
      }
      const q = call.query;
      if (!q) return snapshot(readRevision, false);
      return rowPage(q, [q.snapshotRevision === after ? 'New row' : q.sort || q.search ? 'Current row' : 'Old row']);
    } }, async (page, calls) => {
      const refresh = page.locator('[data-action="snapshot-refresh"]');
      const reload = page.getByRole('button', { name: reloadLabel, exact: true });
      const status = page.locator('[data-snapshot-status]');
      const current = page.getByRole('cell', { name: 'Current row', exact: true });
      await page.getByText('Old row', { exact: true }).waitFor();
      page.once('dialog', (dialog) => dialog.accept());
      await Promise.all([
        page.waitForRequest((request) => request.method() === 'POST' && request.url().includes('/refresh-snapshot?')),
        refresh.click()
      ]);
      if (locale === 'ru') await page.locator('[data-large-row-search]').fill('row');
      else await action(page, 'sort').click();
      await current.waitFor();
      const receipt = waitForRefreshReceipt(page);
      post.resolve();
      await receipt;
      const notice = await status.innerText();
      assert.ok(notice.startsWith(message), notice);
      await assertVisibleInWidth(status, width);
      await assertVisibleInWidth(current, width);
      await assertVisibleInWidth(reload, width);
      assert.equal(await reload.innerText(), reloadLabel);
      assert.equal(await refresh.isDisabled(), true);
      assert.equal(await action(page, 'sort').isDisabled(), true);
      assert.equal(await page.locator('[data-large-row-search]').isDisabled(), true);
      assert.equal(await page.locator('[data-action="check-current-snapshot"]').count(), 0);
      const primary = calls.find(({ method, path }) => method === 'POST' && path.endsWith('/refresh-snapshot'));
      assert.equal(primary.body.expectedSnapshotRevision, before);
      assertRefreshReceipt(calls, primary, 'display_preserved', 'snapshot', 'snapshot_view_changed', primary);
      assert.equal(calls.some(({ query }) => query?.snapshotRevision === after), false);

      // A stale read must not unlock another write against the old revision.
      await reload.click();
      await status.filter({ hasText: locale === 'ru' ? 'Шаблон или снимок изменился' : 'The template or snapshot changed' }).waitFor();
      await assertVisibleInWidth(current, width);
      assert.equal(await refresh.isDisabled(), true);
      readRevision = after;
      await reload.click();
      await assertVisibleInWidth(page.getByRole('cell', { name: 'New row', exact: true }), width);
      await refresh.waitFor();
      assert.equal(await refresh.isEnabled(), true);
      assert.equal(await action(page, 'sort').isEnabled(), true);
      assert.deepEqual(calls.filter(({ path }) => path.endsWith('/run')).map(({ method }) => method), ['GET', 'GET', 'GET']);
      const rows = calls.filter(({ query }) => query?.op === 'rows').map(({ query }) => query);
      assert.deepEqual(rows.map((q) => q.snapshotRevision), [before, before, after]);
      assert.deepEqual(rows[2], { ...rows[1], snapshotRevision: after });
      assert.deepEqual(calls.filter(({ path }) => path.endsWith('/refresh-snapshot')).map(({ method }) => method),
        ['GET', 'POST', 'GET']);
    }).finally(() => post.resolve());
  });
}

test('shared refresh keeps Rows mode and changes table page size but not option size', async () => {
  const before = 'a'.repeat(64);
  const after = 'b'.repeat(64);
  const pendingRows = deferred();
  let capabilityRevision = before;
  await withViewer({ kind: 'public', snapshotRefreshSessionPresent: true, async respond(call) {
    if (call.path.endsWith('/csrf')) return { success: true, token: 'fixture' };
    if (call.path.endsWith('/refresh-snapshot')) {
      if (call.method === 'GET') return { available: true, mode: 'shared', snapshotRevision: capabilityRevision };
      capabilityRevision = after;
      return { headers: capturedRefreshHeaders, body: shellPayload({ kind: 'public', snapshotRevision: after, pageSize: 2 }, [grouped(keyed)], {
        snapshotFound: true, action: 'refresh-snapshot', mode: 'shared', template: { code: 'Report', active: true },
        cache: sharedSnapshotCache(after, 'snapshot-published')
      }) };
    }
    const q = call.query;
    if (!q) return shellPayload({ kind: 'public', snapshotRevision: before, pageSize: 3 }, [grouped(keyed)], {
      snapshotFound: true, action: 'run', cache: sharedSnapshotCache(before, 'snapshot-hit')
    });
    if (q.op === 'options') return { items: [{ key: 'item', label: 'Item' }], total: 1, offset: 0, limit: q.limit };
    if (q.view === 'rows') {
      if (q.snapshotRevision === after) await pendingRows.promise;
      return rowPage(q, ['Row page ' + q.limit]);
    }
    return rowPage(q, ['Group page ' + q.limit], { groupIds: ['group-1'] });
  } }, async (page, calls) => {
    const region = page.getByRole('region', { name: keyed.name });
    const trigger = action(region, 'picker');
    const group = viewGroup(page.locator('.snapshot-toolbar'));
    const summary = viewButton(group, 'summary', 'Summary');
    const rows = viewButton(group, 'rows', 'Rows');
    await trigger.click();
    await region.getByRole('button', { name: 'Item', exact: true }).click();
    await region.getByText('Group page 3', { exact: true }).waitFor();
    await rows.click();
    await region.getByText('Row page 3', { exact: true }).waitFor();
    page.once('dialog', (dialog) => dialog.accept());
    await Promise.all([
      page.waitForRequest((request) => tableQuery(request)?.snapshotRevision === after && tableQuery(request)?.op === 'rows'),
      page.getByRole('button', { name: 'Refresh shared snapshot' }).click()
    ]);
    await assertVisibleInWidth(region.getByText('Row page 3', { exact: true }), 1280);
    assert.equal(calls.some(({ path }) => path === refreshReceiptPath), false);
    const receipt = waitForRefreshReceipt(page);
    pendingRows.resolve();
    await receipt;
    await region.getByText('Row page 2', { exact: true }).waitFor();
    await assertViewMode(summary, rows, 'rows');
    await summary.click();
    await region.getByText('Group page 2', { exact: true }).waitFor();
    await trigger.click();
    await action(region, 'option').and(region.getByRole('button', { name: 'Item', exact: true })).waitFor();
    const primary = calls.find((call) => call.method === 'POST' && call.path.endsWith('/refresh-snapshot'));
    assertRefreshReceipt(calls, primary, 'display_replaced', 'render', 'none');
    assert.deepEqual(calls.filter(({ query }) => query).map(({ refreshId }) => refreshId),
      [undefined, undefined, undefined, primary.refreshId, primary.refreshId, undefined, undefined]);
    const requests = calls.filter(({ query }) => query).map(({ query }) => [query.snapshotRevision, query.op, query.limit, query.view]);
    assert.deepEqual(requests, [
      [before, 'options', 10, undefined], [before, 'rows', 3, undefined], [before, 'rows', 3, 'rows'],
      [after, 'options', 10, undefined], [after, 'rows', 2, 'rows'], [after, 'rows', 2, undefined], [after, 'options', 10, undefined]
    ]);
  }).finally(() => pendingRows.resolve());
});

test('personal snapshot refresh preserves the visible snapshot when the initial protected rows fail', async () => {
  const revision = 'a'.repeat(64);
  await withViewer({ kind: 'public', snapshotRefreshSessionPresent: true, respond(call) {
    if (call.path.endsWith('/refresh-snapshot')) {
      if (call.method === 'GET') return { available: true, mode: 'personal', snapshotRevision: revision };
      return { headers: capturedRefreshHeaders, body: shellPayload({ kind: 'personal', viewId: 'personal-id' }, [all], {
        snapshotFound: true, action: 'refresh-snapshot', mode: 'personal', template: { code: 'Report', active: true }, cache: null
      }) };
    }
    if (!call.query) return shellPayload({ kind: 'public', snapshotRevision: revision }, [all], {
      snapshotFound: true, cache: { scope: 'staticSnapshot', snapshotRevision: revision }
    });
    if (call.query.viewId === 'personal-id') return { status: 502, body: { success: false } };
    return rowPage(call.query, ['Published row']);
  } }, async (page, calls) => {
    const row = page.getByRole('cell', { name: 'Published row', exact: true });
    await assertVisibleInWidth(row, 1280);
    await Promise.all([waitForRefreshReceipt(page), page.getByRole('button', { name: 'Refresh for me', exact: true }).click()]);
    const primary = calls.find(({ method, path }) => method === 'POST' && path.endsWith('/refresh-snapshot'));
    const child = calls.find(({ query }) => query?.viewId === 'personal-id');
    assert.equal(child.refreshId, primary.refreshId);
    assertRefreshReceipt(calls, primary, 'display_preserved', 'rows', 'http_error', child);
    await assertVisibleInWidth(row, 1280);
    assert.match(await page.locator('[data-snapshot-status]').innerText(), /The refresh was confirmed.*Refresh ID:/);
    assert.equal(await page.locator('[data-runtime-refresh-id]').innerText(), primary.refreshId);
  });
});

for (const denialAt of ['snapshot', 'rows', 'paging']) {
  test(`revoked personal snapshot access clears protected output (${denialAt})`, async () => {
    const revision = 'a'.repeat(64);
    const denied = { status: 403, body: { success: false, reason: 'data_access_denied' } };
    let revoked = false;
    await withViewer({ kind: 'public', snapshotRefreshSessionPresent: true, respond(call) {
      if (call.path.endsWith('/refresh-snapshot')) {
        if (call.method === 'GET') return { available: true, mode: 'personal', snapshotRevision: revision };
        if (revoked && denialAt === 'snapshot') return { ...denied, headers: capturedRefreshHeaders };
        return { headers: capturedRefreshHeaders, body: shellPayload({ kind: 'personal', viewId: 'personal' }, [all], {
          snapshotFound: true, action: 'refresh-snapshot', mode: 'personal', template: { code: 'Report', active: true }, cache: null
        }) };
      }
      if (!call.query) return shellPayload({ kind: 'public', snapshotRevision: revision }, [all], {
        snapshotFound: true, cache: { scope: 'staticSnapshot', snapshotRevision: revision }
      });
      if (call.query.viewId === 'personal') return revoked ? denied : rowPage(call.query, ['Protected row'], { total: 51 });
      return rowPage(call.query, ['Published row']);
    } }, async (page) => {
      const refresh = page.getByRole('button', { name: 'Refresh for me', exact: true });
      const personal = page.getByRole('cell', { name: 'Protected row', exact: true });
      await refresh.click();
      await personal.waitFor();
      revoked = true;
      if (denialAt === 'paging') await action(page.getByRole('region', { name: all.name }), 'rows-next').click();
      else await refresh.click();
      await personal.waitFor({ state: 'detached' });
      await page.getByRole('alert').waitFor();
      const reload = page.locator('[data-action="snapshot-reload"]');
      assert.equal(await reload.evaluate((button) => button === document.activeElement), true);
      await reload.press('Enter');
      await page.getByRole('cell', { name: 'Published row', exact: true }).waitFor();
    });
  });
}

test('dependent-only partial access is announced on selector change and full refresh', async () => {
  const key = 'k_' + 'A'.repeat(43);
  const dependent = { ...ordinary, viewerBlock: 'table-1', viewerSelectors: [keyed.name] };
  let partial = true;
  await withViewer({ kind: 'dynamic', respond({ query, params }) {
    if (!query) return shellPayload({ kind: 'dynamic' }, [keyed, { ...dependent, awaitingSelection: true }], {
      cache: { enabled: true, status: params.refresh === '1' ? 'refresh' : 'ready' }
    });
    if (query.op === 'options') return { items: [{ key, label: 'Object' }], total: 1, offset: 0, limit: 10 };
    if (query.op === 'dependents') {
      const payload = shellPayload({ kind: 'dynamic' }, [{ ...dependent, rows: [{ value: 'Dependent row' }] }]);
      if (partial) payload.result.reportAccess = { partial: true };
      return payload;
    }
    return rowPage(query, ['Object row'], { viewId: 'keyed' });
  } }, async (page) => {
    const warning = page.getByText('You do not have access to the full report. Some fields are hidden.', { exact: true });
    const owner = page.getByRole('region', { name: keyed.name });
    await action(owner, 'picker').click();
    await owner.getByRole('button', { name: 'Object', exact: true }).click();
    await page.locator('[data-viewer-dependent-access]').getByRole('status').waitFor();
    await page.locator('[data-action="runtime-refresh"]').click();
    await page.waitForFunction(() => !document.querySelector('[data-viewer-dependent-access]')?.textContent);
    await warning.waitFor();
    partial = false;
    await page.locator('[data-action="runtime-refresh"]').click();
    await warning.waitFor({ state: 'detached' });
  });
});
