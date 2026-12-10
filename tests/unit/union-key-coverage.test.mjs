import assert from 'node:assert/strict';
import test from 'node:test';
import { executeEnrichRows, executeUnionRows, executeDifferenceRows, executeJoinRows, validateTemplateSpec } from '../../scripts/dev-proxy-server.mjs';
import { compileObjectFlowToSpec, validateObjectFlow } from '../../scripts/assistant-object-flow.mjs';

const limits = { maxRows: 100 };
const first = { type: 'unionRows', from: 'a', with: 'b', as: 'first' };
const next = { type: 'unionRows', from: 'first', with: 'c', as: 'next' };
const systemKey = { left: 'SourceId', right: 'SourceId' };
const natKey = { left: 'A', right: 'B' };
const fixture = () => ({
  a: { rows: [{ SourceId: 7, A: 101 }] },
  b: { rows: [{ SourceId: 7, B: 102 }, { SourceId: 7, B: 103 }] },
  c: { rows: [{ SourceId: 7, NatId: 103 }, { SourceId: 8, NatId: 103 }] },
  empty: { rows: [] }
});

test('chained union rejects a branch-only key and preserves every pair with a common key', () => {
  const context = fixture();
  context.first = executeUnionRows({ ...first, on: [systemKey, natKey] }, context, limits);
  assert.throws(() => executeUnionRows({ ...next, on: [systemKey, { left: 'A', right: 'NatId' }] }, context, limits),
    { code: 'report_union_key_incomplete', statusCode: 422, message: /Key A.*first/ });

  context.first = executeUnionRows({ ...first, on: [systemKey, { ...natKey, output: 'NatId' }] }, context, limits);
  const keys = [systemKey, { left: 'NatId', right: 'NatId' }];
  assert.deepEqual(context.first.rows.map(({ A, B, NatId }) => [A, B, NatId]),
    [[101, null, 101], [null, 102, 102], [null, 103, 103]]);
  assert.deepEqual(executeUnionRows({ ...next, on: keys }, context, limits).rows.map(({ SourceId, NatId }) => [SourceId, NatId]),
    [[7, 101], [7, 102], [7, 103], [8, 103]]);

  context.passed = executeDifferenceRows({ from: 'first', with: 'empty', on: keys }, context, limits);
  assert.throws(() => executeUnionRows({ ...next, from: 'passed', on: 'A' }, context, limits),
    { code: 'report_union_key_incomplete' });
});

test('a null key supplied by both union schemas is not structurally incomplete', () => {
  const context = { a: { rows: [{ Key: null }] }, b: { rows: [{ Key: 'x' }] }, c: { rows: [{ Key: null }] } };
  context.first = executeUnionRows({ ...first, on: 'Key' }, context, limits);
  assert.deepEqual(executeUnionRows({ ...next, on: 'Key' }, context, limits).rows, [{ Key: null }, { Key: 'x' }]);
});

test('enrichment preserves incompleteness of inherited and renamed union keys', async () => {
  const context = { a: { rows: [{ A: 101, Code: 'one' }] }, b: { rows: [{ B: 102, Code: 'two' }] },
    c: { rows: [{ Key: null, Description: 'not a match' }] } };
  context.first = executeUnionRows({ ...first, on: [{ ...natKey, output: 'CommonId' }] }, context, limits);
  context.enriched = await executeEnrichRows(null, { from: 'first',
    columns: [{ path: 'Code', as: 'Name' }, { path: 'A', as: 'Renamed' }] }, {}, context, limits);
  for (const key of ['A', 'Renamed']) {
    assert.throws(() => executeJoinRows({ from: 'enriched', with: 'c', on: [{ left: key, right: 'Key' }] },
      context, limits), { code: 'report_union_key_incomplete' });
  }
  assert.doesNotThrow(() => executeJoinRows({ from: 'enriched', with: 'c', on: [{ left: 'CommonId', right: 'Key' }] },
    context, limits));
});

test('join rejects a sparse input key and keeps sparse left and renamed right columns', () => {
  const context = fixture();
  context.first = executeUnionRows({ ...first, on: [systemKey, natKey] }, context, limits);
  context.reference = { rows: [{ SourceId: 7, A: 'label' }] };
  const join = { type: 'joinRows', from: 'first', with: 'reference', on: 'SourceId' };
  assert.throws(() => executeJoinRows({ ...join, on: 'A' }, context, limits),
    { code: 'report_union_key_incomplete', statusCode: 422 });
  context.joined = executeJoinRows(join, context, limits);
  assert.equal(context.joined.rows.length, 3);
  const union = { ...next, from: 'joined' };
  assert.throws(() => executeUnionRows({ ...union, on: [systemKey, { left: 'A', right: 'NatId' }] }, context, limits),
    { code: 'report_union_key_incomplete', statusCode: 422 });

  context.joined = executeJoinRows({ ...join, from: 'reference', with: 'first' }, context, { maxRows: 2 });
  assert.equal(context.joined.truncated, true);
  assert.ok(context.joined.columns.includes('Right_A'));
  assert.throws(() => executeUnionRows({ ...union, on: [systemKey, { left: 'Right_A', right: 'NatId' }] }, context, limits),
    { code: 'report_union_key_incomplete', statusCode: 422 });

  context.first = executeUnionRows({ ...first, on: [systemKey, { ...natKey, output: 'NatId' }] }, context, limits);
  context.joined = executeJoinRows(join, context, limits);
  assert.deepEqual(executeUnionRows({ ...union, on: ['SourceId', 'NatId'] }, context, limits).rows.map(({ SourceId, NatId }) => [SourceId, NatId]),
    [[7, 101], [7, 102], [7, 103], [8, 103]]);
});

test('full join keeps unmatched rows and does not mark ordinary null keys as sparse', () => {
  const context = { a: { rows: [{ SourceId: 1, Key: null }] }, b: { rows: [{ SourceId: 2, Key: 'x' }] }, c: { rows: [{ SourceId: 1, Key: null }] } };
  context.first = executeJoinRows({ from: 'a', with: 'b', on: 'SourceId', mode: 'full' }, context, limits);
  assert.deepEqual(context.first.rows, [{ SourceId: 1, Key: null, Right_Key: null }, { SourceId: 2, Key: null, Right_Key: 'x' }]);
  assert.equal(executeUnionRows({ ...next, on: ['SourceId', 'Key'] }, context, limits).rows.length, 2);
});

test('common union output rejects conflicts and unavailable input columns', () => {
  const context = fixture();
  const execute = (key) => executeUnionRows({ ...first, on: [key] }, context, limits);
  assert.throws(() => execute({ ...natKey, output: 'SourceId' }), { code: 'report_union_key_output_conflict' });
  assert.throws(() => execute({ ...natKey, right: 'Missing', output: 'NatId' }), { code: 'report_union_key_incomplete' });
  assert.throws(() => execute({ ...natKey, output: '__proto__' }), /unique column identifier/);
  assert.throws(() => execute({ ...natKey, output: 'bad path' }), /unique column identifier/);
  assert.ok(validateTemplateSpec({
    version: 1, steps: [{ ...first, type: 'differenceRows', on: [{ ...natKey, output: 'NatId' }] }],
    result: { tables: [{ name: 'first' }] }
  }).some(({ path }) => path === '$.steps[0].on'));
});

test('Object Flow preserves the common key in its stored model and executable union', () => {
  const on = [{ left: '_id', right: '_id', output: 'NatId' }];
  const flow = {
    selections: ['a', 'b'].map((alias) => ({
      alias, className: 'Asset', rules: [{ path: 'Code', op: 'equals', value: alias }]
    })),
    operations: [{ type: 'union', as: 'first', from: 'a', with: 'b', on }],
    publishedAlias: 'first'
  };
  const spec = compileObjectFlowToSpec({ version: 1, steps: [], result: { tables: [] } }, flow);
  assert.deepEqual(spec.steps.find(({ as }) => as === 'first').on, on);
  assert.deepEqual(spec.visualModels.find(({ mode }) => mode === 'objectMatching').operations[0].on, on);
});

test('Object Flow and raw DSL reject the same invalid common union output names', () => {
  const flow = {
    selections: ['a', 'b'].map((alias) => ({
      alias, className: 'Asset', rules: [{ path: 'Code', op: 'equals', value: alias }]
    })),
    operations: [{ type: 'union', as: 'first', from: 'a', with: 'b', on: [{ ...natKey, output: 'Key' }] }],
    publishedAlias: 'first'
  };
  assert.deepEqual(validateObjectFlow(flow), []);
  for (const on of [
    ...[true, null, 12, [], {}, ' Key', 'Key ', 'Key\n', '__bad', 'constructor'].map((output) => [{ ...natKey, output }]),
    [{ left: 'A', output: 'Key' }],
    [{ ...natKey, output: 'Key' }, { ...systemKey, output: 'Key' }]
  ]) {
    flow.operations[0].on = on;
    const errors = validateObjectFlow(flow);
    assert.ok(errors.some(({ path }) => /^\$\.operations\[0\]\.on\[\d+\]\.output$/.test(path)),
      JSON.stringify({ on, errors }));
    assert.throws(() => compileObjectFlowToSpec({ version: 1, steps: [], result: { tables: [] } }, flow),
      { code: 'object_flow_invalid', statusCode: 422 });
    assert.ok(validateTemplateSpec({ version: 1, steps: [{ ...first, on }], result: { tables: [{ name: 'first' }] } })
      .some(({ path }) => path === '$.steps[0].on'), JSON.stringify(on));
  }
});
