import assert from 'node:assert/strict';
import test from 'node:test';

import {
  compileObjectFlowToSpec,
  normalizeObjectFlow,
  objectFlowStageSummaries,
  resolveObjectFlowContract,
  validateObjectFlow
} from '../../scripts/assistant-object-flow.mjs';
import { reportFunctionRows, validateReportFunctions } from '../../scripts/report-functions.mjs';
import { runtimeRowValue, setRuntimeRowValue } from '../../scripts/runtime-row-semantics.mjs';

const parentSpec = () => ({ version: 1, params: { region: { type: 'string' } } });
const call = () => ({
  type: 'callReport',
  id: 'callReport:assets',
  as: 'assets',
  name: 'Saved assets',
  reportCode: 'AssetReport',
  exportName: 'byRegion',
  bindings: {
    childRegion: { param: 'region' },
    tags: { value: ['${param.notAnExpression}', 0, false, null] }
  },
  output: {
    className: 'Asset',
    fields: [
      { name: 'Class', type: 'string' },
      { name: '_id', type: 'id' },
      { name: 'Site.Code', type: 'string' }
    ],
    keys: ['Class', '_id']
  }
});
const flow = (operation = call()) => ({ operations: [operation], publishedAlias: operation.as });
const selection = (changes = {}) => ({
  alias: 'cards',
  className: 'Asset',
  rules: [{ path: 'Code', op: 'exists' }],
  ...changes
});

test('manual report-only flow compiles deterministically to the runtime step and typed stage identity', () => {
  const operation = call();
  const input = flow(operation);
  const { id, name, ...runtime } = operation;
  const expectedStep = { ...runtime, purpose: 'objectMatching' };
  const spec = compileObjectFlowToSpec(parentSpec(), input);
  assert.deepEqual(spec.steps, [expectedStep]);
  assert.deepEqual(validateReportFunctions(spec), []);
  const row = { Class: 'Asset', _id: 4, 'Site.Code': 'S', privateColumn: 'not exported' };
  assert.deepEqual(reportFunctionRows({ rows: [row] }, spec.steps[0].output), {
    columns: ['Class', '_id', 'Site.Code'], rows: [{ Class: 'Asset', _id: 4, 'Site.Code': 'S' }], truncated: false, rawFields: [{}]
  });
  assert.deepEqual(spec.visualModels[1].operations, [operation]);
  assert.deepEqual(spec.visualModels[1].outputs, [{ alias: 'assets', label: name, kind: 'callReport' }]);
  assert.equal(spec.result.tables[0].name, 'assets');
  assert.deepEqual(objectFlowStageSummaries(input), [{
    id, kind: 'callReport', alias: 'assets', className: 'Asset', columns: ['Class', '_id', 'Site.Code'],
    fields: operation.output.fields, keys: operation.output.keys,
    cardSources: [{ id: 'current', className: 'Asset', classColumn: 'Class', idColumn: '_id', label: 'Result card' }]
  }]);
  const model = spec.visualModels[1];
  assert.deepEqual(compileObjectFlowToSpec(spec, { ...model, publishedAlias: model.output.alias }), spec);
  assert.notStrictEqual(spec.steps[0].bindings.tags.value, operation.bindings.tags.value);
});

test('complete empty report stages use the declared columns even if the source has no columns', () => {
  const { output } = call();
  const columns = output.fields.map(({ name }) => name);
  const expected = { columns, rows: [], truncated: false, rawFields: [] };
  assert.deepEqual(reportFunctionRows({ columns: [], rows: [], truncated: false }, output), expected);
  assert.deepEqual(reportFunctionRows({ columns, rows: [] }, output), expected);
  for (const stage of [undefined, { columns: [] }, { rows: [] }, { columns: ['Class'], rows: [] },
    { columns: [], rows: [], truncated: true }, { columns: [], rows: [], partial: true }]) {
    assert.equal(reportFunctionRows(stage, output), null);
  }
});

test('serialized private report projections restore only declared reference semantics', () => {
  const { output } = call();
  output.fields.push({ name: 'Site', type: 'reference' }, { name: 'Owner', type: 'reference' });
  const first = { Class: 'Asset', _id: 4, 'Site.Code': 'S', Site: 'Main site', Owner: 'Operations', privateColumn: 'secret' };
  const second = { ...first, _id: 5 };
  for (const [index, row] of [first, second].entries()) {
    setRuntimeRowValue(row, 'Site', { _id: 40 + index, internal: 'not part of the export' });
    setRuntimeRowValue(row, 'Owner', 50 + index);
    setRuntimeRowValue(row, 'Site.Code', 60 + index);
    setRuntimeRowValue(row, 'privateColumn', 70 + index);
  }
  const projection = reportFunctionRows({ rows: [first, second] }, output);
  assert.deepEqual(projection.rawFields, [{ Site: 40, Owner: 50 }, { Site: 41, Owner: 51 }]);
  assert.equal(runtimeRowValue(projection.rows[0], 'Site'), 40);
  const cached = JSON.parse(JSON.stringify(projection));
  assert.equal(runtimeRowValue(cached.rows[0], 'Site'), 'Main site');
  cached.rawFields[0]['Site.Code'] = 60;
  cached.rawFields[0].privateColumn = 70;
  const expected = { ...output, fields: output.fields.filter(({ name }) => name !== 'Owner') };
  const restored = reportFunctionRows(cached, expected);
  assert.deepEqual(restored.rawFields, [{ Site: 40 }, { Site: 41 }]);
  assert.deepEqual(restored.rows.map((row) => runtimeRowValue(row, 'Site')), [40, 41]);
  assert.equal(runtimeRowValue(restored.rows[0], 'Site.Code'), 'S');
  assert.equal(runtimeRowValue(restored.rows[0], 'privateColumn'), undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(restored.rows)), [
    { Class: 'Asset', _id: 4, 'Site.Code': 'S', Site: 'Main site' },
    { Class: 'Asset', _id: 5, 'Site.Code': 'S', Site: 'Main site' }
  ]);
  assert.equal(reportFunctionRows({ ...cached, rawFields: cached.rawFields.slice(1) }, expected), null);
});

test('dependent stages use only the fields declared by a report call', () => {
  const input = {
    ...flow(),
    selections: [selection({
      from: 'assets',
      rules: [{ path: 'Code', op: 'equals', rightExpression: '${previous.Site.Code}' }]
    })]
  };
  assert.deepEqual(resolveObjectFlowContract(input).aliases, ['assets', 'cards']);
  assert.deepEqual(compileObjectFlowToSpec(parentSpec(), input).steps.map(({ as }) => as), ['assets', 'cards']);
  input.selections[0].rules[0].rightExpression = '${previous.Description}';
  assert.ok(validateObjectFlow(input).some(({ path }) => path === '$.selections[0].rules[0].rightExpression'));

  const generic = call();
  generic.output = { fields: [{ name: 'Key', type: 'number' }], keys: ['Key'] };
  assert.deepEqual(objectFlowStageSummaries(flow(generic))[0].cardSources, []);
});

test('invalid call contracts are rejected after repeated normalization', () => {
  const cases = [
    [{ id: 'set:assets' }, 'id'],
    [{ as: 'constructor' }, 'as'],
    [{ reportCode: '../Report' }, 'reportCode'],
    [{ exportName: ['byRegion'] }, 'exportName'],
    [{ bindings: [] }, 'bindings'],
    [{ bindings: JSON.parse('{"__proto__":{"value":"test"}}') }, 'bindings'],
    [{ bindings: { child: { param: 'constructor' } } }, 'bindings.child'],
    [{ bindings: { child: { param: 'region', value: 0 } } }, 'bindings.child'],
    [{ bindings: { child: { value: ['ok', {}] } } }, 'bindings.child'],
    [{ bindings: { child: { value: [Infinity] } } }, 'bindings.child'],
    [{ bindings: { child: { value: Array(1) } } }, 'bindings.child'],
    [{ output: { ...call().output, keys: ['_id'] } }, 'output'],
    [{ output: { fields: [{ name: 'Key', type: 'notAType' }], keys: ['Key'] } }, 'output'],
    [{ output: { fields: [{ name: 'Item.__proto__', type: 'id' }], keys: ['Item.__proto__'] } }, 'output']
  ];
  for (const [changes, suffix] of cases) {
    const input = normalizeObjectFlow(flow({ ...call(), ...changes }));
    assert.ok(validateObjectFlow(input).some(({ path }) => path === '$.operations[0].' + suffix), suffix);
  }
  assert.throws(() => compileObjectFlowToSpec({ version: 1 }, flow()), {
    code: 'object_flow_invalid',
    errors: [{ path: '$.operations[0].bindings.childRegion.param', message: 'Binding must reference a declared parent Spec parameter.' }]
  });
});

test('recompilation preserves an omitted call and does not treat reportExports as call definitions', () => {
  const previous = compileObjectFlowToSpec(parentSpec(), flow());
  const table = previous.result.tables[0];
  table.columns = ['Class', '_id'];
  previous.reportExports = [{ name: 'parentExport', source: 'cards', fields: [{ name: '_id', type: 'id' }], keys: ['_id'] }];
  const next = compileObjectFlowToSpec(previous, { selections: [selection()] });
  assert.deepEqual(next.steps.find(({ as }) => as === 'assets'), previous.steps[0]);
  assert.deepEqual(next.result.tables.find(({ name }) => name === 'assets'), table);
  assert.deepEqual(next.reportExports, previous.reportExports);
  assert.notStrictEqual(next.reportExports, previous.reportExports);
  assert.throws(() => compileObjectFlowToSpec(previous, { selections: [selection({ alias: 'assets' })] }), {
    code: 'object_flow_report_call_alias_conflict'
  });

  delete previous.steps[0].purpose;
  const replacement = call();
  replacement.exportName = 'byLocation';
  assert.deepEqual(compileObjectFlowToSpec(previous, flow(replacement)).steps.map(({ exportName }) => exportName), ['byLocation']);
});

test('Assistant metadata cannot introduce, change, or own calls', () => {
  const input = { ...flow(), selections: [selection()] };
  const options = {
    outputMetadata: [{ alias: 'cards', label: 'Cards', assistantBlockId: 'block', assistantStageRole: 'terminal' }],
    assistantOutputManifest: { version: 1, blocks: [{ id: 'block', name: 'Cards', order: 1 }] }
  };
  assert.throws(() => compileObjectFlowToSpec(parentSpec(), input, options), { code: 'object_flow_report_call_manual_only' });
  const previous = compileObjectFlowToSpec(parentSpec(), input);
  const next = compileObjectFlowToSpec(previous, input, options);
  assert.deepEqual(next.visualModels[1].outputs.map(({ assistantManaged }) => assistantManaged), [true, undefined]);
  const changed = structuredClone(input);
  changed.operations[0].exportName = 'anotherExport';
  assert.throws(() => compileObjectFlowToSpec(previous, changed, options), { code: 'object_flow_report_call_manual_only' });
  assert.throws(() => compileObjectFlowToSpec(previous, input, {
    outputMetadata: [{ alias: 'assets', label: 'Assets', assistantBlockId: 'block' }]
  }), { code: 'object_flow_output_metadata_invalid' });
});
