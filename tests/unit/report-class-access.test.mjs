import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareReportClassAccess } from '../../scripts/report-class-access.mjs';
import { relationSourceAccess, reportSourceAccess } from '../../scripts/report-source-cache.mjs';
import { buildLargeTableIndex } from '../../scripts/report-table-pages.mjs';
import { buildResultDiagrams, executeFilterRows, executionValidationForSpec } from '../../scripts/dev-proxy-server.mjs';
import { compileObjectFlowToSpec } from '../../scripts/assistant-object-flow.mjs';

const entry = (name, properties = {}) => ({ name, active: true, _can_read: true, ...properties });
const field = (name, properties = {}) => ({ ...entry(name), type: 'string', ...properties });
const select = { type: 'selectCards', as: 'items', className: 'Asset' };
const table = { name: 'items', columns: ['Code'] };
const denied = { _can_read: false };
const flags = { active: true, _can_read: true };
const spec = (steps = [select], output = table, extra = {}) => ({
  version: 1, steps, result: { tables: [output] }, ...extra
});

function fixture({ classes, attrs = {}, domains = {}, override = () => undefined } = {}) {
  const catalog = classes || [entry('Asset'), entry('Contact'), entry('Site'), entry('Workstation', { parent: 'Site' })];
  const paths = [];
  const ok = (data) => ({ ok: true, statusCode: 200, json: { success: true, data,
    ...(Array.isArray(data) ? { meta: { total: data.length } } : {}) } });
  const request = async (path) => {
    paths.push(path);
    const url = new URL(path, 'http://fixture');
    const route = url.pathname.replace('/cmdbuild/services/rest/v3', '');
    if (route === '/classes') return override(url) || ok(catalog);
    const classMatch = /^\/classes\/([A-Za-z]+)(\/attributes)?$/.exec(route);
    if (classMatch) {
      const [, name, attributes] = classMatch;
      return override(url) || (attributes ? ok(attrs[name] || [field('Code'), field('Description')])
        : ok(catalog.find((item) => item.name === name)));
    }
    const domainMatch = /^\/domains\/([A-Za-z]+)$/.exec(route);
    if (domainMatch) return override(url) || ok(domains[domainMatch[1]]);
    throw new Error(`Unexpected proof request: ${path}`);
  };
  const run = async (spec, params = {}, mode = 'permissionOnly', verifiedD2 = false, allowReportCalls = false, diagnostics) => {
    const result = await prepareReportClassAccess({ spec, params, request, mode, verifiedD2, allowReportCalls, diagnostics });
    assert.ok(paths.every((path) => !/\/cards(?:\/|\?|$)/.test(path)), JSON.stringify(paths));
    return result;
  };
  return { run, paths, request };
}

const call = {
  type: 'callReport', as: 'imported', reportCode: 'AssetExport', exportName: 'rows', bindings: {},
  output: { className: 'Asset', keys: ['Class', '_id'], fields: [
    { name: 'Class', type: 'string' }, { name: '_id', type: 'id' }, { name: 'Derived.Code', type: 'string' },
    { name: 'Target', type: 'reference' }
  ] }
};

test('composed proof treats the export as opaque and proves the anchored selection against target metadata', async () => {
  const { run, paths } = fixture();
  const anchored = { ...select, className: 'Site', from: call.as, filters: [
    { path: '_id', op: 'equals', compareAs: 'id', valueColumn: 'Target' }
  ] };
  const template = spec([call, anchored]);
  assert.equal((await run(template)).ok, false);
  const proof = await run(template, {}, 'permissionOnly', false, true);
  assert.equal(proof.ok, true);
  assert.deepEqual(proof.dependencies.classes, ['Site', 'Workstation']);
  assert.ok(!paths.some((path) => path.includes('/classes/Asset')));
  assert.equal((await run(spec([call], { name: call.as, columns: ['Derived.Code'] }), {}, 'permissionOnly', false, true)).ok, true);
  const invalid = { ...anchored, filters: [{ ...anchored.filters[0], valueColumn: 'Undeclared' }] };
  assert.equal((await run(spec([call, invalid]), {}, 'permissionOnly', false, true)).ok, false);
  const compilerAnchor = { ...anchored, filters: [
    { path: '_id', op: 'equals', scope: 'include', negate: false, valueExpression: '${previous._id}' }
  ] };
  assert.equal((await run(spec([call, compilerAnchor]), {}, 'permissionOnly', false, true)).ok, true);
  const blocked = fixture({ attrs: { Workstation: [field('Code', denied)] } });
  assert.equal((await blocked.run(template, {}, 'permissionOnly', false, true)).denied, true);
});

test('CSV download is a global presentation setting, not an access or column override', async () => {
  for (const mode of ['permissionOnly', 'visibilityHash']) {
    const { run } = fixture();
    const baseline = await run(spec(), {}, mode);
    assert.equal(baseline.ok, true);
    for (const csvExport of [true, false]) {
      const template = spec();
      template.result.presentation = { csvExport, reportPageSize: 80 };
      const proof = await run(template, {}, mode);
      assert.equal(proof.ok, true);
      assert.deepEqual(proof.fields, baseline.fields);
      assert.deepEqual(proof.dependencies, baseline.dependencies);
    }
    assert.equal((await run(spec([select], { ...table, presentation: { csvExport: true } }), {}, mode)).ok, false);
    assert.equal((await run(spec([select], { ...table, presentation: { reportPageSize: 80 } }), {}, mode)).ok, false);
    const unknown = spec();
    unknown.result.presentation = { unknownSetting: true };
    assert.equal((await run(unknown, {}, mode)).reason, 'display_fields_unconfirmed');
  }
});

test('lookup display follows the visible projection by table name without making fields structural', async () => {
  const lookup = { type: 'lookup', lookupType: 'Status' };
  const { run } = fixture({ attrs: { Asset: [field('Status', lookup), field('Secret', { ...lookup, ...denied })] } });
  const template = spec([{ ...select, columns: ['Status', { path: 'Secret', as: 'PrivateAlias' }] }],
    { ...table, columns: ['Status', 'PrivateAlias'] });
  template.steps.push({ ...select, as: 'other', className: 'Contact' });
  template.result.tables.push({ name: 'other', columns: ['Code'] });
  const baseline = await run(template, {}, 'visibilityHash');
  template.result.tables[0].presentation = { lookupDisplay: { Status: 'leaf', PrivateAlias: 'fullPath', Unselected: 'leaf' } };
  template.result.presentation = { tables: [
    { name: 'other', lookupDisplay: {} },
    { name: 'items', lookupDisplay: { Status: 'fullPath', PrivateAlias: 'leaf' } }
  ] };
  const snapshot = structuredClone(template);
  const proof = await run(template, {}, 'visibilityHash');
  assert.equal(proof.ok, true, JSON.stringify(proof));
  assert.deepEqual(proof.fields, baseline.fields);
  assert.deepEqual(proof.dependencies, baseline.dependencies);
  assert.equal(proof.shapeHash, baseline.shapeHash);
  assert.deepEqual(proof.hiddenColumnsByTable, { items: ['PrivateAlias'] });
  assert.deepEqual(proof.executionSpec.result.tables[0].columns, ['Status']);
  assert.deepEqual(proof.executionSpec.result.tables[0].presentation, { lookupDisplay: { Status: 'leaf' } });
  assert.deepEqual(proof.executionSpec.result.presentation.tables, [
    { name: 'other', lookupDisplay: {} }, { name: 'items', lookupDisplay: { Status: 'fullPath' } }
  ]);
  assert.deepEqual(template, snapshot);
  assert.deepEqual(await run(template), { ok: false, reason: 'display_fields_unconfirmed', denied: true });
  template.result.presentation.tables[1].columnLinks = { PrivateAlias: { mode: 'auto' } };
  assert.deepEqual(await run(template, {}, 'visibilityHash'), { ok: false, reason: 'structural_field_unconfirmed', denied: true });
});

test('local and named lookup display validate safe keys and exact modes independently of cell links', async () => {
  const { run } = fixture({ attrs: { Asset: [field('Owner', { type: 'reference', targetClass: 'Contact' })],
    Contact: [field('Status', { type: 'lookup', lookupType: 'Status' })] } });
  for (const named of [false, true]) {
    const template = spec([select], { ...table, columns: ['Owner.Status'] });
    const settings = named ? { name: 'items' } : {};
    settings.lookupDisplay = { 'Owner.Status': 'leaf' };
    if (named) template.result.presentation = { tables: [settings] };
    else template.result.tables[0].presentation = settings;
    const proof = await run(template);
    assert.deepEqual(proof.executionSpec, template);
    assert.deepEqual(proof.dependencies.classes, ['Asset', 'Contact']);
    settings.columnLinks = { 'Owner.Status': { mode: 'text' } };
    assert.deepEqual((await run(template)).executionSpec, template);
    for (const invalid of [null, [], 'leaf', { 'Owner.Status': 'fullpath' }, { 'Owner.Status': true },
      { 'Owner.Status': { mode: 'leaf' } }, ...['', ' ', ' Status', '__proto__', '__raw', 'constructor', 'prototype',
        'toString', 'Owner.constructor', 'Owner..Status'].map((name) => ({ [name]: 'leaf' }))]) {
      settings.lookupDisplay = invalid;
      assert.equal((await run(template, {}, 'visibilityHash')).reason, 'display_fields_unconfirmed', JSON.stringify(invalid));
    }
  }
});

test('a selection anchored on earlier rows requires both the driving and target fields', async () => {
  const step = { ...select, className: 'Contact', as: 'linked', from: 'items',
    filters: [{ path: 'Code', op: 'equals', valueExpression: '${previous.Code}' }] };
  const template = spec([select, step], { name: 'linked', columns: ['Description'] });
  const proof = await fixture().run(template);
  assert.equal(proof.ok, true);
  assert.deepEqual(proof.dependencies.classes, ['Asset', 'Contact']);
  assert.deepEqual(proof.fields.filter(([, , , structural]) => structural), [
    ['Asset', 'Code', true, true], ['Contact', 'Code', true, true]
  ]);
  for (const name of ['Asset', 'Contact']) {
    const restricted = fixture({ attrs: { [name]: [field('Code', denied), field('Description')] } });
    assert.equal((await restricted.run(template, {}, 'visibilityHash')).denied, true);
  }
  assert.equal((await fixture().run(spec([select, { ...step, from: 'unknown' }]))).ok, false);
});

test('proof uses effective filter bindings and class metadata, never samples cards', async () => {
  const { run, paths } = fixture({ attrs: { Asset: [field('Code'), field('Risk')] } });
  const template = spec([{ type: 'selectCards', as: 'items', classNameParam: 'source', filters: [
    { path: 'Risk', op: 'equals', valueExpression: '${param.risk}', skipIfParamMissing: true }
  ] }], table, { params: { source: { default: 'Asset' }, risk: { required: false } } });
  const one = await run(template, { risk: 'high' });
  const two = await run(template, { risk: 'low' });
  assert.equal(one.ok, true, JSON.stringify(one));
  assert.deepEqual(one.dependencies, { classes: ['Asset'], domains: [] });
  assert.deepEqual(one.executionSpec, template);
  assert.equal(one.partial, false);
  assert.match(one.shapeHash, /^[a-f0-9]{64}$/);
  assert.equal(one.shapeHash, two.shapeHash, 'the caller, not the permission shape, keys filter values');
  assert.notEqual(one.shapeHash, (await run(template)).shapeHash, 'an absent optional filter is not structural');
  const reordered = await fixture({ attrs: { Asset: [field('Risk'), field('Code')] } }).run(template, { risk: 'high' });
  assert.equal(one.shapeHash, reordered.shapeHash);
  const different = await fixture({ attrs: { Asset: [field('Code'), field('Risk'), field('Unprojected')] } }).run(template, { risk: 'high' });
  assert.notEqual(one.shapeHash, different.shapeHash, 'an unprojected field can change the serialized trace');
  assert.ok(paths.every((path) => path === '/cmdbuild/services/rest/v3/classes?scope=service&detailed=true&limit=1000' ||
    path.includes('/classes/Asset')));
});

test('visibilityHash projects inaccessible display fields and aliases before execution; permissionOnly rejects', async () => {
  const { run } = fixture({ attrs: { Asset: [field('Code'), field('Secret', denied)] } });
  const template = spec([{ ...select, columns: [{ path: 'Secret', as: 'PrivateAlias' }, 'Code'] }], {
    ...table, published: true, columns: ['Code', 'PrivateAlias', 'HiddenByCatalog'],
    columnLabels: { Code: 'Code label', PrivateAlias: 'Private label', HiddenByCatalog: 'Hidden label' }
  });
  const snapshot = structuredClone(template);
  const limited = await run(template, {}, 'visibilityHash');
  assert.equal(limited.ok, true, JSON.stringify(limited));
  assert.equal(limited.partial, true);
  assert.deepEqual(limited.hiddenColumnsByTable, { items: ['PrivateAlias', 'HiddenByCatalog'] });
  assert.deepEqual(limited.executionSpec.steps[0].columns, ['Code']);
  assert.deepEqual(limited.executionSpec.result.tables[0], {
    ...table, published: true, columnLabels: { Code: 'Code label' }
  });
  assert.deepEqual(template, snapshot);
  assert.deepEqual(await run(template), { ok: false, reason: 'display_fields_unconfirmed', denied: true });
  assert.deepEqual(await run(spec([select], { ...table, columns: ['Code', 'Absent'] })),
    { ok: false, reason: 'display_fields_unconfirmed', denied: false });
  const fullCatalog = fixture({ attrs: { Asset: [field('Code'), field('Secret'), field('HiddenByCatalog')] } });
  assert.notEqual((await fullCatalog.run(template, {}, 'visibilityHash')).shapeHash, limited.shapeHash);
});

test('structural filter aliases and sorted or grouped fields are never hidden', async () => {
  const { run } = fixture({ attrs: { Asset: [field('Code'), field('Secret', denied)] } });
  const first = { ...select, columns: [{ path: 'Secret', as: 'PrivateAlias' }] };
  const filter = { type: 'filterRows', as: 'filtered', from: 'items', filters: [{ column: 'PrivateAlias', op: 'equals', value: 'X' }] };
  const structural = { ok: false, reason: 'structural_field_unconfirmed', denied: true };
  assert.deepEqual(await run(spec([first, filter], { ...table, name: 'filtered' }), {}, 'visibilityHash'), structural);
  for (const presentation of [{ sortColumn: 'PrivateAlias' }, { groupBy: 'Secret' }, { rowGroups: [{ column: 'Secret' }] }]) {
    assert.deepEqual(await run(spec([first], { ...table, presentation }), {}, 'visibilityHash'), structural);
  }
  assert.deepEqual(await run(spec([first], { ...table, columns: ['PrivateAlias'] }), {}, 'visibilityHash'),
    { ok: false, reason: 'display_fields_unconfirmed', denied: false });
});

test('filterRows proves the operator it executes, including direct IPv4 comparisons', async () => {
  const cases = [
    ['contains', 'net', 'subnet', 'other'],
    ['isIpv4', undefined, '192.0.2.12', '192.0.2.999'],
    ['isIpv4Network', undefined, '192.0.2.0/24', '192.0.2.12'],
    ['ipv4InCidr', '192.0.2.0/24', '192.0.2.12', '192.0.3.12'],
    ['ipv4InRange', '192.0.2.10-192.0.2.20', '192.0.2.20', '192.0.2.21'],
    ['ipv4CidrOverlaps', '192.0.2.0/25', '192.0.2.0/24', '192.0.2.128/25'],
    ['ipv4CidrContains', '192.0.2.0/25', '192.0.2.0/24', '192.0.2.0/26']
  ];
  const { run } = fixture();
  for (const mode of ['permissionOnly', 'visibilityHash']) {
    for (const key of ['op', 'operator']) for (const [op, value, keep, drop] of cases) {
      const filter = { column: 'Code', [key]: op, ...(value === undefined ? {} : { value }) };
      const step = { type: 'filterRows', from: 'items', as: 'filtered', filters: [filter] };
      const proof = await run(spec([select, step], { ...table, name: step.as }), {}, mode);
      assert.equal(proof.ok, true, JSON.stringify({ filter, proof }));
      assert.deepEqual(executionValidationForSpec(proof.executionSpec).errors, []);
      assert.ok(proof.fields.some(([name, field, , structural]) => name === 'Asset' && field === 'Code' && structural));
      const context = { items: { rows: [{ Code: drop }, { Code: keep }] } };
      const result = executeFilterRows(proof.executionSpec.steps[1], {}, context, { maxRows: 10 });
      assert.deepEqual(result.rows, [{ Code: keep }], JSON.stringify(filter));
    }
  }
});

test('filterRows rejects conflicts and unsupported operators even without input rows', async () => {
  const { run } = fixture();
  for (const invalid of [{ op: 'equals', operator: 'contains' }, { operator: '' }, { op: null },
    { operator: 'gt' }, { op: 'notIn' }, { operator: 'ipv4InNetwork' }, { operator: 'matches' }]) {
    const step = { type: 'filterRows', from: 'items', as: 'filtered', where: [{ field: 'Code', value: 'A', ...invalid }] };
    const template = spec([select, step], { ...table, name: step.as });
    assert.equal(executionValidationForSpec(template).errors[0]?.path, '$.steps[1].where[0]');
    for (const mode of ['permissionOnly', 'visibilityHash']) {
      const proof = await run(template, {}, mode);
      assert.equal(proof.reason, 'unsupported_plan', JSON.stringify(invalid));
    }
    for (const rows of [[], [{ Code: 'A' }]]) {
      assert.throws(() => executeFilterRows(step, {}, { items: { rows } }, { maxRows: 10 }), /filterRows/);
    }
  }
});

test('filterRows defaults to equals only when omitted and keeps matching rules separate', async () => {
  const { run } = fixture();
  const context = { items: { rows: [{ Code: 'A' }, { Code: 'AB' }] } };
  const filtered = (filter) => ({ type: 'filterRows', from: 'items', as: 'filtered', filters: [{ field: 'Code', value: 'A', ...filter }] });
  const execute = (step) => executeFilterRows(step, {}, context, { maxRows: 10 }).rows;
  const matching = filtered({ matchCondition: true, operator: 'contains' });
  assert.deepEqual(execute(matching), context.items.rows);
  assert.throws(() => execute(filtered({ matchCondition: true, operator: 'contains', op: 'equals' })), /filterRows/);
  for (const mode of ['permissionOnly', 'visibilityHash']) {
    const prove = (step) => run(spec([select, step], { ...table, name: step.as }), {}, mode);
    const implicit = await prove(filtered({}));
    assert.deepEqual(execute(implicit.executionSpec.steps[1]), [{ Code: 'A' }]);
    assert.equal((await prove(matching)).reason, 'unsupported_plan');
    assert.equal((await prove(filtered({ operator: 'equals', compareAs: 'id' }))).reason, 'unsupported_plan');
  }
});

test('raw reference output proves target class and labels; reference path proves its terminal field', async () => {
  const asset = [field('Code'), field('Owner', { type: 'reference', targetClass: 'Contact' })];
  const template = spec([select], { ...table, columns: ['Code', 'Owner'] });
  const full = await fixture({ attrs: { Asset: asset } }).run(template);
  assert.equal(full.ok, true, JSON.stringify(full));
  assert.deepEqual(full.dependencies.classes, ['Asset', 'Contact']);
  const { run } = fixture({ attrs: { Asset: asset, Contact: [field('Code'), field('Description', denied)] } });
  assert.deepEqual(await run(template), { ok: false, reason: 'display_fields_unconfirmed', denied: true });
  const projected = await run(template, {}, 'visibilityHash');
  assert.deepEqual(projected.hiddenColumnsByTable, { items: ['Owner'] });
  const chain = await run(spec([{ ...select, columns: [{ path: 'Owner.Code', as: 'OwnerCode' }] }],
    { ...table, columns: ['OwnerCode'] }));
  assert.equal(chain.ok, true, JSON.stringify(chain));
  const unknown = await fixture({ attrs: { Asset: [field('Code'), field('Owner', { type: 'reference' })] } }).run(template);
  assert.deepEqual(unknown, { ok: false, reason: 'field_path_unconfirmed', denied: false });
});

test('domain expansion validates direction, endpoint descendants and projected origin fields', async () => {
  const domain = { ...flags, name: 'RunsAt', source: 'Asset', destination: 'Site', destinations: ['Site', 'Workstation'] };
  const relation = { type: 'expandRelations', as: 'relations', from: 'items', domainParam: 'domain',
    targetClassParam: 'target', direction: 'source', includeSource: false };
  const template = spec([select, relation], { name: 'relations', columns: ['Code', 'SourceDescription', 'Domain'] },
    { params: { domain: { default: 'RunsAt' }, target: { default: 'Workstation' } } });
  const full = await fixture({ domains: { RunsAt: domain } }).run(template);
  assert.equal(full.ok, true, JSON.stringify(full));
  assert.deepEqual(full.dependencies, { classes: ['Asset', 'Site', 'Workstation'], domains: ['RunsAt'] });
  const unconfirmed = await fixture({ domains: { RunsAt: { ...domain, _can_read: undefined } } }).run(template);
  assert.deepEqual(unconfirmed, { ok: false, reason: 'metadata_permission_unconfirmed', denied: false });
  const { run } = fixture({ domains: { RunsAt: domain }, attrs: { Asset: [field('Code'), field('Description', denied)] } });
  assert.deepEqual(await run(template), { ok: false, reason: 'display_fields_unconfirmed', denied: true });
  assert.deepEqual((await run(template, {}, 'visibilityHash')).hiddenColumnsByTable, { relations: ['SourceDescription'] });
  const forbiddenTarget = await fixture({ domains: { RunsAt: { ...domain, disabledDestinationDescendants: ['Workstation'] } } }).run(template);
  assert.deepEqual(forbiddenTarget, { ok: false, reason: 'domain_endpoints_unconfirmed', denied: false });
  const inverse = await fixture({ domains: { RunsAt: domain } }).run(spec([select, { ...relation, direction: 'destination' }],
    template.result.tables[0], { params: template.params }));
  assert.deepEqual(inverse, { ok: false, reason: 'domain_endpoints_unconfirmed', denied: false });
});

const domainsByHop = {
  RunsAt: entry('RunsAt', { source: 'Asset', destination: 'Site' }),
  ManagedBy: entry('ManagedBy', { source: 'Site', destination: 'Contact' })
};
const hosts = { type: 'expandRelations', purpose: 'objectMatching', as: 'hosts', from: 'items',
  domain: 'RunsAt', targetClass: 'Site', direction: 'source', distinct: true };
const admins = { ...hosts, as: 'admins', from: 'hosts', domain: 'ManagedBy', targetClass: 'Contact' };
const viewColumn = (path) => ({ path, as: path, multiMode: 'join', separator: ', ', emptyRow: true });
const anchoredTarget = { ...select, as: 'targets', from: 'items', className: 'Target' };
const targetClasses = [entry('Asset'), entry('Target'), entry('Contact')];

test('an invalid source prefix cannot mask an explicit target attribute denial', async () => {
  const target = { ...anchoredTarget, sourcePrefix: 'Source.' };
  const output = { ...table, name: target.as };
  const attrs = { Target: [field('Code'), field('Area', denied)] };
  const { run } = fixture({ classes: targetClasses, attrs });
  const filtered = { ...target, filters: [{ path: 'Area', op: 'exists' }] };
  assert.deepEqual(await run(spec([select, filtered], output)), structuralDenied);
  assert.deepEqual(await run(spec([select, target], { ...output, columns: ['Area'] })),
    { ok: false, denied: true, reason: 'display_fields_unconfirmed' });
  const driver = fixture({ classes: targetClasses, attrs: { Asset: [field('Area', denied)] } });
  assert.deepEqual(await driver.run(spec([select, target], { ...output, columns: ['Source.Area'] })),
    { ok: false, denied: true, reason: 'display_fields_unconfirmed' });
  const diagnostics = {};
  const result = await run(spec([select, target], { ...output, columns: ['Source.Code'] }),
    {}, 'permissionOnly', false, false, diagnostics);
  assert.deepEqual(result, { ok: false, denied: false, reason: 'unsupported_plan' });
  assert.deepEqual(diagnostics.planIssue, { issue: 'invalid_prefix', setting: 'sourcePrefix',
    stepType: 'selectCards', stepAlias: target.as, stepIndex: 1 });
});

test('a source prefix matching the built-in Id does not require an explicit attribute', async () => {
  const target = { ...anchoredTarget, sourcePrefix: 'I', filters: [{ path: 'Id', op: 'equals', value: 2 }] };
  const template = spec([select, target], { ...table, name: target.as });
  for (const mode of ['permissionOnly', 'visibilityHash']) {
    const { run } = fixture({ classes: targetClasses });
    const proof = await run(template, {}, mode);
    assert.deepEqual(proof.executionSpec, template);
    assert.ok(proof.fields.some(([cls, key, allowed, structural]) => cls === 'Target' && key === 'Id' && allowed && structural));
    const attrs = { Target: [field('Code'), field('Id', denied)] };
    assert.deepEqual(await fixture({ classes: targetClasses, attrs }).run(template, {}, mode), structuralDenied);
  }
});

test('a prefixed target attribute is not a driver copy unless the driver produces that key', async () => {
  const target = anchoredTarget;
  const output = { name: target.as, columns: ['Code', 'Source_Zone'] };
  const template = spec([select, target], output);
  const prove = (mode, Asset, Target, report = template) => fixture({ classes: targetClasses, attrs: { Asset, Target } }).run(report, {}, mode);
  for (const mode of ['permissionOnly', 'visibilityHash']) {
    const code = field('Code');
    const zone = field('Source_Zone');
    const local = await prove(mode, [code], [code, zone]);
    assert.deepEqual(local.executionSpec, template);
    assert.deepEqual(local.fields, [['Target', 'Code', true, false], ['Target', 'Source_Zone', true, false]]);
    const copied = await prove(mode, [code, field('Zone')], [code]);
    assert.ok(copied.fields.some(([cls, key]) => cls === 'Asset' && key === 'Zone'));
    for (const flag of [{}, denied]) {
      const collision = await prove(mode, [code, field('Zone', flag)], [code, zone]);
      assert.equal(collision.reason, 'field_path_unconfirmed');
    }
    assert.equal((await prove(mode, [code], [code])).reason, 'field_path_unconfirmed');
    for (const [asset, targets] of [[[code], [code, field('Source_Zone', denied)]], [[code, field('Zone', denied)], [code]]]) {
      const restricted = await prove(mode, asset, targets);
      if (mode === 'permissionOnly') assert.equal(restricted.denied, true);
      else assert.deepEqual(restricted.hiddenColumnsByTable, { targets: ['Source_Zone'] });
      const sorted = spec([select, target], { ...output, sortColumn: 'Source_Zone' });
      assert.deepEqual(await prove(mode, asset, targets, sorted), structuralDenied);
    }
  }
});

test('a prefixed target reference proves each segment on selection and viewComposer rows', async () => {
  const path = 'Source_Owner.Description';
  const view = { type: 'enrichRows', purpose: 'viewComposer', from: anchoredTarget.as, as: 'view', columns: [viewColumn(path)] };
  const steps = [select, anchoredTarget, view];
  const owner = field('Source_Owner', { type: 'reference', targetClass: 'Contact' });
  const attrs = { Target: [field('Code'), owner], Contact: [field('Code', denied), field('Description')] };
  const output = { name: view.as, columns: ['Code', path] };
  for (const mode of ['permissionOnly', 'visibilityHash']) {
    const prove = (data, plan = steps, table = output) =>
      fixture({ classes: targetClasses, attrs: data }).run(spec(plan, table), {}, mode);
    for (const plan of [[select, anchoredTarget], [select, { ...anchoredTarget, columns: [path] }], steps]) {
      const table = { ...output, name: plan.at(-1).as };
      const proof = await prove(attrs, plan, table);
      assert.deepEqual(proof.executionSpec, spec(plan, table));
      assert.deepEqual(proof.fields, [['Contact', 'Description', true, false], ['Target', 'Code', true, false],
        ['Target', 'Source_Owner', true, false]]);
    }
    const classes = targetClasses.map((item) => item.name === 'Contact' ? entry('Contact', denied) : item);
    assert.deepEqual(await fixture({ classes, attrs }).run(spec(steps, output), {}, mode),
      { ok: false, reason: 'access_denied', denied: true });
    const expanded = { ...view, columns: [{ ...viewColumn(path), multiMode: 'rows' }] };
    for (const restricted of [{ ...attrs, Target: [field('Code'), { ...owner, ...denied }] },
      { ...attrs, Contact: [field('Description', denied)] }]) {
      const blocked = await prove(restricted);
      if (mode === 'permissionOnly') assert.deepEqual(blocked, { ok: false, reason: 'display_fields_unconfirmed', denied: true });
      else {
        assert.deepEqual(blocked.hiddenColumnsByTable, { view: [path] });
        assert.deepEqual(blocked.executionSpec.steps[2].columns, []);
        const cache = reportSourceAccess(blocked).classes.get('Target');
        assert.equal(cache.accepts({ _Source_Owner_description: 'restricted' }), false);
      }
      assert.deepEqual(await prove(restricted, [select, anchoredTarget, expanded]), structuralDenied);
    }
    const ambiguous = { ...attrs, Asset: [field('Owner')] };
    assert.equal((await prove(ambiguous)).reason, 'field_path_unconfirmed');
    assert.equal((await prove(ambiguous, [select, { ...anchoredTarget, columns: [path] }],
      { ...output, name: anchoredTarget.as })).reason, 'field_path_unconfirmed');
  }
});

test('unused driver collisions do not grant access or block an independent target projection', async () => {
  const template = spec([select, anchoredTarget], { ...table, name: anchoredTarget.as });
  for (const mode of ['permissionOnly', 'visibilityHash']) {
    for (const flag of [undefined, denied, { _can_read: undefined }]) {
      const attrs = { Asset: [field('Zone', flag)], Target: [field('Code'), field('Source_Zone', flag)] };
      const proof = await fixture({ classes: targetClasses, attrs }).run(template, {}, mode);
      assert.deepEqual(proof.executionSpec, template);
      assert.deepEqual(proof.fields, [['Target', 'Code', true, false]]);
      assert.equal(proof.partial, false);
      if (flag) {
        const access = reportSourceAccess(proof);
        assert.deepEqual(access.classes.get('Asset').project({ Zone: 'hidden' }), {});
        assert.deepEqual(access.classes.get('Target').project({ Code: 'ok', Source_Zone: 'hidden' }), { Code: 'ok' });
      }
    }
  }
});

test('ambiguous copies fail closed through projections, downstream inputs and implicit cell identities', async () => {
  const steps = [select, anchoredTarget];
  const output = { ...table, name: anchoredTarget.as };
  const next = { ...select, from: anchoredTarget.as, as: 'next', className: 'Contact' };
  const filter = { type: 'filterRows', from: anchoredTarget.as, as: 'filtered', filters: [{ column: 'Source_Zone', op: 'exists' }] };
  const match = { type: 'matchRows', from: 'items', with: anchoredTarget.as, as: 'matched',
    rules: [{ leftColumn: 'Code', rightColumn: 'Code' }], rightPrefix: 'Right_' };
  const link = { mode: 'link', urlTemplate: '/${row.Source_Zone}' };
  const attrs = { Asset: [field('Code'), field('Zone')], Target: [field('Code'), field('Source_Zone')] };
  for (const mode of ['permissionOnly', 'visibilityHash']) {
    const reject = async (plan, data = attrs) => {
      const proof = await fixture({ classes: targetClasses, attrs: data }).run(plan, {}, mode);
      assert.deepEqual(proof, { ok: false, reason: 'field_path_unconfirmed', denied: false });
      assert.equal(reportSourceAccess(proof), null);
    };
    await reject(spec([select, { ...anchoredTarget, columns: [{ path: 'Source_Zone', as: 'ZoneLabel' }] }], output));
    await reject(spec([select, { ...anchoredTarget, filters: [{ path: 'Source_Zone', op: 'exists' }] }], output));
    await reject(spec(steps, { ...output, presentation: { columnLinks: { Code: link } } }));
    await reject(spec([...steps, filter], { ...output, name: filter.as }));
    await reject(spec([...steps, next], { name: next.as, columns: ['Source_Source_Zone'] }));
    await reject(spec([...steps, { ...next, filters: [{ path: 'Code', valueColumn: 'Source_Zone' }] }],
      { ...output, name: next.as }));
    await reject(spec([...steps, match], { name: match.as, columns: ['Right_Source_Zone'] }));
    for (const key of ['_id', 'Id', 'Type']) {
      await reject(spec(steps, output), { Asset: [field(key)], Target: [field('Code'), field('Source_' + key)] });
    }
  }
});

test('matching row filters cannot mask ambiguous inputs or outputs behind unsupported_plan', async () => {
  const target = { ...anchoredTarget, sourcePrefix: 'Asset_' };
  const attrs = { Asset: [field('Zone')], Target: [field('Code'), field('Asset_Zone')] };
  const { run } = fixture({ classes: targetClasses, attrs });
  const filtered = (column, columns) => spec([select, target, { type: 'filterRows', as: 'filtered', from: target.as,
    filters: [{ column, matchCondition: true, operator: 'contains', value: 'B' }] }], { name: 'filtered', columns });
  const generated = filtered('Code', ['Asset_Zone']);
  generated.steps[2].ruleJoin = 'all';
  Object.assign(generated.steps[2].filters[0], { action: 'include', leftRegex: '', rightRegex: '' });
  const interrupted = spec([select, target, { type: 'filterRows', as: 'filtered', from: target.as,
    filters: [{ column: 'Code', op: 'equals', value: 'B', compareAs: 'id' }] }],
  { name: 'filtered', columns: ['Asset_Zone'] });
  for (const mode of ['permissionOnly', 'visibilityHash']) {
    for (const plan of [filtered('Code', ['Code', 'Asset_Zone']), filtered('Asset_Zone', ['Code']), generated, interrupted]) {
      assert.deepEqual(executionValidationForSpec(plan).errors, []);
      assert.deepEqual(await run(plan, {}, mode), { ok: false, reason: 'field_path_unconfirmed', denied: false });
    }
    assert.equal((await run(filtered('Code', ['Code']), {}, mode)).reason, 'unsupported_plan');
  }
});

test('viewComposer paths belong to the enriched alias and survive relation source copying', async () => {
  const path = 'Owner.Description';
  const view = { type: 'enrichRows', purpose: 'viewComposer', from: 'items', as: 'view', columns: [viewColumn(path)] };
  const steps = [select, view, { ...hosts, from: 'view' }];
  const column = 'Source_' + path;
  const output = { name: 'hosts', columns: ['Code', column] };
  const owner = field('Owner', { type: 'reference', targetClass: 'Contact' });
  const attrs = { Asset: [owner], Contact: [field('Description')] };
  for (const mode of ['permissionOnly', 'visibilityHash']) {
    const prove = (attributes, plan = steps, table = output) =>
      fixture({ attrs: attributes, domains: domainsByHop }).run(spec(plan, table), {}, mode);
    const proof = await prove(attrs);
    assert.deepEqual(proof.executionSpec, spec(steps, output));
    assert.ok(proof.fields.some(([cls, key]) => cls === 'Asset' && key === 'Owner'));
    assert.ok(proof.fields.some(([cls, key]) => cls === 'Contact' && key === 'Description'));
    const filter = { type: 'filterRows', from: 'hosts', as: 'filtered', filters: [{ column, operator: 'exists' }] };
    const filtered = (data) => prove(data, [...steps, filter], { ...table, name: filter.as });
    const structural = await filtered(attrs);
    assert.ok(structural.fields.some(([cls, key, , used]) => cls === 'Contact' && key === 'Description' && used));
    assert.equal((await prove(attrs, [select, view, hosts])).reason, 'field_path_unconfirmed');
    assert.equal((await prove({ ...attrs, Workstation: [field('Source_Owner')] })).reason, 'field_path_unconfirmed');
    for (const restricted of [{ ...attrs, Asset: [{ ...owner, ...denied }] }, { ...attrs, Contact: [field('Description', denied)] }]) {
      const blocked = await prove(restricted);
      if (mode === 'permissionOnly') assert.equal(blocked.denied, true);
      else {
        assert.deepEqual(blocked.hiddenColumnsByTable, { hosts: [column] });
        assert.deepEqual(blocked.executionSpec.steps[1].columns, []);
        assert.deepEqual(blocked.executionSpec.result.tables[0].columns, ['Code']);
        assert.deepEqual(await prove(restricted, steps, { ...output, sortColumn: column }), structuralDenied);
        assert.deepEqual(await filtered(restricted), structuralDenied);
      }
    }
  }
});

test('ordinary Designer relation and viewComposer prove actual target attributes, paths and Source labels', async () => {
  const { steps } = compileObjectFlowToSpec({ version: 1, steps: [], result: { tables: [] } }, {
    version: 1, selections: [{ alias: 'objects', className: 'IS', name: 'Systems', columns: ['Code'],
      rules: [{ action: 'include', path: 'Code', op: 'matches', regex: '.*' }] }],
    operations: [{ type: 'relation', from: 'objects', as: 'relatedObjects1', domain: 'Hosts',
      targetClass: 'Server', direction: 'source', columns: ['Code'], distinct: true }],
    publishedAlias: 'relatedObjects1'
  });
  const columns = ['SourceDescription', 'SourceId', 'RelatedId', 'Code', 'Owner.Description'];
  const ordinary = spec(structuredClone(steps), { name: 'relatedObjects1', columns: columns.slice(0, 4) });
  Object.assign(steps[1], { sourceClass: 'IS', sourceClassColumn: 'Class', sourceIdColumn: '_id',
    perCardLimit: 100, columns: [viewColumn('Code'), viewColumn('Owner.Description')] });
  steps.push({ type: 'enrichRows', purpose: 'viewComposer', from: 'relatedObjects1',
    as: 'relatedObjects1View', columns: columns.map(viewColumn) });
  const template = spec(steps, { name: 'relatedObjects1View', columns, published: true });
  template.result.presentation = { tables: [{ name: 'relatedObjects1View', titleParam: '', columnLinks: {}, rowGroupBy: [] }] };
  const setup = { classes: [entry('IS'), entry('Server'), entry('Person')],
    domains: { Hosts: entry('Hosts', { source: 'IS', destination: 'Server' }) },
    attrs: { Server: [field('Code'), field('Owner', { type: 'reference', targetClass: 'Person' })] } };
  for (const mode of ['permissionOnly', 'visibilityHash']) {
    const diagnostics = {};
    const direct = await fixture(setup).run(ordinary, {}, mode);
    assert.deepEqual(direct.executionSpec, ordinary);
    assert.deepEqual(direct.dependencies, { classes: ['IS', 'Server'], domains: ['Hosts'] });
    const proof = await fixture(setup).run(template, {}, mode, false, false, diagnostics);
    assert.equal(proof.ok, true, JSON.stringify(diagnostics));
    assert.equal(diagnostics.planIssue, undefined);
    assert.deepEqual(proof.executionSpec, template);
    assert.deepEqual(proof.dependencies, { classes: ['IS', 'Person', 'Server'], domains: ['Hosts'] });
    assert.ok(proof.fields.some(([name, key]) => name === 'Person' && key === 'Description'));
    const attrs = { ...setup.attrs, Person: [field('Description', denied)] };
    const blocked = await fixture({ ...setup, attrs }).run(template, {}, mode);
    if (mode === 'permissionOnly') assert.deepEqual(blocked, { ok: false, reason: 'display_fields_unconfirmed', denied: true });
    else assert.deepEqual(blocked.hiddenColumnsByTable, { relatedObjects1View: ['Owner.Description'] });
  }
});

test('successive relations distinguish immediate Source labels from copied metadata and prove each domain', async () => {
  const columns = ['Code', 'SourceId', 'SourceCode', 'Source_SourceCode', 'Source_SourceId',
    'Source_RelatedClass', 'Source_RelatedId', 'Source_Domain', 'Source_Source_Tag'];
  const template = spec([select, hosts, admins], { name: 'admins', columns });
  const attrs = { Asset: [field('Code'), field('Tag')] };
  const setup = { domains: domainsByHop, attrs };
  for (const mode of ['permissionOnly', 'visibilityHash']) {
    const proof = await fixture(setup).run(template, {}, mode);
    assert.equal(proof.ok, true, JSON.stringify(proof));
    assert.deepEqual(proof.dependencies.domains, ['ManagedBy', 'RunsAt']);
    assert.deepEqual(proof.fields.filter(([, key]) => key === 'Code').map(([cls]) => cls), ['Asset', 'Contact', 'Workstation']);
    assert.ok(proof.fields.some(([cls, key]) => cls === 'Asset' && key === 'Tag'));
    for (const cls of ['Asset', 'Workstation']) {
      const restricted = { ...attrs, [cls]: [field('Code'), field('_id', denied), field('Tag')] };
      assert.deepEqual(await fixture({ ...setup, attrs: restricted }).run(template, {}, mode), structuralDenied);
    }
    const domains = { ...domainsByHop, ManagedBy: { ...domainsByHop.ManagedBy, ...denied } };
    assert.deepEqual(await fixture({ ...setup, domains }).run(template, {}, mode), { ok: false, reason: 'access_denied', denied: true });
    const disabled = { ...domainsByHop, ManagedBy: { ...domainsByHop.ManagedBy, disabledSourceDescendants: ['Workstation'] } };
    assert.equal((await fixture({ ...setup, domains: disabled }).run(template, {}, mode)).reason, 'domain_endpoints_unconfirmed');
  }
  const restricted = fixture({ ...setup, attrs: { Asset: [field('Code', denied), field('Tag')] } });
  assert.equal((await restricted.run(template)).denied, true);
  assert.deepEqual((await restricted.run(template, {}, 'visibilityHash')).hiddenColumnsByTable, { admins: ['Source_SourceCode'] });
  const custom = spec([select, hosts, { ...admins, sourcePrefix: 'Prev_' }],
    { name: 'admins', columns: ['Prev_SourceId', 'Prev_SourceCode', 'Prev_Source_Tag'] });
  assert.equal((await fixture(setup).run(custom)).ok, true);
  const simple = (step, column) => spec([select, hosts, step], { name: 'admins', columns: [column] });
  assert.equal((await fixture(setup).run(simple({ ...admins, includeSource: false }, 'SourceCode'))).ok, true);
  for (const column of ['Source_Class', 'Source__id', 'Source_Code', 'Source_Description', 'Source_Id']) {
    assert.equal((await fixture(setup).run(simple(admins, column))).ok, false, column);
  }
  assert.equal((await fixture(setup).run(simple({ ...admins, includeSource: false }, 'Source_SourceId'))).ok, false);
  const collision = { ...attrs, Contact: [field('Code'), field('Source_SourceCode')] };
  assert.equal((await fixture({ ...setup, attrs: collision }).run(template)).reason, 'field_path_unconfirmed');
});

test('domain proofs depend on the real endpoint chains, not unreferenced catalog entries', async () => {
  const classes = [entry('Asset'), entry('Root', { prototype: true }), entry('Mid', { parent: 'Root', prototype: true }),
    entry('Host', { parent: 'Mid' }), entry('Subnet', { parent: 'Root' }), entry('Other')];
  const domain = entry('At', { source: 'Asset', destination: 'Root' });
  const expand = { type: 'expandRelations', from: 'items', domain: 'At', direction: 'direct' };
  const host = { ...expand, as: 'hosts', targetClass: 'Host' };
  const subnet = { ...expand, as: 'subnets', targetClass: 'Subnet' };
  const template = spec([select, host, subnet], { name: 'subnets', columns: ['Code'] });
  const prove = (data, plan = template) => fixture({ classes, domains: { At: data } }).run(plan);
  const clean = await prove(domain);
  assert.equal(clean.ok, true);
  const extra = { ...domain, sources: ['Retired'], destinations: ['Root', 'Other', 'Archived'],
    disabledDestinationDescendants: ['Deleted'] };
  const proof = await prove(extra);
  assert.equal(proof.ok, true);
  assert.equal(proof.shapeHash, clean.shapeHash);
  const source = relationSourceAccess(reportSourceAccess(proof), 'Asset', ['At']);
  for (const className of ['Host', 'Subnet', 'Root', 'Mid', 'Other', 'Deleted']) {
    assert.equal(source.accepts('At', { className: 'Asset' }, { className }), ['Host', 'Subnet'].includes(className));
  }
  const reversed = entry('At', { ...extra, source: 'Root', destination: 'Asset' });
  for (const direction of ['inverse', 'both']) {
    const plan = spec([select, { ...host, direction }], { name: 'hosts', columns: ['Code'] });
    assert.equal((await prove(reversed, plan)).ok, true);
  }
  const csv = spec([select, host], { name: 'hosts', columns: ['Code'] });
  csv.result.presentation = { csvExport: true };
  assert.equal((await prove(extra, csv)).ok, true);
  const diagram = savedDiagram('linked');
  const node = diagram.nodeMappings[0];
  node.from = 'hosts';
  node.dataProfile.className = node.importRole.primaryCardSourceClassName = 'Host';
  const d2 = diagramSpec(diagram, [select, host]);
  const linked = await fixture({ classes, domains: { At: extra } }).run(d2, {}, 'permissionOnly', true);
  assert.equal(linked.ok, true, JSON.stringify(linked));
});

test('blocked domain transitions identify the failing side and step; explicit denial omits names', async () => {
  const base = entry('At', { source: 'Asset', destination: 'Site' });
  for (const [change, targetClass, issue, side] of [
    [{ destination: 'Missing' }, 'Workstation', 'domain_root_missing', 'destination'],
    [{}, 'Missing', 'domain_target_missing', 'destination'],
    [{ destinations: ['Contact'] }, 'Contact', 'domain_inheritance_unconfirmed', 'destination'],
    [{ disabledDestinationDescendants: ['Workstation'] }, 'Workstation', 'domain_endpoint_disabled', 'destination'],
    [{ disabledDestinationDescendants: ['workstation'] }, 'Workstation', 'domain_endpoint_disabled', 'destination'],
    [{ disabledSourceDescendants: ['Asset'] }, 'Workstation', 'domain_endpoint_disabled', 'source'],
    [{ disabledDestinationDescendants: 'Workstation' }, 'Workstation', 'domain_metadata_invalid', 'destination'],
    [{ source: 'Site', destination: 'Asset' }, 'Workstation', 'domain_direction_mismatch', 'source'],
    [denied, 'Workstation', 'domain_access_denied']
  ]) {
    const { run } = fixture({ domains: { At: { ...base, ...change } } });
    const expand = { type: 'expandRelations', as: 'sites', from: 'items', domain: 'At', targetClass, direction: 'direct' };
    const diagnostics = {};
    const proof = await run(spec([select, expand], { ...table, name: 'sites' }), {}, 'permissionOnly', false, false, diagnostics);
    assert.equal(proof.ok, false);
    assert.equal(diagnostics.accessIssue?.issue, issue);
    if (change === denied) {
      assert.equal(proof.denied, true);
      assert.deepEqual(diagnostics.accessIssue, { mode: 'permissionOnly', kind: 'domain', issue });
    } else {
      assert.equal(proof.reason, 'domain_endpoints_unconfirmed');
      assert.equal(diagnostics.accessIssue.side, side);
      assert.equal(diagnostics.accessIssue.domain, 'At');
      assert.equal(diagnostics.accessIssue.stepAlias, 'sites');
      assert.equal(diagnostics.accessIssue.targetClass, targetClass);
    }
  }
});

test('copied origin fields cannot replace the proven structural identity of a relation row', async () => {
  const domains = { RunsAt: { ...flags, name: 'RunsAt', source: 'Asset', destination: 'Site' } };
  const attrs = { Asset: [field('Code'), field('Description'), field('Id', denied)] };
  const output = { name: 'relations', columns: ['Code', 'RelatedId'],
    presentation: { largeTable: { mode: 'all', groupKeys: ['RelatedId'] } } };
  const expand = { type: 'expandRelations', as: 'relations', from: 'items', domain: 'RunsAt', targetClass: 'Site',
    direction: 'source', sourcePrefix: 'Related' };
  for (const mode of ['permissionOnly', 'visibilityHash']) {
    assert.deepEqual(await fixture({ domains, attrs }).run(spec([select, expand], output), {}, mode),
      { ok: false, reason: 'field_path_unconfirmed', denied: false });
    assert.equal((await fixture({ domains, attrs }).run(spec([select, { ...expand, includeSource: false }], output), {}, mode)).ok, true);
  }
});

test('concrete class selection follows active readable descendants in the execution catalog', async () => {
  const classes = [entry('Asset', { prototype: false }), entry('ActiveChild', { parent: 'Asset' }),
    entry('DeniedChild', { parent: 'Asset', ...denied }), entry('InactiveChild', { parent: 'Asset', active: false })];
  const { run, paths } = fixture({ classes });
  assert.deepEqual(await run(spec()), { ok: false, reason: 'access_denied', denied: true });
  paths.length = 0;
  assert.deepEqual(await run(spec(), {}, 'visibilityHash'), { ok: false, reason: 'access_denied', denied: true });
  assert.ok(!paths.some((path) => /InactiveChild/.test(path)));
  const complete = await fixture({ classes: classes.map((item) => ({ ...item, _can_read: true })) }).run(spec());
  const omitted = await fixture({ classes: classes.filter((item) => item.name !== 'DeniedChild') }).run(spec());
  assert.equal(complete.ok, true, JSON.stringify(complete));
  assert.equal(omitted.ok, true, JSON.stringify(omitted));
  assert.notEqual(complete.shapeHash, omitted.shapeHash);
  const incomplete = fixture({ override: (url) => url.pathname.endsWith('/attributes') && { ok: true, statusCode: 200,
    json: { data: [field('Code')], meta: { total: 2 } } } });
  assert.deepEqual(await incomplete.run(spec()), { ok: false, reason: 'metadata_unconfirmed', denied: false });
  const deniedClass = fixture({ override: (url) => url.pathname.endsWith('/classes/Asset') && { ok: false, statusCode: 403 } });
  assert.deepEqual(await deniedClass.run(spec()), { ok: false, reason: 'access_denied', denied: true });
});

test('keyed pagination proves option ID, label and report match field as structural', async () => {
  const selector = { kind: 'class', source: 'Contact', idField: '_id', labelField: 'Description', matchField: 'Owner' };
  const keyed = { ...table, presentation: { largeTable: { mode: 'key', selector, groupKeys: [], reductions: [] } } };
  const asset = [field('Code'), field('Owner')];
  const proven = await fixture({ attrs: { Asset: asset } }).run(spec([select], keyed));
  assert.equal(proven.ok, true, JSON.stringify(proven));
  assert.deepEqual(proven.dependencies.classes, ['Asset', 'Contact']);
  for (const attrs of [{ Asset: [field('Code'), field('Owner', denied)] }, {
    Asset: asset, Contact: [field('Code'), field('Description', denied)]
  }]) {
    assert.deepEqual(await fixture({ attrs }).run(spec([select], keyed), {}, 'visibilityHash'),
      { ok: false, reason: 'structural_field_unconfirmed', denied: true });
  }
  const plain = { ...table, presentation: { largeTable: { mode: 'all', groupKeys: [], reductions: [] } } };
  assert.equal((await fixture().run(spec([select], plain))).ok, true);
});

test('aggregate grouping, count targets, unique targets, and tuple components are structural', async () => {
  const columns = ['Code', 'State', 'Host', 'TupleOutput', 'Rows', 'Comment'];
  const reductions = [{ kind: 'unique', column: 'State' }, { kind: 'count', column: 'Rows' },
    { kind: 'tuples', column: 'TupleOutput', fields: ['Host', 'State'] }];
  const largeTable = { mode: 'all', groupKeys: ['Code'], reductions };
  const template = spec([select], { ...table, columns, columnLabels: { Comment: 'Sensitive label' }, presentation: { largeTable } });
  const restricted = fixture({ attrs: { Asset: columns.map((name) => field(name, name === 'Comment' ? denied : {})) } });
  const proof = await restricted.run(template, {}, 'visibilityHash');
  assert.equal(proof.ok, true, JSON.stringify(proof));
  assert.deepEqual(proof.hiddenColumnsByTable, { items: ['Comment'] });
  const [output] = proof.executionSpec.result.tables;
  assert.deepEqual(output.columns, columns.slice(0, -1));
  assert.deepEqual(output.columnLabels, {});
  assert.deepEqual(output.presentation.largeTable, largeTable);
  const composed = await restricted.run(spec([select, { type: 'enrichRows', from: 'items', as: 'view',
    purpose: 'viewComposer', columns: columns.map((path) => ({ path, as: path, multiMode: 'join', emptyRow: true }))
  }], { ...template.result.tables[0], name: 'view' }), {}, 'visibilityHash');
  assert.equal(composed.ok, true, JSON.stringify(composed));
  assert.deepEqual(composed.executionSpec.steps[1].columns.map(({ path }) => path), columns.slice(0, -1));
  assert.deepEqual(composed.executionSpec.result.tables[0].columns, columns.slice(0, -1));
  const index = buildLargeTableIndex({ ...output, rows: [
    { Code: 'A', State: 'up', Host: 'h1' }, { Code: 'A', State: 'down', Host: 'h1' }
  ] });
  assert.deepEqual(index.groupsByScope.all.summaries[0].visible, {
    Code: 'A', State: 'down, up', Host: 'h1', TupleOutput: 'h1 [down, up]', Rows: 2
  });
  for (const blocked of ['Code', 'State', 'Host', 'TupleOutput', 'Rows']) {
    const fixtureWithDenied = fixture({ attrs: { Asset: columns.map((name) => field(name, name === blocked ? denied : {})) } });
    assert.deepEqual(await fixtureWithDenied.run(template, {}, 'visibilityHash'),
      { ok: false, reason: 'structural_field_unconfirmed', denied: true }, blocked);
  }
  const invalidOutput = { ...template.result.tables[0], columns: columns.filter((name) => name !== 'Host') };
  assert.deepEqual(await restricted.run(spec([select], invalidOutput), {}, 'visibilityHash'),
    { ok: false, reason: 'aggregate_fields_unconfirmed', denied: false });
  const keyed = { ...largeTable, mode: 'key', selector: { kind: 'class', source: 'Contact', idField: '_id',
    labelField: 'Description', matchField: 'State' } };
  const keyedProof = await restricted.run(spec([select], { ...table, columns, presentation: { largeTable: keyed } }), {}, 'visibilityHash');
  assert.equal(keyedProof.ok, true, JSON.stringify(keyedProof));
  assert.deepEqual(keyedProof.dependencies.classes, ['Asset', 'Contact']);
});

const savedDiagram = (id, overrides = {}) => {
  const sourceHash = 'a'.repeat(64);
  const structureTree = { version: 5, items: [{ id: 'placement', roleId: 'nodeRole', templateElementKey: 'd2node' }] };
  return {
    id, name: 'topology', type: 'topology', structureTree,
    authoring: { d2Import: { version: 3, diagramId: id, sourceHash, structureTree } },
    templateGrammar: { version: 3, roles: [{ roleId: 'nodeRole', roleKey: 'node', visualKind: 'node' }],
      elements: [{ key: 'd2node', roleKey: 'node', kind: 'node' }] },
    nodeMappings: [{ id: 'mapping', from: 'items', fields: { id: '_id', label: 'Description', code: 'Code' },
      labelTemplate: '${Description} (${param.scope})', dataProfile: { className: 'Asset', fields: ['Code'] },
      importRole: { key: 'node', structureItemId: 'placement', elementKey: 'd2node', primaryCardSourceClassName: 'Asset' } }],
    ...overrides
  };
};
const diagramSpec = (diagram, steps = [select]) => spec(steps, table, { result: { diagrams: [diagram], presentation: { outputMode: 'diagrams' } } });

test('verified D2 can use declared scalar report fields without treating them as card attributes', async () => {
  const { run, paths } = fixture();
  const diagram = savedDiagram('opaque');
  const mapping = { ...diagram.nodeMappings[0], from: call.as, fields: { id: '_id', label: 'Class' },
    labelTemplate: undefined, dataProfile: { className: 'Asset', fields: ['Class', 'Derived.Code'] } };
  const prove = (node) => run(diagramSpec({ ...diagram, nodeMappings: [node] }, [call]), {}, 'permissionOnly', true, true);
  assert.equal((await prove(mapping)).ok, true);
  assert.equal(paths.length, 0);
  assert.equal((await prove({ ...mapping, fields: { ...mapping.fields, label: 'Undeclared' } })).ok, false);
  assert.equal((await prove({ ...mapping, fields: { ...mapping.fields, label: 'Target' } })).ok, false);
});

test('verified diagram-only input proves renderer labels and metadata without rewriting the signed D2', async () => {
  const template = diagramSpec(savedDiagram('stable-diagram'));
  const { run, paths } = fixture();
  assert.deepEqual(await run(template), { ok: false, reason: 'diagram_access_unconfirmed', denied: false });
  assert.deepEqual(paths, []);
  const proof = await run(template, { scope: 'test' }, 'permissionOnly', true);
  assert.equal(proof.ok, true, JSON.stringify(proof));
  assert.deepEqual(proof.executionSpec, template);
  assert.deepEqual(proof.dependencies, { classes: ['Asset'], domains: [] });
  const [rendered] = buildResultDiagrams(proof.executionSpec, { items: { rows: [
    { Class: 'Asset', _id: 17, Code: 'ASSET', Description: 'Approved node', NotMapped: 'raw-secret' }
  ] } }, { scope: 'test' }, { maxRows: 10 });
  assert.equal(rendered.nodes[0].label, 'Approved node (test)');
  assert.match(rendered.d2.source, /Approved node/);
  assert.doesNotMatch(rendered.d2.source, /raw-secret/);
  assert.notEqual(proof.shapeHash, (await run(diagramSpec(savedDiagram('other-diagram')), {}, 'permissionOnly', true)).shapeHash);
  const hiddenFallback = fixture({ attrs: { Asset: [field('Code'), field('Description'), field('href', denied)] } });
  assert.deepEqual(await hiddenFallback.run(template, {}, 'visibilityHash', true),
    { ok: false, reason: 'structural_field_unconfirmed', denied: true });
  const unknownProfile = savedDiagram('reference-profile');
  unknownProfile.nodeMappings[0].dataProfile.fields.push('Owner');
  const attrs = { Asset: [field('Code'), field('Description'), field('Owner', { type: 'reference', targetClass: 'Contact' })] };
  assert.deepEqual(await fixture({ attrs }).run(diagramSpec(unknownProfile), {}, 'visibilityHash', true),
    { ok: false, reason: 'diagram_access_unconfirmed', denied: false });
});

test('D2 edges prove explicit endpoints and edge aggregation, not dependent placement heuristics', async () => {
  const mapping = { from: 'items', fields: { source: 'Start', target: 'End', label: 'Code' },
    type: 'computed', importRole: { elementKey: 'd2edge', sourceKey: 'node', targetKey: 'node' },
    aggregation: { enabled: true, groupBy: ['Protocol'] } };
  const diagram = savedDiagram('edges', { edgeMappings: [mapping] });
  diagram.templateGrammar.edges = [{ key: 'd2edge', sourceRoleKey: 'node', targetRoleKey: 'node' }];
  const template = diagramSpec(diagram);
  const fields = ['Code', 'Description', 'Start', 'End', 'Protocol'];
  const ok = await fixture({ attrs: { Asset: fields.map((name) => field(name)) } }).run(template, {}, 'permissionOnly', true);
  assert.equal(ok.ok, true, JSON.stringify(ok));
  for (const deniedField of ['Start', 'End', 'Protocol']) {
    const attrs = { Asset: fields.map((name) => field(name, name === deniedField ? denied : {})) };
    assert.deepEqual(await fixture({ attrs }).run(template, {}, 'visibilityHash', true),
      { ok: false, reason: 'structural_field_unconfirmed', denied: true });
  }
  const unsupported = savedDiagram('heuristic', { edgeMappings: [{ ...mapping, type: 'attributeEndpoints' }] });
  assert.deepEqual(await fixture().run(diagramSpec(unsupported), {}, 'visibilityHash', true),
    { ok: false, reason: 'diagram_access_unconfirmed', denied: false });
});

test('a rejected D2 block never becomes a partial diagram; independent scopes retain their own identity', async () => {
  const good = savedDiagram('allowed-id');
  const bad = savedDiagram('denied-id');
  bad.nodeMappings[0].from = 'blocked';
  bad.nodeMappings[0].fields.label = 'Secret';
  bad.nodeMappings[0].labelTemplate = '${Secret}';
  bad.nodeMappings[0].dataProfile.className = 'Contact';
  bad.nodeMappings[0].importRole.primaryCardSourceClassName = 'Contact';
  const blockedStep = { ...select, as: 'blocked', className: 'Contact' };
  const both = diagramSpec(good, [select, blockedStep]);
  both.result.diagrams.unshift(bad);
  const { run } = fixture({ attrs: { Contact: [field('Code'), field('Secret', denied)] } });
  assert.deepEqual(await run(both, {}, 'visibilityHash', true), { ok: false, reason: 'structural_field_unconfirmed', denied: true });
  const independent = await run(diagramSpec(good), {}, 'visibilityHash', true);
  assert.equal(independent.ok, true, JSON.stringify(independent));
  assert.equal(independent.partial, false);
  assert.equal(independent.executionSpec.result.diagrams[0].id, 'allowed-id');
  assert.deepEqual(independent.dependencies.classes, ['Asset']);
});

test('unsupported dataflow, implicit outputs, and serialization ambiguity fail closed', async () => {
  const { run } = fixture();
  for (const template of [spec([select, { type: 'enrichRows', as: 'derived', from: 'items', columns: ['Code'] }]),
    spec([select], { name: 'items' }), spec([select], { ...table, presentation: { columnLinks: { Code: 'x' } } }),
    spec([select], { ...table, presentation: { largeTable: { mode: 'all', groupKeys: ['Code', 'Code'] } } })]) {
    assert.deepEqual(await run(template), { ok: false, reason: 'unsupported_plan', denied: false });
  }
  assert.deepEqual(await run(spec(), {}, 'privateUser'), { ok: false, reason: 'unsupported_mode', denied: false });
  const raw = fixture({ attrs: { Asset: [field('Code'), field('IndirectClass'), field('IndirectId')] } });
  assert.deepEqual(await raw.run(spec()), { ok: false, reason: 'field_path_unconfirmed', denied: false });
});

test('Designer presentation proves row groups and cell links at both named and local scopes', async () => {
  const settings = { titleAlign: 'left', splitSubtables: true, hideGroupColumn: true, groupBy: 'Code',
    groupTitleColumnLabel: 'Code', groupTitleTemplate: '${Code}', rowGroupBy: ['Code'], sortColumn: '', sortDirection: 'asc',
    columnLinks: {} };
  const named = { name: 'items', mode: 'table', title: 'Assets', ...settings };
  const template = spec([{ ...select, filters: [{ path: 'Code', op: 'matches', regexExpression: '^A', scope: 'include' }] }]);
  template.result = { tables: [{ ...table, mode: 'table', presentation: settings }], emptyText: 'Empty',
    permissionDeniedText: 'Denied', presentation: { outputMode: 'tables', emptyText: 'Empty', permissionDeniedText: 'Denied',
      fontSize: 'normal', density: 'compact', zebra: false, filters: true, sortable: false, tables: [named] } };
  const { run } = fixture({ attrs: { Asset: [field('Code'), field('Description'), field('Secret', denied)] } });
  assert.deepEqual((await run(template)).executionSpec, template);
  const link = { mode: 'link', target: 'blank', urlTemplate: '/card/${row.Description}', textTemplate: '${mysource.value}' };
  settings.columnLinks = { Code: link };
  assert.ok((await run(template)).fields.some(([, name, , structural]) => name === 'Description' && structural));
  for (const location of [settings, named]) {
    for (const extra of [{ rowGroupBy: ['Code', 'Secret'] }, { sortColumn: 'Secret' }, { groupBy: 'Secret' },
      { columnLinks: { Secret: { mode: 'auto' } } }, { columnLinks: { Code: { ...link, urlTemplate: '/${row.Secret}' } } },
      { columnLinks: { Code: { ...link, textTemplate: '${row.Secret}' } } }]) {
      const prior = { ...location };
      Object.assign(location, extra);
      assert.deepEqual(await run(template, {}, 'visibilityHash'), { ok: false, reason: 'structural_field_unconfirmed', denied: true });
      Object.assign(location, prior);
    }
  }
});

const other = { ...select, className: 'Contact', as: 'people' };
const pair = { left: 'Code', right: 'Description' };
const operation = { purpose: 'objectMatching', from: 'items', with: 'people', as: 'combined' };
const combinedTable = { name: 'combined', columns: ['Description'] };
const structuralDenied = { ok: false, reason: 'structural_field_unconfirmed', denied: true };

test('compiled match and semi-join require both operands; matched display columns follow the right prefix', async () => {
  for (const type of ['match', 'semiJoin']) {
    const compiled = compileObjectFlowToSpec({ version: 1, steps: [], result: { tables: [] } }, {
      version: 1, selections: [select, other].map(({ as, className }) => ({ alias: as, name: as, className,
        columns: ['Code', 'Description'], rules: [{ action: 'include', path: '_id', op: 'exists' }] })),
      operations: [{ ...operation, type, ruleJoin: 'all', rightPrefix: 'My contacts.',
        rules: [{ action: 'include', operator: 'equals', leftColumn: 'Code', rightColumn: 'Description' }] }],
      publishedAlias: 'combined'
    });
    const template = spec(compiled.steps, type === 'match'
      ? { ...combinedTable, columns: ['Description', 'My contacts.Code'] } : combinedTable);
    const proof = await fixture().run(template);
    assert.equal(proof.ok, true, JSON.stringify(proof));
    for (const [name, key] of [['Asset', 'Code'], ['Contact', 'Description']]) {
      assert.ok(proof.fields.some(([cls, field, , required]) => cls === name && field === key && required));
      const attrs = { [name]: [field(key, denied)] };
      assert.deepEqual(await fixture({ attrs }).run(template, {}, 'visibilityHash'), structuralDenied);
    }
    if (type === 'match') {
      const attrs = { Contact: [field('Code', denied), field('Description')] };
      assert.deepEqual((await fixture({ attrs }).run(template, {}, 'visibilityHash')).hiddenColumnsByTable,
        { combined: ['My contacts.Code'] });
      const match = template.steps.at(-1);
      match.rightPrefix = 'Right_';
      template.result.tables[0].columns = ['Right_Code'];
      const collision = { Asset: [field('Code'), field('Right_Code')] };
      assert.equal((await fixture({ attrs: collision }).run(template)).reason, 'field_path_unconfirmed');
    }
  }
});

test('relation drivers follow a complete pair through matches and sets, not every class in the row', async () => {
  const match = { ...operation, type: 'matchRows', rightPrefix: 'My contacts.',
    rules: [{ left: { column: 'Code' }, right: { column: 'Code' } }] };
  const domains = { ...domainsByHop, At: entry('At', { source: 'Contact', destination: 'Site' }) };
  const fromMatch = { ...hosts, from: match.as };
  const plan = (step, columns = ['Code']) => spec([select, other, match, step], { name: 'hosts', columns });
  const right = { ...fromMatch, domain: 'At', sourceClassColumn: 'My contacts.Class', sourceIdColumn: 'My contacts._id' };
  for (const mode of ['permissionOnly', 'visibilityHash']) {
    const { run } = fixture({ domains });
    const leftProof = await run(plan(fromMatch, ['SourceCode', 'Source_My contacts.Description']), {}, mode);
    assert.equal(leftProof.ok, true);
    assert.deepEqual(leftProof.sourceAccess.domainShape, [['RunsAt', ['Asset', ['Asset']], ['Site', ['Workstation']]]]);
    const rightProof = await run(plan(right, ['SourceDescription', 'Source_My contacts.Code']), {}, mode);
    assert.equal(rightProof.ok, true);
    assert.deepEqual(rightProof.sourceAccess.domainShape, [['At', ['Contact', ['Contact']], ['Site', ['Workstation']]]]);
    // Even when navigation used the right pair, SourceDescription comes from the unprefixed row.
    assert.ok(rightProof.fields.some(([cls, key]) => cls === 'Asset' && key === 'Description'));
    const wrongSide = await run(plan({ ...fromMatch, domain: 'At' }), {}, mode);
    assert.equal(wrongSide.reason, 'domain_endpoints_unconfirmed');
    for (const step of [{ ...right, sourceIdColumn: '_id' }, { ...fromMatch, sourceClass: 'Contact' },
      { ...fromMatch, sourceIdColumn: 'Code' }]) {
      const diagnostics = {};
      assert.deepEqual(await run(plan(step), {}, mode, false, false, diagnostics),
        { ok: false, reason: 'unsupported_plan', denied: false });
      assert.equal(diagnostics.planIssue.issue, 'unproven_identity');
    }
    const blocked = fixture({ domains, attrs: { Contact: [field('Code'), field('_id', denied)] } });
    assert.deepEqual(await blocked.run(plan(right), {}, mode), structuralDenied);
    for (const type of ['unionRows', 'differenceRows', 'intersectRows']) {
      const set = { ...operation, type, on: ['Code'] };
      const combine = (rhs) => spec([select, rhs, set, fromMatch], { name: 'hosts', columns: ['SourceCode', 'Code'] });
      assert.equal((await run(combine({ ...other, className: 'Asset' }), {}, mode)).ok, true);
      const mixed = await run(combine(other), {}, mode);
      assert.equal(mixed.ok, type !== 'unionRows');
      if (!mixed.ok) assert.equal(mixed.reason, 'unsupported_plan');
    }
  }
});

test('derived relation drivers keep paired synthetic fields and reject sparse or opaque identities', async () => {
  const { run } = fixture({ domains: domainsByHop });
  const toSecond = (settings) => spec([select, hosts, { ...admins, ...settings }], { name: 'admins', columns: ['Code'] });
  const related = toSecond({ classColumn: 'RelatedClass', idColumn: 'RelatedId' });
  assert.equal((await run(related)).ok, true);
  const blocked = fixture({ domains: domainsByHop, attrs: { Workstation: [field('_id', denied)] } });
  assert.deepEqual(await blocked.run(related), structuralDenied);
  assert.equal((await run(toSecond({ sourceClassColumn: 'SourceClass', sourceIdColumn: 'SourceId',
    targetClass: 'Site', domain: 'RunsAt' }))).ok, true);
  assert.equal((await run(toSecond({ classColumn: 'SourceClass', idColumn: 'RelatedId' }))).ok, false);
  const union = { ...operation, type: 'unionRows', on: ['Code'] };
  const left = { ...select, columns: [{ path: 'Tag', as: 'OnlyLeft' }] };
  const sparse = spec([left, { ...other, className: 'Asset' }, union, { ...hosts, from: union.as }],
    { name: 'hosts', columns: ['Code', 'Source_OnlyLeft'], presentation: { sortColumn: 'Source_OnlyLeft' } });
  const restricted = fixture({ domains: domainsByHop, attrs: { Asset: [field('Code'), field('Tag')] } });
  assert.equal((await restricted.run(sparse)).reason, 'field_path_unconfirmed');
  const opaque = spec([call, { ...hosts, from: call.as }], { name: 'hosts', columns: ['Code'] });
  assert.equal((await run(opaque, {}, 'permissionOnly', false, true)).reason, 'unsupported_plan');
});

test('unsupported plans expose only bounded identifiers and stable reason codes without changing fallback', async () => {
  const setup = { domains: domainsByHop };
  const diagnostics = {};
  const proof = (template, attrs, mode = 'permissionOnly') =>
    fixture({ ...setup, attrs }).run(template, {}, mode, false, false, diagnostics);
  const failed = { ok: false, reason: 'unsupported_plan', denied: false };
  for (const [settings, issue, setting] of [
    [{ sourceId: 'private-value' }, 'unknown_setting', 'sourceId'],
    [{ from: 'notFound' }, 'missing_source', 'from'],
    [{ domain: 'private-value' }, 'invalid_domain', 'domain'],
    [{ targetClass: '' }, 'invalid_class', 'targetClass'],
    [{ direction: 'private-value' }, 'invalid_direction', 'direction'],
    [{ sourcePrefix: 'private-value' }, 'invalid_prefix', 'sourcePrefix'],
    [{ domainParam: 'private-value' }, 'conflicting_settings', 'domainParam'],
    [{ columns: [{ path: 'Code', as: 'private-value' }] }, 'invalid_projection', 'columns']
  ]) {
    assert.deepEqual(await proof(spec([select, { ...hosts, ...settings }])), failed);
    assert.deepEqual(diagnostics.planIssue, { issue, setting, stepType: 'expandRelations', stepAlias: 'hosts', stepIndex: 1 });
  }
  assert.deepEqual(await proof(spec([{ ...select, as: 'https://private-value', type: 'token=private-value' }])), failed);
  assert.deepEqual(diagnostics.planIssue, { issue: 'invalid_alias', stepIndex: 0, setting: 'as' });
  assert.deepEqual(await proof(spec([{ ...select, 'private-value': 'secret' }])), failed);
  assert.deepEqual(diagnostics.planIssue, { issue: 'unknown_setting', stepIndex: 0, stepAlias: 'items', stepType: 'selectCards' });
  assert.deepEqual(await proof(spec([select, hosts], { ...table, columns: [] })), failed);
  assert.deepEqual(diagnostics.planIssue, { issue: 'implicit_columns', stepAlias: 'items',
    stepType: 'selectCards', stepIndex: 0, setting: 'columns' });
  const attrs = { Asset: [field('Code'), field('Restricted', denied)] };
  const partial = spec([{ ...select, columns: ['Restricted'] }, { type: 'joinRows', as: 'join' }]);
  assert.deepEqual(await proof(partial, attrs, 'visibilityHash'), { ...failed, denied: true });
  assert.equal(diagnostics.planIssue.issue, 'unsupported_step');
  assert.equal((await proof(spec())).ok, true);
  assert.equal(diagnostics.planIssue, undefined);
});

test('relation matching proves the driver identity, comparison row and domain target, retaining only the driver', async () => {
  const domains = { At: entry('At', { source: 'Asset', destination: 'Site' }) };
  const step = { ...operation, type: 'existsRelatedRows', domain: 'At', targetClass: 'Site', direction: 'source',
    rules: [{ leftColumn: 'Code', rightColumn: 'Description', operator: 'equals' }], columns: ['Description'] };
  const template = spec([select, other, step], combinedTable);
  const proof = await fixture({ domains }).run(template);
  assert.equal(proof.ok, true, JSON.stringify(proof));
  assert.deepEqual(proof.dependencies, { classes: ['Asset', 'Contact', 'Site', 'Workstation'], domains: ['At'] });
  assert.ok(proof.fields.some(([name, key, , required]) => name === 'Asset' && key === 'Description' && !required));
  for (const [name, key] of [['Asset', '_id'], ['Contact', 'Code'], ['Workstation', 'Description']]) {
    const attrs = { [name]: [field(key, denied)] };
    assert.deepEqual(await fixture({ domains, attrs }).run(template, {}, 'visibilityHash'), structuralDenied);
  }
});

test('paged matched results trace prefixed selector and aggregation columns to the right input', async () => {
  const step = { ...operation, type: 'matchRows', rightPrefix: 'My contacts.',
    rules: [{ leftColumn: 'Code', rightColumn: 'Code' }] };
  const columns = ['Code', 'My contacts.Description'];
  const selector = { kind: 'result', source: 'combined', idField: 'My contacts._id',
    labelField: 'My contacts.Description', matchField: 'My contacts._id' };
  const attrs = { Contact: [field('Code'), field('Description', denied)] };
  for (const largeTable of [{ mode: 'key', selector }, { mode: 'all', groupKeys: ['My contacts.Description'] }]) {
    const template = spec([select, other, step], { ...combinedTable, columns, presentation: { largeTable } });
    assert.equal((await fixture().run(template)).ok, true);
    assert.deepEqual(await fixture({ attrs }).run(template, {}, 'visibilityHash'), structuralDenied);
  }
});

test('set operations prove both keys, union follows both sources and common output keys', async () => {
  for (const type of ['intersectRows', 'differenceRows', 'unionRows']) {
    const step = { ...operation, type, on: [pair], distinct: true, caseSensitive: false };
    const template = spec([select, other, step], combinedTable);
    const proof = await fixture().run(template);
    assert.equal(proof.ok, true, JSON.stringify(proof));
    for (const [name, key] of [['Asset', 'Code'], ['Contact', 'Description']]) {
      const attrs = { [name]: [field(key, denied)] };
      assert.deepEqual(await fixture({ attrs }).run(template, {}, 'visibilityHash'), structuralDenied);
    }
    step.on = [{ ...pair, output: 'CommonId' }];
    template.result.tables[0] = { ...combinedTable, columns: ['CommonId', 'Description'] };
    assert.equal((await fixture().run(template)).ok, type === 'unionRows');
    step.on[0].output = 'Code';
    assert.equal((await fixture().run(template)).ok, false);
  }
  const union = { ...operation, type: 'unionRows', on: ['Class', '_id'] };
  const attrs = { Contact: [field('Code'), field('Description', denied)] };
  const template = spec([select, other, union], { ...combinedTable, columns: ['Code', 'Description'] });
  assert.deepEqual((await fixture({ attrs }).run(template, {}, 'visibilityHash')).hiddenColumnsByTable,
    { combined: ['Description'] });
  template.result.tables[0].presentation = { rowGroupBy: ['Description'] };
  assert.deepEqual(await fixture({ attrs }).run(template, {}, 'visibilityHash'), structuralDenied);
});

test('class, domain and attribute permissions require positive boolean evidence; explicit denial wins', async () => {
  const nested = { _can_read: undefined, permissions: { _can_read: true } };
  const domains = { At: entry('At', { source: 'Asset', destination: 'Site', ...nested }) };
  const expand = { type: 'expandRelations', as: 'linked', from: 'items', domain: 'At', targetClass: 'Site' };
  const template = spec([select, expand], { ...table, name: 'linked' });
  const classes = [entry('Asset', nested), entry('Site', nested)];
  const attrs = { Site: [field('Code', nested)] };
  assert.equal((await fixture({ classes, attrs, domains }).run(template)).ok, true);
  const unknown = { ok: false, reason: 'metadata_permission_unconfirmed', denied: false };
  for (const properties of [{ active: undefined }, { active: 'true' }, { _can_read: undefined }, { _can_read: 'false' },
    { permissions: { _can_read: 1 } }, { permissions: 'read' }]) {
    assert.deepEqual(await fixture({ classes: [entry('Asset', properties)] }).run(spec()), unknown);
    const missing = { Asset: [field('Code', properties)] };
    assert.deepEqual(await fixture({ attrs: missing }).run(spec(), {}, 'visibilityHash'), unknown);
    const domain = entry('At', { source: 'Asset', destination: 'Site', ...properties });
    assert.deepEqual(await fixture({ domains: { At: domain } }).run(template), unknown);
  }
  const conflict = { permissions: denied };
  assert.deepEqual(await fixture({ classes: [entry('Asset', conflict)] }).run(spec()),
    { ok: false, reason: 'access_denied', denied: true });
  assert.deepEqual(await fixture({ attrs: { Asset: [field('Code', conflict)] } }).run(spec()),
    { ok: false, reason: 'display_fields_unconfirmed', denied: true });
});

test('permissionOnly inherits only missing grants for active fields actually required by the plan', async () => {
  const missing = { _can_read: undefined };
  const { run } = fixture({ attrs: { Asset: [field('Code', missing), field('Description', missing), field('Hidden', denied)] } });
  const proof = await run(spec());
  assert.equal(proof.ok, true);
  const card = { Code: 'A', _Code_description: 'A1', Description: 'unused', _description: 'unused', Hidden: 'hidden' };
  assert.deepEqual(reportSourceAccess(proof).classes.get('Asset').project(card), { Code: 'A', _Code_description: 'A1' });
  const different = await run(spec([select], { ...table, columns: ['Description'] }));
  assert.notEqual(proof.shapeHash, different.shapeHash);
  assert.deepEqual(reportSourceAccess(different).classes.get('Asset').project(card),
    { Description: 'unused', _description: 'unused' });
  const diagnostics = {};
  const strict = await run(spec(), {}, 'visibilityHash', false, false, diagnostics);
  assert.equal(strict.reason, 'metadata_permission_unconfirmed');
  assert.deepEqual(diagnostics.accessIssue, { mode: 'visibilityHash', kind: 'attribute', className: 'Asset', field: 'Code', issue: 'missing_read' });
  assert.deepEqual(diagnostics.dependencies, { classes: 1, domains: 0, fields: 1 });
  const filtered = spec([{ ...select, filters: [{ path: 'Description', op: 'exists' }] }]);
  assert.equal(reportSourceAccess(await run(filtered)).classes.get('Asset').readable('Description'), true);
  const blocked = spec([{ ...select, filters: [{ path: 'Hidden', op: 'exists' }] }]);
  assert.deepEqual(await run(blocked), structuralDenied);
});

test('field inheritance applies consistently to verified diagrams, local steps in composed reports and CSV tables', async () => {
  const missing = { _can_read: undefined };
  const { run } = fixture({ attrs: { Asset: [field('Code', missing), field('Description', missing)] } });
  const diagram = diagramSpec(savedDiagram('diagram'));
  const composed = spec([call, { ...select, from: call.as, filters: [{ path: '_id', op: 'equals', valueColumn: '_id' }] }]);
  const csv = spec();
  csv.result.presentation = { csvExport: true };
  for (const template of [diagram, composed, csv]) {
    const proof = await run(template, {}, 'permissionOnly', true, true);
    assert.equal(proof.ok, true, JSON.stringify(proof));
    assert.equal(reportSourceAccess(proof).classes.get('Asset').readable('Code'), true);
    assert.equal((await run(template, {}, 'visibilityHash', true, true)).reason, 'metadata_permission_unconfirmed');
  }
  assert.equal((await run(diagram)).reason, 'diagram_access_unconfirmed');
  assert.equal((await run(composed)).ok, false);
});

test('references and relations still require readable classes and domains when attributes inherit', async () => {
  const missing = { _can_read: undefined };
  const attrs = { Asset: [field('Owner', { ...missing, type: 'reference', targetClass: 'Contact' })],
    Contact: [field('Code', missing), field('Description', missing)] };
  const ref = spec([select], { ...table, columns: ['Owner'] });
  const proof = await fixture({ attrs }).run(ref);
  assert.equal(proof.ok, true);
  assert.deepEqual(reportSourceAccess(proof).classes.get('Asset').project({ Owner: 1, _Owner_description: 'Name' }),
    { Owner: 1, _Owner_description: 'Name' });
  const classes = [entry('Asset'), entry('Contact', missing)];
  assert.equal((await fixture({ attrs, classes }).run(ref)).reason, 'metadata_permission_unconfirmed');
  const domains = { At: entry('At', { source: 'Asset', destination: 'Contact' }) };
  const relation = spec([select, { type: 'expandRelations', as: 'linked', from: 'items', domain: 'At', targetClass: 'Contact' }],
    { name: 'linked', columns: ['Code'] });
  assert.equal((await fixture({ attrs, domains }).run(relation)).ok, true);
  const diagnostics = {};
  delete domains.At._can_read;
  const absent = await fixture({ attrs, domains }).run(relation, {}, 'permissionOnly', false, false, diagnostics);
  assert.equal(absent.reason, 'metadata_permission_unconfirmed');
  assert.deepEqual(diagnostics.accessIssue, { mode: 'permissionOnly', kind: 'domain', domain: 'At', issue: 'missing_read' });
  domains.At._can_read = false;
  assert.equal((await fixture({ attrs, domains }).run(relation)).denied, true);
});

test('domain samples prove only missing permissionOnly grants after all other dependencies pass', async () => {
  const domain = (name) => ({ name, active: true, source: 'Asset', destination: 'Site' });
  const domains = { At: domain('At'), Owns: domain('Owns') };
  const classes = [entry('Asset'), entry('Site')];
  const attrs = { Site: [field('Code')] };
  const { request } = fixture({ domains, classes, attrs });
  const template = spec([select, { type: 'expandRelations', as: 'linked', from: 'items',
    domain: ['At', 'Owns'], targetClass: 'Site' }], { name: 'linked', columns: ['Code'] });
  const checks = [];
  let second = 'unconfirmed';
  const prove = (options = {}) => prepareReportClassAccess({
    spec: template, request, mode: 'permissionOnly', ...options,
    confirmDomainRead(name, used) {
      checks.push([name, [...used.source], [...used.destination]]);
      return name === 'At' ? 'allowed' : second;
    }
  });
  assert.equal((await prove()).reason, 'metadata_permission_unconfirmed');
  assert.deepEqual(checks, [['At', ['Asset'], ['Site']], ['Owns', ['Asset'], ['Site']]]);
  second = 'allowed';
  assert.equal((await prove()).ok, true);
  second = 'denied';
  assert.equal((await prove()).denied, true);
  checks.length = 0;
  for (const options of [{ mode: 'visibilityHash' }, { requireExplicitFieldRead: true }]) {
    assert.equal((await prove(options)).reason, 'metadata_permission_unconfirmed');
  }
  for (const [object, value] of [[classes[1], undefined], [attrs.Site[0], 'true'], [domains.Owns, 'true']]) {
    const before = object._can_read;
    object._can_read = value;
    assert.equal((await prove()).reason, 'metadata_permission_unconfirmed');
    object._can_read = before;
  }
  domains.Owns.permissions = { _can_read: false };
  assert.equal((await prove()).denied, true);
  assert.deepEqual(checks, []);
});

test('permissionOnly never inherits malformed, inactive or explicitly denied field metadata', async () => {
  for (const [properties, issue] of [
    [{ active: undefined }, 'missing_active'], [{ active: 1 }, 'invalid_active'],
    [{ _can_read: 'true' }, 'invalid_read'], [{ permissions: null }, 'invalid_permissions'],
    [{ permissions: { _can_read: 0 } }, 'invalid_read'], [{ canRead: 'false' }, 'invalid_read']
  ]) {
    const diagnostics = {};
    const { run } = fixture({ attrs: { Asset: [field('Code', { _can_read: undefined, ...properties })] } });
    assert.equal((await run(spec(), {}, 'permissionOnly', false, false, diagnostics)).reason, 'metadata_permission_unconfirmed');
    assert.equal(diagnostics.accessIssue.issue, issue);
  }
  for (const properties of [denied, { active: false }, { permissions: denied }, { canRead: false }, { permissions: { canRead: false } }]) {
    const { run } = fixture({ attrs: { Asset: [field('Code', { _can_read: undefined, ...properties })] } });
    assert.equal((await run(spec())).denied, true);
  }
});

test('unused unknown permissions neither grant source access nor mask denials in paged and composed plans', async () => {
  const attrs = { Asset: [field('Unprojected', { _can_read: undefined }), field('Code'), field('Description', denied)] };
  const { run } = fixture({ attrs });
  const proof = await run(spec());
  assert.equal(proof.ok, true);
  const projection = reportSourceAccess(proof).classes.get('Asset');
  assert.deepEqual(projection.project({ Code: 'ok', Unprojected: 'unknown', Description: 'denied', _description: 'denied' }),
    { Code: 'ok' });

  const columns = ['Code', 'Description'];
  const paged = spec([select], { ...table, columns, presentation: { largeTable: { mode: 'all' } } });
  const composed = spec([call, { ...select, from: call.as,
    filters: [{ path: '_id', op: 'equals', valueColumn: '_id' }] }], { ...table, columns });
  for (const template of [paged, composed]) {
    assert.deepEqual(await run(template, {}, 'permissionOnly', false, true),
      { ok: false, reason: 'display_fields_unconfirmed', denied: true });
    const limited = await run(template, {}, 'visibilityHash', false, true);
    assert.deepEqual(limited.hiddenColumnsByTable, { items: ['Description'] });
    assert.deepEqual(limited.executionSpec.result.tables[0].columns, ['Code']);
  }
});

test('an unconfirmed dependency cannot mask a later denied class or structural field', async () => {
  const unknown = { _can_read: undefined };
  const attrs = { Asset: [field('Code', unknown), field('Description', denied)] };
  const { run } = fixture({ attrs, classes: [entry('Asset', unknown), entry('Contact', denied)] });
  const filtered = spec([{ ...select, filters: [{ path: 'Code', op: 'exists' }, { path: 'Description', op: 'exists' }] }]);
  for (const mode of ['permissionOnly', 'visibilityHash']) {
    assert.deepEqual(await run(filtered, {}, mode), structuralDenied);
    assert.deepEqual(await run(spec([select, other]), {}, mode), { ok: false, reason: 'access_denied', denied: true });
  }
});

const page = (data, total, start) => ({ ok: true, statusCode: 200, json: { success: true, data, meta: { total, start } } });

test('metadata paging follows actual offsets on service, public and attribute lists without changing the proof', async () => {
  const domains = { At: entry('At', { source: 'Asset', destination: 'Site' }) };
  const classes = [entry('Asset'), entry('Site'), entry('Workstation', { parent: 'Site' })];
  const template = spec([select, { type: 'expandRelations', from: 'items', as: 'linked', domain: 'At', targetClass: 'Site' }],
    { name: 'linked', columns: ['Description'] });
  const full = await fixture({ classes, domains }).run(template);
  assert.equal(full.ok, true);
  const { run, paths } = fixture({ classes, domains, override: (url) => {
    const items = url.pathname.endsWith('/classes') ? classes :
      url.pathname.endsWith('/attributes') ? [field('Code'), field('Description')] : null;
    if (!items) return;
    const start = Number(url.searchParams.get('start'));
    return page(items.slice(start, start + 1), String(items.length), start);
  } });
  assert.deepEqual(await run(template), full);
  assert.equal(paths.filter((path) => path.endsWith('&start=2')).length, 2);
  assert.ok(paths.some((path) => path.endsWith('/Workstation/attributes?scope=service&limit=1000&start=1')));
});

test('metadata paging rejects missing, repeated, conflicting or empty continuations and proves late denials', async () => {
  const paged = (next) => fixture({ override: (url) => url.pathname.endsWith('/attributes') &&
    (url.searchParams.has('start') ? next : page([field('Description')], 2, 0)) });
  for (const next of [page([], 2, 1), page([field('description')], 2, 1), page([field('Code')], 3, 1),
    page([field('Code')], 2, 0), page([field('Code')], undefined, 1), page([field('Code')], '2.0', 1)]) {
    assert.deepEqual(await paged(next).run(spec()), { ok: false, reason: 'metadata_unconfirmed', denied: false });
  }
  assert.deepEqual(await paged(page([field('Code', denied)], 2, 1)).run(spec()),
    { ok: false, reason: 'display_fields_unconfirmed', denied: true });
});

test('proof propagates caller execution limits and deadlines unchanged, including on continued reads', async () => {
  for (const properties of [{ code: 'report_execution_limit' }, { code: 'draft_preview_timeout' },
    { code: 'table_result_incomplete' }, { reportLimits: [{ name: 'maxRestCalls' }] }]) {
    const failure = Object.assign(new Error('request stopped'), properties);
    const { run } = fixture({ override: (url) => {
      if (url.searchParams.has('start')) throw failure;
      return page([entry('Asset')], 2, 0);
    } });
    await assert.rejects(run(spec()), (error) => error === failure);
  }
  const unavailable = fixture({ override: () => { throw new Error('upstream unavailable'); } });
  assert.deepEqual(await unavailable.run(spec()), { ok: false, reason: 'metadata_unconfirmed', denied: false });
});
