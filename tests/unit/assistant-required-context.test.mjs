import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../../scripts/dev-proxy-server.mjs', import.meta.url), 'utf8');
function harness(overrides = {}) {
  const scope = vm.createContext({
    Buffer, Date, Set, Map, uniqueStrings: (values) => [...new Set(values)],
    normalizeAssistantRuntimeConfig: (config) => config, hashJson: () => 'revision',
    truncateText: (value, limit) => String(value).slice(0, limit),
    DEFAULT_ASSISTANT_MCP_MAX_CONTEXT_BYTES: 100000,
    pickBooleans: (item, keys) => Object.fromEntries(keys.filter((key) => typeof item[key] === 'boolean').map((key) => [key, item[key]])),
    ...overrides
  });
  for (const name of [
    'assistantFinalizeSemanticContext', 'fitAssistantMcpPayload', 'assistantSemanticPlanError', 'isCmdbuildIdentifierText',
    'assistantMcpResult', 'assistantObjectFlowMcpPayload', 'assistantLimitDiagnostic',
    'addAssistantLimitDiagnostics', 'assistantLimitDiagnosticKey',
    'boundedMcpText', 'compactMcpValue', 'mcpResultEnvelope',
    'assistantReferencePathHintsFromBlock', 'assistantReferencePathSegments',
    'assistantMcpPreferredFieldMatches', 'assistantReferenceTargetClass', 'normalizedAssistantLookupText',
    'cmdbuildClassAttributesPath', 'responseDataArray', 'sanitizeVisibleClassAttributes', 'sanitizeAttribute',
    'readableCatalogMetadata', 'assistantClassMetadataReadable', 'assistantClassMetadataSummary',
    'assistantMcpRelationPathHints', 'assistantRelationClassHelpers', 'assistantRelationMemberships',
    'assistantRequireMcpDomains', 'assistantRelationDomainNamesForClasses',
    'assistantRelationEndpointClasses', 'assistantRelationPathCandidates'
  ]) {
    const match = new RegExp(`^(?:async )?function ${name}\\(`, 'm').exec(source);
    assert.ok(match, name);
    vm.runInContext(source.slice(match.index, source.indexOf('\n}\n', match.index) + 3), scope);
  }
  return scope;
}

const config = (maxClasses = 8, maxContextBytes = 32768) => ({ mcp: {
  enabled: true, maxClasses, maxContextBytes, timeoutMs: 1000,
  allowedTools: ['cmdbuild_model_summary', 'cmdbuild_class_fields']
} });
const bindings = (names) => names.map((className, index) => ({ className, blockId: `b${index}`, blockName: `Result ${index}` }));
const intent = { blocks: [{ id: 'b0', algorithm: '' }, { id: 'b1', algorithm: '' }] };
function context(names, attributes = {}) {
  return { diagnostics: { contextClassNames: names, limits: [], relationPaths: [] }, results: [
    { tool: 'cmdbuild_model_summary', ok: true, result: { classes: names.map((name) => ({ name })), domains: [] } },
    { tool: 'cmdbuild_class_fields', ok: true, result: names.map((className) => ({ className, attributes: attributes[className] || [{ name: `${className}Field`, type: 'string' }] })) }
  ] };
}

test('retired count does not evict required bindings', async () => {
  const mcp = context(['Existing', 'NewAsset']);
  await harness().assistantFinalizeSemanticContext(intent, mcp, bindings(['Existing', 'NewAsset']), config(1));
  assert.deepEqual(Array.from(mcp.diagnostics.contextClassNames), ['Existing', 'NewAsset']);
  assert.equal(JSON.parse(mcp.text).complete, true);
});

test('dense inherited graph work is budget-bound before payload serialization, including repeated finalization', async () => {
  const h = harness();
  for (const count of [500, 1000]) {
    const names = Array.from({ length: count }, (_, i) => 'Item' + i);
    const mcp = context(names);
    mcp.diagnostics.catalog = {};
    mcp.results[0].result.classes.forEach((item) => { item.parent = 'Base'; });
    const domains = Array.from({ length: 12 }, (_, i) => ({ name: 'Link' + i, source: 'Base', destination: 'Base',
      sources: ['Base', 'Item1'], disabledSourceDescendants: ['Item0'] }));
    mcp.results.push({ tool: 'cmdbuild_relation_hints', ok: true, result: { domains } });
    const finalize = (required) => h.assistantFinalizeSemanticContext(intent, mcp, bindings(required), config(1, 100000), { allowReads: false });
    await finalize(['Item0', 'Item1']);
    const before = mcp.text;
    const paths = JSON.parse(before).relationPaths;
    assert.ok(paths.length > 0 && paths.length <= mcp.diagnostics.catalog.generatedPaths);
    assert.ok(mcp.diagnostics.catalog.generatedPaths < 1000);
    assert.equal(paths.some((path) => path.sourceClass === path.targetClass), false);
    assert.deepEqual(paths.filter((path) => path.sourceClass === 'Item0' && path.targetClass === 'Item1' && path.domain === 'Link0')
      .map((path) => path.direction), ['destination']);
    assert.ok(Buffer.byteLength(before) <= 100000);
    await finalize(['Item0', 'Item1']);
    assert.equal(mcp.text, before);
    await assert.rejects(finalize(names.slice(0, 15)), (error) =>
      error.statusCode === 422 && error.details[0].reason === 'maxContextBytes' && !error.diagnostics.mcp.semanticContext.complete);
    await assert.rejects(h.assistantFinalizeSemanticContext(intent, mcp, bindings(['Item0', 'Item1']), config(),
      { allowReads: false, deadlineAt: Date.now() - 1 }), (error) => error.details[0].reason === 'timeout');
  }
});

test('required classes displace optional candidates, never each other or their attributes', async () => {
  const mcp = context(['Optional', 'Existing', 'NewAsset'], { Optional: [{ name: 'Extra', description: 'x'.repeat(34000) }] });
  await harness().assistantFinalizeSemanticContext(intent, mcp, bindings(['Existing', 'NewAsset']), config(2), { allowReads: false });
  const payload = JSON.parse(mcp.text);
  assert.deepEqual(payload.classes.map((item) => item.name), ['Existing', 'NewAsset']);
  assert.deepEqual(payload.classFields.flatMap((item) => item.attributes.map((field) => field.name)), ['ExistingField', 'NewAssetField']);
  assert.equal(payload.complete, true);
  assert.equal(mcp.diagnostics.semanticContext.complete, true);
  assert.equal(mcp.diagnostics.excludedOptionalClassNames.join(','), 'Optional');
});

test('byte limit rejects a clipped required field before it can reach LiteLLM', async () => {
  const mcp = context(['Existing'], { Existing: [{ name: 'Important', description: 'x'.repeat(10000) }] });
  await assert.rejects(harness().assistantFinalizeSemanticContext(intent, mcp, bindings(['Existing']), config(8, 2048)), (error) => {
    assert.equal(error.details[0].reason, 'maxContextBytes');
    assert.equal(error.details[0].settingPath, 'assistant.mcp.maxContextBytes');
    assert.ok(error.details[0].requiredBytes > 10000);
    assert.equal(error.diagnostics.mcp.semanticContext.complete, false);
    return true;
  });
});

test('optional byte-heavy context can be removed without clipping required fields', async () => {
  const mcp = context(['Existing', 'Optional'], { Optional: [{ name: 'Extra', description: 'x'.repeat(10000) }] });
  await harness().assistantFinalizeSemanticContext(intent, mcp, bindings(['Existing']), config(8, 2048), { allowReads: false });
  assert.equal(JSON.parse(mcp.text).complete, true);
  assert.ok(mcp.text.includes('ExistingField'));
  assert.ok(!mcp.text.includes('Extra'));
});

test('dense optional graph eviction prunes paths and domains in the prompt and validator together', async () => {
  const names = ['Existing', 'Target', 'Middle', ...Array.from({ length: 20 }, (_, i) => `Optional${i}`)];
  const mcp = context(names);
  const requiredPath = { sourceRoot: 'Existing', targetRoot: 'Target', sourceClass: 'Existing', targetClass: 'Middle', domain: 'RequiredLink', direction: 'source' };
  mcp.diagnostics.relationPaths = [requiredPath, ...names.slice(3).flatMap((sourceClass) => names.slice(3)
    .filter((targetClass) => sourceClass !== targetClass)
    .map((targetClass) => ({ sourceClass, targetClass, domain: 'OptionalLinks', direction: 'source' })))];
  mcp.results.push({ tool: 'cmdbuild_relation_hints', ok: true, result: { domains: [
    { name: 'RequiredLink', source: 'Existing', destination: 'Middle' },
    { name: 'OptionalLinks', sources: names.slice(3), destinations: names.slice(3) }
  ] } });
  await harness().assistantFinalizeSemanticContext(intent, mcp, bindings(['Existing', 'Target']), config(30, 2200), { allowReads: false });
  const payload = JSON.parse(mcp.text);
  assert.equal(payload.complete, true);
  assert.ok(Buffer.byteLength(mcp.text) <= 2200);
  assert.equal(mcp.diagnostics.requiredClassNames.join(','), 'Existing,Target,Middle');
  assert.ok(mcp.diagnostics.excludedOptionalClassNames.length > 0);
  assert.deepEqual(payload.relationPaths, JSON.parse(JSON.stringify(mcp.diagnostics.relationPaths)));
  assert.ok(payload.relationPaths.some((path) => path.domain === 'RequiredLink'));
  assert.ok(payload.classFields.some((item) => item.className === 'Middle'));
  const selected = new Set(payload.classes.map((item) => item.name));
  assert.ok(payload.relationPaths.every((path) => selected.has(path.sourceClass) && selected.has(path.targetClass)));
  assert.deepEqual(payload.relationHints.domains.map((item) => item.name), Array.from(mcp.diagnostics.contextDomainNames));
  assert.equal(payload.relationHints.domains.some((item) => item.name === 'OptionalLinks'), false);

  mcp.results[1].result.find((item) => item.className === 'Middle').attributes.push({ name: 'RequiredHeavyField', description: 'x'.repeat(10000) });
  await assert.rejects(harness().assistantFinalizeSemanticContext(intent, mcp, bindings(['Existing', 'Target']), config(30, 2200), { allowReads: false }),
    (error) => error.details[0].reason === 'maxContextBytes' && error.diagnostics.mcp.semanticContext.complete === false);
});

test('cached contexts require readable metadata and fields for every accepted binding', async () => {
  const mcp = context(['Existing']);
  mcp.results[1].result = [];
  await assert.rejects(harness().assistantFinalizeSemanticContext(intent, mcp, bindings(['Existing']), config(), { allowReads: false }), (error) => error.details[0].reason === 'missingFields');
});

test('explicit reference target classes and confirmed domain path classes are mandatory', async () => {
  const mcp = context(['Existing', 'Target', 'Middle'], { Existing: [{ name: 'address', type: 'reference', targetClass: 'Target' }] });
  mcp.diagnostics.relationPaths = [{ sourceRoot: 'Existing', targetRoot: 'Target', sourceClass: 'Existing', targetClass: 'Middle', domain: 'Relation' }];
  await harness().assistantFinalizeSemanticContext({ blocks: [{ id: 'b0', algorithm: 'Compare "address.Value".' }] }, mcp, bindings(['Existing']), config(), { allowReads: false });
  assert.equal(mcp.diagnostics.requiredClassNames.join(','), 'Existing,Target,Middle');
  assert.ok(JSON.parse(mcp.text).classFields.some((item) => item.className === 'Middle'));
});

test('required metadata reads respect the same session, permission and deadline budgets', async () => {
  let calls = 0;
  const scope = harness({ cmdbuildRequest: async (path, token, options) => {
    calls += 1;
    assert.equal(token, 'test-session');
    assert.ok(options.deadlineAt > Date.now());
    return { ok: false, statusCode: 403 };
  } });
  const mcp = context(['Existing']);
  mcp.results[1].result = [];
  await assert.rejects(scope.assistantFinalizeSemanticContext(intent, mcp, bindings(['Existing']), config(), { authToken: 'test-session', deadlineAt: Date.now() + 1000 }), (error) => error.details[0].reason === 'permission');
  assert.equal(calls, 1);
  await assert.rejects(scope.assistantFinalizeSemanticContext(intent, mcp, bindings(['Existing']), config(), { deadlineAt: Date.now() - 1 }), (error) => error.details[0].reason === 'timeout');
  assert.equal(calls, 1);
});

test('mandatory reference hydration cannot bypass configured depth and ignores dotted literal values', async () => {
  const mcp = context(['Existing', 'Target', 'Nested'], {
    Existing: [{ name: 'address', type: 'reference', targetClass: 'Target' }],
    Target: [{ name: 'owner', type: 'reference', targetClass: 'Nested' }]
  });
  const cfg = { ...config(), semanticPlan: { maxReferencePathDepth: 1 } };
  await assert.rejects(harness().assistantFinalizeSemanticContext({ blocks: [{ id: 'b0', algorithm: 'Compare "address.owner.Value".' }] }, mcp, bindings(['Existing']), cfg, { allowReads: false }),
    (error) => error.details[0].reason === 'maxReferencePathDepth' && error.details[0].settingPath === 'assistant.semanticPlan.maxReferencePathDepth');
  await harness().assistantFinalizeSemanticContext({ blocks: [{ id: 'b0', algorithm: 'Use "192.168.0.1".' }] }, mcp, bindings(['Existing']), cfg, { allowReads: false });
  assert.equal(mcp.diagnostics.requiredClassNames.join(','), 'Existing');
});
