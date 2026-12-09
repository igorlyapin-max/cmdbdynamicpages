import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright';
import { defaultRuntimeConfig, executeExpandRelations, executeMatchRows, executeSelectCards, renderDynamicPagesShell } from '../../scripts/dev-proxy-server.mjs';

const origin = 'https://designer-source-read.test';
const api = '/cmdbuild/custom-api';
const startup = "  updateChrome();\n  setupLanguageSelector();\n  if (boot.mode === 'runtime') loadRuntime();\n  else loadDesigner();";
const session = { username: 'fixture', role: 'fixture', rolePrivileges: { admin_classes_modify: true } };
const alias = 'assets';
const table = { name: alias, title: 'Assets', columns: ['Code'] };
const read = (mode, upstreamCount, localCount, reason) => ({ mode, upstreamCount, localCount, reason });

function template({ mode, parameterized = true, id, policy } = {}) {
  return { id, active: true, code: 'asset-report', description: 'Asset report', spec: {
    version: 1,
    params: parameterized ? { ownerId: { type: 'string' } } : {},
    ...(policy === undefined ? {} : { execution: { requireSourceRestriction: policy } }),
    steps: [{ type: 'selectCards', className: 'Asset', as: alias,
      filters: [{ path: 'Owner', op: 'equals', valueParam: 'ownerId' }] }],
    result: { tables: [{ ...table, ...(mode ? { presentation: { largeTable: { mode } } } : {}) }] }
  } };
}

async function withDesigner(viewport, locale, run, { catalog, attributes = {} } = {}) {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || '/usr/bin/google-chrome' });
  try {
    const page = await browser.newPage({ viewport });
    page.setDefaultTimeout(5000);
    const errors = [], unexpected = [], calls = [];
    let preview;
    page.on('pageerror', (error) => errors.push(error.message));
    const generated = renderDynamicPagesShell({ mode: 'designer', session, root: 'Root_A' });
    assert.ok(generated.includes(startup));
    const html = generated.replace(startup, `
      window.seedDesigner = (template, section, imported, config, catalog) => {
        state.config = { exists: true, runtimeConfig: config };
        state.selectedTemplate = template;
        state.objectGroupDraft = null;
        state.viewComposerDraft = null;
        state.relationDraft = null;
        state.catalog = catalog || { classes: [{ name: 'Asset', attributes: [{ name: 'Owner', type: 'reference' }] }] };
        state.catalogAttributeLoaded = catalogLoadedAttributeKeys(state.catalog);
        state.designerSection = section;
        state.templateWriteAccess = true;
        hydrateDesignerStateFromTemplate({ replaceRunParams: true });
        state.stagedTemplateTransfer = imported ? { scope: runtimeSettingsScope(), session: Number(state.sessionInstance || 0), editor: Number(state.templateEditorInstance || 0) } : null;
        renderDesigner();
      };
      updateChrome();
      setupLanguageSelector();`);
    await page.route(origin + '/**', async (route) => {
      const request = route.request();
      const { pathname } = new URL(request.url());
      if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
      if (pathname === api + '/client-log') return route.fulfill({ status: 204 });
      if (pathname === api + '/csrf') return route.fulfill({ json: { success: true, token: 'fixture-csrf' } });
      if (request.method() === 'GET' && pathname.startsWith(api + '/templates')) return route.fulfill({ json: { success: true, data: [] } });
      const body = request.postDataJSON();
      calls.push({ pathname, method: request.method(), body });
      const attributeClass = pathname.match(/^\/cmdbuild\/custom-api\/model\/classes\/([^/]+)\/attributes$/)?.[1];
      if (request.method() === 'GET' && Object.hasOwn(attributes, attributeClass)) {
        const attributeSource = attributes[attributeClass];
        const data = typeof attributeSource === 'function' ? await attributeSource() : attributeSource;
        return route.fulfill({ json: { success: true, data } });
      }
      if (pathname === api + '/draft/preview' && preview) return route.fulfill(preview);
      if (pathname.startsWith(api + '/templates') && ['POST', 'PUT'].includes(request.method())) {
        return route.fulfill({ json: { success: true, template: { ...body, id: 1 }, executionValidation: { executable: true } } });
      }
      unexpected.push(pathname);
      return route.abort();
    });
    const seed = async (value, section = 'template', imported = false, language = locale) => {
      await page.goto(origin + '/?lang=' + language);
      await page.evaluate(([value, section, imported, config, catalog]) => window.seedDesigner(value, section, imported, config, catalog),
        [value, section, imported, defaultRuntimeConfig(), catalog ?? null]);
    };
    try {
      await run({ page, seed, calls, reply: (json, status = 200) => { preview = { json, status }; } });
    } catch (error) {
      assert.deepEqual(errors, [], 'browser errors');
      assert.deepEqual(unexpected, [], 'unexpected requests');
      throw error;
    }
    assert.deepEqual(errors, []);
    assert.deepEqual(unexpected, []);
  } finally {
    await browser.close();
  }
}

async function assertVisible(locator, width) {
  await locator.waitFor({ state: 'visible' });
  const box = await locator.boundingBox();
  assert.ok(box && box.height > 0 && box.width > 0 && box.x >= 0 && box.x + box.width <= width + 1, 'visible within viewport');
}

const action = (page, name) => page.locator('[data-action="' + name + '"]');
const section = (page, name) => page.locator('[data-designer-section="' + name + '"]');

test('Designer persists the creation default without rewriting saved or imported templates', async () => {
  const viewport = { width: 1280, height: 900 };
  await withDesigner(viewport, 'en', async ({ page, seed, calls }) => {
    for (const [options, expected, imported, override] of [
      [{ mode: 'key', parameterized: false }, true],
      [{ mode: 'all' }, true],
      [{ mode: 'all', parameterized: false }, undefined],
      [{}, undefined],
      [{ mode: 'key', id: 1 }, undefined],
      [{ mode: 'key' }, undefined, true],
      [{ mode: 'all', policy: false }, false],
      [{ mode: 'all' }, false, false, 'false']
    ]) {
      await seed(template(options), 'template', imported);
      const policy = page.getByLabel('Source read policy', { exact: true });
      await assertVisible(policy, viewport.width);
      if (override) await policy.selectOption(override);
      else if (expected === true) assert.match(await policy.locator('option:checked').innerText(), /default/);
      const response = page.waitForResponse((response) => response.request().method() !== 'GET' && new URL(response.url()).pathname.startsWith(api + '/templates'));
      await action(page, 'save-template').click();
      await response;
      const { body, method } = calls.at(-1);
      assert.equal(method, options.id ? 'PUT' : 'POST');
      assert.equal(body.spec.execution?.requireSourceRestriction, expected, JSON.stringify({ options, imported, override }));
      if (expected === undefined) assert.equal(Object.hasOwn(body.spec, 'execution'), false);
    }
  });
});

test('Object groups round-trip explicit reference ID matching through visual rules and preview', async () => {
  const viewport = { width: 1280, height: 900 };
  await withDesigner(viewport, 'en', async ({ page, seed, calls, reply }) => {
    await seed(template({ mode: 'all', policy: false }), 'object-group');
    const byId = page.getByRole('checkbox', { name: 'Compare by ID' });
    await assertVisible(byId, viewport.width);
    assert.equal(await byId.isEnabled(), true);
    assert.equal(await byId.isChecked(), false);
    await byId.check();
    await action(page, 'apply-object-group').click();
    await section(page, 'extraction').click();
    reply({ success: true, result: { tables: [{ ...table, rows: [{ Code: 'ASSET-1' }] }] } });
    await action(page, 'extract-template').click();
    await assertVisible(page.getByRole('cell', { name: 'ASSET-1' }), viewport.width);
    const spec = calls.at(-1).body.template.spec;
    assert.equal(spec.execution.requireSourceRestriction, false);
    assert.deepEqual(spec.steps[0].filters[0], { path: 'Owner', op: 'equals', scope: 'include', negate: false, valueParam: 'ownerId', compareAs: 'id' });
    assert.equal(spec.visualModels[0].selections[0].scopeRules[0].compareAs, 'id');
    await seed({ ...template(), spec }, 'object-group');
    assert.equal(await byId.isChecked(), true);
    const operator = page.locator('[data-object-scope-field="op"]');
    await operator.selectOption('in');
    await page.locator('[data-object-scope-field="rightExpression"]').fill('17, 21');
    await action(page, 'apply-object-group').click();
    await section(page, 'extraction').click();
    await action(page, 'extract-template').click();
    await assertVisible(page.getByRole('cell', { name: 'ASSET-1' }), viewport.width);
    const listSpec = calls.at(-1).body.template.spec;
    assert.deepEqual(listSpec.steps[0].filters[0], { path: 'Owner', op: 'in', scope: 'include', negate: false, values: ['17', '21'], compareAs: 'id' });
    await seed({ ...template(), spec: listSpec }, 'object-group');
    assert.equal(await byId.isChecked(), true);
    await operator.selectOption('contains');
    assert.equal(await byId.isEnabled(), false);
    assert.equal(await byId.isChecked(), false);
  });
});

test('Object groups select Source rows and persist ID from source with reference pushdown', async () => {
  const viewport = { width: 1280, height: 900 };
  const classes = [
    { name: 'Anchor', attributes: [{ name: 'Code', type: 'string' }] },
    { name: 'Asset', attributes: [
      { name: 'Owner', type: 'reference', targetClass: 'Anchor' },
      { name: 'BackupOwner', type: 'reference', targetClass: 'Anchor' },
      { name: 'OtherOwner', type: 'reference', targetClass: 'Asset' },
      { name: 'Code', type: 'string' }
    ] }
  ];
  const driver = { type: 'selectCards', as: 'anchors', className: 'Anchor', limit: 10 };
  const source = template({ id: 1, parameterized: false });
  source.spec.steps = [driver, { ...source.spec.steps[0], limit: 10, filters: [{ path: 'BackupOwner', op: 'equals', value: '99' }] }];
  source.spec.result.tables.unshift({ name: 'anchors', title: 'Anchor rows', columns: ['Code'] });
  const expression = '${previous._id}';

  await withDesigner(viewport, 'en', async ({ page, seed, calls }) => {
    const group = page.locator('[data-object-selection][data-object-selection-id="selection:assets"]');
    const expand = () => page.locator('[data-action="object-selection-expand"][data-object-selection-id="selection:assets"]').click();
    const from = group.locator('select[data-object-selection-field="from"]');
    const row = group.locator('[data-object-scope-row]').first();
    const sourceCard = row.locator('input[type="checkbox"][data-object-scope-source-card]');
    const right = row.locator('[data-object-scope-field="rightExpression"]');
    const picker = row.locator('[data-catalog-field-picker]').filter({ has: page.locator('[data-object-scope-field="path"]') });
    const toggle = action(picker, 'catalog-field-picker-toggle');
    const option = (value) => picker.locator(`[role="option"][data-catalog-field-picker-value="${value}"]`);

    await seed(source, 'object-group');
    await expand();
    await assertVisible(from, viewport.width);
    assert.equal(await group.getByLabel('Source rows', { exact: true }).count(), 1);
    assert.equal(await from.inputValue(), '');
    assert.deepEqual(await from.locator('option').evaluateAll((options) => options.map(({ value }) => value)), ['', 'anchors']);
    await from.selectOption('anchors');
    await assertVisible(sourceCard, viewport.width);
    assert.equal(await sourceCard.isChecked(), false);
    await sourceCard.check();
    assert.equal(await right.inputValue(), expression);
    assert.equal(await right.isVisible(), false);
    await sourceCard.uncheck();
    assert.equal(await right.inputValue(), '99');
    await right.waitFor({ state: 'visible' });
    await toggle.click();
    await picker.getByRole('searchbox').fill('Code');
    await option('Code').click();
    const caseSensitive = row.locator('[data-object-group-case-sensitive]');
    await row.locator('[data-object-scope-field="op"]').selectOption('contains');
    await row.locator('[data-object-scope-field="action"]').selectOption('exclude');
    await row.locator('[data-object-scope-field="negate"]').selectOption('true');
    await right.fill('Manual scope');
    await caseSensitive.check();
    await sourceCard.check();
    assert.equal(await caseSensitive.isVisible(), false);
    await toggle.click();
    await picker.getByRole('searchbox').fill('Owner');
    await option('Owner').waitFor({ state: 'visible' });
    assert.deepEqual(await picker.getByRole('option').evaluateAll((options) =>
      options.map((item) => item.getAttribute('data-catalog-field-picker-value')).sort()), ['BackupOwner', 'Owner']);
    await option('Owner').click();
    assert.equal(await right.inputValue(), expression);
    await section(page, 'template').click();
    await section(page, 'object-group').click();
    await sourceCard.uncheck();
    assert.equal(await right.inputValue(), 'Manual scope');
    assert.equal(await row.locator('[data-object-scope-field="path"]').inputValue(), 'Code');
    assert.equal(await row.locator('[data-object-scope-field="action"]').inputValue(), 'exclude');
    assert.equal(await row.locator('[data-object-scope-field="negate"]').inputValue(), 'true');
    assert.equal(await row.locator('[data-object-scope-field="op"]').inputValue(), 'contains');
    assert.equal(await caseSensitive.isChecked(), true);
    await sourceCard.check();
    await toggle.click();
    await picker.getByRole('searchbox').fill('Owner');
    await option('Owner').click();

    await action(page, 'apply-object-group').click();
    const saving = page.waitForResponse((response) => response.request().method() === 'PUT' &&
      new URL(response.url()).pathname === api + '/templates/asset-report');
    await action(page, 'save-template').click();
    const { template: saved } = await (await saving).json();
    const { spec } = calls.findLast(({ pathname, method }) => pathname === api + '/templates/asset-report' && method === 'PUT').body;
    const step = spec.steps.find(({ as }) => as === alias);
    const selection = spec.visualModels.find(({ mode }) => mode === 'objectGroup').selections.find(({ alias: name }) => name === alias);
    assert.equal(selection.from, 'anchors');
    assert.equal(step.from, 'anchors');
    assert.deepEqual(selection.scopeRules[0], { action: 'include', path: 'Owner', negate: false, op: 'equals',
      rightExpression: expression, compareAs: 'id', sourceCard: true });
    assert.deepEqual(step.filters[0], { path: 'Owner', op: 'equals', scope: 'include', negate: false,
      valueColumn: '_id', compareAs: 'id' });

    await seed(saved, 'object-group');
    await expand();
    assert.equal(await from.inputValue(), 'anchors');
    assert.equal(await sourceCard.isChecked(), true);
    assert.equal(await right.inputValue(), expression);
    assert.equal(await row.locator('[data-object-scope-field="path"]').inputValue(), 'Owner');

    const reads = [];
    const request = async (path) => {
      const url = new URL(path, origin);
      const key = url.pathname.replace('/cmdbuild/services/rest/v3', '');
      let data;
      if (key === '/classes') data = classes;
      if (key === '/classes/Asset/attributes') data = classes.find(({ name }) => name === 'Asset').attributes;
      if (key === '/classes/Asset/cards') {
        reads.push(JSON.parse(url.searchParams.get('filter')));
        data = [
          { _id: 501, Code: 'selected', Owner: 41, _Owner_description: 'Shared label' },
          { _id: 502, Code: 'decoy', Owner: 42, _Owner_description: 'Shared label' }
        ];
      }
      assert.notEqual(data, undefined, key);
      return { ok: true, statusCode: 200, json: { data, meta: { total: data.length } } };
    };
    const limits = { maxRows: 20, maxSelectionScanRows: 100, maxSelectionScanRowsMax: 100, maxClasses: 100, maxClassesMax: 100 };
    const selected = await executeSelectCards(request, step, {}, { anchors: { rows: [{ _id: 41, Code: '42' }] } }, limits);
    assert.deepEqual(reads, [{ attribute: { simple: { attribute: 'Owner', operator: 'equal', value: ['41'] } } }]);
    assert.deepEqual(selected.rows.map(({ Code }) => Code), ['selected']);

    reads.length = 0;
    const empty = await executeSelectCards(request, step, {}, { anchors: { rows: [] } }, limits);
    assert.deepEqual(empty.rows, []);
    assert.deepEqual(reads, [], 'an empty source must not read target cards');
  }, { catalog: { classes, limits: { includeAttributes: true } } });
});

test('Unapplied Object group blocks Save and Publish across sections and keeps downstream drafts', async () => {
  const source = template({ id: 1, parameterized: false });
  source.spec.steps.unshift({ type: 'selectCards', as: 'anchors', className: 'Asset', limit: 10 });
  source.spec.result.tables.unshift({ name: 'anchors', title: 'Anchor rows', columns: ['Code'] });
  source.spec.publish = { mode: 'staticSnapshot', warningAccepted: true };
  await withDesigner({ width: 1280, height: 900 }, 'en', async ({ page, seed, calls }) => {
    await seed(source, 'relations');
    await action(page, 'add-matching-block').click();
    await page.locator('[data-matching-block-field="as"]').fill('unsavedMatch');
    await page.locator('[data-matching-block-field="with"]').selectOption('assets');
    await section(page, 'final-view').click();
    await page.locator('#cmdp-view-source').selectOption('assets');
    await page.locator('#cmdp-view-title').fill('Unsaved view title');
    await section(page, 'object-group').click();
    await page.locator('[data-action="object-selection-expand"][data-object-selection-id="selection:assets"]').click();
    await page.locator('[data-object-selection-field="from"]').selectOption('anchors');
    assert.equal(await action(page, 'save-template').isDisabled(), true);
    await page.locator('[data-object-selection-field="alias"]').fill('renamedAssets');
    const expand = (alias) => page.locator(`[data-action="object-selection-expand"][data-object-selection-id="selection:${alias}"]`).click();
    await expand('anchors');
    const currentAlias = page.locator('[data-object-selection-field="alias"]');
    const notice = page.locator('#cmdp-designer-current-notice');
    await currentAlias.fill('newAnchors');
    await action(page, 'apply-object-group').click();
    await notice.getByText(/earlier selection/).waitFor();
    assert.equal(await action(page, 'save-template').isDisabled(), true);
    await currentAlias.fill('anchors');
    await section(page, 'publication').click();
    for (const name of ['save-template', 'publish-snapshot']) {
      const button = action(page, name);
      assert.equal(await button.isDisabled(), true);
      assert.match(await button.getAttribute('title'), /Apply changes in Object group/);
      await button.dispatchEvent('click');
    }
    assert.deepEqual(calls, []);
    await section(page, 'object-group').click();
    await action(page, 'apply-object-group').click();
    await notice.getByText(/only a selection or an earlier operation alias/).waitFor();
    assert.match(await notice.innerText(), /Final data requires a result source/);
    await section(page, 'final-view').click();
    assert.equal(await page.locator('#cmdp-view-title').inputValue(), 'Unsaved view title');
    assert.equal(await page.locator('#cmdp-view-source').inputValue(), 'assets');
    await action(page, 'apply-view-composer').click();
    await notice.getByText(/Final data requires a result source/).waitFor();
    await section(page, 'relations').click();
    assert.equal(await page.locator('[data-matching-block-field="as"]').inputValue(), 'unsavedMatch');
    assert.equal(await page.locator('[data-matching-block-field="with"]').inputValue(), 'assets');
    assert.match(await page.locator('[data-matching-block-field="with"] option:checked').innerText(), /Unavailable source/);
    await action(page, 'apply-relation-expansion').click();
    await notice.getByText(/only a selection or an earlier operation alias/).waitFor();
    const save = page.waitForResponse((response) => response.request().method() === 'PUT');
    await action(page, 'save-template').click();
    await save;
    const { spec } = calls.at(-1).body;
    assert.deepEqual(spec.steps.map(({ as, from }) => [as, from]), [['anchors', undefined], ['renamedAssets', 'anchors']]);
    assert.equal(spec.visualModels.some(({ mode }) => ['objectMatching', 'viewComposer'].includes(mode)), false);
  }, { catalog: { classes: [{ name: 'Asset', attributes: [{ name: 'Code', type: 'string' }] }], limits: { includeAttributes: true } } });
});

test('Object group Apply saves the changed Source rows while preserving applied Object matching', async () => {
  const source = template({ id: 1 });
  source.spec.steps.unshift({ type: 'selectCards', as: 'anchors', className: 'Asset', limit: 10 });
  source.spec.steps.push({ type: 'matchRows', purpose: 'objectMatching', as: 'matched',
    from: 'anchors', with: 'assets', rules: [{ left: { column: 'Code' }, right: { column: 'Code' }, operator: 'equals' }] });
  source.spec.result.tables.push({ name: 'matched', title: 'Matched', columns: ['Code'], published: true });
  await withDesigner({ width: 1280, height: 900 }, 'en', async ({ page, seed, calls }) => {
    await seed(source, 'object-group');
    await page.locator('[data-action="object-selection-expand"][data-object-selection-id="selection:assets"]').click();
    await page.locator('[data-object-selection-field="from"]').selectOption('anchors');
    await action(page, 'apply-object-group').click();
    const save = page.waitForResponse((response) => response.request().method() === 'PUT');
    await action(page, 'save-template').click();
    await save;
    const { spec } = calls.at(-1).body;
    assert.equal(spec.steps.find(({ as }) => as === 'assets').from, 'anchors');
    const { from, with: right, rules } = spec.steps.find(({ as }) => as === 'matched');
    assert.deepEqual([from, right, rules[0].left.column, rules[0].right.column], ['anchors', 'assets', 'Code', 'Code']);
    for (const mode of ['objectGroup', 'objectMatching']) {
      assert.equal(spec.visualModels.find((model) => model.mode === mode).selections.find(({ alias }) => alias === 'assets').from, 'anchors');
    }
  }, { catalog: { classes: [{ name: 'Asset', attributes: [{ name: 'Code', type: 'string' }] }], limits: { includeAttributes: true } } });
});

for (const filterJoin of ['any', 'all']) {
  test(`Object groups explain pushdown for ${filterJoin === 'any' ? 'OR' : 'AND'} conditions`, async () => {
    await withDesigner({ width: 1280, height: 900 }, 'en', async ({ page, seed }) => {
      const source = template({ id: 1, policy: true });
      Object.assign(source.spec.steps[0], {
        filterJoin,
        filters: [
          { scope: 'include', path: 'Code', op: 'equals', caseSensitive: true, value: 'ASSET-1' },
          { scope: 'include', path: 'Code', op: 'contains', caseSensitive: true, value: 'ASSET' }
        ]
      });
      await seed(source, 'object-group');
      const rows = page.locator('[data-object-scope-row]');
      const hint = (index) => rows.nth(index).locator('[data-object-group-filter-status]');
      const secondField = (name) => rows.nth(1).locator(`[data-object-scope-field="${name}"]`);
      const pushed = /Can be sent to CMDBuild/;
      const mixed = filterJoin === 'any' ? /another OR condition cannot be sent/ : pushed;
      assert.match(await hint(0).innerText(), mixed);
      assert.match(await hint(1).innerText(), /Local only/);

      await secondField('op').selectOption('equals');
      assert.match(await hint(0).innerText(), pushed);
      assert.match(await hint(1).innerText(), pushed);
      await secondField('rightExpression').fill('${param.code}');
      assert.match(await hint(0).innerText(), filterJoin === 'any' ? /Depends on the value at runtime/ : pushed);
      await secondField('op').selectOption('contains');
      assert.match(await hint(0).innerText(), mixed);

      await secondField('action').selectOption('exclude');
      assert.match(await hint(0).innerText(), pushed, 'exclude is not part of the OR');
      assert.match(await hint(1).innerText(), /Local only/);
      await secondField('action').selectOption('include');
      assert.match(await hint(0).innerText(), mixed);
      await action(rows.nth(1), 'clear-object-scope-row').click();
      assert.match(await hint(0).innerText(), pushed);
    });
  });
}

test('Object groups explain case-sensitive filters and round-trip them through extraction and save', async () => {
  const viewport = { width: 1280, height: 900 };
  const catalog = { limits: { includeAttributes: true }, classes: [{ name: 'Asset', attributes: [
    { name: 'Quantity', type: 'integer' }, { name: 'Owner', type: 'reference' }
  ] }] };
  await withDesigner(viewport, 'en', async ({ page, seed, calls, reply }) => {
    const source = template({ id: 1, policy: true });
    source.spec.steps[0].filters = [{ path: 'Code', op: 'equals', value: 'ASSET-1' }];
    await seed(source, 'object-group');
    const checkbox = page.getByRole('checkbox', { name: 'Match case' });
    const hint = page.locator('[data-object-group-filter-status]');
    const operator = page.locator('[data-object-scope-field="op"]');
    const expression = page.locator('[data-object-scope-field="rightExpression"]');
    await assertVisible(checkbox, viewport.width);
    await assertVisible(hint, viewport.width);
    assert.equal(await checkbox.isChecked(), false);
    assert.match(await hint.innerText(), /Local only.*Match case.*_id/);

    await action(page, 'apply-object-group').click();
    await section(page, 'extraction').click();
    reply({ success: false, code: 'report_source_restriction_required', message: 'UNLOCALIZED FAILURE',
      diagnostics: { sourceRead: { ...read('broad', 0, 0, 'case_insensitive_text'), stepAlias: alias,
        stepType: 'selectCards', field: 'Code', operator: 'equals', conditionIndex: 1 } } }, 422);
    await action(page, 'extract-template').click();
    const diagnostic = page.locator('[data-extraction-source-reads]');
    await assertVisible(diagnostic.getByText(/enable .Match case/), viewport.width);
    assert.match(await diagnostic.innerText(), /Condition 1.*Code/);
    assert.equal(calls.at(-1).body.template.spec.steps[0].filters[0].caseSensitive, undefined);

    await section(page, 'object-group').click();
    await checkbox.check();
    assert.match(await hint.innerText(), /Can be sent to CMDBuild/);
    await expression.fill('${param.code}');
    assert.match(await hint.innerText(), /Depends on the value at runtime/);
    await expression.fill('ASSET-1');
    await operator.selectOption('contains');
    assert.equal(await checkbox.isChecked(), true, 'case still applies to local text comparisons');
    assert.match(await hint.innerText(), /Local only/);
    await operator.selectOption('equals');
    await action(page, 'apply-object-group').click();
    await section(page, 'extraction').click();
    reply({ success: true, result: { tables: [{ ...table, rows: [{ Code: 'ASSET-1' }] }] } });
    await action(page, 'extract-template').click();
    await assertVisible(page.getByRole('cell', { name: 'ASSET-1' }), viewport.width);
    const spec = calls.at(-1).body.template.spec;
    assert.equal(spec.steps[0].filters[0].caseSensitive, true);
    assert.equal(spec.visualModels[0].selections[0].scopeRules[0].caseSensitive, true);

    const savedResponse = page.waitForResponse((response) => response.request().method() === 'PUT');
    await action(page, 'save-template').click();
    await savedResponse;
    const saved = calls.at(-1).body;
    assert.equal(saved.spec.steps[0].filters[0].caseSensitive, true);
    await seed({ ...source, ...saved }, 'object-group');
    assert.equal(await checkbox.isChecked(), true);
    assert.match(await hint.innerText(), /Can be sent to CMDBuild/);
    await operator.selectOption('in');
    await expression.fill('ASSET-1, ASSET-2');
    assert.match(await hint.innerText(), /Can be sent to CMDBuild/);
    await action(page, 'apply-object-group').click();
    await section(page, 'extraction').click();
    await action(page, 'extract-template').click();
    await assertVisible(page.getByRole('cell', { name: 'ASSET-1' }), viewport.width);
    assert.deepEqual(calls.at(-1).body.template.spec.steps[0].filters[0], {
      path: 'Code', op: 'in', scope: 'include', negate: false, caseSensitive: true, valueExpression: 'ASSET-1, ASSET-2'
    });
    await section(page, 'object-group').click();
    await operator.selectOption('ipv4InCidr');
    assert.equal(await checkbox.count(), 0);
    await operator.selectOption('equals');
    assert.equal(await checkbox.isChecked(), false);

    const picker = page.locator('[data-catalog-field-picker-kind="scope"]');
    const select = async (field) => {
      await action(picker, 'catalog-field-picker-toggle').click();
      await picker.locator('[data-catalog-field-picker-search]').fill(field);
      await picker.getByRole('option').and(picker.locator('[data-catalog-field-picker-value="' + field + '"]')).click();
    };
    await select('Quantity');
    assert.equal(await checkbox.count(), 0);
    await select('Owner');
    assert.match(await hint.innerText(), /use Compare by ID/);
    await page.getByRole('checkbox', { name: 'Compare by ID' }).check();
    assert.equal(await checkbox.count(), 0);
    await expression.fill('17');
    assert.match(await hint.innerText(), /Can be sent to CMDBuild/);
  }, { catalog });
});

test('Designer offers optional-parameter skipping per rule and preserves it on save and reopen', async () => {
  const viewport = { width: 1280, height: 900 };
  const source = template({ id: 1, policy: true });
  source.spec.params = { code: { type: 'string', required: false, default: 'ASSET-1' }, requiredCode: { type: 'string', required: true } };
  source.spec.steps[0].filters = [{ path: 'Code', op: 'equals', valueExpression: '${param.code}', caseSensitive: true }];
  await withDesigner(viewport, 'en', async ({ page, seed, calls, reply }) => {
    await seed(source, 'params');
    const param = page.locator('[data-param-row]').filter({ has: page.locator('[data-param-field="name"][value="code"]') });
    await param.locator('[data-param-field="default"]').fill('');
    await action(page, 'apply-params').click();
    await section(page, 'object-group').click();
    const skip = page.locator('[data-object-group-skip-missing]');
    const expression = page.locator('[data-object-scope-field="rightExpression"]');
    await assertVisible(skip, viewport.width);
    assert.equal(await skip.isChecked(), false);
    await expression.fill('${param.requiredCode}');
    assert.equal(await skip.isVisible(), false);
    await expression.fill('prefix-${param.code}');
    assert.equal(await skip.isVisible(), false);
    await expression.fill('${param.code}');
    await skip.check();
    await expression.fill('${param.requiredCode}');
    await page.locator('[data-object-group-skip-missing-invalid]').waitFor({ state: 'visible' });
    assert.equal(await skip.isChecked(), true);
    await expression.fill('${param.code}');
    await action(page, 'apply-object-group').click();
    const saving = page.waitForResponse((response) => response.request().method() === 'PUT');
    await action(page, 'save-template').click();
    const { template: saved } = await (await saving).json();
    assert.equal(saved.spec.params.code.default, undefined);
    assert.equal(saved.spec.steps[0].filters[0].skipIfParamMissing, true);
    assert.equal(saved.spec.visualModels[0].selections[0].scopeRules[0].skipIfParamMissing, true);
    await seed(saved, 'object-group');
    assert.equal(await skip.isChecked(), true);
    await section(page, 'extraction').click();
    reply({ success: false, code: 'report_source_restriction_required', message: 'READ BLOCKED',
      diagnostics: { sourceRead: { ...read('broad', 0, 0, 'optional_parameter_skipped'), stepAlias: alias,
        stepType: 'selectCards', field: 'Code', operator: 'equals', conditionIndex: 1, parameterName: 'code' } } }, 422);
    await action(page, 'extract-template').click();
    const diagnostic = page.locator('[data-extraction-source-reads]');
    await assertVisible(diagnostic.getByText(/optional parameter is not set/), viewport.width);
    assert.match(await diagnostic.innerText(), /Condition 1.*Code.*code/);
    assert.equal(calls.at(-1).body.template.spec.steps[0].filters[0].skipIfParamMissing, true);
  });
});

test('Designer materializes a preserved relation source path on the original card and matches its actual value', async () => {
  const classes = [
    { name: 'Asset', attributes: [{ name: 'Hub', type: 'reference', targetClass: 'Hub' }] },
    { name: 'Room', attributes: [{ name: 'Hub', type: 'reference', targetClass: 'Hub' },
      { name: 'Origin_System', description: 'Related system', type: 'string' }] },
    { name: 'Hub', attributes: [{ name: 'Tag', description: 'Site tag', type: 'string' }] },
    { name: 'Target', attributes: [{ name: 'Tag', type: 'string' }] }
  ];
  const domains = [{ name: 'AssetRoom', source: 'Asset', destination: 'Room' }];
  const selections = [
    { id: 'selection:assets', alias: 'assets', name: 'Assets', className: 'Asset', limit: 10 },
    { id: 'selection:targets', alias: 'targets', name: 'Targets', className: 'Target', limit: 10 }
  ];
  const projection = 'Origin_Hub.Tag';
  const relation = { id: 'relation:rooms', type: 'relation', from: 'assets', as: 'rooms', domain: 'AssetRoom',
    targetClass: 'Room', sourcePrefix: 'Origin_', direction: 'source', distinct: false };
  const match = { id: 'match:matches', type: 'match', from: 'rooms', with: 'targets', as: 'matches', rightPrefix: 'Target_',
    rules: [{ action: 'include', operator: 'equals', leftColumn: projection, rightColumn: 'Tag' },
      { action: 'include', operator: 'equals', leftColumn: 'Origin_System', rightColumn: 'Tag' }] };
  const spec = {
    version: 1,
    visualModels: [{ mode: 'objectGroup', selections }, { mode: 'objectMatching', selections, operations: [relation, match], output: { alias: 'matches' } }],
    steps: [
      ...selections.map(({ alias: as, className }) => ({ type: 'selectCards', as, className })),
      { ...relation, type: 'expandRelations', purpose: 'objectMatching', columns: [projection] },
      { ...match, type: 'matchRows', purpose: 'objectMatching' }
    ],
    result: { tables: [{ name: 'matches', columns: [] }] }
  };
  const catalog = { classes, domains, limits: { includeAttributes: true } };
  await withDesigner({ width: 1280, height: 900 }, 'en', async ({ page, seed }) => {
    await seed({ id: 1, active: true, code: 'relation-origin', description: 'Relation origin', spec }, 'relations');
    const rules = page.locator('[data-matching-rule-field="leftColumn"]');
    const rule = rules.first();
    const expandMatch = page.locator('[data-action="relation-operation-expand"][data-relation-operation-id="match:matches"]');
    await expandMatch.click();
    const picker = rule.locator('..');
    await action(picker, 'catalog-field-picker-toggle').click();
    await picker.getByRole('searchbox').fill('Site tag');
    const choice = picker.locator('[role="option"][data-catalog-field-picker-value="' + projection + '"]');
    await choice.waitFor();
    await picker.getByRole('searchbox').fill(projection);
    await choice.click();
    await action(page, 'apply-relation-expansion').click();
    await page.locator('#cmdp-designer-notice').getByText('Object matching spec applied.', { exact: true }).waitFor();
    const saving = page.waitForResponse((response) => response.request().method() === 'PUT' &&
      new URL(response.url()).pathname === api + '/templates/relation-origin');
    await action(page, 'save-template').click();
    const { template: saved } = await (await saving).json();
    await seed(saved, 'relations');
    await expandMatch.click();
    assert.equal(await rule.inputValue(), projection);
    assert.equal(await rules.nth(1).inputValue(), 'Origin_System');
    const relatedField = action(rules.nth(1).locator('..'), 'catalog-field-picker-toggle').filter({ hasText: 'Related system' });
    await relatedField.waitFor();
    assert.equal(await relatedField.innerText(), 'Related system');
    const step = (name) => saved.spec.steps.find(({ as }) => as === name);
    assert.ok(step('assets').columns.some(({ path }) => path === 'Hub.Tag'));
    assert.ok(!step('rooms').columns?.includes(projection));
    assert.equal(step('rooms').sourcePrefix, 'Origin_');
    assert.equal(step('rooms').distinct, false);

    const cards = {
      '/classes/Asset/cards': [{ _id: 1, Code: 'asset', Hub: 10 }],
      '/classes/Target/cards': [{ _id: 2, Code: 'target', Tag: 'source-tag' }],
      '/classes/Asset/cards/1/relations': [{ _id: 5, _sourceType: 'Asset', _sourceId: 1, _destinationType: 'Room', _destinationId: 3, _domain: 'AssetRoom' }],
      '/classes/Room/cards/3': { _id: 3, Code: 'room', Hub: 11, Origin_System: 'source-tag' },
      '/classes/Hub/cards/10': { _id: 10, Tag: 'source-tag' },
      '/classes/Hub/cards/11': { _id: 11, Tag: 'target-tag' }
    };
    const request = async (path) => {
      const key = new URL(path, origin).pathname.replace('/cmdbuild/services/rest/v3', '');
      const data = key === '/classes' ? classes : key.endsWith('/attributes')
        ? classes.find(({ name }) => name === key.split('/')[2])?.attributes : cards[key];
      assert.notEqual(data, undefined, key);
      return { ok: true, statusCode: 200, json: { data, ...(Array.isArray(data) ? { meta: { total: data.length } } : {}) } };
    };
    const limits = { maxRows: 20, maxSelectionScanRows: 100, maxSelectionScanRowsMax: 100,
      maxClasses: 100, maxClassesMax: 100, maxRestCalls: 100, maxRelationsPerCard: 20, maxRelationsPerCardMax: 20 };
    const context = {};
    context.assets = await executeSelectCards(request, step('assets'), {}, context, limits);
    context.targets = await executeSelectCards(request, step('targets'), {}, context, limits);
    context.rooms = await executeExpandRelations(request, step('rooms'), {}, context, limits);
    assert.deepEqual(context.rooms.rows.map((row) => row[projection]), ['source-tag']);
    const result = await executeMatchRows(step('matches'), {}, context, limits);
    assert.deepEqual(result.rows.map((row) => String(row.SourceId)), ['1']);
  }, { catalog });
});

test('Object matching searches named sources, pages readable fields and round-trips rule labels', async () => {
  const viewport = { width: 1280, height: 900 };
  const leftName = 'North Assets';
  const rightName = 'West Rooms';
  const leftAlias = 'assets';
  const rightAlias = 'rooms';
  const largeFieldNames = Array.from({ length: 64 }, (_, index) => 'ProbeCode' + String(index + 1).padStart(2, '0'));
  const site = { name: 'SiteTag', type: 'string', description: 'Site tag' };
  const denied = { name: 'DeniedSite', type: 'string', permissions: { _can_read: false } };
  const path = '{RoomZone:Zone}.SiteTag';
  let zoneDelay;
  const catalog = {
    classes: [
      { name: 'Asset', attributes: [
        { ...site, inherited: true },
        { name: 'Hub', type: 'reference', targetClass: 'Hub' },
        ...largeFieldNames.map((name) => ({ name, type: 'string', description: 'Telemetry ' + name }))
      ] },
      { name: 'Hub', attributes: [site] },
      { name: 'Room', attributes: [site, denied,
        { name: 'DeniedRef', type: 'reference', targetClass: 'Zone', permissions: { _can_read: false } }
      ] },
      { name: 'Zone', attributes: [] }
    ],
    domains: [
      { name: 'RoomZone', source: 'Room', destination: 'Zone', description: 'Assigned zone' },
      { name: 'DeniedDomain', source: 'Room', destination: 'Zone', permissions: { _can_read: false } }
    ],
    limits: { includeAttributes: true },
    warnings: { attributeErrors: [{ className: 'Zone' }] }
  };
  const selections = [
    { id: 'selection:assets', alias: leftAlias, name: 'Selection 1', className: 'Asset', columns: ['Code'], limit: 10 },
    { id: 'selection:rooms', alias: rightAlias, name: 'Selection 2', className: 'Room', columns: ['Code'], limit: 10 }
  ];
  const match = { id: 'match:joined', type: 'match', from: leftAlias, with: rightAlias, as: 'joined', rightPrefix: 'Selection2.',
    rules: [{ action: 'include', operator: 'equals', leftColumn: 'Code', rightColumn: denied.name }] };
  const savedTemplate = { id: 1, active: true, code: 'matching-fields', description: 'Matching field fixture', spec: {
    version: 1, params: {},
    visualModels: [
      { version: 1, mode: 'objectGroup', selections },
      { version: 1, mode: 'objectMatching', selections, operations: [match], output: { alias: 'joined' } }
    ],
    steps: [
      ...selections.map(({ alias: as, className, limit }) => ({ type: 'selectCards', as, className, limit })),
      { type: 'matchRows', purpose: 'objectMatching', from: match.from, with: match.with, as: match.as,
        rightPrefix: match.rightPrefix, rules: [{ left: { column: 'Code' }, right: { column: denied.name }, operator: 'equals' }] }
    ],
    // Even a stale table declaration must not make a denied attribute selectable.
    result: { tables: [{ name: leftAlias, columns: ['Code'] }, { name: rightAlias, columns: ['Code', denied.name] },
      { name: 'joined', columns: ['Code'] }] }
  } };

  await withDesigner(viewport, 'en', async ({ page, seed, calls }) => {
    await seed(savedTemplate, 'object-group');
    const titles = page.locator('[data-object-selection-field="name"]');
    await titles.fill(leftName);
    await page.locator('[data-object-selection-id="selection:rooms"][data-action="object-selection-expand"]').click();
    await titles.fill(rightName);
    await action(page, 'apply-object-group').click();
    await section(page, 'relations').click();
    const field = (side) => page.locator('[data-matching-rule-field="' + side + 'Column"]');
    const picker = (side) => page.locator('[data-catalog-field-picker-kind="flow"][data-catalog-field-picker-matching="true"]')
      .filter({ has: field(side) });
    const left = picker('left');
    const right = picker('right');
    const toggle = (host) => action(host, 'catalog-field-picker-toggle');
    const search = (host) => host.locator('[data-catalog-field-picker-search]');
    const group = (host, name) => host.getByRole('group', { name, exact: true });
    const option = (host, value) => host.getByRole('option').and(host.locator(
      `[data-catalog-field-picker-value=${JSON.stringify(value)}]`
    ));
    const values = (host) => host.getByRole('option').evaluateAll((nodes) =>
      nodes.map((node) => node.getAttribute('data-catalog-field-picker-value')));
    const next = left.locator('[data-catalog-field-picker-page="next"]');
    const selection = (side) => page.locator('[data-matching-block-field="' + side + '"] option:checked');
    const assertRule = async (leftValue, rightValue, leftLabel, rightLabel) => {
      await toggle(left).filter({ hasText: leftLabel }).waitFor();
      await toggle(right).filter({ hasText: rightLabel }).waitFor();
      assert.equal(await toggle(left).innerText(), leftLabel);
      assert.equal(await toggle(right).innerText(), rightLabel);
      assert.equal(await field('left').inputValue(), leftValue);
      assert.equal(await field('right').inputValue(), rightValue);
    };

    assert.equal(await selection('from').innerText(), leftName);
    assert.equal(await selection('with').innerText(), rightName);
    await assertRule('Code', denied.name, 'Code', 'Unavailable: ' + denied.name);
    await toggle(left).click();
    await search(left).fill('  ');
    await left.getByText('Enter at least 1 character to search.', { exact: true }).waitFor();
    assert.deepEqual(await values(left), [], 'empty search must not enumerate the catalog');
    assert.deepEqual(calls, [], 'do not load related attributes before the first query');

    await search(left).fill('North Assets.SiteTag');
    const leftDirect = group(left, 'Attributes');
    const leftRelated = group(left, 'Related fields');
    const siteOption = option(leftDirect, 'SiteTag');
    await siteOption.getByText('Site tag', { exact: true }).waitFor();
    await siteOption.getByText(leftName, { exact: true }).waitFor();
    await option(leftRelated, 'Hub.SiteTag').waitFor();
    assert.deepEqual((await values(left)).sort(), ['Hub.SiteTag', 'SiteTag']);
    await search(left).fill('ProbeCode');
    const range = (label) => left.getByRole('status').filter({ hasText: label });
    await assertVisible(range(/^1\u201360 of 64$/), viewport.width);
    const firstPage = await values(leftDirect);
    assert.equal(firstPage.length, 60);
    await next.click();
    await assertVisible(range(/^61\u201364 of 64$/), viewport.width);
    const secondPage = await values(leftDirect);
    assert.deepEqual([...firstPage, ...secondPage].sort(), largeFieldNames);
    assert.equal(await next.isDisabled(), true);
    await left.locator('[data-catalog-field-picker-page="previous"]').click();
    assert.deepEqual(await values(leftDirect), firstPage);
    await next.click();
    const leftValue = secondPage.at(-1);
    const leftLabel = 'Telemetry ' + leftValue;
    await option(leftDirect, leftValue).click();

    await toggle(right).click();
    await search(right).fill('West Roo');
    await option(group(right, 'Attributes'), 'SiteTag').waitFor();
    await option(group(right, 'Related fields'), path).waitFor();
    assert.ok((await values(right)).every((value) => !/Denied|ProbeCode/.test(value)),
      'right-side prefix search must exclude denied attributes, hops, and left fields');
    assert.ok(calls.some(({ pathname }) => pathname === api + '/model/classes/Zone/attributes'),
      'the first related search loads missing permitted metadata');
    for (const query of [denied.name, 'DeniedRef.SiteTag', '{DeniedDomain:Zone}.SiteTag', 'North Assets.SiteTag']) {
      await search(right).fill('');
      await right.getByText('Enter at least 1 character to search.', { exact: true }).waitFor();
      await search(right).fill(query);
      await right.getByText('No matching fields.', { exact: true }).waitFor();
      assert.deepEqual(await values(right), [], query);
    }
    await search(right).fill(rightName + '.' + path);
    const rightLabel = 'Assigned zone -> Site tag';
    const choice = option(group(right, 'Related fields'), path);
    await choice.getByText(rightLabel, { exact: true }).waitFor();
    await choice.getByText(rightName, { exact: true }).waitFor();
    assert.deepEqual(await values(right), [path]);
    assert.equal(await choice.getAttribute('title'), path);
    assert.ok(!(await choice.innerText()).includes(path), 'technical path belongs only in the tooltip');
    await choice.click();
    await assertRule(leftValue, path, leftLabel, rightLabel);

    await action(page, 'apply-relation-expansion').click();
    await page.locator('#cmdp-designer-notice').getByText('Object matching spec applied.', { exact: true }).waitFor();
    await assertRule(leftValue, path, leftLabel, rightLabel);
    assert.equal(calls.filter(({ method }) => method !== 'GET').length, 0, 'Apply only updates the draft');

    const save = page.waitForResponse((response) =>
      response.request().method() === 'PUT' && new URL(response.url()).pathname === api + '/templates/' + savedTemplate.code);
    await action(page, 'save-template').click();
    const response = await save;
    assert.equal(response.status(), 200);
    const { template: reopened } = await response.json();
    const { body: { spec } } = calls.find(({ method }) => method === 'PUT');
    const step = spec.steps.find(({ as }) => as === match.as);
    assert.deepEqual([step.from, step.with, step.rightPrefix], [leftAlias, rightAlias, match.rightPrefix]);
    assert.deepEqual([step.rules[0].left.column, step.rules[0].right.column], [leftValue, path]);
    const model = spec.visualModels.find(({ mode }) => mode === 'objectMatching');
    assert.deepEqual(model.selections.map(({ name }) => name), [leftName, rightName]);
    assert.deepEqual([model.operations[0].rules[0].leftColumn, model.operations[0].rules[0].rightColumn], [leftValue, path]);

    await page.setViewportSize({ width: 390, height: 844 });
    await seed(reopened, 'relations', false, 'ru');
    await assertRule(leftValue, path, leftLabel, rightLabel);
    await toggle(right).click();
    await search(right).fill('SiteTag');
    await option(group(right, 'Атрибуты'), 'SiteTag').waitFor();
    await option(group(right, 'Поля по связям'), path).waitFor();
    await assertVisible(search(right), 390);
    const unqualifiedDefault = [];
    for (const prefix of ['вы', 'выбор']) {
      await search(right).fill('');
      await right.locator('[data-catalog-field-picker-results]').getByRole('option').first().waitFor({ state: 'detached' });
      await search(right).fill(prefix);
      await option(group(right, 'Атрибуты'), 'SiteTag').waitFor();
      await option(group(right, 'Поля по связям'), path).waitFor();
      unqualifiedDefault.push((await values(right)).sort());
    }
    assert.deepEqual(unqualifiedDefault[0], unqualifiedDefault[1], 'both prefixes constrain the same renamed selection without filtering its fields');

    await search(right).press('Escape');
    await page.locator('[data-matching-block-field="with"]').selectOption(leftAlias);
    await assertRule(leftValue, path, leftLabel, 'Недоступно: ' + path);
    await toggle(right).click();
    await search(right).fill('SiteTag');
    await option(group(right, 'Поля по связям'), 'Hub.SiteTag').waitFor();
    assert.deepEqual((await values(right)).sort(), ['Hub.SiteTag', 'SiteTag'], 'changing source cannot offer the old path');

    await seed(savedTemplate, 'relations');
    let release;
    zoneDelay = new Promise((resolve) => { release = resolve; });
    const zoneLookup = (request) => new URL(request.url()).pathname === api + '/model/classes/Zone/attributes';
    try {
      await toggle(right).click();
      const pending = page.waitForRequest(zoneLookup);
      await search(right).fill('SiteTag');
      await pending;
      await search(right).press('Escape');
      await page.locator('[data-matching-block-field="with"]').selectOption(leftAlias);
      await toggle(right).click();
      await search(right).fill('SiteTag');
      await option(group(right, 'Related fields'), 'Hub.SiteTag').getByText(leftAlias, { exact: true }).waitFor();
      const response = page.waitForResponse(zoneLookup);
      release();
      await (await response).finished();
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.deepEqual((await values(right)).sort(), ['Hub.SiteTag', 'SiteTag'], 'late Zone metadata cannot replace the new source results');
    } finally {
      release();
      zoneDelay = null;
    }
  }, { catalog, attributes: { Zone: async () => { await zoneDelay; return [site, denied]; } } });
});

test('Extraction shows safe localized source reads and blocked reasons on desktop and mobile', async () => {
  for (const [locale, viewport] of [['en', { width: 1280, height: 900 }], ['ru', { width: 390, height: 844 }]]) {
    await withDesigner(viewport, locale, async ({ page, seed, calls, reply }) => {
      await seed(template({ mode: 'key', policy: false }), 'extraction');
      const grid = page.locator('[data-extraction-source-reads]');
      const preview = action(page, 'extract-template');
      const trace = [read('filtered', 6, 4, 'local_predicate'), read('anchored', 4, 3), read('bounded', 3, 3, 'selector_source'),
        { ...read('broad', 41, 7, 'unrestricted_source'), filter: { value: 'PRIVATE-FILTER' } }];
      reply({ success: true, result: { tables: [{ ...table, rows: [{ Code: 'ASSET-2' }] }],
        trace: trace.map((sourceRead) => ({ as: alias, sourceRead })) } });
      await preview.click();
      await assertVisible(grid, viewport.width);
      assert.equal(calls.at(-1).body.template.spec.execution.requireSourceRestriction, false);
      for (const item of trace) {
        const row = grid.locator('[data-source-read-mode="' + item.mode + '"]');
        await assertVisible(row, viewport.width);
        assert.deepEqual((await row.getByRole('cell').allTextContents()).slice(2, 4), [String(item.upstreamCount), String(item.localCount)]);
      }
      assert.match(await grid.getByRole('status').innerText(), locale === 'en' ? /without a source restriction/ : /без ограничения/);
      assert.doesNotMatch(await grid.innerText(), /PRIVATE-FILTER/);

      await seed(template({ mode: 'key' }), 'extraction');
      reply({ success: true, result: { tables: [{ ...table, rows: [{ Code: 'ASSET-2' }] }],
        trace: [{ as: alias, sourceRead: read('bounded', 3, 3, 'selector_source') }] } });
      await preview.click();
      await assertVisible(grid, viewport.width);
      assert.equal(calls.at(-1).body.template.spec.execution.requireSourceRestriction, true);
      assert.equal(await grid.getByRole('status').count(), 0, 'compact selector reads do not warn about broad report reads');

      const errors = [
        ['report_source_restriction_required', 'unsupported_filter', /Read blocked/, /Чтение заблокировано/],
        ['report_source_filter_rejected', 'upstream_rejected_filter', /CMDBuild rejected/, /CMDBuild отклонил/],
        ['report_source_filter_invalid', 'invalid_filter_value', /valid ID/, /корректный ID/],
        ['report_source_parameter_required', 'missing_parameter', /required source parameter/, /обязательный параметр/]
      ];
      for (const [code, reason, en, ru] of errors) {
        reply({ success: false, code, message: 'UNLOCALIZED FAILURE', result: {
          trace: [{ as: alias, status: 'error', sourceRead: read('broad', 0, 0, reason) }]
        }, diagnostics: { sourceRead: {
          ...read('broad', 0, 0, reason), stepAlias: alias, stepType: 'selectCards', field: 'Owner', operator: 'equals', value: 'PRIVATE-FILTER'
        } } }, 422);
        await preview.click();
        const status = page.locator('[data-extraction-state="error"]').filter({ hasText: locale === 'en' ? en : ru });
        await assertVisible(status, viewport.width);
        assert.equal(await status.evaluate((node) => node.classList.contains('error')), true);
        assert.doesNotMatch(await status.innerText(), /UNLOCALIZED/);
        assert.equal(await grid.locator('[data-source-read-mode="blocked"]').count(), 1);
        assert.equal(await grid.locator('[data-source-read-mode="broad"]').count(), 0);
        assert.equal(await grid.getByRole('status').count(), 0);
        assert.deepEqual((await grid.getByRole('cell').allTextContents()).slice(2, 4), ['0', '0']);
        await page.locator('[data-ui-error-diagnostics] summary').click();
        const diagnostic = JSON.parse(await page.locator('[data-ui-diagnostic-report]').innerText());
        assert.equal(diagnostic.diagnostics.sourceRead.reason, reason);
        assert.doesNotMatch(JSON.stringify(diagnostic), /PRIVATE-FILTER/);
      }
    });
  }
});
