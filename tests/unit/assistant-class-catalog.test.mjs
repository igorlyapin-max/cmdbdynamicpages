import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { executionPageCount, responseTotalCount, selectionPageEvidence } from '../../scripts/cmdbuild-pagination.mjs';

const source = readFileSync(new URL('../../scripts/dev-proxy-server.mjs', import.meta.url), 'utf8');
const functionNames = [
  'responseDataArray', 'assistantLimitDiagnostic', 'mcpReadModelSummary',
  'executionPageTotal', 'readExecutionCatalog',
  'mcpReadRelationHints', 'mapLimit',
  'readableCatalogMetadata', 'assistantClassMetadataReadable', 'assistantClassMetadataSummary', 'assistantClassExactScore',
  'assistantExactClassMatches', 'assistantClassTextScore', 'assistantCandidateClassesFromSummary',
  'assistantExactClassCandidatesFromSummary', 'normalizedAssistantLookupText', 'isCmdbuildIdentifierText',
  'assistantClassMentionsFromText', 'assistantTrimClassMentionText', 'assistantExpectedResultClassMentions',
  'assistantClassMentionAlternatives', 'assistantMcpSummaryClasses', 'assistantSemanticClassBindings',
  'assistantResolveExplicitClassMetadata', 'assistantMcpResult', 'assistantObjectFlowMcpPayload',
  'cmdbuildClassAttributesPath', 'sanitizeVisibleClassAttributes', 'sanitizeAttribute',
  'boundedMcpText', 'compactMcpValue', 'mcpResultEnvelope', 'mcpTimeoutMs',
  'prepareAssistantObjectFlowSemanticPlanContext', 'assistantSemanticPlanError',
  'assistantMcpRelationPathHints', 'assistantRelationClassHelpers', 'assistantRelationMemberships',
  'assistantRelationEndpointClasses', 'assistantRelationPathCandidates',
  'assistantSemanticDependencyPathCandidates', 'assistantPreferredSemanticDependencyPathCandidates',
  'assistantSemanticDependencyPathError', 'normalizeAssistantDependencyPath'
];

// Test private functions without adding runtime exports to the shared server.
function harness(overrides = {}) {
  const globals = {
    Buffer, Date, Set, Map, executionPageCount, responseTotalCount, selectionPageEvidence,
    ASSISTANT_MCP_TIMEOUT_MS_ABSOLUTE: 120000, DEFAULT_ASSISTANT_MCP_TIMEOUT_MS: 10000,
    REPORT_EXECUTION_CAPS: { maxClassesMax: 50000, maxDomainsMax: 50000 },
    failExecutionCatalog: () => { throw new Error('incomplete'); },
    isPermissionDeniedStatus: (status) => status === 401 || status === 403,
    validateCmdbuildIdentifier: (name) => name,
    readAssistantCatalog: async (token, options) => {
      const read = async (kind) => [...(await globals.readExecutionCatalog(
        (path) => globals.cmdbuildRequest(path, token, options), kind)).items.values()];
      return { classes: await read('classes'), domains: await read('domains') };
    },
    uniqueStrings: (items) => [...new Set(items)],
    toPositiveInt: (value, fallback, max) => Math.min(max, Math.max(1, Number(value) || fallback)),
    hashJson: () => 'test-revision',
    truncateText: (value, length) => String(value).slice(0, length),
    pickBooleans: (item, keys) => Object.fromEntries(keys.filter((key) => typeof item[key] === 'boolean').map((key) => [key, item[key]])),
    ASSISTANT_MCP_MAX_CLASSES_ABSOLUTE: 10000,
    ASSISTANT_CMDBUILD_CLASS_IDENTIFIER_PATTERN: /^[A-Za-z][A-Za-z0-9_]*$/,
    ASSISTANT_CMDBUILD_IDENTIFIER_PATTERN: /^[A-Za-z_][A-Za-z0-9_]*$/,
    ASSISTANT_MCP_MAX_DOMAINS_ABSOLUTE: 10000,
    DEFAULT_ASSISTANT_MCP_MAX_CONTEXT_BYTES: 100000,
    ASSISTANT_SEMANTIC_PLAN_CHECKPOINT_VERSION: 1,
    normalizeAssistantObjectFlowIntent: (intent) => intent,
    normalizeAssistantRuntimeConfig: (config) => config,
    ensureAssistantReady: () => {},
    objectFlowFromSpecServer: (spec) => spec,
    assistantObjectFlowContextSpec: (spec) => spec,
    assistantObjectFlowIntentPlanningText: (intent) => JSON.stringify(intent),
    assistantSemanticPlanCheckpointInputHash: () => 'hash',
    assistantSemanticPlanCheckpointTtlMs: () => 60000,
    assistantFinalizeSemanticContext: async () => {},
    ...overrides
  };
  vm.createContext(globals);
  for (const name of functionNames) {
    const match = new RegExp(`^(?:async )?function ${name}\\(`, 'm').exec(source);
    assert.ok(match, name);
    const end = source.indexOf('\n}\n', match.index);
    vm.runInContext(source.slice(match.index, end + 3), globals, { filename: name });
  }
  return globals;
}

const config = () => ({ mcp: {
  enabled: true, maxClasses: 8, maxDomains: 8, maxContextBytes: 100000, timeoutMs: 10000,
  allowedTools: ['cmdbuild_model_summary', 'cmdbuild_class_fields']
} });
const response = (data, extra = {}) => ({ ok: true, statusCode: 200, json: { data, ...extra } });
const intent = (mention) => ({ blocks: [{ id: 'b1', name: 'Items', entities: `класс "${mention}"`, algorithm: '', expectedResult: '' }] });
const context = (classes = [], catalog = { fetched: classes.length, visible: classes.length, total: classes.length, pages: 1, complete: true, reason: '' }) => ({
  enabled: true, diagnostics: { contextClassNames: classes.map((item) => item.name), limits: [] },
  results: [{ tool: 'cmdbuild_model_summary', ok: true, result: { classes, domains: [], classCatalog: catalog } }]
});

test('totals reject coercion of null, blank, boolean, negative and fractional counts', () => {
  const h = harness();
  for (const total of [null, undefined, '', ' ', false, true, -1, 1.5, {}, []]) {
    assert.equal(h.responseTotalCount({ json: { total } }), null);
  }
  assert.equal(h.responseTotalCount({ json: { total: null, meta: { total: '12' } } }), 12);
  assert.equal(h.responseTotalCount({ json: { totalCount: '0' } }), 0);
  assert.equal(h.responseTotalCount({ json: { count: 0, size: 3, meta: { total: 12 } } }), 12);
  assert.equal(h.responseTotalCount({ json: { count: 3, size: 3 } }), null);
});

test('metadata name outranks exact descriptions; complete catalogs bind original and translated descriptions', () => {
  const h = harness();
  const classes = [{ name: 'Asset', description: 'Record' }, { name: 'Other', description: 'Asset' },
    { name: 'Device', description: 'Устройство', originalDescription: 'Equipment', translatedDescription: 'Устройство' }];
  assert.equal(h.assistantExactClassCandidatesFromSummary({ classes }, ['Asset'])[0], 'Asset');
  for (const mention of ['Equipment', 'Устройство']) {
    const binding = h.assistantSemanticClassBindings(intent(mention), context(classes)).bindings[0];
    assert.equal(binding.className, 'Device');
    assert.equal(binding.matchSource, 'description');
    assert.equal(binding.evidenceSource, 'classCatalog');
  }
  assert.equal(h.assistantCandidateClassesFromSummary({ classes }, ['Asset'], 8)[0].name, 'Asset');
  assert.equal(h.assistantSemanticClassBindings(intent('Asset'), context(classes)).bindings[0].className, 'Asset');
});

test('partial score, aliases, parent, card Code and transliteration never automatically bind', () => {
  const h = harness();
  for (const item of [
    { name: 'AssetSpecial', description: 'Asset extended' },
    { name: 'Other', alias: 'Asset', parent: 'Asset', Code: 'Asset' },
    { name: 'Server', description: 'Infrastructure' }
  ]) {
    const mention = item.name === 'Server' ? 'Сервер' : 'Asset';
    const result = h.assistantSemanticClassBindings(intent(mention), context([item]));
    assert.equal(result.bindings.length, 0);
    assert.equal(result.errors[0].kind, 'semanticPlanClassUnavailable');
  }
  assert.equal(h.assistantCandidateClassesFromSummary({ classes: [{ Code: 'Asset', description: 'Asset' }] }, ['Asset'], 8).length, 0);
});

test('exact descriptions stay ambiguous and a conjunction resolves all classes', () => {
  const h = harness();
  const classes = [{ name: 'One', description: 'Record' }, { name: 'Two', description: 'Record' }];
  assert.equal(h.assistantSemanticClassBindings(intent('Record'), context(classes)).errors[0].kind, 'semanticPlanClassAmbiguous');
  assert.equal(h.assistantSemanticClassBindings(intent('One and Two'), context(classes)).bindings.length, 2);
});

test('summary follows short pages to the total and hides denied metadata', async () => {
  const requests = [];
  const h = harness({ cmdbuildRequest: async (path, token, options) => {
    requests.push({ path, token, options });
    if (path.includes('/domains?')) return response([]);
    const start = Number(new URL(path, 'http://test').searchParams.get('start'));
    if (start === 0) return response([{ name: 'One' }, { name: 'Two' }], { total: null, meta: { total: 4 } });
    if (start === 2) return response([{ name: 'Hidden', description: 'DO_NOT_EXPOSE', permissions: { _can_read: false } }], { meta: { total: 4 } });
    return response([{ name: 'Four', description: 'Original', _description_translation: 'Translated' }], { meta: { total: 4 } });
  } });
  const summary = await h.mcpReadModelSummary('same-session', {}, config());
  assert.equal(summary.classCatalog.fetched, 4);
  assert.equal(summary.classCatalog.visible, 3);
  assert.equal(summary.classCatalog.complete, true);
  assert.equal(summary.classCatalog.denied, 1);
  assert.deepEqual(requests.filter((item) => item.path.includes('/classes?')).map((item) => new URL(item.path, 'http://test').searchParams.get('start')), [null, '2', '3']);
  assert.ok(requests.every((item) => item.token === 'same-session' && item.options.deadlineAt > 0));
  assert.equal(JSON.stringify(summary).includes('Hidden'), false);
  assert.equal(JSON.stringify(summary).includes('DO_NOT_EXPOSE'), false);
  assert.equal(summary.classes.at(-1).originalDescription, 'Original');
  assert.equal(summary.classes.at(-1).translatedDescription, 'Translated');
});

test('unknown totals, repeated pages and invalid identifiers cannot spin or imply completeness', async () => {
  for (const rows of [[{ name: 'One' }], [{ name: '' }]]) {
    let calls = 0;
    const h = harness({ cmdbuildRequest: async (path) => {
      if (path.includes('/domains?')) return response([]);
      calls += 1;
      return response(rows);
    } });
    const result = await h.mcpReadModelSummary('s', {}, config());
    assert.equal(result.classCatalog.complete, false);
    assert.ok(calls <= 2);
    assert.equal(result.classCatalog.reason, 'incomplete');
  }
});

test('public output limit applies after full discovery, not to internal search', async () => {
  for (const total of [8, 20]) {
    const h = harness({ cmdbuildRequest: async (path) => path.includes('/domains?') ? response([])
      : response(Array.from({ length: total }, (_, i) => ({ name: `Item${i}` })), { meta: { total } }) });
    const summary = await h.mcpReadModelSummary('s', { maxClasses: 8 }, config());
    assert.equal(summary.classCatalog.fetched, total);
    assert.equal(summary.classes.length, 8);
    assert.equal(h.boundedMcpText(summary, 12000).value.complete, total === 8);
    assert.equal((await h.mcpReadModelSummary('s', {}, config(), { internal: true })).classes.length, total);
    assert.equal(summary.classCatalog.complete, total === 8);
    assert.equal(summary.limits[0].limitHit, total !== 8);
  }
});

test('relation hints filter before output limits and detail only the relevant domains on either inherited endpoint', async () => {
  const classes = [{ name: 'Root' }, { name: 'Child', parent: 'Root' }, { name: 'Target' }];
  const domains = Array.from({ length: 1000 }, (_, i) => ({
    name: 'D' + i, source: i >= 995 ? 'Root' : 'Other', destination: 'Target'
  }));
  domains[994].source = 'Root';
  domains[994].disabledSourceDescendants = ['Child'];
  const details = [];
  const h = harness({
    readAssistantCatalog: async () => ({ classes, domains }),
    cmdbuildRequest: async (path) => {
      const name = path.split('/').at(-1);
      details.push(name);
      return response(domains.find((d) => d.name === name));
    }
  });
  const query = { sourceClass: 'Target', targetClass: 'Child', maxDomains: 1 };
  const result = await h.mcpReadRelationHints('s', query, config());
  assert.deepEqual(details, ['D995']);
  assert.equal(result.complete, false);
  assert.equal(result.limits[0].total, 5);
  details.length = 0;
  const all = await h.mcpReadRelationHints('s', { ...query, maxDomains: 5 }, config());
  assert.equal(all.complete, true);
  assert.deepEqual(details, ['D995', 'D996', 'D997', 'D998', 'D999']);
  assert.equal(h.mcpTimeoutMs({ mcp: { timeoutMs: 90000 } }), 90000);
});

test('relation hints resolve missing endpoints before counting matches against the public output limit', async () => {
  const classes = [{ name: 'Root' }, { name: 'Child', parent: 'Root' }, { name: 'Site' }];
  const domains = [{ name: 'Unrelated', source: 'Other', destination: 'Excluded' },
    { name: 'Unknown' }, { name: 'Link', destination: 'Site' }, { name: 'Later', source: 'Root', destination: 'Site' }];
  const reads = [];
  const h = harness({
    readAssistantCatalog: async () => ({ classes, domains }),
    cmdbuildRequest: async (path, token, options) => {
      assert.equal(token, 's');
      assert.ok(options.deadlineAt > Date.now());
      const name = path.split('/').at(-1);
      reads.push(name);
      return response({ name, source: name === 'Unknown' ? 'Other' : 'Root', destination: 'Site' });
    }
  });
  const result = await h.mcpReadRelationHints('s', { sourceClass: 'Site', targetClass: 'Child', maxDomains: 1 }, config());
  assert.deepEqual(reads, ['Unknown', 'Link']);
  assert.equal(result.domains.length, 1);
  assert.equal(result.domains[0].name, 'Link');
  assert.equal(result.complete, false);
});

test('sparse relation details use five workers at most and one deadline across all batches', async () => {
  const domains = Array.from({ length: 12 }, (_, index) => ({ name: 'Link' + index }));
  const calls = [];
  let now = 100, active = 0, peak = 0, expire = false;
  const h = harness({
    Date: { now: () => now },
    readAssistantCatalog: async () => ({ classes: [], domains }),
    cmdbuildRequest: async (path, token, options) => {
      const name = path.split('/').at(-1);
      calls.push(name);
      assert.equal(options.deadlineAt, 200);
      peak = Math.max(peak, ++active);
      await new Promise((resolve) => setImmediate(resolve));
      active -= 1;
      if (expire) now = 200;
      return response({ name, source: name === 'Link0' ? 'Other' : 'Asset', destination: 'Site' });
    }
  });
  const read = () => h.mcpReadRelationHints('s', { sourceClass: 'Asset', targetClass: 'Site', maxDomains: 8 },
    config(), { deadlineAt: 200 });
  const result = await read();
  assert.equal(peak, 5);
  assert.deepEqual(calls, domains.slice(0, 9).map(({ name }) => name));
  assert.equal(result.domains.length, 8);
  calls.length = 0;
  expire = true;
  await assert.rejects(read(), { code: 'mcp_tool_timeout' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, domains.slice(0, 5).map(({ name }) => name));
  assert.equal(active, 0);
});

test('a domain detail denial or invalid identity cannot reuse cached relation metadata', async () => {
  const listed = { name: 'Link', description: 'cached-description', source: 'Asset', destination: 'Site' };
  for (const detail of [
    response({ name: 'Link', permissions: { canRead: false } }), response({ name: 'Link', active: false }),
    response({ name: 'Link', permissions: { _can_read: false } }), response({ name: 'Link' }, { success: false }),
    response({}), response({ name: 'Other' }), { ok: false, statusCode: 403 }
  ]) {
    const h = harness({ readAssistantCatalog: async () => ({ classes: [], domains: [listed], source: 'redis' }),
      cmdbuildRequest: async () => detail });
    const result = await h.mcpReadRelationHints('s', { sourceClass: 'Asset', targetClass: 'Site' }, config());
    assert.equal(result.domains.length, 0);
    assert.equal(result.complete, false);
    assert.doesNotMatch(JSON.stringify(result), /cached-description/);
  }
});

test('empty catalog distinguishes absence, permission, request failure and deadline', async () => {
  for (const [statusCode, reason] of [[200, 'absent'], [403, 'permission'], [503, 'incomplete']]) {
    const h = harness({ cmdbuildRequest: async () => ({ ...response([], { total: 0 }), ok: statusCode === 200, statusCode }) });
    const summary = await h.mcpReadModelSummary('s', {}, config());
    const issue = h.assistantSemanticClassBindings(intent('Missing'), context(summary.classes, summary.classCatalog)).errors[0];
    assert.equal(issue.kind, 'semanticPlanClassUnavailable');
    assert.equal(issue.reason, reason === 'incomplete' ? 'incomplete' : reason);
    assert.equal(summary.limits[0].limitHit, statusCode !== 200);
    assert.equal(summary.complete, statusCode === 200);
  }
  const h = harness({ cmdbuildRequest: () => { throw new Error('Must not request after deadline'); } });
  const summary = await h.mcpReadModelSummary('s', {}, config(), { deadlineAt: Date.now() - 1 });
  assert.equal(summary.classCatalog.reason, 'timeout');
  assert.equal(h.assistantSemanticClassBindings(intent('Missing'), context([], summary.classCatalog)).errors[0].reason, 'timeout');
});

test('same-session metadata lookup provides verified metadata and readable fields for finalization', async () => {
  const calls = [];
  const h = harness({ cmdbuildRequest: async (path, token, options) => {
    calls.push({ path, token, options });
    return path.includes('/attributes?')
      ? response([{ name: 'Title' }, { name: 'Secret', _can_read: false }, { name: 'NestedSecret', permissions: { _can_read: false } }, { name: 'Inactive', active: false }])
      : response({ name: 'NewAsset', description: 'Original', _description_translation: 'Translated' });
  } });
  const ctx = context([], { fetched: 8, visible: 8, total: 20, complete: false, reason: 'maxClasses' });
  const deadline = Date.now() + 5000;
  await h.assistantResolveExplicitClassMetadata(intent('NewAsset'), ctx, 'session-a', config(), deadline);
  assert.equal(calls.length, 2);
  assert.ok(calls.every((item) => item.token === 'session-a' && item.options.deadlineAt === deadline));
  assert.ok(calls[0].path.endsWith('/classes/NewAsset'));
  assert.equal(ctx.diagnostics.classLookups[0].status, 'found');
  const metadata = ctx.results.find((item) => item.tool === 'cmdbuild_model_summary').result.classes[0];
  const fields = ctx.results.find((item) => item.tool === 'cmdbuild_class_fields').result[0];
  assert.equal(metadata.name, 'NewAsset');
  assert.equal(metadata.originalDescription, 'Original');
  assert.equal(metadata.translatedDescription, 'Translated');
  assert.deepEqual(fields.attributes.map((item) => item.name), ['Title']);
  assert.equal(h.assistantSemanticClassBindings(intent('NewAsset'), ctx).bindings[0].className, 'NewAsset');
});

test('addressed related classes rebuild the same confirmed graph for prompt and dependency validation', async () => {
  const h = harness({ cmdbuildRequest: async (path) => path.includes('/attributes?')
    ? response([{ name: 'Name' }]) : response({ name: decodeURIComponent(path.split('/').at(-1)) }) });
  const ctx = context([{ name: 'Other' }], { complete: false, reason: 'maxClasses' });
  ctx.results.push({ tool: 'cmdbuild_relation_hints', ok: true, result: {
    domains: [{ name: 'AssetNetwork', source: 'Asset', destination: 'Network' }]
  } });
  const input = { blocks: ['Asset', 'Network'].map((name, i) => ({ id: `b${i}`, entities: `класс "${name}"` })) };
  await h.assistantResolveExplicitClassMetadata(input, ctx, 'session', config(), Date.now() + 5000);
  assert.equal(ctx.diagnostics.classLookups.filter((item) => item.status === 'found').length, 2);
  assert.equal(ctx.diagnostics.relationPaths.length, 2);
  const payload = h.assistantObjectFlowMcpPayload(ctx.results, ctx.diagnostics);
  assert.equal(payload.relationHints.domains[0].name, 'AssetNetwork');
  assert.deepEqual(JSON.parse(JSON.stringify(payload.relationPaths)), JSON.parse(JSON.stringify(ctx.diagnostics.relationPaths)));
  const path = h.normalizeAssistantDependencyPath({ comparisonBlockId: 'b0', sourceClass: 'Asset',
    targetClass: 'Network', domain: 'AssetNetwork', direction: 'source'
  }, { id: 'b1', name: 'Network', uses: ['b0'] }, 'Network', 0, { mcpContext: ctx });
  assert.equal(path.domain, 'AssetNetwork');
});

test('exact English descriptions in complete catalogs and invalid identifiers never trigger direct lookup', async () => {
  const h = harness({ cmdbuildRequest: () => { throw new Error('Unexpected lookup'); } });
  for (const mention of ['Equipment', 'Some description', '../Unsafe']) {
    const ctx = context([{ name: 'Device', description: 'Equipment' }]);
    await h.assistantResolveExplicitClassMetadata(intent(mention), ctx, 's', config(), Date.now() + 1000);
    assert.equal(ctx.diagnostics.classLookups.length, 0);
    if (mention === 'Equipment') assert.equal(h.assistantSemanticClassBindings(intent(mention), ctx).bindings[0].className, 'Device');
  }
});

test('lookup distinguishes 404, permission, unreadable metadata and fields failures', async () => {
  for (const scenario of [
    { metadata: { ok: false, statusCode: 404 }, reason: 'absent' },
    { metadata: { ok: false, statusCode: 403 }, reason: 'permission' },
    { metadata: response({ name: 'Missing', _can_read: false, description: 'DO_NOT_EXPOSE' }), reason: 'permission' },
    { metadata: response({ name: 'Missing', permissions: { _can_read: false } }), reason: 'permission' },
    { metadata: response({ name: 'WrongName' }), reason: 'invalidMetadata' },
    { metadata: response({ name: 'Missing' }), fields: { ok: false, statusCode: 403 }, reason: 'permission' },
    { metadata: response({ name: 'Missing' }), fields: { ok: false, statusCode: 503 }, reason: 'fieldsUnavailable' },
    { metadata: response({ name: 'Missing' }), fields: response(null), reason: 'fieldsUnavailable' }
  ]) {
    const h = harness({ cmdbuildRequest: async (path) => path.includes('/attributes?') ? scenario.fields : scenario.metadata });
    const ctx = context();
    await h.assistantResolveExplicitClassMetadata(intent('Missing'), ctx, 's', config(), Date.now() + 5000);
    const issue = h.assistantSemanticClassBindings(intent('Missing'), ctx).errors[0];
    assert.equal(issue.reason, scenario.reason);
    assert.equal(issue.lookup.className, 'Missing');
    assert.equal(issue.catalogCompleteness.visible, 0);
    assert.equal(JSON.stringify(ctx).includes('DO_NOT_EXPOSE'), false);
    assert.equal(h.assistantMcpSummaryClasses(ctx).length, 0);
  }
});

test('partial descriptions cannot cancel a same-session technical-name lookup', async () => {
  const calls = [];
  const h = harness({ cmdbuildRequest: async (path, token) => {
    calls.push({ path, token });
    return path.includes('/attributes?') ? response([{ name: 'Title' }])
      : response({ name: 'Asset', description: 'Actual asset' });
  } });
  const ctx = context([{ name: 'Other', description: 'Asset' }], { complete: false, reason: 'maxClasses' });
  assert.equal(h.assistantSemanticClassBindings(intent('Asset'), ctx).errors[0].reason, 'descriptionUnverified');
  await h.assistantResolveExplicitClassMetadata(intent('Asset'), ctx, 'same-session', config(), Date.now() + 5000);
  assert.equal(calls.length, 2);
  assert.ok(calls[0].path.endsWith('/classes/Asset'));
  assert.ok(calls.every((call) => call.token === 'same-session'));
  const result = h.assistantSemanticClassBindings(intent('Asset'), ctx);
  assert.equal(result.errors.length, 0);
  assert.equal(result.bindings[0].className, 'Asset');
  assert.equal(result.bindings[0].matchSource, 'name');
  assert.equal(result.bindings[0].evidenceSource, 'sameSessionLookup');
});

test('404 proves only nameNotFound; description requires a complete unique catalog', async () => {
  for (const descriptions of [[], [{ name: 'Device', description: 'Equipment' }],
    [{ name: 'Device', originalDescription: 'Equipment' }],
    [{ name: 'Device', translatedDescription: 'Equipment' }],
    [{ name: 'One', description: 'Equipment' }, { name: 'Two', description: 'Equipment' }]]) {
    const h = harness({ cmdbuildRequest: async () => ({ ok: false, statusCode: 404 }) });
    const ctx = context(descriptions, { complete: false, reason: 'maxClasses' });
    await h.assistantResolveExplicitClassMetadata(intent('Equipment'), ctx, 's', config(), Date.now() + 5000);
    assert.equal(ctx.diagnostics.classLookups.length, 1);
    assert.equal(ctx.diagnostics.classLookups[0].status, 'nameNotFound');
    assert.equal(ctx.diagnostics.classLookups[0].reason, 'nameNotFound');
    const incomplete = h.assistantSemanticClassBindings(intent('Equipment'), ctx);
    assert.equal(incomplete.bindings.length, 0);
    assert.equal(incomplete.errors[0].reason, 'descriptionUnverified');
    ctx.results[0].result.classCatalog = { complete: true, reason: '' };
    const complete = h.assistantSemanticClassBindings(intent('Equipment'), ctx);
    if (descriptions.length === 1) {
      assert.equal(complete.errors.length, 0);
      assert.equal(complete.bindings[0].className, 'Device');
      assert.equal(complete.bindings[0].matchSource, 'description');
      assert.equal(complete.bindings[0].evidenceSource, 'classCatalog');
    } else {
      assert.equal(complete.bindings.length, 0);
      assert.equal(complete.errors[0].reason, descriptions.length ? 'ambiguous' : 'absent');
    }
  }
});

test('known technical names win collisions case-insensitively even in partial catalogs', async () => {
  const h = harness({ cmdbuildRequest: () => { throw new Error('Known name must not trigger lookup'); } });
  for (const complete of [false, true]) {
    const ctx = context([{ name: 'Asset', description: 'Actual asset' }, { name: 'Other', description: 'asset' }],
      { complete, reason: complete ? '' : 'incomplete' });
    await h.assistantResolveExplicitClassMetadata(intent('aSsEt'), ctx, 's', config(), Date.now() + 5000);
    assert.equal(ctx.diagnostics.classLookups.length, 0);
    const result = h.assistantSemanticClassBindings(intent('aSsEt'), ctx);
    assert.equal(result.errors.length, 0);
    assert.equal(result.bindings[0].className, 'Asset');
    assert.equal(result.bindings[0].matchSource, 'name');
  }
});

test('missing completeness and incomplete original or translated descriptions never bind', () => {
  const h = harness();
  for (const catalog of [undefined, { complete: false, reason: 'incomplete' }, { complete: false, reason: 'maxClasses' }]) {
    for (const metadata of [{ name: 'Device', description: 'Equipment' },
      { name: 'Device', originalDescription: 'Equipment' }, { name: 'Device', translatedDescription: 'Устройство' }]) {
      const ctx = context([metadata]);
      ctx.results[0].result.classCatalog = catalog;
      const result = h.assistantSemanticClassBindings(intent(metadata.translatedDescription || 'Equipment'), ctx);
      assert.equal(result.bindings.length, 0);
      assert.equal(result.errors[0].reason, 'descriptionUnverified');
    }
  }
});

test('a complete permission-filtered catalog ignores denied description collisions', () => {
  const h = harness();
  const ctx = context([
    { name: 'Device', description: 'Equipment' },
    { name: 'Denied', description: 'Equipment', permissions: { _can_read: false } }
  ]);
  const result = h.assistantSemanticClassBindings(intent('Equipment'), ctx);
  assert.equal(result.errors.length, 0);
  assert.equal(result.bindings[0].className, 'Device');
  assert.equal(result.bindings[0].matchSource, 'description');
});

test('404 never enables partial, transliterated, alias, parent or Code bindings', async () => {
  const h = harness({ cmdbuildRequest: async () => ({ ok: false, statusCode: 404 }) });
  for (const complete of [false, true]) {
    for (const metadata of [
      { name: 'EquipmentExtended', description: 'Equipment catalog' },
      { name: 'Other', alias: 'Equipment', parent: 'Equipment', Code: 'Equipment' },
      { name: 'Oborudovanie', description: 'Infrastructure' }
    ]) {
      const ctx = context([metadata], { complete, reason: complete ? '' : 'maxClasses' });
      await h.assistantResolveExplicitClassMetadata(intent('Equipment'), ctx, 's', config(), Date.now() + 5000);
      const result = h.assistantSemanticClassBindings(intent('Equipment'), ctx);
      assert.equal(result.bindings.length, 0);
      assert.equal(result.errors[0].reason, complete ? 'absent' : 'descriptionUnverified');
    }
  }
  const result = h.assistantSemanticClassBindings(intent('Оборудование'), context([{ name: 'Oborudovanie' }]));
  assert.equal(result.bindings.length, 0);
});

test('deadline and allowed tools fail closed for explicit resolution', async () => {
  const h = harness({ cmdbuildRequest: async (path) => path.includes('/attributes?')
    ? response([{ name: 'Large', help: 'x'.repeat(10000) }]) : response({ name: 'Missing' }) });
  for (const mode of ['deadline', 'tools']) {
    const ctx = context();
    const cfg = config();
    if (mode === 'tools') cfg.mcp.allowedTools = [];
    await h.assistantResolveExplicitClassMetadata(intent('Missing'), ctx, 's', cfg, Date.now() + (mode === 'deadline' ? -1 : 5000));
    assert.equal(h.assistantSemanticClassBindings(intent('Missing'), ctx).bindings.length, 0);
    assert.equal(ctx.diagnostics.classLookups[0].reason, { deadline: 'timeout', tools: 'toolNotAllowed' }[mode]);
  }
});

test('prepare attaches class diagnostics to binding errors without touching HTTP handling', async () => {
  const ctx = context();
  const h = harness({ buildAssistantMcpContext: async () => ctx,
    cmdbuildRequest: async () => ({ ok: false, statusCode: 404 }) });
  await assert.rejects(h.prepareAssistantObjectFlowSemanticPlanContext({ intent: intent('Missing') }, { runtimeConfig: config(), authToken: 's' }), (error) => {
    assert.equal(error.details[0].kind, 'semanticPlanClassUnavailable');
    assert.equal(error.details[0].reason, 'absent');
    assert.equal(error.diagnostics.mcp.classLookups[0].statusCode, 404);
    return true;
  });
});
