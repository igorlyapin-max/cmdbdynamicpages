import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright';
import { defaultRuntimeConfig, renderDynamicPagesShell } from '../../scripts/dev-proxy-server.mjs';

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

async function withDesigner(viewport, locale, run) {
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
      window.seedDesigner = (template, section, imported, config) => {
        state.config = { exists: true, runtimeConfig: config };
        state.selectedTemplate = template;
        state.objectGroupDraft = null;
        state.viewComposerDraft = null;
        state.relationDraft = null;
        state.catalog = { classes: [{ name: 'Asset', attributes: [{ name: 'Owner', type: 'reference' }] }] };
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
      if (pathname === api + '/draft/preview' && preview) return route.fulfill(preview);
      if (pathname.startsWith(api + '/templates') && ['POST', 'PUT'].includes(request.method())) {
        return route.fulfill({ json: { success: true, template: { ...body, id: 1 }, executionValidation: { executable: true } } });
      }
      unexpected.push(pathname);
      return route.abort();
    });
    const seed = async (value, section = 'template', imported = false) => {
      await page.goto(origin + '/?lang=' + locale);
      await page.evaluate(([value, section, imported, config]) => window.seedDesigner(value, section, imported, config),
        [value, section, imported, defaultRuntimeConfig()]);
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
