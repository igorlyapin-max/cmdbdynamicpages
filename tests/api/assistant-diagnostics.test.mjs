import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections?.(); }));
  return server.address().port;
}

function resp(value) {
  if (value === null) return '$-1\r\n';
  if (Array.isArray(value)) return `*${value.length}\r\n` + value.map(resp).join('');
  if (typeof value === 'number') return `:${value}\r\n`;
  return `$${Buffer.byteLength(String(value))}\r\n${value}\r\n`;
}

async function fixture(t, options = {}) {
  const strings = new Map();
  const indexes = new Map();
  const sorted = new Map();
  const writes = [];
  let unavailable = false;
  let hanging = false;
  const heldSockets = new Set();
  const redis = net.createServer((socket) => {
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length) {
        const first = buffer.indexOf('\r\n');
        if (first < 0) return;
        const count = Number(buffer.subarray(1, first));
        let offset = first + 2;
        const parts = [];
        for (let i = 0; i < count; i++) {
          const end = buffer.indexOf('\r\n', offset);
          if (end < 0) return;
          const length = Number(buffer.subarray(offset + 1, end));
          if (buffer.length < end + 2 + length + 2) return;
          parts.push(buffer.subarray(end + 2, end + 2 + length).toString());
          offset = end + 2 + length + 2;
        }
        buffer = buffer.subarray(offset);
        if (hanging && parts.some((part) => part.includes(':assistant-diagnostics:'))) { heldSockets.add(socket); continue; }
        if (unavailable && parts.some((part) => part.includes(':assistant-diagnostics:'))) { socket.write('-ERR unavailable\r\n'); continue; }
        const [op, ...args] = parts;
        let result = null;
        const read = (key) => { const entry = strings.get(key); return entry && entry.until > Date.now() ? entry.value : null; };
        if (op === 'PING') result = 'PONG';
        else if (op === 'GET') result = read(args[0]);
        else if (op === 'MGET' && args.length === 2 && args[0].includes(':cache-policy-v3:') &&
          args[1].includes(':cache-policy-revision:')) result = args.map(read);
        else if (op === 'MGET' && args.every((key) => key.includes(':model-catalog:v3:'))) result = args.map(read);
        else if (op === 'MGET' && args[0].includes(':snapshot-state:') &&
          args.slice(1).every((key) => key.includes(':snapshot:'))) result = args.map(read);
        else if (op === 'INCR' && args[0].includes(':model-catalog:v3:')) {
          result = Number(read(args[0]) || 0) + 1;
          strings.set(args[0], { value: String(result), until: Infinity });
        }
        else if (op === 'SET') { writes.push(parts); strings.set(args[0], { value: args[1], until: Date.now() + Number(args[3]) * 1000 }); result = 'OK'; }
        else if (op === 'DEL') result = Number(strings.delete(args[0]));
        else if (op === 'ZRANGE') result = [...(sorted.get(args[0]) || new Map()).keys()];
        else if (op === 'ZREMRANGEBYSCORE') {
          result = 0;
          for (const [key, deadline] of sorted.get(args[0]) || []) if (deadline <= Number(args[2])) { sorted.get(args[0]).delete(key); result++; }
        }
        else if (op === 'EVAL') {
          const n = Number(args[1]);
          const keys = args.slice(2, 2 + n);
          const argv = args.slice(2 + n);
          if (keys[0].includes(':source-v1:')) {
            if (options.sourceUnavailable?.()) socket.write('-ERR unavailable\r\n');
            else socket.write(resp(argv.length === 4 ? 'stored' : null));
            continue;
          }
          if (keys[0].includes(':model-catalog:v3:')) {
            const [mode, generation, value, ttl, fenceTtl] = argv;
            const published = read(keys[1]) || '0';
            const commit = mode === 'refresh' ? Number(generation) > Number(published) : generation === published && !read(keys[0]);
            if (commit) {
              strings.set(keys[0], { value, until: Date.now() + Number(ttl) * 1000 });
              if (mode === 'refresh') strings.set(keys[1], { value: generation, until: Date.now() + Number(fenceTtl) * 1000 });
            }
            socket.write(resp(commit ? 'OK' : 0));
            continue;
          }
          if (keys[0].includes(':runtime-result-generation:') && n === 2) {
            const value = read(keys[0]) || argv[0];
            strings.set(keys[0], { value, until: Infinity });
            socket.write(resp(value));
            continue;
          }
          if (keys[0].includes(':report-source-epoch:')) {
            const [action, cooldown, nonce] = argv;
            const refresh = action !== '0';
            const value = refresh ? `${Date.now()}:${nonce}` : read(keys[0]) || `0:${nonce}`;
            strings.set(keys[0], { value, until: Infinity });
            socket.write(resp([value, refresh ? 'refresh' : 'read', refresh ? Number(cooldown) : 0]));
            continue;
          }
          const index = (indexes.get(keys[0]) || []).filter((key) => read(key) !== null);
          indexes.set(keys[0], index);
          const total = () => index.reduce((sum, key) => sum + Buffer.byteLength(read(key) || ''), 0);
          const status = () => [index.length, total(), '0', read(keys[2]), read(keys[3]) || '0'];
          if (argv[0] === 'activate') {
            const capture = JSON.parse(argv[3]);
            strings.set(keys[2], { value: argv[3], until: capture.activeUntilMs });
            if (!sorted.has(keys[4])) sorted.set(keys[4], new Map());
            sorted.get(keys[4]).set(argv[2], capture.activeUntilMs);
            result = status();
          } else if (argv[0] === 'stop') {
            strings.delete(keys[2]); sorted.get(keys[4])?.delete(argv[2]); result = status();
          } else if (argv[0] === 'status') result = status();
          else if (argv[0] === 'save' || argv[0] === 'begin') {
            writes.push(parts);
            const doc = JSON.parse(argv[3]);
            const old = read(keys[5]);
            const control = JSON.parse(read(keys[2]) || 'null');
            let reason;
            if (String(doc.trace.storageEpoch) !== String(read(keys[3]) || '0')) reason = 'storage_epoch';
            else if (Number(argv[8]) <= Date.now()) reason = 'deadline';
            else if (argv[0] === 'begin' && (!control || control.captureGeneration !== doc.trace.captureGeneration)) reason = 'capture_inactive';
            else if (argv[0] === 'begin' && old) reason = 'already_registered';
            else if (argv[0] === 'save' && !old) reason = 'missing';
            if (reason) result = [0, 0, total(), 0, reason];
            else {
              strings.set(keys[5], { value: argv[3], until: strings.get(keys[5])?.until || Number(argv[8]) });
              if (!index.includes(keys[5])) index.push(keys[5]);
              result = [1, 0, total(), old ? 1 : 0, 'stored'];
            }
          } else if (argv[0] === 'list') result = [...index].reverse().map((key) => JSON.parse(read(key)).summary)
            .filter((item) => (!argv[2] || item.requestId === argv[2]) && (!argv[3] || item.templateCode === argv[3]))
            .slice(0, Number(argv[4])).map(JSON.stringify);
          else if (argv[0] === 'clear') {
            for (const key of index) strings.delete(key);
            indexes.delete(keys[0]);
            const epoch = String(Number(read(keys[3]) || 0) + 1);
            strings.set(keys[3], { value: epoch, until: Infinity }); result = [index.length, epoch];
          }
        } else throw new Error(`Unexpected mock Redis operation ${op}`);
        socket.write(resp(result));
      }
    });
  });
  const redisPort = options.redisPort ?? await listen(t, redis);
  const outgoing = [];
  const llm = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    outgoing.push(JSON.parse(body));
    if (options.llmDelay) await options.llmDelay();
    res.writeHead(options.llmStatus || 200, { 'content-type': 'application/json' });
    if (options.rawResponse !== undefined) return res.end(options.rawResponse);
    const completion = typeof options.completion === 'function' ? options.completion(outgoing.length) : options.completion;
    res.end(JSON.stringify(completion || { id: 'provider-test-id', choices: [{ message: { content: options.content ?? '{invalid provider JSON diagnostic-test-key admin-test-session' }, finish_reason: options.finishReason || 'stop' }], usage: { total_tokens: 42 } }));
  });
  const llmPort = await listen(t, llm);
  const runtime = { assistant: { llm: { enabled: true, model: 'test-model', baseUrl: `http://127.0.0.1:${llmPort}`, maxTokens: 4567 }, mcp: { enabled: true } } };
  const configCards = new Map(['Cst_QueryTool', 'Trace_QueryTool'].map((root) => [root, {
    _id: 1, Code: root, RootCode: root, Active: true, Description: `Settings for ${root}`, RuntimeConfigJson: JSON.stringify(runtime)
  }]));
  const configWrites = [];
  const upstream = http.createServer(async (req, res) => {
    const auth = req.headers['cmdbuild-authorization'];
    let data;
    let status = 200;
    let total;
    const path = new URL(req.url, 'http://mock').pathname;
    const configPath = /\/(Cst|Trace)_QueryToolConfig\/cards(\/1)?$/.exec(path);
    if (path.endsWith('/sessions/current')) {
      await options.sessionReadWait?.(auth);
      status = auth === 'expired-test-session' || options.sessionExpired?.(auth) ? 401 : 200;
      data = { username: 'test', rolePrivileges: { admin_classes_modify: auth !== 'reader-test-session' } };
    } else if (configPath) {
      const root = `${configPath[1]}_QueryTool`;
      const card = configCards.get(root);
      if (req.method === 'PUT' || req.method === 'POST') {
        let text = ''; for await (const chunk of req) text += chunk;
        const payload = JSON.parse(text);
        status = options.configWriteStatus?.(auth) ?? 200;
        if (status === 200) {
          configWrites.push({ root, method: req.method, payload });
          data = Object.assign(card, payload);
        }
      } else {
        const override = options.configRead?.(card);
        data = override?.data ?? [card];
        status = override?.status ?? 200;
        total = override?.total;
      }
    } else if (/\/(Cst|Trace)_QueryToolConfig$/.test(path)) data = { _can_read: auth !== 'denied-test-session' };
    else if (/\/(Cst|Trace)_QueryTemplate$/.test(path)) data = { _can_create: true, _can_read: true };
    else if (/\/(Cst|Trace)_QueryTemplate\/cards$/.test(path)) {
      await options.templateReadWait?.();
      status = options.templateReadStatus?.() ?? 200;
      data = options.templates || [];
    }
    else if (path.endsWith('/classes')) data = [{ name: 'Asset', description: 'Asset', _can_read: true, active: true }];
    else if (path.endsWith('/classes/Asset')) data = { name: 'Asset', description: 'Asset', _can_read: true, active: true };
    else if (path.endsWith('/classes/Asset/attributes') && options.assetAttributes) data = options.assetAttributes;
    else if (path.endsWith('/domains/Related') && options.domain) data = options.domain;
    else if (options.relation && path.endsWith('/domains/Related/relations/' + options.relation._id)) data = options.relation;
    else if (options.relation && path.endsWith('/classes/Asset/cards/' + options.relation._sourceId + '/relations')) data = [options.relation];
    else if (path.endsWith('/classes/Asset/cards')) {
      await options.assetReadWait?.();
      data = options.assetCards || [];
    }
    else if (path.includes('/classes/Asset/cards/')) data = options.assetCards?.find((card) => path.endsWith(`/cards/${card._id}`));
    else if (options.failingClass && path.endsWith(`/classes/${options.failingClass}/cards`)) { status = 400; data = { detail: options.upstreamFailure }; }
    else data = [];
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ success: status === 200, data, meta: { total: total ?? (Array.isArray(data) ? data.length : 1) } }));
  });
  const upstreamPort = await listen(t, upstream);
  const reserve = net.createServer();
  reserve.listen(0, '127.0.0.1');
  await once(reserve, 'listening');
  const port = reserve.address().port;
  await new Promise((resolve) => reserve.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  let logs = '';
  const child = spawn(process.execPath, ['scripts/dev-proxy-server.mjs'], { env: {
    ...process.env, NODE_ENV: 'test', PROXY_HOST: '127.0.0.1', PROXY_PORT: String(port),
    CMDBUILD_ORIGIN: `http://127.0.0.1:${upstreamPort}`, CMDBDYNAMIC_REDIS_ENABLED: 'true',
    CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: options.classAccess ? '1' : '0',
    CMDBDYNAMIC_REDIS_URL: `redis://127.0.0.1:${redisPort}`, CMDBDYNAMIC_REDIS_KEY_PREFIX: `diag-test-${port}`,
    CMDP_INPUT_MAX_COLLECTION_ITEMS: '5000', CMDP_INPUT_MAX_TOTAL_ITEMS: '50000',
    CMDBDYNAMICPAGES_CSRF_SECRET: 'diagnostic-test-csrf-secret', CMDP_LOG_TARGET: 'stdout', CMDP_LOG_LEVEL: options.logLevel || 'warn', CMDP_LOG_FORMAT: 'json',
    CMDP_DIAGNOSTIC_MODE: options.diagnosticMode || 'off',
    LITELLM_API_KEY: 'diagnostic-test-key', LITELLM_BASE_URL: `http://127.0.0.1:${llmPort}`,
    CMDP_LITELLM_ALLOWED_BASE_URLS: `http://127.0.0.1:${llmPort}`
  }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (value) => { logs += value; });
  child.stderr.on('data', (value) => { logs += value; });
  t.after(async () => { if (child.exitCode === null) { const done = once(child, 'exit'); child.kill('SIGTERM'); await done; } });
  const deadline = Date.now() + 10000;
  while (true) {
    try { if ((await fetch(origin + '/health/live')).ok) break; } catch { /* Isolated process startup. */ }
    assert.ok(Date.now() < deadline && child.exitCode === null, logs);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  async function request(path, { method = 'GET', body, rawBody, session = 'admin-test-session', csrf = true, requestOrigin = origin,
    headers: extraHeaders = {}, signal = AbortSignal.timeout(10000) } = {}) {
    const headers = { cookie: `CMDBuild-Authorization=${session}`, origin: requestOrigin, 'content-type': 'application/json' };
    if (typeof csrf === 'string') {
      headers['x-cmdbdynamicpages-csrf'] = csrf;
    } else if (method !== 'GET' && csrf) {
      const response = await fetch(origin + '/cmdbuild/custom-api/csrf', { headers });
      headers['x-cmdbdynamicpages-csrf'] = (await response.json()).token;
    }
    const response = await fetch(origin + '/cmdbuild/custom-api' + path, { method, headers: { ...headers, ...extraHeaders },
      ...(rawBody !== undefined ? { body: rawBody } : body === undefined ? {} : { body: JSON.stringify(body) }), signal });
    return { status: response.status, headers: response.headers, json: await response.json() };
  }
  return { origin, request, outgoing, writes, runtime, configCards, configWrites, logs: () => logs, unavailable: () => { unavailable = true; },
    hangDiagnostics: () => { hanging = true; }, releaseDiagnostics: () => { hanging = false; for (const socket of heldSockets) socket.destroy(); heldSockets.clear(); } };
}

test('diagnostic access validates current session, admin, config readability and CSRF', async (t) => {
  const f = await fixture(t);
  for (const [session, status] of [['expired-test-session', 401], ['reader-test-session', 403], ['denied-test-session', 403]]) {
    assert.equal((await f.request('/assistant/diagnostics/status', { session })).status, status);
  }
  assert.equal((await f.request('/assistant/diagnostics/capture', { method: 'POST', csrf: false, body: { mode: 'Verbose', confirmed: true } })).status, 403);
  assert.equal((await f.request('/assistant/diagnostics/capture', { method: 'POST', body: { mode: 'Verbose' } })).status, 400);
  const response = await f.request('/assistant/diagnostics/status');
  assert.equal(response.status, 200);
  assert.equal(response.json.status.mode, 'Off');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal((await f.request('/assistant/diagnostics/traces?limit=1000')).status, 400);
  assert.equal((await f.request('/assistant/diagnostics/status?root=../../bad')).status, 400);
  assert.equal((await f.request('/assistant/diagnostics/traces/not-a-uuid')).status, 400);
});

test('capture stores safe ingress, metadata excludes bodies, full spans/export retain redacted content', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.request('/assistant/diagnostics/capture', { method: 'POST', body: { mode: 'Verbose', confirmed: true, durationSec: 120 } })).status, 200);
  const response = await f.request('/assistant/object-flow/semantic-plan', { method: 'POST', body: {
    templateRef: { root: 'Cst_QueryTool', templateCode: '', baseSpecHash: '' },
    intent: { context: 'keep business prompt diagnostic-test-key admin-test-session', blocks: [{ id: 'block-1', name: 'Assets', description: 'Select all cards of class Asset. Expected result: all Asset cards.', expectedResult: 'Assets', uses: [] }] },
    editorDelta: { version: 1, spec: { version: 1, steps: [], result: { tables: [] } } }
  } });
  assert.ok(response.json.diagnostics?.assistantTrace?.traceId, JSON.stringify(response.json));
  const id = response.json.diagnostics.assistantTrace.traceId;
  const deadline = Date.now() + 3000;
  while (true) {
    const detail = await f.request(`/assistant/diagnostics/traces/${id}`);
    if (detail.status === 200 && detail.json.trace?.status !== 'in_progress') break;
    assert.ok(Date.now() < deadline, 'Final diagnostic snapshot was not persisted.');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const listed = await f.request('/assistant/diagnostics/traces');
  assert.equal(listed.json.traces.length, 1);
  const detail = await f.request(`/assistant/diagnostics/traces/${id}`);
  assert.equal(detail.status, 200);
  assert.ok(detail.json.trace.spans.length > 0);
  assert.ok(detail.json.trace.spans.every((span) => span.id && !('request' in span) && !('response' in span)));
  const ingress = detail.json.trace.spans.find((span) => span.kind === 'bff');
  const span = await f.request(`/assistant/diagnostics/traces/${id}/spans/${ingress.id}`);
  assert.ok(JSON.stringify(span.json).includes('keep business prompt'));
  const exported = await f.request(`/assistant/diagnostics/traces/${id}/export`);
  assert.match(exported.headers.get('content-disposition'), /attachment/);
  for (const secret of ['diagnostic-test-key', 'admin-test-session']) {
    assert.ok(!JSON.stringify(exported.json).includes(secret));
    assert.ok(!JSON.stringify(f.writes).includes(secret));
  }
  assert.ok(!f.logs().includes('keep business prompt'));
  assert.equal(response.status, 502, JSON.stringify(response.json));
  assert.equal(response.json.code, 'assistant_invalid_json', JSON.stringify(response.json));
  assert.equal(f.outgoing.length, 1, JSON.stringify(response.json));
  {
    assert.equal(f.outgoing[0].max_tokens, 4567);
    const llm = exported.json.trace.spans.find((item) => item.kind === 'litellm');
    assert.equal(llm.metadata.finish_reason, 'stop');
    assert.equal(llm.metadata.usage.total_tokens, 42);
    assert.equal(llm.metadata.limits.maxTokens.requested, 4567);
    assert.equal(llm.metadata.limits.maxTokens.effectiveLimit, 4567);
    assert.equal(llm.metadata.limits.timeoutMs.requested, 10000);
    assert.equal(llm.metadata.limits.timeoutMs.effectiveLimit, 10000);
    assert.equal(llm.metadata.limits.timeoutMs.absoluteCap, 300000);
    assert.equal(llm.metadata.responseFormat, 'json_object');
    assert.ok(llm.metadata.parseError);
    assert.equal(llm.metadata.parseError.reason, 'SyntaxError');
    assert.ok(llm.metadata.parseError.message);
    const ingressResponse = exported.json.trace.spans.find((item) => item.kind === 'bff').response;
    assert.equal(ingressResponse.value.code, 'assistant_invalid_json');
  }
  await f.request('/assistant/diagnostics/capture', { method: 'DELETE' });
  assert.equal((await f.request('/assistant/diagnostics/status')).json.status.mode, 'Off');
  assert.deepEqual((await f.request('/assistant/diagnostics/traces', { method: 'DELETE' })).json, { success: true });
  assert.deepEqual((await f.request('/assistant/diagnostics/traces')).json.traces, []);
});

test('Redis unavailable is 503 for operators but only an additive warning for Assistant', async (t) => {
  const f = await fixture(t);
  f.unavailable();
  assert.equal((await f.request('/assistant/diagnostics/status')).status, 503);
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const response = await f.request('/assistant/object-flow/semantic-plan', { method: 'POST', body: {
    templateRef: { root: 'Cst_QueryTool', templateCode: '', baseSpecHash: '' },
    intent: { blocks: [{ id: 'block-1', name: 'Assets', description: 'Select all cards of class Asset. Expected result: all Asset cards.', uses: [] }] },
    editorDelta: { version: 1, spec: { version: 1, steps: [], result: { tables: [] } } }
  } });
  assert.equal(response.status, 502, JSON.stringify(response.json));
  assert.equal(response.json.code, 'assistant_invalid_json');
  assert.equal(f.outgoing.length, 1, 'A diagnostic outage must not trip the runtime Redis circuit breaker.');
  assert.equal(response.json.diagnostics.assistantTrace.status, 'unavailable');
  assert.ok(response.json.diagnostics.assistantTrace.warning);
});

test('Basic capture applies to another user, excludes bodies and stops without deleting records', async (t) => {
  const f = await fixture(t);
  const body = {
    templateRef: { root: 'Cst_QueryTool', templateCode: '', baseSpecHash: '' },
    intent: { blocks: [{ id: 'block-1', name: 'Assets', description: 'Select all cards of class Asset.', uses: [] }] },
    editorDelta: { version: 1, spec: { version: 1, steps: [], result: { tables: [] } } }
  };
  const stopped = await f.request('/assistant/object-flow/semantic-plan', { method: 'POST', body });
  assert.equal(stopped.json.diagnostics?.assistantTrace, undefined);
  const activation = await f.request('/assistant/diagnostics/capture', { method: 'POST', body: { mode: 'Basic', confirmed: true, durationSec: 60 } });
  const deadline = activation.json.status.activeUntil;
  assert.equal((await f.request('/assistant/diagnostics/status')).json.status.activeUntil, deadline);
  const response = await f.request('/assistant/object-flow/semantic-plan', { method: 'POST', body, session: 'reader-test-session' });
  assert.equal(response.json.code, 'assistant_invalid_json');
  const id = response.json.diagnostics.assistantTrace.traceId;
  await new Promise((resolve) => setTimeout(resolve, 150));
  const trace = (await f.request(`/assistant/diagnostics/traces/${id}/export`)).json.trace;
  assert.equal(trace.mode, 'Basic');
  assert.ok(trace.spans.some((span) => span.kind === 'litellm'));
  for (const span of trace.spans) { assert.equal(span.request, undefined); assert.equal(span.response, undefined); }
  assert.equal(trace.spans.find((span) => span.kind === 'litellm').metadata.limits.maxTokens.requested, 4567);
  await f.request('/assistant/diagnostics/capture', { method: 'DELETE' });
  assert.equal((await f.request('/assistant/diagnostics/status')).json.status.mode, 'Off');
  assert.equal((await f.request('/assistant/diagnostics/traces')).json.traces.length, 1);
});

const semanticProbe = () => ({
  templateRef: { root: 'Cst_QueryTool', templateCode: '', baseSpecHash: '' },
  intent: { blocks: [{ id: 'block-1', name: 'Assets', description: 'Select all cards of class Asset.', uses: [] }] },
  editorDelta: { version: 1, spec: { version: 1, steps: [], result: { tables: [] } } }
});

test('JSON response format is explicit; instruction-only mode is saved and never selected implicitly', async (t) => {
  const f = await fixture(t);
  await f.request('/assistant/object-flow/semantic-plan', { method: 'POST', body: semanticProbe() });
  assert.deepEqual(f.outgoing[0].response_format, { type: 'json_object' });
  assert.equal(f.outgoing.length, 1);
  assert.equal((await f.request('/config', { method: 'PUT', body: { runtimeConfig: { assistant: { ...f.runtime.assistant,
    llm: { ...f.runtime.assistant.llm, responseFormat: 'prompt' } } } } })).status, 200);
  assert.equal((await f.request('/config')).json.config.runtimeConfig.assistant.llm.responseFormat, 'prompt');
  await f.request('/assistant/object-flow/semantic-plan', { method: 'POST', body: semanticProbe() });
  assert.equal(f.outgoing.length, 2);
  assert.equal(f.outgoing[1].response_format, undefined);
  const before = f.configWrites.length;
  assert.equal((await f.request('/config', { method: 'PUT', body: { runtimeConfig: { assistant: { llm: { responseFormat: 'auto' } } } } })).status, 422);
  assert.equal(f.configWrites.length, before);
});

test('unsupported JSON format has a distinct error and exactly one provider request', async (t) => {
  const f = await fixture(t, { llmStatus: 400, completion: { error: { param: 'response_format', message: 'response_format json_object is not supported' } } });
  const response = await f.request('/assistant/object-flow/semantic-plan', { method: 'POST', body: semanticProbe() });
  assert.equal(response.status, 502);
  assert.equal(response.json.code, 'assistant_response_format_unsupported');
  assert.equal(response.json.retryable, false);
  assert.equal(response.json.diagnostics.llm.upstreamStatus, 400);
  assert.equal(f.outgoing.length, 1);
});

test('text, empty content and token-limited output remain distinct failures without automatic retries', async (t) => {
  for (const [options, code] of [
    [{ content: '# Catalog summary' }, 'assistant_invalid_json'],
    [{ rawResponse: '{invalid response envelope' }, 'assistant_invalid_json'],
    [{ content: '' }, 'assistant_empty_response'],
    [{ content: '{"version":1}', finishReason: 'length' }, 'assistant_output_truncated']
  ]) {
    await t.test(code, async (t) => {
      const f = await fixture(t, options);
      const response = await f.request('/assistant/object-flow/semantic-plan', { method: 'POST', body: semanticProbe() });
      assert.equal(response.status, 502);
      assert.equal(response.json.code, code);
      assert.equal(response.json.diagnostics.llm.upstreamStatus, 200);
      assert.equal(response.json.semanticPlan, undefined);
      assert.equal(f.outgoing.length, 1);
    });
  }
});

test('manual invalid-JSON retry reuses the confirmed MCP checkpoint and completes a valid plan', async (t) => {
  const valid = { version: 1, blocks: [{ id: 'block-1', name: 'Assets', summary: 'Select Asset cards', resolvedEntities: ['Asset'],
    relationPaths: [], dependencies: [], expectedResult: 'Select all cards of class Asset.', resultContract: { outputKind: 'sourceCards', outputClass: 'Asset',
      dependencyPaths: [], relationPredicates: [], attributePredicates: [], referencePathPredicates: [] }, warnings: [] }], warnings: [], explanation: 'Asset cards' };
  const f = await fixture(t, { completion: (attempt) => ({ choices: [{ finish_reason: 'stop', message: { content: attempt === 1 ? '# Not a plan' : JSON.stringify(valid) } }] }) });
  const body = semanticProbe();
  const context = await f.request('/assistant/object-flow/semantic-plan', { method: 'POST', body: { ...body, stage: 'context' } });
  assert.equal(context.status, 202, JSON.stringify(context.json));
  const resumeId = context.json.checkpoint.resumeId;
  assert.ok(resumeId);
  const failed = await f.request('/assistant/object-flow/semantic-plan', { method: 'POST', body: { ...body, stage: 'plan', resumeId } });
  assert.equal(failed.json.code, 'assistant_invalid_json');
  assert.equal(failed.json.retryable, true);
  assert.equal(failed.json.resume.resumeId, resumeId);
  assert.equal(f.outgoing.length, 1);
  const retried = await f.request('/assistant/object-flow/semantic-plan', { method: 'POST', body: { ...body, stage: 'plan', resumeId } });
  assert.equal(retried.status, 200, JSON.stringify(retried.json));
  assert.equal(retried.json.semanticPlan.blocks[0].resultContract.outputClass, 'Asset');
  assert.equal(retried.json.diagnostics.resume.mcpContextReused, true);
  assert.equal(f.outgoing.length, 2);
});

async function waitUntil(check, message) {
  const deadline = Date.now() + 3000;
  while (!await check()) { assert.ok(Date.now() < deadline, message); await new Promise((resolve) => setTimeout(resolve, 25)); }
}

async function exportFinishedTrace(f, response, mode, root = 'Trace_QueryTool') {
  const ref = response.json.diagnostics?.assistantTrace;
  assert.equal(ref?.mode, mode, JSON.stringify(response.json));
  assert.ok(ref.traceId);
  const status = response.status >= 400 ? 'error' : 'completed';
  assert.equal(ref.status, status);
  let trace;
  await waitUntil(async () => {
    trace = (await f.request(`/assistant/diagnostics/traces/${ref.traceId}/export?root=${root}`)).json.trace;
    return trace?.status === status;
  }, 'Final diagnostic snapshot was not persisted in the expected root.');
  assert.equal(trace.requestId, ref.requestId);
  assert.equal(trace.statusCode, response.status);
  return trace;
}

test('capture explains HTTP 200 cache bypass on initial run and page load, with names only in Verbose', async (t) => {
  const templates = ['Regular', 'Paged'].map((code, i) => ({
    _id: i + 1, Code: code, Active: true, SpecJson: JSON.stringify({
      version: 1, cache: { scopeMode: 'visibilityHash' },
      steps: [{ type: 'selectCards', className: 'Asset', as: 'items' }],
      result: { tables: [{ name: 'items', columns: ['ModelName'],
        ...(i ? { presentation: { largeTable: { mode: 'all' } } } : {}) }] }
    })
  }));
  const f = await fixture(t, { templates, classAccess: true,
    assetAttributes: [{ name: 'ModelName', active: true, type: 'string' }],
    assetCards: [{ _id: 7, ModelName: 'PrivateModelValue' }] });
  const query = new URLSearchParams({ cmdpTable: JSON.stringify({ op: 'rows', table: 'items', limit: 10 }) });
  for (const mode of ['Basic', 'Verbose']) {
    const control = await f.request('/assistant/diagnostics/capture', {
      method: 'POST', body: { mode, confirmed: true, durationSec: 60 }
    });
    assert.equal(control.status, 200);
    for (const url of ['/templates/Regular/run?json=1', '/templates/Paged/table-page?' + query]) {
      const id = randomUUID();
      const reply = await f.request(url, { headers: { 'X-Request-ID': id } });
      assert.equal(reply.status, 200, JSON.stringify(reply.json));
      assert.equal((reply.json.cache || reply.json.pageCache).accessIssue.field, 'ModelName');
      let summary;
      await waitUntil(async () => {
        const list = await f.request('/assistant/diagnostics/traces?requestId=' + id);
        summary = list.json.traces[0];
        return Boolean(summary);
      }, 'Expected standalone report access evidence');
      assert.equal(summary.action, reply.json.cache ? 'report-cache.access' : 'report-page.rows');
      const detail = await f.request('/assistant/diagnostics/traces/' + summary.id + '/export');
      const meta = detail.json.trace.spans[0].metadata;
      assert.equal(meta.httpRequestId, id);
      assert.equal(meta.outcome, 'completed');
      assert.equal(meta.classAccess.mode, 'visibilityHash');
      assert.equal(meta.classAccess.reason, 'metadata_permission_unconfirmed');
      assert.deepEqual(meta.classAccess.dependencies, { classes: 1, fields: 1, domains: 0 });
      assert.deepEqual(meta.classAccess.accessIssue, { kind: 'attribute', issue: 'missing_read',
        ...(mode === 'Verbose' ? { mode: 'visibilityHash', className: 'Asset', field: 'ModelName' } : {}) });
      const state = meta.resultCache || meta.pageCache;
      assert.equal(state.status, 'bypass');
      assert.equal(state.sourceStatus, 'bypass');
      assert.doesNotMatch(JSON.stringify(detail.json.trace), /PrivateModelValue|admin-test-session/);
      if (mode === 'Basic') assert.doesNotMatch(JSON.stringify(detail.json.trace), /ModelName|Asset/);
    }
  }
});

test('domain sample capture counts successful checks in Basic and adds only names and time in Verbose', async (t) => {
  const relation = { _id: 612345671, _domain: 'Related', _sourceType: 'Asset', _sourceId: 612345672,
    _destinationType: 'Asset', _destinationId: 612345673, _direction: 'direct', _destinationCode: 'PrivateCode' };
  const spec = {
    version: 1, cache: { scopeMode: 'permissionOnly' },
    steps: [{ type: 'selectCards', className: 'Asset', as: 'items' },
      { type: 'expandRelations', as: 'linked', from: 'items', domain: 'Related',
        direction: 'direct', targetClass: 'Asset', fetchRelated: false }],
    result: { tables: [{ name: 'linked', columns: ['Code'] }] }
  };
  const f = await fixture(t, { classAccess: true, relation,
    domain: { name: 'Related', active: true, source: 'Asset', destination: 'Asset' },
    templates: [{ _id: 1, Code: 'SampleTrace', Active: true, SpecJson: JSON.stringify(spec) }],
    assetCards: [{ _id: relation._sourceId, Code: 'driver' }],
    assetAttributes: ['Code', 'Description'].map((name) => ({ name, active: true, type: 'string', _can_read: true })) });
  for (const [mode, cold] of [['Basic', true], ['Basic', false], ['Verbose', false]]) {
    const control = await f.request('/assistant/diagnostics/capture', {
      method: 'POST', body: { mode, confirmed: true, durationSec: 60 }
    });
    assert.equal(control.status, 200);
    const id = randomUUID();
    const result = await f.request('/templates/SampleTrace/run?json=1&noCache=1', { headers: { 'X-Request-ID': id } });
    assert.equal(result.status, 200, JSON.stringify(result.json));
    assert.deepEqual(result.json.tables[0].rows, [{ Code: 'PrivateCode' }]);
    let summary;
    await waitUntil(async () => {
      summary = (await f.request('/assistant/diagnostics/traces?requestId=' + id)).json.traces[0];
      return Boolean(summary);
    }, 'Expected standalone domain sample evidence');
    const { trace } = (await f.request('/assistant/diagnostics/traces/' + summary.id + '/export')).json;
    const { classAccess, cacheDecisions } = trace.spans[0].metadata;
    assert.equal(classAccess.mode, 'permissionOnly');
    assert.equal(cacheDecisions.domainSampleMisses, Number(cold));
    if (cold) {
      assert.equal(cacheDecisions.domainSamplesLearned, 1);
      assert.equal(classAccess.accessIssue.issue, 'domain_sample_missing');
    } else {
      assert.ok(cacheDecisions.domainChecks > 0);
      assert.equal(cacheDecisions.domainConfirmed, cacheDecisions.domainChecks);
    }
    if (mode === 'Verbose') {
      assert.deepEqual(classAccess.confirmedDomains, ['Related']);
      assert.ok(Number.isSafeInteger(cacheDecisions.domainCheckMs));
    } else {
      assert.equal(cacheDecisions.domainCheckMs, undefined);
      assert.doesNotMatch(JSON.stringify(trace), /Related|Asset/);
    }
    assert.doesNotMatch(JSON.stringify(trace), /61234567[123]|PrivateCode|admin-test-session/);
  }
});

test('page capture distinguishes a disabled endpoint from a denied domain without exposing names in Basic', async (t) => {
  const domain = { name: 'Related', active: true, _can_read: true, source: 'Asset', destination: 'Asset',
    disabledDestinationDescendants: ['Asset'] };
  const spec = {
    version: 1, cache: { scopeMode: 'permissionOnly' },
    steps: [{ type: 'selectCards', className: 'Asset', as: 'items' },
      { type: 'expandRelations', as: 'linked', from: 'items', domain: 'Related', direction: 'direct', targetClass: 'Asset' }],
    result: { tables: [{ name: 'linked', columns: ['Code'], presentation: { largeTable: { mode: 'all' } } }] }
  };
  const f = await fixture(t, { classAccess: true, domain,
    templates: [{ _id: 1, Code: 'Network', Active: true, SpecJson: JSON.stringify(spec) }],
    assetAttributes: [{ name: 'Code', active: true, type: 'string' }] });
  const query = new URLSearchParams({ cmdpTable: JSON.stringify({ op: 'rows', table: 'linked', limit: 10 }) });
  for (const [mode, allowed] of [['Basic', true], ['Verbose', true], ['Verbose', false]]) {
    domain._can_read = allowed;
    const control = await f.request('/assistant/diagnostics/capture', {
      method: 'POST', body: { mode, confirmed: true, durationSec: 60 }
    });
    assert.equal(control.status, 200);
    const id = randomUUID();
    const reply = await f.request('/templates/Network/table-page?' + query, { headers: { 'X-Request-ID': id } });
    assert.equal(reply.status, allowed ? 422 : 403, JSON.stringify(reply.json));
    if (allowed) assert.equal(reply.json.diagnostics.classAccess.accessIssue.domain, 'Related');
    else assert.equal(reply.json.diagnostics, undefined);
    let summary;
    await waitUntil(async () => {
      const list = await f.request('/assistant/diagnostics/traces?requestId=' + id);
      summary = list.json.traces[0];
      return Boolean(summary);
    }, 'Expected standalone domain evidence');
    const detail = await f.request('/assistant/diagnostics/traces/' + summary.id + '/export');
    const meta = detail.json.trace.spans[0].metadata;
    assert.equal(meta.classAccess.reason, allowed ? 'domain_endpoints_unconfirmed' : 'access_denied');
    const issue = meta.classAccess.accessIssue;
    assert.equal(issue.issue, allowed ? 'domain_endpoint_disabled' : 'domain_access_denied');
    if (mode === 'Verbose' && allowed) {
      assert.equal(issue.domain, 'Related');
      assert.equal(issue.sourceClass, 'Asset');
      assert.equal(issue.targetClass, 'Asset');
      assert.equal(issue.side, 'destination');
      assert.equal(issue.stepAlias, 'linked');
    } else assert.doesNotMatch(JSON.stringify(meta), /Related|Asset|linked/);
  }
});

function keyedReportSpec(cardCode, parameter) {
  return {
    version: 1, params: { chosen: { type: 'string', default: cardCode }, note: { type: 'string', default: parameter } },
    steps: [{ type: 'selectCards', className: 'Asset', as: 'assets',
      filters: [{ path: 'Code', op: 'equals', valueParam: 'chosen' }] }],
    result: { tables: [{ name: 'assets', columns: ['Code'], presentation: { largeTable: {
      mode: 'key', groupKeys: ['Code'], selector: { kind: 'class', source: 'Asset', idField: 'Code', labelField: 'Description', matchField: 'Code', parameter: 'chosen' }
    } } }] }
  };
}

async function openViewer(f, root, templateCode, session, requestId) {
  const supplied = randomUUID();
  const response = await fetch(f.origin + '/cmdbuild/dynamicpages/ui/run/' + templateCode + '?root=' + root + '&note=PrivateOpenNote', {
    headers: { 'X-CMDP-Open-ID': supplied, ...(requestId ? { 'X-Request-ID': requestId } : {}),
      ...(session ? { cookie: 'CMDBuild-Authorization=' + session } : {}) }
  });
  assert.equal(response.status, 200);
  const { openId, openRoute } = JSON.parse((await response.text()).match(/window\.CMDP_BOOT=(.*?);<\/script>/)[1]);
  assert.match(openId, /^[a-f0-9-]{36}$/);
  assert.notEqual(openId, supplied);
  assert.equal(openRoute, session ? 'session' : 'anonymous');
  if (requestId) assert.equal(response.headers.get('x-request-id'), requestId);
  return { openId, httpRequestId: response.headers.get('x-cmdp-report-request-id') || response.headers.get('x-request-id') };
}

test('report open capture links authenticated shell, run, options, rows and dependents without refresh or payloads', async (t) => {
  const root = 'Trace_QueryTool', code = 'OpenDiagnostics', session = 'reader-test-session';
  const f = await fixture(t, {
    templates: [{ _id: 1, Code: code, Active: true, SpecJson: JSON.stringify(keyedReportSpec('PrivateOpenCode', 'PrivateOpenNote')) }],
    assetCards: [{ _id: 91825641, Code: 'PrivateOpenCode', Description: 'PrivateOpenDescription' }],
    assetAttributes: ['Code', 'Description'].map((name) => ({ name, type: 'string', active: true, _can_read: true }))
  });
  const list = async (id) => (await f.request('/assistant/diagnostics/traces?root=' + root + '&requestId=' + id)).json.traces;
  const off = await openViewer(f, root, code, session);
  for (const mode of ['Basic', 'Verbose']) {
    assert.equal((await f.request('/assistant/diagnostics/capture?root=' + root, {
      method: 'POST', body: { mode, confirmed: true, durationSec: 60 }
    })).status, 200);
    const clientId = mode === 'Verbose' ? 'request-42' : undefined;
    const { openId, httpRequestId } = await openViewer(f, root, code, session, clientId);
    const ids = { shell: httpRequestId };
    const load = async (phase, args = {}) => {
      const path = phase === 'run' || phase === 'dependents' ? 'run' : 'table-page';
      const query = new URLSearchParams({ root, cmdpTableShell: '1', note: 'PrivateOpenNote' });
      if (phase !== 'run') query.set('cmdpTable', JSON.stringify({ op: phase, table: 'assets', ...args }));
      const reply = await f.request('/templates/' + code + '/' + path + '?' + query, {
        session, headers: { 'X-CMDP-Open-ID': openId, 'X-Request-ID': clientId || randomUUID() }
      });
      assert.equal(reply.status, 200, JSON.stringify(reply.json));
      assert.equal(reply.headers.get('x-cmdp-refresh-captured'), null);
      assert.equal(reply.headers.get('x-cmdp-open-captured'), null);
      if (clientId) assert.equal(reply.headers.get('x-request-id'), clientId);
      ids[phase] = reply.headers.get('x-cmdp-report-request-id') || reply.headers.get('x-request-id');
      return reply.json;
    };
    await load('run');
    const options = await load('options');
    const page = await load('rows', { key: options.items[0].key });
    assert.equal(page.table.rows[0].Code, 'PrivateOpenCode');
    await load('dependents', { changed: ['assets'], selections: [] });
    for (const id of Object.values(ids)) assert.match(id, /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/);
    assert.equal(new Set([openId, ...Object.values(ids)]).size, 6);
    let records;
    await waitUntil(async () => (records = await list(openId)).length >= 5, 'Opening stages were not captured');
    assert.deepEqual(records.map(({ action }) => action).sort(), Object.keys(ids).map((stage) => 'report-open.' + stage).sort());
    for (const record of records) {
      const { trace } = (await f.request('/assistant/diagnostics/traces/' + record.id + '/export?root=' + root)).json;
      assert.equal(trace.requestId, openId);
      assert.equal(trace.mode, mode);
      assert.equal(trace.templateCode, code);
      const [{ metadata, request, response }] = trace.spans;
      assert.equal(trace.action, 'report-open.' + metadata.phase);
      assert.equal(metadata.httpRequestId, ids[metadata.phase]);
      assert.equal(metadata.outcome, 'completed');
      assert.equal(request, undefined);
      assert.equal(response, undefined);
      if (metadata.phase === 'shell') {
        assert.equal(metadata.route, 'session');
        assert.equal(trace.status, 'completed');
        assert.equal(trace.statusCode, 200);
        assert.equal(trace.spans[0].statusCode, 200);
        assert.equal(metadata.statusCode, 200);
        assert.ok(trace.spans[0].durationMs >= 0);
      }
      if (metadata.phase === 'run') {
        assert.equal(metadata.tableViewKind, 'dynamic');
        assert.equal(metadata.openReason, 'normal');
      }
      if (metadata.phase === 'rows') assert.equal(Boolean(metadata.execution), mode === 'Verbose');
    }
    assert.deepEqual(await list(ids.rows), []);
    assert.deepEqual(await list(off.openId), []);
    assert.doesNotMatch(JSON.stringify(f.writes), /PrivateOpen|91825641|reader-test-session|request-42/);
  }
});

test('report open capture links only safe discard receipts to a validated shell and run', async (t) => {
  const root = 'Trace_QueryTool', code = 'RestoreDiagnostics', session = 'reader-test-session';
  let expired = false, onSessionRead;
  const f = await fixture(t, {
    logLevel: 'info', diagnosticMode: 'Verbose', sessionExpired: (token) => expired && token === session,
    sessionReadWait: (token) => token === session && onSessionRead?.(),
    templates: [{ _id: 1, Code: code, Active: true, SpecJson: JSON.stringify(keyedReportSpec('PrivateOpenCard', 'PrivateOpenNote')) }]
  });
  const control = (mode, scope = root) => f.request('/assistant/diagnostics/capture?root=' + scope,
    mode ? { method: 'POST', body: { mode, confirmed: true, durationSec: 60 } } : { method: 'DELETE' });
  const list = async (id) => (await f.request('/assistant/diagnostics/traces?root=' + root + '&requestId=' + id)).json.traces;
  const run = (openId, reason = 'discard') => f.request('/templates/' + code + '/run?root=' + root +
    '&cmdpTableShell=1&note=PrivateOpenNote', { session, headers: { 'X-CMDP-Open-ID': openId,
      'X-CMDP-Open-Reason': reason, 'X-Request-ID': 'proxy-request-42' } });
  const receipt = (openId, body, options = {}, scope = root, template = code) =>
    f.request('/templates/' + template + '/open-diagnostics?root=' + scope + '&note=PrivateOpenNote', {
      method: 'POST', session, headers: { 'X-CMDP-Open-ID': openId, referer: f.origin + '/?note=PrivateOpenNote' }, body, ...options
    });
  const off = await openViewer(f, root, code, session);
  assert.equal((await run(off.openId)).headers.get('x-cmdp-open-captured'), null);
  assert.equal((await control('Basic', 'Cst_QueryTool')).status, 200);
  let last;
  for (const [mode, outcome, count, reasons] of [
    ['Basic', 'restored', 2, []], ['Verbose', 'partial', 1, ['selection', 'page', 'table', 'diagram', 'model']],
    ['Basic', 'skipped', 0, ['storage', 'missing', 'context', 'invalid']], ['Verbose', 'failed', 0, ['access', 'request', 'interrupted']]
  ]) {
    assert.equal((await control(mode)).status, 200);
    const { openId } = await openViewer(f, root, code, session);
    const reply = await run(openId);
    assert.equal(reply.status, 200, JSON.stringify(reply.json));
    assert.equal(reply.headers.get('x-cmdp-open-captured'), '1');
    assert.equal(reply.headers.get('x-cmdp-refresh-captured'), null);
    assert.equal(reply.headers.get('x-request-id'), 'proxy-request-42');
    const httpRequestId = reply.headers.get('x-cmdp-report-request-id');
    assert.match(httpRequestId, /^[a-f0-9-]{36}$/);
    const body = { outcome, count, reasons, httpRequestId };
    const accepted = await receipt(openId, { ...body, reasons: reasons.concat(reasons) });
    assert.equal(accepted.status, 202);
    assert.equal(accepted.json.accepted, true);
    let records;
    await waitUntil(async () => (records = await list(openId)).length >= 3, 'Missing restore receipt');
    assert.deepEqual(records.map(({ action }) => action).sort(), ['report-open.browser', 'report-open.run', 'report-open.shell']);
    for (const { action, id } of records.filter(({ action }) => action !== 'report-open.shell')) {
      const { trace } = (await f.request('/assistant/diagnostics/traces/' + id + '/export?root=' + root)).json;
      assert.equal(trace.mode, mode);
      const [span] = trace.spans;
      assert.equal(span.metadata.httpRequestId, httpRequestId);
      assert.equal(span.metadata.openReason, 'discard');
      if (action === 'report-open.browser') {
        assert.equal(span.kind, 'browser');
        assert.equal(trace.status, outcome === 'failed' ? 'error' : 'completed');
        assert.deepEqual(span.metadata, { phase: 'browser', openReason: 'discard', ...body });
      }
    }
    const log = f.logs().split('\n').filter((line) => line.includes(openId)).map((line) => JSON.parse(line))
      .find((event) => event.event === 'http.request.finish' && event.path.endsWith('/open-diagnostics'));
    assert.equal(log.reportOpenReason, 'discard');
    assert.equal(log.reportRestoreRunRequestId, httpRequestId);
    assert.equal(log.reportRestoreOutcome, outcome);
    assert.equal(log.reportRestoreCount, count);
    assert.deepEqual(log.reportRestoreReasons, reasons);
    last = { openId, body };
  }
  const { openId, body } = last;
  assert.equal((await receipt(openId, body, { csrf: false })).status, 403);
  assert.equal((await receipt(openId, body, { session: '', csrf: false })).status, 401);
  const csrf = await f.request('/csrf', { session });
  expired = true;
  assert.equal((await receipt(openId, body, { csrf: csrf.json.token })).status, 401);
  assert.equal((await run(openId)).headers.get('x-cmdp-open-captured'), null);
  expired = false;
  assert.equal((await receipt('bad-id', body)).json.code, 'open_diagnostic_invalid_id');
  for (const scope of ['', 'Bad-Root', root + '&root=' + root]) {
    const invalid = await receipt(openId, body, {}, scope);
    assert.equal(invalid.status, 400);
    assert.equal(invalid.json.code, 'open_diagnostic_invalid_root');
    assert.equal((await receipt(openId, body, { csrf: false }, scope)).status, 403);
    assert.equal((await receipt(openId, body, { session: '', csrf: false }, scope)).status, 401);
  }
  for (const extra of [{ outcome: 'wrong' }, { count: -1 }, { count: 1.5 }, { count: '2' }, { reasons: 'storage' },
    { reasons: ['PrivateOpenDetail'] }, { value: 'PrivateOpenValue' }, { httpRequestId: 'PrivateOpenId' }]) {
    assert.equal((await receipt(openId, { ...body, ...extra })).status, 400);
  }
  const normal = await run(openId, 'PrivateOpenReason');
  assert.equal(normal.headers.get('x-cmdp-open-captured'), null);
  for (const ignored of [await receipt(openId, { ...body, httpRequestId: normal.headers.get('x-cmdp-report-request-id') }),
    await receipt(openId, body, { session: 'admin-test-session' }), await receipt(openId, body, {}, 'Cst_QueryTool'),
    await receipt(openId, body, {}, root, 'Other'), await receipt(off.openId, body)]) {
    assert.equal(ignored.status, 202);
    assert.equal(ignored.json.accepted, false);
  }
  // Stop between parent lookup and the final CMDBuild session confirmation.
  onSessionRead = () => control(null);
  assert.equal((await receipt(openId, body, { csrf: csrf.json.token })).json.accepted, false);
  onSessionRead = undefined;
  assert.equal((await control('Basic')).status, 200);
  assert.equal((await receipt(openId, body)).json.accepted, false);
  assert.equal((await control(null)).status, 200);
  assert.equal((await receipt(openId, body)).json.accepted, false);
  assert.equal((await run(openId)).headers.get('x-cmdp-open-captured'), null);
  assert.equal(f.logs().split('\n').filter((line) => line.includes(openId) && line.includes('reportRestoreOutcome')).length, 1);
  assert.doesNotMatch(JSON.stringify(f.writes), /PrivateOpen|test-session|proxy-request-42/);
  assert.doesNotMatch(f.logs(), /PrivateOpen|reader-test-session/);
});

test('report open capture keeps both discard attempts on 502 then 200 with the same X-Request-ID', async (t) => {
  const root = 'Trace_QueryTool', code = 'DiscardRetry', session = 'reader-test-session';
  const requestId = randomUUID();
  let unavailable = true;
  // Optional dedicated, ephemeral Redis on loopback; never use the stand's default port.
  const redisPort = process.env.CMDP_DIAGNOSTICS_REDIS_TEST_PORT;
  if (redisPort !== undefined) assert.ok(/^\d+$/.test(redisPort) && Number(redisPort) > 1023 && Number(redisPort) <= 65535 && Number(redisPort) !== 6379);
  const f = await fixture(t, {
    redisPort, logLevel: 'info', templateReadStatus: () => unavailable ? 400 : 200,
    templates: [{ _id: 1, Code: code, Active: true, SpecJson: JSON.stringify(keyedReportSpec('Example', 'Note')) }]
  });
  assert.equal((await f.request('/assistant/diagnostics/capture?root=' + root, {
    method: 'POST', body: { mode: 'Basic', confirmed: true, durationSec: 60 }
  })).status, 200);
  const { openId } = await openViewer(f, root, code, session);
  const run = () => f.request('/templates/' + code + '/run?root=' + root + '&cmdpTableShell=1', {
    session, headers: { 'X-CMDP-Open-ID': openId, 'X-CMDP-Open-Reason': 'discard', 'X-Request-ID': requestId }
  });
  const first = await run();
  unavailable = false;
  const second = await run();
  assert.deepEqual([first.status, second.status], [502, 200]);
  const ids = [first, second].map(({ headers }) => {
    assert.equal(headers.get('x-request-id'), requestId);
    assert.equal(headers.get('x-cmdp-open-captured'), '1');
    const id = headers.get('x-cmdp-report-request-id');
    assert.match(id, /^[a-f0-9-]{36}$/);
    return id;
  });
  assert.equal(new Set([requestId, openId, ...ids]).size, 4);
  const receipt = await f.request('/templates/' + code + '/open-diagnostics?root=' + root, {
    method: 'POST', session, headers: { 'X-CMDP-Open-ID': openId },
    body: { outcome: 'restored', count: 1, reasons: [], httpRequestId: ids[1] }
  });
  assert.equal(receipt.status, 202);
  assert.equal(receipt.json.accepted, true);
  let traces;
  await waitUntil(async () => {
    const list = await f.request('/assistant/diagnostics/traces?root=' + root + '&requestId=' + openId);
    traces = list.json.traces;
    return traces.length >= 4;
  }, 'Expected shell, both run attempts and browser receipt');
  const runs = traces.filter(({ action }) => action === 'report-open.run');
  assert.equal(runs.length, 2);
  for (const [index, statusCode] of [502, 200].entries()) {
    const run = runs.find((trace) => trace.statusCode === statusCode);
    assert.equal(run.status, index ? 'completed' : 'error');
    const detail = await f.request('/assistant/diagnostics/traces/' + run.id + '?root=' + root);
    assert.equal(detail.json.trace.spans[0].metadata.httpRequestId, ids[index]);
  }
  const browser = traces.find(({ action }) => action === 'report-open.browser');
  const detail = await f.request('/assistant/diagnostics/traces/' + browser.id + '?root=' + root);
  assert.equal(detail.json.trace.spans[0].metadata.httpRequestId, ids[1]);
  const logs = f.logs().split('\n').filter((line) => line.includes(openId)).map((line) => JSON.parse(line))
    .filter((event) => event.event === 'http.request.finish' && event.requestId === requestId);
  assert.deepEqual(logs.map((event) => event.reportRequestId), ids);
});

test('report open capture records an interrupted shell only after the session is validated', async (t) => {
  const root = 'Trace_QueryTool', session = 'reader-test-session', id = randomUUID();
  let release, aborted, reading = false;
  const paused = new Promise((resolve) => { release = resolve; });
  const f = await fixture(t, { sessionReadWait: (auth) => {
    if (auth === session) { reading = true; return paused; }
  } });
  assert.equal((await f.request('/assistant/diagnostics/capture?root=' + root, {
    method: 'POST', body: { mode: 'Basic', confirmed: true, durationSec: 60 }
  })).status, 200);
  const list = async () => (await f.request('/assistant/diagnostics/traces?root=' + root)).json.traces;
  const url = f.origin + '/cmdbuild/dynamicpages/ui/run/Interrupted?root=' + root;
  const expired = await fetch(url, { headers: { cookie: 'CMDBuild-Authorization=expired-test-session' } });
  assert.equal(expired.status, 401);
  const client = new AbortController();
  const pending = fetch(url, { signal: client.signal, headers: { cookie: 'CMDBuild-Authorization=' + session, 'X-Request-ID': id } });
  try {
    await waitUntil(() => reading, 'Session read not started');
    client.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    await waitUntil(() => {
      aborted = f.logs().split('\n').find((line) => line.includes('http.request.aborted') && line.includes(id));
      return Boolean(aborted);
    }, 'Shell connection was not closed');
    assert.deepEqual(await list(), []);
  } finally { release(); }
  let entries;
  await waitUntil(async () => (entries = await list()).length, 'Missing interrupted shell');
  assert.equal(entries.length, 1);
  const { trace } = (await f.request('/assistant/diagnostics/traces/' + entries[0].id + '/export?root=' + root)).json;
  assert.equal(trace.action, 'report-open.shell');
  assert.equal(trace.status, 'error');
  assert.equal(trace.statusCode, null);
  assert.equal(trace.refreshOutcome, 'response_not_sent');
  const [span] = trace.spans;
  assert.equal(span.metadata.httpRequestId, id);
  assert.equal(span.metadata.statusCode, null);
  assert.equal(span.metadata.outcome, 'response_not_sent');
  assert.equal(span.durationMs, JSON.parse(aborted).durationMs);
  assert.equal(Date.parse(trace.finishedAt) - Date.parse(trace.startedAt), span.durationMs);
  assert.doesNotMatch(JSON.stringify(f.writes), /reader-test-session|expired-test-session/);
});

test('report open capture retains plan issues across prepared pages with names only in Verbose', async (t) => {
  const root = 'Trace_QueryTool', session = 'reader-test-session';
  const spec = { version: 1, cache: { scopeMode: 'permissionOnly' },
    steps: [{ type: 'selectCards', className: 'Asset', as: 'assets', extraSetting: 'PrivatePlanValue' }],
    result: { tables: [{ name: 'assets', columns: ['Code'], presentation: { largeTable: { mode: 'all' } } }] } };
  const f = await fixture(t, { classAccess: true, templates: [{ _id: 1, Code: 'Plan', Active: true, SpecJson: JSON.stringify(spec) }],
    assetCards: [{ _id: 7, Code: 'PrivatePlanCard' }] });
  for (const mode of ['Basic', 'Verbose']) {
    assert.equal((await f.request('/assistant/diagnostics/capture?root=' + root, {
      method: 'POST', body: { mode, confirmed: true, durationSec: 60 }
    })).status, 200);
    const { openId } = await openViewer(f, root, 'Plan', session);
    let viewId;
    for (const status of ['bypass', 'view']) {
      const query = new URLSearchParams({ root, cmdpTable: JSON.stringify({ op: 'rows', table: 'assets', viewId }) });
      const reply = await f.request('/templates/Plan/table-page?' + query, { session, headers: { 'X-CMDP-Open-ID': openId } });
      assert.equal(reply.status, 200, JSON.stringify(reply.json));
      assert.equal(reply.json.pageCache.status, status);
      assert.equal(reply.json.pageCache.accessIssue.kind, 'plan');
      viewId = reply.json.viewId;
    }
    let pages;
    await waitUntil(async () => {
      const list = await f.request('/assistant/diagnostics/traces?root=' + root + '&requestId=' + openId);
      pages = list.json.traces.filter(({ action }) => action === 'report-open.rows');
      return pages.length === 2;
    }, 'Missing prepared page capture');
    for (const page of pages) {
      const { trace } = (await f.request('/assistant/diagnostics/traces/' + page.id + '/export?root=' + root)).json;
      const { classAccess, pageCache } = trace.spans[0].metadata;
      assert.equal(pageCache.accessIssue, undefined);
      assert.equal(classAccess.reason, 'unsupported_plan');
      assert.deepEqual(classAccess.accessIssue, { kind: 'plan', issue: 'unknown_setting',
        ...(mode === 'Verbose' ? { mode: 'permissionOnly', setting: 'extraSetting', stepIndex: 0, stepAlias: 'assets', stepType: 'selectCards' } : {}) });
      assert.doesNotMatch(JSON.stringify(trace), /PrivatePlan|reader-test-session/);
    }
  }
});

test('unbound viewer IDs retain standalone evidence only for authenticated API requests', async (t) => {
  const root = 'Trace_QueryTool', other = 'Cst_QueryTool', session = 'reader-test-session';
  const spec = { version: 1, cache: { scopeMode: 'visibilityHash' },
    steps: [{ type: 'selectCards', className: 'Asset', as: 'items' }], result: { tables: [{ name: 'items', columns: ['ModelName'] }] } };
  const f = await fixture(t, { classAccess: true,
    templates: [{ _id: 1, Code: 'Regular', Active: true, SpecJson: JSON.stringify(spec) }],
    assetAttributes: [{ name: 'ModelName', active: true, type: 'string' }] });
  for (const scope of [root, other]) {
    assert.equal((await f.request('/assistant/diagnostics/capture?root=' + scope, {
      method: 'POST', body: { mode: 'Basic', confirmed: true, durationSec: 60 }
    })).status, 200);
  }
  const list = async (id, scope = root) => (await f.request('/assistant/diagnostics/traces?root=' + scope + '&requestId=' + id)).json.traces;
  const anonymous = await openViewer(f, root, 'Regular');
  const { openId } = await openViewer(f, root, 'Regular', session);
  const probe = (id, scope = root, user = session, template = 'Regular', page = false) => {
    const query = new URLSearchParams({ root: scope, json: '1' });
    if (page) query.set('cmdpTable', JSON.stringify({ op: 'rows', table: 'PrivateMissingTable' }));
    return f.request('/templates/' + template + (page ? '/table-page?' : '/run?') + query, {
      session: user, headers: { 'X-CMDP-Open-ID': id }
    });
  };
  const run = await probe(anonymous.openId);
  assert.equal(run.status, 200);
  const rejected = await probe(anonymous.openId, root, session, 'Regular', true);
  assert.equal(rejected.status, 404);
  await probe(openId, root, 'admin-test-session');
  await probe(openId, other);
  await probe(openId, root, session, 'Different', true);
  assert.equal((await probe(openId, root, 'expired-test-session')).status, 401);
  const unauthenticated = await probe(openId, root, '');
  for (const [reply, action] of [[run, 'report-cache.access'], [rejected, 'report-page.rows']]) {
    let entry;
    await waitUntil(async () => ([entry] = await list(reply.headers.get('x-request-id'))).length, 'Missing standalone ' + action);
    assert.equal(entry.action, action);
  }
  assert.deepEqual(await list(anonymous.openId), []);
  assert.deepEqual(await list(unauthenticated.headers.get('x-request-id')), []);
  assert.deepEqual((await list(openId)).map(({ action }) => action), ['report-open.shell']);
  assert.deepEqual(await list(openId, other), []);
});

test('unbound run failures without cache evidence are recorded by HTTP ID only for validated API sessions', async (t) => {
  const f = await fixture(t);
  const root = 'Trace_QueryTool', code = 'MissingReport';
  const list = async (id) => (await f.request('/assistant/diagnostics/traces?root=' + root + '&requestId=' + id)).json.traces;
  for (const mode of ['Basic', 'Verbose']) {
    assert.equal((await f.request('/assistant/diagnostics/capture?root=' + root, {
      method: 'POST', body: { mode, confirmed: true, durationSec: 60 }
    })).status, 200);
    const { openId } = await openViewer(f, root, code);
    const run = (session, headers = {}) => f.request('/templates/' + code + '/run?root=' + root + '&note=PrivateOpenNote', {
      session, headers
    });
    const headers = { 'X-CMDP-Open-ID': openId, 'X-Request-ID': 'request-42' };
    const expired = await run('expired-test-session', headers);
    assert.equal(expired.status, 401);
    for (const reply of [await run('reader-test-session'), await run('reader-test-session', headers)]) {
      assert.equal(reply.status, 404);
      const id = reply.headers.get('x-cmdp-report-request-id') || reply.headers.get('x-request-id');
      let summary;
      await waitUntil(async () => ([summary] = await list(id)).length, 'Missing standalone run failure');
      const { trace } = (await f.request('/assistant/diagnostics/traces/' + summary.id + '/export?root=' + root)).json;
      assert.equal(trace.action, 'report-cache.access');
      assert.equal(trace.requestId, id);
      assert.equal(trace.status, 'error');
      assert.equal(trace.statusCode, 404);
      const [{ metadata }] = trace.spans;
      assert.equal(metadata.httpRequestId, id);
      assert.equal(metadata.outcome, 'rejected');
      assert.equal(metadata.resultCache, undefined);
      assert.equal(metadata.cacheDecisions, undefined);
    }
    assert.deepEqual(await list(openId), []);
    assert.equal(expired.headers.get('x-request-id'), 'request-42');
    assert.deepEqual(await list(expired.headers.get('x-cmdp-report-request-id')), []);
    assert.doesNotMatch(JSON.stringify(f.writes), /request-42|PrivateOpenNote|test-session|Template not found/);
  }
});

test('report refresh capture groups only admitted server requests and the browser receipt by refresh ID', async (t) => {
  const root = 'Trace_QueryTool';
  const otherRoot = 'Cst_QueryTool';
  const templateCode = 'RefreshDiagnostics';
  const browserSession = 'reader-test-session';
  const cardCode = 'PrivateRefreshCardCode';
  const cardDescription = 'PrivateRefreshCardDescription';
  const parameter = 'PrivateRefreshParameter';
  const forbidden = 'PrivateRefreshReceiptBody';
  let sessionExpired = false;
  let sourceUnavailable = false;
  const spec = keyedReportSpec(cardCode, parameter);
  const f = await fixture(t, {
    sourceUnavailable: () => sourceUnavailable,
    sessionExpired: (auth) => sessionExpired && auth === browserSession,
    templates: [{ _id: 1, Code: templateCode, Active: true, SpecJson: JSON.stringify(spec) },
      { _id: 2, Code: 'StaticRefreshDiagnostics', Active: true, SpecJson: JSON.stringify({
        ...spec, publish: { mode: 'staticSnapshot', paramsMode: 'ignore', warningAccepted: true }
      }) }],
    assetCards: [{ _id: 91825641, Code: cardCode, Description: cardDescription }],
    assetAttributes: ['Code', 'Description'].map((name) => ({ name, type: 'string', active: true, _can_read: true }))
  });
  const base = '/templates/' + templateCode;
  const headers = (id, requestId = id) => ({ 'X-CMDP-Refresh-ID': id, 'X-Request-ID': requestId });
  const control = (scope, mode) => f.request('/assistant/diagnostics/capture?root=' + scope,
    mode ? { method: 'POST', body: { mode, confirmed: true, durationSec: 60 } } : { method: 'DELETE' });
  const list = async (id, scope = root, code = templateCode) => {
    const query = new URLSearchParams({ root: scope, requestId: id, templateCode: code });
    const result = await f.request('/assistant/diagnostics/traces?' + query);
    assert.equal(result.status, 200, JSON.stringify(result.json));
    return result.json.traces;
  };
  const run = (id, extra = {}, options = {}) => f.request(base + '/run?' + new URLSearchParams({
    root, refresh: '1', cmdpTableShell: '1', note: parameter, ...extra
  }), { session: browserSession, headers: headers(id), ...options });
  const child = (id, requestId, phase, args = {}) => f.request(base + (phase === 'dependents' ? '/run?' : '/table-page?') +
    new URLSearchParams({ root, cmdpTableShell: '1', note: parameter, cmdpTable: JSON.stringify({ op: phase, table: 'assets', ...args }) }),
  { session: browserSession, headers: headers(id, requestId) });
  const body = { outcome: 'display_replaced', phase: 'render', reason: 'none' };
  const receipt = (id, options = {}, scope = root) => f.request(base + '/refresh-diagnostics?root=' + scope,
    { method: 'POST', body, session: browserSession, headers: headers(id, randomUUID()), ...options });

  const offId = randomUUID();
  const off = await run(offId);
  assert.equal(off.status, 200, JSON.stringify(off.json));
  assert.equal(off.headers.get('x-cmdp-refresh-captured'), null);
  const offReceipt = await receipt(offId);
  assert.equal(offReceipt.status, 202);
  assert.equal(offReceipt.json.accepted, false);
  assert.deepEqual(await list(offId), []);

  assert.equal((await control(otherRoot, 'Basic')).status, 200, 'foreign root must also be capturing for the isolation check');
  let lastId;
  for (const mode of ['Basic', 'Verbose']) {
    assert.equal((await control(root, mode)).status, 200);
    const id = lastId = randomUUID();
    const primaryHttpId = mode === 'Basic' ? id : randomUUID();
    const primary = await run(id, {}, { headers: headers(id, primaryHttpId) });
    assert.equal(primary.status, 200, JSON.stringify(primary.json));
    assert.equal(primary.json.cache.status, 'refresh');
    assert.equal(primary.headers.get('x-cmdp-refresh-captured'), '1');
    assert.equal(primary.headers.get('x-request-id'), primaryHttpId);
    const childIds = { options: randomUUID(), dependents: randomUUID(), rows: randomUUID(), rejectedRows: randomUUID() };
    const options = await child(id, childIds.options, 'options');
    assert.equal(options.status, 200, JSON.stringify(options.json));
    assert.match(JSON.stringify(options.json), new RegExp(cardDescription));
    const dependents = await child(id, childIds.dependents, 'dependents', { changed: ['assets'], selections: [] });
    assert.equal(dependents.status, 200, JSON.stringify(dependents.json));
    const page = await child(id, childIds.rows, 'rows', { key: options.json.items[0].key });
    assert.equal(page.status, 200, JSON.stringify(page.json));
    assert.ok(page.json.table.rows.some((row) => row.Code === cardCode), JSON.stringify(page.json));
    const missingTable = 'PrivateMissingRefreshTable';
    const rows = await child(id, childIds.rejectedRows, 'rows', { table: missingTable });
    assert.ok(rows.status >= 400, JSON.stringify(rows.json));
    for (const denied of [
      await receipt(id, { session: 'admin-test-session' }), await receipt(id, {}, otherRoot), await receipt(randomUUID())
    ]) {
      assert.equal(denied.status, 202);
      assert.equal(denied.json.accepted, false);
    }
    assert.deepEqual(await list(id, otherRoot), []);
    const deniedCsrf = await receipt(id, { csrf: false });
    assert.equal(deniedCsrf.status, 403);
    const csrf = await f.request('/csrf', { session: browserSession });
    assert.equal(csrf.status, 200);
    sessionExpired = true;
    try {
      assert.equal((await receipt(id, { csrf: csrf.json.token })).status, 401);
    } finally {
      sessionExpired = false;
    }
    const wrongId = await receipt('not-uuid');
    assert.equal(wrongId.status, 400);
    assert.equal(wrongId.json.code, 'refresh_diagnostic_invalid_id');
    for (const invalidBody of [{ ...body, detail: forbidden }, { ...body, httpRequestId: forbidden },
      { ...body, clientTimeoutMs: forbidden }, { ...body, clientDurationMs: -1 }]) {
      const invalid = await receipt(id, { body: invalidBody });
      assert.equal(invalid.status, 400);
      assert.equal(invalid.json.code, 'refresh_diagnostic_invalid_receipt');
    }
    const browser = mode === 'Basic' ? { ...body, httpRequestId: id }
      : { outcome: 'display_preserved', phase: 'rows', reason: 'request_timeout', httpRequestId: childIds.rejectedRows,
        clientTimeoutMs: 65000, clientDurationMs: 65001 };
    const accepted = await receipt(id, { body: browser });
    assert.equal(accepted.status, 202);
    assert.equal(accepted.json.accepted, true);
    let summaries;
    await waitUntil(async () => (summaries = await list(id)).length >= 6, 'Refresh server or browser trace was not persisted.');
    assert.deepEqual(summaries.map(({ action }) => action).sort(),
      ['browser', 'dependents', 'options', 'rows', 'rows', 'run'].map((phase) => 'report-refresh.' + phase).sort());
    assert.deepEqual(await list(childIds.rows), [], 'child HTTP ID is not the refresh group ID');
    assert.deepEqual(await list(id, root, 'AnotherTemplate'), []);
    const traces = new Map();
    for (const { id: traceId, action } of summaries) {
      const response = await f.request('/assistant/diagnostics/traces/' + traceId + '/export?root=' + root);
      assert.equal(response.status, 200);
      const { trace } = response.json;
      assert.equal(trace.requestId, id);
      assert.equal(trace.mode, mode);
      assert.equal(trace.templateCode, templateCode);
      assert.equal(trace.spans.length, 1);
      const [span] = trace.spans;
      assert.equal(span.request, undefined);
      assert.equal(span.response, undefined);
      traces.set(action === 'report-refresh.browser' ? 'browser' : span.metadata.httpRequestId, span);
    }
    const serverTrace = (phase, httpRequestId, statusCode, outcome) => {
      const span = traces.get(httpRequestId);
      assert.equal(span.kind, 'bff');
      assert.equal(span.statusCode, statusCode);
      assert.equal(span.metadata.phase, phase);
      assert.equal(span.metadata.httpRequestId, httpRequestId);
      assert.equal(span.metadata.outcome, outcome);
      if (mode === 'Basic') assert.equal(span.metadata.limits, undefined);
      else assert.ok(Array.isArray(span.metadata.limits));
    };
    serverTrace('run', primaryHttpId, primary.status, 'completed');
    serverTrace('options', childIds.options, options.status, 'completed');
    serverTrace('dependents', childIds.dependents, dependents.status, 'completed');
    serverTrace('rows', childIds.rows, page.status, 'completed');
    serverTrace('rows', childIds.rejectedRows, rows.status, 'rejected');
    assert.equal(traces.get(primaryHttpId).metadata.cacheStatus, 'refresh');
    assert.equal(traces.get('browser').kind, 'browser');
    assert.deepEqual(traces.get('browser').metadata, {
      phase: 'browser', failedPhase: browser.phase, outcome: browser.outcome, reason: browser.reason, httpRequestId: browser.httpRequestId,
      ...(mode === 'Verbose' ? { code: 'request_timeout', clientTimeoutMs: 65000, clientDurationMs: 65001 } : {})
    });
    const pageMetadata = traces.get(childIds.rows).metadata;
    assert.equal(pageMetadata.pageNumber, 1);
    if (mode === 'Verbose') {
      assert.ok(pageMetadata.execution.restCalls > 0);
      assert.ok(pageMetadata.execution.timings.sourceExecutionMs >= 0);
      assert.ok(pageMetadata.execution.timings.aggregationMs >= 0);
      assert.equal(pageMetadata.execution.groups, 1);
      assert.equal(pageMetadata.execution.totalRows, 1);
      assert.equal(pageMetadata.execution.returnedRows, 1);
    } else assert.equal(pageMetadata.execution, undefined);
    const standalone = async (requestId, table) => f.request(base + '/table-page?' + new URLSearchParams({
      root, note: parameter, cmdpTable: JSON.stringify({ op: 'options', table, offset: 30, limit: 10, search: forbidden })
    }), { session: browserSession, headers: { 'X-Request-ID': requestId, 'X-CMDP-Page-Timeout-Ms': '65000' } });
    const successId = randomUUID(), errorId = randomUUID();
    const standaloneResponse = await standalone(successId, 'assets');
    assert.equal(standaloneResponse.status, 200);
    assert.equal((await standalone(errorId, missingTable)).status, 404);
    let failure;
    await waitUntil(async () => ([failure] = await list(errorId)).length, 'Missing standalone page error');
    assert.equal(failure.action, 'report-page.options');
    assert.deepEqual(await list(successId), [], JSON.stringify(standaloneResponse.json.pageCache));
    const degradedId = randomUUID();
    sourceUnavailable = true;
    const degraded = await standalone(degradedId, 'assets');
    sourceUnavailable = false;
    assert.equal(degraded.status, 200);
    assert.equal(degraded.json.pageCache.sourceReason, 'redis_unavailable');
    let recorded;
    await waitUntil(async () => ([recorded] = await list(degradedId)).length, 'Missing source refusal on HTTP 200');
    const degradedTrace = await f.request('/assistant/diagnostics/traces/' + recorded.id + '/export?root=' + root);
    assert.equal(degradedTrace.json.trace.spans[0].metadata.pageCache.sourceReason, 'redis_unavailable');
    assert.deepEqual(await list(errorId, otherRoot), []);
    const detail = await f.request('/assistant/diagnostics/traces/' + failure.id + '/export?root=' + root);
    const meta = detail.json.trace.spans[0].metadata;
    assert.equal(meta.httpRequestId, errorId);
    assert.equal(meta.clientTimeoutMs, 65000);
    assert.equal(meta.pageNumber, 4);
    assert.equal(meta.pageSize, 10);
    assert.equal(meta.code, 'table_not_available');
    for (const marker of [cardCode, cardDescription, '91825641', parameter, forbidden, browserSession, missingTable]) {
      assert.ok(!JSON.stringify([...traces.values()]).includes(marker), marker);
      assert.ok(!JSON.stringify(f.writes).includes(marker), marker);
    }
  }

  const snapshotId = randomUUID();
  const staticCode = 'StaticRefreshDiagnostics';
  const snapshot = await f.request('/templates/' + staticCode + '/refresh-snapshot?root=' + root, {
    method: 'POST', session: browserSession, headers: headers(snapshotId),
    body: { expectedMode: 'shared', expectedSnapshotRevision: 'a'.repeat(64) }
  });
  assert.equal(snapshot.status, 409, JSON.stringify(snapshot.json));
  assert.equal(snapshot.headers.get('x-cmdp-refresh-captured'), '1');
  let snapshotTrace;
  await waitUntil(async () => {
    [snapshotTrace] = await list(snapshotId, root, staticCode);
    return Boolean(snapshotTrace);
  }, 'Static refresh precondition was not traced.');
  const exported = await f.request('/assistant/diagnostics/traces/' + snapshotTrace.id + '/export?root=' + root);
  assert.equal(exported.status, 200);
  assert.equal(exported.json.trace.requestId, snapshotId);
  const { cacheStatus, ...metadata } = exported.json.trace.spans[0].metadata;
  assert.ok(!cacheStatus, 'A precondition conflict has no cache outcome.');
  assert.deepEqual(metadata, {
    phase: 'snapshot', serverPhase: 'precondition', method: 'POST', httpRequestId: snapshotId, statusCode: 409,
    outcome: 'rejected', code: 'snapshot_refresh_conflict', snapshotMode: 'shared', snapshotOutcome: 'not_replaced', limits: []
  });

  assert.equal((await control(root)).status, 200);
  const before = await list(lastId);
  assert.equal(before.length, 6);
  const stopped = await receipt(lastId, { body: { ...body, outcome: 'cancelled' } });
  assert.equal(stopped.status, 202);
  assert.equal(stopped.json.accepted, false);
  assert.deepEqual(await list(lastId), before);
});

test('standalone page disconnect records in-flight source timing without assuming a client timeout', async (t) => {
  let release, reading = false;
  const paused = new Promise((resolve) => { release = resolve; });
  const spec = { version: 1, cache: { enabled: false },
    steps: [{ type: 'selectCards', className: 'Asset', as: 'assets', limit: 2 }],
    result: { tables: [{ name: 'assets', columns: ['Code'], presentation: { largeTable: { mode: 'all' } } }] } };
  const f = await fixture(t, {
    templates: [{ _id: 1, Code: 'SlowTable', Active: true, SpecJson: JSON.stringify(spec) }],
    assetCards: [{ _id: 7, Code: 'not-for-diagnostics' }],
    assetAttributes: [{ name: 'Code', type: 'string', active: true, _can_read: true }],
    assetReadWait: () => { reading = true; return paused; }
  });
  assert.equal((await f.request('/assistant/diagnostics/capture', {
    method: 'POST', body: { mode: 'Verbose', confirmed: true, durationSec: 60 }
  })).status, 200);
  const id = randomUUID();
  const client = new AbortController();
  const pending = f.request('/templates/SlowTable/table-page?' + new URLSearchParams({
    cmdpTable: JSON.stringify({ op: 'rows', table: 'assets', limit: 50 })
  }), { headers: { 'X-Request-ID': id, 'X-CMDP-Page-Timeout-Ms': '65000' }, signal: client.signal });
  try {
    await waitUntil(() => reading, 'Source read not started');
    client.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    let summary;
    await waitUntil(async () => {
      [summary] = (await f.request('/assistant/diagnostics/traces?requestId=' + id)).json.traces;
      return Boolean(summary);
    }, 'Missing interrupted request');
    const detail = await f.request('/assistant/diagnostics/traces/' + summary.id + '/export');
    const metadata = detail.json.trace.spans[0].metadata;
    assert.equal(metadata.outcome, 'response_not_sent');
    assert.equal(metadata.statusCode, null);
    assert.equal(metadata.clientTimeoutMs, 65000);
    assert.ok(metadata.execution.restCallsByOperation.lists > 0);
    assert.ok(metadata.execution.timings.listsMs >= 0);
    assert.ok(metadata.execution.timings.sourceExecutionMs >= metadata.execution.timings.listsMs);
    assert.doesNotMatch(JSON.stringify(detail.json), /not-for-diagnostics/);
  } finally { release(); }
});

test('report refresh capture is nonblocking and never admits a new request after expiry', async (t) => {
  const templateCode = 'NonblockingRefresh';
  let pause;
  const spec = { version: 1,
    steps: [{ type: 'selectCards', className: 'Asset', as: 'assets', limit: 2 }],
    result: { tables: [{ name: 'assets', columns: ['Code'], presentation: { largeTable: { mode: 'all' } } }] } };
  const f = await fixture(t, {
    templates: [{ _id: 1, Code: templateCode, Active: true, SpecJson: JSON.stringify(spec) }],
    assetCards: [{ _id: 7, Code: 'Fixture' }],
    assetAttributes: [{ name: 'Code', type: 'string', active: true, _can_read: true }],
    templateReadWait: () => pause
  });
  const run = (id = randomUUID()) =>
    f.request('/templates/' + templateCode + '/run?refresh=1&cmdpTableShell=1', {
      headers: { 'X-CMDP-Refresh-ID': id, 'X-Request-ID': id }
    });
  const activated = await f.request('/assistant/diagnostics/capture', {
    method: 'POST', body: { mode: 'Verbose', confirmed: true, durationSec: 10 }
  });
  assert.equal(activated.status, 200);
  f.hangDiagnostics();
  try {
    const started = Date.now();
    const result = await run();
    assert.equal(result.status, 200, JSON.stringify(result.json));
    assert.equal(result.headers.get('x-cmdp-refresh-captured'), '1');
    assert.ok(Date.now() - started < 1500, 'Refresh must not await a trace write.');
  } finally { f.releaseDiagnostics(); }

  const short = await f.request('/assistant/diagnostics/capture', {
    method: 'POST', body: { mode: 'Basic', confirmed: true, durationSec: 1 }
  });
  assert.equal(short.status, 200);
  const id = randomUUID();
  let unblock;
  pause = new Promise((resolve) => { unblock = resolve; });
  const started = run(id);
  let summary;
  const list = async () => (await f.request('/assistant/diagnostics/traces?requestId=' + id)).json.traces?.[0];
  try {
    await waitUntil(async () => (summary = await list())?.status === 'in_progress', 'Refresh start was not traced.');
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, Date.parse(short.json.status.activeUntil) - Date.now()) + 50));
  } finally { unblock(); await started; }
  assert.equal((await started).status, 200);
  const traceId = summary.id;
  await waitUntil(async () => (summary = await list())?.status === 'completed', 'An admitted refresh must finish its trace after expiry.');
  assert.equal(summary.id, traceId);
  const expired = await run();
  assert.equal(expired.status, 200, JSON.stringify(expired.json));
  assert.equal(expired.headers.get('x-cmdp-refresh-captured'), null);
});

test('draft Apply uses root and template scope and stores only allowlisted metadata', async (t) => {
  const spec = { result: { tables: [] }, steps: [], version: 1 };
  const secret = 'fixture-apply-password';
  const contact = 'apply-private-contact@example.invalid';
  const instruction = 'private free-form instruction for Apply';
  const body = {
    root: 'Trace_QueryTool', templateCode: 'TraceApply',
    baseSpecHash: createHash('sha256').update(JSON.stringify(spec)).digest('hex'),
    currentSpec: { ...spec, diagnosticFixture: { password: secret, value: contact, description: instruction } },
    flow: { version: 1, selections: [{ id: 'selection:assets', name: 'Assets', alias: 'assets', className: 'Asset',
      rules: [{ action: 'include', path: 'Code', op: 'matches', regex: '.*' }] }], operations: [] }
  };
  const apply = '/draft/object-flow/apply?root=Cst_QueryTool';
  const capture = '/assistant/diagnostics/capture?root=Trace_QueryTool';
  const cards = [{ _id: 1, Code: 'A-001', Description: 'First card' }, { _id: 2, Code: 'A-002', Description: 'Second card' }];
  const f = await fixture(t, { assetCards: cards, templates: [{ _id: 1, Code: body.templateCode, SpecJson: JSON.stringify(spec) }] });

  for (const mode of ['Basic', 'Verbose']) {
    assert.equal((await f.request(capture, { method: 'POST', body: { mode, confirmed: true } })).status, 200);
    const response = await f.request(apply, { method: 'POST', body, session: 'reader-test-session' });
    assert.equal(response.status, 200, JSON.stringify(response.json));
    assert.equal(response.json.spec.steps[0].as, 'assets');
    const trace = await exportFinishedTrace(f, response, mode);
    assert.equal(trace.action, '/draft/object-flow/apply');
    assert.equal(trace.templateCode, 'TraceApply');
    assert.equal(trace.spans.length, 1);
    const [span] = trace.spans;
    assert.equal(span.request, undefined);
    assert.equal(span.response, undefined);
    assert.equal(span.statusCode, 200);
    assert.ok(span.durationMs >= 0);
    assert.deepEqual(span.metadata, { stage: 'apply', code: 'applied',
      ...(mode === 'Verbose' ? { selections: 1, matches: 0, setOperations: 0 } : {}) });
    for (const value of [secret, contact, instruction]) assert.equal(JSON.stringify(trace).includes(value), false);
    assert.equal((await f.request(`/assistant/diagnostics/traces/${trace.id}/export?root=Trace_QueryTool`, { session: 'reader-test-session' })).status, 403);
    const preview = await f.request('/draft/preview?root=Trace_QueryTool&includeDiagrams=false&extractionSource=assets', {
      method: 'POST', body: { template: { code: body.templateCode, spec: response.json.spec }, params: {} }, session: 'reader-test-session'
    });
    assert.equal(preview.status, 200, JSON.stringify(preview.json));
    assert.deepEqual(preview.json.result.tables.find((table) => table.name === 'assets').rows.map((row) => row.Description),
      cards.map((card) => card.Description));
  }
  const malformed = await f.request('/draft/object-flow/apply?root=Trace_QueryTool', { method: 'POST', rawBody: `{"currentSpec":"${secret}"` });
  assert.equal(malformed.status, 400);
  const errorTrace = await exportFinishedTrace(f, malformed, 'Verbose');
  assert.equal(errorTrace.spans[0].request, undefined);
  assert.equal(errorTrace.spans[0].response, undefined);
  assert.deepEqual(errorTrace.spans[0].metadata, { stage: 'apply', code: 'invalid_json_body' });
  const conflict = await f.request(apply, { method: 'POST', body: { ...body, baseSpecHash: '0'.repeat(64) },
    session: 'reader-test-session' });
  assert.equal(conflict.status, 409);
  const conflictTrace = await exportFinishedTrace(f, conflict, 'Verbose');
  assert.equal(conflictTrace.spans.length, 1);
  assert.equal(conflictTrace.spans[0].request, undefined);
  assert.equal(conflictTrace.spans[0].response, undefined);
  assert.deepEqual(conflictTrace.spans[0].metadata, { stage: 'apply', code: 'template_version_conflict' });
  for (const value of [secret, contact, instruction]) assert.equal(JSON.stringify(f.writes).includes(value), false);
  assert.equal(f.outgoing.length, 0);
});

test('draft and extraction previews capture structural evidence without card, parameter or error values', async (t) => {
  const cardCode = 'PrivateReturnedCardCode';
  const cardDescription = 'PrivateReturnedCardDescription';
  const unmatched = 'PrivateUnmatchedFilterValue';
  const filterLiteral = 'PrivateConfiguredFilterValue';
  const templateDescription = 'PrivateTemplateDescription';
  const failingClass = 'PrivateRuntimeClassValue';
  const upstreamFailure = 'PrivateCmdbErrorPayload';
  const f = await fixture(t, { assetCards: [{ _id: 73603562, Code: cardCode, Description: cardDescription }], failingClass, upstreamFailure });
  const body = {
    root: 'Cst_QueryTool', templateCode: 'NotThePreviewTemplate',
    template: { code: 'TraceExtraction', description: templateDescription, spec: {
      version: 1,
      params: { criterion: { type: 'string', required: true } },
      steps: [{ type: 'selectCards', as: 'assets', className: 'Asset', columns: ['Code'], limit: 1,
        filters: [{ path: 'Code', op: 'equals', valueParam: 'criterion', value: filterLiteral }] }],
      result: { tables: [{ name: 'assets', columns: ['Code'] }] }
    } },
    params: { criterion: unmatched }
  };
  const preview = '/draft/preview?root=Trace_QueryTool&maxRows=1';
  const extraction = `${preview}&includeDiagrams=false&extractionSource=assets`;
  const post = (path, payload, options = {}) => f.request(path, { method: 'POST', body: payload, ...options });
  assert.equal((await post(extraction, body)).json.diagnostics?.assistantTrace, undefined);
  const capture = '/assistant/diagnostics/capture?root=Trace_QueryTool';
  assert.equal((await post(capture, { mode: 'Basic', confirmed: true })).status, 200);
  const basic = await exportFinishedTrace(f, await post(extraction, body), 'Basic');
  assert.ok(basic.spans.every((span) => !span.request && !span.response));
  const condition = basic.spans[0].metadata.selections[0].filters[0];
  assert.deepEqual([condition.parameterName, condition.field, condition.execution, condition.evaluated, condition.matched],
    ['criterion', 'Code', 'local', 1, 0]);
  assert.equal(condition.length, undefined);
  assert.equal(JSON.stringify(basic).includes(unmatched), false);
  assert.equal((await post(capture, { mode: 'Verbose', confirmed: true })).status, 200);

  for (const query of ['', '&includeDiagrams=false', '&includeDiagrams=false&extractionSource=%20', '&extractionSource=assets',
    '&executionScope=diagrams&includeDiagrams=false&extractionSource=assets']) {
    const trace = await exportFinishedTrace(f, await post(preview + query, body), 'Verbose');
    assert.equal(trace.spans[0].metadata.stage, 'preview', query);
    for (const secret of [unmatched, filterLiteral, cardDescription, templateDescription]) {
      assert.equal(JSON.stringify(trace).includes(secret), false);
    }
  }
  const denied = await post(extraction, body, { csrf: false });
  assert.equal(denied.status, 403);
  assert.equal(denied.json.diagnostics?.assistantTrace, undefined);

  const exported = [];
  for (const [criterion, rowCount] of [[unmatched, 0], [cardCode, 1]]) {
    const response = await post(extraction, { ...body, params: { criterion } }, { session: 'reader-test-session' });
    assert.equal(response.status, 200, JSON.stringify(response.json));
    assert.equal(response.json.result.tables[0].rows.length, rowCount);
    if (rowCount) assert.equal(response.json.result.tables[0].rows[0].Code, cardCode);
    const trace = await exportFinishedTrace(f, response, 'Verbose');
    exported.push(trace);
    assert.equal(trace.action, '/draft/preview');
    assert.equal(trace.templateCode, 'TraceExtraction');
    assert.equal(trace.spans.length, 1);
    const [span] = trace.spans;
    assert.deepEqual(span.request.value, { executionScope: 'tables', extractionSource: 'assets', tableCount: 1,
      steps: [{ index: 0, type: 'selectCards', as: 'assets', className: 'Asset', filterCount: 1, limit: 1 }] });
    const result = span.response.value.result;
    assert.deepEqual(result.selectedTable, { name: 'assets', rows: rowCount });
    assert.equal(result.trace[0].rows, rowCount);
    const evidence = result.trace[0].sourceRead.filters[0];
    assert.equal(evidence.length, criterion.length);
    assert.equal(evidence.matched, rowCount);
    assert.equal(evidence.origin, 'input');
    assert.equal(result.trace[0].status, 'ok');
    assert.equal(result.limits.maxRows, 1);
    assert.deepEqual(result.trace[0].limitDiagnostics, [], 'a confirmed exact match is not an overflow');
  }

  const failedBody = structuredClone(body);
  failedBody.template.spec.params.runtimeClass = { type: 'string', required: true };
  delete failedBody.template.spec.steps[0].className;
  failedBody.template.spec.steps[0].classNameParam = 'runtimeClass';
  failedBody.params.runtimeClass = failingClass;
  const failed = await post(extraction, failedBody);
  assert.equal(failed.status, 400, JSON.stringify(failed.json));
  assert.match(failed.json.result.trace[0].message, new RegExp(failingClass));
  const failureTrace = await exportFinishedTrace(f, failed, 'Verbose');
  exported.push(failureTrace);
  const failureResult = failureTrace.spans[0].response.value.result;
  assert.equal(failureResult.trace[0].status, 'error');
  assert.equal(failureResult.trace[0].message, undefined);
  assert.equal(failureResult.limits.maxRows, 1);

  const invalid = await post(extraction, { ...body, template: { ...body.template, spec: {} } });
  assert.equal(invalid.status, 400);
  const invalidTrace = await exportFinishedTrace(f, invalid, 'Verbose');
  assert.equal(invalidTrace.templateCode, 'TraceExtraction');
  assert.deepEqual(invalidTrace.spans[0].response.value, { success: false });
  exported.push(invalidTrace);

  const excessive = structuredClone(body);
  const filters = excessive.template.spec.steps[0].filters;
  excessive.template.spec.steps[0].filters = Array(5001).fill(filters[0]);
  const rejected = await post(extraction, excessive);
  assert.equal(rejected.status, 413);
  assert.equal(rejected.json.code, 'input_collection_limit');
  const rejectedTrace = await exportFinishedTrace(f, rejected, 'Verbose');
  assert.equal(rejectedTrace.templateCode, 'TraceExtraction');
  assert.equal(rejectedTrace.spans[0].request, undefined);
  assert.deepEqual(rejectedTrace.spans[0].response.value, { success: false });
  exported.push(rejectedTrace);

  const listed = await f.request('/assistant/diagnostics/traces?root=Trace_QueryTool&templateCode=TraceExtraction');
  assert.equal(listed.json.traces.length, 11);
  assert.equal((await f.request('/assistant/diagnostics/traces')).json.traces.length, 0);
  for (const marker of [cardCode, cardDescription, '73603562', unmatched, filterLiteral, templateDescription, failingClass, upstreamFailure]) {
    assert.equal(JSON.stringify(exported).includes(marker), false, marker);
    assert.equal(JSON.stringify(f.writes).includes(marker), false, marker);
  }
});

test('malformed provider credentials are masked in actual trace writes and export', async (t) => {
  const secrets = ['synthetic-cookie-secret', 'synthetic-session-secret'];
  const f = await fixture(t, { content: `{"cookie":"${secrets[0]}","sessionId":"${secrets[1]}"` });
  await f.request('/assistant/diagnostics/capture', { method: 'POST', body: { mode: 'Verbose', confirmed: true } });
  const response = await f.request('/assistant/object-flow/semantic-plan', { method: 'POST', body: semanticProbe() });
  assert.equal(response.json.code, 'assistant_invalid_json');
  const id = response.json.diagnostics.assistantTrace.traceId;
  let trace;
  await waitUntil(async () => { trace = (await f.request(`/assistant/diagnostics/traces/${id}/export`)).json.trace; return trace?.status === 'error'; }, 'Missing completed trace');
  for (const secret of secrets) {
    assert.equal(JSON.stringify(trace).includes(secret), false);
    assert.equal(JSON.stringify(f.writes).includes(secret), false);
    assert.equal(f.logs().includes(secret), false);
  }
});

const assistantDiagnosticsConfigPath = '/config?root=Trace_QueryTool&scope=assistant-diagnostics';
const diagnosticsPolicy = {
  captureDurationSec: 7200, retentionSec: 30000, maxBodyBytes: 30000, maxTraceBytes: 20000, maxStoredBytes: 10000
};

test('scoped Assistant settings patch preserves other settings, diagnostics and config-card permissions', async (t) => {
  let configRead;
  let expired = false;
  const expiringSession = 'assistant-settings-expiring-session';
  const f = await fixture(t, {
    configRead: (card) => configRead?.(card),
    configWriteStatus: (auth) => auth === 'config-readonly-session' ? 403 : 200,
    sessionExpired: (auth) => expired && auth === expiringSession
  });
  const root = 'Trace_QueryTool';
  const path = '/config?root=' + root + '&scope=assistant';
  const save = (assistant, options = {}) => f.request(path, { method: 'PUT', body: {
    active: true, description: 'ignored', runtimeConfig: {
      assistant, executionLimits: { maxRowsMax: 123 }, runtimeCache: { refreshCooldownSec: 1 }, d2: { ignored: true }
    }
  }, ...options });
  const card = f.configCards.get(root);
  card.Active = false;
  const stored = {
    assistant: { ...f.runtime.assistant, prompt: { extension: 'keep' }, diagnostics: diagnosticsPolicy,
      extension: { keep: true } },
    runtimeCache: { refreshCooldownSec: 240, extension: true },
    executionLimits: { reportPageSize: 19 }, d2: { render: { enabled: false } }
  };
  card.RuntimeConfigJson = JSON.stringify(stored);
  const otherRoot = structuredClone(f.configCards.get('Cst_QueryTool'));
  const assistant = {
    llm: { model: 'scoped-report-model', maxTokens: 7654, responseFormat: 'prompt', allowedBaseUrls: ['ignored'] },
    mcp: { maxClasses: 123, maxContextBytes: 24000, timeoutMs: 300000 },
    semanticPlan: { checkpointTtlSec: 600 },
    prompt: { system: 'Scoped system prompt' },
    diagnostics: { captureDurationSec: 0 }, extension: 'ignored'
  };
  const updated = await save(assistant, { session: 'reader-test-session' });
  assert.equal(updated.status, 200, JSON.stringify(updated.json));
  assert.equal(updated.json.config.active, false);
  assert.equal(updated.json.config.description, 'Settings for ' + root);
  assert.deepEqual(JSON.parse(card.RuntimeConfigJson), { ...stored, assistant: {
    ...stored.assistant, llm: { ...stored.assistant.llm, model: assistant.llm.model, maxTokens: 7654, responseFormat: 'prompt' },
    mcp: { ...stored.assistant.mcp, maxContextBytes: 24000, timeoutMs: 300000 }, semanticPlan: assistant.semanticPlan,
    prompt: { ...stored.assistant.prompt, system: assistant.prompt.system }
  } });
  assert.deepEqual(f.configCards.get('Cst_QueryTool'), otherRoot);
  assert.deepEqual(f.configWrites.map(({ root, method, payload }) => [root, method, Object.keys(payload)]),
    [['Trace_QueryTool', 'PUT', ['RuntimeConfigJson']]]);
  assert.equal((await save(assistant, { csrf: false })).status, 403);
  assert.equal((await save(assistant, { requestOrigin: 'https://other-origin.test' })).status, 403);
  assert.equal((await save(assistant, { session: 'config-readonly-session' })).status, 403);
  const csrf = await f.request('/csrf', { session: expiringSession });
  assert.equal(csrf.status, 200);
  expired = true;
  assert.equal((await save(assistant, { session: expiringSession, csrf: csrf.json.token })).status, 401);
  for (const invalid of [null, {}, { diagnostics: diagnosticsPolicy }, { llm: [] },
    { llm: { maxTokens: 0 } }, { llm: { responseFormat: 'invalid' } }, { mcp: { timeoutMs: 0 } },
    { mcp: { timeoutMs: 999 } }, { mcp: { timeoutMs: 300001 } }]) {
    const result = await save(invalid);
    assert.equal(result.status, 422, JSON.stringify(result.json));
    assert.equal(result.json.code, 'runtime_config_invalid');
  }
  for (const unreliable of [
    () => ({ status: 503 }), (card) => ({ data: [card], total: 2 }),
    (card) => ({ data: [card, { ...card, _id: 2 }] }),
    (card) => ({ data: [{ ...card, RuntimeConfigJson: '{"assistant":{"llm":[]}}' }] })
  ]) {
    configRead = unreliable;
    const result = await save(assistant);
    assert.equal(result.status, 502);
    assert.equal(result.json.code, 'runtime_config_unavailable');
  }
  assert.equal(f.configWrites.length, 1, 'failed Assistant patch must not write');
});

test('scoped diagnostics config updates only the selected root policy and unscoped saves preserve it unless explicit', async (t) => {
  const f = await fixture(t);
  const card = f.configCards.get('Trace_QueryTool');
  const stored = {
    ...structuredClone(f.runtime),
    runtimeCache: { refreshCooldownSec: 240 }, executionLimits: { reportPageSize: 19 }
  };
  stored.assistant.prompt = { fixturePrompt: 'retain me verbatim' };
  card.RuntimeConfigJson = JSON.stringify(stored);
  const otherRoot = structuredClone(f.configCards.get('Cst_QueryTool'));
  const update = await f.request(assistantDiagnosticsConfigPath, { method: 'PUT', body: {
    active: false, description: 'must not be saved', runtimeConfig: {
      assistant: { diagnostics: diagnosticsPolicy, llm: { model: 'ignored' }, prompt: {} },
      executionLimits: { reportPageSize: 99 }, runtimeCache: { refreshCooldownSec: 1 }
    }
  } });
  assert.equal(update.status, 200);
  assert.equal(update.json.root, 'Trace_QueryTool');
  assert.equal(update.json.config.active, true);
  assert.equal(update.json.config.description, 'Settings for Trace_QueryTool');
  assert.deepEqual(update.json.config.runtimeConfig.assistant.diagnostics, diagnosticsPolicy);
  const effective = { ...diagnosticsPolicy, captureDurationSec: 3600, maxBodyBytes: 10000, maxTraceBytes: 10000 };
  assert.deepEqual(update.json.effectiveAssistantDiagnostics, effective);
  assert.ok(update.json.diagnostics.limits.some(({ settingPath, requested, effectiveLimit }) =>
    settingPath === 'assistant.diagnostics.maxBodyBytes' && requested === 30000 && effectiveLimit === 10000));
  assert.ok(update.json.warnings.some((warning) => warning.includes('assistant.diagnostics.maxBodyBytes')));
  assert.deepEqual(f.configWrites.map(({ root, method, payload }) => [root, method, Object.keys(payload)]),
    [['Trace_QueryTool', 'PUT', ['RuntimeConfigJson']]]);
  assert.deepEqual(JSON.parse(card.RuntimeConfigJson), { ...stored, assistant: { ...stored.assistant, diagnostics: diagnosticsPolicy } });
  assert.deepEqual(f.configCards.get('Cst_QueryTool'), otherRoot);
  const status = await f.request('/assistant/diagnostics/status?root=Trace_QueryTool');
  assert.equal(status.status, 200);
  assert.equal(status.json.status.mode, 'Off');
  assert.deepEqual(status.json.status.policy, effective);

  const unscoped = '/config?root=Trace_QueryTool';
  const storedPolicy = { ...diagnosticsPolicy, extension: 'stored metadata' };
  const current = JSON.parse(card.RuntimeConfigJson);
  current.assistant.diagnostics = storedPolicy;
  card.RuntimeConfigJson = JSON.stringify(current);
  stored.assistant.llm.model = 'updated-by-normal-save';
  const saved = await f.request(unscoped, { method: 'PUT', body: { runtimeConfig: stored } });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.config.runtimeConfig.assistant.llm.model, 'updated-by-normal-save');
  assert.deepEqual(saved.json.config.runtimeConfig.assistant.diagnostics, diagnosticsPolicy);
  assert.deepEqual(JSON.parse(card.RuntimeConfigJson).assistant.diagnostics, storedPolicy);
  const explicitPolicy = { ...diagnosticsPolicy, captureDurationSec: 60 };
  const explicit = await f.request(unscoped, { method: 'PUT', body: { runtimeConfig: {
    ...stored, assistant: { ...stored.assistant, diagnostics: explicitPolicy }
  } } });
  assert.equal(explicit.status, 200);
  assert.deepEqual(explicit.json.config.runtimeConfig.assistant.diagnostics, explicitPolicy);
  assert.deepEqual(JSON.parse(card.RuntimeConfigJson).assistant.diagnostics, explicitPolicy);
});

test('scoped diagnostics config rejects unauthorized requests, invalid policy and unreliable config reads without writing', async (t) => {
  let configRead;
  let expired = false;
  const expiringSession = 'expiring-test-session';
  const f = await fixture(t, {
    configRead: (card) => configRead?.(card), sessionExpired: (auth) => expired && auth === expiringSession
  });
  const body = (diagnostics) => ({ runtimeConfig: { assistant: { diagnostics } } });
  const save = (args = {}) => f.request(assistantDiagnosticsConfigPath, { method: 'PUT', body: body(diagnosticsPolicy), ...args });
  const csrf = await f.request('/csrf', { session: expiringSession });
  assert.equal(csrf.status, 200);
  expired = true;
  for (const [args, expected] of [
    [{ session: expiringSession, csrf: csrf.json.token }, 401], [{ session: 'reader-test-session' }, 403],
    [{ session: 'denied-test-session' }, 403], [{ csrf: false }, 403],
    [{ requestOrigin: 'https://other-origin.test' }, 403]
  ]) assert.equal((await save(args)).status, expected);
  const invalidScope = await f.request(assistantDiagnosticsConfigPath + '&scope=general', { method: 'PUT', body: body(diagnosticsPolicy) });
  assert.equal(invalidScope.status, 400);
  assert.equal(invalidScope.json.code, 'invalid_config_scope');
  for (const diagnostics of [undefined, null, [], {}, { ...diagnosticsPolicy, mode: 'Verbose' },
    ...[0, -1, 1.5, null, '123', Number.MAX_SAFE_INTEGER + 1].map((maxBodyBytes) => ({ ...diagnosticsPolicy, maxBodyBytes }))]) {
    const response = await save({ body: body(diagnostics) });
    assert.equal(response.status, 422);
    assert.equal(response.json.code, 'runtime_config_invalid');
    assert.ok(response.json.errors.every(({ path }) => path.startsWith('$.runtimeConfig.assistant.diagnostics')));
  }
  for (const invalidRead of [
    () => ({ status: 503 }),
    (card) => ({ data: [card], total: 2 }),
    (card) => ({ data: [card, { ...card, _id: 2 }] }),
    (card) => ({ data: [{ ...card, RuntimeConfigJson: '{broken' }] }),
    (card) => ({ data: [{ ...card, RuntimeConfigJson: '{"assistant":[]}' }] })
  ]) {
    configRead = invalidRead;
    const response = await save();
    assert.equal(response.status, 502);
    assert.equal(response.json.code, 'runtime_config_unavailable');
  }
  const unscoped = await f.request('/config?root=Trace_QueryTool', { method: 'PUT', body: { runtimeConfig: {} } });
  assert.equal(unscoped.status, 502, 'unscoped PUT cannot safely preserve unknown policy');
  assert.deepEqual(f.configWrites, []);
});

test('config keeps requested values, returns clamps and rejects invalid numbers before writes', async (t) => {
  const f = await fixture(t);
  const changed = structuredClone(f.runtime);
  changed.assistant.llm.maxTokens = 999999;
  changed.assistant.diagnostics = { maxStoredBytes: 10000, maxTraceBytes: 20000, maxBodyBytes: 30000 };
  const saved = await f.request('/config', { method: 'PUT', body: { runtimeConfig: changed } });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.config.runtimeConfig.assistant.llm.maxTokens, 999999);
  assert.ok(saved.json.diagnostics.limits.some((item) => item.requested === 999999 && item.effectiveLimit === 131072));
  assert.equal(saved.json.effectiveAssistantDiagnostics.maxBodyBytes, 10000);
  const loaded = await f.request('/config');
  assert.ok(loaded.json.diagnostics.limits.some((item) => item.requested === 999999));
  const writeCount = f.configWrites.length;
  for (const invalid of [0, -1, 1.5, null, '123']) {
    const response = await f.request('/config', { method: 'PUT', body: { runtimeConfig: { assistant: { llm: { maxTokens: invalid } } } } });
    assert.equal(response.status, 422);
    assert.equal(response.json.code, 'runtime_config_invalid');
  }
  assert.equal(f.configWrites.length, writeCount);
  const response = await f.request('/assistant/object-flow/semantic-plan', { method: 'POST', body: semanticProbe() });
  assert.equal(response.json.code, 'assistant_invalid_json');
  assert.equal(f.outgoing.at(-1).max_tokens, 131072);
});

for (const mode of ['Off', 'Verbose']) test(`silent diagnostics Redis cannot block Assistant in ${mode}`, async (t) => {
  const f = await fixture(t);
  if (mode !== 'Off') await f.request('/assistant/diagnostics/capture', { method: 'POST', body: { mode, confirmed: true } });
  else await f.request('/assistant/diagnostics/status');
  f.hangDiagnostics();
  try {
    const started = Date.now();
    const response = await f.request('/assistant/object-flow/semantic-plan', { method: 'POST', body: semanticProbe() });
    assert.equal(response.json.code, 'assistant_invalid_json');
    assert.ok(Date.now() - started < 1000, 'Diagnostic Redis must not be awaited before LiteLLM or response completion.');
    assert.equal(f.outgoing.length, 1);
  } finally { f.releaseDiagnostics(); }
});

test('stop and clear during LiteLLM prohibit delayed final snapshots from restoring the trace', async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const f = await fixture(t, { llmDelay: () => gate });
  t.after(() => release());
  await f.request('/assistant/diagnostics/capture', { method: 'POST', body: { mode: 'Verbose', confirmed: true } });
  const pending = f.request('/assistant/object-flow/semantic-plan', { method: 'POST', body: semanticProbe() });
  await waitUntil(async () => f.outgoing.length && (await f.request('/assistant/diagnostics/traces')).json.traces.length, 'Trace was not registered');
  await f.request('/assistant/diagnostics/capture', { method: 'DELETE' });
  await f.request('/assistant/diagnostics/traces', { method: 'DELETE' });
  release();
  assert.equal((await pending).json.code, 'assistant_invalid_json');
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.deepEqual((await f.request('/assistant/diagnostics/traces')).json.traces, []);
  assert.equal((await f.request('/assistant/diagnostics/status')).json.status.mode, 'Off');
});
