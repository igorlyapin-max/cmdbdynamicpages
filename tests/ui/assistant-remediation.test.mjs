import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright';
import { compileObjectFlowToSpec } from '../../scripts/assistant-object-flow.mjs';
import { createUiRequestDiagnostics } from '../../scripts/ui-request-diagnostics.mjs';
import { createAssistantDiagnosticsUi } from '../../scripts/assistant-diagnostics-ui.mjs';
import { REPORT_CACHE_LIMITS } from '../../scripts/report-cache-policy.mjs';
import { defaultRuntimeConfig, DEFAULT_TEMPLATE_CACHE_TTL_SEC, MAX_TEMPLATE_CACHE_TTL_HOURS, renderDynamicPagesShell } from '../../scripts/dev-proxy-server.mjs';
import { coerceReportParameterValue, resolveTemplateParameters, staticSnapshotParamPairs } from '../../scripts/template-parameters.mjs';
import { bindViewLargeExecutionHelpers } from '../fixtures/view-large-execution-helpers.mjs';
import { initializeCmdbModelView } from '../../src/special-renderers/cmdb-model-view-client.mjs';

function clientVersionConstants(source) {
  return Object.fromEntries(['D2_IMPORT_SEMANTIC_MODEL_REVISION', 'D2_IMPORT_ENDPOINT_PROFILE_VERSION',
    'D2_IMPORT_STRUCTURE_TREE_VERSION', 'D2_IMPORT_ANALYSIS_CHECKPOINT_VERSION',
    'D2_IMPORT_ASSISTANT_CHECKPOINT_VERSION', 'D2_IMPORT_DETERMINISTIC_SPEC_REVISION', 'ASSISTANT_PROMPT_CONTRACT_VERSION'].map((name) => {
    const match = source.match(new RegExp('^const ' + name + ' = ([0-9]+);', 'm'));
    assert.ok(match, name);
    return [name, Number(match[1])];
  }));
}

function clientScript() {
  const source = fs.readFileSync(new URL('../../scripts/dev-proxy-server.mjs', import.meta.url), 'utf8');
  const start = source.indexOf('function dynamicPagesClientScript()');
  const end = source.indexOf('\nfunction isCollectionLimitedAuthoringRequest', start);
  assert.ok(start >= 0 && end > start, 'generated client boundaries must exist');
  const constants = {
    initializeCmdbModelView,
    createUiRequestDiagnostics, createAssistantDiagnosticsUi, coerceReportParameterValue, resolveTemplateParameters, staticSnapshotParamPairs,
    renderViewLargeExecutionHelpers: bindViewLargeExecutionHelpers(source),
    SNAPSHOT_MISSING_TEXT: 'Страница отсутствует для загрузки',
    DEFAULT_EMPTY_RESULT_TEXT: 'empty', DEFAULT_PERMISSION_DENIED_TEXT: 'denied', DEFAULT_TEMPLATE_CACHE_TTL_SEC, MAX_TEMPLATE_CACHE_TTL_HOURS,
    ...clientVersionConstants(source),
    DEFAULT_ASSISTANT_SYSTEM_PROMPT: 'system', DEFAULT_ASSISTANT_OBJECT_FLOW_PROMPT: 'flow', DEFAULT_ASSISTANT_OBJECT_FLOW_SEMANTIC_PROMPT: 'semantic',
    DEFAULT_ASSISTANT_DIAGRAM_SEMANTICS_PROMPT: 'diagram', DEFAULT_ASSISTANT_DIAGRAM_BINDING_INTENT_PROMPT: 'binding',
    DEFAULT_ASSISTANT_DIAGRAM_PLACEMENT_PROMPT: 'placement', DEFAULT_ASSISTANT_DIAGRAM_CONNECTIONS_PROMPT: 'connections', DEFAULT_ASSISTANT_DIAGRAM_CRITIQUE_PROMPT: 'critique'
  };
  const generate = new Function(...Object.keys(constants), source.slice(start, end) + '\nreturn dynamicPagesClientScript();');
  const script = generate(...Object.values(constants));
  const startup = "  updateChrome();\n  setupLanguageSelector();\n  if (boot.mode === 'runtime') loadRuntime();\n  else loadDesigner();";
  assert.ok(script.includes(startup));
  // Suppress only startup I/O; retain the real renderers, event handlers and request pipeline.
  return script.replace(startup, `window.remediation = { state, assistantDiagnosticsUi, renderDesigner, loadDesigner,
    captureVisibleDesignerState, captureAssistantSettings, runtimeSettingsDraft, defaultRuntimeConfig, defaultSpec,
    hydrateDesignerStateFromTemplate, getRunParamsFromSpec, matchingPickerQuery, flowColumnOptionRows, renderMatchingFieldPage,
    diagramSourceSelectionRange, renderCatalogClassSelector };
    setupLanguageSelector();`);
}

async function withClient(viewport, scenario) {
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || '/usr/bin/google-chrome', headless: true });
  const expected = [];
  try {
    const context = await browser.newContext({ viewport, serviceWorkers: 'block' });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    page.setDefaultNavigationTimeout(5000);
    const errors = [], unexpected = [], writes = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const expectRequest = (method, pathname) => {
      let receive, reply;
      let timer;
      const received = new Promise((resolve, reject) => {
        receive = resolve;
        timer = setTimeout(() => reject(new Error(`Missing mock request: ${method} ${pathname}`)), 5000);
      });
      const response = new Promise((resolve) => { reply = resolve; });
      expected.push({ method, pathname, receive, response, timer });
      return { received, respond: (json, status = 200, headers) => reply({ json, status, headers }), fail: () => reply({ abort: true }) };
    };
    await context.route('**/*', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin === 'http://remediation.test' && request.isNavigationRequest() && url.pathname === '/') {
        return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><head><style>*{box-sizing:border-box}body{font:14px sans-serif;margin:12px}input,textarea,select{max-width:100%}label{display:block}section{max-width:100%}.visual-grid{display:grid;gap:8px}pre{overflow-wrap:anywhere}table{font-size:12px}</style></head><body><select id="cmdp-language"><option value="ru">RU</option><option value="en">EN</option></select><div id="app"></div></body></html>' });
      }
      const call = { method: request.method(), path: url.pathname, root: url.searchParams.get('root'), query: url.searchParams, body: request.postDataJSON() };
      if (call.method !== 'GET') writes.push(call);
      const index = expected.findIndex((item) => item.method === call.method && item.pathname === url.pathname);
      if (url.origin === 'http://remediation.test' && index >= 0) {
        const item = expected.splice(index, 1)[0];
        clearTimeout(item.timer);
        item.receive(call);
        const response = await item.response;
        return response.abort ? route.abort('failed') : route.fulfill(response);
      }
      if (url.origin === 'http://remediation.test' && call.method === 'GET') {
        if (url.pathname === '/cmdbuild/custom-api/csrf') return route.fulfill({ json: { success: true, token: 'mock-csrf' } });
        if (url.pathname === '/cmdbuild/custom-api/client-log' &&
            /^(?:script-loaded|load-designer-(?:start|request|response|results|catalog))$/.test(url.searchParams.get('stage'))) {
          return route.fulfill({ status: 204 });
        }
        if (url.pathname === '/cmdbuild/custom-api/assistant/diagnostics/status') return route.fulfill({ json: { success: true, status: { mode: 'Off' } } });
        if (url.pathname === '/cmdbuild/custom-api/config' && url.searchParams.get('configScope') === 'cache') {
          return route.fulfill({ json: { success: true, runtimeConfig: { cacheLimits: REPORT_CACHE_LIMITS }, revision: 'cache-1', cacheStats: null } });
        }
      }
      unexpected.push(call);
      return route.abort('blockedbyclient');
    });
    await page.goto('http://remediation.test/');
    await page.evaluate(() => {
      window.CMDP_BOOT = {
        reportRowLimits: { ordinary: 2000, paged: 10000, recommendedOrdinary: 2000, recommendedPaged: 10000 },
        reportExecutionCaps: { restCalls: 1000, scanRows: 50000 }
      };
    });
    await page.addScriptTag({ content: clientScript() });
    assert.deepEqual(errors, [], 'generated client initializes');
    await page.evaluate(() => {
      const ui = window.remediation;
      ui.state.session = { rolePrivileges: { admin_classes_modify: true } };
      ui.state.config = { exists: true, runtimeConfig: ui.defaultRuntimeConfig() };
      ui.state.designerSection = 'assistant-settings';
      ui.renderDesigner();
    });
    await scenario({ page, expectRequest, writes });
    assert.deepEqual(errors, [], 'no browser runtime errors');
    assert.deepEqual(unexpected, [], 'all network traffic must be explicitly mocked');
    assert.equal(expected.length, 0, 'all expected calls must occur');
  } finally {
    expected.forEach((item) => clearTimeout(item.timer));
    await browser.close();
  }
}

async function assertVisible(locator, viewport) {
  assert.equal(await locator.isVisible(), true);
  const box = await locator.boundingBox();
  assert.ok(box && box.width > 100 && box.height > 0 && box.x >= 0 && box.x + box.width <= viewport.width, 'usable visible geometry');
}

async function openSemanticPlan(page, language = 'ru') {
  await page.locator('#cmdp-language').selectOption(language);
  await page.evaluate(() => {
    const ui = window.remediation;
    ui.state.selectedTemplate = { code: 'retry-test', spec: ui.defaultSpec() };
    ui.state.assistantObjectFlowIntent = { context: 'Devices', blocks: [
      { id: 'devices', name: 'Devices', description: 'Devices', resultKind: 'cards', uses: [] }
    ] };
    ui.state.designerSection = 'assistant';
    ui.renderDesigner();
  });
}

const semanticPath = '/cmdbuild/custom-api/assistant/object-flow/semantic-plan';
const flowPath = '/cmdbuild/custom-api/assistant/object-flow/plan';
const applyPath = '/cmdbuild/custom-api/draft/object-flow/apply';
const extractionPath = '/cmdbuild/custom-api/draft/preview';
const analyzePath = '/cmdbuild/custom-api/draft/diagram-import/analyze';
const d2ApplyPath = '/cmdbuild/custom-api/draft/diagram-import/apply';
const widgetRoot = 'Widget_QueryTool';
const widgetTemplate = { id: 7, code: 'widget-extraction', active: true, specHash: 'saved-widget-spec' };
const widgetBlock = { id: 'widgets', name: 'Карточки Widget', description: 'Все карточки класса Widget без фильтров', resultKind: 'sourceCards', uses: [] };
const widgetIntent = { context: 'Показать все карточки Widget', blocks: [widgetBlock] };
const widgetFlow = {
  version: 1,
  selections: [{ id: 'selection:widgets', name: widgetBlock.name, alias: 'widgets', className: 'Widget',
    from: '', limit: 100, columns: ['Code', 'Description'],
    // Production uses this match-all sentinel when no user filter was specified.
    rules: [{ action: 'include', path: 'Code', negate: false, op: 'matches', rightExpression: '.*' }] }],
  operations: [], blocks: [], setOperations: [], publishedAlias: 'widgets'
};
const widgetRows = [
  { _id: 41, Code: 'W-001', Description: 'Первый виджет' },
  { _id: 42, Code: 'W-002', Description: 'Второй виджет' }
];
const archiveBlock = { ...widgetBlock, id: 'archive', name: 'Архивные карточки Widget' };
const archiveSelection = { ...widgetFlow.selections[0], id: 'selection:archive', alias: 'archive', name: archiveBlock.name };
const archiveFlow = { ...widgetFlow, selections: [archiveSelection], publishedAlias: 'archive' };
const combinedWidgetFlow = { ...widgetFlow, selections: [archiveSelection, ...widgetFlow.selections] };

for (const width of [1280, 390]) {
  test(`CMDBuild class pickers share labels, substring search and technical values at ${width}px`, async () => {
    const viewport = { width, height: 850 };
    await withClient(viewport, async ({ page, expectRequest }) => {
      const css = renderDynamicPagesShell({ mode: 'designer', session: {} }).match(/<style>([\s\S]*?)<\/style>/)[1];
      await page.addStyleTag({ content: css });
      await openWidgetTemplate(page, 'object-group', draftWithArchive());
      await page.evaluate(() => {
        const { state, renderDesigner } = window.remediation;
        state.catalog = { classes: [
          { name: 'Widget', description: 'Информационная система' },
          { name: 'VirtualCI', description: 'Информационная система', parent: 'Widget' },
          { name: 'NoDescription' },
          { name: 'SameDescription', description: 'SameDescription' },
          ...Array.from({ length: 64 }, (_, n) => ({ name: 'Fixture' + String(n).padStart(2, '0'), description: 'Тестовая группа' }))
        ], domains: [] };
        state.catalogAttributeLoaded = { widget: true, virtualci: true };
        state.schemaParents = [{ name: 'ParentCatalog', description: 'Родительская система' }];
        renderDesigner();
      });
      const picker = (field) => page.locator('[data-catalog-class-picker]').filter({ has: page.locator(field) });
      const toggle = (part) => part.locator('[data-action="catalog-field-picker-toggle"]');
      const search = (part) => part.getByRole('combobox');
      const choose = (part, value) => part.locator('[role="option"][data-catalog-field-picker-value="' + value + '"]');
      const showSection = async (section) => page.evaluate((next) => {
        const ui = window.remediation;
        ui.captureVisibleDesignerState();
        ui.state.designerSection = next;
        ui.renderDesigner();
      }, section);
      const select = async (part, query, value) => {
        await toggle(part).click();
        await search(part).fill(query);
        await choose(part, value).click();
      };
      const objectField = '[data-object-selection-field="className"]';
      const source = picker(objectField);
      assert.equal(await toggle(source).innerText(), 'Информационная система (Widget)');
      await toggle(source).click();
      const menu = source.locator('[data-catalog-field-picker-menu]');
      const bounds = await menu.boundingBox();
      assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width + 1);
      await search(source).fill('СИСТЕМА');
      assert.deepEqual(await source.getByRole('option').allTextContents(), ['Информационная система (Widget)', 'Информационная система (VirtualCI)']);
      await search(source).fill('description');
      assert.deepEqual(await source.getByRole('option').allTextContents(), ['NoDescription', 'SameDescription']);
      await search(source).fill('не существует');
      assert.equal(await source.getByRole('option').count(), 0);
      await search(source).fill('группа');
      assert.equal(await source.getByRole('option').count(), 60);
      await source.locator('[data-catalog-field-picker-page="next"]').click();
      assert.equal(await source.getByRole('option').count(), 4);
      assert.equal(await choose(source, 'Fixture63').count(), 1);
      await search(source).fill('RTUAL');
      await search(source).press('ArrowDown');
      assert.ok(await search(source).getAttribute('aria-activedescendant'));
      await search(source).press('Escape');
      assert.equal(await menu.isVisible(), false);
      assert.equal(await page.locator(objectField).inputValue(), 'Widget');
      assert.equal(await toggle(source).evaluate((el) => el === document.activeElement), true);
      await toggle(source).press('Enter');
      await search(source).fill('RTUAL');
      await search(source).press('ArrowDown');
      await search(source).press('Enter');
      assert.equal(await page.locator(objectField).inputValue(), 'VirtualCI');
      assert.equal(await toggle(source).innerText(), 'Информационная система (VirtualCI)');
      await page.waitForFunction(() => window.remediation.state.selectedTemplate.spec.steps[0].className === 'VirtualCI');
      assert.equal(await writeAction(page, 'apply-object-group').count(), 0);
      const save = expectRequest('PUT', '/cmdbuild/custom-api/templates/widget-extraction');
      await writeAction(page, 'save-template').click();
      const { body } = await save.received;
      assert.equal(body.spec.steps[0].className, 'VirtualCI');
      const savedTemplate = { ...widgetTemplate, ...body, specHash: 'a'.repeat(64) };
      save.respond({ success: true, template: savedTemplate, executionValidation: { executable: true } });
      await writeAction(page, 'save-template').waitFor();
      await openWidgetTemplate(page, 'object-group', savedTemplate.spec);
      assert.equal(await toggle(source).innerText(), 'Информационная система (VirtualCI)');
      await showSection('relations');
      for (const [action, field] of [['add-relation-operation', '[data-relation-operation-field="targetClass"]'],
        ['add-exists-related-operation', '[data-exists-related-field="targetClass"]']]) {
        await writeAction(page, action).click();
        await select(picker(field), 'RTUAL', 'VirtualCI');
        assert.equal(await page.locator(field).inputValue(), 'VirtualCI');
        assert.equal(await toggle(picker(field)).innerText(), 'Информационная система (VirtualCI)');
      }

      await showSection('final-view');
      await page.locator('#cmdp-view-large-mode').selectOption('key');
      await page.locator('#cmdp-view-large-selector-mode').selectOption('advanced');
      await page.locator('#cmdp-view-large-kind').selectOption('class');
      const largeSource = picker('[data-view-large-field="source"]');
      await select(largeSource, 'RTUAL', 'VirtualCI');
      assert.equal(await page.locator('[data-view-large-field="source"]').inputValue(), 'VirtualCI');
      assert.equal(await toggle(largeSource).innerText(), 'Информационная система (VirtualCI)');

      await showSection('schema');
      const parent = picker('#cmdp-schema-parent');
      await select(parent, 'родительская', 'ParentCatalog');
      assert.equal(await toggle(parent).innerText(), 'Родительская система (ParentCatalog)');
      await select(parent, 'ManualParent', 'ManualParent');
      assert.equal(await page.locator('#cmdp-schema-parent').inputValue(), 'ManualParent');
      assert.equal(await toggle(parent).innerText(), 'ManualParent');

      await page.evaluate(() => {
        const { renderCatalogClassSelector } = window.remediation;
        document.querySelector('#app').insertAdjacentHTML('beforeend', renderCatalogClassSelector('MissingClass'));
      });
      const catalog = picker('#cmdp-catalog-class');
      assert.equal(await toggle(catalog).innerText(), 'MissingClass');
      await toggle(catalog).press('Enter');
      await search(catalog).fill('RTUAL');
      await search(catalog).press('Enter');
      assert.equal(await page.evaluate(() => window.remediation.state.selectedClass), 'VirtualCI');
    });
  });
}

async function openWidgetTemplate(page, section, spec, intent = widgetIntent) {
  await page.locator('#cmdp-language').selectOption('ru');
  await page.evaluate(({ template, intent, root, section, spec }) => {
    const ui = window.remediation;
    ui.state.root = root;
    ui.state.selectedTemplate = { ...template, spec: spec || { ...ui.defaultSpec(), params: {}, steps: [], result: { tables: [] } } };
    ui.state.templates = [structuredClone(ui.state.selectedTemplate)];
    ui.hydrateDesignerStateFromTemplate({ replaceRunParams: true });
    ui.state.assistantObjectFlowIntent = intent;
    ui.state.designerSection = section;
    ui.renderDesigner();
  }, { template: widgetTemplate, intent, root: widgetRoot, section, spec });
}

function draftWithArchive() {
  return compileObjectFlowToSpec({ version: 1, params: {}, steps: [], result: { tables: [] } }, archiveFlow);
}

function compileAppliedFlow(call) {
  const { currentSpec, flow, assistantOutputBindings, assistantObjectFlowIntent } = call.body;
  const blocks = assistantObjectFlowIntent.blocks.map(({ id, name }, index) => ({ id, name, order: index + 1 }));
  return compileObjectFlowToSpec(currentSpec, flow, {
    outputMetadata: assistantOutputBindings.map(({ alias, blockId }) => ({ alias,
      label: blocks.find((block) => block.id === blockId).name, assistantBlockId: blockId, assistantStageRole: 'terminal' })),
    assistantOutputManifest: { version: 1, blocks }
  });
}

function draftWithBothSources() {
  return compileAppliedFlow({ body: {
    currentSpec: { version: 1, params: {}, steps: [], result: { tables: [] } }, flow: combinedWidgetFlow,
    assistantObjectFlowIntent: { ...widgetIntent, blocks: [archiveBlock, widgetBlock] },
    assistantOutputBindings: [{ blockId: 'archive', alias: 'archive' }, { blockId: 'widgets', alias: 'widgets' }]
  } });
}

async function prepareWidgetFlow(page, expectRequest, { flow = widgetFlow, blocks = [widgetBlock], canApply = true } = {}) {
  const semanticPlan = { version: 1, blocks: blocks.map((block, index) => ({ ...block, dependencies: [],
    resultContract: { outputKind: 'sourceCards', outputClass: flow.selections[index].className, dependencyPaths: [], relationPredicates: [], attributePredicates: [] }
  })) };
  const context = expectRequest('POST', semanticPath);
  await page.locator('[data-action="assistant-flow-prepare"]').click();
  const initial = await context.received;
  assert.equal(initial.root, widgetRoot);
  assert.equal(initial.body.stage, 'context');
  const plan = expectRequest('POST', semanticPath);
  context.respond({ success: true, checkpoint: { resumeId: initial.body.resumeId,
    stage: 'mcpContextReady', expiresAt: new Date(Date.now() + 60000).toISOString() } });
  const semantic = await plan.received;
  assert.equal(semantic.body.stage, 'plan');
  assert.equal(semantic.body.resumeId, initial.body.resumeId);
  plan.respond({ success: true, semanticPlan });
  const generate = expectRequest('POST', flowPath);
  await page.getByRole('button', { name: 'Сформировать поток данных', exact: true }).click();
  const generated = await generate.received;
  assert.equal(generated.root, widgetRoot);
  assert.equal(generated.body.resumeId, initial.body.resumeId);
  assert.deepEqual(generated.body.semanticPlan, semanticPlan);
  const outputBindings = blocks.map((block, index) => ({ blockId: block.id, alias: flow.selections[index].alias }));
  generate.respond({ success: true, flow, canApply, outputBindings });
  return outputBindings;
}

function widgetExtractionResult(rows, limitDiagnostics = []) {
  return { success: true, action: 'preview', result: {
    tables: [{ name: 'widgets', columns: ['_id', 'Code', 'Description'], rows }],
    diagrams: [], trace: [{ index: 0, type: 'selectCards', as: 'widgets', status: 'ok', rows: rows.length, restCalls: 1, elapsedMs: 17 }],
    limitDiagnostics
  }, diagnostics: { assistantTrace: { traceId: 'fixture-widget-trace', mode: 'Basic' } } };
}

function assertWidgetExtractionRequest(call, compiledSpec) {
  assert.equal(call.root, widgetRoot);
  assert.equal(call.query.get('includeDiagrams'), 'false');
  assert.equal(call.query.get('extractionSource'), 'widgets');
  assert.equal(call.query.has('maxRows'), false, 'the server determines the extraction budget');
  assert.equal(call.body.template.code, widgetTemplate.code);
  assert.equal(call.body.template.expectedSpecHash, widgetTemplate.specHash);
  assert.deepEqual(call.body.template.spec.steps, compiledSpec.steps, 'extraction uses the applied local spec, not the saved spec');
  assert.equal(compiledSpec.steps[0].className, 'Widget');
  assert.deepEqual(compiledSpec.steps[0].filters, [
    { scope: 'include', path: 'Code', negate: false, op: 'matches', regexExpression: '.*' }
  ], 'no user-defined filters');
  assert.ok(call.body.template.spec.result.tables.some((table) => table.name === 'widgets'));
  assert.deepEqual(call.body.params, {});
}

const writeViewport = { width: 1280, height: 900 };
const templateApi = '/cmdbuild/custom-api/templates';
const writeSnapshotPath = '/cmdbuild/custom-api/public-snapshots/write-a/run';
const writePublishPath = templateApi + '/write-a/publish';
const writeRoot = 'Writes_QueryTool';
const publishBaseline = 'e'.repeat(64);
const writePublishParams = { attrType: 'reference' };
const typedPublishParams = { enabled: false, site: 42 };
const typedPublishParamSpec = { enabled: { type: 'boolean', default: false }, site: { type: 'integer', default: 42 } };
const writtenRevision = 'f'.repeat(64);
const publishBaselineResponse = (savedSpecHash) => ({
  success: true, action: 'publish', savedSpecHash, snapshotRevision: null, publishBaseline
});
const snapshotPublicationResponse = (code, params, specHash) => ({
  success: true, action: 'publish', template: { code, active: true }, params, result: { tables: [] },
  cache: { enabled: true, scope: 'staticSnapshot', status: 'snapshot-published', sharedAcrossUsers: true, backend: 'redis',
    key: 'a'.repeat(16), specHash, paramsHash: 'b'.repeat(64), publishedAt: '2026-01-01T00:00:00Z', snapshotRevision: writtenRevision }
});
const snapshotReadResponse = (publication, snapshotRevision = writtenRevision) => ({
  success: true, action: 'run', template: { code: publication.template.code }, params: publication.params,
  snapshotFound: Boolean(snapshotRevision), result: publication.result,
  cache: snapshotRevision ? { ...publication.cache, status: 'snapshot-hit', snapshotRevision } :
    { scope: 'staticSnapshot', status: 'snapshot-miss' }
});
const snapshotReadTimeout = (phase) => ({
  success: false, code: 'snapshot_storage_unavailable', reason: 'snapshot_storage_unavailable',
  diagnostics: { snapshotStorage: { phase, cause: 'timeout', timeoutMs: 500 } }
});
const snapshotTimeoutText = 'Could not read the snapshot: Redis did not respond within 500 ms.';
const writeAction = (page, action) => page.locator('button[data-action="' + action + '"]');
const openSection = (page, section) => page.locator('a[data-designer-section="' + section + '"]').click();

function assertSnapshotReadRequest(call, params) {
  assert.equal(call.root, writeRoot);
  assert.equal(call.query.get('cmdpTableShell'), '1');
  assert.deepEqual(JSON.parse(call.query.get('snapshotParams')), Object.entries(params));
  assert.equal(call.body, null);
}

test('[required:final-data-picker] Designer resolves readable attributes and related paths only after a query', async () => {
  const origin = 'https://final-data.test';
  const designer = '/cmdbuild/dynamicpages/ui/designer';
  const api = '/cmdbuild/custom-api';
  const session = { username: 'fixture-editor', role: 'Admin', rolePrivileges: { admin_classes_modify: true } };
  const root = 'Cst_QueryTool';
  const inherited = 'InheritedName';
  const inheritedLabel = 'Inherited label';
  const denied = 'DeniedName';
  const exactPath = 'Hub.DisplayCode';
  const pathLabel = 'Hub -> Display code';
  const bulkFields = Array.from({ length: 64 }, (_, index) => {
    const suffix = String(index + 1).padStart(2, '0');
    return { name: 'BulkAttr' + suffix, description: 'Bulk signal ' + suffix, type: 'string' };
  });
  const assetAttributes = [
    { name: inherited, description: inheritedLabel, type: 'string', inherited: true, permissions: { _can_read: true } },
    { name: denied, type: 'string', permissions: { _can_read: false } },
    { name: 'Rank', type: 'integer' },
    { name: 'Hub', type: 'reference', targetClass: 'Hub' },
    ...bulkFields
  ];
  const catalog = {
    classes: [
      { name: 'Asset', attributes: [] },
      { name: 'Hub', attributes: [] }
    ],
    domains: [],
    limits: { includeAttributes: true },
    warnings: { attributeErrors: [{ className: 'Asset' }, { className: 'Hub' }] }
  };
  let saved = {
    id: 7, code: 'final-data-picker', description: 'Final Data fixture', active: true, specHash: 'a'.repeat(64),
    spec: {
      version: 1, params: {},
      steps: [{ type: 'selectCards', as: 'objects', className: 'Asset', columns: ['Code'], limit: 10 }],
      result: { tables: [{ name: 'objects', columns: ['Code'] }] }
    }
  };
  const modelRequests = [], writes = [], unexpected = [], errors = [];
  const hubMetadata = Promise.withResolvers();
  const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || '/usr/bin/google-chrome' });
  try {
    const page = await browser.newPage({ viewport: writeViewport, serviceWorkers: 'block' });
    page.setDefaultTimeout(5000);
    page.on('pageerror', (error) => errors.push(error.message));
    await page.route('**/*', async (route) => {
      const request = route.request();
      const { origin: requestOrigin, pathname } = new URL(request.url());
      const method = request.method();
      if (requestOrigin === origin) {
        if (method === 'GET' && pathname === designer) {
          return route.fulfill({ contentType: 'text/html', body: renderDynamicPagesShell({ mode: 'designer', session, root }) });
        }
        if (method === 'GET' && pathname.startsWith(api + '/model/')) modelRequests.push(pathname);
        if (method === 'GET') {
          if (pathname === api + '/model/classes/Hub/attributes') {
            await hubMetadata.promise;
            return route.fulfill({ json: { data: [
              { name: 'DisplayCode', description: 'Display code', type: 'string' }, { name: 'Rank', type: 'integer' }
            ] } });
          }
          const responses = {
            '/session': { session },
            '/schema': { schema: { root, ready: true } },
            '/schema/parents': { parents: [] },
            '/config': { config: { exists: true, runtimeConfig: defaultRuntimeConfig() } },
            '/templates': { data: [saved] },
            ['/templates/' + saved.code + '/versions']: { data: [] },
            '/csrf': { token: 'fixture-csrf' },
            '/model/catalog': { catalog },
            '/model/classes/Asset/attributes': { data: assetAttributes }
          };
          if (pathname === api + '/client-log') return route.fulfill({ status: 204 });
          const response = responses[pathname.slice(api.length)];
          if (response) return route.fulfill({ json: { success: true, ...response } });
        }
        if (method === 'PUT' && pathname === templateApi + '/' + saved.code) {
          const body = request.postDataJSON();
          writes.push(body);
          saved = { ...saved, ...body, specHash: 'b'.repeat(64) };
          return route.fulfill({ json: { success: true, template: saved, executionValidation: { executable: true } } });
        }
      }
      unexpected.push(method + ' ' + requestOrigin + pathname);
      return route.abort('blockedbyclient');
    });

    const openFinalData = async () => {
      await page.locator('[data-action="select-template"][data-code="final-data-picker"]').click();
      await openSection(page, 'final-view');
      await page.locator('#cmdp-view-composer-editor').waitFor();
    };
    await page.goto(origin + designer + '?lang=ru');
    await page.locator('[data-action="select-template"][data-code="final-data-picker"]').waitFor();
    // Seed the class graph without attribute metadata for either class.
    await page.locator('#cmdp-catalog-header').click();
    await page.getByText('каталог готов', { exact: true }).waitFor();
    await page.clock.install();
    await openFinalData();

    const rows = page.locator('#cmdp-view-column-rows [data-view-column-row]');
    const field = '[data-view-column-field="field"]';
    const pickerFor = (row) => row.locator(field).locator('xpath=ancestor::*[@data-catalog-field-picker][1]');
    const toggle = (picker) => writeAction(picker, 'catalog-field-picker-toggle');
    const search = (picker) => picker.locator('[data-catalog-field-picker-search]');
    const option = (scope, value) => scope.getByRole('option').and(scope.locator(
      `[data-catalog-field-picker-value=${JSON.stringify(value)}]`
    ));
    const values = (scope) => scope.getByRole('option').evaluateAll((nodes) =>
      nodes.map((node) => node.getAttribute('data-catalog-field-picker-value')));
    const groups = (picker, language) => [language === 'ru' ? 'Атрибуты' : 'Attributes',
      language === 'ru' ? 'Поля по связям' : 'Related fields'
    ].map((name) => picker.getByRole('group', { name, exact: true }));
    const query = async (picker, text) => {
      await search(picker).fill(text);
      await page.clock.runFor(200);
    };
    const next = (picker) => picker.locator('[data-catalog-field-picker-page="next"]');
    const assertSelected = async (picker, label) => {
      const button = toggle(picker).and(picker.getByText(label, { exact: true }));
      await button.waitFor();
      assert.equal(await button.innerText(), label);
    };

    const directRow = rows.nth((await rows.count()) - 1);
    const directPicker = pickerFor(directRow);
    assert.equal(await directPicker.getAttribute('data-catalog-field-picker-kind'), 'view');
    await toggle(directPicker).click();
    await search(directPicker).waitFor();
    assert.equal(await search(directPicker).inputValue(), '');
    await query(directPicker, '  ');
    await directPicker.getByText('Введите минимум 1 символ для поиска.', { exact: true }).waitFor();
    assert.deepEqual(await values(directPicker), [], 'blank input must not enumerate fields');
    assert.equal(await directPicker.locator('select').count(), 0, 'no eager select');
    assert.ok(!modelRequests.includes(api + '/model/classes/Hub/attributes'), 'a saved direct field and empty search must not traverse related classes');

    await query(directPicker, 'e');
    await directPicker.getByRole('status').filter({ hasText: 'Загрузка полей...' }).waitFor();
    assert.deepEqual(await values(directPicker), [], 'no provisional rows while a reachable class is loading');
    assert.equal(await next(directPicker).count(), 0);
    hubMetadata.resolve();
    const [directRu, relatedRu] = groups(directPicker, 'ru');
    await option(directRu, inherited).waitFor();
    await option(relatedRu, exactPath).waitFor();
    const eResults = await values(directPicker);
    assert.ok(eResults.every((value) => value.toLowerCase().includes('e')), `"e" matches names/paths only: ${JSON.stringify(eResults)}`);
    for (const value of ['Rank', 'Hub', 'Hub.Rank', denied]) {
      assert.ok(!eResults.includes(value), `"e" must not suggest ${value}`);
    }
    assert.ok(modelRequests.includes(api + '/model/classes/Asset/attributes'), 'non-empty input must resolve lazy metadata');

    await query(directPicker, 'Rank');
    await option(directRu, 'Rank').waitFor();
    await option(relatedRu, 'Hub.Rank').waitFor();
    const placeholders = ['id', 'label', 'group', 'parent', 'href', 'source', 'target', 'child'];
    const byPrefix = new Map();
    for (const prefix of ['Выборка1', 'Выборка 1', 'вы', 'выбор']) {
      await query(directPicker, '');
      await directPicker.getByText('Введите минимум 1 символ для поиска.', { exact: true }).waitFor();
      await query(directPicker, prefix);
      await next(directPicker).waitFor();
      const firstPage = await values(directPicker);
      await next(directPicker).click();
      assert.equal(await next(directPicker).isDisabled(), true);
      const matches = [...firstPage, ...await values(directPicker)].sort();
      assert.ok(matches.includes(inherited) && matches.includes(exactPath), `${prefix} must find both direct and related fields`);
      assert.deepEqual(matches.filter((value) => value === denied || placeholders.includes(value)), [],
        `${prefix} must not expose denied attributes or D2 placeholders`);
      byPrefix.set(prefix, matches);
    }
    assert.deepEqual(byPrefix.get('вы'), byPrefix.get('выбор'), 'both partial prefixes expose the same candidates across pages');
    assert.deepEqual(byPrefix.get('вы'), byPrefix.get('Выборка 1'));
    for (const prefix of ['Выборка1', 'Выборка 1']) {
      await query(directPicker, prefix + '.' + exactPath);
      await option(relatedRu, exactPath).waitFor();
      assert.deepEqual(await values(directPicker), [exactPath], 'qualified path search returns only the selected source field');
    }
    for (const unavailable of [denied, 'group']) {
      await query(directPicker, unavailable);
      await directPicker.getByText('Подходящих полей нет.', { exact: true }).waitFor();
      assert.deepEqual(await values(directPicker), [], `${unavailable} is not a Final Data field`);
    }
    await query(directPicker, inherited);
    const inheritedOption = option(directRu, inherited);
    await inheritedOption.getByText(inheritedLabel, { exact: true }).waitFor();
    await inheritedOption.getByText('Выборка1', { exact: true }).waitFor();
    await inheritedOption.click();
    await assertSelected(directPicker, inheritedLabel);
    assert.equal(await directRow.locator(field).inputValue(), inherited);
    await directRow.locator('[data-view-column-field="title"]').fill('Inherited field');

    const pathRow = rows.nth((await rows.count()) - 1);
    const pathPicker = pickerFor(pathRow);
    await toggle(pathPicker).click();
    await query(pathPicker, exactPath);
    const pathOption = option(groups(pathPicker, 'ru')[1], exactPath);
    await pathOption.getByText(pathLabel, { exact: true }).waitFor();
    assert.deepEqual(await values(pathPicker), [exactPath], 'the exact path is resolved without unrelated columns');
    assert.equal(await pathOption.getAttribute('title'), exactPath);
    assert.ok(!(await pathOption.innerText()).includes(exactPath), 'technical path belongs only in the tooltip');
    await pathOption.click();
    await assertSelected(pathPicker, pathLabel);
    assert.equal(await pathRow.locator(field).inputValue(), exactPath);
    await pathRow.locator('[data-view-column-field="title"]').fill('Related field');

    const bulkRow = rows.nth((await rows.count()) - 1);
    const bulkPicker = pickerFor(bulkRow);
    const bulkGroup = groups(bulkPicker, 'ru')[0];
    const range = (label) => bulkPicker.getByRole('status').filter({ hasText: label });
    await toggle(bulkPicker).click();
    await query(bulkPicker, 'BulkAttr');
    await range(/^1\u201360 из 64$/).waitFor();
    const firstPage = await values(bulkGroup);
    assert.equal(firstPage.length, 60);
    await next(bulkPicker).click();
    await range(/^61\u201364 из 64$/).waitFor();
    const secondPage = await values(bulkGroup);
    assert.deepEqual([...firstPage, ...secondPage].sort(), bulkFields.map(({ name }) => name));
    assert.equal(await next(bulkPicker).isDisabled(), true);
    await bulkPicker.locator('[data-catalog-field-picker-page="previous"]').click();
    assert.deepEqual(await values(bulkGroup), firstPage);
    await next(bulkPicker).click();
    assert.deepEqual(await values(bulkGroup), secondPage);
    const bulkValue = secondPage.at(-1);
    const bulkLabel = bulkFields.find(({ name }) => name === bulkValue).description;
    await option(bulkGroup, bulkValue).click();
    await assertSelected(bulkPicker, bulkLabel);

    assert.equal(await writeAction(page, 'apply-view-composer').count(), 0);
    const saveResponse = page.waitForResponse((response) =>
      new URL(response.url()).pathname === templateApi + '/' + saved.code && response.request().method() === 'PUT');
    await writeAction(page, 'save-template').click();
    assert.equal((await saveResponse).status(), 200);
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].spec.result.tables[0].columns, ['Code', inherited, exactPath, bulkValue]);
    assert.equal(writes[0].spec.result.tables[0].columnLabels[inherited], 'Inherited field');
    assert.equal(writes[0].spec.result.tables[0].columnLabels[exactPath], 'Related field');

    await page.goto(origin + designer + '?lang=en');
    await openFinalData();
    assert.deepEqual(await rows.locator(field).evaluateAll((nodes) => nodes.map((node) => node.value)),
      ['Code', inherited, exactPath, bulkValue, ''], 'reopening the saved template restores the actual selected values');
    const reopenedPicker = pickerFor(rows.last());
    await toggle(reopenedPicker).click();
    await query(reopenedPicker, 'e');
    const [directEn, relatedEn] = groups(reopenedPicker, 'en');
    await option(directEn, inherited).waitFor();
    await option(relatedEn, exactPath).waitFor();
    await assertSelected(pickerFor(rows.nth(1)), inheritedLabel);
    await assertSelected(pickerFor(rows.nth(2)), pathLabel);
    await assertSelected(pickerFor(rows.nth(3)), bulkLabel);
    assert.deepEqual(unexpected, [], 'all browser requests are isolated fixture calls');
    assert.deepEqual(errors, [], 'no browser runtime errors');
  } finally {
    hubMetadata.resolve();
    await browser.close();
  }
});

test('matching picker filters and hydrates a doubly prefixed field without reading a denied path', async () => {
  await withClient(writeViewport, async ({ page }) => {
    const actual = await page.evaluate(() => {
      const ui = window.remediation;
      ui.state.catalog = { classes: [
        { name: 'Asset', attributes: [{ name: 'Code', type: 'string' }] },
        { name: 'Room', attributes: [
          { name: 'Hub', type: 'reference', targetClass: 'Hub' },
          { name: 'PrivateHub', type: 'reference', targetClass: 'PrivateHub' }
        ] },
        { name: 'Hub', attributes: [{ name: 'Signal', description: 'Measured signal', type: 'string' }] },
        { name: 'PrivateHub', permissions: { _can_read: false }, attributes: [{ name: 'Signal', type: 'string' }] }
      ], domains: [] };
      ui.state.catalogAttributeLoaded = { asset: true, room: true, hub: true };
      const spec = { steps: [] };
      const model = { selections: [{ alias: 'assets', className: 'Asset' }, { alias: 'rooms', className: 'Room' }], operations: [
        { type: 'match', as: 'inner', from: 'assets', with: 'rooms', rightPrefix: 'Inner_' },
        { type: 'match', as: 'outer', from: 'assets', with: 'inner', rightPrefix: 'Outer_' }
      ] };
      const resolve = (text, exact) => {
        const query = ui.matchingPickerQuery(model, spec, 'outer', 2, text);
        const rows = ui.flowColumnOptionRows(model, spec, 'outer', 2, {}, true, '', query, exact);
        return { rows: rows.map(({ value, label }) => [value, label]), missing: [...query.missing] };
      };
      return [resolve('outer.Outer_Inner_Hub.Signal'), resolve('', 'Outer_Inner_Hub.Signal'), resolve('', 'Outer_Inner_PrivateHub.Signal')];
    });
    const readable = { rows: [['Outer_Inner_Hub.Signal', 'Hub -> Measured signal']], missing: [] };
    assert.deepEqual(actual, [readable, readable, { rows: [], missing: [] }]);
  });
});

test('matching picker pages 15k synthetic attributes', async (t) => {
  await withClient(writeViewport, async ({ page }) => {
    const evidence = await page.evaluate(() => {
      const ui = window.remediation;
      const attributes = Array.from({ length: 15000 }, (_, index) => {
        const number = 15000 - index;
        return { name: 'Synthetic' + number, description: 'Synthetic attribute ' + number, type: 'string' };
      });
      ui.state.catalog = { classes: [{ name: 'Asset', attributes }], domains: [] };
      ui.state.catalogAttributeLoaded = { asset: true };
      const spec = { steps: [] };
      const model = { selections: [{ alias: 'assets', className: 'Asset' }] };
      const picker = document.createElement('div');
      picker.innerHTML = '<div role="listbox"></div><div data-catalog-field-picker-pages></div>';
      document.body.append(picker);
      const results = picker.querySelector('[role="listbox"]');
      const search = { page: 0 };
      const startedAt = performance.now();
      const query = ui.matchingPickerQuery(model, spec, 'assets', 0, 'synthetic');
      const rows = ui.flowColumnOptionRows(model, spec, 'assets', 0, {}, true, '', query);
      function render(number) {
        search.page = number;
        ui.renderMatchingFieldPage(picker, results, rows, query, '', search);
        return Array.from(results.querySelectorAll('[role="option"]'), (node) => Number(node.getAttribute('data-catalog-field-picker-value').slice(9)));
      }
      const first = render(0);
      const initialMs = performance.now() - startedAt;
      const ordered = search.ordered;
      const pageStartedAt = performance.now();
      const next = render(1);
      const nextMs = performance.now() - pageStartedAt;
      return { count: rows.length, initialMs, nextMs, first, next, last: render(249), back: render(0), reusedOrder: search.ordered === ordered };
    });
    const sequence = (start) => Array.from({ length: 60 }, (_, index) => start + index);
    assert.equal(evidence.count, 15000);
    assert.deepEqual(evidence.first, sequence(1));
    assert.deepEqual(evidence.next, sequence(61));
    assert.deepEqual(evidence.last, sequence(14941));
    assert.deepEqual(evidence.back, evidence.first);
    assert.equal(evidence.reusedOrder, true);
    t.diagnostic(`Chrome, 15,000 readable candidates: search + first page ${evidence.initialMs.toFixed(1)} ms; next page ${evidence.nextMs.toFixed(1)} ms (JS + DOM, excludes I/O and paint).`);
  });
});

async function openWriteFixture(page, section, params) {
  await page.locator('#cmdp-language').selectOption('en');
  return page.evaluate(({ section, params, root }) => {
    const ui = window.remediation;
    const spec = ui.defaultSpec();
    const first = { id: 17, code: 'write-a', description: 'Initial A', active: true, specHash: 'a'.repeat(64),
      spec: { ...spec, params: params || spec.params, publish: { mode: 'staticSnapshot', warningAccepted: true, paramsMode: 'exact' } } };
    const second = { ...first, id: 18, code: 'write-b', description: 'Initial B', specHash: 'b'.repeat(64) };
    ui.state.root = root;
    ui.state.templates = [first, second];
    ui.state.selectedTemplate = structuredClone(first);
    ui.hydrateDesignerStateFromTemplate({ replaceRunParams: true });
    ui.state.designerSection = section;
    ui.renderDesigner();
    return first;
  }, { section, params, root: writeRoot });
}

async function selectWriteFixture(page, expectRequest, code) {
  const versions = expectRequest('GET', templateApi + '/' + code + '/versions');
  const confirmDiscard = (dialog) => dialog.accept();
  page.on('dialog', confirmDiscard);
  try {
    await page.locator('[data-action="select-template"][data-code="' + code + '"]').click();
  } finally { page.off('dialog', confirmDiscard); }
  await versions.received;
  versions.respond({ success: true, data: [{ id: 1, templateCode: code, spec: {} }] });
  await page.waitForFunction(() => window.remediation.state.templateVersions.length === 1);
}

test('Designer explains why saved inactive templates cannot publish and unlocks only after activation is saved', async () => {
  await withClient(writeViewport, async ({ page, expectRequest, writes }) => {
    const first = await openWriteFixture(page, 'publication');
    await page.evaluate(() => {
      const ui = window.remediation;
      ui.state.selectedTemplate.active = false;
      ui.state.templates[0].active = false;
      ui.renderDesigner();
    });
    const publish = writeAction(page, 'publish-snapshot');
    const reason = page.locator('#cmdp-publication-inactive');
    assert.equal(await publish.isDisabled(), true);
    assert.match(await reason.innerText(), /Turn on Active in Template and save/);
    assert.equal(await reason.isVisible(), true);
    await publish.dispatchEvent('click');
    assert.equal(writes.length, 0);

    await openSection(page, 'template');
    await page.getByRole('checkbox', { name: 'Active', exact: true }).check();
    await page.locator('#cmdp-description').fill('Keep this activation draft');
    await openSection(page, 'publication');
    assert.equal(await publish.isDisabled(), true, 'checking Active does not update the saved state');
    const path = templateApi + '/' + first.code;
    const rejected = expectRequest('PUT', path);
    await writeAction(page, 'save-template').click();
    const { body: rejectedBody } = await rejected.received;
    assert.equal(rejectedBody.active, true);
    assert.equal(Object.hasOwn(rejectedBody, 'transferCreate'), false);
    rejected.respond({ success: false, code: 'template_activation_incomplete', errors: [
      { path: '$.spec.steps[0]', message: 'Missing class' }
    ] }, 422);
    await page.locator('#cmdp-designer-current-notice').getByText('The template is not ready for activation.', { exact: false }).waitFor();
    assert.equal(await publish.isDisabled(), true);
    await openSection(page, 'template');
    assert.equal(await page.locator('#cmdp-description').inputValue(), 'Keep this activation draft');
    assert.equal(await page.locator('#cmdp-active').isChecked(), true);

    await openSection(page, 'publication');
    const saved = expectRequest('PUT', path);
    await writeAction(page, 'save-template').click();
    const { body } = await saved.received;
    saved.respond({ success: true, template: { ...first, ...body }, executionValidation: { executable: true } });
    await reason.waitFor({ state: 'hidden' });
    assert.equal(await publish.isEnabled(), true);
    await openSection(page, 'templates');
    assert.equal(await page.locator('#cmdp-template-list tr', { has: page.getByRole('button', { name: first.code, exact: true }) }).locator('td').nth(2).innerText(), 'yes');
    assert.equal(writes.length, 2, 'only the two explicit saves were sent');
  });
});

test('pending template writes survive A-B-A reselection and ACKs update the list without replacing the new draft', async () => {
  await withClient(writeViewport, async ({ page, expectRequest, writes }) => {
    const first = await openWriteFixture(page, 'publication');
    const save = writeAction(page, 'save-template');
    const publish = writeAction(page, 'publish-snapshot');
    await page.locator('#cmdp-publish-params-mode').selectOption('ignore');
    const write = expectRequest('PUT', templateApi + '/write-a');
    await publish.click();
    const { body } = await write.received;
    assert.equal(body.expectedSpecHash, first.specHash);
    assert.equal(body.spec.publish.paramsMode, 'ignore');
    await openSection(page, 'templates');
    await selectWriteFixture(page, expectRequest, 'write-b');
    assert.equal(await save.count(), 0, 'the template list has no Save command');
    await openSection(page, 'template');
    assert.equal(await save.isEnabled(), true, 'a different template is not locked');
    await openSection(page, 'templates');
    await selectWriteFixture(page, expectRequest, 'write-a');
    await openSection(page, 'publication');
    assert.equal(await save.isDisabled(), true);
    await save.dispatchEvent('click');
    assert.equal(await publish.isDisabled(), true);
    await page.locator('#cmdp-publish-public-d2-source').check();
    await openSection(page, 'templates');
    assert.equal(await save.count(), 0);

    const savedHash = 'c'.repeat(64);
    write.respond({ success: true, template: { ...first, ...body, description: 'ACK list description', specHash: savedHash }, executionValidation: { executable: true } });
    const savedCell = page.getByRole('cell', { name: 'ACK list description' });
    await savedCell.waitFor();
    assert.ok((await savedCell.boundingBox()).height > 0);
    await openSection(page, 'publication');
    assert.equal(await page.locator('#cmdp-publish-params-mode').inputValue(), 'exact');
    assert.equal(await page.locator('#cmdp-publish-public-d2-source').isChecked(), true);
    assert.equal(await publish.isEnabled(), true);
    assert.equal(writes.length, 1, 'a reselected editor cannot publish the initial ACK');

    const retry = expectRequest('PUT', templateApi + '/write-a');
    await save.click();
    const second = await retry.received;
    assert.equal(second.body.expectedSpecHash, savedHash);
    assert.equal(second.body.spec.publish.publicD2Source, true);
    retry.respond({ success: true, template: { ...first, ...second.body, specHash: 'd'.repeat(64) }, executionValidation: { executable: true } });
    await page.locator('button[data-action="save-template"]:enabled').waitFor();
  });
});

test('publish failure survives section navigation and preserves a newer notice', async () => {
  await withClient(writeViewport, async ({ page, expectRequest }) => {
    const first = await openWriteFixture(page, 'publication');
    const save = expectRequest('PUT', templateApi + '/write-a');
    const baseline = expectRequest('GET', writePublishPath);
    const publish = expectRequest('POST', writePublishPath);
    await writeAction(page, 'publish-snapshot').click();
    const { body } = await save.received;
    const specHash = 'c'.repeat(64);
    save.respond({ success: true, template: { ...first, ...body, specHash }, executionValidation: { executable: true } });
    const { root, query } = await baseline.received;
    assert.equal(root, 'Writes_QueryTool');
    assert.deepEqual(JSON.parse(query.get('snapshotParams')), Object.entries(writePublishParams));
    baseline.respond(publishBaselineResponse(specHash));
    assert.deepEqual((await publish.received).body, { params: writePublishParams, savedSpecHash: specHash, publishBaseline });
    await openSection(page, 'cache');
    await page.locator('#cmdp-cache-ttl-hours').fill('0');
    await page.locator('#cmdp-cache-ttl-hours').press('Tab');
    const notice = page.locator('#cmdp-designer-notice');
    const fieldNotice = page.locator('#cmdp-manual-draft-error');
    await fieldNotice.waitFor();
    const newer = (await fieldNotice.innerText()).trim();
    const code = 'snapshot_storage_unavailable';
    const message = 'Published report storage is temporarily unavailable.';
    publish.respond({ success: false, action: 'publish', reason: code, code, message }, 503);
    const failure = notice.getByRole('alert').filter({ hasText: message });
    await failure.waitFor();
    assert.ok((await failure.boundingBox()).height > 0);
    assert.equal((await fieldNotice.innerText()).trim(), newer);
    const diagnostic = JSON.parse(await notice.locator('[data-ui-diagnostic-report]').textContent());
    assert.equal(diagnostic.phase, 'publish');
    assert.equal(diagnostic.code, code);
    assert.equal(await writeAction(page, 'save-template').isEnabled(), false);
    await openSection(page, 'publication');
    assert.equal(await failure.isVisible(), true);
  });
});

async function readTypedPublishBaseline(page, expectRequest, first, params = typedPublishParams) {
  const save = expectRequest('PUT', templateApi + '/' + first.code);
  const baseline = expectRequest('GET', templateApi + '/' + first.code + '/publish');
  await writeAction(page, 'publish-snapshot').click();
  const { body } = await save.received;
  const specHash = 'c'.repeat(64);
  save.respond({ success: true, template: { ...first, ...body, specHash }, executionValidation: { executable: true } });
  const baselineCall = await baseline.received;
  assert.equal(baselineCall.root, writeRoot);
  assert.deepEqual(JSON.parse(baselineCall.query.get('snapshotParams')), Object.entries(params));
  return { baseline, specHash };
}

async function startTypedPublication(page, expectRequest, first, params = typedPublishParams) {
  const { baseline, specHash } = await readTypedPublishBaseline(page, expectRequest, first, params);
  const publish = expectRequest('POST', templateApi + '/' + first.code + '/publish');
  baseline.respond(publishBaselineResponse(specHash));
  const publishCall = await publish.received;
  assert.equal(publishCall.root, writeRoot);
  assert.deepEqual(publishCall.body, { params, savedSpecHash: specHash, publishBaseline });
  const read = expectRequest('GET', '/cmdbuild/custom-api/public-snapshots/' + first.code + '/run');
  const publication = snapshotPublicationResponse(first.code, publishCall.body.params, specHash);
  publish.respond(publication);
  assertSnapshotReadRequest(await read.received, params);
  return { publication, read };
}

test('Designer reports a baseline read timeout without sending a publication request', async () => {
  await withClient(writeViewport, async ({ page, expectRequest, writes }) => {
    const first = await openWriteFixture(page, 'publication', typedPublishParamSpec);
    const { baseline } = await readTypedPublishBaseline(page, expectRequest, first);
    baseline.respond(snapshotReadTimeout('publication_baseline'), 503);
    const alert = page.locator('#cmdp-designer-current-notice').getByRole('alert')
      .filter({ hasText: 'No publication request was sent.' });
    await alert.waitFor();
    await assertVisible(alert, writeViewport);
    assert.ok((await alert.innerText()).includes(snapshotTimeoutText));
    assert.equal(await writeAction(page, 'retry-published-snapshot-read').count(), 0);
    assert.equal(await writeAction(page, 'check-current-snapshot').count(), 0);
    assert.deepEqual(writes.map(({ method, path }) => [method, path]), [['PUT', templateApi + '/write-a']]);
  });
});

test('Designer displays and copies safe Redis backoff incident diagnostics', async () => {
  await withClient(writeViewport, async ({ page, expectRequest, writes }) => {
    const first = await openWriteFixture(page, 'publication', typedPublishParamSpec);
    const { baseline } = await readTypedPublishBaseline(page, expectRequest, first);
    const rootFailure = {
      incidentId: '66365484-af29-4ab5-b8fa-17553d11f49f', cause: 'timeout', failedAt: '2026-12-07T12:00:00.123Z', timeoutMs: 500
    };
    const storage = { phase: 'publication_baseline', cause: 'backoff', retryAfterMs: 4000, rootFailure };
    baseline.respond({
      ...snapshotReadTimeout(storage.phase),
      diagnostics: { snapshotStorage: { ...storage, rootFailure: { ...rootFailure, key: 'private-redis-key' } } }
    }, 503);
    const alert = page.locator('#cmdp-designer-current-notice').getByRole('alert')
      .filter({ hasText: 'No publication request was sent.' });
    await alert.waitFor();
    assert.match(await alert.innerText(), /previous Redis command did not respond within 500 ms\. Retry in 4 s\./);
    assert.deepEqual(writes.map(({ method, path }) => [method, path]), [['PUT', templateApi + '/write-a']]);
    const technical = page.locator('#cmdp-designer-current-notice [data-ui-error-diagnostics]');
    await technical.locator('summary').click();
    const report = technical.locator('[data-ui-diagnostic-report]');
    await assertVisible(report, writeViewport);
    const displayed = await report.innerText();
    assert.deepEqual(JSON.parse(displayed).diagnostics.snapshotStorage, storage);
    assert.doesNotMatch(displayed, /private-redis-key/);

    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText: async (value) => { window.copiedDiagnostic = value; } }
      });
    });
    await technical.locator('[data-action="copy-error-diagnostics"]').click();
    await page.waitForFunction(() => typeof window.copiedDiagnostic === 'string');
    assert.equal(await page.evaluate(() => window.copiedDiagnostic), displayed);
  });
});

test('Designer distinguishes a Redis preflight failure from an unknown snapshot commit', async () => {
  await withClient(writeViewport, async ({ page, expectRequest }) => {
    const first = await openWriteFixture(page, 'publication', typedPublishParamSpec);
    const { baseline, specHash } = await readTypedPublishBaseline(page, expectRequest, first);
    const publishCall = expectRequest('POST', templateApi + '/' + first.code + '/publish');
    baseline.respond({ success: true, action: 'publish', savedSpecHash: specHash,
      snapshotRevision: null, publishBaseline: 'a'.repeat(64) });
    await publishCall.received;
    const storage = { phase: 'snapshot_commit', cause: 'connection',
      incidentId: '66365484-af29-4ab5-b8fa-17553d11f49f', operation: 'tls_ca' };
    publishCall.respond({ ...snapshotReadTimeout(storage.phase), action: 'publish', reason: 'snapshot_storage_unavailable',
      diagnostics: { snapshotStorage: storage } }, 503);
    const alert = page.getByRole('alert').filter({ hasText: 'The snapshot was not replaced: the Redis TLS CA file is not readable.' });
    await alert.waitFor();
    assert.equal(await writeAction(page, 'check-current-snapshot').count(), 0);
  });
});

for (const [cause, message] of [
  ['access_denied', 'Запись снимка не началась: Redis отказал в доступе при проверке источника отчёта.'],
  ['unavailable', 'Запись снимка не началась: Redis недоступен при проверке источника отчёта.']
]) {
  test(`Designer localizes a pre-write snapshot source check failure: ${cause}`, async () => {
    await withClient(writeViewport, async ({ page, expectRequest }) => {
      const first = await openWriteFixture(page, 'publication', typedPublishParamSpec);
      const { baseline, specHash } = await readTypedPublishBaseline(page, expectRequest, first);
      const publication = expectRequest('POST', writePublishPath);
      baseline.respond(publishBaselineResponse(specHash));
      await publication.received;
      await page.locator('#cmdp-language').selectOption('ru');
      const storage = { phase: 'snapshot_source_check', cause };
      publication.respond({ ...snapshotReadTimeout(storage.phase), action: 'publish', diagnostics: { snapshotStorage: storage } }, 503);
      await page.getByRole('alert').filter({ hasText: message }).waitFor();
      assert.equal(await writeAction(page, 'check-current-snapshot').count(), 0);
    });
  });
}

test('Designer retries only the published snapshot read after a Redis timeout', async () => {
  await withClient(writeViewport, async ({ page, expectRequest, writes }) => {
    const first = await openWriteFixture(page, 'run', typedPublishParamSpec);
    const preview = expectRequest('POST', extractionPath);
    await writeAction(page, 'visualize-editor').click();
    const draft = await preview.received;
    assert.equal(draft.root, writeRoot);
    assert.deepEqual(draft.body.params, typedPublishParams);
    preview.respond({ success: true, action: 'preview', result: { tables: [] } });
    await page.getByText('Draft preview completed.', { exact: true }).waitFor();
    await openSection(page, 'publication');

    const { publication, read } = await startTypedPublication(page, expectRequest, first);
    const written = page.getByText('Snapshot written.', { exact: true });
    const checking = page.getByRole('status').filter({ hasText: 'Checking the report link' });
    const available = page.getByText('The report is available at the link.', { exact: true });
    const verified = page.getByRole('link', { name: 'Open verified report' });
    const retry = page.getByRole('button', { name: 'Retry reading the snapshot', exact: true });
    await checking.waitFor();
    await assertVisible(checking, writeViewport);
    await assertVisible(written, writeViewport);
    assert.equal(await available.isVisible(), false);
    assert.equal(await verified.count(), 0);
    assert.equal(await retry.isDisabled(), true);

    read.respond(snapshotReadTimeout('snapshot_read'), 503);
    const timeout = page.getByRole('status').filter({ hasText: snapshotTimeoutText });
    await timeout.waitFor();
    await assertVisible(timeout, writeViewport);
    await assertVisible(retry, writeViewport);
    assert.equal(await retry.getAttribute('data-action'), 'retry-published-snapshot-read');
    assert.equal(await retry.isEnabled(), true);
    assert.equal(await available.isVisible(), false);
    assert.equal(await verified.count(), 0);
    assert.equal(await writeAction(page, 'check-current-snapshot').count(), 0, 'a confirmed write is not an unknown outcome');

    const retryRead = expectRequest('GET', writeSnapshotPath);
    await retry.click();
    assertSnapshotReadRequest(await retryRead.received, typedPublishParams);
    await checking.waitFor();
    assert.equal(await retry.isDisabled(), true);
    retryRead.respond(snapshotReadResponse(publication));
    await available.waitFor();
    await assertVisible(available, writeViewport);
    await assertVisible(verified, writeViewport);
    const url = new URL(await verified.getAttribute('href'), page.url());
    assert.equal(url.pathname, '/cmdbuild/dynamicpages/ui/run/' + first.code);
    assert.equal(url.searchParams.get('root'), writeRoot);
    assert.deepEqual(JSON.parse(url.searchParams.get('snapshotParams')), Object.entries(typedPublishParams));
    assert.equal(await timeout.isVisible(), false);
    assert.equal(await retry.isVisible(), false);
    assert.deepEqual(writes.map(({ method, path }) => [method, path]), [
      ['POST', extractionPath], ['PUT', templateApi + '/write-a'], ['POST', writePublishPath]
    ], 'reading and retrying do not save or publish again');
  });
});

test('Designer keeps the exact verified URL per template, including late readback', async () => {
  await withClient(writeViewport, async ({ page, expectRequest }) => {
    const first = await openWriteFixture(page, 'publication', typedPublishParamSpec);
    const { publication, read } = await startTypedPublication(page, expectRequest, first);
    const notice = page.locator('#cmdp-designer-publication-notice');
    await notice.getByRole('status').filter({ hasText: 'Checking the report link' }).waitFor();
    await openSection(page, 'templates');
    await selectWriteFixture(page, expectRequest, 'write-b');
    await openSection(page, 'publication');

    read.respond(snapshotReadResponse(publication));
    // Wait for A's response to settle while B is still the active editor.
    await page.waitForFunction(({ root, code }) => {
      const notice = window.remediation.state.templatePublicationNotices.get(JSON.stringify([root, code]));
      return notice?.snapshotRead?.pending === false;
    }, { root: writeRoot, code: first.code });
    assert.equal(await notice.innerText(), '');
    const secondParams = { enabled: true, site: 73 };
    await page.locator('[data-run-param-field="enabled"]').selectOption('true');
    await page.locator('[data-run-param-field="site"]').fill('73');
    const second = await page.evaluate(() => window.remediation.state.selectedTemplate);
    const next = await startTypedPublication(page, expectRequest, second, secondParams);
    next.read.respond(snapshotReadResponse(next.publication));
    const link = notice.getByRole('link', { name: 'Open verified report' });
    async function assertExactLink(code, params) {
      await link.waitFor();
      await assertVisible(link, writeViewport);
      assert.equal(await page.locator('#cmdp-run-launch-url').count(), 0);
      const url = new URL(await link.getAttribute('href'), page.url());
      assert.equal(url.pathname, '/cmdbuild/dynamicpages/ui/run/' + code);
      assert.equal(url.searchParams.get('root'), writeRoot);
      assert.deepEqual(JSON.parse(url.searchParams.get('snapshotParams')), Object.entries(params));
    }
    await assertExactLink(second.code, secondParams);

    await openSection(page, 'templates');
    await selectWriteFixture(page, expectRequest, first.code);
    await openSection(page, 'publication');
    const available = notice.getByText('The report is available at the link.', { exact: true });
    await available.waitFor();
    await assertVisible(available, writeViewport);
    await page.locator('[data-run-param-field="site"]').fill('99');
    await assertExactLink(first.code, typedPublishParams);

    const save = expectRequest('PUT', templateApi + '/' + first.code);
    await writeAction(page, 'save-template').click();
    const { body } = await save.received;
    save.respond({ success: true, template: { ...first, ...body, specHash: '9'.repeat(64) }, executionValidation: { executable: true } });
    await link.waitFor({ state: 'detached' });
    await openSection(page, 'templates');
    await selectWriteFixture(page, expectRequest, second.code);
    await openSection(page, 'publication');
    await assertExactLink(second.code, secondParams);
  });
});

test('Designer names both selector owners and leaves the draft available after a rejected save', async () => {
  await withClient(writeViewport, async ({ page, expectRequest }) => {
    const first = await openWriteFixture(page, 'publication', typedPublishParamSpec);
    await page.locator('#cmdp-language').selectOption('ru');
    const save = expectRequest('PUT', templateApi + '/' + first.code);
    await writeAction(page, 'save-template').click();
    await save.received;
    save.respond({ success: false, code: 'table_selector_parameter_conflict',
      diagnostics: { selectorOwner: { parameter: 'site', tables: ['one', 'two'] } }
    }, 400);
    const notice = page.locator('#cmdp-designer-current-notice').getByRole('alert');
    await notice.filter({ hasText: 'Параметр site может задавать только один селектор. Конфликтующие таблицы: one, two.' }).waitFor();
    await assertVisible(notice, writeViewport);
    assert.equal(await writeAction(page, 'save-template').isEnabled(), true);
    assert.equal(await page.evaluate(() => window.remediation.state.selectedTemplate.code), first.code);
  });
});

for (const [state, revision, message] of [
  ['missing', '', 'The written snapshot was not found at the report link.'],
  ['different', 'd'.repeat(64), 'The report link returned a different snapshot revision.']
]) {
  test(`Designer reports a ${state} snapshot after a confirmed publication`, async () => {
    await withClient(writeViewport, async ({ page, expectRequest, writes }) => {
      const first = await openWriteFixture(page, 'publication', typedPublishParamSpec);
      const { publication, read } = await startTypedPublication(page, expectRequest, first);
      read.respond(snapshotReadResponse(publication, revision));
      const status = page.getByText(message, { exact: true });
      await status.waitFor();
      await assertVisible(status, writeViewport);
      assert.equal(await page.getByText('The report is available at the link.', { exact: true }).isVisible(), false);
      assert.equal(await page.getByRole('link', { name: 'Open verified report' }).count(), 0);
      assert.deepEqual(writes.map(({ method }) => method), ['PUT', 'POST']);
    });
  });
}

const revocationOperationId = '66365484-af29-4ab5-b8fa-17553d11f49f';
const revocationRequestId = '9510a774-1c86-4623-82cb-c251071a2760';
const revocationSession = { userId: 17, username: 'designer', rolePrivileges: { admin_classes_modify: true } };
const revocationSessionIdentity = '1'.repeat(64);
const committedRevocation = {
  phase: 'finalize', cause: 'timeout', operationId: revocationOperationId, templateOutcome: 'committed',
  timeoutMs: 2000, redisCommand: 'EVAL', markerOutcome: 'unknown'
};

function expectDesignerReload(expectRequest, templates, selectedCode, sessionIdentity = revocationSessionIdentity, session = revocationSession) {
  for (const [suffix, json] of [
    ['/session', { session, sessionIdentity }], ['/schema', { schema: null }], ['/schema/parents', { parents: [] }],
    ['/config', { config: { exists: true, runtimeConfig: defaultRuntimeConfig() } }],
    ['/templates', { data: templates }], ...(selectedCode ? [['/templates/' + selectedCode + '/versions', { data: [] }]] : [])
  ]) expectRequest('GET', '/cmdbuild/custom-api' + suffix).respond({ success: true, ...json });
}

async function seedRevocationSession(page) {
  await page.evaluate(({ session, identity }) => {
    window.remediation.state.session = session;
    window.remediation.state.sessionIdentity = identity;
  }, { session: revocationSession, identity: revocationSessionIdentity });
}

async function saveWithPendingRevocation(page, expectRequest, first) {
  const save = expectRequest('PUT', templateApi + '/' + first.code);
  await writeAction(page, 'publish-snapshot').click();
  const { body } = await save.received;
  const saved = { ...first, ...body, specHash: 'c'.repeat(64), version: 2 };
  save.respond({ success: true, template: saved, snapshotRevocationPending: true, executionValidation: { executable: true },
    diagnostics: { snapshotRevocation: { ...committedRevocation, stateKey: 'private-redis-key' } }
  }, 200, { 'X-Request-ID': revocationRequestId });
  await page.locator('#cmdp-designer-publication-notice .notice.warning').waitFor();
  return saved;
}

async function copyRevocationDetails(page, container, expected) {
  const technical = container.locator('[data-ui-error-diagnostics]');
  await technical.locator('summary').click();
  const report = technical.locator('[data-ui-diagnostic-report]');
  await assertVisible(report, writeViewport);
  await page.evaluate(() => {
    window.copiedRevocationDiagnostic = null;
    Object.defineProperty(navigator, 'clipboard', { configurable: true,
      value: { writeText: async (value) => { window.copiedRevocationDiagnostic = value; } } });
  });
  await technical.locator('[data-action="copy-error-diagnostics"]').click();
  await page.waitForFunction(() => window.copiedRevocationDiagnostic !== null);
  const copied = await page.evaluate(() => window.copiedRevocationDiagnostic);
  assert.equal(copied, await report.textContent());
  assert.doesNotMatch(copied, /private-redis-key/);
  const diagnostic = JSON.parse(copied);
  assert.deepEqual(diagnostic.diagnostics.snapshotRevocation, expected);
  assert.equal(diagnostic.serverRequestId, revocationRequestId);
}

test('pending snapshot revocation keeps the Save ACK, localizes the warning and skips Publish', async () => {
  await withClient(writeViewport, async ({ page, expectRequest, writes }) => {
    const first = await openWriteFixture(page, 'publication');
    await seedRevocationSession(page);
    const publish = writeAction(page, 'publish-snapshot');
    const saved = await saveWithPendingRevocation(page, expectRequest, first);
    const savedHash = saved.specHash;
    const warning = page.locator('#cmdp-designer-publication-notice .notice.warning');
    await warning.waitFor();
    await assertVisible(warning, writeViewport);
    assert.match(await warning.innerText(), /Template saved.*complete revocation/);
    assert.deepEqual(writes.map(({ method }) => method), ['PUT']);
    assert.deepEqual(await page.evaluate(() => {
      const { specHash, version } = window.remediation.state.selectedTemplate;
      return [specHash, version];
    }), [savedHash, 2]);
    await page.locator('#cmdp-language').selectOption('ru');
    assert.match(await warning.innerText(), /Шаблон сохранён.*завершить отзыв/);
    assert.match(await warning.innerText(), /Redis не ответил за 2000 мс/);
    expectDesignerReload(expectRequest, [saved], saved.code);
    await page.evaluate(() => { void window.remediation.loadDesigner(); });
    await warning.waitFor();
    await copyRevocationDetails(page, page.locator('#cmdp-designer-publication-notice'), committedRevocation);
    await openSection(page, 'cache');
    assert.equal(await warning.isVisible(), true);
    await openSection(page, 'publication');

    const blockedSave = expectRequest('PUT', templateApi + '/write-a');
    const blockedBaseline = expectRequest('GET', writePublishPath);
    await publish.click();
    await blockedSave.received;
    blockedSave.respond({ success: true, template: saved, snapshotRevocationPending: false, executionValidation: { executable: true } });
    await blockedBaseline.received;
    blockedBaseline.respond({ success: false, code: 'snapshot_revocation_pending' }, 409);
    await page.waitForFunction(() => window.remediation.state.pendingTemplateWrites.size === 0);
    assert.equal(await warning.isVisible(), true);
    assert.deepEqual(writes.map(({ method }) => method), ['PUT', 'PUT']);

    const retry = expectRequest('PUT', templateApi + '/write-a');
    const baseline = expectRequest('GET', writePublishPath);
    const publication = expectRequest('POST', writePublishPath);
    await publish.click();
    const next = await retry.received;
    assert.equal(next.body.expectedSpecHash, savedHash);
    const freshHash = 'd'.repeat(64);
    retry.respond({ success: true, template: { ...first, ...next.body, specHash: freshHash, version: 3 },
      snapshotRevocationPending: false, executionValidation: { executable: true } });
    await baseline.received;
    baseline.respond(publishBaselineResponse(freshHash));
    const { body: published } = await publication.received;
    assert.deepEqual(published, { params: writePublishParams, savedSpecHash: freshHash, publishBaseline });
    const read = expectRequest('GET', writeSnapshotPath);
    const confirmed = snapshotPublicationResponse(first.code, published.params, freshHash);
    publication.respond(confirmed);
    assertSnapshotReadRequest(await read.received, writePublishParams);
    read.respond(snapshotReadResponse(confirmed));
    await page.locator('button[data-action="publish-snapshot"]:enabled').waitFor();
    await page.getByText('Снимок записан.', { exact: true }).waitFor();
    await page.getByText('Отчёт доступен по ссылке.', { exact: true }).waitFor();
    assert.equal(await warning.count(), 0);
  });
});

test('metadata Save checks revocation using the same root and typed parameters without publishing', async () => {
  await withClient(writeViewport, async ({ page, expectRequest, writes }) => {
    const first = await openWriteFixture(page, 'publication', typedPublishParamSpec);
    await seedRevocationSession(page);
    let saved = await saveWithPendingRevocation(page, expectRequest, first);
    const container = page.locator('#cmdp-designer-publication-notice');
    const warning = container.locator('.notice.warning');
    for (const outcome of ['blocked', 'unavailable', 'stale', 'confirmed']) {
      await page.evaluate(() => {
        window.remediation.state.designerSection = 'template';
        window.remediation.renderDesigner();
      });
      await page.locator('#cmdp-description').fill('Metadata: ' + outcome);
      const save = expectRequest('PUT', templateApi + '/' + first.code);
      const baseline = expectRequest('GET', writePublishPath);
      await writeAction(page, 'save-template').click();
      const { body } = await save.received;
      assert.equal(body.expectedSpecHash, saved.specHash);
      assert.equal(body.description, 'Metadata: ' + outcome);
      saved = { ...saved, ...body, version: saved.version + 1 };
      save.respond({ success: true, template: saved, snapshotRevocationPending: false, executionValidation: { executable: true } });
      const { root, query } = await baseline.received;
      assert.equal(root, writeRoot);
      assert.deepEqual(JSON.parse(query.get('snapshotParams')), Object.entries(typedPublishParams));
      if (outcome === 'blocked') baseline.respond({ success: false, code: 'snapshot_revocation_pending' }, 409);
      else if (outcome === 'unavailable') baseline.respond({ success: false, code: 'snapshot_storage_unavailable' }, 503);
      else baseline.respond(publishBaselineResponse(outcome === 'stale' ? first.specHash : saved.specHash));
      await page.waitForFunction(() => window.remediation.state.pendingTemplateWrites.size === 0);
      assert.equal(await warning.isVisible(), outcome !== 'confirmed');
    }
    assert.deepEqual(writes.map(({ method }) => method), Array(5).fill('PUT'));
  });
});

for (const change of ['session', 'access context']) {
  test(`Designer discards prior revocation details when the ${change} changes`, async () => {
    await withClient(writeViewport, async ({ page, expectRequest }) => {
      const first = await openWriteFixture(page, 'publication');
      await seedRevocationSession(page);
      const saved = await saveWithPendingRevocation(page, expectRequest, first);
      expectDesignerReload(expectRequest, [saved], saved.code,
        change === 'session' ? '2'.repeat(64) : revocationSessionIdentity,
        change === 'access context' ? { ...revocationSession, tenant: 'other' } : revocationSession);
      await page.evaluate(() => window.remediation.loadDesigner());
      await page.waitForFunction(() => window.remediation.state.sessionIdentity &&
        window.remediation.state.templatePublicationNotices.size === 0);
      assert.equal(await page.locator('#cmdp-designer-publication-notice [data-ui-error-diagnostics]').count(), 0);
    });
  });
}

test('pending snapshot revocation remains visible and copyable after Delete reloads the template list', async () => {
  await withClient(writeViewport, async ({ page, expectRequest, writes }) => {
    const first = await openWriteFixture(page, 'templates');
    await seedRevocationSession(page);
    await page.locator('#cmdp-language').selectOption('ru');
    page.once('dialog', (dialog) => dialog.accept());
    const remove = expectRequest('DELETE', templateApi + '/' + first.code);
    const deleteButton = page.locator('[data-action="delete-template"][data-code="write-a"]');
    await deleteButton.click();
    await remove.received;
    expectDesignerReload(expectRequest, []);
    remove.respond({ success: true, snapshotRevocationPending: true,
      diagnostics: { snapshotRevocation: committedRevocation }
    }, 200, { 'X-Request-ID': revocationRequestId });
    const notice = page.locator('#cmdp-designer-current-notice');
    const warning = notice.getByText(/Шаблон удалён, но отзыв опубликованного снимка не подтверждён/);
    await warning.waitFor();
    await assertVisible(warning, writeViewport);
    assert.match(await warning.innerText(), /Redis не ответил за 2000 мс/);
    assert.equal(await deleteButton.count(), 0);
    await copyRevocationDetails(page, notice, committedRevocation);
    assert.deepEqual(writes.map(({ method }) => method), ['DELETE']);
  });
});

for (const [phase, cause, templateOutcome, message, markerOutcome] of [
  ['state_read', 'timeout', 'not_started', 'Шаблон не изменён. Redis не ответил за 2000 мс.'],
  ['pending_write', 'access_denied', 'not_started', 'Шаблон не изменён. Redis отказал в доступе. Redis отклонил запись маркера отзыва.', 'rejected'],
  ['blocked', 'previous_revocation_pending', 'not_started', 'Шаблон не изменён. Предыдущий отзыв снимка ещё не завершён. Обратитесь к администратору.'],
  ['finalize', 'access_denied', 'rejected', 'CMDBuild отклонил изменение шаблона. Redis отказал в доступе.'],
  ['finalize', 'mutation_unconfirmed', 'unconfirmed', 'Не удалось подтвердить, изменился ли шаблон. Не удалось подтвердить отзыв снимка. Перед повтором операции обратитесь к администратору.']
]) {
  test(`Designer distinguishes snapshot revocation ${phase}/${templateOutcome}`, async () => {
    await withClient(writeViewport, async ({ page, expectRequest, writes }) => {
      await openWriteFixture(page, 'publication');
      await page.locator('#cmdp-language').selectOption('ru');
      const save = expectRequest('PUT', templateApi + '/write-a');
      await writeAction(page, 'publish-snapshot').click();
      await save.received;
      const revocation = { phase, cause, operationId: revocationOperationId, templateOutcome,
        ...(markerOutcome ? { markerOutcome } : {}),
        ...(cause === 'timeout' ? { timeoutMs: 2000 } : {}) };
      save.respond({ success: false, ...(phase === 'finalize' ? {} : { code: 'snapshot_revocation_unavailable' }),
        diagnostics: { snapshotRevocation: revocation } }, phase === 'finalize' ? 502 : 503, { 'X-Request-ID': revocationRequestId });
      const alert = page.locator('#cmdp-designer-current-notice').getByRole('alert');
      await alert.waitFor();
      await assertVisible(alert, writeViewport);
      assert.equal(await alert.innerText(), message);
      assert.deepEqual(writes.map(({ method }) => method), ['PUT']);
    });
  });
}

test('copy truncation retains only allowlisted snapshot revocation fields', () => {
  const helpers = createUiRequestDiagnostics();
  const { timeoutMs, ...committed } = committedRevocation;
  const rootFailure = { incidentId: revocationRequestId, cause: 'timeout', timeoutMs, failedAt: '2026-12-07T12:00:00.123Z' };
  const expected = { ...committed, cause: 'backoff', retryAfterMs: 4000, blockingOperationIds: [revocationOperationId], rootFailure };
  const copied = helpers.serialize({
    method: 'DELETE', responseExcerpt: 'x'.repeat(4096),
    diagnostics: {
      errors: Array.from({ length: 16 }, () => ({ message: 'x'.repeat(512), limitName: 'y'.repeat(512) })),
      snapshotRevocation: { ...expected, blockingOperationIds: ['private-redis-key', revocationOperationId],
        rootFailure: { ...rootFailure, key: 'private-redis-key' }, stateKeys: ['private-redis-key'] }
    }
  });
  assert.doesNotMatch(copied, /private-redis-key/);
  assert.ok(Buffer.byteLength(copied) <= 16384);
  assert.equal(JSON.parse(copied).truncated, true);
  assert.deepEqual(JSON.parse(copied).diagnostics.snapshotRevocation, expected);
});

for (const change of ['draft', 'template']) {
  test(`Designer does not publish when the ${change} changes during the baseline GET`, async () => {
    await withClient(writeViewport, async ({ page, expectRequest, writes }) => {
      const first = await openWriteFixture(page, 'publication');
      const save = expectRequest('PUT', templateApi + '/write-a');
      const baseline = expectRequest('GET', writePublishPath);
      const publish = writeAction(page, 'publish-snapshot');
      await assertVisible(publish, writeViewport);
      await publish.click();
      const { body } = await save.received;
      const savedHash = 'c'.repeat(64);
      save.respond({ success: true, template: { ...first, ...body, specHash: savedHash }, executionValidation: { executable: true } });
      const baselineRequest = await baseline.received;
      assert.equal(baselineRequest.root, 'Writes_QueryTool');
      assert.equal(baselineRequest.body, null);
      assert.equal(await publish.isDisabled(), true);

      if (change === 'draft') {
        await page.locator('#cmdp-publish-public-d2-source').check();
      } else {
        await openSection(page, 'templates');
        await selectWriteFixture(page, expectRequest, 'write-b');
      }
      baseline.respond(publishBaselineResponse(savedHash));
      await page.waitForFunction(() => window.remediation.state.pendingTemplateWrites.size === 0);

      assert.deepEqual(writes.map(({ method, path }) => [method, path]), [['PUT', templateApi + '/write-a']]);
      if (change === 'draft') {
        const warning = page.getByText(/Save and publish the current draft/);
        await assertVisible(warning, writeViewport);
        assert.equal(await page.locator('#cmdp-publish-public-d2-source').isChecked(), true);
        assert.equal(await publish.isEnabled(), true);
      } else {
        assert.equal(await page.evaluate(() => window.remediation.state.selectedTemplate.code), 'write-b');
        assert.equal(await page.getByText('Snapshot written.', { exact: true }).count(), 0);
      }
    });
  });
}

test('pending writes for the same template code in different roots do not unlock or amend each other', async () => {
  await withClient(writeViewport, async ({ page, expectRequest }) => {
    const first = await openWriteFixture(page, 'template');
    const button = writeAction(page, 'save-template');
    const writeA = expectRequest('PUT', templateApi + '/write-a');
    await button.click();
    const requestA = await writeA.received;
    const second = { ...first, description: 'Other root version', specHash: 'b'.repeat(64) };
    await page.evaluate((template) => {
      const ui = window.remediation;
      ui.state.root = 'Other_QueryTool';
      ui.state.templates = [template];
      ui.state.selectedTemplate = structuredClone(template);
      ui.hydrateDesignerStateFromTemplate({ replaceRunParams: true });
      ui.renderDesigner();
    }, second);
    assert.equal(await button.isEnabled(), true);
    const writeB = expectRequest('PUT', templateApi + '/write-a');
    await button.click();
    const requestB = await writeB.received;
    assert.notEqual(requestA.root, requestB.root);
    assert.equal(requestB.body.expectedSpecHash, second.specHash);

    writeA.respond({ success: true, template: { ...first, description: 'Do not copy across roots', specHash: 'c'.repeat(64) } });
    await page.waitForFunction(() => window.remediation.state.pendingTemplateWrites.size === 1);
    assert.equal(await button.isDisabled(), true);
    assert.equal(await page.locator('#cmdp-description').inputValue(), second.description);
    writeB.respond({ success: true, template: { ...second, description: 'Other root ACK', specHash: 'd'.repeat(64) } });
    await openSection(page, 'templates');
    const cell = page.getByRole('cell', { name: 'Other root ACK' });
    await cell.waitFor();
    assert.ok((await cell.boundingBox()).height > 0);
    assert.equal(await button.count(), 0);
  });
});

test('Save unlocks transfer actions without replacing transfer inputs or prepared import', async () => {
  await withClient(writeViewport, async ({ page, expectRequest }) => {
    const first = await openWriteFixture(page, 'templates');
    const prepare = expectRequest('POST', '/cmdbuild/custom-api/template-transfer/prepare');
    const fileName = 'independent.cmdp-template.json';
    await page.locator('#cmdp-transfer-file').setInputFiles({ name: fileName, mimeType: 'application/json', buffer: Buffer.from('{}') });
    await page.locator('#cmdp-transfer-code').fill('transfer-target');
    const description = page.locator('#cmdp-transfer-description');
    await description.fill('Keep this import description');
    await page.locator('#cmdp-transfer-overrides').fill('[{"path":"$.spec.example","value":"kept"}]');
    await writeAction(page, 'template-transfer-prepare').click();
    const prepared = await prepare.received;
    prepare.respond({ success: true, template: { code: prepared.body.targetCode, spec: first.spec },
      checks: { status: 'ready', issues: [], environmentReferences: [] }, changes: {} });
    const stage = writeAction(page, 'template-transfer-stage');
    await page.locator('button[data-action="template-transfer-stage"]:enabled').waitFor();
    const overrides = await page.locator('#cmdp-transfer-overrides').inputValue();
    await openSection(page, 'template');
    const save = expectRequest('PUT', templateApi + '/write-a');
    await writeAction(page, 'save-template').click();
    const { body } = await save.received;
    await openSection(page, 'templates');
    const originalInput = await description.elementHandle();
    for (const action of ['export', 'prepare', 'stage']) assert.equal(await writeAction(page, 'template-transfer-' + action).isDisabled(), true);
    await description.focus();
    await description.evaluate((field) => field.setSelectionRange(5, 9));
    save.respond({ success: true, template: { ...first, ...body, specHash: 'c'.repeat(64) }, executionValidation: { executable: true } });
    await page.locator('button[data-action="template-transfer-stage"]:enabled').waitFor();
    for (const action of ['export', 'prepare']) assert.equal(await writeAction(page, 'template-transfer-' + action).isEnabled(), true);
    assert.equal(await stage.isVisible(), true);
    assert.ok((await stage.boundingBox()).height > 0);
    assert.equal(await originalInput.evaluate((field) => field === document.activeElement), true);
    assert.deepEqual(await description.evaluate((field) => [field.selectionStart, field.selectionEnd]), [5, 9]);
    assert.equal(await description.inputValue(), 'Keep this import description');
    assert.equal(await page.locator('#cmdp-transfer-overrides').inputValue(), overrides);
    assert.equal(await page.locator('#cmdp-transfer-code').inputValue(), 'transfer-target');
    assert.equal(await page.getByText(fileName, { exact: true }).isVisible(), true);
  });
});

test('Designer rereads the selected template explicitly and asks before discarding local edits', async () => {
  await withClient(writeViewport, async ({ page, expectRequest, writes }) => {
    const first = await openWriteFixture(page, 'template');
    await page.locator('#cmdp-description').fill('Unsaved local description');
    await openSection(page, 'templates');
    assert.equal(await writeAction(page, 'save-template').count(), 0);
    assert.equal(await writeAction(page, 'refresh').count(), 0);
    const row = page.locator('[data-action="select-template"][data-code="write-a"]');
    page.once('dialog', (dialog) => dialog.dismiss());
    await row.click();
    await openSection(page, 'template');
    assert.equal(await page.locator('#cmdp-description').inputValue(), 'Unsaved local description');
    await openSection(page, 'templates');
    const reload = expectRequest('GET', templateApi + '/' + first.code);
    const versions = expectRequest('GET', templateApi + '/' + first.code + '/versions');
    page.once('dialog', (dialog) => dialog.accept());
    await row.click();
    await reload.received;
    const fresh = { ...first, description: 'Changed on CMDBuild', specHash: 'e'.repeat(64) };
    reload.respond({ success: true, template: fresh });
    await versions.received;
    versions.respond({ success: true, data: [] });
    await page.getByRole('cell', { name: fresh.description }).waitFor();
    await openSection(page, 'template');
    assert.equal(await page.locator('#cmdp-description').inputValue(), fresh.description);
    assert.equal(await writeAction(page, 'save-template').innerText(), 'Save template');
    assert.equal(writes.length, 0);
  });
});

for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
  test(`Assistant Apply and Extraction show draft-only Widget results at ${viewport.width}px`, async () => {
    await withClient(viewport, async ({ page, expectRequest, writes }) => {
      const saved = draftWithArchive();
      await openWidgetTemplate(page, 'extraction', saved);
      const source = page.locator('#cmdp-extraction-source');
      const extractButton = page.locator('[data-action="extract-template"]');
      assert.equal(await source.inputValue(), 'archive');
      assert.equal(await extractButton.isEnabled(), true, 'old draft would otherwise be executable');
      await page.locator('[data-designer-section="assistant"]').click();
      const applyStatus = page.locator('[data-assistant-flow-apply-status]');
      const applyButton = page.getByRole('button', { name: 'Применить цепочку', exact: true });
      const initialReason = applyStatus.filter({ hasText: 'Сначала сформируйте поток данных.' });
      await initialReason.waitFor();
      await assertVisible(initialReason, viewport);
      assert.equal(await applyButton.count(), 0);
      assert.deepEqual(writes, []);

      const apply = expectRequest('POST', applyPath);
      const outputBindings = await prepareWidgetFlow(page, expectRequest);
      const applied = await apply.received;
      assert.equal(await applyButton.count(), 0);
      await assertVisible(applyStatus, viewport);
      assert.match(await applyStatus.innerText(), /Применяем цепочку/);
      assert.doesNotMatch(await applyStatus.innerText(), /Цепочка применена|Изменения готовы/);
      assert.equal(applied.body.root, widgetRoot);
      assert.equal(applied.body.templateCode, widgetTemplate.code);
      assert.equal(applied.body.baseSpecHash, widgetTemplate.specHash);
      assert.deepEqual(applied.body.assistantOutputBindings, outputBindings);
      assert.deepEqual(applied.body.assistantObjectFlowIntent, widgetIntent);
      assert.deepEqual(applied.body.currentSpec.steps, saved.steps);
      assert.deepEqual(applied.body.flow, widgetFlow);
      const compiled = compileAppliedFlow(applied);
      await page.locator('[data-designer-section="extraction"]').click();
      const editor = page.locator('#cmdp-extraction-editor');
      const status = (state) => editor.locator(`[data-extraction-status][data-extraction-state="${state}"]`);
      const table = editor.locator('table');
      await status('apply-pending').filter({ hasText: 'Применяем цепочку' }).waitFor();
      await assertVisible(status('apply-pending'), viewport);
      assert.equal(await source.inputValue(), 'archive');
      assert.equal(await extractButton.isDisabled(), true);
      await extractButton.dispatchEvent('click');
      assert.equal(writes.filter((call) => call.path === extractionPath).length, 0, 'pending Apply cannot extract the old draft');

      apply.respond({ success: true, action: 'object-flow-apply', spec: compiled, specHash: 'unsaved-widget-spec' });
      await status('not-started').filter({ hasText: 'Данные ещё не извлечены.' }).waitFor();
      await assertVisible(status('not-started'), viewport);
      assert.equal(await table.count(), 0);
      assert.equal(await source.inputValue(), 'widgets');
      assert.deepEqual(await source.locator('option').evaluateAll((options) => options.map((option) => option.value)), ['widgets']);
      assert.deepEqual(await source.locator('option:checked').allTextContents(), [widgetBlock.name]);
      assert.equal(await extractButton.isEnabled(), true);
      const unsaved = page.locator('[data-authoring-unsaved]');
      await assertVisible(unsaved, viewport);
      await page.locator('[data-designer-section="assistant"]').click();
      const appliedStatus = applyStatus.filter({ hasText: 'Цепочка применена к черновику. Данные ещё не извлечены.' });
      await assertVisible(appliedStatus, viewport);
      assert.equal(await applyButton.count(), 0);
      await page.locator('[data-designer-section="extraction"]').click();

      const extract = expectRequest('POST', extractionPath);
      await extractButton.click();
      assertWidgetExtractionRequest(await extract.received, compiled);
      await status('running').filter({ hasText: `Извлекаем данные: ${widgetBlock.name}` }).waitFor();
      await assertVisible(status('running'), viewport);
      assert.equal(await extractButton.isDisabled(), true, 'in-flight extraction cannot be repeated');
      const extractBox = await extractButton.boundingBox();
      assert.ok(extractBox);
      await page.mouse.click(extractBox.x + extractBox.width / 2, extractBox.y + extractBox.height / 2);
      assert.equal(await page.getByText(/Изменения готовы/).count(), 0, 'running status replaces the old Apply notice');
      assert.equal(await table.count(), 0);
      await assertVisible(unsaved, viewport);
      extract.respond(widgetExtractionResult(widgetRows));
      await status('rows').filter({ hasText: 'получено строк: 2' }).waitFor();
      await assertVisible(status('rows'), viewport);
      assert.equal(await extractButton.isDisabled(), false);
      assert.equal(await table.locator('tbody tr').count(), 2);
      for (const [index, card] of widgetRows.entries()) {
        const row = table.locator('tbody tr').nth(index);
        await assertVisible(row, viewport);
        assert.deepEqual(await row.getByRole('cell').allTextContents(), [String(card._id), card.Code, card.Description]);
      }

      let extractionCount = 1;
      if (viewport.width === 1280) {
        const technical = editor.locator('[data-ui-error-diagnostics]');
        await technical.locator('summary').click();
        const report = technical.locator('[data-ui-diagnostic-report]');
        await assertVisible(report, viewport);
        const captured = JSON.parse(await report.innerText());
        assert.equal(captured.assistantTrace.mode, 'Basic');
        assert.equal(captured.diagnostics.className, 'Widget');
        assert.equal(captured.diagnostics.filterCount, 1, 'trace counts the compiled match-all rule');
        assert.equal(captured.diagnostics.steps[0].rows, 2);
        assert.equal(captured.diagnostics.steps[0].restCalls, 1);
        assert.equal(captured.diagnostics.steps[0].elapsedMs, 17);
        assert.doesNotMatch(await report.innerText(), /W-001|W-002|Первый виджет|Второй виджет/);

        const missing = widgetExtractionResult([]);
        missing.result.tables = [{ name: 'unselected', columns: ['Description'], rows: [{ Description: 'Wrong source' }] }];
        const limit = { source: 'template-execution', limitHit: true, limitName: 'maxRows', configuredLimit: 1,
          returned: 1, truncated: true, reason: 'selection-row-limit' };
        for (const [state, expectedText, response, httpStatus, rowCount] of [
          ['empty', 'получено строк: 0', widgetExtractionResult([]), 200, 0],
          ['missing-result', 'Ответ не содержит выбранный результат', missing, 200, 0],
          ['limited', 'Результат ограничен.', widgetExtractionResult(widgetRows.slice(0, 1), [limit]), 200, 1],
          ['error', 'Не удалось извлечь данные', { success: false, code: 'fixture_extraction_failed', message: 'Нет доступа к Widget.' }, 422, 0]
        ]) {
          const next = expectRequest('POST', extractionPath);
          await extractButton.click();
          assertWidgetExtractionRequest(await next.received, compiled);
          extractionCount++;
          await status('running').waitFor();
          assert.equal(await table.count(), 0, 'a new run clears stale rows before the response');
          next.respond(response, httpStatus);
          await status(state).filter({ hasText: expectedText }).waitFor();
          await assertVisible(status(state), viewport);
          assert.equal(await extractButton.isDisabled(), false);
          assert.equal(await table.locator('tbody tr').filter({ hasText: /W-00[12]/ }).count(), rowCount);
          assert.equal(await editor.getByText('Wrong source', { exact: true }).count(), 0, 'never show a fallback table for a missing source');
          assert.equal(await page.getByText(/Изменения готовы/).count(), 0);
          if (state === 'limited') {
            await technical.locator('summary').click();
            assert.deepEqual(JSON.parse(await report.innerText()).diagnostics.limits, [limit]);
          }
        }
      }
      assert.deepEqual(writes.map((call) => [call.method, call.path]), [
        ['POST', semanticPath], ['POST', semanticPath], ['POST', flowPath], ['POST', applyPath],
        ...Array.from({ length: extractionCount }, () => ['POST', extractionPath])
      ], 'no persistence, implicit extraction, duplicate extraction or extra Assistant calls');
    });
  });
}

test('Extraction explains why it cannot run with no executable source', async () => {
  const viewport = { width: 1280, height: 900 };
  await withClient(viewport, async ({ page, writes }) => {
    await openWidgetTemplate(page, 'extraction');
    const reason = page.locator('[data-extraction-status][data-extraction-state="no-source"]')
      .filter({ hasText: 'Нет выбранного исполняемого результата.' });
    await reason.waitFor();
    await assertVisible(reason, viewport);
    assert.equal(await page.locator('[data-action="extract-template"]').isDisabled(), true);
    assert.deepEqual(writes, []);
  });
});

test('Apply keeps a still-executable non-default Extraction source but clears old rows', async () => {
  const viewport = { width: 1280, height: 900 };
  await withClient(viewport, async ({ page, expectRequest }) => {
    const blocks = [archiveBlock, widgetBlock];
    await openWidgetTemplate(page, 'extraction', draftWithBothSources(), { ...widgetIntent, blocks });
    const source = page.locator('#cmdp-extraction-source');
    assert.equal(await source.inputValue(), 'archive');
    await source.selectOption('widgets');
    const extract = expectRequest('POST', extractionPath);
    await page.locator('[data-action="extract-template"]').click();
    assert.equal((await extract.received).query.get('extractionSource'), 'widgets');
    extract.respond(widgetExtractionResult(widgetRows));
    await page.getByRole('cell', { name: 'W-001' }).waitFor();
    await page.locator('[data-designer-section="assistant"]').click();
    const apply = expectRequest('POST', applyPath);
    await prepareWidgetFlow(page, expectRequest, { flow: combinedWidgetFlow, blocks });
    const applied = await apply.received;
    await page.locator('[data-designer-section="extraction"]').click();
    assert.equal(await page.getByRole('cell', { name: 'W-001' }).count(), 0);
    apply.respond({ success: true, spec: compileAppliedFlow(applied) });
    const status = page.locator('[data-extraction-state="not-started"]');
    await status.waitFor();
    await assertVisible(status, viewport);
    assert.equal(await source.inputValue(), 'widgets');
    assert.equal(await page.getByRole('cell', { name: 'W-001' }).count(), 0);
  });
});

test('Apply error stays visible after navigating to Extraction and does not replace the draft', async () => {
  const viewport = { width: 1280, height: 900 };
  await withClient(viewport, async ({ page, expectRequest, writes }) => {
    const saved = draftWithArchive();
    await openWidgetTemplate(page, 'assistant', saved);
    const apply = expectRequest('POST', applyPath);
    const applyButton = page.locator('[data-action="assistant-flow-apply"]');
    await prepareWidgetFlow(page, expectRequest);
    await apply.received;
    await page.locator('[data-designer-section="extraction"]').click();
    const unsavedBefore = await page.locator('[data-authoring-unsaved]').count();
    apply.respond({ success: false, code: 'object_flow_invalid', message: 'Поток данных не прошёл проверку.' }, 422);
    const error = page.locator('[data-authoring-operation-message]').filter({ hasText: 'Поток данных не прошёл проверку.' });
    await error.waitFor();
    await assertVisible(error, viewport);
    await page.locator('[data-ui-error-diagnostics] summary').click();
    assert.equal(JSON.parse(await page.locator('[data-ui-diagnostic-report]').innerText()).code, 'object_flow_invalid');
    assert.equal(await page.locator('#cmdp-extraction-source').inputValue(), 'archive');
    assert.equal(await page.locator('[data-action="extract-template"]').isEnabled(), true);
    assert.equal(await page.locator('[data-authoring-unsaved]').count(), unsavedBefore);
    assert.deepEqual(await page.evaluate(() => window.remediation.state.selectedTemplate.spec.steps), saved.steps);
    await page.locator('[data-designer-section="assistant"]').click();
    await assertVisible(error, viewport);
    assert.equal(await applyButton.count(), 0);
    assert.deepEqual(writes.map((call) => call.path), [semanticPath, semanticPath, flowPath, applyPath]);
  });
});

test('Assistant leaves a generated flow in review when the API denies Apply', async () => {
  const viewport = { width: 1280, height: 900 };
  await withClient(viewport, async ({ page, expectRequest, writes }) => {
    const saved = draftWithArchive();
    await openWidgetTemplate(page, 'assistant', saved);
    await prepareWidgetFlow(page, expectRequest, { canApply: false });
    await page.locator('[data-assistant-flow-proposal]').waitFor();
    assert.equal(await page.locator('[data-action="assistant-flow-apply"]').count(), 0);
    assert.deepEqual(await page.evaluate(() => window.remediation.state.selectedTemplate.spec.steps), saved.steps);
    assert.deepEqual(writes.map(({ path }) => path), [semanticPath, semanticPath, flowPath]);
  });
});

test('Extraction source A → B drops shown rows and ignores the late A response', async () => {
  const viewport = { width: 1280, height: 900 };
  await withClient(viewport, async ({ page, expectRequest, writes }) => {
    await openWidgetTemplate(page, 'extraction', draftWithBothSources());
    const source = page.locator('#cmdp-extraction-source');
    const extract = page.locator('[data-action="extract-template"]');
    const table = page.locator('#cmdp-extraction-editor table');
    async function start(alias) {
      const request = expectRequest('POST', extractionPath);
      await extract.click();
      assert.equal((await request.received).query.get('extractionSource'), alias);
      return request;
    }
    const first = await start('archive');
    const bothTables = widgetExtractionResult([{ Code: 'Wrong B from A' }]);
    bothTables.result.tables.unshift({ name: 'archive', columns: ['Code', 'Description'], rows: [{ Code: 'Only A', Description: 'Архивная карточка Widget' }] });
    first.respond(bothTables);
    const aRow = table.getByRole('row').filter({ hasText: 'Only A' });
    await aRow.waitFor();
    await assertVisible(aRow, viewport);

    await source.selectOption('widgets');
    await page.locator('[data-extraction-state="not-started"]').waitFor();
    assert.equal(await table.count(), 0, 'B never renders the B table piggybacked on completed A');
    await source.selectOption('archive');
    assert.equal(await table.count(), 0, 'returning to A does not restore discarded rows');
    const lateA = await start('archive');
    assert.equal(await source.isEnabled(), true);
    await source.selectOption('widgets');
    assert.equal(await extract.isEnabled(), true);
    const currentB = await start('widgets');
    const ack = page.waitForResponse((response) => new URL(response.url()).pathname === extractionPath);
    lateA.respond(bothTables);
    await (await ack).finished();
    await page.waitForTimeout(100);
    assert.equal(await page.locator('[data-extraction-state="running"]').count(), 1, 'stale A must not clear the B operation');
    assert.equal(await table.count(), 0);
    currentB.respond(widgetExtractionResult(widgetRows));
    const bRow = table.getByRole('row').filter({ hasText: 'W-001' });
    await bRow.waitFor();
    await assertVisible(bRow, viewport);
    assert.equal(await table.getByText('Wrong B from A').count(), 0);
    assert.deepEqual(writes.map((call) => call.query.get('extractionSource')), ['archive', 'archive', 'widgets']);
  });
});

for (const change of ['root', 'session', 'editor', 'template', 'base revision', 'input revision', 'spec', 'action', 'generation', 'proposal', 'intent', 'bindings']) {
  test(`Apply ignores stale ${change} ownership after section navigation`, async () => {
    const viewport = { width: 1280, height: 900 };
    await withClient(viewport, async ({ page, expectRequest }) => {
      const saved = draftWithArchive();
      await openWidgetTemplate(page, 'assistant', saved);
      const apply = expectRequest('POST', applyPath);
      await prepareWidgetFlow(page, expectRequest);
      const sent = await apply.received;
      await page.locator('[data-designer-section="extraction"]').click();
      await page.locator('[data-extraction-state="apply-pending"]').waitFor();
      await page.evaluate((change) => {
        const { state, renderDesigner } = window.remediation;
        if (change === 'root') { const root = state.root; state.root = 'Other_QueryTool'; state.root = root; }
        if (change === 'session') state.session = { ...state.session };
        if (change === 'editor') state.templateEditorInstance++;
        if (change === 'template') state.selectedTemplate.id++;
        if (change === 'base revision') state.selectedTemplate.specHash = 'new-saved-hash';
        if (change === 'input revision') state.uiDiagnosticRevision++;
        if (change === 'spec') state.selectedTemplate.spec.steps[0].limit = 35;
        if (change === 'action') state.uiDiagnosticAction = 'save-template';
        if (change === 'generation') state.uiDiagnosticGeneration++;
        if (change === 'proposal') state.assistantFlowProposal.publishedAlias = 'another';
        if (change === 'intent') state.assistantObjectFlowIntent.context = 'Different intent';
        if (change === 'bindings') state.assistantFlowOutputBindings[0].alias = 'another';
        state.message = { type: 'ok', text: 'Текущее состояние редактора' };
        renderDesigner();
      }, change);
      assert.equal(await page.locator('[data-action="extract-template"]').isEnabled(), true, 'stale Apply must not block current draft');
      const unsavedBefore = await page.locator('[data-authoring-unsaved]').count();
      apply.respond({ success: true, spec: compileAppliedFlow(sent) });
      await page.waitForFunction(() => window.remediation.state.assistantFlowApplyOperation === null);
      const source = page.locator('#cmdp-extraction-source');
      assert.equal(await source.inputValue(), 'archive');
      assert.equal(await page.locator('[data-authoring-unsaved]').count(), unsavedBefore);
      await assertVisible(page.getByText('Текущее состояние редактора', { exact: true }), viewport);
      assert.deepEqual(await page.evaluate(() => window.remediation.state.selectedTemplate.spec.steps),
        change === 'spec' ? [{ ...saved.steps[0], limit: 35 }] : saved.steps);
    });
  });
}

for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
  for (const language of ['ru', 'en']) {
    test(`invalid JSON permits only manual checkpoint retry in ${language} at ${viewport.width}px`, async () => {
      await withClient(viewport, async ({ page, expectRequest, writes }) => {
        await openSemanticPlan(page, language);
        const context = expectRequest('POST', semanticPath);
        await page.locator('[data-action="assistant-flow-prepare"]').click();
        const initial = await context.received;
        const checkpoint = { resumeId: initial.body.resumeId, stage: 'mcpContextReady', expiresAt: new Date(Date.now() + 60000).toISOString() };
        const plan = expectRequest('POST', semanticPath);
        context.respond({ success: true, checkpoint });
        assert.equal((await plan.received).body.stage, 'plan');
        plan.respond({ success: false, code: 'assistant_invalid_json', retryable: true, resume: checkpoint }, 502);
        const retry = page.locator('[data-action="assistant-flow-prepare-retry"]');
        await retry.waitFor();
        await assertVisible(retry, viewport);
        const rejected = page.locator('[data-assistant-flow-rejected]');
        await assertVisible(rejected, viewport);
        assert.match(await rejected.innerText(), language === 'ru' ? /Модель вернула текст вместо JSON-плана; результат не применен/ : /model returned text instead of a JSON plan; not applied/);
        assert.equal(await page.locator('[data-action="assistant-flow-apply"]').count(), 0);
        await page.waitForTimeout(100);
        assert.equal(writes.filter((call) => call.path === semanticPath).length, 2, 'no automatic retry');
        const manual = expectRequest('POST', semanticPath);
        await retry.click();
        const resumed = await manual.received;
        assert.equal(resumed.body.stage, 'plan');
        assert.equal(resumed.body.resumeId, initial.body.resumeId);
        assert.equal(resumed.root, initial.root);
        manual.respond({ success: false, code: 'assistant_invalid_json', retryable: false, resume: checkpoint }, 502);
        await page.waitForFunction(() => !window.remediation.state.assistantFlowBusy);
        assert.equal(await retry.count(), 0, 'server denial wins even with saved checkpoint');
        assert.equal(await page.evaluate(() => window.remediation.state.assistantFlowResume), null);
        assert.equal(await page.evaluate(() => window.remediation.state.assistantFlowSemanticPlan), null);
        await page.screenshot({ path: `/tmp/assistant-retry-${language}-${viewport.width}.png`, fullPage: true });
      });
    });
  }
}

for (const mode of ['missing', 'wrong-id', 'expired', 'wrong-stage', 'string-true', 'no-flag', 'auth', 'network']) {
  test(`semantic retry rejects ${mode} server contract`, async () => {
    await withClient({ width: 1280, height: 900 }, async ({ page, expectRequest, writes }) => {
      await openSemanticPlan(page);
      const pending = expectRequest('POST', semanticPath);
      await page.locator('[data-action="assistant-flow-prepare"]').click();
      const initial = await pending.received;
      const resume = { resumeId: mode === 'wrong-id' ? 'other' : initial.body.resumeId,
        stage: mode === 'wrong-stage' ? 'completed' : 'mcpContextReady',
        expiresAt: new Date(Date.now() + (mode === 'expired' ? -60000 : 60000)).toISOString() };
      if (mode === 'network') pending.fail();
      else pending.respond({ success: false, code: mode === 'auth' ? 'permission_denied' : 'assistant_invalid_json',
        ...(mode === 'no-flag' ? {} : { retryable: mode === 'string-true' ? 'true' : mode !== 'auth' }),
        resume: mode === 'missing' ? null : resume }, mode === 'auth' ? 403 : 502);
      await page.waitForFunction(() => !window.remediation.state.assistantFlowBusy);
      assert.equal(await page.locator('[data-action="assistant-flow-prepare-retry"]').count(), 0);
      assert.equal(await page.evaluate(() => window.remediation.state.assistantFlowResume), null);
      assert.equal(writes.filter((call) => call.path === semanticPath).length, 1);
    });
  });
}

for (const language of ['ru', 'en']) {
  for (const [code, retryable, summary] of [
    ['assistant_empty_response', true, { ru: 'Модель вернула пустой ответ; результат не применен.', en: 'The model returned an empty response; not applied.' }],
    ['assistant_output_truncated', false, { ru: 'Ответ модели обрезан; результат не применен.', en: 'The model response was truncated; not applied.' }],
    ['assistant_response_format_unsupported', false, { ru: 'Провайдер не поддерживает выбранный формат ответа; результат не применен.', en: 'The provider does not support the selected response format; not applied.' }]
  ]) {
    test(`${code} localized in ${language}, retryable=${retryable}`, async () => {
      await withClient({ width: 1280, height: 900 }, async ({ page, expectRequest }) => {
        await openSemanticPlan(page, language);
        const pending = expectRequest('POST', semanticPath);
        await page.locator('[data-action="assistant-flow-prepare"]').click();
        const initial = await pending.received;
        pending.respond({ success: false, code, retryable, resume: {
          resumeId: initial.body.resumeId, stage: 'mcpContextReady', expiresAt: new Date(Date.now() + 60000).toISOString()
        } }, 502);
        await page.waitForFunction(() => !window.remediation.state.assistantFlowBusy);
        const rejected = page.locator('[data-assistant-flow-rejected]');
        await assertVisible(rejected, { width: 1280 });
        assert.ok((await rejected.innerText()).includes(summary[language]));
        if (code === 'assistant_response_format_unsupported') assert.match(await rejected.innerText(), /assistant\.llm\.responseFormat/);
        if (code === 'assistant_output_truncated') {
          assert.match(await rejected.innerText(), /assistant\.llm\.maxTokens/);
          assert.match(await rejected.innerText(), language === 'ru' ? /автоматически не увеличиваются/ : /not increased automatically/);
        }
        assert.equal(await page.locator('[data-action="assistant-flow-prepare-retry"]').count(), Number(retryable));
        assert.match(await rejected.locator('h4').innerText(), retryable
          ? language === 'ru' ? /приостановлен/ : /paused/
          : language === 'ru' ? /отклонен/ : /rejected/);
      });
    });
  }
}

for (const ownership of ['generation', 'root', 'session']) {
  test(`semantic response cannot replace ${ownership} ownership`, async () => {
    await withClient({ width: 1280, height: 900 }, async ({ page, expectRequest }) => {
      await openSemanticPlan(page);
      const pending = expectRequest('POST', semanticPath);
      await page.locator('[data-action="assistant-flow-prepare"]').click();
      const initial = await pending.received;
      await page.evaluate((ownership) => {
        const state = window.remediation.state;
        if (ownership === 'generation') state.assistantFlowRequestGeneration++;
        if (ownership === 'root') { const root = state.root; state.root = 'Other_QueryTool'; state.root = root; }
        if (ownership === 'session') state.sessionInstance++;
        state.assistantFlowResume = null;
        state.assistantFlowBusy = true;
        state.assistantFlowFeedback = { summary: 'Current owner feedback' };
      }, ownership);
      const ack = page.waitForResponse((response) => new URL(response.url()).pathname === semanticPath);
      pending.respond({ success: false, code: 'assistant_invalid_json', retryable: true,
        resume: { resumeId: initial.body.resumeId, stage: 'mcpContextReady', expiresAt: new Date(Date.now() + 60000).toISOString() } }, 502);
      await ack;
      await page.waitForTimeout(100);
      assert.equal(await page.evaluate(() => window.remediation.state.assistantFlowFeedback.summary), 'Current owner feedback');
      assert.equal(await page.evaluate(() => window.remediation.state.assistantFlowResume), null);
      assert.equal(await page.evaluate(() => window.remediation.state.assistantFlowBusy), true, 'stale finally preserves current owner busy state');
    });
  });
}

test('semantic request cleanup releases its own busy state after edits or navigation without replacing newer diagnostics', async () => {
  for (const change of ['prompt', 'section']) {
    await withClient({ width: 1280, height: 900 }, async ({ page, expectRequest }) => {
      await openSemanticPlan(page, 'en');
      await page.locator('.assistant-template-system-prompts summary').click();
      await page.locator('[data-action="assistant-template-prompt-override"][data-template-assistant-prompt-key="objectFlowSemantic"]').click();
      const pending = expectRequest('POST', semanticPath);
      await page.locator('[data-action="assistant-flow-prepare"]').click();
      const initial = await pending.received;
      if (change === 'prompt') {
        await page.locator('.assistant-template-system-prompts summary').click();
        const prompt = page.locator('#cmdp-template-assistant-system-prompt-objectFlowSemantic');
        await assertVisible(prompt, { width: 1280 });
        await prompt.fill('New unsaved semantic prompt');
      } else {
        await page.locator('[data-designer-section="params"]').click();
      }
      await page.evaluate(() => { window.remediation.state.message = { type: 'warning', text: 'Newer local status' }; });
      const response = page.waitForResponse((response) => new URL(response.url()).pathname === semanticPath);
      pending.respond({ success: false, code: 'assistant_invalid_json', retryable: true, resume: {
        resumeId: initial.body.resumeId, stage: 'mcpContextReady', expiresAt: new Date(Date.now() + 60000).toISOString()
      } }, 502);
      await response;
      await page.waitForFunction(() => !window.remediation.state.assistantFlowBusy);
      assert.equal(await page.evaluate(() => window.remediation.state.message.text), 'Newer local status');
      assert.equal(await page.evaluate(() => window.remediation.state.assistantFlowSemanticPlan), null);
      if (change === 'section') await page.locator('[data-designer-section="assistant"]').click();
      assert.equal(await page.locator('[data-action="assistant-flow-prepare"]').isDisabled(), false);
      if (change === 'prompt') {
        await page.locator('.assistant-template-system-prompts summary').click();
        assert.equal(await page.locator('#cmdp-template-assistant-system-prompt-objectFlowSemantic').inputValue(), 'New unsaved semantic prompt');
      }
    });
  }
});

function reviewedD2Fixture(templateCode = 'write-a') {
  const versions = clientVersionConstants(fs.readFileSync(new URL('../../scripts/dev-proxy-server.mjs', import.meta.url), 'utf8'));
  const source = 'group: { class: container }';
  const proposal = {
    version: 3, semanticModelRevision: versions.D2_IMPORT_SEMANTIC_MODEL_REVISION,
    endpointProfileVersion: versions.D2_IMPORT_ENDPOINT_PROFILE_VERSION,
    proposalId: 'active-proposal', templateCode, deterministicSpecHash: 'b'.repeat(64),
    deterministicSpecRevision: versions.D2_IMPORT_DETERMINISTIC_SPEC_REVISION, signature: 'c'.repeat(64),
    sourceText: source, source: { hash: 'mock-source-hash', structureHash: 'structure', mappingContractHash: 'mapping' },
    template: {}, structure: { nodes: [], groups: [{ key: 'group', classKeys: ['container'] }], edges: [] },
    classes: [{ key: 'container' }],
    roles: [{ id: 'role-container', kind: 'class', key: 'container', visualKind: 'container', visualKindOptions: ['container'], elementKeys: ['group'] }],
    templateGrammar: { contexts: [{ key: 'group-context', roleId: 'role-container', parentContextKey: '', elementKeys: ['group'] }] },
    relationRules: [], endpointProfiles: [],
    structureTree: { version: versions.D2_IMPORT_STRUCTURE_TREE_VERSION, items: [
      { id: 'group', roleId: 'role-container', templateContextKey: 'group-context', templateElementKey: 'group', templateElementKeys: ['group'], parentId: '',
        mapping: { materialization: { kind: 'structural' }, primary: { labelTemplate: 'Current draft mapping' } } }
    ] }
  };
  return { source, proposal };
}

test('D2 source errors navigate by keyboard and pointer without editing the template', async () => {
  await withClient({ width: 390, height: 800 }, async ({ page, expectRequest, writes }) => {
    await openWriteFixture(page, 'diagram-assistant');
    const source = page.locator('#cmdp-diagram-import-source');
    const raw = '\r\n# заголовок 😀\r\n"😀Ж": ошибочный\r\nпоследняя строка';
    const normalized = raw.replaceAll('\r\n', '\n');
    await page.locator('#cmdp-diagram-import-file').setInputFiles({ name: 'preview.d2', mimeType: 'text/plain', buffer: Buffer.from(raw) });
    await page.waitForFunction((expected) => document.getElementById('cmdp-diagram-import-source').value === expected, normalized);
    const token = 'ошибочный';
    const position = (input, relative = 0) => ({ line: 3, column: 11 + Buffer.byteLength(token.slice(0, relative)),
      byte: Buffer.byteLength(input.slice(0, input.indexOf(token) + relative)) });
    const range = (input) => ({ start: position(input), end: position(input, token.length) });
    const expected = { start: normalized.indexOf(token), end: normalized.indexOf(token) + token.length };
    assert.deepEqual(await page.evaluate(({ source, range }) => window.remediation.diagramSourceSelectionRange(source, range),
      { source: raw, range: range(raw) }), expected);
    const analyze = expectRequest('POST', '/cmdbuild/custom-api/draft/diagram-import/analyze');
    await writeAction(page, 'diagram-import-analyze').click();
    const call = await analyze.received;
    assert.equal(call.body.d2Source, normalized);
    analyze.respond({ success: false, code: 'd2_import_parse_error', message: 'Invalid D2', errors: [
      { message: 'Located token', range: range(normalized) },
      { message: 'Located line', range: { start: { line: 4 } } },
      { message: 'No source location' }
    ] }, 422);
    const list = page.locator('[data-diagram-import-source-errors]');
    const target = list.getByRole('button', { name: 'Line 3, column 11' });
    await target.focus();
    await page.keyboard.press('Enter');
    async function selection() {
      return await source.evaluate((field) => ({ text: field.value.slice(field.selectionStart, field.selectionEnd),
        focused: document.activeElement === field }));
    }
    assert.deepEqual(await selection(), { text: token, focused: true });
    await list.getByRole('button', { name: 'Line 4', exact: true }).click();
    assert.deepEqual(await selection(), { text: 'последняя строка', focused: true });
    assert.equal(await list.getByRole('button').count(), 2);
    assert.equal(await list.getByText('No source location').count(), 1);
    assert.equal(await source.inputValue(), normalized);
    await source.press('End');
    await page.keyboard.type('!');
    assert.equal(await list.count(), 0);
    assert.deepEqual(writes.map(({ path }) => path), ['/cmdbuild/custom-api/draft/diagram-import/analyze']);
  });
});

test('D2 source preview uses renderer error coordinates and retains SVG navigation on retry', async () => {
  const { source: text, proposal } = reviewedD2Fixture();
  proposal.structureTree.items[0].mapping.materialization = { kind: 'stage', stageId: '' };
  const sourceText = '# 😀x\n' + text;
  await withClient(writeViewport, async ({ page, expectRequest }) => {
    await openWriteFixture(page, 'diagram-assistant');
    const field = page.locator('#cmdp-diagram-import-source');
    await field.fill(sourceText);
    const submit = async (preview, ir) => {
      const analyze = expectRequest('POST', '/cmdbuild/custom-api/draft/diagram-import/analyze');
      await writeAction(page, 'diagram-import-analyze').click();
      await analyze.received;
      analyze.respond({ success: true, proposal: { ...proposal, sourceText }, preview, ir });
    };
    await submit({ rendered: false, renderError: 'Renderer rejected source', sourceErrors: [
      { message: 'Renderer rejected source', range: { start: { line: 1, column: 7 } } }
    ] });
    await page.getByRole('button', { name: 'Line 1, column 7' }).click();
    assert.equal(await field.evaluate((element) => element.value.slice(element.selectionStart, element.selectionEnd)), 'x');
    await submit({ rendered: true, content: '<svg width="100" height="50"><rect width="100" height="50" data-cmdp-d2-key="group"/></svg>' },
      { elements: { groups: [{ key: 'group', range: { start: { line: 2, column: 1, byte: 8 }, end: { line: 2, column: 6, byte: 13 } } }] } });
    await page.locator('[data-diagram-import-preview] [data-cmdp-d2-key="group"]').click();
    assert.equal(await field.evaluate((element) => element.value.slice(element.selectionStart, element.selectionEnd)), 'group');
    assert.equal(await page.locator('[data-diagram-import-source-errors]').count(), 0);
  });
});

test('D2 analysis auto-applies once without preview or overwriting newer output mode', async () => {
  const { source, proposal } = reviewedD2Fixture();
  await withClient(writeViewport, async ({ page, expectRequest, writes }) => {
    await openWriteFixture(page, 'diagram-assistant');
    await page.locator('#cmdp-diagram-import-source').fill(source);
    const analyze = expectRequest('POST', '/cmdbuild/custom-api/draft/diagram-import/analyze');
    const applyRequest = expectRequest('POST', '/cmdbuild/custom-api/draft/diagram-import/apply');
    await writeAction(page, 'diagram-import-analyze').click();
    await analyze.received;
    analyze.respond({ success: true, proposal });
    const call = await applyRequest.received;
    assert.deepEqual(call.body.proposal, proposal, 'Auto-apply sends the original signed proposal');
    assert.equal(await writeAction(page, 'diagram-import-apply').count(), 0);

    await openSection(page, 'diagram');
    await page.locator('[data-action="diagram-structure-select"][data-diagram-structure-item-id="group"]').click();
    const label = page.locator('[data-diagram-import-placement-field="primary.labelTemplate"]');
    await assertVisible(label, writeViewport);
    assert.equal(await label.inputValue(), 'Current draft mapping');

    const preview = { ok: true, json: { result: { diagrams: [{ name: 'mock-preview', nodes: [], edges: [] }] } } };
    await page.evaluate((preview) => { window.remediation.state.diagramImportRuntimePreview = preview; }, preview);
    const priorWrites = writes.length;
    await page.getByRole('radiogroup', { name: 'Runtime output' }).locator('label:has(input[value="diagrams"])').click();
    assert.equal(await page.locator('input[name="cmdp-output-mode"]:checked').inputValue(), 'diagrams');
    assert.equal(await label.inputValue(), 'Current draft mapping');
    await openSection(page, 'diagram-assistant');
    assert.equal(await writeAction(page, 'diagram-import-apply').count(), 0);
    const current = await page.evaluate(() => {
      const state = window.remediation.state;
      return { proposalId: state.diagramImportProposal?.proposalId, preview: state.diagramImportRuntimePreview,
        stale: state.diagramImportRuntimePreviewStale, pending: state.diagramImportAppliedPendingPreview };
    });
    assert.deepEqual(current, { proposalId: proposal.proposalId, preview, stale: false, pending: false }, 'mode-only action keeps the D2 draft and preview');
    assert.equal(writes.length, priorWrites, 'mode-only action does not call a D2 endpoint or write the template');

    applyRequest.respond({ success: true, spec: call.body.currentSpec });
    await page.waitForFunction(() => window.remediation.state.diagramImportAppliedPendingPreview);
    await openSection(page, 'diagram');
    assert.equal(await page.locator('input[name="cmdp-output-mode"]:checked').inputValue(), 'diagrams',
      'an Apply response cannot overwrite a newer presentation change');
    assert.deepEqual(writes.map(({ path }) => path), [analyzePath, d2ApplyPath]);
  });
});

test('Assistant auto-applies D2 only after a pending mapping edit resolves the proposal', async () => {
  const { source, proposal } = reviewedD2Fixture();
  proposal.structureTree.items[0].mapping.materialization = { kind: 'stage', stageId: '' };
  await withClient(writeViewport, async ({ page, expectRequest, writes }) => {
    await openWriteFixture(page, 'diagram-assistant');
    const analyze = expectRequest('POST', analyzePath);
    await page.locator('#cmdp-diagram-import-source').fill(source);
    await writeAction(page, 'diagram-import-analyze').click();
    await analyze.received;
    analyze.respond({ success: true, proposal });
    await page.waitForFunction(() => !window.remediation.state.diagramImportBusy && window.remediation.state.diagramImportProposal?.unresolved.length > 0);
    assert.deepEqual(writes.map(({ path }) => path), [analyzePath]);

    await openSection(page, 'diagram');
    await page.locator('[data-action="diagram-structure-select"][data-diagram-structure-item-id="group"]').click();
    const apply = expectRequest('POST', d2ApplyPath);
    await page.locator('[data-diagram-import-placement-field="materialization.kind"]').selectOption('structural');
    const call = await apply.received;
    assert.deepEqual(call.body.proposal, proposal);
    assert.equal(call.body.structureTree.items[0].mapping.materialization.kind, 'structural');
    apply.respond({ success: true, spec: call.body.currentSpec });
    await page.waitForFunction(() => window.remediation.state.diagramImportAppliedPendingPreview);
    assert.deepEqual(writes.map(({ path }) => path), [analyzePath, d2ApplyPath]);
  });
});

test('Assistant D2 mapping auto-applies once after the final stage, not at its checkpoint', async () => {
  const { source, proposal } = reviewedD2Fixture();
  proposal.structureTree.items[0].mapping.materialization = { kind: 'stage', stageId: '' };
  const mappingPath = '/cmdbuild/custom-api/assistant/diagram-import/map-selections';
  await withClient(writeViewport, async ({ page, expectRequest, writes }) => {
    await openWriteFixture(page, 'diagram-assistant');
    await page.evaluate((spec) => {
      const { state, renderDesigner } = window.remediation;
      state.selectedTemplate.spec = spec;
      renderDesigner();
    }, draftWithArchive());
    await page.locator('#cmdp-diagram-import-source').fill(source);
    await page.locator('#cmdp-assistant-diagram-intent-prompt').fill('Map the container.');
    const analyze = expectRequest('POST', analyzePath);
    await writeAction(page, 'diagram-import-analyze').click();
    await analyze.received;
    analyze.respond({ success: true, proposal });
    const roles = expectRequest('POST', mappingPath);
    await writeAction(page, 'assistant-diagram-map').click();
    const first = await roles.received;
    assert.equal(first.body.stage, 'roles');
    const topology = expectRequest('POST', mappingPath);
    roles.respond({ success: true, checkpoint: { resumeId: first.body.resumeId, nextStage: 'topology' } }, 202);
    assert.equal((await topology.received).body.stage, 'topology');
    assert.deepEqual(writes.map(({ path }) => path), [analyzePath, mappingPath, mappingPath]);
    const apply = expectRequest('POST', d2ApplyPath);
    topology.respond({ success: true, mapping: { status: 'complete' }, mappings: [{
      roleId: 'role-container', structureItemId: 'group', mapping: { materialization: { kind: 'structural' } }
    }] });
    const call = await apply.received;
    assert.equal(call.body.structureTree.items[0].mapping.materialization.kind, 'structural');
    apply.respond({ success: true, spec: call.body.currentSpec, status: 'complete' });
    await page.waitForFunction(() => window.remediation.state.diagramImportAppliedPendingPreview);
    assert.deepEqual(writes.map(({ path }) => path), [analyzePath, mappingPath, mappingPath, d2ApplyPath]);
  });
});

test('stale D2 auto-apply response does not replace the draft after a prompt edit', async () => {
  const { source, proposal } = reviewedD2Fixture();
  await withClient(writeViewport, async ({ page, expectRequest, writes }) => {
    const saved = await openWriteFixture(page, 'diagram-assistant');
    const analyze = expectRequest('POST', analyzePath);
    const apply = expectRequest('POST', d2ApplyPath);
    await page.locator('#cmdp-diagram-import-source').fill(source);
    await writeAction(page, 'diagram-import-analyze').click();
    await analyze.received;
    analyze.respond({ success: true, proposal });
    const call = await apply.received;
    await page.locator('#cmdp-assistant-diagram-intent-prompt').fill('Revised intent');
    apply.respond({ success: true, spec: { ...call.body.currentSpec, steps: [] } });
    await page.waitForFunction(() => !window.remediation.state.diagramImportBusy);
    assert.deepEqual(await page.evaluate(() => window.remediation.state.selectedTemplate.spec.steps), saved.spec.steps);
    assert.equal(await page.locator('#cmdp-assistant-diagram-intent-prompt').inputValue(), 'Revised intent');
    assert.deepEqual(writes.map(({ path }) => path), [analyzePath, d2ApplyPath]);
  });
});

test('an incompatible restored D2 proposal cannot Apply before explicit analysis', async () => {
  const { source, proposal } = reviewedD2Fixture('write-b');
  await withClient(writeViewport, async ({ page, expectRequest, writes }) => {
    await openWriteFixture(page, 'templates');
    await page.evaluate(({ source, proposal }) => {
      window.remediation.state.templates[1].spec = {
        ...window.remediation.state.templates[1].spec,
        authoring: { version: 1, d2: { source, analysisCheckpoint: { ...proposal, version: 1 } } }
      };
    }, { source, proposal });
    const restore = expectRequest('POST', '/cmdbuild/custom-api/draft/diagram-import/restore');
    const versions = expectRequest('GET', templateApi + '/write-b/versions');
    await page.locator('[data-action="select-template"][data-code="write-b"]').click();
    await versions.received;
    versions.respond({ success: true, data: [] });
    await restore.received;
    const retired = { ...proposal };
    delete retired.deterministicSpecRevision;
    restore.respond({ success: true, restoreKind: 'analysis', proposal: retired });
    await page.waitForFunction(() => window.remediation.state.diagramImportRestoreError.includes('Analyze the D2 source again'));
    await openSection(page, 'diagram-assistant');
    assert.equal(await writeAction(page, 'diagram-import-apply').count(), 0);
    await page.locator('#cmdp-assistant-diagram-intent-prompt').fill('Review the restored draft.');
    await writeAction(page, 'assistant-diagram-interpret').click();
    await page.waitForFunction(() => window.remediation.state.message?.type === 'error');
    assert.equal(writes.length, 1, 'Restore does not reanalyze or apply implicitly');

    const analyze = expectRequest('POST', analyzePath);
    const apply = expectRequest('POST', d2ApplyPath);
    await writeAction(page, 'diagram-import-analyze').click();
    await analyze.received;
    analyze.respond({ success: true, proposal });
    const call = await apply.received;
    apply.respond({ success: true, spec: call.body.currentSpec });
    await page.waitForFunction(() => window.remediation.state.diagramImportAppliedPendingPreview);
    assert.equal(await writeAction(page, 'diagram-import-apply').count(), 0);
  });
});

test('full client transfer preserves staged Save/export artifacts, defaults and pending D2 checkpoints outside Diagram', async () => {
  const versions = clientVersionConstants(fs.readFileSync(new URL('../../scripts/dev-proxy-server.mjs', import.meta.url), 'utf8'));
  for (const mode of ['new', 'replace']) {
    await withClient({ width: 1280, height: 1000 }, async ({ page, expectRequest, writes }) => {
      await page.locator('#cmdp-language').selectOption('en');
      const checkpoint = { version: versions.D2_IMPORT_ANALYSIS_CHECKPOINT_VERSION, proposalId: 'pending-proposal',
        deterministicSpecHash: 'pending-spec', source: { hash: 'pending-source', structureHash: 'structure', mappingContractHash: 'mapping' },
        roles: [{ id: 'role-container', visualKind: 'container', labelTemplate: 'Pending proposal label' }],
        relationRules: [], structureTree: { version: versions.D2_IMPORT_STRUCTURE_TREE_VERSION, items: [] } };
      const imported = {
        code: mode === 'replace' ? 'existing' : 'imported', description: 'Imported definition', active: true,
        paramsSchema: { type: 'object', properties: { card: { type: 'integer' } } }, resultSchema: { type: 'object', additionalProperties: true },
        spec: { version: 1, defaults: { card: 84 }, paramDefaults: { fallback: 22 },
          params: { card: { type: 'integer', default: 41, example: 99 }, fallback: { type: 'integer', defaultValue: 11 }, exampleOnly: { type: 'string', example: 'example fallback' } },
          steps: [{ type: 'selectCards', as: 'assets', className: 'Asset', limit: 20, filters: [] }],
          objectFlow: { version: 1, selections: [{ id: 'asset-selection', alias: 'assets', className: 'Asset', rules: [] }], operations: [] },
          cache: { enabled: true, ttlSec: 456 }, publish: { mode: 'dynamicUser', paramsMode: 'exact' },
          result: { tables: [{ name: 'assets', title: 'Preserved table' }], diagrams: [
            { id: 'topology', name: 'topology', title: 'Saved diagram', type: 'topology', authoring: { d2Import: {
              version: 3, semanticModelRevision: versions.D2_IMPORT_SEMANTIC_MODEL_REVISION,
              endpointProfileVersion: versions.D2_IMPORT_ENDPOINT_PROFILE_VERSION,
              diagramId: 'topology', source: 'group: { class: container }', sourceHash: 'applied-source', structureHash: 'structure', mappingContractHash: 'mapping',
              structure: { nodes: [], groups: [{ key: 'group', classKeys: ['container'] }], edges: [] }, classes: [{ key: 'container' }],
              roles: [{ id: 'role-container', kind: 'class', key: 'container', visualKind: 'container', visualKindOptions: ['container'], labelTemplate: 'Saved label' }],
              structureTree: { version: versions.D2_IMPORT_STRUCTURE_TREE_VERSION, items: [{ id: 'group', roleId: 'role-container', d2Key: 'group', parentId: '', mapping: { materialization: { kind: 'structural' }, primary: { labelTemplate: 'Saved label' } } }] },
              relationRules: [], endpointProfiles: [], mappingValidation: { version: 1, status: 'needsValidation' }
            } } },
            { id: 'second', name: 'second', type: 'topology', title: 'Do not replace this diagram', nodes: [] }
          ] },
          authoring: { version: 1, assistant: { promptContractVersion: versions.ASSISTANT_PROMPT_CONTRACT_VERSION,
            objectFlowIntent: { context: 'Imported context', blocks: [{ id: 'assets', name: 'Assets', description: 'Asset cards', resultKind: 'sourceCards', uses: [] }] },
            diagramIntentPrompt: 'Imported diagram prompt', systemPromptOverrides: { objectFlow: 'Imported flow policy' } },
            d2: { source: 'group: { class: container }', analysisCheckpoint: checkpoint, assistantCheckpoint: null } }
        }
      };
      await page.evaluate(() => {
        const ui = window.remediation;
        ui.state.selectedTemplate = { id: 7, code: 'existing', description: 'Existing definition', active: true, specHash: 'original-hash', owner: 'local-owner', spec: ui.defaultSpec(), paramsSchema: {}, resultSchema: {} };
        ui.state.templates = [structuredClone(ui.state.selectedTemplate)];
        ui.hydrateDesignerStateFromTemplate({ replaceRunParams: true });
        ui.state.designerSection = 'template'; ui.renderDesigner();
      });
      const prepare = expectRequest('POST', '/cmdbuild/custom-api/template-transfer/prepare');
      await page.locator('#cmdp-transfer-file').setInputFiles({ name: 'current.cmdp-template.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ template: imported })) });
      if (mode === 'replace') await page.locator('#cmdp-transfer-mode').selectOption('replace');
      await page.locator('[data-action="template-transfer-prepare"]').click();
      await prepare.received;
      const replacement = { targetId: 7, revision: 'sha256:' + 'a'.repeat(64) };
      prepare.respond({ success: true,
        template: mode === 'replace' ? { ...imported, id: 7, specHash: 'original-hash' } : imported,
        changes: { mode, ...(mode === 'replace' ? { targetId: replacement.targetId, targetRevision: replacement.revision } : {}) },
        checks: { status: 'needsAttention', issues: [], environmentReferences: [], executionReady: false } });
      await page.locator('[data-action="template-transfer-stage"]:enabled').waitFor();
      page.once('dialog', (dialog) => dialog.accept());
      await page.locator('[data-action="template-transfer-stage"]').click();
      const staged = await page.evaluate(() => structuredClone(window.remediation.state.selectedTemplate));
      assert.deepEqual(staged.spec, imported.spec);
      assert.deepEqual(staged.paramsSchema, imported.paramsSchema);
      assert.deepEqual(staged.resultSchema, imported.resultSchema);
      assert.deepEqual(await page.evaluate(() => window.remediation.state.runParams), { card: 84, fallback: 22, exampleOnly: 'example fallback' });
      assert.equal(await page.evaluate(() => window.remediation.getRunParamsFromSpec(window.remediation.state.selectedTemplate.spec, { card: 105 }).card), 105);
      const expectedPayload = { code: imported.code, description: imported.description, active: mode === 'replace', spec: imported.spec,
        paramsSchema: imported.paramsSchema, resultSchema: imported.resultSchema, ...(mode === 'replace' ? { expectedSpecHash: 'original-hash' } : {}) };
      const exported = expectRequest('POST', '/cmdbuild/custom-api/template-transfer/export');
      await page.locator('[data-action="template-transfer-export"]').click();
      const exportCall = await exported.received;
      assert.deepEqual(exportCall.body.template, expectedPayload, 'entire staged artifact reaches export');
      exported.respond({ success: false, message: 'Mock download not needed' }, 400);
      await page.waitForFunction(() => window.remediation.state.templateTransfer.message === 'Mock download not needed');

      await page.locator('[data-designer-section="diagram"]').click();
      await page.locator('[data-action="diagram-structure-select"][data-diagram-structure-item-id="group"]').click();
      const label = page.locator('[data-diagram-import-placement-field="primary.labelTemplate"]');
      await assertVisible(label, { width: 1280 });
      await label.fill('Unsaved current label');
      await page.locator('[data-designer-section="templates"]').click();
      await page.evaluate(({ checkpoint, source }) => {
        window.remediation.state.diagramImportProposal = {
          ...structuredClone(checkpoint), version: 3, sourceText: source,
          template: {}, structure: { nodes: [], groups: [], edges: [] }, classes: [], endpointProfiles: []
        };
      }, { checkpoint, source: imported.spec.authoring.d2.source });
      const dirtyExport = expectRequest('POST', '/cmdbuild/custom-api/template-transfer/export');
      await page.locator('[data-action="template-transfer-export"]').click();
      const dirtyCall = await dirtyExport.received;
      const dirtySpec = dirtyCall.body.template.spec;
      assert.equal(dirtySpec.result.diagrams[0].authoring.d2Import.structureTree.items[0].mapping.primary.labelTemplate, 'Unsaved current label');
      assert.deepEqual(dirtySpec.result.diagrams[1], imported.spec.result.diagrams[1]);
      assert.deepEqual(dirtySpec.authoring.d2.analysisCheckpoint, checkpoint, 'pending checkpoint is preserved, never promoted to result.diagrams');
      for (const key of ['params', 'defaults', 'paramDefaults', 'steps', 'objectFlow', 'cache', 'publish']) assert.deepEqual(dirtySpec[key], imported.spec[key], key);
      assert.deepEqual(dirtySpec.authoring.assistant, imported.spec.authoring.assistant);
      dirtyExport.respond({ success: false, message: 'Mock download complete' }, 400);
      await page.waitForFunction(() => window.remediation.state.templateTransfer.message === 'Mock download complete');
      await page.locator('[data-designer-section="template"]').click();
      const savePath = '/cmdbuild/custom-api/templates' + (mode === 'replace' ? '/existing' : '');
      const save = expectRequest(mode === 'replace' ? 'PUT' : 'POST', savePath);
      await page.locator('[data-action="save-template"]').click();
      const saved = await save.received;
      if (mode === 'replace') {
        const { active, expectedSpecHash, ...portableFields } = dirtyCall.body.template;
        assert.deepEqual(saved.body, { ...portableFields, transferReplace: replacement }, 'Replace saves the same artifact without overwriting target activity');
        save.respond({ success: false, code: 'template_transfer_incomplete', issues: [
          { path: '$.spec.result.diagrams[0]', code: 'template_transfer_execution_incomplete', severity: 'error', message: 'Invalid mapping' }
        ] }, 422);
      } else {
        assert.deepEqual(saved.body, { ...dirtyCall.body.template, transferCreate: true }, 'Save sends the current artifact with the create marker');
        save.respond({ success: true, template: { ...saved.body, id: 7, specHash: 'saved-hash' }, executionValidation: { executable: false } });
      }
      await page.waitForFunction(() => !window.remediation.state.savingTemplate);
      if (mode === 'replace') {
        const rejected = await page.evaluate(() => window.remediation.state);
        assert.equal(rejected.templateDirty, true);
        assert.deepEqual(rejected.stagedTemplateTransfer.replacement, replacement);
        assert.equal(rejected.selectedTemplate.specHash, 'original-hash');
        assert.equal(rejected.selectedTemplate.spec.result.diagrams[0].authoring.d2Import.structureTree.items[0].mapping.primary.labelTemplate,
          'Unsaved current label');
      }
      assert.equal(writes.filter((call) => call.path.startsWith('/cmdbuild/custom-api/templates')).length, 1, 'only explicit Save persists');
    });
  }
});

test('Diagnostics resolves report refresh stages from one ID and distinguishes the browser outcome', async () => {
  await withClient({ width: 1280, height: 850 }, async ({ page, expectRequest }) => {
    await page.locator('#cmdp-language').selectOption('ru');
    await openSection(page, 'diagnostics');
    const id = '93837579-8634-45d8-9ae6-e33250ad0d03';
    const endpoint = '/cmdbuild/custom-api/assistant/diagnostics/traces';
    const stages = [
      { id: 'trace-run', requestId: id, templateCode: 'report', action: 'report-refresh.run', statusCode: 200, refreshOutcome: 'completed' },
      { id: 'trace-rows', requestId: id, templateCode: 'report', action: 'report-refresh.rows', statusCode: 503, refreshOutcome: 'rejected', refreshCode: 'runtime_cache_unavailable' }
    ];
    await page.locator('#cmdp-assistant-debug-request').fill(id);
    const search = async (traces) => {
      const request = expectRequest('GET', endpoint);
      await page.locator('[data-action="assistant-debug-search"]').click();
      assert.equal((await request.received).query.get('requestId'), id);
      request.respond({ success: true, traces });
    };
    await search(stages);
    await page.getByText('Подтверждение от браузера не получено.').waitFor();
    await page.getByText(/HTTP 503.*runtime_cache_unavailable/).waitFor();
    await search([...stages, { id: 'trace-browser', requestId: id, templateCode: 'report',
      action: 'report-refresh.browser', refreshOutcome: 'display_preserved' }]);
    await page.getByText('Сохранены прежние данные на экране').waitFor();
    assert.equal(await page.getByText('Подтверждение от браузера не получено.').count(), 0);
    await search([{ id: 'trace-page', requestId: id, templateCode: 'report',
      action: 'report-page.rows', refreshOutcome: 'response_not_sent' }]);
    await page.getByText('Соединение закрыто до отправки ответа').waitFor();
    assert.equal(await page.getByText('Подтверждение от браузера не получено.').count(), 0);
    await search([{ id: 'trace-access', requestId: id, templateCode: 'report',
      action: 'report-cache.access', statusCode: 200, refreshOutcome: 'completed' }]);
    await page.getByText('Проверка прав для кэша отчёта').waitFor();
    assert.equal(await page.getByText('Подтверждение от браузера не получено.').count(), 0);
  });
});

test('Diagnostics shows partial tab restoration separately from trace truncation', async () => {
  for (const [language, width, status, details] of [
    ['ru', 1280, 'Вид восстановлен частично', 'Восстановлено блоков: 2 · Выбор сброшен'],
    ['en', 390, 'View partially restored', 'Blocks restored: 2 · Selection reset']
  ]) {
    const viewport = { width, height: 850 };
    await withClient(viewport, async ({ page, expectRequest }) => {
      await page.locator('#cmdp-language').selectOption(language);
      await openSection(page, 'diagnostics');
      const endpoint = '/cmdbuild/custom-api/assistant/diagnostics/traces';
      const trace = { id: 'browser', requestId: 'open', action: 'report-open.browser', refreshOutcome: 'partial', status: 'completed' };
      const list = expectRequest('GET', endpoint);
      await page.locator('[data-action="assistant-debug-search"]').click();
      await list.received;
      list.respond({ success: true, traces: [trace] });
      await page.getByRole('cell', { name: status }).waitFor();
      const detail = expectRequest('GET', endpoint + '/browser');
      await page.locator('[data-action="assistant-debug-open"][data-trace-id="browser"]').click();
      await detail.received;
      detail.respond({ success: true, trace: { ...trace, spans: [{ kind: 'browser', name: trace.action,
        metadata: { outcome: 'partial', count: 2, reasons: ['selection'] } }] } });
      const summary = page.getByText(status + ' · ' + details, { exact: true });
      await summary.scrollIntoViewIfNeeded();
      await assertVisible(summary, viewport);
      assert.equal(await page.getByText(/Запись содержит пропуски|This record contains omissions/).count(), 0);
    });
  }
});

test('Diagnostics saves capture policy independently, applies it only after ACK, and retains trace actions', async () => {
  await withClient({ width: 1280, height: 900 }, async ({ page, expectRequest, writes }) => {
    const open = (section) => page.locator(`[data-designer-section="${section}"]`).click();
    const panel = page.locator('#cmdp-assistant-debug-panel');
    const action = (name) => panel.locator(`[data-action="assistant-debug-${name}"]`);
    const mode = panel.locator('#cmdp-assistant-debug-mode');
    const duration = page.locator('#cmdp-assistant-debug-duration');
    const api = '/cmdbuild/custom-api';
    const diag = api + '/assistant/diagnostics';
    const configReply = async (pending, call, effectiveDuration) => {
      assert.equal(call.query.get('scope'), 'assistant-diagnostics');
      assert.deepEqual(Object.keys(call.body.runtimeConfig), ['assistant']);
      assert.deepEqual(Object.keys(call.body.runtimeConfig.assistant), ['diagnostics']);
      assert.equal(call.body.runtimeConfig.assistant.diagnostics.captureDurationSec, 45);
      const current = await page.evaluate(() => window.remediation.state.config.runtimeConfig);
      const diagnostics = { ...call.body.runtimeConfig.assistant.diagnostics, captureDurationSec: effectiveDuration };
      pending.respond({ success: true, config: { exists: true, runtimeConfig: {
        ...current, assistant: { ...current.assistant, diagnostics }
      } }, effectiveAssistantDiagnostics: diagnostics });
    };

    assert.equal(await panel.count(), 0);
    assert.equal(await duration.count(), 0);
    await page.locator('#cmdp-assistant-llm-max-tokens').fill('unsaved invalid value');
    await open('diagnostics');
    await duration.fill('45');
    const manual = expectRequest('PUT', api + '/config');
    await action('save-policy').click();
    await configReply(manual, await manual.received, 45);
    await action('save-policy').and(page.locator(':enabled')).waitFor();
    assert.deepEqual(writes.map(({ method, path }) => [method, path]), [['PUT', api + '/config']]);
    assert.equal(await mode.inputValue(), 'Off');

    await mode.selectOption('Basic');
    const rejected = expectRequest('PUT', api + '/config');
    await action('apply').click();
    await rejected.received;
    rejected.respond({ success: false, code: 'runtime_config_invalid', message: 'Policy was not saved' }, 422);
    await panel.getByRole('alert').waitFor();
    assert.equal(writes.length, 2, 'rejection must not start capture');

    const policy = expectRequest('PUT', api + '/config');
    const capture = expectRequest('POST', diag + '/capture');
    await action('apply').click();
    const savedPolicy = await policy.received;
    assert.equal(writes.length, 3, 'capture waits for saved policy');
    await configReply(policy, savedPolicy, 30);
    assert.deepEqual((await capture.received).body, { mode: 'Basic', durationSec: 30, confirmed: true });
    capture.respond({ success: true, status: { mode: 'Basic', activeUntil: new Date(Date.now() + 60000).toISOString() } });

    const traceId = '11111111-1111-4111-8111-111111111111';
    const list = expectRequest('GET', diag + '/traces');
    await panel.locator('#cmdp-assistant-debug-request').fill('example-request');
    await action('search').click();
    assert.equal((await list.received).query.get('requestId'), 'example-request');
    list.respond({ success: true, traces: [{ id: traceId, requestId: 'example-request' }] });
    const detail = expectRequest('GET', diag + '/traces/' + traceId);
    await action('open').click();
    await detail.received;
    detail.respond({ success: true, trace: { id: traceId, requestId: 'example-request', mode: 'Basic', spans: [] } });
    await panel.locator(`a[href*="/traces/${traceId}/export"]`).waitFor();

    await mode.selectOption('Off');
    const stop = expectRequest('DELETE', diag + '/capture');
    await action('apply').click();
    await stop.received;
    stop.respond({ success: true, status: { mode: 'Off' } });
    await panel.locator(`a[href*="/traces/${traceId}/export"]`).waitFor();
    await open('assistant-settings');
    assert.equal(await page.locator('#cmdp-assistant-llm-max-tokens').inputValue(), 'unsaved invalid value');
    assert.equal(await panel.count(), 0);
    assert.equal(writes.length, 5);
  });
});

for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
  test(`embedded client raw settings and trace filters survive rerender at ${viewport.width}px`, async () => {
    await withClient(viewport, async ({ page, expectRequest, writes }) => {
      await page.locator('#cmdp-assistant-llm-max-tokens').fill('not-a-number');
      await page.locator('#cmdp-global-prompts summary').click();
      await page.locator('#cmdp-assistant-system-prompt').fill('unsaved prompt\nsecond line');
      await page.locator('#cmdp-assistant-llm-model').fill('unsaved-model');
      await page.locator('#cmdp-assistant-llm-response-format').selectOption('prompt');
      await page.locator('#cmdp-assistant-mcp-enabled').check();
      await page.locator('#cmdp-language').selectOption('en');
      await page.locator('[data-designer-section="about"]').click();
      assert.equal(await page.locator('#cmdp-assistant-llm-model').count(), 0);
      await page.locator('[data-designer-section="assistant-settings"]').click();
      assert.equal(await page.locator('#cmdp-assistant-llm-max-tokens').inputValue(), 'not-a-number');
      assert.equal(await page.locator('#cmdp-assistant-system-prompt').inputValue(), 'unsaved prompt\nsecond line');
      assert.equal(await page.locator('#cmdp-assistant-llm-model').inputValue(), 'unsaved-model');
      assert.equal(await page.locator('#cmdp-assistant-llm-response-format').inputValue(), 'prompt');
      await page.locator('#cmdp-assistant-llm-max-tokens').fill('16384');
      assert.equal(await page.evaluate(() => window.remediation.captureAssistantSettings('Cst_QueryTool').runtimeConfig.assistant.llm.responseFormat), 'prompt');
      await page.locator('#cmdp-assistant-llm-max-tokens').fill('not-a-number');
      assert.equal(await page.locator('#cmdp-assistant-mcp-enabled').isChecked(), true);
      await assertVisible(page.locator('#cmdp-assistant-llm-model'), viewport);
      assert.equal(await page.evaluate(() => { try { window.remediation.captureAssistantSettings('Cst_QueryTool'); return false; } catch { return true; } }), true);
      assert.doesNotMatch(await page.evaluate(() => JSON.stringify(localStorage)), /unsaved-model|unsaved prompt|not-a-number/);
      const status = expectRequest('GET', '/cmdbuild/custom-api/assistant/diagnostics/status');
      assert.equal(await page.locator('#cmdp-assistant-debug-panel').count(), 0);
      await page.locator('[data-designer-section="diagnostics"]').click();
      await status.received;
      const filter = page.locator('#cmdp-assistant-debug-request');
      await filter.fill('unsent filter');
      await page.locator('#cmdp-assistant-debug-template').fill('unsent-template');
      await filter.focus();
      await filter.evaluate((input) => input.setSelectionRange(3, 6));
      status.respond({ success: true, status: { mode: 'Basic' } });
      await page.waitForFunction(() => document.getElementById('cmdp-assistant-debug-mode').value === 'Basic');
      assert.equal(await filter.inputValue(), 'unsent filter');
      assert.equal(await page.locator('#cmdp-assistant-debug-template').inputValue(), 'unsent-template');
      assert.equal(await filter.evaluate((input) => document.activeElement === input), true);
      assert.deepEqual(await filter.evaluate((input) => [input.selectionStart, input.selectionEnd]), [3, 6]);
      await assertVisible(filter, viewport);
      assert.deepEqual(writes, [], 'settings and trace filtering must not persist anything');
      await page.screenshot({ path: `/tmp/assistant-remediation-${viewport.width}.png`, fullPage: true });
    });
  });

  test(`Save POST ACK retains new edits and next PUT identity at ${viewport.width}px`, async () => {
    await withClient(viewport, async ({ page, expectRequest, writes }) => {
      await page.evaluate(() => {
        const ui = window.remediation;
        ui.state.selectedTemplate = { code: '', description: '', active: true, spec: {}, paramsSchema: {}, resultSchema: {} };
        ui.state.designerSection = 'template';
        ui.renderDesigner();
      });
      await page.locator('#cmdp-code').fill('remediation');
      await page.locator('#cmdp-description').fill('initial description');
      const post = expectRequest('POST', '/cmdbuild/custom-api/templates');
      await page.locator('[data-action="save-template"]').click();
      const created = await post.received;
      assert.equal(created.body.description, 'initial description');
      await page.locator('#cmdp-description').fill('new unsaved description');
      post.respond({ success: true, template: { ...created.body, id: 42, version: 1, specHash: 'hash-1' }, executionValidation: { executable: true } });
      await page.waitForFunction(() => window.remediation.state.selectedTemplate?.id === 42 && !window.remediation.state.savingTemplate);
      assert.equal(await page.locator('#cmdp-description').inputValue(), 'new unsaved description');
      assert.equal(await page.evaluate(() => window.remediation.state.templateDirty), true);
      assert.match(await page.locator('#app').innerText(), /Сохранена предыдущая редакция; есть несохранённые изменения|The previous revision was saved; there are unsaved changes/);
      assert.equal(await page.locator('#cmdp-code').evaluate((input) => input.readOnly), true);
      await assertVisible(page.locator('#cmdp-description'), viewport);
      const put = expectRequest('PUT', '/cmdbuild/custom-api/templates/remediation');
      await page.locator('[data-action="save-template"]').click();
      const updated = await put.received;
      assert.equal(updated.body.expectedSpecHash, 'hash-1');
      assert.equal(updated.body.description, 'new unsaved description');
      assert.equal(updated.root, created.root);
      put.respond({ success: true, template: { ...updated.body, id: 42, version: 2, specHash: 'hash-2' }, executionValidation: { executable: true } });
      await page.waitForFunction(() => window.remediation.state.selectedTemplate?.specHash === 'hash-2' && !window.remediation.state.savingTemplate);
      assert.equal(await page.evaluate(() => window.remediation.state.templateDirty), false);
      assert.deepEqual(writes.map((call) => call.method), ['POST', 'PUT']);
    });
  });

  test(`A-B-A invalidates pending capture before POST at ${viewport.width}px`, async () => {
    await withClient(viewport, async ({ page, expectRequest, writes }) => {
      const config = expectRequest('PUT', '/cmdbuild/custom-api/config');
      await page.locator('#cmdp-assistant-llm-model').fill('old-root-unsaved-model');
      await page.locator('[data-designer-section="diagnostics"]').click();
      await page.locator('#cmdp-assistant-debug-duration').fill('60');
      await page.locator('#cmdp-assistant-debug-mode').selectOption('Basic');
      await page.locator('[data-action="assistant-debug-apply"]').click();
      const pending = await config.received;
      assert.equal(pending.query.get('scope'), 'assistant-diagnostics');
      assert.deepEqual(Object.keys(pending.body.runtimeConfig.assistant), ['diagnostics']);
      assert.equal(pending.body.runtimeConfig.assistant.diagnostics.captureDurationSec, 60);
      await page.evaluate(() => {
        const ui = window.remediation;
        const root = ui.state.root;
        ui.state.root = 'Other_QueryTool';
        ui.state.root = root;
        ui.renderDesigner();
      });
      const ack = page.waitForResponse((response) => response.request().method() === 'PUT' && new URL(response.url()).pathname === '/cmdbuild/custom-api/config');
      config.respond({ success: true, config: { exists: true, runtimeConfig: pending.body.runtimeConfig }, effectiveAssistantDiagnostics: { captureDurationSec: 60 } });
      await ack;
      // Drain the original savePolicy -> current(token) continuation before checking negative effects.
      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 100)));
      assert.equal(await page.locator('#cmdp-assistant-debug-mode').inputValue(), 'Off');
      assert.deepEqual(writes.map((call) => [call.method, call.path]), [['PUT', '/cmdbuild/custom-api/config']]);
      await assertVisible(page.locator('#cmdp-assistant-debug-request'), viewport);
      const rootState = await page.evaluate(() => ({
        config: window.remediation.state.config,
        llmDraft: window.remediation.runtimeSettingsDraft().fields['cmdp-assistant-llm-model']
      }));
      assert.equal(rootState.config, null, 'an old policy ACK must not replace the new root settings');
      assert.equal(rootState.llmDraft, undefined);
    });
  });
}
