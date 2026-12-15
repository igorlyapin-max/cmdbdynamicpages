import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import { createUiRequestDiagnostics } from '../../scripts/ui-request-diagnostics.mjs';

const api = createUiRequestDiagnostics();
const context = {
  path: 'https://user:password@example.invalid/api/template?token=hidden#secret',
  method: 'post', requestId: 'client-123', startedAt: Date.now() - 10,
  timeoutMs: 12000, attempt: 2, action: 'mapping', phase: 'roles', blockName: 'Network',
  owner: { templateCode: 'sample', section: 'diagram', generation: 3, revision: 7 }
};
const result = (json, extra = {}) => ({ status: 502, ok: false, json, body: '', contentType: 'application/json', requestId: 'server-456', ...extra });

test('called report diagnostics keep its separate budget without inputs or rows', () => {
  const expected = { report: 'AssetReport', exportName: 'assets', stepAlias: 'calledAssets',
    restCalls: 20, restLimit: 20, accessRestCalls: 6, accessRestLimit: 40, cache: 'miss' };
  const diagnostic = api.response(result({ code: 'report_call_failed', diagnostics: { reportCall: {
    ...expected, params: { value: 'hidden-param' }, rows: [{ value: 'hidden-row' }], revision: 'hidden-revision'
  } } }), context);
  assert.deepEqual(diagnostic.diagnostics.reportCall, expected);
  assert.deepEqual(JSON.parse(api.serialize(diagnostic)).diagnostics.reportCall, expected);
  assert.doesNotMatch(api.serialize(diagnostic), /hidden-(?:param|row|revision)/);
});

test('provider status and context preparation evidence remain visible without raw payloads', () => {
  const diagnostic = api.response(result({ diagnostics: {
    llm: { upstreamStatus: 200, responseFormat: 'json_object', finish_reason: 'stop', maxTokens: 16384,
      usage: { prompt_tokens: 321, completion_tokens: 12, total_tokens: 333 }, raw: 'hidden-raw' },
    mcp: { contextAssembly: { beforeBytes: 10000, afterBytes: 2000, beforeClasses: 20, afterClasses: 2, raw: 'hidden-catalog' } }
  } }), context);
  assert.equal(diagnostic.diagnostics.llm.upstreamStatus, 200);
  assert.equal(diagnostic.diagnostics.llm.maxTokens, 16384);
  assert.equal(diagnostic.diagnostics.llm.usage.total_tokens, 333);
  assert.equal(diagnostic.diagnostics.mcp.contextAssembly.afterBytes, 2000);
  assert.doesNotMatch(api.serialize(diagnostic), /hidden-/);
});

test('clamp diagnostics and scoped owner survive projection without arbitrary payload', () => {
  const limit = { settingPath: 'assistant.llm.maxTokens', requested: 99999, rawConfigured: 99999, effectiveLimit: 8192,
    configuredLimit: 8192, absoluteCap: 8192, clamped: true, clampedBy: 'TOKEN_CAP', source: 'config', tool: 'assistant.llm', rawBody: 'private' };
  const diagnostic = api.response(result({ diagnostics: { limits: [limit], assistantTrace: { traceId: 'trace', storageStatus: 'pending' } } }),
    { ...context, owner: { ...context.owner, root: 'A', rootSelectionGeneration: 2, editorInstance: 3, sessionInstance: 4 } });
  assert.deepEqual(diagnostic.diagnostics.limits[0], Object.fromEntries(Object.entries(limit).filter(([key]) => key !== 'rawBody')));
  assert.equal(diagnostic.owner.root, 'A');
  assert.equal(diagnostic.owner.rootSelectionGeneration, 2);
  assert.equal(diagnostic.owner.editorInstance, 3);
  assert.equal(diagnostic.owner.sessionInstance, 4);
  assert.equal(diagnostic.assistantTrace.storageStatus, 'pending');
  assert.doesNotMatch(api.serialize(diagnostic), /private/);
});

test('source restriction diagnostics preserve the blocking condition without its value', () => {
  const sourceRead = {
    mode: 'broad', reason: 'case_insensitive_text', stepAlias: 'secGroups', stepType: 'selectCards',
    field: 'Code', operator: 'equals', conditionIndex: 2, upstreamCount: 0, localCount: 0
  };
  const diagnostic = api.response(result({
    code: 'report_source_restriction_required',
    params: { code: 'sensitive-value' },
    diagnostics: { sourceRead: { ...sourceRead, value: 'sensitive-value' } }
  }, { status: 422 }), context);
  assert.deepEqual(diagnostic.diagnostics.sourceRead, sourceRead);
  assert.doesNotMatch(api.serialize(diagnostic), /sensitive-value/);
  assert.equal(api.sourceRead({ ...sourceRead, field: 'Owner.Code' }).field, 'Owner.Code');
  assert.equal(api.sourceRead({ ...sourceRead, field: 'Code?value=sensitive-value', conditionIndex: -1 }).field, undefined);
  assert.equal(api.sourceRead({ ...sourceRead, conditionIndex: -1 }).conditionIndex, undefined);
});

test('publish and refresh preserve flat limit evidence without admitting unknown fields or values', () => {
  const rowLimit = { table: 'items', phase: 'rows', stepAlias: 'selected', stepIndex: 0, stepType: 'selectCards',
    limitName: 'maxRows', source: 'object-flow-step', configKey: 'limit', requested: 2, effectiveLimit: 2,
    sourceAlias: 'reportSource', sourceLabel: 'Assets', stepLabel: 'All assets',
    rowLimitMode: 'ordinary', rowLimitCauses: ['stepLimit', 'ordinaryCeiling'], canUseLargeTable: true,
    observed: 3, total: 4, unit: 'rows', reason: 'limit_exceeded', limitHit: true, truncated: true, timeout: false };
  const catalogLimit = { table: 'items', phase: 'selector', observed: 0,
    reason: 'completeness_unconfirmed', limitHit: false, truncated: true };
  const timeout = { table: '', phase: 'index', unit: 'milliseconds', reason: 'deadline_exceeded', timeout: true };
  const access = { table: '', phase: 'access', limitName: 'maxRestCalls', effectiveLimit: 6, observed: 6, reason: 'limit_exceeded' };
  const commit = { table: '', phase: 'commit', unit: 'milliseconds', reason: 'deadline_exceeded', elapsedMs: 61000 };
  const depth = { table: 'items', phase: 'rows', limitName: 'maxTraversalDepth', unit: 'hops',
    effectiveLimit: 5, requested: 6, reason: 'limit_exceeded' };
  const malformed = { ...catalogLimit, stepAlias: 'Bearer fixture-secret', source: 'fixture-secret',
    unit: 'fixture-secret', requested: 'fixture-secret', stepIndex: -1, effectiveLimit: -1 };
  for (const phase of ['publish', 'refresh-snapshot']) {
    const diagnostic = api.response(result({ code: 'table_result_incomplete', requestId: 'server-body-id', diagnostics: { omittedCount: 4, limits: [
      { ...rowLimit, rowLimitCauses: [...rowLimit.rowLimitCauses, 'fixture-secret'],
        rawBody: 'fixture-secret', message: 'fixture-secret', details: [catalogLimit] },
      { ...malformed, elapsedMs: -1 }, timeout, commit, depth, access, { ...rowLimit, phase: 'fixture-secret' }, null, { ...rowLimit, reason: 'fixture-secret' }
    ] } }), { ...context, phase });
    assert.deepEqual(diagnostic.diagnostics.limits, [rowLimit, { ...catalogLimit, stepAlias: '[REDACTED]' }, timeout, commit, depth, access]);
    assert.equal(diagnostic.serverRequestId, 'server-body-id');
    assert.equal(diagnostic.diagnostics.omittedCount, 4);
    const report = api.serialize(diagnostic);
    assert.equal(JSON.parse(report).code, 'table_result_incomplete');
    assert.deepEqual(JSON.parse(report).diagnostics.limits, diagnostic.diagnostics.limits);
    assert.doesNotMatch(report, /fixture-secret|rawBody/);
  }
  for (const omittedCount of [-1, 1.5, '2', Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(api.sanitize({ phase: 'publish', diagnostics: { omittedCount } }).diagnostics.omittedCount, undefined);
  }
  assert.equal(api.sanitize({ phase: 'publish', diagnostics: { omittedCount: 0 } }).diagnostics.omittedCount, 0);
});

test('serialization keeps all 16 report limit entries ahead of optional report detail', () => {
  const long = '\\"'.repeat(200);
  const limits = Array.from({ length: 17 }, (_, stepIndex) => ({
    table: long, phase: 'selector', reason: 'completeness_unconfirmed', source: 'runtime-settings', unit: 'milliseconds',
    stepIndex, stepAlias: long, stepType: long, configKey: long, limitName: long, requested: 1.001001e35, effectiveLimit: 3.001001e34,
    observed: 1.041567e35, total: 1.123456e35, elapsedMs: 9.123456e20, limitHit: true, truncated: false, timeout: false
  }));
  const diagnostic = api.response(result({ code: 'table_result_incomplete', message: long,
    errors: Array.from({ length: 16 }, () => ({ message: long, blockName: long })), diagnostics: { limits, omittedCount: 3 }
  }), { ...context, phase: 'publish' });
  const report = api.serialize(diagnostic);
  const parsed = JSON.parse(report);
  assert.ok(Buffer.byteLength(report) <= 16384);
  assert.equal(parsed.truncated, true);
  assert.equal(parsed.clientRequestId, context.requestId);
  assert.equal(parsed.diagnostics.omittedCount, 4);
  assert.deepEqual(parsed.diagnostics.limits, diagnostic.diagnostics.limits);
  assert.deepEqual(parsed.diagnostics.limits.map((limit) => limit.stepIndex), Array.from({ length: 16 }, (_, index) => index));
});

test('snapshot storage diagnostics preserve only the typed cause, stage and relevant budget', () => {
  const raw = { cause: 'timeout', phase: 'publication_baseline', timeoutMs: 500, retryAfterMs: 4000,
    configKey: 'untrusted-key', redisUrl: 'rediss://internal.example', key: 'private-snapshot-key' };
  function diagnostic(snapshotStorage) {
    return api.response(result({ code: 'snapshot_storage_unavailable', diagnostics: { snapshotStorage } }, { status: 503 }), context);
  }
  const timeout = api.serialize(diagnostic(raw));
  assert.deepEqual(JSON.parse(timeout).diagnostics.snapshotStorage, {
    phase: 'publication_baseline', cause: 'timeout', timeoutMs: 500, configKey: 'CMDBDYNAMIC_REDIS_TIMEOUT_MS'
  });
  assert.doesNotMatch(timeout, /internal\.example|private-snapshot-key|untrusted-key|retryAfterMs/);
  assert.deepEqual(diagnostic({ ...raw, phase: 'snapshot_read', cause: 'backoff' }).diagnostics.snapshotStorage, {
    phase: 'snapshot_read', cause: 'backoff', retryAfterMs: 4000
  });
  assert.equal(diagnostic({ ...raw, cause: 'private-error' }).diagnostics.snapshotStorage, undefined);
});

const redisIncident = {
  incidentId: '66365484-af29-4ab5-b8fa-17553d11f49f', cause: 'timeout', failedAt: '2026-12-07T12:00:00.123Z', timeoutMs: 500
};
const snapshotBackoff = { phase: 'publication_baseline', cause: 'backoff', retryAfterMs: 4000 };

test('clipboard distinguishes a failed snapshot source check and a rejected revocation marker', () => {
  const snapshotStorage = { phase: 'snapshot_source_check', cause: 'access_denied', operation: 'EVAL', incidentId: redisIncident.incidentId };
  const snapshotRevocation = { phase: 'pending_write', cause: 'access_denied', redisCommand: 'MSET', markerOutcome: 'rejected',
    operationId: redisIncident.incidentId, templateOutcome: 'not_started' };
  const diagnostic = api.response(result({ code: 'snapshot_storage_unavailable', diagnostics: {
    snapshotStorage: { ...snapshotStorage, key: 'private-storage-key' },
    snapshotRevocation: { ...snapshotRevocation, commandArgs: 'private-command-args' }
  } }, { status: 503 }), context);
  const copied = api.serialize(diagnostic);
  assert.deepEqual(JSON.parse(copied).diagnostics, { snapshotStorage, snapshotRevocation });
  assert.doesNotMatch(copied, /private-storage-key|private-command-args/);
});

test('backoff reports copy the allowlisted Redis incident without raw storage details', () => {
  for (const cause of ['timeout', 'connection', 'access_denied', 'unavailable']) {
    const diagnostic = api.response(result({ code: 'snapshot_storage_unavailable', diagnostics: {
      snapshotStorage: { ...snapshotBackoff, timeoutMs: 999, rootFailure: {
        ...redisIncident, cause, redisUrl: 'rediss://private-host', key: 'private-key', message: 'private-error',
        configKey: 'private-config', payload: { data: 'private-payload' }
      } }
    } }, { status: 503 }), { ...context, phase: 'publish' });
    const { timeoutMs, ...required } = redisIncident;
    const expected = { ...snapshotBackoff, rootFailure: { ...required, cause, ...(cause === 'timeout' ? { timeoutMs } : {}) } };
    assert.deepEqual(diagnostic.diagnostics.snapshotStorage, expected);
    assert.deepEqual(JSON.parse(diagnostic.responseExcerpt).diagnostics.snapshotStorage, expected);
    const copied = api.serialize(diagnostic);
    assert.deepEqual(JSON.parse(copied).diagnostics.snapshotStorage, expected);
    assert.doesNotMatch(copied, /private-/);
  }
});

test('malformed incidents are omitted and cannot remove valid backoff metadata', () => {
  function storage(rootFailure, cause = 'backoff') {
    return JSON.parse(api.serialize({ diagnostics: {
      snapshotStorage: { ...snapshotBackoff, cause, rootFailure }
    } })).diagnostics.snapshotStorage;
  }
  for (const rootFailure of [
    null, false, 'private-error', [redisIncident], {}, { ...redisIncident, incidentId: 'private-key' },
    { ...redisIncident, incidentId: redisIncident.incidentId + '\n' },
    { ...redisIncident, incidentId: '00000000-0000-0000-0000-000000000000' },
    { ...redisIncident, cause: 'backoff' }, { ...redisIncident, cause: 'invalid_snapshot' },
    { ...redisIncident, failedAt: 0 }, { ...redisIncident, failedAt: '2026-12-07' },
    { ...redisIncident, failedAt: '2026-12-07T12:00:00+03:00' },
    { ...redisIncident, failedAt: '2026-02-30T12:00:00Z' },
    { ...redisIncident, failedAt: redisIncident.failedAt + '\n' }
  ]) assert.deepEqual(storage(rootFailure), snapshotBackoff);
  const { timeoutMs, ...required } = redisIncident;
  for (const budget of [undefined, 0, -1, Infinity, NaN, '500', { timeoutMs }]) {
    assert.deepEqual(storage({ ...required, timeoutMs: budget }).rootFailure, required);
  }
  assert.equal(storage(redisIncident, 'timeout').rootFailure, undefined);
  assert.equal(storage({ ...redisIncident, failedAt: '2026-12-07T12:00:00Z' }).rootFailure.failedAt, '2026-12-07T12:00:00Z');
});

test('bounded clipboard output retains the Redis incident when optional details are trimmed', () => {
  for (const phase of ['publish', 'roles']) {
    const snapshotStorage = { ...snapshotBackoff, rootFailure: redisIncident };
    const copied = api.serialize({
      phase, diagnostics: { snapshotStorage, sourceRead: { mode: 'filtered' },
        details: Array.from({ length: 16 }, () => ({ message: 'x'.repeat(512), reason: 'x'.repeat(512) })) }
    });
    assert.ok(Buffer.byteLength(copied) <= 16384);
    const parsed = JSON.parse(copied);
    assert.equal(parsed.truncated, true);
    assert.deepEqual(parsed.diagnostics.snapshotStorage, snapshotStorage);
  }
});

test('publication notice localizes limit and source, shows a different requested value, and hides unknown codes', () => {
  const source = fs.readFileSync(new URL('../../scripts/dev-proxy-server.mjs', import.meta.url), 'utf8');
  const sandbox = vm.createContext({ uiRequestDiagnostics: api, state: { language: 'ru' }, DEFAULT_PERMISSION_DENIED_TEXT: '' });
  const dictionaryStart = source.indexOf('  var I18N = {');
  vm.runInContext(source.slice(dictionaryStart, source.indexOf('\n  };', dictionaryStart) + 5), sandbox);
  for (const name of ['t', 'escapeHtml', 'isSourceReadError', 'uiErrorMessage', 'snapshotStorageErrorText', 'executionLimitGroups', 'executionLimitSettingKey',
    'executionLimitLabel', 'reportLimitSummary', 'publicationErrorMessage', 'renderRestCallBreakdown']) {
    const start = source.indexOf('  function ' + name + '(');
    vm.runInContext(source.slice(start, source.indexOf('\n  }', start) + 4), sandbox);
  }
  const code = 'unknown_internal_code';
  function notice(limits, status = 422) {
    const diagnostic = api.response(result({ code, message: code, diagnostics: { limits } }, { status }), { ...context, phase: 'publish' });
    return sandbox.publicationErrorMessage({ diagnostic });
  }
  const limit = { table: 'items', phase: 'selector', reason: 'completeness_unconfirmed', limitName: 'maxSelectionScanRows',
    source: 'runtime-settings', unit: 'cards', requested: 500, effectiveLimit: 100, observed: 100 };
  assert.match(notice([limit]).text, /Не удалось подтвердить полноту данных.*Число проверяемых карточек \(настройки выполнения\).*Лимит \(карточки\): 100; Запрошено: 500/);
  assert.doesNotMatch(notice([{ ...limit, limitName: 'unknown_limit', requested: 100 }]).text, /unknown_limit|Запрошено/);
  assert.equal(notice([]).text, 'Не удалось опубликовать снимок.');
  assert.equal(notice([]).diagnostic.code, code);
  const timeout = { table: '', phase: 'commit', reason: 'deadline_exceeded', limitName: 'executionTimeoutMs',
    configKey: 'executionTimeoutMs', unit: 'milliseconds', effectiveLimit: 60000, elapsedMs: 60001 };
  assert.match(notice([limit, timeout], 422).text, /Варианты выбора/);
  assert.match(notice([limit, timeout], 504).text, /Запись снимка: Истекло время выполнения.*Прошло: 60001 мс/);
  assert.match(notice([limit, timeout], 504).text, /Настройка: «Время выполнения»/);
  assert.doesNotMatch(notice([limit, timeout], 504).text, /Варианты выбора|commit|executionTimeoutMs/);
  const rest = notice([{ ...limit, limitName: 'maxRestCalls', configKey: 'maxRestCallsMax', unit: 'calls',
    restCallsByOperation: { lists: 20, cards: 4, lookups: 1, schema: 'private-schema', unauthorized: 12345 } }]);
  assert.match(rest.text, /Расчётный лимит: «Запросов к CMDBuild»/);
  assert.doesNotMatch(rest.text, /Настройка:/);
  const breakdown = sandbox.renderRestCallBreakdown(rest.diagnostic.diagnostics.limits);
  assert.match(breakdown, /REST-запросы по операциям: списки: 20; карточки: 4; поиск: 1/);
  assert.doesNotMatch(breakdown, /private-schema|12345/);
});

test('diagnostic ownership rejects stale template, section, revision, generation and runtime', () => {
  const source = fs.readFileSync(new URL('../../scripts/dev-proxy-server.mjs', import.meta.url), 'utf8');
  const state = { selectedTemplate: { code: 'sample' }, designerSection: 'assistant', uiDiagnosticGeneration: 2, uiDiagnosticRevision: 4 };
  const boot = { mode: 'designer' };
  const sandbox = vm.createContext({ state, boot });
  for (const name of ['uiRequestOwner', 'uiDiagnosticIsCurrent']) {
    const start = source.indexOf('  function ' + name + '(');
    const end = source.indexOf('\n  }', start) + 4;
    vm.runInContext(source.slice(start, end), sandbox);
  }
  const diagnostic = { owner: { templateCode: 'sample', section: 'assistant', generation: 2, revision: 4 } };
  assert.equal(sandbox.uiDiagnosticIsCurrent(diagnostic), true);
  for (const [key, value] of [['templateCode', 'other'], ['section', 'run'], ['generation', 3], ['revision', 5]]) {
    assert.equal(sandbox.uiDiagnosticIsCurrent({ owner: { ...diagnostic.owner, [key]: value } }), false, key);
  }
  state.designerSection = 'run';
  assert.equal(sandbox.uiDiagnosticIsCurrent({ owner: { ...diagnostic.owner, displaySection: 'run' } }), true);
  boot.mode = 'runtime';
  assert.equal(sandbox.uiDiagnosticIsCurrent(diagnostic), false);
});

test('a client fallback request ID is not presented as a server confirmation', () => {
  const diagnostic = api.response(result({}, { requestId: 'client-123', serverRequestId: '' }), context);
  assert.equal(diagnostic.serverRequestId, '');
  assert.equal(diagnostic.clientRequestId, 'client-123');
});

test('Assistant trace references survive safe reports without admitting captured bodies', () => {
  const diagnostic = api.response(result({ diagnostics: { assistantTrace: {
    traceId: 'trace-123', requestId: 'request-456', status: 'running',
    warning: 'Record is incomplete', request: { prompt: 'private-prompt' }, response: 'private-response'
  } } }), context);
  assert.deepEqual(diagnostic.assistantTrace, {
    traceId: 'trace-123', requestId: 'request-456', status: 'running', warning: 'Record is incomplete'
  });
  assert.deepEqual(api.sanitize(diagnostic), diagnostic);
  assert.deepEqual(JSON.parse(api.serialize(diagnostic)).assistantTrace, diagnostic.assistantTrace);
  assert.doesNotMatch(api.serialize(diagnostic), /private-prompt|private-response/);
});

test('JSON 502 preserves approved error and limit metadata, not arbitrary payload', () => {
  const diagnostic = api.response(result({
    code: 'litellm_error', message: 'Gateway unavailable',
    errors: [{ kind: 'semanticPlanContextIncomplete', reason: 'timeout', blockName: 'Network', prompt: 'hidden', stack: 'hidden' }],
    diagnostics: { limits: [{ limitName: 'maxClasses', effectiveLimit: 42, limitHit: true, token: 'hidden' }], spec: 'hidden' },
    prompt: 'hidden', body: 'hidden', Spec: 'hidden'
  }), context);
  assert.equal(diagnostic.status, 502);
  assert.equal(diagnostic.contentType, 'application/json');
  assert.equal(diagnostic.code, 'litellm_error');
  assert.equal(diagnostic.message, 'Gateway unavailable');
  assert.equal(diagnostic.path, '/api/template');
  assert.equal(diagnostic.method, 'POST');
  assert.equal(diagnostic.clientRequestId, 'client-123');
  assert.equal(diagnostic.serverRequestId, 'server-456');
  assert.equal(diagnostic.clientTimeoutMs, 12000);
  assert.equal(diagnostic.attempt, 2);
  assert.ok(diagnostic.durationMs >= 0);
  assert.ok(Number.isFinite(Date.parse(diagnostic.time)));
  assert.equal(diagnostic.retryable, true);
  assert.deepEqual(diagnostic.owner, context.owner);
  assert.deepEqual(diagnostic.diagnostics.limits, [{ limitName: 'maxClasses', effectiveLimit: 42, limitHit: true }]);
  assert.doesNotMatch(api.serialize(diagnostic), /hidden|password|example\.invalid|token|prompt|stack|Spec/);
});

test('template conflicts keep only validated revision fingerprints and the write phase', () => {
  const expectedSpecHash = 'a'.repeat(64);
  const currentSpecHash = 'b'.repeat(64);
  const response = api.response(result({
    code: 'template_version_conflict',
    reason: 'publication_saved_spec_mismatch',
    diagnostics: { stage: 'publish', expectedSpecHash, currentSpecHash, spec: 'hidden-spec-marker' },
    template: { spec: 'hidden-spec-marker' }
  }, { status: 409 }), { ...context, method: 'POST', phase: 'publish' });
  assert.equal(response.code, 'template_version_conflict');
  assert.equal(response.phase, 'publish');
  assert.deepEqual(response.diagnostics, { stage: 'publish', expectedSpecHash, currentSpecHash });
  assert.equal(response.retryable, false);
  assert.doesNotMatch(api.serialize(response), /hidden-spec-marker/);
  assert.deepEqual(api.sanitize({ diagnostics: { expectedSpecHash: 'not-a-hash' } }).diagnostics, {});
});

test('HTML is inert plain text, strips attribute and script secrets, never infers source', () => {
  const diagnostic = api.response(result(undefined, {
    body: '<html><body><h1>502 Bad Gateway</h1><input value="secret"><script>secret</script></body></html>',
    contentType: 'text/html'
  }), context);
  assert.equal(diagnostic.responseFormat, 'html');
  assert.equal(diagnostic.contentType, 'text/html');
  assert.match(diagnostic.responseExcerpt, /<h1>502 Bad Gateway<\/h1>/);
  assert.doesNotMatch(diagnostic.responseExcerpt, /secret|value=|<script>/);
  assert.equal(diagnostic.code, 'http_error');
  assert.equal(diagnostic.message, 'Request failed');
});

test('validation detail identifiers, schema paths, operators and limits survive the safe projection', () => {
  const detail = {
    kind: 'semanticPlanRelationPredicateUnconfirmed', blockId: 'networks', comparisonBlockId: 'acls',
    sourceClass: 'Network', comparisonClass: 'ACL', targetClass: 'IpAddress',
    path: '$.blocks[0].relationPredicates[1]', sourcePath: ['Provider', 'Email'],
    comparisonPath: [{ sourceClass: 'Network', targetClass: 'ACL', domain: 'NetworkAcl', direction: 'source', Spec: { secret: 'hidden' } }],
    paths: ['$.operations[0].operator'], predicateIndex: 1, operator: 'unsupported',
    supportedOperators: ['equals', 'contains', { prompt: 'hidden' }],
    sourceFields: ['Code'], comparisonFields: ['Name'], availableDependencyIds: ['acls'],
    sourceAlias: 'internal_result_1', aliases: ['internal_result_1'],
    limit: { limitName: 'maxItems', effectiveLimit: 16, actualCount: 20, body: 'hidden' },
    maxItems: 16, actualItems: 20, rejectedFlow: { prompt: 'hidden' }, arbitrary: { code: 'hidden' },
    value: 'hidden', Spec: { prompt: 'hidden' }
  };
  const diagnostic = api.response(result({ errors: [detail] }), context);
  const safeDetail = diagnostic.errors[0];
  for (const key of ['comparisonBlockId', 'blockId', 'sourceClass', 'comparisonClass', 'path', 'sourcePath', 'paths', 'predicateIndex', 'operator', 'sourceFields', 'comparisonFields', 'availableDependencyIds', 'sourceAlias', 'aliases', 'maxItems', 'actualItems']) {
    assert.deepEqual(safeDetail[key], detail[key], key);
  }
  assert.deepEqual(safeDetail.supportedOperators, ['equals', 'contains']);
  assert.deepEqual(safeDetail.comparisonPath, [{ sourceClass: 'Network', targetClass: 'ACL', domain: 'NetworkAcl', direction: 'source' }]);
  assert.deepEqual(safeDetail.limit, { limitName: 'maxItems', effectiveLimit: 16, actualCount: 20 });
  assert.doesNotMatch(api.serialize(diagnostic), /hidden|rejectedFlow|arbitrary|Spec/);
  assert.deepEqual(api.sanitize(diagnostic), diagnostic);
  assert.deepEqual(JSON.parse(api.serialize(diagnostic)).errors, diagnostic.errors);
});

test('invalid JSON, empty, text, JSON body without parsed result and primitives remain distinct', () => {
  assert.equal(api.response(result(undefined, { body: '{bad' }), context).responseFormat, 'invalid_json');
  assert.equal(api.response(result(undefined, { body: '  ' }), context).responseFormat, 'empty');
  assert.equal(api.response(result(undefined, { body: 'Bad gateway', contentType: 'text/plain' }), context).responseFormat, 'text');
  assert.equal(api.response(result(undefined, { body: '{"code":"backend_error"}' }), context).code, 'backend_error');
  for (const body of ['null', '42', '"secret payload"', '["secret payload"]']) {
    const diagnostic = api.response(result(undefined, { body }), context);
    assert.equal(diagnostic.responseFormat, 'json');
    assert.doesNotMatch(diagnostic.responseExcerpt, /secret payload/);
  }
});

test('known secret and URL/query patterns are masked in messages and excerpts', () => {
  const samples = [
    'Authorization: Bearer topsecret', 'Cookie: session=topsecret', 'Set-Cookie: session=topsecret',
    'X-CSRF-Token=topsecret', 'api_key: topsecret', 'password=topsecret',
    'prompt: topsecret', 'Spec: topsecret', 'request body: topsecret', 'stack: topsecret',
    'prompt:\n  topsecret\n  more private text', 'request body: {\n  "value": "topsecret"\n}',
    'Bearer topsecret', 'Basic dG9wc2VjcmV0',
    'https://user:topsecret@example.invalid/api?password=topsecret#topsecret',
    '/api?value=topsecret', '//example.invalid?value=topsecret',
    'eyJhbGciOiJIUzI1NiJ9.eyJzZWNyZXQiOiJ0b3BzZWNyZXQifQ.signature',
    'sk-12345678901234567890', ['-----BEGIN', 'PRIVATE KEY-----\ntopsecret\n-----END', 'PRIVATE KEY-----'].join(' ')
  ];
  for (const sample of samples) {
    const diagnostic = api.response(result(undefined, { body: sample, contentType: 'text/plain' }), { ...context, blockName: sample });
    assert.doesNotMatch(api.serialize(diagnostic), /topsecret|dG9wc2VjcmV0|12345678901234567890|eyJhbGci|user:/, sample);
    assert.doesNotMatch(api.response(result({ message: sample }), context).message, /topsecret/, sample);
  }
});

test('paths discard credentials, fragments and queries, including concealed delimiters', () => {
  for (const path of ['//user:pass@host.invalid/api?q=secret#secret', '/api?q=secret', 'api#secret']) {
    assert.equal(api.response(result({}), { ...context, path }).path, '/api');
  }
  for (const path of ['/api%3fsecret', '/user%40secret', '/api%2fsecret', 'https://[invalid']) {
    assert.equal(api.response(result({}), { ...context, path }).path, '/');
  }
});

test('UTF-8 excerpt cap is byte based and does not split Unicode code points', () => {
  const diagnostic = api.response(result(undefined, { body: '\u{1f680}'.repeat(3000), contentType: 'text/plain' }), context);
  assert.equal(Buffer.byteLength(diagnostic.responseExcerpt), 4096);
  assert.equal(diagnostic.truncated, true);
  assert.doesNotMatch(diagnostic.responseExcerpt, /\ufffd/);
});

test('serialization stays valid JSON under 16 KiB and explicitly marks omitted detail', () => {
  const diagnostic = api.response(result({
    message: '\u{1f680}'.repeat(1000),
    errors: Array.from({ length: 16 }, () => ({ code: 'limit', message: '\u{1f680}'.repeat(1000), blockName: '\u{1f680}'.repeat(1000) })),
    diagnostics: { limits: Array.from({ length: 16 }, () => ({ message: 'x'.repeat(1000), limitName: 'maxBytes', effectiveLimit: 4096 })) }
  }), context);
  const copied = api.serialize(diagnostic);
  assert.ok(Buffer.byteLength(copied) <= 16384);
  const parsed = JSON.parse(copied);
  assert.equal(parsed.truncated, true);
  assert.equal(parsed.clientRequestId, context.requestId);
  assert.equal(parsed.serverRequestId, 'server-456');
  assert.deepEqual(parsed.owner, context.owner);
});

test('only backend resume evidence confirms checkpoint; no inference from retry, limits or context', () => {
  for (const payload of [
    {}, { retryable: true }, { diagnostics: { timeout: true, checkpointRetained: true } },
    { checkpoint: { confirmed: true, stage: 'roles' } },
    { resume: { stage: 'roles' } }, { resume: { resumeId: 'private-resume', stage: 'roles', expiresAt: 'invalid' } }
  ]) {
    assert.deepEqual(api.response(result(payload), { ...context, checkpoint: { confirmed: true } }).checkpoint, { confirmed: false, stage: '', expiresAt: null });
  }
  const diagnostic = api.response(result({ retryable: true, resume: { resumeId: 'private-resume', stage: 'roles', expiresAt: '2026-11-03T12:00:00Z' } }), context);
  assert.deepEqual(diagnostic.checkpoint, { confirmed: true, stage: 'roles', expiresAt: '2026-11-03T12:00:00.000Z' });
  assert.doesNotMatch(api.serialize(diagnostic), /private-resume|resumeId/);
});

test('exceptions classify client timeout, explicit cancel and network without upstream guesses', () => {
  for (const [error, code, retryable] of [
    [{ name: 'TimeoutError' }, 'request_timeout', true],
    [{ code: 'request_timeout' }, 'request_timeout', true],
    [{ name: 'AbortError' }, 'request_cancelled', false],
    [new TypeError('Failed to fetch https://user:secret@example.invalid'), 'network_error', true]
  ]) {
    const diagnostic = api.exception(error, context);
    assert.equal(diagnostic.code, code);
    assert.equal(diagnostic.retryable, retryable);
    assert.equal(diagnostic.status, null);
    assert.equal(diagnostic.responseFormat, 'none');
    assert.equal(diagnostic.checkpoint.confirmed, false);
    assert.doesNotMatch(api.serialize(diagnostic), /secret|nginx|litellm|upstream/i);
  }
  assert.equal(api.exception({ name: 'TimeoutError' }, { ...context, checkpoint: { confirmed: true, stage: 'roles' } }).checkpoint.confirmed, false);
});

test('existing diagnostics and clipboard serialization preserve request/owner identity without mutation', () => {
  const diagnostic = api.response(result({ code: 'backend_error', message: 'Unavailable' }), context);
  const original = structuredClone(diagnostic);
  const preserved = api.exception({ diagnostic }, { ...context, requestId: 'wrong-request', owner: { generation: 99 } });
  assert.deepEqual(preserved, diagnostic);
  assert.notEqual(preserved, diagnostic);
  assert.deepEqual(JSON.parse(api.serialize(preserved)), diagnostic);
  assert.deepEqual(api.sanitize(api.sanitize(diagnostic)), diagnostic);
  assert.deepEqual(diagnostic, original);
  assert.equal(api.sanitize({ ...diagnostic, Authorization: 'secret', owner: { ...context.owner, token: 'secret' } }).Authorization, undefined);
});

test('factory source runs in an isolated browser-like realm without module dependencies', () => {
  const embedded = vm.runInNewContext(`(${createUiRequestDiagnostics.toString()})()`, { TextEncoder, URL });
  const diagnostic = embedded.response(result({ code: 'backend_error' }), context);
  assert.equal(diagnostic.code, 'backend_error');
  assert.equal(diagnostic.path, '/api/template');
  assert.equal(JSON.parse(embedded.serialize(diagnostic)).clientRequestId, context.requestId);
});
