import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright';
import { defaultRuntimeConfig, renderDynamicPagesShell } from '../../scripts/dev-proxy-server.mjs';
import { defaultCmdbBuildViewSpec, executeCmdbBuildViewSpec } from '../../src/special-renderers/cmdb-build-view.mjs';

const origin = 'https://cmdb-model-view.test';
const api = '/cmdbuild/custom-api';
const rest = '/cmdbuild/services/rest/v3';
const session = { username: 'fixture', role: 'fixture', rolePrivileges: { admin_classes_modify: true } };
const code = 'ModelBrowserFixture';
const designerPath = '/cmdbuild/dynamicpages/ui/designer/run';
const viewerPath = '/cmdbuild/dynamicpages/ui/run/' + code;
const viewerQuery = '?lang=en&fixture=keep%20this%26that';
const snapshotHash = '#cmdp-current-snapshot';
const leafId = 'cmdp-build-class-FixtureLeaf';
const domainId = 'cmdp-build-domain-FixtureLink';
const classTitle = 'summary[data-cmdp-model-class-title]';
const startup = "  updateChrome();\n  setupLanguageSelector();\n  if (boot.mode === 'runtime') loadRuntime();\n  else loadDesigner();";

// Minimal saved v00.00.00.33 markup, including an empty section without a CSS class.
const legacySnapshotHtml = `<section class="cmdp-build-view" data-cmdp-model-view>
  <div class="cmdp-build-toolbar">
    <a href="#cmdp-build-domains">Domains: 0</a>
    <input class="result-table-filter cmdp-build-search" data-result-filter placeholder="Search in CMDBuild model">
  </div>
  <section id="cmdp-build-classes" class="cmdp-build-section"><h2>Classes</h2>
    <details class="cmdp-build-panel" data-result-row open><summary>Fixture class</summary></details>
  </section>
  <section id="cmdp-build-domains"><h2>Domains</h2><div class="notice">No domains found.</div></section>
  <section id="cmdp-build-lookups" class="cmdp-build-section"><h2>Lookups</h2>
    <details id="cmdp-build-lookup-FixtureLookup" class="cmdp-build-panel" data-result-row data-cmdp-model-search-context="lookupparenttoken">
      <summary><span class="cmdp-build-title">Fixture lookup</span><code>FixtureLookup</code></summary>
      <table class="compact cmdp-build-table"><tbody><tr data-result-row><td>Fixture value</td></tr></tbody></table>
    </details>
  </section>
</section>`;

const help = [
  '<table><caption>Fixture limits</caption><tr><th colspan="2">Thresholds</th></tr>',
  '<tr><td>Minimum</td><td>42</td></tr></table>',
  '<p>Plain guidance</p>',
  '</template><script>window.modelHelpRan = true</script>',
  '<img src="/fixture-help-probe" onerror="window.modelHelpRan = true">',
  '<p style="background-image:url(/fixture-help-probe)" onclick="window.modelHelpRan = true">Click guidance</p>'
].join('');

function modelFixture({ snapshot, incomplete, domainsUnavailable, sourceCount = 2 }) {
  const spec = defaultCmdbBuildViewSpec();
  if (snapshot) spec.publish.mode = 'staticSnapshot';
  const wideHelp = '<table><caption>Fixture measurement history</caption><tr>' +
    Array.from({ length: 12 }, (_, index) => `<th>Measurement ${index + 1}</th>`).join('') + '</tr><tr>' +
    Array.from({ length: 12 }, (_, index) => `<td>Fixture value ${index + 1}</td>`).join('') + '</tr></table>';
  const template = { id: 1, active: true, code, description: 'Model browser fixture', spec };
  const extra = Array.from({ length: sourceCount - 2 }, (_, i) => 'Source' + i);
  const domains = [
    { name: 'FixtureLink', source: 'FixtureOther', destination: 'FixtureLeaf', cardinality: '1:N' },
    { name: 'FixturePeer', source: 'FixtureOther', destination: 'FixtureBranch', cardinality: '1:1' },
    { name: 'FixtureMulti', sources: ['FixtureBranch', 'FixtureRoot', ...extra], destinations: ['FixtureNode', 'FixtureOther'], cardinality: '1:N' }
  ];
  const domainAttributes = {
    FixtureLink: [{ name: 'EdgeWeightToken', type: 'integer' }],
    FixtureMulti: [{ name: 'MultiWeightToken', type: 'integer' }],
    FixturePeer: []
  };
  const attributes = (name) => `${rest}/classes/${name}/attributes?scope=service&limit=1000`;
  const metadata = new Map([
    [rest + '/translations?scope=service&limit=100000', []],
    [rest + '/classes?limit=500&detailed=true', [
      { name: 'FixtureRoot', prototype: true },
      { name: 'FixtureBranch', parent: 'FixtureRoot', prototype: true },
      { name: 'FixtureNode', parent: 'FixtureBranch', prototype: true },
      { name: 'FixtureLeaf', parent: 'FixtureNode' },
      { name: 'FixtureOther' },
      ...extra.map((name) => ({ name }))
    ]],
    ...extra.map((name) => [attributes(name), []]),
    [attributes('FixtureRoot'), [{ name: 'FixtureOrigin', type: 'string' }]],
    [attributes('FixtureBranch'), []],
    [attributes('FixtureNode'), []],
    [attributes('FixtureLeaf'), [
      { name: 'FixtureOrigin', type: 'string', inherited: true },
      { name: 'FixtureStatus', type: 'lookup', lookupType: 'FixtureLookup' },
      { name: 'DeepSearchToken', type: 'string', help: snapshot ? wideHelp : help }
    ]],
    [attributes('FixtureOther'), []],
    [rest + '/domains?limit=500', domains],
    ...domains.flatMap((domain) => [
      [rest + '/domains/' + domain.name, domain],
      [rest + '/domains/' + domain.name + '/attributes?scope=service&limit=1000', domainAttributes[domain.name]]
    ]),
    [rest + '/lookup_types?limit=1000', [{ name: 'FixtureLookup', parent: 'LookupParentToken' }]],
    [rest + '/lookup_types/FixtureLookup/values?scope=service&limit=1000', [
      { _id: 1, description: 'LookupValueToken', code: 'first' },
      { _id: 2, description: 'Other lookup value', code: 'second' },
      { _id: 3, description: 'Device 10', code: 'x', parent: 1 },
      { _id: 4, description: 'Device 2', code: 'y', parent: 1 }
    ]]
  ]);
  async function execute() {
    const unexpected = [];
    const result = await executeCmdbBuildViewSpec(async (path) => {
      if (domainsUnavailable && path === rest + '/domains?limit=500') return { ok: false, statusCode: 503 };
      if (metadata.has(path)) return { ok: true, statusCode: 200, json: {
        success: true, data: metadata.get(path),
        ...(Array.isArray(metadata.get(path)) ? { meta: {
          total: incomplete && path === rest + '/domains?limit=500' ? 501 : metadata.get(path).length
        } } : {})
      } };
      unexpected.push(path);
      return { ok: false, statusCode: 404 };
    }, spec, {}, { limits: { maxDomains: 500 } });
    assert.deepEqual(unexpected, [], 'unexpected CMDBuild reads');
    return { success: true, template, result };
  }
  return { template, execute };
}

async function withModelShell(mode, run, {
  snapshot = false, snapshotHtml, viewport, incomplete = false, domainsUnavailable = false, sourceCount,
  hash = snapshot ? snapshotHash : '#' + leafId, tableHeight
} = {}) {
  const { template, execute } = modelFixture({ snapshot, incomplete, domainsUnavailable, sourceCount });
  const response = await execute();
  if (snapshot) Object.assign(response, {
    action: 'run', snapshotFound: true,
    cache: { scope: 'staticSnapshot', snapshotRevision: 'fixture-revision' }
  });
  if (snapshotHtml) response.result.html = snapshotHtml;
  const isDesigner = mode === 'designer';
  const path = isDesigner ? designerPath : viewerPath;
  const runPath = isDesigner ? '/draft/preview' : (snapshot ? '/public-snapshots/' : '/templates/') + code + '/run';
  let html = renderDynamicPagesShell({ mode, session: snapshot ? null : session, templateCode: code, designerSection: 'run', root: 'Root_A' });
  if (tableHeight) html = html.replace('</head>', `<style>#cmdp-build-domains > .table-wrap { max-height: ${tableHeight}px }</style></head>`);
  if (isDesigner) {
    // Seed a saved synthetic template without mocking rendering or mounting the model view.
    assert.ok(html.includes(startup), 'Designer startup hook');
    html = html.replace(startup, `
      window.seedModelTemplate = (template, config) => {
        state.config = { exists: true, runtimeConfig: config };
        state.selectedTemplate = template;
        state.designerSection = 'run';
        hydrateDesignerStateFromTemplate({ replaceRunParams: true });
        renderDesigner();
      };
      updateChrome();
      setupLanguageSelector();`);
  }
  const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || '/usr/bin/google-chrome' });
  try {
    const page = await browser.newPage({ serviceWorkers: 'block', ...(viewport ? { viewport, isMobile: true, hasTouch: true } : {}) });
    page.setDefaultTimeout(5000);
    const errors = [], unexpected = [], requests = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.route('**/*', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const method = request.method();
      if (url.origin === origin) {
        if (method === 'GET' && url.pathname === path) return route.fulfill({ contentType: 'text/html', body: html });
        if (url.pathname === api + '/client-log') return route.fulfill({ status: 204 });
        if (method === 'GET' && url.pathname === api + '/csrf') return route.fulfill({ json: { success: true, token: 'fixture-csrf' } });
        if (method === (isDesigner ? 'POST' : 'GET') && url.pathname === api + runPath) {
          requests.push(isDesigner ? request.postDataJSON() : Object.fromEntries(url.searchParams));
          return route.fulfill({ json: response });
        }
      }
      unexpected.push(`${method} ${url.href}`);
      return route.abort();
    });
    try {
      await page.goto(origin + path + (isDesigner ? '?lang=en' : viewerQuery + hash));
      if (isDesigner) {
        await page.evaluate(([template, config]) => window.seedModelTemplate(template, config), [template, defaultRuntimeConfig()]);
        await page.locator('[data-action="visualize-editor"]').click();
      }
      const root = page.locator('[data-cmdp-model-view]');
      await root.waitFor({ state: 'visible' });
      const afterMount = (request) => {
        const url = new URL(request.url());
        if (url.pathname !== api + '/client-log') unexpected.push(`after mount: ${request.method()} ${url.pathname}`);
      };
      page.on('request', afterMount);
      async function discard(override) {
        const key = 'cmdp:viewer:v1:top';
        const saved = await root.evaluate((view) => view.cmdpModelView.capture());
        await page.waitForFunction(({ key, saved }) => {
          const model = JSON.parse(sessionStorage.getItem(key))?.model;
          return JSON.stringify(model) === JSON.stringify(saved);
        }, { key, saved });
        await page.addInitScript(({ key, override }) => {
          Object.defineProperty(document, 'wasDiscarded', { value: true });
          if (override) {
            const stored = JSON.parse(sessionStorage.getItem(key));
            stored.model = override;
            sessionStorage.setItem(key, JSON.stringify(stored));
          }
        }, { key, override });
        page.off('request', afterMount);
        await page.reload();
        await root.waitFor({ state: 'visible' });
        page.on('request', afterMount);
        assert.equal(await page.evaluate(() => document.wasDiscarded), true);
        assert.equal(requests.length, 2);
        return saved;
      }
      await run({ page, root, requests, discard });
    } finally {
      assert.deepEqual(errors, [], 'browser errors');
      assert.deepEqual(unexpected, [], 'unexpected browser requests, including Help resources');
    }
  } finally {
    await browser.close();
  }
}

test('Viewer controls four levels of subclasses independently of class attributes', async () => {
  await withModelShell('runtime', async ({ root, requests }) => {
    const parent = root.locator('details#cmdp-build-class-FixtureRoot');
    const originAttribute = parent.getByRole('cell', { name: 'FixtureOrigin', exact: true });
    const expand = root.locator('[data-model-branch] > button[data-model-expand][aria-label*="FixtureRoot"]');
    const children = root.locator('#cmdp-build-class-FixtureRoot + [data-cmdp-model-children]');
    const depth = (level) => root.locator(`button[data-model-depth="${level}"]`).click();
    const sort = root.locator('[data-model-class-sort]');
    const visibleClasses = () => root.locator('details[data-cmdp-model-class]:visible')
      .evaluateAll((nodes) => nodes.map((node) => node.id.replace('cmdp-build-class-Fixture', '')));

    assert.deepEqual(await visibleClasses(), ['Other', 'Root']);
    assert.equal(await expand.getAttribute('aria-expanded'), 'false');
    await parent.locator(classTitle).click();
    await originAttribute.waitFor({ state: 'visible' });
    assert.equal(await children.isVisible(), false, 'opening attributes does not expand subclasses');
    await expand.press('Enter');
    assert.equal(await expand.getAttribute('aria-expanded'), 'true');
    assert.equal(await children.isVisible(), true);
    assert.equal(await originAttribute.isVisible(), true, 'expanding subclasses leaves attributes open');
    await parent.locator(classTitle).click();
    assert.equal(await originAttribute.isVisible(), false);
    assert.equal(await children.isVisible(), true, 'closing attributes leaves subclasses visible');

    await depth(2);
    assert.deepEqual(await visibleClasses(), ['Other', 'Root', 'Branch']);
    await depth(3);
    assert.deepEqual(await visibleClasses(), ['Other', 'Root', 'Branch', 'Node']);
    await depth(4);
    assert.deepEqual(await visibleClasses(), ['Other', 'Root', 'Branch', 'Node', 'Leaf']);
    await depth(1);
    assert.deepEqual(await visibleClasses(), ['Other', 'Root']);
    await depth('all');
    assert.deepEqual(await visibleClasses(), ['Other', 'Root', 'Branch', 'Node', 'Leaf']);
    assert.equal(await root.locator('details[data-cmdp-model-class][open]').count(), 0);
    await sort.click();
    await sort.click();
    assert.deepEqual(await visibleClasses(), ['Root', 'Branch', 'Node', 'Leaf', 'Other'], 'sorting moves the entire branch');
    await sort.click();
    await expand.click();
    assert.deepEqual(await visibleClasses(), ['Other', 'Root']);
    assert.equal(requests.length, 1);
  }, { hash: '' });
});

test('Viewer follows class anchors and restores branches, attributes and counts after search', async () => {
  await withModelShell('runtime', async ({ page, root, requests }) => {
    const branch = root.locator('button[data-model-expand][aria-label*="FixtureBranch"]');
    const leaf = root.locator('details[data-cmdp-model-class]#' + leafId);
    const leafTitle = leaf.locator(':scope > ' + classTitle);
    const nativeAttribute = leaf.getByRole('cell', { name: 'DeepSearchToken', exact: true });
    const inherited = leaf.locator('tr[data-cmdp-model-inherited]').filter({ hasText: 'FixtureOrigin' });
    const showInherited = root.locator('input[type="checkbox"][data-cmdp-model-inherited-toggle]');
    const search = root.locator('input[data-result-filter]');
    const classes = root.locator('a[href="#cmdp-build-classes"]');
    const domains = root.locator('a[href="#cmdp-build-domains"]');
    const leafTitleFocused = () => leafTitle.evaluate((node) => node === node.ownerDocument.activeElement);

    await nativeAttribute.waitFor({ state: 'visible' });
    assert.equal(await leafTitleFocused(), true, 'initial hash focuses the nested class');
    assert.equal(await inherited.count(), 1);
    assert.equal(await inherited.getAttribute('hidden'), '');
    assert.equal(await showInherited.isChecked(), false);

    await leafTitle.click();
    await root.locator('button[data-model-depth="1"]').click();
    assert.equal(await leafTitle.isVisible(), false);
    await root.locator('[data-model-groups="expand"]').click();
    const classLink = root.locator('tr#' + domainId + ' a[href="#' + leafId + '"]');
    await classLink.click();
    await nativeAttribute.waitFor({ state: 'visible' });
    assert.equal(await leafTitleFocused(), true);
    assert.equal(new URL(page.url()).search, viewerQuery);
    assert.equal(new URL(page.url()).hash, '#' + leafId);

    await leafTitle.click();
    await branch.click();
    assert.equal(await leafTitle.isVisible(), false);
    const classCount = await classes.innerText();
    const domainCount = await domains.innerText();
    await search.fill('  deepsearchtoken  ');
    await nativeAttribute.waitFor({ state: 'visible' });
    assert.equal(await branch.getAttribute('aria-expanded'), 'true');
    assert.match(await classes.innerText(), /\b1\s*\/\s*5\b/, 'ancestors are context, not additional matches');
    assert.match(await domains.innerText(), /\b0\s*\/\s*3\b/);
    const box = await nativeAttribute.boundingBox();
    assert.ok(box?.width > 0 && box.height > 0);
    assert.equal(await leaf.getByText('FixtureStatus', { exact: true }).isVisible(), false, 'class index must not show unrelated attributes');
    assert.equal(await root.locator('#cmdp-build-domains').isVisible(), false);
    assert.equal(await root.locator('#cmdp-build-lookups').isVisible(), false);
    assert.equal(await root.locator('details[data-cmdp-model-class]#cmdp-build-class-FixtureOther').isVisible(), false);
    await search.clear();
    assert.equal(await leafTitle.isVisible(), false, 'clearing search restores the collapsed branch');
    assert.equal(await branch.getAttribute('aria-expanded'), 'false');
    assert.equal(await leaf.getAttribute('open'), null, 'the previously closed attributes stay closed');
    assert.equal(await classes.innerText(), classCount);
    assert.equal(await domains.innerText(), domainCount);

    await search.fill('FixtureOrigin');
    assert.equal(await leafTitle.isVisible(), false, 'hidden inherited attributes do not match search');
    await showInherited.check();
    await inherited.waitFor({ state: 'visible' });
    await showInherited.uncheck();
    assert.equal(await inherited.getAttribute('hidden'), '');
    assert.equal(await leafTitle.isVisible(), false);
    assert.equal(requests.length, 1, 'interactions do not rerun the report');
    assert.equal(requests[0].fixture, 'keep this&that');
  });
});

function visibleDomains(root) {
  // Include secondary endpoint occurrences, but not attribute rows inside the nested tables.
  return root.locator('#cmdp-build-domains > .table-wrap > table > tbody > tr[data-result-row]:visible')
    .evaluateAll((rows) => rows.map((row) => row.cells[0].textContent.trim().replace(/^Fixture/, '')));
}

test('Model discard restores manual disclosures during search and the previous view on clear', async () => {
  await withModelShell('runtime', async ({ page, root, requests, discard }) => {
    const search = root.locator('[data-result-filter]');
    const leaf = root.locator('#' + leafId);
    const branch = root.locator('#cmdp-build-class-FixtureBranch');
    const node = root.locator('[data-model-expand][aria-label*="FixtureNode"]');
    const lookup = root.locator('#cmdp-build-lookup-FixtureLookup');
    const domains = root.locator('#cmdp-build-domains');
    const detail = domains.locator('#cmdp-build-domain-FixtureMulti-attributes');
    const group = (name) => domains.locator('[data-model-group-toggle="destination:' + name + '"]');
    const menu = page.locator('.viewer-filter-menu');
    const filter = async (scope, column, value) => {
      await scope.locator('[data-viewer-column-filter="' + column + '"]').click();
      await menu.locator('[data-filter-contains]').fill(value);
      await menu.locator('[data-filter-apply]').click();
    };
    await root.locator('[data-cmdp-model-inherited-toggle]').check();
    await root.locator('[data-model-class-sort]').click({ clickCount: 2 });
    await leaf.locator('[data-model-sort="0"]').click();
    await filter(leaf, 1, 'string');
    await lookup.locator('summary').click();
    await filter(lookup, 1, 'x');
    await domains.locator('[data-model-group-toggle="source:FixtureRoot"]').click();
    await domains.locator('[data-model-group="destination"]').click();
    await domains.locator('thead').first().locator('[data-viewer-column-filter="3"]').click();
    await menu.locator('[data-filter-option][value="1:1"]').uncheck();
    await menu.locator('[data-filter-apply]').click();
    await group('FixtureNode').click();
    await domains.getByRole('link', { name: 'FixtureMulti', exact: true }).click();
    await filter(detail, 1, 'integer');
    await root.locator('[data-model-depth="2"]').click();
    await search.fill('Fixture');
    await node.click();
    await branch.locator('summary').click();
    await group('FixtureLeaf').click();
    const saved = await discard();
    assert.doesNotMatch(JSON.stringify(saved), /MultiWeightToken|DeepSearchToken|Plain guidance|LookupValueToken|Device 10/);
    assert.deepEqual(await root.evaluate((view) => view.cmdpModelView.capture()), saved);
    assert.equal(await root.evaluate((view) => Boolean(view.cmdpModelView.restorationSkipped)), false);

    assert.equal(await search.inputValue(), 'Fixture');
    assert.equal(await root.locator('[data-cmdp-model-inherited-toggle]').isChecked(), true);
    assert.equal(await root.locator('[data-model-class-sort]').getAttribute('data-direction'), '-1');
    assert.equal(await branch.getAttribute('open'), null);
    assert.equal(await node.getAttribute('aria-expanded'), 'false');
    assert.equal(await leaf.isVisible(), false, 'old location hash must not reveal a collapsed branch');
    assert.equal(await domains.locator('[data-model-group="destination"]').getAttribute('aria-pressed'), 'true');
    assert.deepEqual(await visibleDomains(root), ['Multi', 'Multi']);
    const box = await detail.getByText('MultiWeightToken').boundingBox();
    assert.ok(box?.width > 0 && box.height > 0);
    assert.equal(await detail.evaluate((panel) => {
      let row = panel.closest('tr');
      while (row && !row.querySelector('[data-model-group-toggle]')) row = row.previousElementSibling;
      return row?.querySelector('[data-model-group-toggle]').dataset.modelGroupToggle;
    }), 'destination:FixtureOther');
    assert.equal(await detail.locator('[data-model-remove="1"]').isVisible(), true);
    await node.click();
    assert.equal(await leaf.locator('th[aria-sort="ascending"] [data-model-sort="0"]').isVisible(), true);
    assert.equal(await leaf.locator('[data-cmdp-model-inherited]').isVisible(), true);
    assert.equal(await leaf.getByText('FixtureStatus', { exact: true }).isVisible(), false);

    await search.clear();
    assert.equal(await root.locator('[data-model-depth="2"]').getAttribute('aria-pressed'), 'true');
    assert.equal(await leaf.isVisible(), false);
    assert.equal(await lookup.getByText('Device 10').isVisible(), true);
    assert.equal(await lookup.getByText('Device 2').isVisible(), false);
    assert.equal(await group('FixtureNode').getAttribute('aria-expanded'), 'false');
    assert.deepEqual(await visibleDomains(root), ['Link', 'Multi']);
    await domains.locator('thead').first().locator('[data-viewer-column-filter="3"]').click();
    assert.equal(await menu.locator('[data-filter-option][value="1:1"]').isChecked(), false);
    assert.equal(requests.length, 2);
  });
});

test('Domains filter preserves the restored class depth and closed attributes during search', async () => {
  await withModelShell('runtime', async ({ page, root, discard }) => {
    const search = root.locator('[data-result-filter]');
    const depth = root.locator('[data-model-depth="1"]');
    const parent = root.locator('#cmdp-build-class-FixtureRoot');
    const leaf = root.locator('#' + leafId);
    await search.fill('Fixture');
    await parent.locator('summary').click();
    await depth.click();
    const saved = await discard();
    assert.equal(await depth.getAttribute('aria-pressed'), 'true');
    assert.equal(await parent.getAttribute('open'), null);

    const domains = root.locator('#cmdp-build-domains');
    await domains.locator('thead').first().locator('[data-viewer-column-filter="3"]').click();
    const menu = page.locator('.viewer-filter-menu');
    await menu.locator('[data-filter-contains]').fill('1:N');
    await menu.locator('[data-filter-apply]').click();
    assert.deepEqual((await visibleDomains(root)).sort(), ['Link', 'Multi', 'Multi']);
    async function assertDisclosures() {
      const current = await root.evaluate((view) => view.cmdpModelView.capture());
      assert.deepEqual(current.tree, saved.tree);
      assert.deepEqual(current.panels, saved.panels);
      assert.equal(await depth.getAttribute('aria-pressed'), 'true');
      assert.equal(await leaf.isVisible(), false);
    }
    await assertDisclosures();
    await domains.locator('[data-model-remove="3"]').click();
    await assertDisclosures();
    await search.fill('DeepSearchToken');
    await leaf.getByText('DeepSearchToken', { exact: true }).waitFor({ state: 'visible' });
  });
});

test('Model discard restores a sorted flat table and its own scroll offsets on mobile', async () => {
  await withModelShell('runtime', async ({ root, discard }) => {
    const wrap = root.locator('#cmdp-build-domains > .table-wrap');
    await root.locator('[data-model-group="flat"]').click();
    await wrap.locator('thead').first().locator('[data-model-sort="0"]').click({ clickCount: 2 });
    const offsets = (node) => [node.scrollLeft, node.scrollTop];
    await wrap.evaluate((node) => node.scrollTo(88, 54));
    const before = await wrap.evaluate(offsets);
    assert.ok(before.every((offset) => offset > 0));
    await discard();
    assert.deepEqual(await wrap.evaluate(offsets), before);
    assert.deepEqual(await visibleDomains(root), ['Peer', 'Multi', 'Link']);
    assert.equal(await wrap.locator('th[aria-sort="descending"]').isVisible(), true);
    const box = await wrap.boundingBox();
    assert.ok(box?.width > 0 && box.width <= 390 && box.height > 0);
  }, { tableHeight: 140, viewport: { width: 390, height: 844 }, hash: '' });
});

test('Model discard ignores malformed settings and stale table, group and column keys', async () => {
  await withModelShell('runtime', async ({ root, discard }) => {
    const invalid = {
      version: 1, search: {}, inherited: 'true', classDirection: '1',
      panels: ['missing'], tree: { depth: [], expanded: null },
      domains: { mode: '__proto__', expanded: ['destination:missing'], active: { [domainId + '-attributes']: 'source:FixtureRoot' } },
      tables: {
        missing: { sort: 'Name', direction: 1 },
        [leafId]: { filters: [{ column: 'Type', contains: 's'.repeat(257) }, { column: 'Name', values: [null] }],
          sort: 'Name', direction: 2, scrollLeft: '10', scrollTop: -1 },
        'cmdp-build-domains': { sort: 'missing', direction: 1, filters: [
          { column: 'missing', contains: 'never' }, { column: 'Domain', values: 'wrong' }, { column: 'Direct', exclude: 'yes' }
        ] }
      }
    };
    const defaults = await discard(invalid);
    assert.deepEqual(await root.evaluate((view) => view.cmdpModelView.capture()), defaults);
    assert.equal(await root.evaluate((view) => view.cmdpModelView.restorationSkipped), true);
    await root.locator('[data-model-groups="expand"]').click();
    assert.deepEqual((await visibleDomains(root)).sort(), ['Link', 'Multi', 'Multi', 'Peer']);
  }, { hash: '' });
});

test('Model discard reports a stale column without dropping valid settings', async () => {
  await withModelShell('runtime', async ({ root, discard }) => {
    await root.locator('[data-model-depth="2"]').click();
    const saved = await root.evaluate((view) => view.cmdpModelView.capture());
    saved.tables[leafId] = { sort: 'missing', direction: 1 };
    const expected = await discard(saved);
    assert.equal(await root.evaluate((view) => view.cmdpModelView.restorationSkipped), true);
    assert.deepEqual(await root.evaluate((view) => view.cmdpModelView.capture()), expected);
    assert.equal(await root.locator('[data-model-depth="2"]').getAttribute('aria-pressed'), 'true');
  });
});

test('Viewer shows each endpoint group but keeps a single anchor and attribute panel per domain', async () => {
  await withModelShell('runtime', async ({ root, requests }) => {
    const groups = root.locator('[data-model-group-toggle]:visible');
    const group = (name) => root.locator('[data-model-group-toggle][aria-label="' + name + '"]');
    const expand = root.locator('[data-model-groups="expand"]');
    const collapse = root.locator('[data-model-groups="collapse"]');
    const source = root.locator('[data-model-group="source"]');
    const destination = root.locator('[data-model-group="destination"]');
    const flat = root.locator('[data-model-group="flat"]');
    const multi = root.locator('tr#cmdp-build-domain-FixtureMulti');
    const multiDetails = root.locator('details#cmdp-build-domain-FixtureMulti-attributes');
    const multiLink = root.locator('tr a[href="#cmdp-build-domain-FixtureMulti-attributes"]:visible');
    const attribute = multiDetails.getByRole('cell', { name: 'MultiWeightToken', exact: true });

    assert.equal(await source.getAttribute('aria-pressed'), 'true');
    assert.equal(await groups.count(), 3);
    assert.deepEqual(await visibleDomains(root), [], 'Source groups start collapsed');
    await group('FixtureOther').click();
    assert.deepEqual(await visibleDomains(root), ['Link', 'Peer']);
    await group('FixtureOther').click();
    await group('FixtureRoot').click();
    assert.deepEqual(await visibleDomains(root), ['Multi']);
    assert.equal(await multi.isVisible(), false, 'the primary FixtureBranch occurrence is still collapsed');
    await multiLink.click();
    await attribute.waitFor({ state: 'visible' });
    await expand.click();
    assert.deepEqual((await visibleDomains(root)).sort(), ['Link', 'Multi', 'Multi', 'Peer']);
    assert.equal(await multiLink.count(), 2);
    assert.equal(await multi.count(), 1);
    assert.equal(await multiDetails.count(), 1);
    assert.deepEqual(await multi.getByRole('link').allTextContents(), ['FixtureMulti', 'FixtureNode', 'FixtureOther']);
    await multiDetails.locator('summary').press('Enter');
    await multiDetails.waitFor({ state: 'hidden' });
    assert.equal(await multiLink.nth(1).evaluate((link) => link === document.activeElement), true,
      'closing FixtureMulti returns focus to its FixtureRoot occurrence, not FixtureBranch');
    await collapse.click();
    assert.deepEqual(await visibleDomains(root), []);
    assert.equal(await attribute.isVisible(), false);

    await destination.click();
    assert.equal(await groups.count(), 4);
    await group('FixtureLeaf').press('Enter');
    assert.deepEqual(await visibleDomains(root), ['Link']);
    await expand.click();
    assert.deepEqual((await visibleDomains(root)).sort(), ['Link', 'Multi', 'Multi', 'Peer']);
    assert.deepEqual(await multi.getByRole('link').allTextContents(), ['FixtureMulti', 'FixtureBranch', 'FixtureRoot']);
    await flat.click();
    assert.equal(await groups.count(), 0);
    assert.deepEqual(await visibleDomains(root), ['Link', 'Multi', 'Peer']);
    assert.deepEqual(await multi.getByRole('link').allTextContents(),
      ['FixtureMulti', 'FixtureBranch', 'FixtureRoot', 'FixtureNode', 'FixtureOther']);
    await source.click();
    assert.equal(await groups.count(), 3);
    assert.equal(await multi.count(), 1, 'regrouping retains one canonical domain anchor');
    assert.equal(requests.length, 1);
  });
});

test('Related domains focus the originating endpoint and keep details there when sorting', async () => {
  await withModelShell('runtime', async ({ root, requests }) => {
    const domains = root.locator('#cmdp-build-domains');
    for (const [mode, name] of [['source', 'FixtureRoot'], ['destination', 'FixtureOther']]) {
      await domains.locator('[data-model-group="' + mode + '"]').click();
      const panel = root.locator('#cmdp-build-class-' + name);
      await panel.locator('summary').click();
      await panel.locator('.cmdp-build-related a[href="#cmdp-build-domain-FixtureMulti"]').press('Enter');
      const selected = domains.locator('[data-model-group-toggle][aria-expanded="true"]');
      assert.deepEqual(await selected.evaluateAll((nodes) => nodes.map((node) => node.title)), [name]);
      const target = domains.locator('tr[data-model-target]');
      assert.equal(await target.evaluate((el) => el === document.activeElement), true);
      await target.getByRole('link', { name: 'FixtureMulti' }).click();
      await domains.locator('[data-model-groups="expand"]').click();
      const detail = domains.locator('#cmdp-build-domain-FixtureMulti-attributes');
      for (let pass = 0; pass < 3; pass++) {
        await domains.locator('thead').first().locator('[data-model-sort="0"]').click();
        assert.equal(await detail.isVisible(), true);
        assert.equal(await detail.evaluate((el) => {
          let row = el.closest('[data-model-detail]').previousElementSibling;
          while (row && !row.querySelector('[data-model-group-toggle]')) row = row.previousElementSibling;
          return row?.querySelector('[data-model-group-toggle]').title;
        }), name);
      }
      await detail.locator('summary').click();
    }
    assert.equal(requests.length, 1);
  });
});

test('Domains materialize only visible columns and scale linearly with the number of Source endpoints', async (t) => {
  let previous;
  for (const sourceCount of [50, 100, 200]) {
    await withModelShell('runtime', async ({ root, requests }) => {
      const domains = root.locator('#cmdp-build-domains');
      const size = () => domains.locator('*').count();
      const collapsed = await size();
      const links = domains.locator('tr a[href="#cmdp-build-domain-FixtureMulti-attributes"]');
      assert.equal(await links.count(), 0);
      assert.equal(await domains.locator('[data-model-group-toggle]').count(), sourceCount + 1);
      await domains.locator('[data-model-groups="expand"]').click();
      assert.equal(await links.count(), sourceCount);
      const expanded = await size();
      assert.equal(await domains.locator('td[hidden] a').count(), 0);
      assert.equal(await domains.locator('tr#cmdp-build-domain-FixtureMulti').count(), 1);
      await domains.locator('[data-model-groups="collapse"]').click();
      await domains.locator('[data-model-groups="expand"]').click();
      assert.equal(await size(), expanded);
      if (previous) {
        assert.ok(collapsed <= previous.collapsed * 2);
        assert.ok(expanded <= previous.expanded * 2);
      }
      previous = { collapsed, expanded };
      await domains.locator('[data-model-group="flat"]').click();
      t.diagnostic(JSON.stringify({ sourceCount, collapsed, expanded, flat: await size() }));
      assert.equal(requests.length, 1);
    }, { sourceCount });
  }
});

test('Summary counts use the intersection of search and filters, not visible ancestor or filter panels', async () => {
  await withModelShell('runtime', async ({ page, root }) => {
    const search = root.locator('input[data-result-filter]');
    const menu = page.locator('.viewer-filter-menu');
    const empty = root.locator('[data-cmdp-model-no-matches]');
    for (const [key, total, scope, query, column, value] of [
      ['classes', 5, '#' + leafId, 'DeepSearchToken', '0', 'Status'],
      ['lookups', 1, '#cmdp-build-lookup-FixtureLookup', 'Device 2', '1', 'x'],
      ['domains', 3, '#cmdp-build-domains > .table-wrap', 'EdgeWeightToken', '0', 'peer']
    ]) {
      const container = root.locator(scope);
      const summary = root.locator('.cmdp-build-summary a[href="#cmdp-build-' + key + '"]');
      const count = async (n) => assert.ok((await summary.innerText()).endsWith(n + ' / ' + total));
      await search.fill(query);
      await count(1);
      await container.locator('[data-viewer-column-filter="' + column + '"]').first().click();
      await menu.locator('[data-filter-contains]').fill(value);
      await menu.locator('[data-filter-apply]').click();
      await count(0);
      await empty.waitFor({ state: 'visible' });
      await container.locator('[data-model-remove="' + column + '"]').click();
      await count(1);
      assert.equal(await empty.isVisible(), false);
      await search.clear();
    }
  });
});

test('Model reset clears an ascending sort in one click without switching to descending', async () => {
  await withModelShell('runtime', async ({ root }) => {
    await root.locator('[data-model-group="flat"]').click();
    const head = root.locator('#cmdp-build-domains thead').first();
    const reset = root.locator('[data-model-reset]');
    const original = await visibleDomains(root);
    await head.locator('[data-model-sort="0"]').click();
    assert.equal(await head.locator('th[aria-sort="ascending"]').count(), 1);
    await reset.click();
    assert.deepEqual(await visibleDomains(root), original);
    assert.equal(await head.locator('[aria-sort]').count(), 0);
    assert.equal(await reset.isDisabled(), true);
    const table = await root.evaluate((view) => view.cmdpModelView.capture().tables['cmdp-build-domains']);
    assert.equal(table?.sort, undefined);
    assert.equal(table?.direction, undefined);
  });
});

test('Viewer sorts domain rows with their attributes and combines local Viewer filters', async () => {
  await withModelShell('runtime', async ({ page, root, requests }) => {
    const domains = root.locator('#cmdp-build-domains');
    const header = domains.locator('thead').first();
    const sort = header.locator('[data-model-sort="0"]');
    const source = header.locator('[data-viewer-column-filter="1"]');
    const cardinality = header.locator('[data-viewer-column-filter="3"]');
    const menu = page.locator('.viewer-filter-menu[role="dialog"]');
    const link = domains.locator('tr#' + domainId);
    const details = domains.locator('details#' + domainId + '-attributes');
    const attribute = details.getByRole('cell', { name: 'EdgeWeightToken', exact: true });

    await root.locator('[data-model-group="flat"]').click();
    await sort.click();
    assert.deepEqual(await visibleDomains(root), ['Link', 'Multi', 'Peer']);
    await sort.click();
    assert.deepEqual(await visibleDomains(root), ['Peer', 'Multi', 'Link']);
    await link.getByRole('link', { name: 'FixtureLink', exact: true }).click();
    await attribute.waitFor({ state: 'visible' });
    assert.equal(await domains.locator('tr#' + domainId + ' + tr details#' + domainId + '-attributes').count(), 1);
    await sort.click();
    assert.deepEqual(await visibleDomains(root), ['Link', 'Multi', 'Peer']);
    assert.equal(await attribute.isVisible(), true);

    await source.click();
    await menu.locator('[data-filter-contains]').fill('fixtureother');
    await menu.locator('[data-filter-apply]').click();
    assert.deepEqual(await visibleDomains(root), ['Link', 'Peer'], 'Destination alone cannot satisfy a Source filter');
    await cardinality.click();
    await menu.locator('[data-filter-all]').uncheck();
    await menu.locator('[data-filter-option][value="1:N"]').check();
    await menu.locator('[data-filter-apply]').click();
    assert.deepEqual(await visibleDomains(root), ['Link']);
    assert.equal(await source.getAttribute('aria-pressed'), 'true');
    assert.equal(await cardinality.getAttribute('aria-pressed'), 'true');
    await source.click();
    await menu.locator('[data-reset]').click();
    assert.deepEqual(await visibleDomains(root), ['Link', 'Multi']);

    const leaf = root.locator('details#' + leafId);
    await leaf.locator('[data-viewer-column-filter="0"]').click();
    await menu.locator('[data-filter-contains]').fill('status');
    await menu.locator('[data-filter-apply]').click();
    assert.equal(await leaf.getByRole('cell', { name: 'FixtureStatus', exact: true }).isVisible(), true);
    assert.equal(await leaf.getByRole('cell', { name: 'DeepSearchToken', exact: true }).isVisible(), false);
    assert.deepEqual(await visibleDomains(root), ['Link', 'Multi'], 'attribute and domain filters are independent');
    await leaf.locator('[data-filter-clear]').click();
    await leaf.getByRole('cell', { name: 'DeepSearchToken', exact: true }).waitFor({ state: 'visible' });
    assert.equal(await cardinality.getAttribute('aria-pressed'), 'true');

    await root.locator('[data-cmdp-model-inherited-toggle]').check();
    await root.locator('[data-model-reset]').click();
    assert.equal(await root.locator('[data-cmdp-model-inherited-toggle]').isChecked(), false);
    assert.equal(await cardinality.getAttribute('aria-pressed'), 'false');
    assert.deepEqual(await visibleDomains(root), ['Link', 'Multi', 'Peer']);
    assert.equal(requests.length, 1, 'sorting, facets, filtering and reset stay local');
  });
});

test('Viewer keeps the lookup path for matching children and sorts within each parent', async () => {
  await withModelShell('runtime', async ({ page, root, requests }) => {
    const lookup = root.locator('details#cmdp-build-lookup-FixtureLookup');
    await lookup.locator('summary').click();
    const sort = lookup.locator('[data-model-sort="0"]');
    const values = () => lookup.locator('tbody > tr:visible > td:first-child').allTextContents();
    await sort.click();
    assert.deepEqual(await values(), ['LookupValueToken', 'Device 2', 'Device 10', 'Other lookup value']);
    await sort.click();
    assert.deepEqual(await values(), ['Other lookup value', 'LookupValueToken', 'Device 10', 'Device 2']);
    await lookup.locator('[data-viewer-column-filter="1"]').click();
    const menu = page.locator('.viewer-filter-menu');
    await menu.locator('[data-filter-contains]').fill('x');
    await menu.locator('[data-filter-apply]').click();
    assert.deepEqual(await values(), ['LookupValueToken', 'Device 10']);
    await lookup.locator('[data-model-remove="1"]').click();
    await root.locator('input[data-result-filter]').fill('Device 2');
    assert.deepEqual(await values(), ['LookupValueToken', 'Device 2']);
    assert.equal(requests.length, 1);
  });
});

test('Related domain navigation removes only filters that hide the target and keeps nested filters independent', async () => {
  await withModelShell('runtime', async ({ page, root, requests }) => {
    const domains = root.locator('#cmdp-build-domains');
    const head = domains.locator('thead').first();
    const menu = page.locator('.viewer-filter-menu');
    const filter = async (scope, column, value) => {
      await scope.locator('[data-viewer-column-filter="' + column + '"]').click();
      await menu.locator('[data-filter-contains]').fill(value);
      await menu.locator('[data-filter-apply]').click();
    };
    await filter(head, 3, '1:N');
    await filter(head, 0, 'Multi');
    assert.deepEqual(await visibleDomains(root), ['Multi', 'Multi']);
    assert.match(await root.locator('a[href="#cmdp-build-domains"]').innerText(), /1\s*\/\s*3/);
    await root.locator('#' + leafId + ' .cmdp-build-related a').click();
    const target = domains.locator('#' + domainId);
    await target.waitFor({ state: 'visible' });
    assert.equal(await head.locator('[data-viewer-column-filter="0"]').getAttribute('aria-pressed'), 'false');
    assert.equal(await head.locator('[data-viewer-column-filter="3"]').getAttribute('aria-pressed'), 'true');
    await target.getByRole('link', { name: 'FixtureLink' }).click();
    const detail = domains.locator('#' + domainId + '-attributes');
    await filter(detail, 1, 'absent');
    assert.equal(await detail.getByText('EdgeWeightToken').isVisible(), false);
    assert.equal(await target.isVisible(), true);
    await detail.locator('[data-model-remove="1"]').click();
    await detail.getByText('EdgeWeightToken').waitFor({ state: 'visible' });
    assert.equal(requests.length, 1);
  });
});

test('Viewer shows catalog evidence and reveals matching values and domain attributes in collapsed panels', async () => {
  await withModelShell('runtime', async ({ page, root, requests }) => {
    const notice = root.getByRole('status').filter({ hasText: 'CMDBuild model catalog is incomplete.' });
    await notice.getByText('Domains: 3 of 501 returned (limit: 500); catalog limit exceeded.', { exact: true }).waitFor();
    const search = root.locator('input[data-result-filter]');
    const lookup = root.locator('details#cmdp-build-lookup-FixtureLookup');
    const details = root.locator('details#' + domainId + '-attributes');
    const attribute = details.getByRole('cell', { name: 'EdgeWeightToken', exact: true });
    const value = lookup.getByRole('cell', { name: 'LookupValueToken', exact: true });
    assert.equal(await value.isVisible(), false, 'lookup initially collapsed');
    assert.equal(await attribute.isVisible(), false, 'domain attributes initially collapsed');

    await search.fill('lookupvaluetoken');
    await value.waitFor({ state: 'visible' });
    assert.equal(await lookup.getByText('Other lookup value', { exact: true }).isVisible(), false);
    assert.equal(await details.isVisible(), false);
    await search.fill('LookupParentToken');
    await lookup.locator('summary').waitFor({ state: 'visible' });
    assert.equal(await value.isVisible(), false, 'panel metadata does not match unrelated value rows');
    await search.fill('FixtureLookup');
    await value.waitFor({ state: 'visible' });
    await search.fill('edgeweighttoken');
    await attribute.waitFor({ state: 'visible' });
    assert.deepEqual(await visibleDomains(root), ['Link']);
    assert.equal(await lookup.isVisible(), false);
    assert.equal(await notice.isVisible(), true, 'search cannot hide the completeness warning');
    await search.clear();
    assert.equal(await value.isVisible(), false, 'clearing search restores lookup disclosure');
    assert.equal(await attribute.isVisible(), false, 'clearing search restores domain disclosure');
    assert.deepEqual(await visibleDomains(root), [], 'clearing search restores collapsed groups');

    await root.locator('[data-model-groups="expand"]').click();
    assert.equal(await attribute.isVisible(), false, 'expanding a group does not open domain attributes');
    const link = root.locator('tr#' + domainId).getByRole('link', { name: 'FixtureLink', exact: true });
    await link.press('Enter');
    await attribute.waitFor({ state: 'visible' });
    assert.equal(await details.locator('summary').evaluate((node) => node.ownerDocument.activeElement === node), true);
    assert.equal(new URL(page.url()).search, viewerQuery);
    assert.equal(new URL(page.url()).hash, '#' + leafId);
    assert.equal(requests.length, 1);
  }, { incomplete: true });
});

test('Viewer distinguishes an unavailable section from no search matches', async () => {
  await withModelShell('runtime', async ({ root }) => {
    const domains = root.locator('#cmdp-build-domains');
    const unavailable = domains.getByText('Domains unavailable.', { exact: true });
    const noMatches = root.getByText('No matches in the model.', { exact: true });
    const search = root.getByRole('textbox', { name: 'Search in CMDBuild model' });
    await unavailable.waitFor({ state: 'visible' });
    const box = await unavailable.boundingBox();
    assert.ok(box?.width > 0 && box.height > 0);
    assert.equal(await domains.getByText('No domains found.').count(), 0);

    await search.fill('MissingToken');
    await noMatches.waitFor({ state: 'visible' });
    assert.equal(await unavailable.isVisible(), false);
    assert.equal(await root.getByText('Domains: could not be read.').isVisible(), true);
    await root.locator('a[href="#cmdp-build-domains"]').click();
    await unavailable.waitFor({ state: 'visible' });
    assert.equal(await search.inputValue(), '');
    assert.equal(await noMatches.isVisible(), false);
  }, { domainsUnavailable: true });
});

test('Designer mounts the real model preview and renders Help tables without activating metadata markup', async () => {
  await withModelShell('designer', async ({ page, root, requests }) => {
    await root.locator('input[data-result-filter]').fill('DeepSearchToken');
    const helpCell = root.locator('#' + leafId + ' div[data-cmdp-model-help]').filter({ hasText: 'Plain guidance' });
    const table = helpCell.getByRole('table', { name: 'Fixture limits' });
    await table.getByRole('cell', { name: '42', exact: true }).waitFor({ state: 'visible' });
    assert.equal(await table.getByRole('columnheader', { name: 'Thresholds' }).getAttribute('colspan'), '2');
    await helpCell.getByText('Click guidance', { exact: true }).click();
    assert.equal(await helpCell.locator('script, img, [onclick], [onerror], [style]').count(), 0);
    assert.equal(await root.locator('script, img[src="/fixture-help-probe"]').count(), 0);
    assert.equal(await page.evaluate(() => window.modelHelpRan), undefined);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].template.code, code);
    assert.equal(requests[0].template.spec.kind, 'cmdbBuildView');
  });
});

test('Viewer searches legacy v00.00.00.33 snapshot metadata and navigates its sections without republishing', async () => {
  await withModelShell('runtime', async ({ page, root, requests }) => {
    const search = root.getByPlaceholder('Search in CMDBuild model');
    const lookup = root.locator('#cmdp-build-lookup-FixtureLookup');
    const domains = root.locator('#cmdp-build-domains');
    await search.fill('LookupParentToken');
    await lookup.getByText('Fixture lookup', { exact: true }).waitFor({ state: 'visible' });
    assert.equal(await lookup.getAttribute('open'), '');
    assert.equal(await lookup.getByText('Fixture value', { exact: true }).isVisible(), false);
    assert.equal(await root.locator('#cmdp-build-classes').isVisible(), false);
    assert.equal(await domains.isVisible(), false);

    await root.getByRole('link', { name: 'Domains: 0' }).press('Enter');
    const heading = domains.getByRole('heading', { name: 'Domains' });
    await heading.waitFor({ state: 'visible' });
    assert.equal(await heading.evaluate((node) => node === node.ownerDocument.activeElement), true);
    assert.equal(await search.inputValue(), '');
    assert.equal(await lookup.getAttribute('open'), null);
    assert.equal(new URL(page.url()).hash, snapshotHash);
    assert.equal(requests.length, 1);
  }, { snapshot: true, snapshotHtml: legacySnapshotHtml });
});

test('Published snapshot supports keyboard navigation to a related domain and keeps wide Help locally scrollable on mobile', async () => {
  const viewport = { width: 390, height: 844 };
  await withModelShell('runtime', async ({ page, root, requests }) => {
    await page.locator('.snapshot-toolbar [data-action="snapshot-reload"]').waitFor({ state: 'visible' });
    const leaf = root.locator('details#' + leafId);
    const title = leaf.locator(':scope > ' + classTitle);
    const helpCell = leaf.locator('div[data-cmdp-model-help]');
    const search = root.locator('input[data-result-filter]');
    await search.fill('DeepSearchToken');
    await helpCell.getByRole('table', { name: 'Fixture measurement history' }).waitFor({ state: 'visible' });

    await title.press('Space');
    assert.equal(await helpCell.isVisible(), false, 'Space closes the class disclosure');
    await title.press('Enter');
    await helpCell.waitFor({ state: 'visible' });
    await helpCell.scrollIntoViewIfNeeded();
    const dimensions = await helpCell.evaluate((node) => {
      const page = node.ownerDocument.scrollingElement;
      const before = page.scrollLeft;
      node.scrollLeft = node.scrollWidth;
      return { width: node.clientWidth, contentWidth: node.scrollWidth, overflowX: getComputedStyle(node).overflowX,
        scrollLeft: node.scrollLeft, pageScrollDelta: page.scrollLeft - before };
    });
    assert.ok(dimensions.width > 0 && dimensions.width < viewport.width, JSON.stringify(dimensions));
    assert.equal(dimensions.overflowX, 'auto');
    assert.ok(dimensions.contentWidth > dimensions.width && dimensions.scrollLeft > 0, 'Help scrolls inside its own container');
    assert.equal(dimensions.pageScrollDelta, 0, 'scrolling Help does not scroll the page horizontally');

    const domainLink = leaf.locator(':scope > .cmdp-build-related').getByRole('link', { name: 'FixtureLink', exact: true });
    const domainRow = root.locator('#cmdp-build-domains tr#' + domainId);
    assert.equal(await domainRow.isVisible(), false, 'the active class filter hides the domain row');
    await domainLink.press('Enter');
    await domainRow.waitFor({ state: 'visible' });
    assert.equal(await domainRow.evaluate((node) => node.ownerDocument.activeElement === node), true);
    await page.waitForFunction(() => {
      const row = document.getElementById('cmdp-build-domain-FixtureLink').getBoundingClientRect();
      const viewport = window.visualViewport;
      return row.bottom > viewport.offsetTop && row.top < viewport.offsetTop + viewport.height;
    }, undefined, { timeout: 5000 });
    assert.equal(await search.inputValue(), '', 'following the link reveals the filtered target row');
    await domainRow.getByRole('link', { name: 'FixtureLink' }).press('Enter');
    await root.getByText('EdgeWeightToken', { exact: true }).waitFor({ state: 'visible' });
    assert.equal(await root.locator('#cmdp-build-domains > .table-wrap').evaluate((node) => node.scrollLeft), 0);
    assert.equal(new URL(page.url()).search, viewerQuery);
    assert.equal(new URL(page.url()).hash, snapshotHash);
    assert.equal(requests.length, 1, 'the snapshot uses one public GET and navigation needs no reload');
    assert.equal(requests[0].cmdpTableShell, '1');
  }, { snapshot: true, viewport });
});
