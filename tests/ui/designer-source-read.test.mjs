import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright';
import { prepareReportClassAccess } from '../../scripts/report-class-access.mjs';
import { defaultRuntimeConfig, executeExpandRelations, executeMatchRows, executeSelectCards, executeUnionRows, renderDynamicPagesShell, scopeRuntimeD2Download } from '../../scripts/dev-proxy-server.mjs';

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
      window.hasDesignerAttributes = (name) => state.catalogAttributeLoaded[catalogAttributeLoadKey(name)] === true;
      window.callReportEditorContract = (operation) => {
        var spec = state.selectedTemplate.spec;
        var stage = diagramImportStageRows(spec).find((item) => item.kind === 'callReport');
        var fields = diagramImportStageFieldOptions(spec, stage.id, 'Owner').map((item) => item.value);
        try {
          validateCallReportOperation(operation, spec);
          return { fields };
        } catch (error) {
          return { fields, error: error.message };
        }
      };
      window.seedDesigner = (template, section, imported, config, catalog, templates = []) => {
        state.config = { exists: true, runtimeConfig: config };
        state.selectedTemplate = template;
        state.templates = templates;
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
    const seed = async (value, section = 'template', imported = false, language = locale, templates = []) => {
      await page.goto(origin + '/?lang=' + language);
      await page.evaluate(([value, section, imported, config, catalog, templates]) =>
        window.seedDesigner(value, section, imported, config, catalog, templates),
        [value, section, imported, defaultRuntimeConfig(), catalog ?? null, templates]);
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

test('Designer saves an export and binds its called result to a parent parameter', async () => {
  const viewport = { width: 1280, height: 900 };
  const child = { ...template({ id: 1 }), code: 'AssetReport' };
  const parent = { ...template({ id: 2 }), code: 'DiagramReport' };
  const catalog = { limits: { includeAttributes: true }, classes: [{
    name: 'Asset', attributes: [{ name: 'Code', type: 'string' }, { name: 'Owner', type: 'string' }]
  }] };
  await withDesigner(viewport, 'en', async ({ page, seed, reply }) => {
    const save = async (code) => {
      const pending = page.waitForResponse((response) => response.request().method() === 'PUT' &&
        new URL(response.url()).pathname === api + '/templates/' + code);
      await action(page, 'save-template').click();
      const response = await pending;
      assert.equal(response.status(), 200);
      return (await response.json()).template;
    };
    await seed(child);
    await action(page, 'add-report-export').click();
    await page.locator('[data-report-export-name]').fill('assetRows');
    await page.locator('[data-report-export-table]').selectOption(alias);
    await page.locator('[data-report-export-key]').check();
    const savedChild = await save(child.code);
    assert.deepEqual(savedChild.spec.reportExports[0].keys, ['Code']);
    assert.equal(savedChild.spec.reportExports[0].source, alias);

    await seed(parent, 'relations', false, 'en', [savedChild, parent]);
    await action(page, 'add-call-report').click();
    const called = page.locator('[data-flow-operation="callReport"]');
    await called.locator('[data-call-report-template]').selectOption(child.code);
    await called.locator('[data-call-report-export]').selectOption('assetRows');
    await called.locator('[data-call-report-mode]').selectOption('param');
    await called.locator('[data-call-report-parent]').selectOption('ownerId');
    const saved = await save(parent.code);
    const step = saved.spec.steps.find(({ type }) => type === 'callReport');
    assert.equal(step.reportCode, child.code);
    assert.equal(step.exportName, 'assetRows');
    assert.deepEqual(step.bindings, { ownerId: { param: 'ownerId' } });
    assert.deepEqual(step.output.fields, [{ name: 'Code', type: 'string' }]);
    await seed({ ...saved, id: parent.id }, 'relations', false, 'en', [savedChild, parent]);
    if (!await called.isVisible()) await action(page, 'relation-operation-expand').first().click();
    assert.equal(await called.locator('[data-call-report-parent]').inputValue(), 'ownerId');
    await section(page, 'extraction').click();
    await page.locator('#cmdp-extraction-source').selectOption(step.as);
    reply({ success: true, result: {
      tables: [{ name: step.as, columns: ['Code'], rows: [{ Code: 'ASSET-1' }] }],
      trace: [{ as: step.as, reportCall: { report: child.code, exportName: step.exportName, stepAlias: step.as,
        restCalls: 8, restLimit: 20, cache: 'miss' } }]
    } });
    await action(page, 'extract-template').click();
    const budget = page.locator('[data-report-call-budget]');
    await assertVisible(budget, viewport.width);
    assert.match(await budget.innerText(), /AssetReport \/ assetRows: 8 of 20 REST calls/);

    const revisedChild = (fields) => ({ ...savedChild, spec: { ...savedChild.spec,
      reportExports: [{ ...savedChild.spec.reportExports[0], fields }] } });
    const addedFields = [...step.output.fields, { name: 'Owner', type: 'string' }];
    await seed({ ...saved, id: parent.id }, 'relations', false, 'en', [revisedChild(addedFields)]);
    await assertVisible(action(page, 'rebind-call-report'), viewport.width);
    assert.equal(await called.locator('[data-call-report-contract-changed]').count(), 0);
    assert.deepEqual((await save(parent.code)).spec.steps.find(({ type }) => type === 'callReport').output, step.output);

    const changedFields = [{ name: 'Code', type: 'integer' }, addedFields[1]];
    await seed({ ...saved, id: parent.id }, 'relations', false, 'en', [revisedChild(changedFields)]);
    await assertVisible(called.locator('[data-call-report-contract-changed]'), viewport.width);
    assert.match(await called.locator('.call-report-schema').innerText(), /Code: string/);
    await action(page, 'rebind-call-report').click();
    assert.equal(await called.locator('[data-call-report-contract-changed]').count(), 0);
    assert.match(await called.locator('.call-report-schema').innerText(), /Code: integer, Owner: string/);
    const rebound = (await save(parent.code)).spec.steps.find(({ type }) => type === 'callReport');
    assert.deepEqual(rebound.output, { ...step.output, fields: changedFields });
    assert.deepEqual(rebound.bindings, step.bindings);
  }, { catalog });
});

test('Designer offers only exported D2 fields and validates typed call literals', async () => {
  const fields = [{ name: 'Class', type: 'string' }, { name: '_id', type: 'id' }, { name: 'Site.Code', type: 'string' }];
  const output = { className: 'Asset', fields, keys: ['Class', '_id'] };
  const child = { ...template({ id: 1 }), code: 'AssetReport' };
  child.spec.params.ownerId = { type: 'integer', required: true };
  child.spec.reportExports = [{ ...output, name: 'assetRows', source: alias }];
  const binding = { type: 'callReport', purpose: 'objectMatching', as: 'called', reportCode: child.code, exportName: 'assetRows',
    output, bindings: { ownerId: { value: true } } };
  const parent = { ...template({ id: 2 }), code: 'DiagramReport' };
  parent.spec.steps = [binding];
  parent.spec.result.tables = [{ name: 'called' }];
  await withDesigner({ width: 1280, height: 900 }, 'en', async ({ page, seed }) => {
    await seed(parent, 'relations', false, 'en', [child, parent]);
    const rejected = await page.evaluate((operation) => window.callReportEditorContract(operation), binding);
    assert.deepEqual(rejected.fields, fields.map(({ name }) => name));
    assert.match(rejected.error, /binding for ownerId/);
    const corrected = { ...binding, bindings: { ownerId: { value: '17' } } };
    const accepted = await page.evaluate((operation) => window.callReportEditorContract(operation), corrected);
    assert.equal(accepted.error, undefined);
  }, { catalog: { classes: [{ name: 'Asset', attributes: [{ name: 'Owner', type: 'string' }] }] } });
});

test('Designer infers the card class of a semi-join export from the left selection', async () => {
  const source = template({ id: 1 });
  source.spec.steps.push({ type: 'selectCards', as: 'hubs', className: 'Hub' }, {
    type: 'semiJoinRows', from: alias, with: 'hubs', as: 'matched',
    rules: [{ leftColumn: 'Code', rightColumn: 'Code', operator: 'equals' }]
  });
  source.spec.result.tables = [{ name: 'matched', columns: ['Class', '_id'] }];
  await withDesigner({ width: 1280, height: 900 }, 'en', async ({ page, seed }) => {
    await seed(source);
    await action(page, 'add-report-export').click();
    await page.locator('[data-report-export-name]').fill('matchedAssets');
    await page.locator('[data-report-export-table]').selectOption('matched');
    for (const key of await page.locator('[data-report-export-key]').all()) await key.check();
    const pending = page.waitForResponse((response) => response.request().method() === 'PUT');
    await action(page, 'save-template').click();
    const { template: saved } = await (await pending).json();
    assert.deepEqual(saved.spec.reportExports[0], { name: 'matchedAssets', source: 'matched', keys: ['Class', '_id'],
      className: 'Asset', fields: [{ name: 'Class', type: 'string' }, { name: '_id', type: 'integer' }] });
  });
});

test('D2 download retains exports only for reachable sources', () => {
  const diagram = { id: 'diagram', nodeMappings: [{ from: 'graph' }] };
  const reportExports = ['base', 'graph', 'table'].map((source) => ({ name: source + 'Export', source,
    fields: [{ name: 'Code', type: 'string' }], keys: ['Code'] }));
  const original = { version: 1, steps: [
    { type: 'selectCards', as: 'base', className: 'Asset' },
    { type: 'filterRows', as: 'graph', from: 'base' },
    { type: 'selectCards', as: 'table', className: 'Hub' }
  ], reportExports, result: { diagrams: [diagram], tables: [{ name: 'table' }] } };
  const { spec } = scopeRuntimeD2Download(original, diagram.id);
  assert.deepEqual(spec.steps.map(({ as }) => as), ['base', 'graph']);
  assert.deepEqual(spec.reportExports, reportExports.slice(0, 2));
  assert.equal(original.reportExports.length, 3);
});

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

test('Object group rules stay empty until added and deleting the last rule survives save and reopen', async () => {
  const viewport = { width: 1280, height: 900 };
  const source = template({ id: 1, parameterized: false });
  source.spec.steps[0].filters = [{ path: 'Code', op: 'equals', value: 'EXISTING' }];
  const catalog = { limits: { includeAttributes: true }, classes: [{ name: 'Asset', attributes: [{ name: 'Code', type: 'string' }] }] };
  await withDesigner(viewport, 'en', async ({ page, seed, calls }) => {
    await seed(source, 'object-group');
    await action(page, 'add-object-selection').click();
    const group = page.locator('[data-object-selection][data-object-selection-index="1"]');
    const rows = group.locator('[data-object-scope-row]');
    const add = action(group, 'add-object-scope-row');
    const save = action(page, 'save-template');
    const field = (name) => rows.locator(`[data-object-scope-field="${name}"]`);
    const addBlank = async () => {
      await add.click();
      assert.equal(await rows.count(), 1);
      await assertVisible(field('rightExpression'), viewport.width);
      assert.equal(await field('path').inputValue(), '');
      assert.equal(await field('rightExpression').inputValue(), '');
    };

    await assertVisible(add, viewport.width);
    assert.equal(await rows.count(), 0, 'new groups must not have an implicit rule');
    const groupId = await group.getAttribute('data-object-selection-id');
    const groupAlias = await group.locator('[data-object-selection-field="alias"]').inputValue();
    await addBlank();
    await section(page, 'relations').click();
    await section(page, 'object-group').click();
    if (!await add.isVisible()) {
      await page.locator(`[data-action="object-selection-expand"][data-object-selection-id="${groupId}"]`).click();
    }
    assert.equal(await rows.count(), 0, 'an untouched blank row is not a filter');

    await addBlank();
    await field('rightExpression').fill('ASSET-1');
    await save.and(page.locator(':disabled')).waitFor();
    assert.equal(await field('rightExpression').inputValue(), 'ASSET-1');

    await field('rightExpression').fill('');
    const picker = rows.locator('[data-catalog-field-picker-kind="scope"]');
    await action(picker, 'catalog-field-picker-toggle').click();
    await picker.getByRole('searchbox').fill('Code');
    await picker.getByRole('option').and(picker.locator('[data-catalog-field-picker-value="Code"]')).click();
    await save.and(page.locator(':disabled')).waitFor();
    assert.equal(await field('path').inputValue(), 'Code');
    assert.deepEqual(calls, [], 'partial rules must not write a template');

    await field('rightExpression').fill('ASSET-1');
    await save.and(page.locator(':enabled')).waitFor();
    const remove = action(rows, 'clear-object-scope-row');
    await assertVisible(remove, viewport.width);
    const deleteRuleLabel = await remove.innerText();
    await remove.click();
    assert.equal(await rows.count(), 0);
    await save.and(page.locator(':enabled')).waitFor();

    const saving = page.waitForResponse((response) => response.request().method() === 'PUT' && new URL(response.url()).pathname.startsWith(api + '/templates/'));
    await save.click();
    const { template: saved } = await (await saving).json();
    const selection = saved.spec.visualModels.find(({ mode }) => mode === 'objectGroup').selections.find(({ alias }) => alias === groupAlias);
    assert.deepEqual(selection.scopeRules, []);
    assert.deepEqual(saved.spec.steps.find(({ as }) => as === groupAlias).filters, []);
    assert.equal(saved.spec.steps.find(({ as }) => as === alias).filters.length, 1, 'another group keeps its rule');

    await seed(saved, 'object-group');
    if (!await add.isVisible()) {
      await page.locator(`[data-action="object-selection-expand"][data-object-selection-id="${groupId}"]`).click();
    }
    await assertVisible(add, viewport.width);
    assert.equal(await rows.count(), 0, 'reopening must not regenerate a rule');
    assert.equal(deleteRuleLabel, 'Delete rule');
  }, { catalog });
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

test('Manual edits rebuild the local draft across Designer sections without sending writes or previews', async () => {
  const viewport = { width: 1280, height: 900 };
  const source = template({ id: 1, parameterized: false });
  source.spec.steps[0].filters = [{ path: 'Code', op: 'equals', valueExpression: 'OLD' }];
  source.spec.steps.push({
    type: 'expandRelations', purpose: 'objectMatching', from: 'assets', as: 'rooms',
    domain: 'AssetRoom', targetClass: 'Room', direction: 'source'
  });
  const selections = [{ alias: 'assets', name: 'Assets', className: 'Asset',
    scopeRules: [{ path: 'Code', op: 'equals', rightExpression: 'OLD' }] }];
  source.spec.visualModels = [
    { mode: 'objectGroup', selections },
    { mode: 'objectMatching', selections, output: { alias: 'rooms' },
      operations: [{ id: 'relation:rooms', type: 'relation', from: 'assets', as: 'rooms',
        domain: 'AssetRoom', targetClass: 'Room', direction: 'source' }] }
  ];
  source.spec.result.tables = [{ name: 'rooms', title: 'Rooms report', columns: ['Code'] }];
  source.spec.publish = { mode: 'staticSnapshot', warningAccepted: true };
  const catalog = { limits: { includeAttributes: true },
    classes: ['Asset', 'Room'].map((name) => ({ name, attributes: [{ name: 'Code', type: 'string' }] })),
    domains: [{ name: 'AssetRoom', source: 'Asset', destination: 'Room' }] };
  await withDesigner(viewport, 'en', async ({ page, seed, calls }) => {
    const save = action(page, 'save-template');
    const expression = page.locator('[data-object-scope-field="rightExpression"]');
    const draftError = page.locator('#cmdp-manual-draft-error');
    const unsaved = page.locator('[data-authoring-unsaved]');
    const noApply = async (name) => assert.equal(await action(page, name).isVisible(), false);
    const noAutomaticRequests = () => assert.deepEqual(calls.filter(({ method }) => method !== 'GET'), []);
    await seed(source, 'object-group');
    await noApply('apply-object-group');
    await assertVisible(save, viewport.width);
    assert.equal(await save.isEnabled(), true);

    await expression.fill('');
    await save.and(page.locator(':disabled')).waitFor();
    await assertVisible(draftError.getByText(/requires a value or regular expression/i), viewport.width);
    await section(page, 'publication').click();
    await save.and(page.locator(':disabled')).waitFor();
    assert.equal(await action(page, 'publish-snapshot').isDisabled(), true);
    await section(page, 'object-group').click();
    assert.equal(await expression.inputValue(), '');
    await expression.fill('INTERMEDIATE');
    await save.and(page.locator(':enabled')).waitFor();
    await draftError.waitFor({ state: 'hidden' });
    await assertVisible(unsaved, viewport.width);
    noAutomaticRequests();

    await expression.fill('CURRENT');
    await section(page, 'relations').click();
    await noApply('apply-relation-expansion');
    const relationTitle = page.locator('[data-flow-operation="relation"] [data-flow-result-name]');
    if (!await relationTitle.isVisible()) await action(page, 'relation-operation-expand').click();
    await assertVisible(relationTitle, viewport.width);
    await relationTitle.fill('Rooms from current assets');
    await section(page, 'final-view').click();
    await noApply('apply-view-composer');
    const finalSource = page.locator('#cmdp-view-source');
    await finalSource.selectOption({ label: 'Rooms from current assets' });
    assert.equal(await finalSource.inputValue(), 'rooms');
    await page.locator('#cmdp-view-title').fill('Current inventory');
    noAutomaticRequests();

    const saving = page.waitForResponse((response) => response.request().method() === 'PUT' &&
      new URL(response.url()).pathname === api + '/templates/' + source.code);
    await save.click();
    const response = await saving;
    assert.equal(response.status(), 200);
    const { template: saved } = await response.json();
    const { spec } = saved;
    assert.equal(spec.steps.find(({ as }) => as === 'assets').filters[0].valueExpression, 'CURRENT');
    assert.equal(spec.steps.find(({ as }) => as === 'rooms').from, 'assets');
    assert.equal(spec.visualModels.find(({ mode }) => mode === 'viewComposer').output.title, 'Current inventory');
    assert.deepEqual(calls.filter(({ method }) => method !== 'GET').map(({ method, pathname }) => [method, pathname]),
      [['PUT', api + '/templates/' + source.code]]);
    await seed(saved, 'final-view');
    assert.equal(await page.locator('#cmdp-view-title').inputValue(), 'Current inventory');
  }, { catalog });
});

test('Designer keeps an empty table title and a hidden subtable key across sections, save and reopen', async () => {
  const viewport = { width: 1280, height: 900 };
  const source = template({ id: 1, parameterized: false });
  const columns = ['Code', 'Description'];
  source.spec.result.tables[0].columns = columns;
  source.spec.result.presentation = { tables: [{ name: 'assetsView', title: 'Old title' }] };
  await withDesigner(viewport, 'ru', async ({ page, seed, reply }) => {
    const save = async () => {
      const response = page.waitForResponse((res) => res.request().method() === 'PUT');
      await action(page, 'save-template').click();
      return (await (await response).json()).template;
    };
    const title = page.locator('#cmdp-view-title');
    const visual = (key) => page.locator('[data-visualization-field="' + key + '"]');
    await seed(source, 'final-view');
    await title.fill('   ');
    await section(page, 'visualization').click();
    assert.equal(await visual('title').inputValue(), '');
    const hide = visual('hideGroupColumn');
    await assertVisible(hide, viewport.width);
    assert.equal(await hide.isChecked(), false);
    assert.equal(await hide.isDisabled(), true);
    await visual('splitSubtables').check();
    assert.equal(await hide.isDisabled(), true);
    const picker = page.locator('[data-catalog-field-picker]').filter({ has: visual('groupBy') });
    await action(picker, 'catalog-field-picker-toggle').click();
    await picker.locator('[data-catalog-field-picker-search]').fill('Code');
    await picker.locator('[role="option"][data-catalog-field-picker-value="Code"]').click();
    await hide.check();
    const saved = await save();
    const [table] = saved.spec.result.tables;
    assert.equal(table.title, '');
    assert.equal(table.presentation.hideTitle, true);
    assert.equal(table.presentation.hideGroupColumn, true);
    assert.equal(table.presentation.groupBy, 'Code');
    assert.deepEqual(table.columns, columns);
    assert.equal(saved.spec.result.presentation.tables[0].title, undefined);
    await seed(saved, 'final-view');
    assert.equal(await title.inputValue(), '');
    await section(page, 'visualization').click();
    assert.equal(await visual('title').inputValue(), '');
    assert.equal(await hide.isChecked(), true);
    reply({ success: true, result: { tables: [{ ...table, rows: [{ Code: 'North', Description: 'Router' }] }] } });
    await section(page, 'run').click();
    await action(page, 'visualize-editor').click();
    await assertVisible(page.getByRole('cell', { name: 'Router' }), viewport.width);
    assert.equal(await page.locator('[data-result-table] h3').count(), 0);
    assert.equal(await page.locator('[data-result-group] th').count(), 1);
    assert.match(await page.locator('.result-subtitle').innerText(), /North/);
    await section(page, 'visualization').click();
    await visual('title').fill('Inventory');
    await visual('splitSubtables').uncheck();
    assert.equal(await hide.isDisabled(), true);
    await section(page, 'final-view').click();
    assert.equal(await title.inputValue(), 'Inventory');
    const updated = await save();
    assert.equal(updated.spec.result.tables[0].title, 'Inventory');
    assert.equal(updated.spec.result.tables[0].presentation.hideTitle, undefined);
    assert.equal(updated.spec.result.tables[0].presentation.hideGroupColumn, undefined);
    assert.equal(updated.spec.visualModels.find((model) => model.mode === 'viewComposer').output.title, 'Inventory');
  }, { catalog: { limits: { includeAttributes: true }, classes: [
    { name: 'Asset', attributes: columns.map((name) => ({ name, type: 'string' })) }
  ] } });
});

async function saveLookupTemplate(page) {
  const [saved] = await Promise.all([
    page.waitForResponse((response) => response.request().method() === 'PUT'),
    action(page, 'save-template').click()
  ]);
  return (await saved.json()).template;
}

function assertLookupDisplay(spec, expected) {
  const [table] = spec.result.tables;
  const named = spec.result.presentation.tables.find((item) => item.name === table.name);
  assert.deepEqual(named?.lookupDisplay, expected);
  assert.deepEqual(table.presentation?.lookupDisplay, expected);
  return named;
}

test('Designer lookup display offers a union output only when both inputs are lookups', async () => {
  const source = template({ id: 1, parameterized: false });
  const catalog = { limits: { includeAttributes: true }, classes: [{ name: 'Asset', attributes: [
    { name: 'Status', type: 'lookup', lookupType: 'Models' },
    { name: 'PreviousStatus', type: 'lookup', lookupType: 'Older' }, { name: 'Code', type: 'string' }
  ] }] };
  source.spec.steps = [{ type: 'selectCards', as: 'current', className: 'Asset' },
    { type: 'selectCards', as: 'old', className: 'Asset' },
    { type: 'unionRows', from: 'current', with: 'old', as: 'items', on: [
      { left: 'Status', right: 'PreviousStatus', output: 'CommonModel' },
      { left: 'PreviousStatus', right: 'Code', output: 'Mixed' }
    ] }];
  source.spec.result.tables = [{ name: 'items', columns: ['CommonModel', 'Mixed'] }];
  await withDesigner({ width: 1280, height: 900 }, 'ru', async ({ page, seed }) => {
    await seed(source, 'visualization');
    const display = page.locator('[data-visualization-field="lookupDisplay"]');
    assert.equal(await display.count(), 1);
    await display.selectOption('fullPath');
    assertLookupDisplay((await saveLookupTemplate(page)).spec, { CommonModel: 'fullPath' });
  }, { catalog });
});

test('Designer lookup display offers fullPath for an unprefixed right-only joinRows column', async () => {
  const source = template({ id: 1, parameterized: false });
  source.spec.steps = [
    { type: 'selectCards', as: alias, className: 'Asset', columns: ['Code'] },
    { type: 'selectCards', as: 'sites', className: 'Site', columns: ['Code', 'Region'] },
    { type: 'joinRows', from: alias, with: 'sites', on: 'Code', as: 'joined' }
  ];
  source.spec.result.tables = [{ name: 'joined', columns: ['Code', 'Region'] }];
  const catalog = { limits: { includeAttributes: true }, classes: [
    { name: 'Asset', attributes: [{ name: 'Code', type: 'string' }] },
    { name: 'Site', attributes: [{ name: 'Code', type: 'string' }, { name: 'Region', type: 'lookup', lookupType: 'Regions' }] }
  ] };
  await withDesigner({ width: 1280, height: 900 }, 'en', async ({ page, seed }) => {
    await seed(source, 'visualization');
    const display = page.locator('[data-visualization-field="lookupDisplay"]');
    assert.deepEqual(await display.evaluateAll((items) => items.map((item) => item.dataset.column)), ['Region']);
    await display.selectOption('fullPath');
    const saved = await saveLookupTemplate(page);
    assertLookupDisplay(saved.spec, { Region: 'fullPath' });
    await seed(saved, 'visualization');
    assert.equal(await display.inputValue(), 'fullPath');
  }, { catalog });
});

test('Designer lookup display is independent of links for direct, Source_, reference and aliased columns in RU and EN', async () => {
  const source = template({ id: 1, parameterized: false });
  const columns = ['Code', 'State', 'Tags', 'Source_Region', 'Owner', 'Owner.Kind', 'OwnerScopes', 'Owner.Name', 'Hidden', 'Unknown'];
  const catalog = { limits: { includeAttributes: true }, classes: [
    { name: 'Asset', attributes: [{ name: 'Region', type: 'lookup', lookupType: 'Regions' }] },
    { name: 'Room', attributes: [
      { name: 'State', type: 'lookup', lookupType: 'States' }, { name: 'Tags', type: 'lookupArray', lookupType: 'Tags' },
      { name: 'Owner', type: 'reference', targetClass: 'Person' }, { name: 'Hidden', type: 'lookup', _can_read: false }
    ] },
    { name: 'Person', attributes: [
      { name: 'Kind', type: 'lookup', lookupType: 'Kinds' }, { name: 'Scopes', type: 'lookupArray', lookupType: 'Scopes' },
      { name: 'Name', type: 'string' }
    ] }
  ] };
  source.spec.steps.push({ type: 'expandRelations', from: alias, as: 'rooms', targetClass: 'Room' },
    { type: 'enrichRows', purpose: 'viewComposer', from: 'rooms', as: 'roomsView',
      columns: columns.map((as) => ({ path: as === 'OwnerScopes' ? 'Owner.Scopes' : as, as })) });
  source.spec.result.tables = [{ name: 'roomsView', columns }];
  source.spec.result.presentation = { tables: [{ name: 'roomsView', lookupDisplay: { State: 'leaf', Source_Region: 'fullPath' } }] };
  await withDesigner({ width: 1280, height: 900 }, 'ru', async ({ page, seed, calls }) => {
    const panel = page.locator('[data-visualization-lookups]');
    const controls = panel.getByRole('combobox');
    const field = (column) => panel.locator('select[data-column="' + column + '"]');
    const mode = page.locator('[data-visualization-link-row][data-column="State"] [data-visualization-link-field="mode"]');
    const eligible = ['State', 'Tags', 'Source_Region', 'Owner.Kind', 'OwnerScopes'];
    const checkPanel = async (ru) => {
      const width = page.viewportSize().width;
      const title = ru ? 'Отображение справочника' : 'Lookup display';
      await assertVisible(panel.getByRole('heading', { name: title }), width);
      assert.deepEqual(await controls.evaluateAll((items) => items.map((item) => item.dataset.column)), eligible);
      for (const column of eligible) await assertVisible(field(column), width);
      assert.deepEqual(await field('Tags').locator('option').allTextContents(),
        ru ? ['Только значение', 'Полная иерархия'] : ['Value only', 'Full hierarchy']);
      const help = panel.getByRole('button', { name: new RegExp(title) });
      await help.click();
      const tooltip = panel.getByRole('tooltip');
      await assertVisible(tooltip, width);
      const box = await tooltip.boundingBox();
      assert.ok(box.y >= 0 && box.y + box.height <= page.viewportSize().height);
      assert.match(await tooltip.innerText(), ru
        ? /родительские.*не влияет на фильтры и сопоставление.*Одноуровневые.*без изменений/
        : /parents.*does not affect filters or matching.*Single-level lookups stay unchanged/);
      await help.press('Escape');
      await tooltip.waitFor({ state: 'hidden' });
      assert.ok(await help.evaluate((button) => button === document.activeElement));
    };
    await seed(source, 'visualization');
    await checkPanel(true);
    assert.equal(await field('State').inputValue(), 'leaf');
    assert.equal(await field('Tags').inputValue(), 'leaf');
    assert.equal(await field('Source_Region').inputValue(), 'fullPath');
    for (const column of eligible) await field(column).selectOption('fullPath');
    await mode.selectOption('text');
    await section(page, 'template').click();
    await section(page, 'visualization').click();
    assert.equal(await field('State').inputValue(), 'fullPath');
    assert.equal(calls.length, 0);
    const saved = await saveLookupTemplate(page);
    const full = Object.fromEntries(eligible.map((column) => [column, 'fullPath']));
    const named = assertLookupDisplay(saved.spec, full);
    assert.deepEqual(Object.keys(named.columnLinks), ['State']);
    assert.equal(named.columnLinks.State.mode, 'text');
    await page.setViewportSize({ width: 390, height: 844 });
    await seed(saved, 'visualization', false, 'en');
    await checkPanel(false);
    for (const column of eligible) assert.equal(await field(column).inputValue(), 'fullPath');
    for (const column of eligible) await field(column).selectOption('leaf');
    const cleared = await saveLookupTemplate(page);
    assert.deepEqual(assertLookupDisplay(cleared.spec, undefined).columnLinks, named.columnLinks);
  }, { catalog });
});

test('Designer lookup display follows Final data and prunes removed columns on both presentation levels', async () => {
  const source = template({ id: 1, parameterized: false });
  source.spec.result.tables[0].columns = ['Code', 'State', 'Tags'];
  const catalog = { limits: { includeAttributes: true }, classes: [{ name: 'Asset', attributes: [
    { name: 'State', type: 'lookup', lookupType: 'States' }, { name: 'Tags', type: 'lookupArray', lookupType: 'Tags' }
  ] }] };
  await withDesigner({ width: 1280, height: 900 }, 'en', async ({ page, seed }) => {
    await seed(source, 'visualization');
    const display = page.locator('[data-visualization-field="lookupDisplay"]');
    for (const field of await display.all()) await field.selectOption('fullPath');
    const original = await saveLookupTemplate(page);
    const named = assertLookupDisplay(original.spec, { State: 'fullPath', Tags: 'fullPath' });
    assert.equal(named.columnLinks, undefined);
    const remove = async (template, field) => {
      await seed(template, 'final-view');
      const row = page.locator('[data-view-column-row]').filter({ has: page.locator('[data-view-column-field="field"][value="' + field + '"]') });
      await action(row, 'clear-view-column-row').click();
      return saveLookupTemplate(page);
    };
    const first = await remove(original, 'Tags');
    assert.equal(first.spec.result.tables[0].name, 'assetsView');
    assert.deepEqual(first.spec.result.tables[0].columns, ['Code', 'State']);
    assertLookupDisplay(first.spec, { State: 'fullPath' });
    assert.deepEqual(first.spec.result.presentation.tables.map((item) => item.name), ['assetsView']);
    await seed(first, 'visualization');
    assert.equal(await display.inputValue(), 'fullPath');
    const last = await remove(first, 'State');
    assertLookupDisplay(last.spec, undefined);
    for (const model of [last.spec.visualModel, ...last.spec.visualModels]) {
      if (model?.mode === 'presentation') assert.ok(model.presentation.tables.every((item) => !item.lookupDisplay));
    }
    await seed(last, 'visualization');
    assert.equal(await display.count(), 0);
    assert.equal(await page.locator('[data-visualization-lookups]').isVisible(), false);
  }, { catalog });
});

test('Designer lookup display survives a custom Final data alias only for the same source and path', async () => {
  const source = template({ id: 1, parameterized: false });
  const columns = ['State', 'Tags', 'Kind'];
  const lookupDisplay = { State: 'fullPath', Tags: 'leaf', Kind: 'fullPath' };
  source.spec.steps.push({ type: 'selectCards', className: 'Other', as: 'other' },
    { type: 'enrichRows', purpose: 'viewComposer', from: alias, as: 'summary',
      columns: ['State', 'Tags', { path: 'PreviousKind', as: 'Kind' }] });
  source.spec.result.tables = [
    { name: 'summary', title: 'Assets', columns, presentation: { lookupDisplay } },
    { name: alias, columns },
    { name: 'other', columns }
  ];
  source.spec.result.presentation = { tables: [{ name: 'summary', lookupDisplay }] };
  source.spec.visualModels = [
    { mode: 'viewComposer', source: { alias }, output: { alias: 'summary', showOnly: false, columns: columns.map((field) => ({ field })) } },
    { mode: 'presentation', presentation: structuredClone(source.spec.result.presentation) }
  ];
  const catalog = { limits: { includeAttributes: true }, classes: [
    { name: 'Asset', attributes: [
      { name: 'State', type: 'lookup', lookupType: 'States' }, { name: 'Tags', type: 'lookupArray', lookupType: 'Tags' },
      { name: 'PreviousKind', type: 'lookup', lookupType: 'Kinds' }, { name: 'Kind', type: 'string' }
    ] },
    { name: 'Other', attributes: columns.map((name) => ({ name, type: 'string' })) }
  ] };
  await withDesigner({ width: 1280, height: 900 }, 'en', async ({ page, seed }) => {
    await seed(source, 'final-view');
    assert.equal(await page.locator('#cmdp-view-source').inputValue(), alias);
    await page.locator('#cmdp-view-title').fill('Current assets');
    await page.locator('#cmdp-view-title').blur();
    assert.equal(await page.locator('#cmdp-manual-draft-error').textContent(), '');
    const saved = await saveLookupTemplate(page);
    const expected = { State: 'fullPath', Tags: 'leaf' };
    const [view] = saved.spec.result.tables;
    assert.equal(view.title, 'Current assets');
    assertLookupDisplay(saved.spec, expected);
    const stored = saved.spec.visualModels.find((item) => item.mode === 'presentation').presentation;
    assert.deepEqual(stored.tables.map((item) => [item.name, item.lookupDisplay]), [[view.name, expected]]);
    await seed(saved, 'visualization');
    assert.equal(await page.locator('[data-visualization-field="lookupDisplay"][data-column="State"]').inputValue(), 'fullPath');
    assert.equal(await page.locator('[data-visualization-field="lookupDisplay"][data-column="Tags"]').inputValue(), 'leaf');
    await seed(source, 'final-view');
    await page.locator('#cmdp-view-source').selectOption('other');
    const switched = await saveLookupTemplate(page);
    assert.deepEqual(switched.spec.result.tables[0].columns, columns);
    assertLookupDisplay(switched.spec, undefined);
  }, { catalog });
});

test('Designer lookup display keeps sibling settings when Final data showOnly is false', async () => {
  const source = template({ id: 1, parameterized: false });
  const columns = ['Code', 'State'];
  const otherTable = { name: 'other', columns: ['Tags'], presentation: { lookupDisplay: { Tags: 'fullPath' } } };
  const otherNamed = { name: 'other', title: 'Other table', lookupDisplay: { Tags: 'fullPath' } };
  source.spec.steps.push({ type: 'selectCards', className: 'Asset', as: 'other' },
    { type: 'enrichRows', purpose: 'viewComposer', from: alias, as: 'assetsView', columns });
  source.spec.visualModels = [{ version: 1, mode: 'viewComposer', source: { alias },
    output: { alias: 'assetsView', showOnly: false, columns: columns.map((field) => ({ field })) } }];
  source.spec.result.tables = [{ name: 'assetsView', title: 'Assets', columns, presentation: { lookupDisplay: { State: 'fullPath' } } }, otherTable];
  source.spec.result.presentation = { tables: [{ name: 'assetsView', lookupDisplay: { State: 'fullPath' } }, otherNamed] };
  const catalog = { limits: { includeAttributes: true }, classes: [{ name: 'Asset', attributes: [
    { name: 'State', type: 'lookup', lookupType: 'States' }, { name: 'Tags', type: 'lookupArray', lookupType: 'Tags' }
  ] }] };
  await withDesigner({ width: 1280, height: 900 }, 'en', async ({ page, seed }) => {
    function assertSibling(spec) {
      assert.equal(spec.visualModels.find((item) => item.mode === 'viewComposer').output.showOnly, false);
      assert.deepEqual(spec.result.tables.find((item) => item.name === 'other'), otherTable);
      assert.deepEqual(spec.result.presentation.tables.find((item) => item.name === 'other'), otherNamed);
    }
    await seed(source, 'final-view');
    const stateRow = page.locator('[data-view-column-row]').filter({ has: page.locator('[data-view-column-field="field"][value="State"]') });
    await action(stateRow, 'clear-view-column-row').click();
    const applied = await saveLookupTemplate(page);
    assertSibling(applied.spec);
    assertLookupDisplay(applied.spec, undefined);
    await seed(applied, 'visualization');
    const title = page.locator('[data-visualization-field="title"]');
    await title.fill('Current assets');
    await title.blur();
    const saved = await saveLookupTemplate(page);
    assert.equal(saved.spec.result.tables[0].title, 'Current assets');
    assertSibling(saved.spec);
  }, { catalog });
});

test('Designer keeps the Final data projection after switching source with showOnly false', async () => {
  const viewport = { width: 1280, height: 900 };
  const source = template({ id: 1, parameterized: false });
  const columns = ['Code', 'Description'];
  const other = { name: 'other', title: 'Raw records', columns };
  source.spec.steps.push({ type: 'selectCards', as: 'other', className: 'Asset' },
    { type: 'enrichRows', purpose: 'viewComposer', from: alias, as: 'assetsView', columns });
  source.spec.visualModels = [{ mode: 'viewComposer', source: { alias },
    output: { alias: 'assetsView', showOnly: false, columns: columns.map((field) => ({ field })) } }];
  source.spec.result.tables = [{ name: 'assetsView', title: 'Final records', columns }, table, other];
  const catalog = { limits: { includeAttributes: true }, classes: [
    { name: 'Asset', attributes: columns.map((name) => ({ name, type: 'string' })) }
  ] };
  await withDesigner(viewport, 'en', async ({ page, seed, reply }) => {
    await seed(source, 'final-view');
    await page.locator('#cmdp-view-source').selectOption('other');
    const description = page.locator('[data-view-column-row]').filter({
      has: page.locator('[data-view-column-field="field"][value="Description"]')
    });
    await action(description, 'clear-view-column-row').click();
    const saved = await saveLookupTemplate(page);
    const { spec } = saved;
    const view = spec.result.tables.find(({ name }) => name === 'otherView');
    assert.deepEqual(view.columns, ['Code']);
    assert.deepEqual(spec.result.tables.filter((item) => item !== view), [table, other]);
    assert.deepEqual(spec.steps.filter(({ purpose }) => purpose === 'viewComposer').map(({ from, as }) => [from, as]),
      [['other', 'otherView']]);
    await seed(saved, 'visualization');
    const name = page.locator('[data-visualization-field="name"]');
    assert.equal(await name.inputValue(), 'otherView');
    reply({ success: true, result: { tables: spec.result.tables.map((item) => ({
      ...item, rows: [{ Code: item === view ? 'projected' : 'raw', Description: 'extra column' }]
    })) } });
    await section(page, 'run').click();
    await action(page, 'visualize-editor').click();
    const result = page.locator('[data-result-table]');
    await assertVisible(result, viewport.width);
    assert.deepEqual(await result.locator('tbody td').allTextContents(), ['projected']);
    await seed({ ...saved, spec: { ...spec, result: { ...spec.result,
      tables: [view, { ...table, published: true }, other] } } }, 'visualization');
    assert.equal(await name.inputValue(), alias);
  }, { catalog });
});

test('Designer synchronizes Final data and Visualization modes in both directions with showOnly false', async () => {
  const source = template({ id: 1, parameterized: false });
  const name = 'assetsView';
  const sibling = { ...table, mode: 'compact' };
  source.spec.steps.push({ type: 'enrichRows', purpose: 'viewComposer', from: alias, as: name, columns: ['Code'] });
  source.spec.result.tables = [{ name, mode: 'keyValue', columns: ['Code'] }, sibling];
  source.spec.result.presentation = { tables: [{ name, mode: 'keyValue' }, { name: alias, mode: 'compact' }] };
  source.spec.visualModels = [
    { mode: 'viewComposer', source: { alias }, output: { alias: name, mode: 'keyValue', showOnly: false, columns: [{ field: 'Code' }] } },
    { mode: 'presentation', presentation: structuredClone(source.spec.result.presentation) }
  ];
  await withDesigner({ width: 1280, height: 900 }, 'en', async ({ page, seed }) => {
    const finalMode = page.locator('#cmdp-view-mode');
    const visualMode = page.locator('[data-visualization-field="mode"]');
    await seed(source, 'final-view');
    await finalMode.selectOption('table');
    const saved = await saveLookupTemplate(page);
    const { spec } = saved;
    assert.equal(spec.result.tables[0].mode || 'table', 'table');
    assert.deepEqual(spec.result.tables[1], sibling);
    for (const settings of [spec.result.presentation, spec.visualModels.find((item) => item.mode === 'presentation').presentation]) {
      assert.equal(settings.tables.find((item) => item.name === name).mode, 'table');
      assert.equal(settings.tables.find((item) => item.name === alias).mode, 'compact');
    }
    await seed(saved, 'visualization');
    assert.equal(await visualMode.inputValue(), 'table');
    await visualMode.selectOption('keyValue');
    const changed = await saveLookupTemplate(page);
    assert.equal(changed.spec.visualModels.find((item) => item.mode === 'viewComposer').output.mode, 'keyValue');
    await seed(changed, 'final-view');
    assert.equal(await finalMode.inputValue(), 'keyValue');
  }, { catalog: { limits: { includeAttributes: true }, classes: [
    { name: 'Asset', attributes: [{ name: 'Code', type: 'string' }] }
  ] } });
});

test('Designer lookup display survives saving during lazy attribute loading and restores on reopen', async () => {
  const source = template({ id: 1, parameterized: false });
  source.spec.result.tables[0].columns = ['Owner.Kind'];
  source.spec.result.tables[0].presentation = { lookupDisplay: { 'Owner.Kind': 'fullPath' } };
  const catalog = { classes: [{ name: 'Asset' }, { name: 'Person' }] };
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const attributes = {
    Asset: [{ name: 'Owner', type: 'reference', targetClass: 'Person' }],
    Person: async () => { await pending; return [{ name: 'Kind', type: 'lookup', lookupType: 'Kinds' }]; }
  };
  await withDesigner({ width: 1280, height: 900 }, 'en', async ({ page, seed }) => {
    let saved;
    try {
      const request = page.waitForRequest((req) => req.url().endsWith('/model/classes/Person/attributes'));
      await seed(source, 'visualization');
      await request;
      await page.locator('[data-visualization-lookups]').getByText('Loading fields...').waitFor();
      const title = page.locator('[data-visualization-field="title"]');
      await title.fill('People');
      await title.blur();
      saved = await saveLookupTemplate(page);
    } finally {
      release();
    }
    assert.equal(saved.spec.result.tables[0].title, 'People');
    assertLookupDisplay(saved.spec, { 'Owner.Kind': 'fullPath' });
    await seed(saved, 'visualization');
    const display = page.locator('[data-visualization-field="lookupDisplay"]');
    await assertVisible(display, page.viewportSize().width);
    assert.equal(await display.inputValue(), 'fullPath');
  }, { catalog, attributes });
});

test('Designer saved visualization passes the runtime cache proof for ordinary and paged tables', async () => {
  const metadata = (name) => ({ name, active: true, _can_read: true });
  const attributes = ['Code', 'Description'].map((name) => ({ ...metadata(name), type: 'string' }));
  const request = async (path) => {
    const data = path.includes('/attributes') ? attributes : path.includes('/classes/Asset') ? metadata('Asset') : [metadata('Asset')];
    return { ok: true, json: { data, meta: { total: data.length } } };
  };
  await withDesigner({ width: 1280, height: 900 }, 'ru', async ({ page, seed }) => {
    for (const mode of [undefined, 'all']) {
      const source = template({ id: 1, mode, parameterized: false });
      source.spec.steps[0].filters = [];
      source.spec.result.tables[0].columns = ['Code', 'Description'];
      await seed(source, 'visualization');
      await page.locator('[data-visualization-field="title"]').fill('Inventory');
      await page.locator('[data-visualization-field="title"]').blur();
      const saving = page.waitForResponse((response) => response.request().method() === 'PUT');
      await action(page, 'save-template').click();
      const { spec } = (await saving).request().postDataJSON();
      assert.equal(spec.result.tables[0].title, 'Inventory');
      assert.equal(spec.result.tables[0].presentation.largeTable?.mode, mode);
      for (const policy of ['permissionOnly', 'visibilityHash']) {
        const proof = await prepareReportClassAccess({ spec, request, mode: policy, params: {} });
        assert.equal(proof.ok, true, JSON.stringify({ reason: proof.reason, steps: spec.steps, result: spec.result }));
        assert.deepEqual(proof.dependencies.classes, ['Asset']);
      }
    }
  }, { catalog: { limits: { includeAttributes: true }, classes: [{ name: 'Asset', attributes }] } });
});

test('Designer explains unavailable subtable key hiding for single-column and paged tables', async () => {
  const viewport = { width: 390, height: 844 };
  await withDesigner(viewport, 'ru', async ({ page, seed }) => {
    for (const mode of [undefined, 'all']) {
      const source = template({ id: 1, mode, parameterized: false });
      const table = source.spec.result.tables[0];
      if (mode) table.columns = ['Code', 'Description'];
      Object.assign(table.presentation ||= {}, { splitSubtables: true, groupBy: 'Code' });
      await seed(source, 'visualization');
      const hide = page.locator('[data-visualization-field="hideGroupColumn"]');
      assert.equal(await hide.isDisabled(), true);
      const reason = page.locator('#cmdp-hide-group-reason');
      await assertVisible(reason, viewport.width);
      assert.match(await reason.innerText(), mode ? /Постраничный режим/ : /единственную колонку/);
    }
  });
});

test('Object group saves the changed Source rows while preserving Object matching', async () => {
  const source = template({ id: 1 });
  source.spec.steps.unshift({ type: 'selectCards', as: 'anchors', className: 'Asset', limit: 10 });
  source.spec.steps.push({ type: 'matchRows', purpose: 'objectMatching', as: 'matched',
    from: 'anchors', with: 'assets', rules: [{ left: { column: 'Code' }, right: { column: 'Code' }, operator: 'equals' }] });
  source.spec.result.tables.push({ name: 'matched', title: 'Matched', columns: ['Code'], published: true });
  await withDesigner({ width: 1280, height: 900 }, 'en', async ({ page, seed, calls }) => {
    await seed(source, 'object-group');
    await page.locator('[data-action="object-selection-expand"][data-object-selection-id="selection:assets"]').click();
    await page.locator('[data-object-selection-field="from"]').selectOption('anchors');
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
    await section(page, 'extraction').click();
    reply({ success: true, result: { tables: [{ ...table, rows: [{ Code: 'ASSET-1' }] }] } });
    await action(page, 'extract-template').click();
    await assertVisible(page.getByRole('cell', { name: 'ASSET-1' }), viewport.width);
    const spec = calls.at(-1).body.template.spec;
    assert.equal(spec.steps[0].filters[0].caseSensitive, true);
    assert.equal(spec.visualModels[0].selections[0].scopeRules[0].caseSensitive, true);

    await section(page, 'object-group').click();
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

const groupCatalog = { limits: { includeAttributes: true }, classes: [
  { name: 'Group', attributes: [{ name: 'Code', type: 'string' }] }
] };
const groupTable = { name: 'groups', title: 'Groups', columns: ['Code'] };
const groupTemplate = { id: 1, active: true, code: 'group-report', description: 'Group report', spec: {
  version: 1,
  params: { is: { type: 'string', default: 'Old' } },
  steps: [{ type: 'selectCards', className: 'Group', as: groupTable.name,
    filters: [{ path: 'Code', op: 'equals', valueExpression: '${param.is}' }] }],
  result: { tables: [groupTable] }
} };
const groupPreview = (Code) => ({ success: true, result: { tables: [{ ...groupTable, rows: [{ Code }] }] } });

test('Designer shares Run parameters with Extraction and resets to the current schema default', async () => {
  const viewport = { width: 1280, height: 900 };
  await withDesigner(viewport, 'en', async ({ page, seed, calls, reply }) => {
    await seed(groupTemplate, 'run');
    const field = page.locator('[data-run-param-field="is"]');
    const details = page.locator('details#cmdp-extraction-params');
    const extractionField = details.locator('[data-run-param-field="is"]');
    const row = page.getByRole('cell', { name: 'Directum RX', exact: true });
    const previews = () => calls.filter(({ pathname }) => pathname === api + '/draft/preview');

    assert.equal(await field.inputValue(), 'Old');
    await field.fill('Directum RX');
    reply(groupPreview('Directum RX'));
    await action(page, 'visualize-editor').click();
    await assertVisible(row, viewport.width);
    const run = previews()[0].body;
    assert.deepEqual(run.params, { is: 'Directum RX' });
    assert.deepEqual(run.template.spec.steps[0], groupTemplate.spec.steps[0]);
    assert.equal(run.template.spec.params.is.default, 'Old');
    assert.equal(await field.inputValue(), 'Directum RX');

    await section(page, 'extraction').click();
    await details.locator('summary').click();
    await assertVisible(extractionField, viewport.width);
    assert.equal(await extractionField.inputValue(), 'Directum RX');
    await action(page, 'extract-template').click();
    await assertVisible(row, viewport.width);
    assert.equal(previews().length, 2);
    const extraction = previews()[1].body;
    assert.deepEqual(extraction.params, run.params);
    assert.deepEqual(extraction.template.spec.steps[0].filters, run.template.spec.steps[0].filters);
    assert.equal(extraction.template.spec.params.is.default, 'Old');

    await extractionField.fill('Changed');
    await assertVisible(page.locator('[data-extraction-state="stale"]'), viewport.width);
    assert.equal(await row.count(), 0);
    await section(page, 'run').click();
    assert.equal(await field.inputValue(), 'Changed');
    assert.equal(await row.count(), 0, 'Run must not show the previous result for changed parameters');
    await action(page, 'reset-run-params').click();
    assert.equal(await field.inputValue(), 'Old');

    await section(page, 'params').click();
    const param = page.locator('[data-param-row]').filter({ has: page.locator('[data-param-field="name"][value="is"]') });
    await param.locator('[data-param-field="default"]').fill('Revised');
    await section(page, 'extraction').click();
    if (!await extractionField.isVisible()) await details.locator('summary').click();
    assert.equal(await extractionField.inputValue(), 'Revised');
    await extractionField.fill('Override');
    await action(details, 'reset-run-params').click();
    assert.equal(await extractionField.inputValue(), 'Revised');
    reply(groupPreview('Revised'));
    await action(page, 'extract-template').click();
    await assertVisible(page.getByRole('cell', { name: 'Revised', exact: true }), viewport.width);
    assert.deepEqual(previews()[2].body.params, { is: 'Revised' });
    assert.equal(previews()[2].body.template.spec.params.is.default, 'Revised');
  }, { catalog: groupCatalog });
});

test('Mobile Extraction shows condition evidence, preserves typed inputs and resets an example-only field', async () => {
  const viewport = { width: 390, height: 844 };
  await withDesigner(viewport, 'ru', async ({ page, seed, calls, reply }) => {
    const source = structuredClone(groupTemplate);
    source.spec.params = { is: { type: 'string', example: 'Example' }, enabled: { type: 'boolean', default: true },
      limit: { type: 'integer', default: 1 } };
    await seed(source, 'extraction');
    const panel = page.locator('#cmdp-extraction-params');
    await panel.locator('summary').click();
    const input = (name) => panel.locator('[data-run-param-field="' + name + '"]');
    await assertVisible(input('is'), viewport.width);
    await action(panel, 'reset-run-params').click();
    assert.equal(await input('is').inputValue(), '');
    await input('enabled').selectOption('false');
    await input('limit').fill('0');
    await input('is').fill('Directum RX');
    const params = { is: 'Directum RX', enabled: false, limit: 0 };
    const response = groupPreview(params.is);
    response.params = params;
    response.result.trace = [{ as: 'groups', type: 'selectCards', sourceRead: {
      mode: 'broad', upstreamCount: 3, localCount: 1,
      filters: [{ conditionIndex: 1, parameterName: 'is', field: 'Code', operator: 'equals', caseSensitive: false,
        origin: 'input', execution: 'local', evaluated: 3, matched: 1, showInput: true }]
    } }];
    reply(response);
    await action(page, 'extract-template').click();
    const evidence = page.locator('[data-extraction-conditions]');
    await evidence.locator('summary').click();
    assert.match(await evidence.innerText(), /Code .*\$\{param\.is\}/);
    assert.match(await evidence.innerText(), /Directum RX/);
    assert.match(await evidence.innerText(), /Введено пользователем/);
    assert.match(await evidence.innerText(), /3 \/ 1/);
    await assertVisible(evidence, viewport.width);
    const sent = calls.find(({ pathname }) => pathname.endsWith('/draft/preview')).body;
    assert.deepEqual(sent.params, params);
    assert.deepEqual(sent.parameterOverrides.sort(), ['enabled', 'is', 'limit']);
    await section(page, 'run').click();
    await action(page, 'visualize-editor').click();
    await assertVisible(page.getByRole('cell', { name: params.is, exact: true }), viewport.width);
    assert.deepEqual(calls.filter(({ pathname }) => pathname.endsWith('/draft/preview'))[1].body.params, params);
  }, { catalog: groupCatalog });
});

test('Missing required numbers allow navigation but still block execution, and late refresh cannot replace new inputs', async () => {
  const viewport = { width: 1280, height: 900 };
  await withDesigner(viewport, 'en', async ({ page, seed, calls }) => {
    const source = structuredClone(groupTemplate);
    source.spec.params.count = { type: 'integer', required: true };
    await seed(source, 'extraction');
    await action(page, 'extract-template').click();
    assert.equal(calls.some(({ pathname }) => pathname.endsWith('/draft/preview')), false);
    await section(page, 'run').click();
    const count = page.locator('[data-run-param-field="count"]');
    await assertVisible(count, viewport.width);
    await count.fill('1');
    const url = origin + api + '/templates/group-report/run**';
    const gate = Promise.withResolvers();
    await page.route(url, async (route) => {
      await gate.promise;
      await route.fulfill({ json: groupPreview('Old') });
    });
    try {
      const pending = page.waitForRequest(url);
      await action(page, 'force-refresh-editor').click();
      assert.deepEqual((await pending).postDataJSON().params, { is: 'Old', count: 1 });
      await page.locator('[data-run-param-field="is"]').fill('Directum RX');
      const response = page.waitForResponse(url);
      gate.resolve();
      await (await response).finished();
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await page.getByRole('cell', { name: 'Old', exact: true }).count(), 0);
      assert.equal(await page.locator('[data-run-param-field="is"]').inputValue(), 'Directum RX');
    } finally {
      gate.resolve();
    }
  }, { catalog: groupCatalog });
});

test('Designer ignores a delayed Extraction response after a parameter edit', async () => {
  const viewport = { width: 1280, height: 900 };
  await withDesigner(viewport, 'en', async ({ page, seed, reply }) => {
    await seed(groupTemplate, 'extraction');
    const details = page.locator('details#cmdp-extraction-params');
    const field = details.locator('[data-run-param-field="is"]');
    const stale = page.locator('[data-extraction-state="stale"]');
    const preview = origin + api + '/draft/preview**';
    const gate = Promise.withResolvers();
    await page.route(preview, async (route) => {
      await gate.promise;
      await route.fallback();
    }, { times: 1 });
    await details.locator('summary').click();
    reply(groupPreview('Old'));
    try {
      const pending = page.waitForRequest(preview);
      await action(page, 'extract-template').click();
      assert.deepEqual((await pending).postDataJSON().params, { is: 'Old' });
      await field.fill('Directum RX');
      await assertVisible(stale, viewport.width);
      const response = page.waitForResponse(preview);
      gate.resolve();
      await (await response).finished();
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await assertVisible(stale, viewport.width);
      assert.equal(await page.getByRole('cell', { name: 'Old', exact: true }).count(), 0);
      assert.equal(await field.inputValue(), 'Directum RX');
      assert.equal(await action(page, 'extract-template').isEnabled(), true);
    } finally {
      gate.resolve();
    }
  }, { catalog: groupCatalog });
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

test('Manual match and relation result titles reach extraction and Save without changing aliases', async () => {
  const viewport = { width: 1280, height: 900 };
  const relation = { id: 'relation:room_graph', type: 'relation', from: 'assets', as: 'room_graph',
    domain: 'AssetRoom', targetClass: 'Room', direction: 'source' };
  const match = { id: 'match:room_join', type: 'match', from: relation.as, with: 'targets', as: 'room_join',
    rules: [{ action: 'include', operator: 'equals', leftColumn: 'Code', rightColumn: 'Code' }] };
  const selections = [
    { alias: 'assets', name: 'Source assets', className: 'Asset' },
    { alias: 'targets', name: 'Target rooms', className: 'Room' }
  ];
  const source = { id: 1, active: true, code: 'manual-flow-titles', spec: {
    version: 1,
    visualModels: [{ mode: 'objectGroup', selections }, {
      mode: 'objectMatching', selections, operations: [relation, match], output: { alias: match.as },
      outputs: [{ alias: relation.as, label: 'Previously named rooms' }, { alias: match.as, label: 'Final result' }]
    }],
    steps: [
      ...selections.map(({ alias: as, className }) => ({ type: 'selectCards', as, className })),
      { type: 'expandRelations', purpose: 'objectMatching', from: relation.from, as: relation.as,
        domain: relation.domain, targetClass: relation.targetClass, direction: relation.direction },
      { type: 'matchRows', purpose: 'objectMatching', from: match.from, with: match.with, as: match.as,
        rules: [{ action: 'include', operator: 'equals', left: { column: 'Code' }, right: { column: 'Code' } }] }
    ],
    result: { tables: [{ name: match.as, columns: ['Code'] }] }
  } };
  const catalog = {
    classes: ['Asset', 'Room'].map((name) => ({ name, attributes: [{ name: 'Code', type: 'string' }] })),
    domains: [{ name: relation.domain, source: 'Asset', destination: 'Room' }], limits: { includeAttributes: true }
  };
  const edits = [
    { operation: relation, aliasField: 'data-relation-operation-field', title: 'Связанные комнаты' },
    { operation: match, aliasField: 'data-matching-block-field', title: 'Matched room inventory' }
  ];

  await withDesigner(viewport, 'en', async ({ page, seed, calls }) => {
    const openHeader = async ({ operation, aliasField }) => {
      const card = page.locator(`[data-flow-operation="${operation.type}"]`);
      if (!await card.isVisible()) {
        await page.locator(`[data-action="relation-operation-expand"][data-relation-operation-id="${operation.id}"]`).click();
      }
      const header = card.locator('.section-title-row [data-flow-result-name]');
      await assertVisible(header, viewport.width);
      const aliasInput = card.locator(`[${aliasField}="as"]`);
      assert.equal(await aliasInput.getAttribute('type'), 'hidden');
      assert.equal(await aliasInput.inputValue(), operation.as);
      return header;
    };
    const assertPreviewOptions = async () => {
      await section(page, 'extraction').click();
      const preview = page.locator('#cmdp-extraction-source');
      await assertVisible(preview, viewport.width);
      for (const { operation, title } of edits) {
        await preview.selectOption({ label: title });
        assert.equal(await preview.inputValue(), operation.as);
        assert.equal(await preview.locator('option:checked').innerText(), title);
      }
    };

    const withoutOperations = { ...source, spec: { ...source.spec, visualModels: source.spec.visualModels.slice(0, 1), steps: source.spec.steps.slice(0, 2) } };
    await seed(withoutOperations, 'relations');
    await action(page, 'add-relation-operation').click();
    assert.equal(await page.locator('[data-flow-result-name]').inputValue(), 'Related objects 1');
    await seed(withoutOperations, 'relations');
    await action(page, 'add-matching-block').click();
    assert.equal(await page.locator('[data-flow-result-name]').inputValue(), 'Matching block 1');

    await seed(source, 'relations');
    assert.equal(await (await openHeader(edits[0])).inputValue(), 'Previously named rooms');
    assert.equal(await (await openHeader(edits[1])).inputValue(), match.as);
    for (const edit of edits) await (await openHeader(edit)).fill(edit.title);
    assert.equal(await page.locator('[data-flow-operation-summary] strong').innerText(), edits[0].title);
    assert.equal(await page.locator('[data-matching-block-field="from"] option:checked').innerText(), edits[0].title);
    await assertPreviewOptions();
    assert.deepEqual(calls, [], 'editing and navigation only change the local draft');
    await section(page, 'final-view').click();
    assert.equal(await page.locator('#cmdp-view-source option:checked').innerText(), edits[1].title);

    const saving = page.waitForResponse((response) => response.request().method() === 'PUT' &&
      new URL(response.url()).pathname === api + '/templates/' + source.code);
    await action(page, 'save-template').click();
    const response = await saving;
    assert.equal(response.status(), 200);
    const { template: saved } = await response.json();
    const savedOperations = saved.spec.visualModels.find(({ mode }) => mode === 'objectMatching').operations;
    assert.deepEqual(savedOperations.map(({ as, from, with: right }) => [as, from, right]), [
      [relation.as, relation.from, undefined], [match.as, match.from, match.with]
    ]);
    assert.deepEqual(saved.spec.steps.filter(({ type }) => type !== 'selectCards').map(({ type, as, from, with: right }) => [type, as, from, right]), [
      ['expandRelations', relation.as, relation.from, undefined], ['matchRows', match.as, match.from, match.with]
    ]);
    await seed(saved, 'relations');
    for (const edit of edits) assert.equal(await (await openHeader(edit)).inputValue(), edit.title);
    await assertPreviewOptions();
    await section(page, 'relations').click();
    await (await openHeader(edits[1])).fill('');
    await section(page, 'extraction').click();
    const preview = page.locator('#cmdp-extraction-source');
    await preview.selectOption({ label: 'Matching block 1' });
    assert.equal(await preview.inputValue(), edits[1].operation.as);
  }, { catalog });
});

for (const [locale, viewport, label, example, meanings] of [
  ['en', { width: 1280, height: 900 }, 'Direction', /System\s*→\s*Group/, [
    /(?:both|either) endpoint/i, /CMDBuild.*\bdirect\b.*starting card/i,
    /CMDBuild.*\binverse\b.*starting card/i, /starting card.*source side.*domain/i,
    /starting card.*destination side.*domain/i
  ]],
  ['ru', { width: 390, height: 844 }, 'Направление', /Система\s*→\s*Группа/, [
    /в обе стороны|на любом конце/i, /CMDBuild.*прям.*исходной карточки/i,
    /CMDBuild.*обрат.*исходной карточки/i, /исходная карточка.*начальн.*сторон.*домена/i,
    /исходная карточка.*конечн.*сторон.*домена/i
  ]]
]) {
  test(`Related objects Direction help is accessible and preserves the selected value (${locale})`, async () => {
    const directions = ['both', 'direct', 'inverse', 'source', 'destination'];
    const selections = [{ alias: 'systems', name: 'Systems', className: 'System' }];
    const operations = ['system_groups', 'other_groups'].map((as) => ({
      id: 'relation:' + as, type: 'relation', from: 'systems', as,
      domain: 'SystemGroup', targetClass: 'Group', direction: 'source'
    }));
    const source = { id: 1, active: true, code: 'relation-direction-help', spec: {
      version: 1,
      visualModels: [{ mode: 'objectGroup', selections }, {
        mode: 'objectMatching', selections, operations, output: { alias: operations[1].as }
      }],
      steps: [{ type: 'selectCards', as: 'systems', className: 'System' },
        ...operations.map(({ from, as, domain, targetClass, direction }) => ({
          type: 'expandRelations', purpose: 'objectMatching', from, as, domain, targetClass, direction
        }))],
      result: { tables: [{ name: operations[1].as, columns: ['Code'] }] }
    } };
    const catalog = {
      classes: ['System', 'Group'].map((name) => ({ name, attributes: [{ name: 'Code', type: 'string' }] })),
      domains: [{ name: 'SystemGroup', source: 'System', destination: 'Group' }], limits: { includeAttributes: true }
    };

    await withDesigner(viewport, locale, async ({ page, seed }) => {
      const openDirection = async (index) => {
        const card = page.locator(`[data-flow-operation="relation"][data-flow-operation-index="${index}"]`);
        if (!await card.isVisible()) {
          await page.locator(`[data-action="relation-operation-expand"][data-relation-operation-id="${operations[index].id}"]`).click();
        }
        const id = `cmdp-relation-direction-${index}`;
        const field = card.getByRole('combobox', { name: label, exact: true });
        await assertVisible(field, viewport.width);
        assert.equal(await field.getAttribute('id'), id);
        assert.equal(await page.locator(`#${id}`).count(), 1);
        assert.deepEqual(await field.locator('option').evaluateAll((options) => options.map((option) => option.value)), directions);
        const help = card.locator('[data-positioned-field-help]').getByRole('button', {
          name: locale === 'en' ? `Field help: ${label}` : `Справка по полю: ${label}`, exact: true
        });
        const tooltipId = await help.getAttribute('aria-describedby');
        assert.ok(tooltipId);
        assert.ok((await field.getAttribute('aria-describedby'))?.split(/\s+/).includes(tooltipId));
        assert.equal(await page.locator(`[id="${tooltipId}"]`).count(), 1);
        const tooltip = card.locator(`[id="${tooltipId}"][role="tooltip"]`);
        assert.equal(await tooltip.count(), 1);
        return { field, help, tooltip, tooltipId };
      };

      await seed(source, 'relations');
      const { field, help, tooltip, tooltipId } = await openDirection(0);
      await field.selectOption('direct');
      await page.mouse.move(0, 0);
      await field.focus();
      assert.equal(await tooltip.isVisible(), false);
      const helpFollowsField = await field.evaluate((select, id) =>
        Boolean(select.compareDocumentPosition(document.getElementById(id)) & Node.DOCUMENT_POSITION_FOLLOWING), tooltipId);
      await page.keyboard.press(helpFollowsField ? 'Tab' : 'Shift+Tab');
      assert.equal(await help.evaluate((button) => document.activeElement === button), true);
      await assertVisible(tooltip, viewport.width);
      const box = await tooltip.boundingBox();
      assert.ok(box && box.y >= 0 && box.y + box.height <= viewport.height + 1, JSON.stringify({ box, viewport }));
      const copy = (await tooltip.innerText()).replace(/\s+/g, ' ').trim();
      const entries = [...copy.matchAll(/\b(both|direct|inverse|source|destination):/g)];
      assert.deepEqual(entries.map((entry) => entry[1]), directions);
      const exampleIndex = copy.search(example);
      assert.ok(exampleIndex > entries.at(-1).index, 'localized example follows the definitions');
      assert.match(copy.slice(exampleIndex), locale === 'en'
        ? /from a system to its groups[^.]*\bsource\b.*from a group to its systems[^.]*\bdestination\b/i
        : /от системы к группам[^.]*\bsource\b.*от группы к системам[^.]*\bdestination\b/i);
      entries.forEach((entry, index) => {
        const definition = copy.slice(entry.index + entry[0].length, entries[index + 1]?.index ?? exampleIndex);
        assert.match(definition, meanings[index], `${entry[1]} has a localized explanation`);
      });
      await page.keyboard.press('Escape');
      await tooltip.waitFor({ state: 'hidden' });
      assert.equal(await help.evaluate((button) => document.activeElement === button), true);
      assert.equal(await field.inputValue(), 'direct');

      const second = await openDirection(1);
      assert.notEqual(second.tooltipId, tooltipId);
      assert.equal(await second.field.inputValue(), 'source');
      assert.equal(await (await openDirection(0)).field.inputValue(), 'direct');

      const saving = page.waitForResponse((response) => response.request().method() === 'PUT' &&
        new URL(response.url()).pathname === api + '/templates/' + source.code);
      await action(page, 'save-template').click();
      const response = await saving;
      assert.equal(response.status(), 200);
      const { template: saved } = await response.json();
      await seed(saved, 'relations');
      assert.equal(await (await openDirection(0)).field.inputValue(), 'direct');
    }, { catalog });
  });
}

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
    assert.equal(await rule.inputValue(), projection);
    await action(picker, 'catalog-field-picker-toggle').click();
    await picker.locator('[data-catalog-field-picker-scope="related"]').click();
    await picker.getByRole('searchbox').fill('Site tag');
    const pathOption = (value) => picker.locator(`[role="option"][data-catalog-field-picker-value="${value}"]`);
    await assertVisible(pathOption('Hub.Tag'), 1280);
    const sourcePath = pathOption(projection);
    await assertVisible(sourcePath, 1280);
    await sourcePath.click();
    assert.equal(await rule.inputValue(), projection, 'the original card path remains distinct from the current card path');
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
      '/domains/AssetRoom': domains[0],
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

test('Matching a NAT relation separates direct, source and related picker fields', async () => {
  const viewport = { width: 1280, height: 900 };
  const relation = { id: 'relation:natRules', type: 'relation', as: 'natRules', from: 'gateways',
    domain: 'GatewayNat', targetClass: 'NatRule', direction: 'source', sourcePrefix: 'Gateway_' };
  const match = { id: 'match:natMatches', type: 'match', as: 'natMatches', from: relation.as, with: 'endpoints',
    rules: [{ action: 'include', operator: 'equals', leftColumn: 'Address', rightColumn: 'Address' }] };
  const union = { id: 'set:natRoles', type: 'union', as: 'natRoles', from: relation.as, with: relation.as,
    on: [{ left: 'SourceId', right: 'SourceId' }, { left: 'RelatedId', right: 'RelatedId' }] };
  const selections = [
    { alias: 'gateways', name: 'Gateways', className: 'Gateway' },
    { alias: 'endpoints', name: 'Endpoints', className: 'Endpoint' }
  ];
  const source = { id: 1, active: true, code: 'nat-matching-scopes', spec: {
    version: 1,
    visualModels: [{ mode: 'objectGroup', selections }, {
      mode: 'objectMatching', selections, operations: [relation, match, union], output: { alias: union.as }
    }],
    steps: [
      ...selections.map(({ alias: as, className }) => ({ type: 'selectCards', as, className })),
      { ...relation, type: 'expandRelations', purpose: 'objectMatching' },
      { ...match, type: 'matchRows', purpose: 'objectMatching',
        rules: [{ operator: 'equals', left: { column: 'Address' }, right: { column: 'Address' } }] },
      { ...union, type: 'unionRows' }
    ],
    result: { tables: [{ name: union.as, columns: [] }] }
  } };
  const address = (description) => ({ name: 'Address', type: 'ipAddress', description });
  const catalog = {
    classes: [
      { name: 'Gateway', attributes: [address('Gateway address')] },
      { name: 'NatRule', attributes: [address('Translated address'), { name: 'Pool', type: 'reference', targetClass: 'AddressPool' }] },
      { name: 'Endpoint', attributes: [address('Endpoint address')] },
      { name: 'AddressPool', attributes: [] }
    ],
    domains: [{ name: relation.domain, source: 'Gateway', destination: 'NatRule' }],
    limits: { includeAttributes: true }, warnings: { attributeErrors: [{ className: 'AddressPool' }] }
  };
  await withDesigner(viewport, 'en', async ({ page, seed, calls }) => {
    await seed(source, 'relations');
    await page.locator(`[data-action="relation-operation-expand"][data-relation-operation-id="${match.id}"]`).click();
    const field = page.locator('[data-matching-rule-field="leftColumn"]');
    const picker = field.locator('..');
    const search = picker.getByRole('searchbox');
    const scope = (value) => picker.locator(`[data-catalog-field-picker-scope="${value}"]`);
    const option = (value) => picker.getByRole('option').and(picker.locator(`[data-catalog-field-picker-value="${value}"]`));
    await action(picker, 'catalog-field-picker-toggle').click();
    for (const value of ['direct', 'source', 'related']) await assertVisible(scope(value), viewport.width);

    const direct = option('Address');
    const fromGateway = option('Gateway_Address');
    const related = option('Pool.Address');
    assert.equal(await search.inputValue(), '');
    await assertVisible(direct.getByText('Translated address', { exact: true }), viewport.width);
    assert.equal(await fromGateway.count(), 0);
    assert.equal(await related.count(), 0);

    await search.fill('Address');
    await scope('source').click();
    assert.equal(await search.inputValue(), 'Address');
    await assertVisible(fromGateway.getByText(/Gateway address/), viewport.width);
    assert.equal(await direct.count(), 0);
    assert.equal(await related.count(), 0);
    assert.deepEqual(calls, [], 'direct and source fields must not fetch related metadata');

    await scope('related').click();
    assert.equal(await search.inputValue(), 'Address');
    await search.fill('Pool.Address');
    await assertVisible(related.getByText(/Pool address/), viewport.width);
    assert.equal(await direct.count(), 0);
    assert.equal(await fromGateway.count(), 0);
    assert.ok(calls.some(({ pathname }) => pathname === api + '/model/classes/AddressPool/attributes'));
    assert.equal(await field.inputValue(), 'Address', 'switching scopes alone does not change the rule');
    await related.click();
    assert.equal(await field.inputValue(), 'Pool.Address');
    await assertVisible(picker.locator('[data-matching-picker-detail]').filter({ hasText: 'Pool.Address' }), viewport.width);

    await page.locator('[data-matching-block-field="from"]').selectOption('gateways');
    await action(picker, 'catalog-field-picker-toggle').click();
    await scope('source').waitFor({ state: 'hidden' });
    await scope('direct').click();
    await search.fill('Address');
    await assertVisible(direct.getByText('Gateway address', { exact: true }), viewport.width);
    assert.equal(await related.count(), 0);

    await seed(source, 'relations');
    await page.locator(`[data-action="relation-operation-expand"][data-relation-operation-id="${union.id}"]`).click();
    const unionRows = page.locator('[data-flow-operation="union"] [data-set-operation-key]');
    for (const [index, value, label] of [
      [0, 'SourceId', 'Gateways \u2192 Card ID'], [1, 'RelatedId', 'NatRule \u2192 Related card ID']
    ]) {
      const key = unionRows.nth(index).locator('[data-set-operation-key-field="left"]');
      const keyPicker = key.locator('..');
      const toggle = action(keyPicker, 'catalog-field-picker-toggle');
      await assertVisible(toggle.filter({ hasText: label }), viewport.width);
      await toggle.click();
      const choice = keyPicker.locator(`[role="option"][data-catalog-field-picker-value="${value}"]`);
      await assertVisible(choice.getByText(label, { exact: true }), viewport.width);
      await choice.click();
      assert.equal(await key.inputValue(), value);
    }
  }, { catalog, attributes: { AddressPool: [address('Pool address')] } });
});

test('Set keys wait for operand attributes and expose saved projection aliases with accessible sides', async () => {
  const viewport = { width: 1280, height: 900 };
  const selections = [
    { alias: 'keyLeft', name: 'Incoming', className: 'Asset' },
    { alias: 'keyRight', name: 'Existing', className: 'Target' }
  ];
  const operation = { id: 'set:different', type: 'difference', as: 'different', from: 'keyLeft', with: 'keyRight',
    on: [{ left: 'CheckedCode', right: 'Code' }] };
  const projected = { path: 'Owner.Code', as: 'OwnerCode' };
  const source = { id: 1, active: true, code: 'operand-key-metadata', spec: {
    version: 1,
    visualModels: [{ mode: 'objectGroup', selections }, { mode: 'objectMatching', selections, operations: [operation] }],
    steps: [
      { type: 'selectCards', as: 'keyLeft', className: 'Asset', columns: [projected] },
      { type: 'selectCards', as: 'keyRight', className: 'Target' },
      { ...operation, type: 'differenceRows', purpose: 'objectMatching' }
    ],
    result: { tables: [{ name: operation.as, columns: [] }] }
  } };
  const catalog = {
    classes: [{ name: 'Asset', attributes: [] }, { name: 'Target', attributes: [] }, { name: 'Owner', attributes: [] }],
    limits: { includeAttributes: true },
    warnings: { attributeErrors: [{ className: 'Asset' }, { className: 'Owner' }] }
  };
  let release;
  const attributes = new Promise((resolve) => { release = () => resolve([{ name: 'CheckedCode', description: 'Checked code' }]); });
  await withDesigner(viewport, 'en', async ({ page, seed, calls }) => {
    try {
      await seed(source, 'relations');
      const card = page.locator('[data-flow-operation="difference"]');
      if (!await card.isVisible()) {
        await page.locator('[data-action="relation-operation-expand"][data-relation-operation-id="set:different"]').click();
      }
      const left = card.getByRole('button', { name: /^Left column / });
      const right = card.getByRole('button', { name: /^Right column Existing/ });
      await assertVisible(left.filter({ hasText: /Loading/ }), viewport.width);
      assert.equal(await left.getAttribute('aria-invalid'), null);
      await assertVisible(right, viewport.width);
      release();
      await assertVisible(left.filter({ hasText: /Checked code/ }), viewport.width);
      await left.click();
      const search = card.getByRole('searchbox');
      await search.fill('OwnerCode');
      const savedProjection = card.getByRole('option').and(card.locator('[data-catalog-field-picker-value="OwnerCode"]'));
      await assertVisible(savedProjection, viewport.width);
      const choices = card.locator('[role="option"][data-catalog-field-picker-value]');
      assert.deepEqual(await choices.evaluateAll((options) => options.map((option) => option.dataset.catalogFieldPickerValue)),
        [projected.as], 'saved projection is exposed by its output alias, not its source path');
      await savedProjection.click();
      assert.equal(await card.locator('[data-set-operation-key-field="left"]').inputValue(), 'OwnerCode');
      assert.deepEqual(calls.map(({ pathname }) => pathname), [api + '/model/classes/Asset/attributes']);
      await assertVisible(left.filter({ hasText: /OwnerCode/ }), viewport.width);
      const save = page.waitForRequest((request) =>
        request.method() === 'PUT' && new URL(request.url()).pathname === api + '/templates/' + source.code);
      await action(page, 'save-template').click();
      const steps = (await save).postDataJSON().spec.steps;
      assert.ok(steps.find(({ as }) => as === 'keyLeft').columns.some(({ as, path }) => as === projected.as && path === projected.path));
      assert.equal(steps.find(({ as }) => as === operation.as).on[0].left, projected.as);
    } finally {
      release();
    }
  }, { catalog, attributes: { Asset: () => attributes } });
});

for (const outcome of ['common', 'missing', 'away', 'switched']) {
  test(`Saved union key waits for the other branch metadata: ${outcome}`, async () => {
    const selections = ['left', 'right', 'other', 'unrelated'].map((alias) => ({
      alias, name: alias, className: `Key_${alias}`
    }));
    const first = { id: 'set:merged', type: 'union', as: 'merged', from: 'left', with: 'right',
      on: [{ left: 'Code', right: 'Code' }] };
    const next = { id: 'set:remaining', type: 'difference', as: 'remaining', from: 'merged', with: 'other',
      on: [{ left: 'NatKey', right: 'NatKey' }] };
    const source = { id: 1, code: 'saved-union-key', active: true, spec: {
      version: 1, execution: { requireSourceRestriction: false },
      visualModels: [{ mode: 'objectGroup', selections }, { mode: 'objectMatching', selections, operations: [first, next] }],
      steps: [
        ...selections.map(({ alias: as, className }) => ({ type: 'selectCards', as, className })),
        { ...first, type: 'unionRows', purpose: 'objectMatching' },
        { ...next, type: 'differenceRows', purpose: 'objectMatching' }
      ],
      result: { tables: [{ name: next.as, columns: [] }] }
    } };
    const key = { name: 'NatKey', type: 'string', description: 'NAT key' };
    const catalog = {
      classes: selections.map(({ className }) => ({ name: className,
        attributes: ['Key_right', 'Key_unrelated'].includes(className) ? [] : [key] })),
      limits: { includeAttributes: true },
      warnings: { attributeErrors: [{ className: 'Key_right' }, { className: 'Key_unrelated' }] }
    };
    let release;
    const attributes = new Promise((resolve) => { release = () => resolve(outcome === 'missing' ? [] : [key]); });
    await withDesigner({ width: 1280, height: 900 }, 'en', async ({ page, seed, calls }) => {
      try {
        await seed(source, 'relations');
        assert.deepEqual(calls, [], 'opening the first operation needs no additional metadata for Code');
        await page.locator('[data-action="relation-operation-expand"][data-relation-operation-id="set:remaining"]').click();
        const card = page.locator('[data-set-operation-id="set:remaining"]');
        const picker = card.getByRole('button', { name: /^Left column / });
        await picker.filter({ hasText: 'Loading' }).waitFor();
        assert.equal(await picker.getAttribute('aria-busy'), 'true');
        assert.equal(await picker.getAttribute('aria-invalid'), null);
        await card.locator('[data-flow-result-name]').fill('Updated union result');
        const notice = page.locator('#cmdp-manual-draft-error');
        await notice.filter({ hasText: /Loading key columns/ }).waitFor();
        assert.equal(await action(page, 'save-template').isDisabled(), true);
        const response = page.waitForResponse((value) => new URL(value.url()).pathname.endsWith('/Key_right/attributes'));
        if (outcome === 'switched') {
          const replacement = { id: 2, code: 'other-template', active: true,
            spec: { version: 1, steps: source.spec.steps.slice(0, 1), result: { tables: [] } } };
          await page.evaluate(([value, config, catalog]) => window.seedDesigner(value, 'template', false, config, catalog),
            [replacement, defaultRuntimeConfig(), catalog]);
        } else if (outcome === 'away') {
          await section(page, 'template').click();
        }
        release();
        await response;
        await page.waitForFunction(() => window.hasDesignerAttributes('Key_right'));
        if (outcome === 'switched') {
          assert.equal(await page.locator('#cmdp-code').inputValue(), 'other-template');
          assert.equal(await notice.isVisible(), false);
          assert.equal(await page.locator('[data-authoring-unsaved]').isVisible(), false);
        } else if (outcome === 'missing') {
          await notice.filter({ hasText: /not supplied by every branch/ }).waitFor();
          assert.equal(await action(page, 'save-template').isDisabled(), true);
        } else {
          if (outcome === 'away') {
            assert.equal(await action(page, 'save-template').isDisabled(), true, 'do not recompile outside Relations');
            await section(page, 'relations').click();
          }
          await notice.waitFor({ state: 'hidden' });
          assert.equal(await action(page, 'save-template').isEnabled(), true);
          assert.equal(await picker.getAttribute('aria-busy'), null);
          assert.equal(await card.locator('[data-set-operation-key-field="left"]').inputValue(), 'NatKey');
        }
        assert.deepEqual(calls.map(({ method, pathname }) => [method, pathname]), [
          ['GET', api + '/model/classes/Key_right/attributes']
        ], 'only the missing operand is loaded; no write occurs');
      } finally {
        release();
      }
    }, { catalog, attributes: { Key_right: () => attributes } });
  });
}

test('NAT union keys show the owning selection without changing execution aliases or loading the graph', async () => {
  const viewport = { width: 1280, height: 900 };
  const branches = [
    { raw: 'inbound_raw', nat: 'nat_a', matched: 'match_a', prefix: 'Selection2.', owner: 'Inbound NAT inventory', title: 'Matched inbound' },
    { raw: 'outbound_raw', nat: 'nat_b', matched: 'match_b', prefix: 'Selection4.', owner: 'Outbound NAT inventory', title: 'Matched outbound' }
  ];
  const on = [{ left: branches[0].prefix + '_id', right: branches[1].prefix + '_id' }, { left: '_id', right: '_id' }];
  const union = { id: 'set:nat_union', type: 'union', as: 'nat_union', from: branches[0].matched, with: branches[1].matched, on };
  const selections = branches.flatMap(({ raw, nat, owner }, index) => [
    { alias: raw, name: index ? 'Raw outbound' : 'Raw inbound', className: 'Endpoint' },
    { alias: nat, name: owner, className: 'NatRule' }
  ]);
  const matches = branches.map(({ raw, nat, matched, prefix }) => ({
    id: 'match:' + matched, type: 'match', as: matched, from: raw, with: nat, rightPrefix: prefix,
    rules: [{ action: 'include', operator: 'equals', leftColumn: 'Code', rightColumn: 'Code' }]
  }));
  const source = { id: 1, active: true, code: 'nat-union-keys', spec: {
    version: 1,
    visualModels: [{ mode: 'objectGroup', selections }, {
      mode: 'objectMatching', selections, operations: [...matches, union], output: { alias: union.as },
      outputs: branches.map(({ matched, title }) => ({ alias: matched, label: title }))
    }],
    steps: [
      ...selections.map(({ alias: as, className }) => ({ type: 'selectCards', as, className })),
      ...matches.map((match) => ({ ...match, type: 'matchRows', purpose: 'objectMatching',
        rules: [{ operator: 'equals', left: { column: 'Code' }, right: { column: 'Code' } }] })),
      { ...union, type: 'unionRows', purpose: 'objectMatching' }
    ],
    result: { tables: [{ name: union.as, columns: [] }] }
  } };
  const catalog = {
    classes: [
      { name: 'Endpoint', attributes: [{ name: 'Code', type: 'string' }] },
      { name: 'NatRule', attributes: [{ name: 'Code', type: 'string' }, { name: 'Pool', type: 'reference', targetClass: 'AddressPool' }] },
      { name: 'AddressPool', attributes: [] }
    ],
    domains: [{ name: 'NatPool', source: 'NatRule', destination: 'AddressPool' }],
    limits: { includeAttributes: true }, warnings: { attributeErrors: [{ className: 'AddressPool' }] }
  };

  await withDesigner(viewport, 'en', async ({ page, seed, calls }) => {
    const card = page.locator('[data-flow-operation="union"]');
    const openUnion = async () => {
      if (!await card.isVisible()) {
        await page.locator(`[data-action="relation-operation-expand"][data-relation-operation-id="${union.id}"]`).click();
      }
    };
    const sourceField = (side) => card.locator(`[data-set-operation-field="${side}"]`);
    const natKeyRow = card.locator('[data-set-operation-key]').first();
    const keySelector = (side) => `[data-set-operation-key-field="${side}"]`;
    const keyField = (side) => natKeyRow.locator(keySelector(side));
    const picker = (side) => natKeyRow.locator('[data-catalog-field-picker-set-key]').filter({ has: page.locator(keySelector(side)) });
    const option = (host, key) => host.getByRole('option').and(host.locator(`[data-catalog-field-picker-value="${key}"]`));
    const expectKey = async (side, owner) => {
      const key = on[0][side];
      const host = picker(side);
      await action(host, 'catalog-field-picker-toggle').click();
      const search = host.getByRole('searchbox');
      assert.equal(await search.inputValue(), '');
      const choice = option(host, key);
      const label = owner + ' \u2192 Card ID';
      const options = await host.getByRole('option').evaluateAll((nodes) =>
        nodes.map((node) => [node.dataset.catalogFieldPickerValue, node.querySelector('span')?.textContent]));
      assert.equal(options.find(([value]) => value === key)?.[1], label, JSON.stringify(options));
      await assertVisible(choice.getByText(label, { exact: true }), viewport.width);
      for (const query of [label, key]) {
        await search.fill(query);
        await assertVisible(choice.getByText(label, { exact: true }), viewport.width);
      }
      await search.fill('Pool.Address');
      await assertVisible(host.getByText('No matching fields.', { exact: true }), viewport.width);
      await search.fill(key);
      await choice.click();
      assert.equal(await keyField(side).inputValue(), key);
    };
    await seed(source, 'relations');
    await openUnion();
    assert.equal(await sourceField('from').inputValue(), union.from);
    assert.equal(await sourceField('with').inputValue(), union.with);
    assert.equal(await sourceField('from').locator('option:checked').innerText(), branches[0].title);
    assert.equal(await sourceField('with').locator('option:checked').innerText(), branches[1].title);
    await expectKey('left', branches[0].owner);
    await expectKey('right', branches[1].owner);

    await section(page, 'object-group').click();
    const renamed = 'Renamed inbound inventory';
    const selection = page.locator(`[data-object-selection-id="selection:${branches[0].nat}"][data-object-selection]`);
    if (!await selection.isVisible()) {
      await page.locator(`[data-action="object-selection-expand"][data-object-selection-id="selection:${branches[0].nat}"]`).click();
    }
    const selectionAlias = selection.locator('[data-object-selection-field="alias"]');
    assert.equal(await selectionAlias.getAttribute('type'), 'hidden');
    assert.equal(await selectionAlias.inputValue(), branches[0].nat);
    await selection.locator('[data-object-selection-field="name"]').fill(renamed);
    assert.equal(await selectionAlias.inputValue(), branches[0].nat);
    await section(page, 'relations').click();
    await openUnion();
    await expectKey('left', renamed);
    await expectKey('right', branches[1].owner);
    assert.deepEqual(calls, [], 'key picker and local draft updates must not request the catalog graph');

    const saving = page.waitForResponse((response) => response.request().method() === 'PUT' &&
      new URL(response.url()).pathname === api + '/templates/' + source.code);
    await action(page, 'save-template').click();
    const { template: saved } = await (await saving).json();
    const model = saved.spec.visualModels.find(({ mode }) => mode === 'objectMatching');
    assert.equal(model.selections.find(({ alias }) => alias === branches[0].nat).name, renamed);
    for (const { raw, nat, matched, prefix } of branches) {
      const step = saved.spec.steps.find(({ as }) => as === matched);
      assert.deepEqual([step.from, step.with, step.rightPrefix], [raw, nat, prefix]);
    }
    const step = saved.spec.steps.find(({ as }) => as === union.as);
    assert.deepEqual([step.from, step.with, step.on], [union.from, union.with, on]);

    const cards = (...ids) => ({ rows: ids.map((_id) => ({ _id, Code: 'shared' })) });
    const context = { inbound_raw: cards(7, 8), outbound_raw: cards(7), nat_a: cards(101), nat_b: cards(101, 102) };
    const limits = { maxRows: 20 };
    for (const { matched } of branches) {
      context[matched] = await executeMatchRows(saved.spec.steps.find(({ as }) => as === matched), {}, context, limits);
    }
    assert.deepEqual(branches.map(({ matched }) => context[matched].rows.length), [2, 2]);
    const result = executeUnionRows(step, context, limits);
    assert.equal(result.truncated, false);
    assert.deepEqual(result.rows.map((row) => [row._id, row[on[0].left] ?? row[on[0].right]]),
      [[7, 101], [8, 101], [7, 102]], 'Union keeps one row per IS/NAT pair, not one row per IS or NAT alone');

    await seed(saved, 'relations');
    await openUnion();
    await expectKey('left', renamed);
    await expectKey('right', branches[1].owner);
    for (const [side, operand, branch] of [['left', 'from', branches[0]], ['right', 'with', branches[1]]]) {
      const key = on[0][side];
      await sourceField(operand).selectOption(branch.raw);
      const host = picker(side);
      await assertVisible(action(host, 'catalog-field-picker-toggle').filter({ hasText: /key unavailable/i }), viewport.width);
      await action(host, 'catalog-field-picker-toggle').click();
      const search = host.getByRole('searchbox');
      await search.fill(key);
      await assertVisible(host.getByText('No matching fields.', { exact: true }), viewport.width);
      assert.equal(await option(host, key).count(), 0, 'a raw group has no NAT projection');
      await search.press('Escape');
    }
    await action(page, 'save-template').and(page.locator(':disabled')).waitFor();
    assert.deepEqual(calls.map(({ method }) => method), ['PUT'], 'an incompatible key must not write or query the graph');
  }, { catalog, attributes: { AddressPool: [{ name: 'Address', type: 'ipAddress' }] } });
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
    await section(page, 'relations').click();
    const field = (side) => page.locator('[data-matching-rule-field="' + side + 'Column"]');
    const picker = (side) => page.locator('[data-catalog-field-picker-kind="flow"][data-catalog-field-picker-matching="true"]')
      .filter({ has: field(side) });
    const left = picker('left');
    const right = picker('right');
    const toggle = (host) => action(host, 'catalog-field-picker-toggle');
    const search = (host) => host.locator('[data-catalog-field-picker-search]');
    const related = (host) => host.locator('[data-catalog-field-picker-scope="related"]');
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
    assert.equal(await search(left).inputValue(), '');
    await assertVisible(option(left, 'SiteTag'), viewport.width);
    assert.ok(!(await values(left)).includes('Hub.SiteTag'), 'default empty search only lists direct fields');
    assert.deepEqual(calls, [], 'opening direct fields must not load related attributes');

    await search(left).fill('Code');
    await option(left, largeFieldNames[0]).waitFor();
    assert.equal((await values(left))[0], 'Code', 'exact Code must rank before fields that contain Code');

    await search(left).fill('North Assets.SiteTag');
    const siteOption = option(left, 'SiteTag');
    await siteOption.getByText('Site tag', { exact: true }).waitFor();
    await siteOption.getByText(leftName, { exact: true }).waitFor();
    assert.deepEqual(await values(left), ['SiteTag']);
    await search(left).fill('ProbeCode');
    const range = (label) => left.getByRole('status').filter({ hasText: label });
    await assertVisible(range(/^1\u201360 of 64$/), viewport.width);
    const firstPage = await values(left);
    assert.equal(firstPage.length, 60);
    await next.click();
    await assertVisible(range(/^61\u201364 of 64$/), viewport.width);
    const secondPage = await values(left);
    assert.deepEqual([...firstPage, ...secondPage].sort(), largeFieldNames);
    assert.equal(await next.isDisabled(), true);
    await left.locator('[data-catalog-field-picker-page="previous"]').click();
    assert.deepEqual(await values(left), firstPage);
    await next.click();
    const leftValue = secondPage.at(-1);
    const leftLabel = 'Telemetry ' + leftValue;
    await option(left, leftValue).click();

    await toggle(right).click();
    await right.locator('[data-catalog-field-picker-scope="source"]').waitFor({ state: 'hidden' });
    await search(right).fill('West Roo');
    await option(right, 'SiteTag').waitFor();
    assert.ok(!(await values(right)).includes(path));
    assert.deepEqual(calls, [], 'direct queries must not load related attributes');
    await related(right).click();
    assert.equal(await search(right).inputValue(), 'West Roo');
    await option(right, path).waitFor();
    assert.ok(!(await values(right)).includes('SiteTag'));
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
    const choice = option(right, path);
    await choice.getByText(rightLabel, { exact: true }).waitFor();
    await choice.getByText(rightName, { exact: true }).waitFor();
    assert.deepEqual(await values(right), [path]);
    assert.equal(await choice.getAttribute('title'), path);
    const pathDetail = 'Zone \u00b7 ' + path;
    await assertVisible(choice.getByText(pathDetail, { exact: true }), viewport.width);
    await choice.click();
    await assertRule(leftValue, path, leftLabel, rightLabel);
    const selectedDetail = right.locator('[data-matching-picker-detail]');
    await assertVisible(selectedDetail, viewport.width);
    assert.equal(await selectedDetail.innerText(), pathDetail);

    await assertRule(leftValue, path, leftLabel, rightLabel);
    assert.equal(calls.filter(({ method }) => method !== 'GET').length, 0, 'editing only updates the local draft');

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
    await assertVisible(selectedDetail, 390);
    assert.equal(await selectedDetail.innerText(), pathDetail);
    await toggle(right).click();
    await search(right).fill('SiteTag');
    await option(right, 'SiteTag').waitFor();
    await related(right).click();
    await search(right).fill('SiteTag');
    await option(right, path).waitFor();
    await assertVisible(search(right), 390);
    const unqualifiedDefault = [];
    for (const prefix of ['вы', 'выбор']) {
      await search(right).fill('');
      await right.locator('[data-catalog-field-picker-results]').getByRole('option').first().waitFor({ state: 'detached' });
      await search(right).fill(prefix);
      await option(right, path).waitFor();
      unqualifiedDefault.push((await values(right)).sort());
    }
    assert.deepEqual(unqualifiedDefault[0], unqualifiedDefault[1], 'both prefixes constrain the same renamed selection without filtering its fields');

    await search(right).press('Escape');
    await page.locator('[data-matching-block-field="with"]').selectOption(leftAlias);
    await assertRule(leftValue, path, leftLabel, 'Недоступно: ' + path);
    await toggle(right).click();
    await related(right).click();
    await search(right).fill('SiteTag');
    await option(right, 'Hub.SiteTag').waitFor();
    assert.deepEqual(await values(right), ['Hub.SiteTag'], 'changing source cannot offer the old path');

    const renamedSelections = selections.map((selection) => ({ ...selection,
      name: selection.alias === leftAlias ? leftName : rightName }));
    await seed({ ...savedTemplate, spec: { ...savedTemplate.spec,
      visualModels: savedTemplate.spec.visualModels.map((model) => ({ ...model, selections: renamedSelections })) } }, 'relations');
    let release;
    zoneDelay = new Promise((resolve) => { release = resolve; });
    const zoneLookup = (request) => new URL(request.url()).pathname === api + '/model/classes/Zone/attributes';
    try {
      await toggle(right).click();
      const pending = page.waitForRequest(zoneLookup);
      await related(right).click();
      await search(right).fill('SiteTag');
      await pending;
      await search(right).press('Escape');
      await page.locator('[data-matching-block-field="with"]').selectOption(leftAlias);
      await toggle(right).click();
      await related(right).click();
      await search(right).fill('SiteTag');
      await option(right, 'Hub.SiteTag').getByText(leftName, { exact: true }).waitFor();
      const response = page.waitForResponse(zoneLookup);
      release();
      await (await response).finished();
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.deepEqual(await values(right), ['Hub.SiteTag'], 'late Zone metadata cannot replace the new source results');
    } finally {
      release();
      zoneDelay = null;
    }
  }, { catalog, attributes: { Zone: async () => { await zoneDelay; return [site, denied]; } } });
});

test('Designer saves a common union column and rejects a branch-only key in the next operation', async () => {
  const selections = [
    { alias: 'inbound', name: 'Inbound NAT', className: 'Inbound' },
    { alias: 'outbound', name: 'Outbound NAT', className: 'Outbound' },
    { alias: 'remaining', name: 'Remaining NAT', className: 'Remaining' }
  ];
  const first = { id: 'set:combined', type: 'union', from: 'inbound', with: 'outbound', as: 'combined',
    on: [{ left: 'InboundId', right: 'OutboundId' }] };
  const second = { id: 'set:allnat', type: 'union', from: 'combined', with: 'remaining', as: 'allnat',
    on: [{ left: 'InboundId', right: 'NatId' }] };
  const source = { id: 1, active: true, code: 'common-union-key', spec: {
    version: 1,
    visualModels: [{ mode: 'objectGroup', selections }, {
      mode: 'objectMatching', selections, operations: [first, second], output: { alias: second.as }
    }],
    steps: [
      ...selections.map(({ alias: as, className }) => ({ type: 'selectCards', as, className })),
      ...[first, second].map((operation) => ({ ...operation, type: 'unionRows', purpose: 'objectMatching' }))
    ],
    result: { tables: [{ name: second.as, columns: [] }] }
  } };
  const catalog = { classes: selections.map(({ className }, index) => ({
    name: className, attributes: [{ name: ['InboundId', 'OutboundId', 'NatId'][index], type: 'string' }]
  })), limits: { includeAttributes: true } };
  await withDesigner({ width: 1280, height: 900 }, 'en', async ({ page, seed }) => {
    await seed(source, 'relations');
    const forOperation = (operation) => page.locator(`[data-set-operation-id="${operation.id}"]`);
    const expand = async (operation) => {
      const button = page.locator(`[data-action="relation-operation-expand"][data-relation-operation-id="${operation.id}"]`);
      if (!await forOperation(operation).isVisible()) await button.click();
    };
    await expand(second);
    await forOperation(second).locator('[data-flow-result-name]').fill('All NAT entries');
    await action(page, 'save-template').and(page.locator(':disabled')).waitFor();
    await expand(first);
    assert.equal(await forOperation(first).locator('[data-set-operation-field="as"]').inputValue(), first.as,
      'an invalid downstream key must not restore draft fields over another operation');
    await forOperation(first).getByRole('textbox', { name: 'Common output column' }).fill('NatId');
    await expand(second);
    const card = forOperation(second);
    assert.equal(await card.locator('[data-set-operation-field="as"]').inputValue(), second.as,
      'editing the first operation must not overwrite the second operation');
    await card.getByRole('button', { name: /^Left column / }).click();
    await card.getByRole('searchbox').fill('NatId');
    await card.getByRole('option').and(card.locator('[data-catalog-field-picker-value="NatId"]')).click();
    await action(page, 'save-template').and(page.locator(':enabled')).waitFor();
    const save = page.waitForRequest((request) =>
      request.method() === 'PUT' && new URL(request.url()).pathname === api + '/templates/' + source.code);
    await action(page, 'save-template').click();
    const savedSpec = (await save).postDataJSON().spec;
    const saved = savedSpec.steps;
    assert.deepEqual(saved.find(({ as }) => as === first.as).on, [{ left: 'InboundId', right: 'OutboundId', output: 'NatId' }]);
    assert.deepEqual(saved.find(({ as }) => as === second.as).on, [{ left: 'NatId', right: 'NatId' }]);
    await seed({ ...source, spec: savedSpec }, 'final-view');
    await page.locator('#cmdp-view-source').selectOption(first.as);
    await page.locator('#cmdp-view-large-mode').selectOption('key');
    const finalFilter = page.locator('#cmdp-view-large-simple-field');
    await finalFilter.selectOption('NatId');
    assert.equal(await finalFilter.inputValue(), 'NatId');
  }, { catalog });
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
          ...read('broad', 0, 0, reason), stepAlias: alias, stepType: 'selectCards', field: 'Owner', operator: 'equals', value: 'PRIVATE-FILTER',
          ...(reason === 'unsupported_filter' ? { conditionIndex: 2, skippedCondition: {
            conditionIndex: 1, field: 'Rank', operator: 'equals', parameterName: 'cardId', value: 'PRIVATE-FILTER'
          } } : {})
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
        if (reason === 'unsupported_filter') {
          const blockedRow = grid.locator('[data-source-read-mode="blocked"]');
          await blockedRow.getByText(/Owner/).waitFor();
          await blockedRow.getByText(/Rank.*cardId/).waitFor();
          assert.deepEqual(diagnostic.diagnostics.sourceRead.skippedCondition,
            { conditionIndex: 1, field: 'Rank', operator: 'equals', parameterName: 'cardId' });
        }
        assert.doesNotMatch(JSON.stringify(diagnostic), /PRIVATE-FILTER/);
      }
    });
  }
});
