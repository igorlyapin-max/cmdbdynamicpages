import assert from 'node:assert/strict';
import test from 'node:test';
import { createUiRequestDiagnostics } from '../../scripts/ui-request-diagnostics.mjs';

const api = createUiRequestDiagnostics();

test('source read diagnostics keep only typed, allowlisted metadata', () => {
  const sourceRead = { mode: 'broad', upstreamCount: 0, localCount: 0, reason: 'missing_parameter',
    stepAlias: 'assets', stepType: 'selectCards', field: 'Owner', operator: 'equals' };
  for (const phase of ['extraction', 'publish', 'refresh-snapshot']) {
    const diagnostic = api.response({ status: 422, json: { code: 'report_source_parameter_required', diagnostics: {
      sourceRead: { ...sourceRead, value: 'private-test-value', sourceFilter: { value: 'private-test-value' } }
    } } }, { phase });
    assert.deepEqual(diagnostic.diagnostics.sourceRead, sourceRead);
    const serialized = api.serialize(diagnostic);
    assert.deepEqual(JSON.parse(serialized).diagnostics.sourceRead, sourceRead);
    assert.doesNotMatch(serialized, /private-test-value|sourceFilter/);
  }
  assert.deepEqual(api.sourceRead({ mode: 'bounded', reason: 'filter=private-test-value', upstreamCount: -1, localCount: '0',
    stepAlias: 'private-test-value', stepType: {}, field: '{private-test-value}', operator: 'private-test-value' }), { mode: 'bounded' });
  assert.equal(api.sourceRead({ mode: 'private-test-value' }), null);
});
