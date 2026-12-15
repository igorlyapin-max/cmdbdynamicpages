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

function modelFixture({ snapshot, incomplete, domainsUnavailable }) {
  const spec = defaultCmdbBuildViewSpec();
  if (snapshot) spec.publish.mode = 'staticSnapshot';
  const wideHelp = '<table><caption>Fixture measurement history</caption><tr>' +
    Array.from({ length: 12 }, (_, index) => `<th>Measurement ${index + 1}</th>`).join('') + '</tr><tr>' +
    Array.from({ length: 12 }, (_, index) => `<td>Fixture value ${index + 1}</td>`).join('') + '</tr></table>';
  const template = { id: 1, active: true, code, description: 'Model browser fixture', spec };
  const domain = { name: 'FixtureLink', source: 'FixtureOther', destination: 'FixtureLeaf' };
  const attributes = (name) => `${rest}/classes/${name}/attributes?scope=service&limit=1000`;
  const metadata = new Map([
    [rest + '/translations?scope=service&limit=100000', []],
    [rest + '/classes?limit=500&detailed=true', [
      { name: 'FixtureRoot', prototype: true },
      { name: 'FixtureBranch', parent: 'FixtureRoot', prototype: true },
      { name: 'FixtureLeaf', parent: 'FixtureBranch' },
      { name: 'FixtureOther' }
    ]],
    [attributes('FixtureRoot'), [{ name: 'FixtureOrigin', type: 'string' }]],
    [attributes('FixtureBranch'), []],
    [attributes('FixtureLeaf'), [
      { name: 'FixtureOrigin', type: 'string', inherited: true },
      { name: 'FixtureStatus', type: 'lookup', lookupType: 'FixtureLookup' },
      { name: 'DeepSearchToken', type: 'string', help: snapshot ? wideHelp : help }
    ]],
    [attributes('FixtureOther'), []],
    [rest + '/domains?limit=500', [domain]],
    [rest + '/domains/FixtureLink', domain],
    [rest + '/domains/FixtureLink/attributes?scope=service&limit=1000', [{ name: 'EdgeWeightToken', type: 'integer' }]],
    [rest + '/lookup_types?limit=1000', [{ name: 'FixtureLookup', parent: 'LookupParentToken' }]],
    [rest + '/lookup_types/FixtureLookup/values?scope=service&limit=1000', [
      { _id: 1, description: 'LookupValueToken', code: 'first' },
      { _id: 2, description: 'Other lookup value', code: 'second' }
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

async function withModelShell(mode, run, { snapshot = false, snapshotHtml, viewport, incomplete = false, domainsUnavailable = false } = {}) {
  const { template, execute } = modelFixture({ snapshot, incomplete, domainsUnavailable });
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
      await page.goto(origin + path + (isDesigner ? '?lang=en' : viewerQuery + (snapshot ? snapshotHash : '#' + leafId)));
      if (isDesigner) {
        await page.evaluate(([template, config]) => window.seedModelTemplate(template, config), [template, defaultRuntimeConfig()]);
        await page.locator('[data-action="visualize-editor"]').click();
      }
      const root = page.locator('[data-cmdp-model-view]');
      await root.waitFor({ state: 'visible' });
      await run({ page, root, requests });
    } finally {
      assert.deepEqual(errors, [], 'browser errors');
      assert.deepEqual(unexpected, [], 'unexpected browser requests, including Help resources');
    }
  } finally {
    await browser.close();
  }
}

test('Viewer mounts the CMDB model, preserves the URL on link activation and filters nested disclosures and inherited attributes', async () => {
  await withModelShell('runtime', async ({ page, root, requests }) => {
    const parent = root.locator('details[data-cmdp-model-class]#cmdp-build-class-FixtureRoot');
    const branch = parent.locator(':scope > [data-cmdp-model-children] > details[data-cmdp-model-class]#cmdp-build-class-FixtureBranch');
    const leaf = branch.locator(':scope > [data-cmdp-model-children] > details[data-cmdp-model-class]#' + leafId);
    const leafTitle = leaf.locator(':scope > ' + classTitle);
    const nativeAttribute = leaf.getByRole('cell', { name: 'DeepSearchToken', exact: true });
    const inherited = leaf.locator('tr[data-cmdp-model-inherited]').filter({ hasText: 'FixtureOrigin' });
    const showInherited = root.locator('input[type="checkbox"][data-cmdp-model-inherited-toggle]');
    const search = root.locator('input[data-result-filter]');
    const leafTitleFocused = () => leafTitle.evaluate((node) => node === node.ownerDocument.activeElement);

    await nativeAttribute.waitFor({ state: 'visible' });
    assert.equal(await leafTitleFocused(), true, 'initial hash focuses the nested class');
    assert.equal(await inherited.count(), 1);
    assert.equal(await inherited.getAttribute('hidden'), '');
    assert.equal(await showInherited.isChecked(), false);

    await parent.locator(':scope > ' + classTitle).click();
    assert.equal(await leafTitle.isVisible(), false);
    const classLink = root.locator('#cmdp-build-domains a[href="#' + leafId + '"]');
    await classLink.click();
    await nativeAttribute.waitFor({ state: 'visible' });
    assert.equal(await leafTitleFocused(), true);
    assert.equal(new URL(page.url()).search, viewerQuery);

    await branch.locator(':scope > ' + classTitle).click();
    assert.equal(await leafTitle.isVisible(), false);
    await search.fill('  deepsearchtoken  ');
    await nativeAttribute.waitFor({ state: 'visible' });
    const box = await nativeAttribute.boundingBox();
    assert.ok(box?.width > 0 && box.height > 0);
    assert.equal(await leaf.getByText('FixtureStatus', { exact: true }).isVisible(), false, 'class index must not show unrelated attributes');
    assert.equal(await root.locator('#cmdp-build-domains').isVisible(), false);
    assert.equal(await root.locator('#cmdp-build-lookups').isVisible(), false);
    assert.equal(await root.locator('details[data-cmdp-model-class]#cmdp-build-class-FixtureOther').isVisible(), false);
    await search.fill('');
    assert.equal(await leafTitle.isVisible(), false, 'clearing search restores the collapsed branch');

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

test('Viewer shows catalog evidence and reveals matching values and domain attributes in collapsed panels', async () => {
  await withModelShell('runtime', async ({ page, root, requests }) => {
    const notice = root.getByRole('status').filter({ hasText: 'CMDBuild model catalog is incomplete.' });
    await notice.getByText('Domains: 1 of 501 returned (limit: 500); catalog limit exceeded.', { exact: true }).waitFor();
    const search = root.locator('input[data-result-filter]');
    const lookup = root.locator('details#cmdp-build-lookup-FixtureLookup');
    const details = root.locator('details#cmdp-build-domain-FixtureLink-attributes');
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
    assert.equal(await lookup.isVisible(), false);
    assert.equal(await notice.isVisible(), true, 'search cannot hide the completeness warning');
    await search.clear();
    assert.equal(await value.isVisible(), false, 'clearing search restores lookup disclosure');
    assert.equal(await attribute.isVisible(), false, 'clearing search restores domain disclosure');

    const link = root.locator('#cmdp-build-domain-FixtureLink').getByRole('link', { name: 'FixtureLink', exact: true });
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
    await root.getByRole('link', { name: 'Domains: Unavailable' }).click();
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
    const domainRow = root.locator('#cmdp-build-domains tr#cmdp-build-domain-FixtureLink');
    assert.equal(await domainRow.getAttribute('hidden'), '', 'the active class filter hides the domain row');
    await domainLink.press('Enter');
    await domainRow.waitFor({ state: 'visible' });
    assert.equal(await domainRow.evaluate((node) => node.ownerDocument.activeElement === node), true);
    await page.waitForFunction(() => {
      const row = document.getElementById('cmdp-build-domain-FixtureLink').getBoundingClientRect();
      const viewport = window.visualViewport;
      return row.bottom > viewport.offsetTop && row.top < viewport.offsetTop + viewport.height;
    }, undefined, { timeout: 5000 });
    assert.equal(await search.inputValue(), '', 'following the link reveals the filtered target row');
    assert.equal(new URL(page.url()).search, viewerQuery);
    assert.equal(new URL(page.url()).hash, snapshotHash);
    assert.equal(requests.length, 1, 'the snapshot uses one public GET and navigation needs no reload');
    assert.equal(requests[0].cmdpTableShell, '1');
  }, { snapshot: true, viewport });
});
