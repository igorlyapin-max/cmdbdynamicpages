import assert from 'node:assert/strict';
import test from 'node:test';
import { executeUnionRows, executeDifferenceRows, validateTemplateSpec } from '../../scripts/dev-proxy-server.mjs';
import { compileObjectFlowToSpec } from '../../scripts/assistant-object-flow.mjs';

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
