import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright';
import { renderDynamicPagesShell } from '../../scripts/dev-proxy-server.mjs';

const url = 'https://viewer.test/report?lang=ru&noCache=1&region=private-parameter';
const selector = '[data-result-filter]';
const zoom = '[data-diagram-viewport]';
const storageKey = 'cmdp:viewer:v1:top';

async function fixture(t, embedded = false, options = {}) {
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || '/usr/bin/google-chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: embedded ? 390 : 1280, height: 720 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  const calls = [];
  const receipts = [];
  const session = { username: 'private-login', role: 'staff', tenant: 'A' };
  const table = {
    name: 'inventory', columns: ['value', 'type'],
    rows: Array.from({ length: 120 }, (_, i) => ({ value: 'record ' + i, type: i % 2 ? 'odd' : 'even', raw: 'row-secret' })),
    autoPageSize: embedded ? 4 : undefined
  };
  const diagram = { name: 'diagram', nodes: [], svg: { rendered: true,
    content: '<svg viewBox="0 0 1900 1400"><text x="30" y="60">Diagram</text></svg>' } };
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    const simulated = sessionStorage.getItem('simulateDiscard');
    if (simulated) {
      sessionStorage.removeItem('simulateDiscard');
      Object.defineProperty(document, 'wasDiscarded', { value: true });
      if (simulated === 'blocked') Object.defineProperty(window, 'sessionStorage', { get() { throw new Error('Storage disabled'); } });
      if (simulated === 'malformed') sessionStorage.setItem('cmdp:viewer:v1:top', '{');
    }
  });
  await page.route('https://wiki.test/**', route => route.fulfill({
    contentType: 'text/html', body: '<iframe name="report" style="width:100%;height:660px" src="' + url + '"></iframe>'
  }));
  const reportUrl = options.http ? url.replace('https:', 'http:') : url;
  await page.route(new URL(reportUrl).origin + '/**', route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === '/report') return route.fulfill({ contentType: 'text/html', body: renderDynamicPagesShell({
      mode: 'runtime', templateCode: 'Test', root: 'Root_A', session, openRoute: 'session', openId: crypto.randomUUID()
    }) });
    if (path.endsWith('/client-log')) return route.fulfill({ status: 204 });
    if (path.endsWith('/csrf')) return route.fulfill({ json: { success: true, token: 'fixture' } });
    if (path.endsWith('/open-diagnostics')) {
      receipts.push(request.postDataJSON());
      return route.fulfill({ status: 202, json: { success: true } });
    }
    calls.push(request);
    const headers = request.headers()['x-cmdp-open-reason'] === 'discard' && !embedded
      ? { 'X-CMDP-Report-Request-ID': request.headers()['x-request-id'], 'X-CMDP-Open-Captured': '1' } : {};
    if (options.context) headers['X-CMDP-Viewer-Context'] = options.context;
    if (options.respond) return options.respond({ route, request, headers, table, path });
    return route.fulfill({ headers, json: { success: true, result: { tables: [table], diagrams: [diagram] } } });
  });
  const frame = () => embedded ? page.frame({ name: 'report' }) : page;
  const ready = async () => {
    await frame().locator(selector).waitFor();
    await frame().evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    assert.deepEqual(errors, []);
    return frame();
  };
  const reload = async (discarded = true) => {
    if (discarded) await frame().evaluate(mode => sessionStorage.setItem('simulateDiscard', mode), discarded);
    await page.reload();
    return ready();
  };
  await page.goto(embedded ? 'https://wiki.test/' : reportUrl);
  return { view: await ready(), calls, receipts, reload, session, table };
}

for (const embedded of [false, true]) {
  test('Discard restores ordinary Viewer filters, sort, page, diagram and scroll; reload resets them, iframe=' + embedded, async t => {
    const { view, calls, receipts, reload } = await fixture(t, embedded);
    await view.locator(selector).fill('record');
    await view.locator('[data-viewer-column-filter="type"]').click();
    await view.locator('[data-filter-contains]').fill('odd');
    await view.locator('[data-filter-apply]').click();
    await view.locator('[data-result-sort="value"]').click();
    if (embedded) await view.locator('[data-large-action="rows-next"]').click();
    await view.locator('[data-action="diagram-zoom-in"]').click();
    // Let the sticky header reveal the focused button before simulating a later scroll.
    await view.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    await view.evaluate(() => {
      document.querySelector('[data-diagram-viewport-canvas]').scrollTo(160, 100);
      document.querySelector('[data-viewer-rows]').scrollTo(0, 250);
      window.scrollTo(0, 100);
    });
    const snapshot = frame => frame.evaluate(() => {
      const diagram = document.querySelector('[data-diagram-viewport-canvas]');
      return [document.querySelector('[data-result-filter]').value,
        document.querySelector('[data-viewer-rows]').scrollTop, window.scrollY, diagram.scrollLeft, diagram.scrollTop,
        document.querySelector('[data-diagram-viewport]').dataset.diagramViewportScale,
        document.querySelector('th[aria-sort]')?.getAttribute('aria-sort'),
        Array.from(document.querySelectorAll('[data-result-row]')).filter(row => row.offsetHeight).map(row => row.innerText)];
    });
    const before = await snapshot(view);
    assert.ok(before[2] && before[3] && before[4] && before[6]);
    assert.ok(before[7].length && before[7].every(text => text.includes('odd')));
    if (!embedded) assert.ok(before[1]);
    await view.waitForFunction(y => Object.keys(sessionStorage).some(key =>
      key.startsWith('cmdp:viewer:') && JSON.parse(sessionStorage[key]).scroll.y === y), before[2]);
    const receipt = !embedded && view.waitForResponse(response => response.url().includes('/open-diagnostics?'));
    const restored = await reload();
    await receipt;
    assert.deepEqual(await snapshot(restored), before);
    assert.equal(calls.length, 2);
    for (const request of calls) {
      assert.equal(request.method(), 'GET');
      assert.equal(new URL(request.url()).searchParams.get('noCache'), '1');
      assert.ok(!request.headers()['x-cmdp-refresh-id']);
    }
    const normal = await reload(false);
    assert.deepEqual(calls.map(call => call.headers()['x-cmdp-open-reason']), [undefined, 'discard', undefined]);
    assert.deepEqual(receipts, embedded ? [] : [{
      outcome: 'restored', count: 2, reasons: [], httpRequestId: calls[1].headers()['x-request-id']
    }]);
    assert.equal(await normal.locator(selector).inputValue(), '');
    assert.equal(await normal.locator(zoom).getAttribute('data-diagram-viewport-scale'), '1');
    assert.equal(await normal.evaluate(() => window.scrollY), 0);
  });
}

test('Viewer also restores automatic pages with no search or sort controls', async t => {
  const { view, table, calls } = await fixture(t);
  table.presentation = { filters: false, sortable: false };
  table.autoPageSize = 4;
  const next = view.locator('[data-large-action="rows-next"]');
  await view.reload();
  await next.click();
  await view.getByRole('cell', { name: 'record 4', exact: true }).waitFor();
  await view.evaluate(() => sessionStorage.setItem('simulateDiscard', 'true'));
  await view.reload();
  await view.getByRole('cell', { name: 'record 4', exact: true }).waitFor();
  assert.equal(calls.length, 3);
});

test('Viewer ignores another context, stale columns, malformed and unavailable tab storage', async t => {
  const { view, reload, session, table } = await fixture(t);
  await view.locator(selector).fill('record');
  await view.waitForFunction(key => sessionStorage.getItem(key)?.includes('record'), storageKey);
  const raw = await view.evaluate(key => sessionStorage.getItem(key), storageKey);
  assert.doesNotMatch(raw, /private-login|private-parameter|row-secret|<svg|record 1|viewId|sessionId/);
  session.role = 'new-role';
  await reload();
  assert.equal(await view.locator(selector).inputValue(), '');
  await view.locator('[data-viewer-column-filter="type"]').click();
  await view.locator('[data-filter-contains]').fill('odd');
  await view.locator('[data-filter-apply]').click();
  table.columns = ['value'];
  await reload();
  assert.equal(await view.locator('[data-result-row]:visible').count(), 120);
  await reload('malformed');
  assert.equal(await view.locator('[data-result-row]:visible').count(), 120);
  await reload('blocked');
  assert.equal(await view.locator('[data-result-row]:visible').count(), 120);
});

test('HTTP Viewer uses the opaque /run context without Web Crypto and rejects a changed context', async t => {
  const options = { http: true, context: 'a'.repeat(64) };
  const { view, reload } = await fixture(t, false, options);
  assert.equal(await view.evaluate(() => !!crypto.subtle), false);
  await view.locator(selector).fill('record 2');
  await view.waitForFunction(key => sessionStorage.getItem(key)?.includes('record 2'), storageKey);
  const raw = await view.evaluate(key => sessionStorage.getItem(key), storageKey);
  assert.doesNotMatch(raw, /private-login|private-parameter|row-secret/);
  assert.equal(JSON.parse(raw).identity, options.context);
  await reload();
  assert.equal(await view.locator(selector).inputValue(), 'record 2');
  options.context = 'b'.repeat(64);
  await reload();
  assert.equal(await view.locator(selector).inputValue(), '');
});

for (const [status, discard] of [[403, true], [422, false]]) {
  test('Failed /run consumes old Viewer state before it can be restored again, status=' + status, async t => {
    const options = {};
    const { view, reload } = await fixture(t, false, options);
    await view.locator(selector).fill('record 8');
    await view.waitForFunction(key => sessionStorage.getItem(key)?.includes('record 8'), storageKey);
    options.respond = ({ route }) => route.fulfill({ status, json: { success: false } });
    if (discard) await view.evaluate(() => sessionStorage.setItem('simulateDiscard', 'yes'));
    const done = view.waitForResponse(response => response.status() === status);
    await view.reload();
    await done;
    assert.equal(await view.evaluate(key => sessionStorage.getItem(key), storageKey), null);
    delete options.respond;
    await reload();
    assert.equal(await view.locator(selector).inputValue(), '');
  });
}

for (const kind of ['dynamic', 'public']) {
  test('Failed ' + kind + ' page keeps sibling filters, retries with saved controls and never falls back to all rows', async t => {
    const searches = [];
    let fail = false;
    const large = { name: 'Paged', columns: ['value'], rows: [], presentation: { largeTable: { mode: 'all' } } };
    const options = { respond({ route, request, headers, path, table }) {
      if (path.endsWith('/run')) return route.fulfill({ headers, json: { success: true,
        tableView: { kind, pageSize: 10, snapshotRevision: kind === 'public' ? 'revision' : undefined },
        cache: kind === 'public' ? { scope: 'staticSnapshot', snapshotRevision: 'revision' } : {},
        result: { tables: [{ ...table, published: true }, large] } } });
      const query = request.postDataJSON() ?? JSON.parse(new URL(request.url()).searchParams.get('cmdpTable'));
      searches.push(query.search);
      if (fail) return route.fulfill({ status: 422, headers: { 'X-Request-ID': 'failed-page' },
        json: { success: false, reason: 'table_result_incomplete' } });
      const rows = [{ value: 'Alpha' }, { value: 'Beta' }].filter(row => row.value.includes(query.search));
      return route.fulfill({ json: { table: { ...large, rows }, total: rows.length, unfilteredTotal: 2, limit: 10, offset: 0 } });
    } };
    const { view, calls, receipts, reload } = await fixture(t, false, options);
    await view.locator(selector).fill('record 3');
    const rows = view.locator('[data-large-rows] td');
    await rows.first().waitFor();
    await view.locator('[data-large-row-search]').fill('Beta');
    await view.getByRole('cell', { name: 'Beta', exact: true }).waitFor();
    await rows.filter({ hasText: 'Alpha' }).waitFor({ state: 'hidden' });
    await view.waitForFunction(key => sessionStorage.getItem(key)?.includes('Beta'), storageKey);
    fail = true;
    const receipt = view.waitForResponse(response => response.url().includes('/open-diagnostics?'));
    await reload();
    await receipt;
    assert.equal(await view.locator(selector).inputValue(), 'record 3');
    assert.match(await view.locator('[role=alert]').innerText(), /422.*failed-page/);
    assert.deepEqual(searches, ['', 'Beta', 'Beta']);
    assert.deepEqual(receipts.map(({ outcome, count, reasons }) => [outcome, count, reasons]), [['partial', 1, ['request']]]);
    await view.locator(selector).fill('record 5');
    fail = false;
    await view.locator('[data-viewer-restore-retry]').click();
    await rows.first().waitFor();
    assert.equal(await view.locator(selector).inputValue(), 'record 5');
    assert.deepEqual(await rows.allTextContents(), ['Beta']);
    assert.deepEqual(searches, ['', 'Beta', 'Beta', 'Beta']);
    assert.ok(calls.every(request => !new URL(request.url()).searchParams.has('refresh')));
  });
}
