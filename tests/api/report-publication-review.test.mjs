import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rootCertificates } from 'node:tls';

const ROOT = 'Cst_QueryTool';
const STATIC = { mode: 'staticSnapshot', paramsMode: 'ignore', warningAccepted: true };
const SHARED = { ...STATIC, refreshMode: 'shared', sharedRefreshAccepted: true };
const SELECT = { type: 'selectCards', as: 'items', className: 'Asset' };
const TABLE = { name: 'items', columns: ['Code'] };
const PAGED = { ...TABLE, presentation: { largeTable: { mode: 'all' } } };

function stableJson(value) {
  if (!value || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + stableJson(value[key])).join(',') + '}';
}

function specHash(spec) {
  return createHash('sha256').update(stableJson(spec)).digest('hex');
}

function deferredSignal() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

function close(server) {
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(resolve));
}

function templateCard(code, spec, canUpdate) {
  return {
    _id: code, Code: code, Description: code, SpecJson: JSON.stringify(spec),
    Active: true, _can_read: true, ...(canUpdate === undefined ? {} : { _can_update: canUpdate })
  };
}

async function upstream(t, templates, read, userForToken = (token) => token) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://fixture');
    const path = url.pathname;
    const token = req.headers['cmdbuild-authorization'];
    let data = [];
    let status = 200;
    let total;
    const override = await read(url, token, req);
    if (override) ({ data = [], status = 200, total } = override);
    else if (path.endsWith('/sessions/current')) data = { username: userForToken(token), role: 'Reader' };
    else if (path.endsWith('/Cst_QueryTemplate/cards')) {
      data = Object.entries(templates).map(([code, spec]) =>
        templateCard(code, spec, !['reader', 'different-reader'].includes(token)));
    } else if (path.endsWith('/Cst_QueryToolConfig/cards')) {
      data = [{ _id: 1, Code: ROOT, RootCode: ROOT, Active: true,
        RuntimeConfigJson: JSON.stringify({ runtimeCache: { refreshCooldownSec: 1 } }) }];
    } else if (path.endsWith('/classes')) {
      data = ['Asset', 'Hidden', 'Target'].map((name) => ({ name, description: name, active: true }));
    } else if (path.endsWith('/attributes')) {
      data = ['Code', 'Description'].map((name) => ({ name, type: 'string', active: true, _can_read: true }));
    }
    const meta = total === null ? {} : { total: total ?? (Array.isArray(data) ? data.length : 1) };
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ success: override?.success ?? status === 200, data, meta }));
  });
  await listen(server);
  t.after(() => close(server));
  return 'http://127.0.0.1:' + server.address().port;
}

async function backend(t, upstreamOrigin, redisOrigin, env = {}) {
  const reservation = net.createServer();
  const port = await listen(reservation);
  await close(reservation);
  const origin = 'http://127.0.0.1:' + port;
  const child = spawn(process.execPath, ['scripts/dev-proxy-server.mjs'], { env: {
    ...process.env, PROXY_HOST: '127.0.0.1', PROXY_PORT: String(port), NODE_ENV: 'test',
    CMDBUILD_ORIGIN: upstreamOrigin, CMDBDYNAMIC_REDIS_ENABLED: String(Boolean(redisOrigin)),
    // The baseline fixture models per-card restrictions. Class-wide fixtures opt into the product default.
    CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: '0',
    CMDBDYNAMIC_REDIS_REQUIRED: String(Boolean(redisOrigin)), CMDBDYNAMIC_HEALTH_REDIS_REQUIRED: 'false',
    ...(redisOrigin ? { CMDBDYNAMIC_REDIS_URL: redisOrigin, CMDBDYNAMIC_REDIS_KEY_PREFIX: 'publication-test' } : {}),
    CMDBDYNAMICPAGES_CSRF_SECRET: 'fixture-only-csrf', CMDP_LOG_TARGET: 'stdout', CMDP_LOG_LEVEL: 'silent', ...env
  }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (data) => { stdout += data; });
  child.stderr.on('data', (data) => { stderr += data; });
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    await exited;
  });
  const deadline = Date.now() + 8000;
  for (;;) {
    try {
      if ((await fetch(origin + '/health/live', { signal: AbortSignal.timeout(250) })).ok) break;
    } catch { /* Wait for the isolated listener. */ }
    assert.ok(Date.now() < deadline && child.exitCode === null, stderr);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  async function request(path, { token, method = 'GET', body, headers: extraHeaders = {}, withCsrf = true } = {}) {
    const headers = { ...extraHeaders, ...(token ? { cookie: 'CMDBuild-Authorization=' + token } : {}) };
    if (method !== 'GET') {
      Object.assign(headers, { origin, 'content-type': 'application/json' });
      if (withCsrf) {
        const csrf = await request('/csrf', { token });
        assert.equal(csrf.status, 200, JSON.stringify(csrf.json));
        headers['x-cmdbdynamicpages-csrf'] = csrf.json.token;
      }
    }
    const url = origin + (path.startsWith('/cmdbuild/') ? '' : '/cmdbuild/custom-api') + path;
    const response = await fetch(url, { method, headers, body: body && JSON.stringify(body), signal: AbortSignal.timeout(8000) });
    const contentType = response.headers.get('content-type');
    if (contentType?.startsWith('text/csv')) {
      // Response.text() strips the UTF-8 BOM required by the download contract.
      return { status: response.status, contentType, disposition: response.headers.get('content-disposition'),
        csv: Buffer.from(await response.arrayBuffer()).toString('utf8') };
    }
    return { status: response.status, ...(contentType?.includes('application/json')
      ? { json: await response.json() } : { html: await response.text() }) };
  }
  request.logs = (event) => stdout.split('\n').flatMap((line) => {
    try {
      const entry = JSON.parse(line);
      return entry.event === event ? [entry] : [];
    } catch { return []; }
  });
  request.snapshotReadLogs = () => request.logs('snapshot.read_failed');
  request.origin = origin;
  request.logged = (text) => stdout.includes(text) || stderr.includes(text);
  return request;
}

async function syslogFixture(t) {
  const socket = createSocket('udp4');
  const events = [];
  socket.on('message', (datagram) => {
    const message = datagram.toString();
    const payloadStart = message.indexOf(' - {');
    if (payloadStart >= 0) events.push(JSON.parse(message.slice(payloadStart + 3)));
  });
  socket.bind(0, '127.0.0.1');
  await once(socket, 'listening');
  t.after(() => new Promise((resolve) => socket.close(resolve)));
  return { events, env: { CMDP_LOG_TARGET: 'stdout,syslog', CMDP_SYSLOG_HOST: '127.0.0.1',
    CMDP_SYSLOG_PORT: String(socket.address().port), CMDP_SYSLOG_PROTOCOL: 'udp' } };
}

function reply(value) {
  if (value == null) return '$-1\r\n';
  if (typeof value === 'number') return ':' + value + '\r\n';
  if (Array.isArray(value)) return '*' + value.length + '\r\n' + value.map(reply).join('');
  return '$' + Buffer.byteLength(value) + '\r\n' + value + '\r\n';
}

function redisArguments(input) {
  const end = input.indexOf('\r\n');
  if (end < 0) return null;
  const parts = [];
  let offset = end + 2;
  const count = Number(input.subarray(1, end));
  while (parts.length < count) {
    const header = input.indexOf('\r\n', offset);
    if (header < 0) return null;
    const length = Number(input.subarray(offset + 1, header));
    if (header + 4 + length > input.length) return null;
    parts.push(input.subarray(header + 2, header + 2 + length).toString());
    offset = header + 4 + length;
  }
  return { parts, offset };
}

async function redisFixture(t) {
  const values = new Map();
  const events = [];
  const snapshotRevocations = [];
  const faults = { runtimeRead: false, snapshotRead: '', timeReplyDelay: 0, beforeCommit: null, commitAck: 'normal',
    sourceUnavailable: false, sourceCommitFailure: 0, sourceTimeOffset: 0, onSourceMetadata: null, onSourceCheck: null,
    onSourceHit: null, missPinnedSource: false };
  let snapshotReads = 0;
  const sets = new Map();
  const sourceEntries = new Map();
  const sourceEvents = [];
  const commits = [];
  const redisNow = () => Date.now() + 24 * 60 * 60 * 1000;
  const add = (key, value) => {
    if (!sets.has(key)) sets.set(key, new Set());
    sets.get(key).add(value);
  };
  const remove = (keys) => keys.reduce((total, key) => total + Number(values.delete(key) || sets.delete(key)), 0);
  const command = ([op, key, ...args]) => {
    switch (op) {
      case 'PING': return 'PONG';
      case 'INCR': {
        const order = (values.get(key) || 0) + 1;
        values.set(key, order);
        return order;
      }
      case 'GET': return values.get(key);
      case 'MGET': return [key, ...args].map((item) => values.get(item));
      case 'MSET': {
        const pairs = [key, ...args];
        for (let i = 0; i < pairs.length; i += 2) {
          values.set(pairs[i], pairs[i + 1]);
          if (pairs[i].includes(':snapshot-state:')) snapshotRevocations.push(pairs[i + 1]);
        }
        return 'OK';
      }
      case 'SET':
        if (faults.rejectMirror && key.includes(':cache-policy-v3:')) return null;
        if (args.includes('NX') && values.has(key)) return null;
        values.set(key, args[0]);
        return 'OK';
      case 'SADD': add(key, args[0]); return 1;
      case 'SMEMBERS': return [...(sets.get(key) || [])];
      case 'EXPIRE': return 1;
      case 'ZREMRANGEBYSCORE': return 0;
      case 'ZRANGE': return [];
      case 'DEL': return remove([key, ...args]);
      case 'EVAL': {
        const count = Number(args[0]);
        const [state, value, index, generationIndex] = args.slice(1, count + 1);
        const argv = args.slice(count + 1);
        if (state.includes(':template-cache-mutation:')) return values.get(state) === argv[0] ? remove([state]) : 0;
        if (state.includes(':template-cache-epoch:')) {
          if ((values.get(state) || '') !== argv[0]) return 0;
          values.set(state, argv[1]);
          return 1;
        }
        if (state.includes(':report-page:v1:lease:')) return values.get(state) === argv[0] ? remove([state]) : 0;
        if (state.includes(':report-source-epoch:') || state.includes(':runtime-viewer-refresh:')) {
          const old = values.get(state);
          const now = Date.now();
          const last = Number(old?.split(':')[0] || 0);
          const cooldown = Number(argv[1]);
          if (argv[0] === '1' && last && now < last + cooldown) return [old, 'refresh-wait', last + cooldown - now];
          if (argv[0] !== '0') {
            const epoch = `${now}:${argv[2]}`;
            values.set(state, epoch);
            return [epoch, 'refresh', cooldown];
          }
          const epoch = old || `0:${argv[2]}`;
          values.set(state, epoch);
          return [epoch, 'read', 0];
        }
        if (state.includes(':source-v1:') || state.includes(':source-v2:')) {
          if (key.includes('verified-v2:stats')) return Array(9).fill(0);
          if (key.includes('verified-v2:hour')) return [Math.floor(Date.now() / 60000), '0', []];
          if (key.includes('verified-v2:result')) return 1;
          if (state.includes(':lease:')) return values.get(state) === argv[0] ? remove([state]) : 0;
          const check = key.includes('version ~= ARGV[i + 1]');
          if (check) faults.onSourceCheck?.();
          const now = Date.now() + faults.sourceTimeOffset;
          const readEntry = (id) => sourceEntries.get(`${state}:${id}`);
          const retained = (entry) => entry && (entry.retainUntil ?? entry.expiresAt) > now;
          if (check) {
            return Number(argv.every((arg, i) => {
              if (i % 2) return true;
              const entry = readEntry(arg);
              return retained(entry) && entry.freshUntil > now && entry.version === argv[i + 1];
            }));
          }
          const entryKey = `${state}:${argv[0]}`;
          const cached = readEntry(argv[0]);
          const alive = retained(cached);
          if (key.includes('return version')) {
            faults.onSourceMetadata?.(argv);
            return alive && cached.freshUntil > now && cached.startedAt >= Number(argv[1] ?? 0) ? cached.version : null;
          }
          if (key.includes('retainForMs') || key.includes('verified-v2:get')) {
            if (cached?.metadataOnly) return null;
            if (faults.missPinnedSource && argv[2]) {
              sourceEvents.push('pinned-miss');
              return null;
            }
            const fresh = alive && (cached.freshUntil ?? cached.expiresAt) > now &&
              (!argv[2] || cached.version === argv[2]) &&
              (argv[3] === undefined || cached.version && cached.startedAt >= Number(argv[3]));
            sourceEvents.push(fresh ? 'hit' : 'miss');
            if (!fresh) return null;
            faults.onSourceHit?.(cached);
            if (!cached.version) return JSON.stringify(cached);
            if (argv[1]) {
              cached.retainUntil = Math.max(cached.retainUntil, Math.min(cached.retentionCap, now + Number(argv[1])));
            }
            return [JSON.stringify(cached), cached.retainUntil];
          }
          if (key.includes('verified-v2:put')) {
            if (values.get(args[8]) !== argv[5]) return 'superseded';
            if (!argv[11]) {
              sourceEntries.set(entryKey, { version: argv[4], startedAt: Number(argv[1]), metadataOnly: true,
                freshUntil: Number(argv[3]), retainUntil: Number(argv[3]) });
              return ['entry_too_large', 0, Number(argv[9]), Number(argv[10]), 'bytes'];
            }
            const proposed = JSON.parse(argv[11]);
            proposed.retainUntil = Number(argv[2]);
            sourceEntries.set(entryKey, proposed);
            sourceEvents.push('store');
            return 'stored';
          }
          assert.equal(argv.length, count === 2 ? (argv[7] === 'ordered' ? 8 : 7) : 4);
          if (count === 2 && values.get(value) !== argv[6]) return 'superseded';
          if (!argv[3]) {
            sourceEntries.delete(entryKey);
            return 'entry_too_large';
          }
          const proposed = JSON.parse(argv[3]);
          if (count === 2) proposed.retainUntil = Number(argv[4]);
          if (alive && !proposed.readOrder && cached.startedAt >= proposed.startedAt) return 'superseded';
          sourceEntries.set(entryKey, proposed);
          sourceEvents.push('store');
          return 'stored';
        }
        if (state.includes(':runtime-result-generation:')) {
          if (count === 2 || count === 3) {
            assert.match(key, /SADD[\s\S]*PTTL[\s\S]*SET[\s\S]*return generation/);
            const generation = argv[2] === '1' ? argv[0] + (count === 3 ? ':' + command(['INCR', index]) : '') : values.get(state) || argv[0];
            add(value, argv[3]);
            values.set(state, generation);
            return generation;
          }
          if (count === 6) {
            assert.match(key, /redis\.call\('GET', KEYS\[6\]\) ~= ARGV\[9\] then return 0/);
            if (values.get(args[6]) !== argv[8]) return 0;
          }
          assert.ok(count === 5 || count === 6);
          assert.match(args[5], /:cache-policy-revision:/);
          assert.match(key, /revision ~= ARGV\[8\] then return -1/);
          assert.match(key, /GET[\s\S]*return 0[\s\S]*SADD[\s\S]*SET/);
          if (values.get(state) !== argv[0]) return 0;
          if (values.has(args[5]) && values.get(args[5]) !== argv[7]) return -1;
          if (argv[5] === '1') {
            if (!values.has(value)) return 0;
          } else {
            add(index, argv[3]);
          }
          add(generationIndex, argv[6]);
          values.set(value, argv[1]);
          return 1;
        }
        if (state.includes(':runtime-result-generation-index:')) {
          assert.equal(count, 1);
          assert.match(key, /SMEMBERS[\s\S]*DEL/);
          return remove([...(sets.get(state) || [])].map((id) => argv[0] + id).concat(state));
        }
        if (state.includes(':runtime-relation-generation:')) {
          if (key.includes('local generation')) {
            assert.match(key, /SET.*PX.*DEL/);
            assert.match(key, /ARGV\[3\] == '1' or not generation/);
            const generation = argv[2] === '1' ? argv[0] : values.get(state) || argv[0];
            values.set(state, generation);
            values.delete(value);
            events.push('begin');
            return generation;
          }
          if (count === 2 && /^return redis.call\('DEL'/.test(key)) {
            events.push('revoke');
            return remove([state, value]);
          }
          assert.match(key, /GET.*~= ARGV\[1\].*return 0.*SADD.*SET.*PX/);
          if (values.get(state) !== argv[0]) { events.push('write-rejected'); return 0; }
          add(index, argv[3]);
          values.set(value, argv[1]);
          events.push('write');
          return 1;
        }
        if (state.includes(':snapshot-state:') && key.includes('~= ARGV[1]')) {
          const keys = args.slice(1, count + 1);
          if (keys.some((item) => values.get(item) !== argv[0])) return 0;
          keys.forEach((item, i) => {
            if (argv[i + 1] === '-') values.delete(item);
            else values.set(item, argv[i + 1]);
          });
          return 1;
        }
        if ((count === 3 || count === 4) && state.includes(':snapshot-state:') && key.includes('SADD')) {
          if (redisNow() >= Number(argv[3])) return -1;
          const current = values.get(value);
          if ((values.get(state) ?? '') !== argv[0] ||
              (argv[4] === 'missing' ? current !== undefined : argv[4] !== 'value' || current !== argv[5])) return 0;
          if (count === 4) {
            const now = Date.now() + faults.sourceTimeOffset;
            for (let i = 7; i < argv.length; i += 2) {
              const entry = sourceEntries.get(`${generationIndex}:${argv[i]}`);
              if (!entry || entry.version !== argv[i + 1] || entry.freshUntil <= now || entry.retainUntil <= now) return -2;
            }
          }
          add(index, argv[2]);
          values.set(value, argv[1]);
          if (!values.has(state)) values.set(state, argv[6]);
          return 1;
        }
        throw new Error('Unexpected EVAL operation');
      }
      default: throw new Error('Unexpected Redis operation: ' + op);
    }
  };
  const server = net.createServer((socket) => {
    let input = Buffer.alloc(0);
    let sampledTime;
    socket.on('data', async (chunk) => {
      input = Buffer.concat([input, chunk]);
      const parsed = redisArguments(input);
      if (!parsed) return;
      input = input.subarray(parsed.offset);
      const { parts } = parsed;
      if (parts[0] === 'MGET' && parts[1].includes(':snapshot-state:')) {
        snapshotReads++;
        if (faults.snapshotRead === 'timeout') return;
        if (faults.snapshotRead === 'denied') {
          socket.end(`-NOPERM fixture-private-detail for ${parts[1]}\r\n`);
          return;
        }
        if (faults.snapshotRead === 'connection') { socket.end(); return; }
        if (faults.snapshotRead === 'unavailable') { socket.end('-LOADING fixture-private-detail\r\n'); return; }
      }
      if (faults.runtimeRead && parts[0] === 'GET' && parts[1].includes(':runtime:')) {
        socket.end('-ERR fixture backend unavailable\r\n');
        return;
      }
      if (faults.sourceUnavailable && parts[0] === 'EVAL' && /:(?:report-source-epoch|source-v[12]):/.test(parts[3] || '')) {
        socket.end('-ERR optional source cache unavailable\r\n');
        return;
      }
      if (parts[0] === 'TIME') {
        sampledTime = redisNow();
        if (faults.timeReplyDelay) await new Promise((resolve) => setTimeout(resolve, faults.timeReplyDelay));
        socket.write(reply([String(Math.floor(sampledTime / 1000)), String(sampledTime % 1000 * 1000)]));
        return;
      }
      if (parts[0] === 'EVAL' && parts[3].includes(':snapshot-state:') && parts[1].includes('SADD')) {
        assert.ok(sampledTime, 'snapshot EVAL uses the socket that sampled Redis TIME');
        assert.match(parts[1], /GET[\s\S]*TIME[\s\S]*ARGV\[4\][\s\S]*SADD[\s\S]*SET/);
        const attempt = { sampledTime, deadline: Number(parts[6 + Number(parts[2])]) };
        const ack = faults.commitAck;
        commits.push(attempt);
        await faults.beforeCommit?.(attempt);
        if (ack === 'denied') {
          socket.end("-NOPERM this user has no permissions to run the 'eval' command\r\n");
          return;
        }
        if (faults.sourceCommitFailure && parts[2] === '4') {
          assert.match(parts[1], /pcall\(sourceVersionsCurrent[\s\S]*return -4[\s\S]*return -3[\s\S]*SADD/);
          attempt.outcome = faults.sourceCommitFailure;
          socket.end(reply(attempt.outcome));
          return;
        }
        attempt.outcome = command(parts);
        if (ack === 'drop') socket.end();
        else if (ack === 'script-error') socket.end('-ERR ACL failure in script fixture\r\n');
        else if (ack !== 'hold') socket.end(reply(attempt.outcome));
        return;
      }
      socket.end(reply(command(parts)));
    });
  });
  await listen(server);
  t.after(() => close(server));
  return { origin: 'redis://127.0.0.1:' + server.address().port, values, events, sets, faults, commits, redisNow, sourceEntries, sourceEvents, snapshotRevocations,
    get snapshotReads() { return snapshotReads; } };
}

const rows = (...codes) => codes.map((Code, i) => ({ _id: i + 1, Code, Description: Code }));
const publishPath = (name) => '/templates/' + name + '/publish';
const readBaseline = (request, name, params = {}, token = 'editor') =>
  request(publishPath(name) + '?snapshotParams=' + encodeURIComponent(JSON.stringify(Object.entries(params))), { token });
const postPublish = (request, name, spec, publishBaseline, token = 'editor', params = {}) =>
  request(publishPath(name), { token, method: 'POST', body: { savedSpecHash: specHash(spec), params, publishBaseline } });
async function publish(request, name, spec, token = 'editor', params = {}) {
  const baseline = await readBaseline(request, name, params, token);
  assert.equal(baseline.status, 200, JSON.stringify(baseline.json));
  return postPublish(request, name, spec, baseline.json.publishBaseline, token, params);
}

const storageUnavailable = 'snapshot_storage_unavailable';
const privateRedisDetails = /fixture-private-(?:detail|session)|publication-test:|rediss?:\/\/|127\.0\.0\.1/i;

test('callReport preserves the direct domain diagnostic, but not metadata on access denial', async (t) => {
  const output = { fields: [{ name: 'Code', type: 'string' }], keys: ['Code'] };
  const cache = { scopeMode: 'permissionOnly' };
  const child = { version: 1, cache, steps: [{ ...SELECT, as: 'origin' },
    { type: 'expandRelations', as: 'items', from: 'origin', domain: 'Related', direction: 'direct', targetClass: 'Target' }],
    reportExports: [{ ...output, name: 'codes', source: 'items' }], result: { tables: [TABLE] } };
  const parent = { version: 1, cache, steps: [{ type: 'callReport', as: 'items', reportCode: 'Child',
    exportName: 'codes', output, bindings: {} }], result: { tables: [TABLE] } };
  let deny = false;
  const mock = await upstream(t, { Child: child, Parent: parent }, ({ pathname }) => {
    if (pathname.endsWith('/domains/Related')) return { data: { name: 'Related', active: true, _can_read: !deny,
      source: 'Asset', destination: 'Target', disabledDestinationDescendants: ['Target'] } };
    if (/classes\/(Asset|Target)$/.test(pathname)) return { data: { name: pathname.split('/').pop(), active: true, _can_read: true } };
  });
  const request = await backend(t, mock, null, { CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: '1' });
  const run = (code) => request('/templates/' + code + '/run?json=1', { token: 'reader' });
  const direct = await run('Child');
  const called = await run('Parent');
  assert.equal(direct.status, 422);
  assert.equal(called.status, 422);
  assert.equal(called.json.diagnostics.reportCall.report, 'Child');
  assert.deepEqual(called.json.diagnostics.classAccess, direct.json.diagnostics.classAccess);
  const issue = called.json.diagnostics.classAccess.accessIssue;
  assert.equal(issue.issue, 'domain_endpoint_disabled');
  assert.equal(issue.domain, 'Related');
  assert.equal(issue.stepAlias, 'items');
  assert.equal(issue.side, 'destination');
  deny = true;
  const denied = await run('Parent');
  assert.equal(denied.status, 403);
  assert.equal(denied.json.diagnostics?.classAccess, undefined);
  assert.doesNotMatch(JSON.stringify(denied.json), /Related|domain_endpoint_disabled/);
});

test('callReport rejects public snapshot writes without replacing a previous snapshot', async (t) => {
  const output = { fields: [{ name: 'Code', type: 'string' }], keys: ['Code'] };
  const original = { version: 1, steps: [SELECT], result: { tables: [TABLE] }, publish: SHARED };
  const child = { version: 1, steps: [SELECT], reportExports: [{ ...output, name: 'codes', source: 'items' }] };
  const parent = { ...original, steps: [{ type: 'callReport', as: 'items', reportCode: 'SourceExport',
    exportName: 'codes', output, bindings: {} }] };
  const templates = { SourceExport: child, Snapshot: original, Independent: original };
  let reads = 0;
  const redis = await redisFixture(t);
  const mock = await upstream(t, templates, async (url, _token, req) => {
    if (req.method === 'PUT' && url.pathname.endsWith('/Cst_QueryTemplate/cards/Snapshot')) {
      const body = [];
      for await (const chunk of req) body.push(chunk);
      const card = JSON.parse(Buffer.concat(body));
      templates.Snapshot = JSON.parse(card.SpecJson);
      return { data: { ...card, _id: 'Snapshot', _can_update: true } };
    }
    if (url.pathname.endsWith('/classes/Asset/cards')) {
      reads += 1;
      return { data: rows('original') };
    }
  });
  const request = await backend(t, mock, redis.origin, { CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: '0' });
  const published = await publish(request, 'Snapshot', original);
  assert.equal(published.status, 200, JSON.stringify(published.json));
  assert.equal((await publish(request, 'Independent', original)).status, 200);
  const baseline = await readBaseline(request, 'Snapshot');
  const publicPath = '/public-snapshots/Snapshot/run';
  const before = await request(publicPath);
  const initialReads = reads;
  assert.deepEqual(before.json.result.tables[0].rows, [{ Code: 'original' }]);
  templates.Snapshot = parent;
  const refreshPath = '/templates/Snapshot/refresh-snapshot';
  for (const failed of [
    await readBaseline(request, 'Snapshot'),
    await postPublish(request, 'Snapshot', parent, baseline.json.publishBaseline),
    await request('/templates/Snapshot/cache/clear', { token: 'editor', method: 'POST',
      body: { expectedSpecHash: specHash(parent), params: {} } }),
    await request(refreshPath, { token: 'editor' }),
    await request(refreshPath, { token: 'editor', method: 'POST',
      body: { expectedMode: 'shared', expectedSnapshotRevision: published.json.cache.snapshotRevision } })
  ]) {
    assert.equal(failed.status, 422, JSON.stringify(failed.json));
    assert.equal(failed.json.code, 'snapshot_report_call_unsupported', JSON.stringify(failed.json));
  }
  const after = await request(publicPath);
  assert.deepEqual(after.json.result, before.json.result);
  assert.equal(redis.commits.length, 2);
  assert.equal(reads, initialReads);

  const corrected = { ...parent, publish: { mode: 'dynamicUser' } };
  const save = await request('/templates/Snapshot', { token: 'editor', method: 'PUT',
    body: { code: 'Snapshot', spec: corrected, expectedSpecHash: specHash(parent) } });
  assert.equal(save.status, 200, JSON.stringify(save.json));
  assert.equal((await request(publicPath)).json.snapshotFound, false);
  assert.equal((await request('/public-snapshots/Independent/run')).json.snapshotFound, true);
});

test('callReport diagnostics correlate with the request and omit data at every capture level', async (t) => {
  const output = { fields: [{ name: 'Code', type: 'string' }], keys: ['Code'] };
  const child = { version: 1, params: { input: { type: 'string', required: true } }, steps: [SELECT],
    reportExports: [{ ...output, name: 'codes', source: 'items' }] };
  const parent = { version: 1, steps: [{ type: 'callReport', as: 'called', reportCode: 'CodesExport',
    exportName: 'codes', output, bindings: { input: { value: 'private-call-parameter' } } }],
  result: { tables: [{ name: 'called', columns: ['Code'] }] } };
  const mock = await upstream(t, { CodesExport: child, CodesViewer: parent }, (url) => {
    if (url.pathname.endsWith('/classes/Asset/cards')) return { data: rows('private-result-value') };
  });
  for (const mode of ['off', 'basic', 'verbose']) {
    const request = await backend(t, mock, null, { CMDP_DIAGNOSTIC_MODE: mode, CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: '0' });
    const id = 'call-diag-' + mode;
    const result = await request('/templates/CodesViewer/run', { token: 'editor', headers: { 'x-request-id': id } });
    assert.equal(result.status, 200, JSON.stringify(result.json));
    const logs = request.logs('diagnostic.report.call');
    if (mode === 'off') {
      assert.equal(logs.length, 0);
    } else {
      const matched = logs.find(({ requestId }) => requestId === id);
      assert.ok(matched, JSON.stringify(logs));
      assert.equal(matched.status, 'ok');
      assert.equal(matched.report, 'CodesExport');
      assert.doesNotMatch(JSON.stringify(matched), /private-(?:call-parameter|result-value)/);
    }
  }
});

test('personal refresh of a previously published callReport leaves the common export warm', async (t) => {
  const output = { fields: [{ name: 'Code', type: 'string' }], keys: ['Code'] };
  const source = { version: 1, steps: [SELECT], reportExports: [{ ...output, name: 'codes', source: 'items' }] };
  const parent = { version: 1, steps: [{ type: 'callReport', as: 'items', reportCode: 'Source',
    exportName: 'codes', output, bindings: {} }], result: { tables: [TABLE] } };
  const initial = { ...parent, steps: [SELECT], publish: STATIC };
  const templates = { Source: source, Viewer: parent, Snapshot: initial };
  let code = 'old';
  const redis = await redisFixture(t);
  const mock = await upstream(t, templates, (url) => {
    if (url.pathname.endsWith('/classes/Asset')) return { data: { name: 'Asset', active: true, _can_read: true } };
    if (url.pathname.endsWith('/classes/Asset/cards')) return { data: rows(code) };
  });
  const request = await backend(t, mock, redis.origin, { CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: '1' });
  const pub = await publish(request, 'Snapshot', initial);
  assert.equal(pub.status, 200, JSON.stringify(pub.json));
  // Represent a stored v40 snapshot, without bypassing this version's publication guard.
  templates.Snapshot = { ...parent, publish: STATIC };
  const snapshotKey = [...redis.values.keys()].find((key) => key.includes(':snapshot:'));
  const stored = JSON.parse(redis.values.get(snapshotKey));
  redis.values.set(snapshotKey, JSON.stringify({ ...stored, specHash: specHash(templates.Snapshot) }));
  const refreshPath = '/templates/Snapshot/refresh-snapshot';
  const capability = await request(refreshPath, { token: 'editor' });
  assert.equal(capability.status, 200, JSON.stringify(capability.json));
  assert.equal(capability.json.mode, 'personal');
  const read = () => request('/templates/Viewer/run', { token: 'editor' });
  assert.deepEqual((await read()).json.result.tables[0].rows, [{ Code: 'old' }]);
  const cached = await read();
  assert.equal(cached.json.result.trace[0].reportCall.cache, 'hit');

  code = 'fresh';
  const personal = await request(refreshPath, { token: 'editor', method: 'POST',
    body: { expectedMode: 'personal', expectedSnapshotRevision: capability.json.snapshotRevision } });
  assert.equal(personal.status, 200, JSON.stringify(personal.json));
  assert.deepEqual(personal.json.result.tables[0].rows, [{ Code: 'fresh' }]);
  const after = await read();
  assert.equal(after.json.result.trace[0].reportCall.cache, 'hit');
  assert.deepEqual(after.json.result.tables[0].rows, [{ Code: 'old' }]);
  assert.equal(redis.commits.length, 1);
});

test('Designer clears only one dynamic template across Redis-backed processes', async (t) => {
  const spec = { version: 1, steps: [SELECT], result: { tables: [TABLE] } };
  const redis = await redisFixture(t);
  let code = 'old';
  const entered = deferredSignal();
  const release = deferredSignal();
  const origin = await upstream(t, { Clearable: spec, Neighbor: spec, Racing: spec }, async (url, token) => {
    if (!url.pathname.endsWith('/Asset/cards')) return;
    const data = [{ _id: 1, Code: code }];
    if (token === 'racer') { entered.resolve(); await release.promise; }
    return { data };
  });
  const a = await backend(t, origin, redis.origin);
  const b = await backend(t, origin, redis.origin);
  const run = async (client, name) => {
    const result = await client(`/templates/${name}/run?json=1`, { token: 'editor' });
    assert.equal(result.status, 200, JSON.stringify(result.json));
    return result.json;
  };
  const clear = (token, expectedSpecHash = specHash(spec), withCsrf = true) =>
    a('/templates/Clearable/cache/clear', { method: 'POST', token, body: { expectedSpecHash }, withCsrf });
  await run(a, 'Clearable');
  await run(a, 'Neighbor');
  assert.equal((await run(b, 'Clearable')).cache.status, 'hit');
  code = 'fresh';
  assert.equal((await clear('reader')).status, 403);
  assert.equal((await clear('editor', '0'.repeat(64))).status, 409);
  assert.equal((await clear('editor', specHash(spec), false)).status, 403);
  const cleared = await clear('editor');
  assert.equal(cleared.status, 200, JSON.stringify(cleared.json));
  assert.equal(cleared.json.mode, 'dynamicUser');
  const fresh = await run(b, 'Clearable');
  assert.equal(fresh.cache.status, 'miss');
  assert.deepEqual(fresh.tables[0].rows, [{ Code: 'fresh' }]);
  assert.deepEqual((await run(b, 'Neighbor')).tables[0].rows, [{ Code: 'old' }]);
  const inFlight = a('/templates/Racing/run?json=1', { token: 'racer' });
  try {
    await Promise.race([entered.promise, inFlight.then((result) => assert.fail(JSON.stringify(result)))]);
    const rotated = await b('/templates/Racing/cache/clear', {
      method: 'POST', token: 'editor', body: { expectedSpecHash: specHash(spec) }
    });
    assert.equal(rotated.status, 200, JSON.stringify(rotated.json));
    code = 'after-race';
  } finally {
    release.resolve();
  }
  assert.equal((await inFlight).status, 409);
  assert.deepEqual((await run(b, 'Racing')).tables[0].rows, [{ Code: 'after-race' }]);
});

test('Designer rebuilds just the selected static snapshot and preserves it on failure', async (t) => {
  const spec = { version: 1, publish: { ...STATIC, paramsMode: 'exact' },
    steps: [SELECT], result: { tables: [TABLE] } };
  const redis = await redisFixture(t);
  let code = 'old';
  let denied = false;
  const origin = await upstream(t, { Rebuildable: spec }, (url) =>
    url.pathname.endsWith('/Asset/cards') ? denied ? { status: 403 } : { data: [{ _id: 1, Code: code }] } : undefined);
  const request = await backend(t, origin, redis.origin);
  const clear = (key) => request('/templates/Rebuildable/cache/clear', {
    method: 'POST', token: 'editor', body: { expectedSpecHash: specHash(spec), params: { key } }
  });
  const run = async (key) => {
    const result = await request('/public-snapshots/Rebuildable/run?' + new URLSearchParams({
      json: '1', snapshotParams: JSON.stringify([['key', key]])
    }));
    assert.equal(result.status, 200, JSON.stringify(result.json));
    return result.json.tables[0].rows;
  };
  for (const key of ['first', 'second']) {
    const initial = await publish(request, 'Rebuildable', spec, 'editor', { key });
    assert.equal(initial.status, 200, JSON.stringify(initial.json));
  }
  code = 'fresh';
  const rebuilt = await clear('first');
  assert.equal(rebuilt.status, 200, JSON.stringify(rebuilt.json));
  assert.equal(rebuilt.json.mode, 'staticSnapshot');
  assert.deepEqual(await run('first'), [{ Code: 'fresh' }]);
  assert.deepEqual(await run('second'), [{ Code: 'old' }]);
  assert.equal((await clear('absent')).status, 404);
  denied = true;
  assert.equal((await clear('first')).status, 403);
  assert.deepEqual(await run('first'), [{ Code: 'fresh' }]);
});

test('dynamic Clear cannot cross an in-flight Save on another backend process', async (t) => {
  const spec = { version: 1, steps: [SELECT], result: { tables: [TABLE] } };
  const redis = await redisFixture(t);
  const held = deferredSignal();
  const resume = deferredSignal();
  const origin = await upstream(t, { GuardedClear: spec }, async (url, _token, req) => {
    if (req.method !== 'PUT' || !url.pathname.endsWith('/Cst_QueryTemplate/cards/GuardedClear')) return;
    held.resolve();
    await resume.promise;
    return { data: templateCard('GuardedClear', spec, true) };
  });
  const a = await backend(t, origin, redis.origin);
  const b = await backend(t, origin, redis.origin);
  const save = a('/templates/GuardedClear', { method: 'PUT', token: 'editor',
    body: { code: 'GuardedClear', spec, description: 'new description', expectedSpecHash: specHash(spec) } });
  const clear = () => b('/templates/GuardedClear/cache/clear', { method: 'POST', token: 'editor',
    body: { expectedSpecHash: specHash(spec) } });
  try {
    await Promise.race([held.promise, save.then((result) => assert.fail(JSON.stringify(result)))]);
    const refused = await clear();
    assert.equal(refused.status, 409, JSON.stringify(refused.json));
    assert.equal(refused.json.reason, 'template_cache_mutation_busy');
  } finally {
    resume.resolve();
  }
  assert.equal((await save).status, 200);
  assert.equal((await clear()).status, 200);
});

test('CMDB model publication and shared refresh keep the old revision when a catalog is incomplete', async (t) => {
  const code = 'ModelCatalogCompleteness';
  const spec = {
    version: 1, kind: 'cmdbBuildView', publish: SHARED,
    cmdbBuildView: { rootClass: 'Asset', sections: ['classes', 'domains', 'lookups'] }
  };
  const domain = { name: 'AssetTarget', source: 'Asset', destination: 'Target' };
  let incomplete = '';
  const upstreamOrigin = await upstream(t, { [code]: spec }, ({ pathname }) => {
    if (pathname.endsWith('/domains')) return { data: [domain], total: incomplete === 'domains' ? 2 : 1 };
    if (pathname.endsWith('/domains/AssetTarget')) return { data: domain };
    if (pathname.endsWith('/classes/Asset/attributes')) {
      return { data: [{ name: 'Status', type: 'lookup', lookupType: 'Statuses' }], total: incomplete === 'attributes' ? 2 : 1 };
    }
    if (pathname.endsWith('/lookup_types')) {
      return { data: [{ name: 'Statuses' }], total: incomplete === 'lookups' ? 2 : 1 };
    }
    if (pathname.endsWith('/lookup_types/Statuses/values')) return { data: [{ _id: 1, code: 'active', description: 'Active' }] };
  });
  const redis = await redisFixture(t);
  const request = await backend(t, upstreamOrigin, redis.origin);
  const initial = await publish(request, code, spec);
  assert.equal(initial.status, 200, JSON.stringify(initial.json));
  const read = () => request('/public-snapshots/' + code + '/run?json=1');
  const before = await read();
  const revision = before.json.cache.snapshotRevision;
  assert.ok(revision);
  assert.match(before.json.html, /AssetTarget/);
  for (const catalog of ['domains', 'attributes', 'lookups']) {
    incomplete = catalog;
    for (const result of [
      await publish(request, code, spec),
      await request('/templates/' + code + '/refresh-snapshot', {
        method: 'POST', token: 'editor', body: { expectedMode: 'shared', expectedSnapshotRevision: revision }
      })
    ]) {
      assert.equal(result.status, 422, JSON.stringify(result.json));
      assert.equal(result.json.reason, 'table_result_incomplete');
      assert.ok(result.json.diagnostics?.limits?.length, JSON.stringify(result.json));
    }
    assert.deepEqual(await read(), before);
  }
});

test('CMDB model class-only reports distinguish access denial from a readable empty catalog', async (t) => {
  const code = 'ModelClassAccess';
  const spec = { version: 1, kind: 'cmdbBuildView', publish: { mode: 'dynamicUser' },
    cmdbBuildView: { sections: ['classes'] } };
  let classStatus = 200;
  const mock = await upstream(t, { [code]: spec }, ({ pathname }) => {
    if (pathname.endsWith('/classes')) return { status: classStatus, data: [], total: 0 };
  });
  const request = await backend(t, mock);
  const path = '/templates/' + code + '/run?json=true&noCache=1';
  const empty = await request(path, { token: 'reader' });
  assert.equal(empty.status, 200, JSON.stringify(empty.json));
  assert.equal(empty.json.success, true);
  for (classStatus of [401, 403]) {
    const denied = await request(path, { token: 'reader' });
    assert.equal(denied.status, 403, JSON.stringify(denied.json));
    assert.equal(denied.json.reason, 'data_access_denied');
    assert.equal(denied.json.cmdbuildStatus, classStatus);
    assert.equal(denied.json.html, undefined);
  }
});

test('CMDB model uses original labels on translation 403 but denies translation 401 and core catalog 403', async (t) => {
  const code = 'ModelTranslationAccess';
  const dynamicCode = code + 'Dynamic';
  const spec = { version: 1, kind: 'cmdbBuildView', publish: SHARED,
    cmdbBuildView: { sections: ['classes', 'domains', 'lookups'] } };
  const dynamicSpec = { ...spec, publish: { mode: 'dynamicUser' } };
  let translationStatus = 403;
  let domainStatus = 200;
  const mock = await upstream(t, { [code]: spec, [dynamicCode]: dynamicSpec }, ({ pathname }) => {
    if (pathname.endsWith('/translations')) return { status: translationStatus };
    if (pathname.endsWith('/classes')) return { data: [{ name: 'Asset', description: 'Original Asset Label', active: true }] };
    if (pathname.endsWith('/domains')) return { status: domainStatus };
  });
  const redis = await redisFixture(t);
  const request = await backend(t, mock, redis.origin);
  const readDynamic = () => request('/templates/' + dynamicCode + '/run?json=true&noCache=1', { token: 'reader' });
  const readSnapshot = () => request('/public-snapshots/' + code + '/run?json=1');
  const dynamic = await readDynamic();
  assert.equal(dynamic.status, 200, JSON.stringify(dynamic.json));
  assert.match(dynamic.json.html, /Original Asset Label/);
  const published = await publish(request, code, spec);
  assert.equal(published.status, 200, JSON.stringify(published.json));
  const before = await readSnapshot();
  assert.match(before.json.html, /Original Asset Label/);
  const revision = before.json.cache.snapshotRevision;
  assert.ok(revision);
  const refresh = () => request('/templates/' + code + '/refresh-snapshot', {
    method: 'POST', token: 'editor', body: { expectedMode: 'shared', expectedSnapshotRevision: revision }
  });
  for (const [translation, domain, upstreamStatus] of [[401, 200, 401], [403, 403, 403]]) {
    translationStatus = translation;
    domainStatus = domain;
    const denied = await readDynamic();
    assert.equal(denied.status, 403, JSON.stringify(denied.json));
    assert.equal(denied.json.reason, 'data_access_denied');
    assert.equal(denied.json.cmdbuildStatus, upstreamStatus);
    assert.equal(denied.json.html, undefined);
    for (const rejected of [await publish(request, code, spec), await refresh()]) {
      assert.equal(rejected.status, 403, JSON.stringify(rejected.json));
      assert.equal(rejected.json.reason, 'data_access_denied');
    }
    assert.deepEqual(await readSnapshot(), before);
  }
});

function snapshotStorageFailure(response, phase, cause) {
  assert.equal(response.status, 503, JSON.stringify(response));
  assert.equal(response.json.success, false);
  assert.equal(response.json.code, storageUnavailable);
  assert.equal(response.json.reason, storageUnavailable);
  const info = response.json.diagnostics?.snapshotStorage;
  assert.ok(info, JSON.stringify(response.json));
  assert.deepEqual(Object.keys(response.json.diagnostics), ['snapshotStorage']);
  assert.deepEqual(Object.keys(info).sort(), ['phase', 'cause',
    ...(cause === 'timeout' ? ['timeoutMs'] : cause === 'backoff' ? ['retryAfterMs', 'rootFailure'] : [])].sort());
  assert.equal(info.phase, phase);
  assert.equal(info.cause, cause);
  assert.doesNotMatch(JSON.stringify(response.json), privateRedisDetails);
  return info;
}

function assertRootFailure(rootFailure, cause, timeoutMs) {
  const { incidentId, failedAt } = rootFailure;
  assert.match(incidentId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  assert.match(failedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/);
  assert.equal(new Date(failedAt).toISOString(), failedAt.replace(/(:\d{2})Z$/, '$1.000Z'));
  assert.deepEqual(rootFailure, { incidentId, cause, failedAt, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
}

function assertRedisIncident(logs, requestId, rootFailure) {
  assert.equal(logs.length, 1, 'only the initial Redis failure should emit redis.unavailable');
  const [event] = logs;
  assert.equal(event.requestId, requestId);
  assert.deepEqual(event.redisFailure, { ...rootFailure, operation: 'MGET' });
  assert.doesNotMatch(JSON.stringify(event), privateRedisDetails);
  return event;
}

test('snapshot read diagnostics preserve timeout, fast backoff, and fail-closed initial HTML', async (t) => {
  const redis = await redisFixture(t);
  const syslog = await syslogFixture(t);
  const code = 'ReadTimeout';
  const spec = { version: 1, steps: [SELECT], result: { tables: [TABLE] }, publish: STATIC };
  const calls = [];
  const mock = await upstream(t, { [code]: spec, Dynamic: { ...spec, publish: { mode: 'dynamic' } } }, (url) => {
    calls.push(url.pathname);
  });
  const timeoutMs = 140;
  const retryAfterMs = 10000;
  const env = { CMDBDYNAMIC_REDIS_TIMEOUT_MS: String(timeoutMs), CMDBDYNAMIC_REDIS_RETRY_AFTER_MS: String(retryAfterMs),
    CMDP_LOG_LEVEL: 'warn', CMDP_LOG_FORMAT: 'json' };
  const request = await backend(t, mock, redis.origin, { ...env, ...syslog.env });
  const baseline = await readBaseline(request, code);
  assert.equal(baseline.status, 200, JSON.stringify(baseline));
  const uiRequest = await backend(t, mock, redis.origin, env);
  const publicPath = '/public-snapshots/' + code + '/run';
  const uiPath = '/cmdbuild/dynamicpages/ui/run/' + code;
  const publicCallsBefore = calls.length;
  const readsBefore = redis.snapshotReads;
  redis.faults.snapshotRead = 'timeout';

  const failedAfter = Date.now();
  const failure = await request(publicPath + '?d2=true', { headers: { 'x-request-id': 'snapshot-timeout-test' } });
  const failedBefore = Date.now();
  const timeout = snapshotStorageFailure(failure, 'snapshot_read', 'timeout');
  assert.equal(timeout.timeoutMs, timeoutMs);

  const html = await uiRequest(uiPath + '?cmdpLang=ru', { headers: {
    'x-request-id': 'snapshot-html-<check>', 'accept-language': 'en-US'
  } });
  assert.equal(html.status, 503);
  assert.match(html.html, /<html lang="ru">/);
  assert.match(html.html, /Хранилище опубликованных отчётов/);
  assert.match(html.html, /Время ожидания/);
  assert.match(html.html, /snapshot-html-&lt;check&gt;/);
  assert.doesNotMatch(html.html, /snapshot-html-<check>|publication-test:|redis:\/\/|127\.0\.0\.1/i);
  assert.equal(redis.snapshotReads, readsBefore + 2);

  const backoff = await request(publicPath, { headers: { 'x-request-id': 'snapshot-backoff-test' } });
  const backoffInfo = snapshotStorageFailure(backoff, 'snapshot_read', 'backoff');
  assert.ok(backoffInfo.retryAfterMs > 0 && backoffInfo.retryAfterMs <= retryAfterMs);
  const { rootFailure } = backoffInfo;
  assertRootFailure(rootFailure, 'timeout', timeoutMs);
  assert.ok(Date.parse(rootFailure.failedAt) >= failedAfter && Date.parse(rootFailure.failedAt) <= failedBefore);
  for (const name of ['Dynamic', 'Unknown']) {
    const path = '/public-snapshots/' + name + '/run';
    const response = await request(path, { token: 'editor' });
    assert.deepEqual(snapshotStorageFailure(response, 'snapshot_read', 'backoff').rootFailure, rootFailure);
    assert.deepEqual({ ...response.json, diagnostics: {} }, { ...backoff.json, diagnostics: {} });
  }
  const english = await uiRequest(uiPath, { headers: { 'accept-language': 'en-US' } });
  assert.equal(english.status, 503);
  assert.match(english.html, /<html lang="en">/);
  assert.match(english.html, /Published report storage is temporarily unavailable/);
  let uiRootFailure;
  for (const query of ['?json=true', '?d2=true']) {
    const info = snapshotStorageFailure(await uiRequest(uiPath + query, { token: 'editor' }), 'snapshot_read', 'backoff');
    uiRootFailure ??= info.rootFailure;
    assert.deepEqual(info.rootFailure, uiRootFailure);
  }
  assertRootFailure(uiRootFailure, 'timeout', timeoutMs);
  assert.notEqual(uiRootFailure.incidentId, rootFailure.incidentId);
  assert.equal(calls.length, publicCallsBefore, 'outage must not query CMDBuild, even when a cookie is present');
  for (const [response, phase] of [
    [await request('/templates/' + code + '/run', { token: 'editor' }), 'snapshot_read'],
    [await readBaseline(request, code), 'publication_baseline'],
    [await postPublish(request, code, spec, baseline.json.publishBaseline), 'publication_baseline']
  ]) {
    assert.deepEqual(snapshotStorageFailure(response, phase, 'backoff').rootFailure, rootFailure);
  }
  assert.equal(redis.snapshotReads, readsBefore + 2, 'backoff must not dispatch Redis commands');
  assert.equal(redis.commits.length, 0);

  const stdoutIncident = assertRedisIncident(request.logs('redis.unavailable'), 'snapshot-timeout-test', rootFailure);
  const syslogIncidents = () => syslog.events.filter(({ event }) => event === 'redis.unavailable');
  const syslogDeadline = Date.now() + 2000;
  while (!syslogIncidents().length && Date.now() < syslogDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual(syslogIncidents(), [stdoutIncident], 'UDP syslog must receive the same structured incident as stdout');

  for (const [read, requestId, expected] of [
    [request, 'snapshot-timeout-test', timeout], [request, 'snapshot-backoff-test', backoffInfo],
    [uiRequest, 'snapshot-html-<check>', timeout]
  ]) {
    const matching = read.snapshotReadLogs().filter((event) => event.requestId === requestId);
    assert.equal(matching.length, 1);
    assert.deepEqual(matching[0].snapshotStorage, expected);
    assert.deepEqual(Object.keys(matching[0]).sort(), ['event', 'level', 'requestId', 'service', 'snapshotStorage', 'time']);
  }
});

test('snapshot read diagnostics distinguish a missing snapshot from invalid stored state and payload', async (t) => {
  const redis = await redisFixture(t);
  const code = 'BrokenSnapshot';
  const spec = { version: 1, steps: [SELECT], result: { tables: [TABLE] }, publish: STATIC };
  const mock = await upstream(t, { [code]: spec }, (url) => {
    if (url.pathname.endsWith('/classes/Asset/cards')) return { data: rows('original') };
  });
  const request = await backend(t, mock, redis.origin);
  const publicPath = '/public-snapshots/' + code + '/run';
  const missing = await request(publicPath);
  assert.equal(missing.status, 200);
  assert.equal(missing.json.snapshotFound, false);
  assert.equal(missing.json.diagnostics, undefined);
  const baseline = await readBaseline(request, code);
  assert.equal(baseline.status, 200);
  assert.equal(baseline.json.snapshotRevision, null);
  assert.equal((await postPublish(request, code, spec, baseline.json.publishBaseline)).status, 200);
  const stateKey = [...redis.values.keys()].find((key) => key.includes(':snapshot-state:'));
  const snapshotKey = [...redis.values.keys()].find((key) => key.includes(':snapshot:'));
  const state = redis.values.get(stateKey);
  const snapshot = redis.values.get(snapshotKey);

  for (const [key, invalid] of [[stateKey, 'fixture-private-detail'], [snapshotKey, 'fixture-private-detail'],
    [snapshotKey, ''], [snapshotKey, 'null']]) {
    const previous = redis.values.get(key);
    redis.values.set(key, invalid);
    snapshotStorageFailure(await request(publicPath), 'snapshot_read', 'invalid_snapshot');
    snapshotStorageFailure(await readBaseline(request, code), 'publication_baseline', 'invalid_snapshot');
    redis.values.set(key, previous);
  }
  redis.values.delete(snapshotKey);
  const missingPayload = await request(publicPath);
  assert.equal(missingPayload.status, 200);
  assert.equal(missingPayload.json.snapshotFound, false);
  redis.values.set(snapshotKey, snapshot);
  redis.values.set(stateKey, 'ready:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
  const stale = await request(publicPath);
  assert.equal(stale.status, 200);
  assert.equal(stale.json.snapshotFound, false);
  redis.values.set(stateKey, state);
  assert.equal((await request(publicPath)).json.snapshotFound, true, 'corrupt reads must not start a Redis pause');
});

test('snapshot read diagnostics retain the initial ACL, connection, unavailable, and default timeout incidents', async (t) => {
  const redis = await redisFixture(t);
  const spec = { version: 1, steps: [SELECT], result: { tables: [TABLE] }, publish: STATIC };
  const mock = await upstream(t, { RedisReadFailure: spec }, () => {});
  for (const [fault, cause, timeoutMs] of [
    ['denied', 'access_denied'], ['connection', 'connection'], ['unavailable', 'unavailable'], ['timeout', 'timeout', 2000]
  ]) {
    await t.test(cause, async (t) => {
      const request = await backend(t, mock, redis.origin, {
        CMDBDYNAMIC_REDIS_TIMEOUT_MS: undefined, CMDBDYNAMIC_REDIS_RETRY_AFTER_MS: '10000',
        CMDP_LOG_LEVEL: 'warn', CMDP_LOG_FORMAT: 'json'
      });
      redis.faults.snapshotRead = fault;
      const path = publishPath('RedisReadFailure');
      const token = 'fixture-private-session';
      const requestId = 'snapshot-read-' + fault;
      const readsBefore = redis.snapshotReads;
      const response = await request(path, { token, headers: { 'x-request-id': requestId } });
      const diagnostics = snapshotStorageFailure(response, 'publication_baseline', cause);
      assert.equal(diagnostics.timeoutMs, timeoutMs);
      const { rootFailure } = snapshotStorageFailure(await request(path, { token }), 'publication_baseline', 'backoff');
      assertRootFailure(rootFailure, cause, timeoutMs);
      assert.equal(redis.snapshotReads, readsBefore + 1, 'backoff must not dispatch another snapshot read');
      assertRedisIncident(request.logs('redis.unavailable'), requestId, rootFailure);
      const matching = request.snapshotReadLogs().filter((event) => event.requestId === requestId);
      assert.equal(matching.length, 1);
      assert.deepEqual(matching[0].snapshotStorage, diagnostics);
      assert.doesNotMatch(JSON.stringify(matching[0]), privateRedisDetails);
    });
  }
});

test('invalid deployment row ceilings refuse startup and name the offending variable', { timeout: 5000 }, async (t) => {
  for (const [ordinary, paged, expected] of [
    ['0', '7', 'CMDP_EXECUTION_MAX_ROWS_ABSOLUTE'],
    ['4', '', 'CMDP_LARGE_TABLE_MAX_ROWS'],
    ['4', 'not-a-number', 'CMDP_LARGE_TABLE_MAX_ROWS']
  ]) {
    const child = spawn(process.execPath, ['scripts/dev-proxy-server.mjs'], {
      env: { ...process.env, CMDP_EXECUTION_MAX_ROWS_ABSOLUTE: ordinary, CMDP_LARGE_TABLE_MAX_ROWS: paged,
        CMDP_LOG_TARGETS: 'stdout' }, stdio: ['ignore', 'pipe', 'pipe']
    });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    const output = [];
    child.stdout.on('data', (chunk) => output.push(chunk));
    child.stderr.on('data', (chunk) => output.push(chunk));
    const [code] = await once(child, 'close');
    const logs = Buffer.concat(output).toString();
    assert.equal(code, 1, logs);
    assert.match(logs, /app\.config_invalid/);
    assert.match(logs, new RegExp(expected));
  }
});

test('snapshot publication applies configured row ceilings and diagnoses explicit step limits', async (t) => {
  const ordinaryCap = 4;
  const pagedCap = 7;
  const stepLabel = 'Select report assets';
  const spec = (table, limit) => ({
    version: 1,
    steps: [{ ...SELECT, title: stepLabel, scanLimit: pagedCap + 1, ...(limit === undefined ? {} : { limit }) }],
    result: { tables: [table] }, publish: SHARED
  });
  const templates = {
    Ordinary: spec(TABLE),
    OrdinaryConflict: spec(TABLE, pagedCap + 1),
    ExplicitLower: spec(TABLE, 3),
    Paged: spec(PAGED),
    PagedConflict: spec(PAGED, pagedCap + 1)
  };
  const matching = {
    ...spec(TABLE, ordinaryCap + 1),
    result: { tables: [{ ...TABLE, name: 'view', published: true }] }
  };
  matching.steps = [...matching.steps,
    { ...SELECT, as: 'other', limit: 1, filters: [{ path: 'Code', op: 'equals', value: 'missing' }] },
    { type: 'unionRows', as: 'combined', from: 'items', with: 'other', on: 'Code', title: 'Matched assets' },
    { type: 'enrichRows', as: 'view', from: 'combined', purpose: 'viewComposer', columns: [{ path: 'Code', as: 'Code' }] }];
  templates.Matching = matching;
  templates.MatchingPaged = { ...matching, result: { tables: [
    { ...matching.result.tables[0], presentation: { largeTable: { mode: 'all' } } }
  ] } };
  const redis = await redisFixture(t);
  let total = 0;
  let sourceReads = 0;
  const mock = await upstream(t, templates, (url) => {
    if (url.pathname.endsWith('/Cst_QueryToolConfig/cards')) return { data: [{
      _id: 1, Code: ROOT, RootCode: ROOT, Active: true,
      RuntimeConfigJson: JSON.stringify({ executionLimits: { maxRowsDefault: 2, maxRowsMax: ordinaryCap, maxSelectionScanRowsDefault: pagedCap, reportPageSize: 3 } })
    }] };
    if (!/\/classes\/Asset\/cards(?:\/|$)/.test(url.pathname)) return;
    sourceReads += 1;
    const offset = Number(url.searchParams.get('start') || 0);
    const limit = Number(url.searchParams.get('limit') || total);
    const data = rows(...Array.from({ length: total }, (_, i) => 'asset-' + (i + 1)));
    return { data: data.slice(offset, offset + limit), total };
  });
  const request = await backend(t, mock, redis.origin, {
    CMDP_EXECUTION_MAX_ROWS_ABSOLUTE: '3', CMDP_LARGE_TABLE_MAX_ROWS: String(pagedCap)
  });
  const publishTemplate = (code) => publish(request, code, templates[code]);
  const publicRun = (code, query = 'json=true') => request('/public-snapshots/' + code + '/run?' + query);
  const assertRowLimit = ({ status, json }, expected) => {
    assert.equal(status, 422, JSON.stringify(json));
    assert.equal(json.code, 'table_result_incomplete');
    assert.equal(json.result, undefined);
    assert.equal(json.tableView, undefined);
    const diagnostic = json.diagnostics?.limits?.find(({ limitName }) => limitName === 'maxRows');
    assert.ok(diagnostic, JSON.stringify(json));
    for (const [key, value] of Object.entries({
      table: 'items', phase: 'rows', stepAlias: 'items', sourceLabel: stepLabel, stepLabel, ...expected
    })) {
      assert.deepEqual(diagnostic[key], value, `${key}: ${JSON.stringify(diagnostic)}`);
    }
  };

  await t.test('ordinary publication switches to an indexed snapshot only above the threshold', async () => {
    total = ordinaryCap;
    const published = await publishTemplate('Ordinary');
    assert.equal(published.status, 200, JSON.stringify(published.json));
    const before = await publicRun('Ordinary');
    assert.equal(before.status, 200);
    assert.deepEqual(before.json.tables[0].rows, Array.from({ length: ordinaryCap }, (_, i) => ({ Code: 'asset-' + (i + 1) })));
    assert.equal((await publicRun('Ordinary', 'cmdpTableShell=1')).json.tableView, undefined);
    total += 1;
    const next = await publishTemplate('Ordinary');
    assert.equal(next.status, 200, JSON.stringify(next.json));
    const shell = (await publicRun('Ordinary', 'cmdpTableShell=1')).json;
    assert.equal(shell.result.tables[0].autoPageThreshold, ordinaryCap);
    assert.deepEqual(shell.result.tables[0].rows, []);
    const last = await togglePage(request, 'public-snapshots', 'Ordinary',
      { snapshotRevision: shell.tableView.snapshotRevision, offset: total - 1, limit: 1 });
    assert.equal(last.json.table.rows[0].Code, 'asset-' + total);
    assert.equal((await publicRun('Ordinary')).json.tables[0].rows.length, total);
    const previous = await publicRun('Ordinary');
    total = pagedCap + 1;
    assert.equal((await publishTemplate('Ordinary')).status, 422);
    assert.deepEqual(await publicRun('Ordinary'), previous);
  });

  await t.test('ordinary and paged configuration conflicts fail before reading source data', async () => {
    total = 1;
    const readsBefore = sourceReads;
    const commitsBefore = redis.commits.length;
    for (const [code, rowLimitMode, cap, cause, canUseLargeTable] of [
      ['OrdinaryConflict', 'ordinary', pagedCap, 'runtimeMaximum', false],
      ['PagedConflict', 'paged', pagedCap, 'pagedCeiling', false]
    ]) {
      assertRowLimit(await publishTemplate(code), {
        rowLimitMode, reason: 'row_limit_configuration_conflict', requested: cap + 1, effectiveLimit: cap,
        rowLimitCauses: [cause], canUseLargeTable, observed: undefined, truncated: false
      });
      assert.equal(sourceReads, readsBefore, `${code} must not read source data`);
      assert.equal(redis.commits.length, commitsBefore, `${code} must not commit a snapshot`);
    }
  });

  await t.test('a lower explicit step limit aborts refresh and preserves the prior snapshot', async () => {
    total = 3;
    const published = await publishTemplate('ExplicitLower');
    assert.equal(published.status, 200, JSON.stringify(published.json));
    const before = await publicRun('ExplicitLower');
    assert.equal(before.status, 200);
    const expectedSnapshotRevision = before.json.cache.snapshotRevision;
    assert.ok(expectedSnapshotRevision);
    const readsBefore = sourceReads;
    const commitsBefore = redis.commits.length;
    total += 1;
    const refresh = await request('/templates/ExplicitLower/refresh-snapshot', {
      token: 'editor', method: 'POST', body: { expectedMode: 'shared', expectedSnapshotRevision }
    });
    assertRowLimit(refresh, {
      rowLimitMode: 'ordinary', reason: 'limit_exceeded', requested: 3, effectiveLimit: 3, observed: total,
      rowLimitCauses: ['stepLimit']
    });
    assert.ok(sourceReads > readsBefore, 'a valid lower limit is enforced on the actual result');
    assert.equal(redis.commits.length, commitsBefore);
    assert.deepEqual(await publicRun('ExplicitLower'), before);
  });

  await t.test('a matching input uses the same row budget regardless of presentation', async () => {
    total = ordinaryCap + 1;
    const automatic = await publishTemplate('Matching');
    assert.equal(automatic.status, 200, JSON.stringify(automatic.json));
    assert.equal(automatic.json.result.tables[0].rows.length, total);
    const published = await publishTemplate('MatchingPaged');
    assert.equal(published.status, 200, JSON.stringify(published.json));
    assert.equal(published.json.result.tables[0].rows.length, total);
  });

  await t.test('paged steps inherit the paged ceiling and publish every row up to that ceiling', async () => {
    total = pagedCap;
    const published = await publishTemplate('Paged');
    assert.equal(published.status, 200, JSON.stringify(published.json));
    const shell = await publicRun('Paged', 'cmdpTableShell=1');
    assert.equal(shell.status, 200);
    assert.equal(shell.json.tableView.pageSize, 3, 'the viewer uses the snapshot page size, not the publication row ceiling');
    const snapshotRevision = shell.json.tableView.snapshotRevision;
    const pagePath = '/public-snapshots/Paged/table-page?cmdpTable=' + encodeURIComponent(JSON.stringify({
      table: 'items', op: 'rows', offset: pagedCap - 1, limit: 1, snapshotRevision
    }));
    const lastPage = await request(pagePath);
    assert.equal(lastPage.status, 200);
    assert.equal(lastPage.json.total, pagedCap);
    assert.equal(lastPage.json.incomplete, false);
    assert.deepEqual(lastPage.json.table.rows, [{ Code: 'asset-' + pagedCap }]);
    total += 1;
    const over = await publishTemplate('Paged');
    assert.equal(over.status, 422);
    assert.ok(over.json.diagnostics.limits.some((entry) => entry.limitName === 'maxSelectionScanRows' &&
      entry.effectiveLimit === pagedCap && entry.observed === pagedCap && entry.total === total));
    assert.deepEqual(await publicRun('Paged', 'cmdpTableShell=1'), shell);
    assert.deepEqual(await request(pagePath), lastPage);
  });
});

test('automatic views follow accepted refreshes in every cache mode without class access caching', async (t) => {
  for (const storage of ['memory', 'redis']) await t.test(storage, async (t) => {
    const redis = storage === 'redis' ? await redisFixture(t) : null;
    const templates = {
      Private: { version: 1, cache: { scopeMode: 'privateUser' }, steps: [SELECT], result: { tables: [TABLE] } },
      Permission: { version: 1, cache: { scopeMode: 'permissionOnly' }, steps: [SELECT], result: { tables: [TABLE] } },
      Visibility: { version: 1, cache: { scopeMode: 'visibilityHash' }, steps: [SELECT], result: { tables: [TABLE] } },
      Related: { version: 1, steps: [SELECT, { type: 'expandRelations', as: 'related', from: 'items',
        domain: 'AssetTarget', targetClass: 'Target', targetColumns: ['Code'] }],
        result: { tables: [{ ...TABLE, name: 'related' }] } }
    };
    templates.Restricted = { ...templates.Related, cache: { scopeMode: 'privateUser' }, execution: { requireSourceRestriction: true },
      steps: [{ ...SELECT, filters: [{ path: '_id', op: 'in', value: [1, 2, 3] }] }, templates.Related.steps[1]] };
    let marker;
    const origin = await upstream(t, templates, ({ pathname }) => {
      if (pathname.endsWith('/Cst_QueryToolConfig/cards')) return { data: [{ Code: ROOT,
        RuntimeConfigJson: JSON.stringify({ runtimeCache: { refreshCooldownSec: 60 } }) }] };
      if (pathname.endsWith('/Asset/cards')) return { data: [1, 2, 3].map((_id) => ({ _id, Code: marker + _id })) };
      if (pathname.endsWith('/domains/AssetTarget')) return { data: { name: 'AssetTarget', source: 'Asset', destination: 'Target' } };
      const id = Number(/\/cards\/(\d+)/.exec(pathname)?.[1]);
      if (pathname.endsWith('/relations')) return { data: [{ domain: 'AssetTarget', _sourceType: 'Asset', _sourceId: id,
        _destinationType: 'Target', _destinationId: id, _destinationCode: marker + id }] };
      if (pathname.includes('/Target/cards/')) return { data: { _id: id, Code: marker + id } };
    });
    const env = { CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: '0', CMDP_EXECUTION_MAX_ROWS_ABSOLUTE: '2' };
    const a = await backend(t, origin, redis?.origin, env);
    const b = redis ? await backend(t, origin, redis.origin, env) : a;
    for (const [code, spec] of Object.entries(templates)) await t.test(code, async () => {
      const table = spec.result.tables[0].name;
      const bypass = code === 'Restricted';
      const shared = code === 'Permission' || code === 'Visibility';
      const path = '/templates/' + code + '/run?cmdpTableShell=1';
      const run = async (request, expected, body, token = 'editor') => {
        const response = await request(path, { token, ...(body ? { method: 'POST', body } : {}) });
        assert.equal(response.status, 200, JSON.stringify(response.json));
        assert.equal(response.json.cache.status, expected);
        if (expected !== 'refresh-wait') {
          assert.ok(response.json.tableView?.viewId);
          if (shared) assert.equal(response.json.cache.scopeMode, spec.cache.scopeMode);
        }
        return response.json.tableView?.viewId;
      };
      const page = (request, viewId, token = 'editor') =>
        togglePage(request, 'templates', code, { table, viewId, offset: 2, limit: 1 }, { token });
      marker = 'old';
      const first = await run(a, bypass ? 'bypass' : 'miss');
      const hit = await run(a, bypass ? 'bypass' : 'hit');
      const other = !shared && await run(a, bypass ? 'bypass' : 'miss', undefined, 'other');
      assert.equal((await page(a, hit)).json.table.rows[0].Code, 'old3');
      // A value change also changes the visibilityHash result key.
      marker = 'new';
      const fresh = await run(b, 'force-refresh', { forceRefresh: true });
      for (const viewId of [first, hit]) {
        const stale = await page(a, viewId);
        assert.equal(stale.status, 409, JSON.stringify(stale.json));
        assert.equal(stale.json.reason, 'table_view_expired');
      }
      if (other) assert.equal((await page(a, other, 'other')).json.table.rows[0].Code, 'old3');
      if (!bypass || redis) await run(b, 'refresh-wait', { refresh: true });
      assert.equal((await page(b, fresh)).json.table.rows[0].Code, 'new3');
      if (shared) {
        await run(a, 'force-refresh', { forceRefresh: true });
        assert.equal((await page(b, fresh)).status, 409, 'refresh without a value change must expire the view too');
      }
    });
  });
});

test('automatic views reject a private build overtaken by an accepted refresh', async (t) => {
  const entered = deferredSignal();
  const release = deferredSignal();
  const spec = { version: 1, cache: { scopeMode: 'privateUser' }, steps: [SELECT], result: { tables: [TABLE] } };
  let first = true;
  const origin = await upstream(t, { Racing: spec }, async ({ pathname }) => {
    if (!pathname.endsWith('/Asset/cards')) return;
    const marker = first ? 'old' : 'new';
    if (first) { first = false; entered.resolve(); await release.promise; }
    return { data: [1, 2, 3].map((_id) => ({ _id, Code: marker + _id })) };
  });
  const request = await backend(t, origin, null, { CMDP_EXECUTION_MAX_ROWS_ABSOLUTE: '2' });
  const path = '/templates/Racing/run?cmdpTableShell=1';
  const pending = request(path, { token: 'editor' });
  try {
    await Promise.race([entered.promise, pending.then((response) => assert.fail(JSON.stringify(response)))]);
    const refreshed = await request(path, { token: 'editor', method: 'POST', body: { forceRefresh: true } });
    assert.equal(refreshed.status, 200, JSON.stringify(refreshed.json));
    assert.ok(refreshed.json.tableView.viewId);
  } finally { release.resolve(); }
  const stale = await pending;
  assert.equal(stale.status, 409, JSON.stringify(stale.json));
  assert.equal(stale.json.reason, 'table_view_expired');
  assert.equal(stale.json.tableView, undefined);
});

test('automatic paging never publishes intermediate tables and expires unshared views on refresh', async (t) => {
  const redis = await redisFixture(t);
  const spec = { version: 1, steps: [{ ...SELECT, as: 'objects' }, SELECT],
    result: { tables: [{ ...TABLE, name: 'objects' }, { ...TABLE, published: true }] } };
  let marker = 'old';
  const origin = await upstream(t, { Auto: spec }, (url) => {
    if (url.pathname.endsWith('/classes/Asset')) return { data: { name: 'Asset', active: true, _can_read: true } };
    if (url.pathname.endsWith('/Asset/attributes')) return { data: [{ name: 'Code', type: 'string', active: true }] };
    if (url.pathname.endsWith('/Asset/cards')) return { data: [1, 2, 3].map((_id) => ({ _id, Code: marker + _id })) };
  });
  const request = await backend(t, origin, redis.origin, {
    CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: '1', CMDP_EXECUTION_MAX_ROWS_ABSOLUTE: '2'
  });
  const run = (refresh) => request('/templates/Auto/run?cmdpTableShell=1', { token: 'editor',
    ...(refresh ? { method: 'POST', body: { forceRefresh: true } } : {}) });
  const page = (viewId, table = 'items') => togglePage(request, 'templates', 'Auto', { table, viewId, offset: 2 }, { token: 'editor' });
  const first = await run(false);
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.deepEqual(first.json.result.tables.map((table) => table.name), ['items']);
  const id = first.json.tableView.viewId;
  assert.equal((await page(id)).json.table.rows[0].Code, 'old3');
  assert.notEqual((await page(id, 'objects')).status, 200);
  marker = 'new';
  const refreshed = await run(true);
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.json));
  assert.equal((await page(id)).status, 409);
  assert.equal((await page(refreshed.json.tableView.viewId)).json.table.rows[0].Code, 'new3');
});

test('reportPageSize preserves class checks, cache hits, hidden CSV fields and composed execution', async (t) => {
  const redis = await redisFixture(t);
  const presentation = { reportPageSize: 80, csvExport: true };
  const result = { tables: [TABLE], presentation };
  const output = { fields: [{ name: 'Code', type: 'string' }], keys: ['Code'] };
  const spec = { version: 1, steps: [SELECT], result };
  const fields = { ...spec, cache: { scopeMode: 'visibilityHash' },
    result: { presentation, tables: [{ ...TABLE, columns: ['Code', 'Description'] }] } };
  const templates = {
    Ordinary: spec, Fields: fields,
    Unconfirmed: { ...fields, result: { ...fields.result, presentation: { ...presentation, unknownSetting: true } } },
    Child: { version: 1, steps: [SELECT], reportExports: [{ ...output, name: 'codes', source: 'items' }] },
    Parent: { ...spec, steps: [{ type: 'callReport', as: 'items', reportCode: 'Child', exportName: 'codes', output, bindings: {} }] }
  };
  let reads = 0;
  const mock = await upstream(t, templates, ({ pathname }) => {
    if (pathname.endsWith('/classes/Asset')) return { data: { name: 'Asset', active: true, _can_read: true, prototype: false } };
    if (pathname.endsWith('/Asset/attributes')) return { data: [
      { name: 'Code', type: 'string', active: true, _can_read: true },
      { name: 'Description', type: 'string', active: true, _can_read: false }
    ] };
    if (pathname.endsWith('/Asset/cards')) {
      reads++;
      return { data: [1, 2, 3].map((_id) => ({ _id, Code: 'row' + _id, Description: 'hidden-field-value' })) };
    }
  });
  const request = await backend(t, mock, redis.origin, {
    CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: '1', CMDP_EXECUTION_MAX_ROWS_ABSOLUTE: '2'
  });
  const run = (code, query = 'cmdpTableShell=1') => request('/templates/' + code + '/run?' + query, { token: 'editor' });
  for (const code of ['Ordinary', 'Fields']) {
    const first = await run(code);
    assert.equal(first.status, 200, JSON.stringify(first.json));
    const before = reads;
    const cached = await run(code);
    assert.equal(cached.json.cache.status, 'hit', JSON.stringify(cached.json.cache));
    assert.equal(cached.json.tableView.pageSize, 80);
    const page = (op) => togglePage(request, 'templates', code, { op, viewId: cached.json.tableView.viewId }, { token: 'editor' });
    assert.deepEqual((await page('rows')).json.table.columns, ['Code']);
    assertCsv(await page('exportCsv'), ['"Code"', '"row1"', '"row2"', '"row3"']);
    assert.equal(reads, before);
  }
  const json = await run('Fields', 'json=1');
  assert.equal(json.status, 200);
  assert.doesNotMatch(JSON.stringify(json.json), /hidden-field-value/);
  const unconfirmed = await run('Unconfirmed');
  assert.equal(unconfirmed.json.reason, 'report_class_access_unconfirmed');
  assert.equal(unconfirmed.status, 422);
  const parent = await run('Parent');
  assert.equal(parent.status, 200, JSON.stringify(parent.json));
  assert.equal(parent.json.result.tables[0].rows.length, 3);
});

test('automatic paging reuses one complete dynamic result and preserves the per-template page size', async (t) => {
  const redis = await redisFixture(t);
  const sizes = [100, 2000, 2001, 4257, 10000, 15000];
  const templates = Object.fromEntries(sizes.map((size) => ['Auto' + size, {
    version: 1, steps: [SELECT], result: { tables: [TABLE], presentation: { reportPageSize: 80, csvExport: true } }
  }]));
  let total = 0;
  let reads = 0;
  const mock = await upstream(t, templates, (url) => {
    if (url.pathname.endsWith('/Cst_QueryToolConfig/cards')) return { data: [{
      _id: 1, Code: ROOT, Active: true,
      RuntimeConfigJson: JSON.stringify({ executionLimits: { maxSelectionScanRowsDefault: 15000 } })
    }] };
    if (!url.pathname.endsWith('/classes/Asset/cards')) return;
    reads++;
    const start = Number(url.searchParams.get('start'));
    const limit = Number(url.searchParams.get('limit') || total);
    return { data: Array.from({ length: Math.min(total - start, limit) }, (_, i) =>
      ({ _id: start + i + 1, Code: 'asset-' + (start + i + 1) })), total };
  });
  const request = await backend(t, mock, redis.origin);
  for (total of sizes) {
    const code = 'Auto' + total;
    const { status, json } = await request('/templates/' + code + '/run?cmdpTableShell=1', { token: 'editor' });
    assert.equal(status, 200, json.message);
    const [table] = json.result.tables;
    if (total <= 2000) {
      assert.equal(json.tableView, undefined);
      assert.equal(table.rows.length, total);
      continue;
    }
    assert.equal(table.autoPageThreshold, 2000, JSON.stringify({ total, rows: table.rows.length,
      truncated: table.truncated, limits: json.result.limits, diagnostics: json.result.limitDiagnostics, view: json.tableView }));
    assert.equal(table.rows.length, 0);
    assert.equal(json.tableView.pageSize, 80);
    assert.ok(json.tableView.viewId);
    const before = reads;
    const query = { viewId: json.tableView.viewId, offset: total - 1, limit: 1 };
    const last = await togglePage(request, 'templates', code, query, { token: 'editor' });
    assert.equal(last.status, 200, last.json.message);
    assert.equal(last.json.total, total);
    assert.deepEqual(last.json.table.rows, [{ Code: 'asset-' + total }]);
    if (total === 15000) {
      const download = await togglePage(request, 'templates', code, { ...query, op: 'exportCsv' }, { token: 'editor' });
      assertCsv(download, ['"Code"', ...Array.from({ length: total }, (_, i) => '"asset-' + (i + 1) + '"')]);
    }
    assert.notEqual((await togglePage(request, 'templates', code, query, { token: 'reader' })).status, 200);
    assert.equal(reads, before);
  }
});

test('paged tables and diagrams use the same selection budget regardless of the page threshold', async (t) => {
  const stepLimit = 5000;
  const ordinaryMax = 200;
  const pageSize = 100;
  const spec = (outputMode) => ({
    version: 1,
    steps: [{ ...SELECT, limit: stepLimit }],
    result: {
      presentation: { outputMode },
      tables: [PAGED],
      diagrams: [{ name: 'assets', type: 'topology',
        nodeMappings: [{ from: 'items', fields: { id: 'Code', label: 'Description' } }] }]
    },
    publish: STATIC
  });
  const templates = { TablesOnly: spec('tables'), TablesAndDiagram: spec('both') };
  const cards = rows(...Array.from({ length: 1201 }, (_, i) => `asset-${String(i + 1).padStart(4, '0')}`));
  const redis = await redisFixture(t);
  let sourceReads = 0;
  const mock = await upstream(t, templates, (url) => {
    if (url.pathname.endsWith('/Cst_QueryToolConfig/cards')) return { data: [{
      _id: 1, Code: ROOT, RootCode: ROOT, Active: true,
      RuntimeConfigJson: JSON.stringify({ executionLimits: {
        maxRowsMax: ordinaryMax, reportPageSize: pageSize,
        maxSelectionScanRowsDefault: stepLimit, maxSelectionScanRowsMax: stepLimit
      } })
    }] };
    if (!url.pathname.endsWith('/classes/Asset/cards')) return;
    sourceReads += 1;
    const start = Number(url.searchParams.get('start') || 0);
    const limit = Number(url.searchParams.get('limit') || cards.length);
    return { data: cards.slice(start, start + limit), total: cards.length };
  });
  const request = await backend(t, mock, redis.origin, {
    CMDP_EXECUTION_MAX_ROWS_ABSOLUTE: '2000', CMDP_LARGE_TABLE_MAX_ROWS: '10000'
  });

  const published = await publish(request, 'TablesOnly', templates.TablesOnly);
  assert.equal(published.status, 200, JSON.stringify(published.json));
  assert.deepEqual(published.json.result.diagrams, []);
  const publicPath = '/public-snapshots/TablesOnly';
  const shell = await request(publicPath + '/run?cmdpTableShell=1');
  assert.equal(shell.status, 200, JSON.stringify(shell.json));
  const { snapshotRevision } = shell.json.tableView;
  assert.ok(snapshotRevision);
  const readsAfterPublish = sourceReads;
  for (let offset = 0; offset < cards.length; offset += pageSize) {
    const page = await request(publicPath + '/table-page?cmdpTable=' + encodeURIComponent(JSON.stringify({
      table: 'items', op: 'rows', offset, limit: pageSize, snapshotRevision
    })));
    assert.equal(page.status, 200, JSON.stringify(page.json));
    assert.equal(page.json.total, cards.length);
    assert.equal(page.json.incomplete, false);
    assert.deepEqual(page.json.table.rows, cards.slice(offset, offset + pageSize).map(({ Code }) => ({ Code })));
  }
  assert.equal(sourceReads, readsAfterPublish, 'public paging reads the snapshot, not the source');

  const commitsBefore = redis.commits.length;
  const both = await publish(request, 'TablesAndDiagram', templates.TablesAndDiagram);
  assert.equal(both.status, 200, both.json.message);
  const combined = (await request('/public-snapshots/TablesAndDiagram/run')).json;
  // The fixture references an input from a retained mapping but has no imported D2 source.
  assert.equal(combined.result.d2Workflow.state, 'none');
  assert.equal(combined.result.trace.find(({ as }) => as === 'items').truncated, false);
  assert.equal(combined.result.tables[0].rows.length, cards.length);
  assert.equal(redis.commits.length, commitsBefore + 1);
});

test('hidden titles survive static publication and dynamic runs without removing subtable keys', async (t) => {
  const redis = await redisFixture(t);
  const specs = {};
  for (const paged of [false, true]) {
    const presentation = { hideTitle: true, ...(paged ? PAGED.presentation :
      { splitSubtables: true, groupBy: 'Code', hideGroupColumn: true }) };
    const spec = { version: 1, steps: [SELECT], result: {
      tables: [{ name: 'items', title: '', columns: ['Code', 'Description'], presentation }],
      presentation: { tables: [{ name: 'items', title: 'Previous title' }] }
    } };
    specs['Dynamic' + paged] = spec;
    specs['Static' + paged] = { ...spec, publish: STATIC };
  }
  const mock = await upstream(t, specs, (url) => {
    if (url.pathname.endsWith('/classes/Asset/cards')) return { data: [{ _id: 1, Code: 'Group A', Description: 'Item' }] };
  });
  const request = await backend(t, mock, redis.origin);
  for (const [code, spec] of Object.entries(specs)) {
    const paged = Boolean(spec.result.tables[0].presentation.largeTable);
    if (spec.publish) {
      const published = await publish(request, code, spec);
      assert.equal(published.status, 200, JSON.stringify(published.json));
    }
    const path = (spec.publish ? '/public-snapshots/' : '/templates/') + code;
    const options = spec.publish ? {} : { token: 'reader' };
    const run = await request(path + '/run?cmdpTableShell=1', options);
    assert.equal(run.status, 200, JSON.stringify(run.json));
    const [table] = run.json.result.tables;
    assert.equal(table.title, '', code);
    assert.equal(table.presentation.hideTitle, true, code);
    if (paged) {
      const query = { table: 'items', op: 'rows', limit: 5, snapshotRevision: run.json.tableView.snapshotRevision };
      const page = await request(path + '/table-page?cmdpTable=' + encodeURIComponent(JSON.stringify(query)), options);
      assert.equal(page.status, 200, JSON.stringify(page.json));
      assert.equal(page.json.table.title, '', code);
      assert.equal(page.json.table.presentation.hideTitle, true, code);
    } else {
      assert.equal(table.presentation.hideGroupColumn, true);
      assert.deepEqual(table.columns, ['Code', 'Description']);
      assert.equal(table.rows[0].Code, 'Group A');
    }
  }
});

test('paged all-mode links stay row-aligned in public snapshots and dynamic views', async (t) => {
  const code = 'PagedLinks';
  const dynamicCode = 'DynamicPagedLinks';
  const spec = {
    version: 1,
    params: { site: { type: 'string', required: true, default: 'west' } },
    steps: [SELECT],
    result: { tables: [{
      ...PAGED,
      columns: ['Code', 'Description'],
      presentation: { ...PAGED.presentation, columnLinks: {
        Code: {
          mode: 'link', urlTemplate: '${mysource.sourceURLSelection1}',
          textTemplate: '${param.site}: ${mysource.value} (${row.Description})', target: 'blank'
        },
        Description: {
          mode: 'link', urlTemplate: '/cmdbuild/ui/#classes/${mysource.sourceClass}/cards/${mysource.sourceId}?label=${row.Description}'
        }
      } }
    }] }
  };
  const cards = rows('needle-b', 'skip', 'needle-c', 'needle-a').map((card) => ({
    ...card, Class: 'Asset', Description: card.Code === 'needle-a' ? '' : 'Label ' + card._id, Private: 'unprojected-card-value'
  }));
  let sourceReads = 0;
  const redis = await redisFixture(t);
  const snapshotSpec = { ...spec, publish: { ...STATIC, paramsMode: 'exact' } };
  const mock = await upstream(t, { [code]: snapshotSpec, [dynamicCode]: spec }, (url) => {
    if (url.pathname.endsWith('/classes/Asset/cards')) {
      sourceReads += 1;
      return { data: cards };
    }
  });
  const request = await backend(t, mock, redis.origin);
  const params = { site: 'east' };
  const published = await publish(request, code, snapshotSpec, 'editor', params);
  assert.equal(published.status, 200, JSON.stringify(published.json));

  const assertNoRawSourceMetadata = (payload) => {
    const exposed = JSON.stringify(payload).match(
      /"(?:_id|Class|source|sourceClass|sourceId|sourceUrls|sourceURL\w*|domainPath|Private)"\s*:|unprojected-card-value/u);
    assert.equal(exposed?.[0], undefined, 'response exposes raw source metadata');
  };
  const assertPage = (response, total, site, ...expectedCards) => {
    assert.equal(response.status, 200, JSON.stringify(response.json));
    assert.equal(response.json.total, total);
    const { table } = response.json;
    assert.deepEqual(table.rows, expectedCards.map(({ Code, Description }) => ({ Code, Description })));
    assert.deepEqual(table.cellLinks, Object.fromEntries(expectedCards.map(({ _id, Code, Description }, index) => {
      const href = '/cmdbuild/ui/#classes/Asset/cards/' + _id;
      return [index, {
        Code: { href, text: `${site}: ${Code} (${Description})`, target: 'blank' },
        Description: { href: href + '?label=' + Description, text: Description, target: 'self' }
      }];
    })));
    assertNoRawSourceMetadata(response.json);
  };
  const pagePath = (collection, template, query, requestParams = {}) => `/${collection}/${template}/table-page?` + new URLSearchParams({
    ...requestParams, cmdpTable: JSON.stringify({ table: 'items', op: 'rows', ...query })
  });
  const sorted = { sort: 'Code', direction: 'desc', limit: 2 };
  const filtered = { ...sorted, search: 'NEEDLE', offset: 1 };

  const readsAfterPublish = sourceReads;
  const shell = await request(`/public-snapshots/${code}/run?` + new URLSearchParams({ ...params, cmdpTableShell: '1' }));
  assert.equal(shell.status, 200, JSON.stringify(shell.json));
  const { snapshotRevision } = shell.json.tableView;
  assert.ok(snapshotRevision);
  const publicPage = (query) => request(pagePath('public-snapshots', code, { snapshotRevision, ...query }, params));
  assertNoRawSourceMetadata(shell.json);
  await t.test('anonymous row pages read resolved links from the snapshot', async () => {
    assertPage(await publicPage({ limit: 2 }), 4, 'east', cards[0], cards[1]);
    assertPage(await publicPage(sorted), 4, 'east', cards[1], cards[2]);
    assertPage(await publicPage(filtered), 3, 'east', cards[0], cards[3]);
    assert.equal(sourceReads, readsAfterPublish, 'published links must be returned without reading live cards');
  });

  await t.test('dynamic row pages preserve resolved links when reusing the view', async () => {
    const dynamicPage = (query) => request(pagePath('templates', dynamicCode, query), { token: 'reader' });
    const first = await dynamicPage(sorted);
    assertPage(first, 4, 'west', cards[1], cards[2]);
    assert.ok(first.json.viewId);
    assertPage(await dynamicPage({ ...filtered, viewId: first.json.viewId }), 3, 'west', cards[0], cards[3]);
  });
});

test('viewComposer selects the canonical table for preview, Viewer, CSV and snapshot without rewriting the spec', async (t) => {
  const redis = await redisFixture(t);
  const output = { name: 'otherView', columns: ['Code'] };
  const other = { name: 'other', columns: ['Code', 'Description'] };
  const view = { type: 'enrichRows', purpose: 'viewComposer', from: 'other', as: output.name,
    columns: [{ path: 'Code', as: 'Code' }] };
  const visual = { version: 1, mode: 'viewComposer', source: { alias: 'other' },
    output: { alias: output.name, showOnly: false, columns: [{ field: 'Code' }] } };
  const spec = { version: 1, steps: [SELECT, { ...SELECT, as: 'other', className: 'Target' }, view],
    visualModels: [visual], result: { tables: [output, TABLE, other], presentation: { csvExport: true } } };
  const snapshot = { ...spec, publish: STATIC };
  const templates = {
    Projected: spec, Frozen: snapshot,
    Explicit: { ...spec, result: { tables: [output, { ...TABLE, published: true }, other] } },
    Mixed: { ...spec, result: { ...spec.result, tables: [{ ...output, presentation: PAGED.presentation }, TABLE, other] } },
    StepOnly: { ...spec, visualModels: [] },
    AliasOnly: { ...spec, visualModels: [], visualModel: visual, steps: [SELECT, spec.steps[1], { ...view, purpose: 'derived' }] },
    Stale: { ...spec, visualModels: [{ ...visual, output: { alias: other.name } }] },
    Unrelated: { ...spec, result: { tables: [TABLE, other] } }
  };
  const mock = await upstream(t, templates, ({ pathname }) => {
    if (pathname.endsWith('/Asset/cards')) return { data: rows('assets') };
    if (pathname.endsWith('/Target/cards')) return { data: rows('one', 'two', 'three').map((item) => ({ ...item, Description: 'raw-only' })) };
  });
  const request = await backend(t, mock, redis.origin, { CMDP_EXECUTION_MAX_ROWS_ABSOLUTE: '2' });
  const auth = { token: 'editor' };
  for (const [path, body] of [['/draft/preview', { template: { code: 'Projected', spec } }],
    ['/templates/Projected/preview', {}], ['/templates/Mixed/run?cmdpTableShell=1', null]]) {
    const response = await request(path, body ? { ...auth, method: 'POST', body } : auth);
    assert.equal(response.status, 200, JSON.stringify(response.json));
    const tables = response.json.result.tables;
    assert.deepEqual(tables.map(({ name }) => name), [output.name, TABLE.name, other.name], path);
    assert.deepEqual(tables.filter((item) => item.published).map(({ name }) => name), [output.name], path);
    assert.equal(tables[2].rows[0].Description, 'raw-only');
    if (path.includes('cmdpTableShell')) {
      assert.equal(response.json.tableView.kind, 'dynamic');
      assert.deepEqual(tables[0].rows, []);
      const page = await togglePage(request, 'templates', 'Mixed', { table: output.name }, auth);
      assert.equal(page.status, 200, JSON.stringify(page.json));
      assert.deepEqual(page.json.table.columns, ['Code']);
      assert.deepEqual(page.json.table.rows[0], { Code: 'one' });
    } else assert.deepEqual(tables[0].rows[0], { Code: 'one' });
  }
  for (const [code, expected] of Object.entries({ Projected: output, Explicit: TABLE, StepOnly: output, AliasOnly: output,
    Stale: output, Unrelated: other })) {
    const run = await request('/templates/' + code + '/run?json=true', auth);
    assert.equal(run.status, 200, JSON.stringify(run.json));
    assert.deepEqual(run.json.tables.map(({ name }) => name), [expected.name], code);
    assert.deepEqual(run.json.tables[0].columns.map(({ key }) => key), expected.columns, code);
  }
  for (const [collection, code, options] of [['templates', 'Projected', auth], ['public-snapshots', 'Frozen', {}]]) {
    if (code === 'Frozen') {
      const published = await publish(request, code, snapshot);
      assert.equal(published.status, 200, JSON.stringify(published.json));
      const [key] = [...redis.values.keys()].filter((item) => item.includes(':snapshot:'));
      const stored = JSON.parse(redis.values.get(key));
      assert.deepEqual(Object.keys(stored.tableIndexes), [output.name]);
      assert.deepEqual(stored.result.tables.map((item) => item.columns), [['Code']]);
    }
    const shell = await request('/' + collection + '/' + code + '/run?cmdpTableShell=1', options);
    assert.equal(shell.status, 200, JSON.stringify(shell.json));
    assert.deepEqual(shell.json.result.tables.map(({ name }) => name), [output.name]);
    const { viewId, snapshotRevision } = shell.json.tableView;
    const csv = (table) => togglePage(request, collection, code, { op: 'exportCsv', table, viewId, snapshotRevision }, options);
    assertCsv(await csv(output.name), ['"Code"', '"one"', '"two"', '"three"']);
    assert.equal((await csv(other.name)).status, code === 'Frozen' ? 404 : 403);
  }
  const saved = await request('/templates/Frozen', auth);
  assert.equal(saved.json.template.specHash, specHash(snapshot));
  assert.deepEqual(saved.json.template.spec, snapshot);
});

test('anonymous run, viewer shell and public paging expose only the canonical table, even with an old index', async (t) => {
  const redis = await redisFixture(t);
  const hidden = { name: 'hidden', columns: ['Code'], presentation: { largeTable: { mode: 'key',
    selector: { kind: 'class', source: 'Hidden', idField: 'Code', labelField: 'Description', matchField: 'Code' },
    groupKeys: ['Code'] } } };
  const spec = { version: 1, steps: [SELECT, { ...SELECT, className: 'Hidden', as: 'hidden' }],
    result: { tables: [{ ...PAGED, published: true }, hidden] }, publish: STATIC };
  let hiddenReads = 0;
  const mock = await upstream(t, { Limited: spec }, (url) => {
    if (url.pathname.endsWith('/classes/Asset/cards')) return { data: rows('visible') };
    if (url.pathname.endsWith('/classes/Hidden/cards')) {
      hiddenReads += 1;
      return { data: rows('should-not-be-read') };
    }
  });
  const request = await backend(t, mock, redis.origin);
  assert.equal((await publish(request, 'Limited', spec)).status, 200);
  const [snapshotKey] = [...redis.values.keys()].filter((key) => key.includes(':snapshot:'));
  const snapshot = JSON.parse(redis.values.get(snapshotKey));
  assert.deepEqual(Object.keys(snapshot.tableIndexes), ['items']);
  assert.deepEqual(snapshot.result.tables.map(({ name }) => name), ['items']);
  assert.equal(hiddenReads, 0);
  snapshot.result.tables.push({ ...hidden, rows: rows('hidden') });
  snapshot.tableIndexes.hidden = snapshot.tableIndexes.items;
  redis.values.set(snapshotKey, JSON.stringify(snapshot));

  const path = '/public-snapshots/Limited';
  for (const output of ['', '?cmdpTableShell=1', '?json=true']) {
    const response = await request(path + '/run' + output);
    assert.equal(response.status, 200);
    assert.deepEqual((response.json.tables || response.json.result.tables).map(({ name }) => name), ['items']);
  }
  const direct = await request('/cmdbuild/dynamicpages/ui/run/Limited?json=true');
  assert.deepEqual(direct.json.tables.map(({ name }) => name), ['items']);
  const directHtml = await request('/cmdbuild/dynamicpages/ui/run/Limited');
  assert.equal(directHtml.status, 200);
  assert.match(directHtml.html, /"publicRuntime":true/);
  const snapshotRevision = (await request(path + '/run?cmdpTableShell=1')).json.tableView.snapshotRevision;
  const page = (table, op) => request(path + '/table-page?cmdpTable=' + encodeURIComponent(JSON.stringify({
    table, op, snapshotRevision
  })));
  for (const op of ['rows', 'options', 'details']) {
    const hiddenPage = await page('hidden', op);
    assert.equal(hiddenPage.status, 404);
    assert.equal(hiddenPage.json.reason, 'table_not_available');
  }
  assert.equal((await page('items', 'rows')).json.table.rows[0].Code, 'visible');
});

test('personal refresh conflicts with republish of an ignore snapshot across two backends', async (t) => {
  const redis = await redisFixture(t);
  const spec = { version: 1, params: { marker: { type: 'string', required: true } },
    steps: [SELECT], result: { tables: [PAGED] }, publish: STATIC };
  const entered = deferredSignal();
  const release = deferredSignal();
  const mock = await upstream(t, { Refresh: spec }, async (url, token) => {
    if (!url.pathname.endsWith('/classes/Asset/cards')) return;
    if (token === 'slow') { entered.resolve(); await release.promise; }
    return { data: rows(token) };
  });
  const a = await backend(t, mock, redis.origin);
  const b = await backend(t, mock, redis.origin);
  assert.equal((await publish(b, 'Refresh', spec, 'first', { marker: 'old' })).status, 200);
  const publicRun = '/public-snapshots/Refresh/run?json=true';
  const before = await b(publicRun);
  const pending = a('/templates/Refresh/refresh-snapshot?cmdpTableShell=1', { method: 'POST', token: 'slow',
    body: { expectedMode: 'personal', expectedSnapshotRevision: before.json.cache.snapshotRevision } });
  try {
    await Promise.race([entered.promise, pending.then((response) => assert.fail(JSON.stringify(response)))]);
    assert.equal((await publish(b, 'Refresh', spec, 'second', { marker: 'new' })).status, 200);
  } finally { release.resolve(); }
  const stale = await pending;
  assert.equal(stale.status, 409);
  assert.equal(stale.json.reason, 'snapshot_refresh_conflict');
  assert.equal(stale.json.tableView, undefined);
  const current = await b(publicRun);
  assert.notEqual(current.json.cache.snapshotRevision, before.json.cache.snapshotRevision);
  assert.equal(current.json.params.marker, 'new');
  assert.equal(current.json.tables[0].rows[0].Code, 'second');
  const personal = await a('/templates/Refresh/refresh-snapshot?cmdpTableShell=1', { method: 'POST', token: 'reader',
    body: { expectedMode: 'personal', expectedSnapshotRevision: current.json.cache.snapshotRevision } });
  assert.equal(personal.status, 200);
  assert.equal(personal.json.tableView.kind, 'personal');
  const page = '/templates/Refresh/table-page?cmdpTable=' + encodeURIComponent(JSON.stringify({
    table: 'items', op: 'rows', viewId: personal.json.tableView.viewId
  }));
  assert.equal((await a(page, { token: 'reader' })).json.table.rows[0].Code, 'reader');
  assert.equal((await a(page, { token: 'different-reader' })).status, 409);
  assert.deepEqual((await b(publicRun)).json, current.json);
});

test('static refresh requires both shared opt-in and the current session publish permission', async (t) => {
  const redis = await redisFixture(t);
  const shared = { version: 1, steps: [SELECT], result: { tables: [PAGED] }, publish: SHARED };
  const personal = { ...shared, publish: STATIC };
  const templates = { SharedAccess: shared, NoSharedOptIn: personal };
  const calls = [];
  const mock = await upstream(t, templates, ({ pathname }, token) => {
    const path = pathname.replace('/cmdbuild/services/rest/v3', '');
    calls.push({ path, token });
    if (path === '/classes/Cst_QueryTemplate/cards') {
      // Explicit card denial takes precedence; the independent editor uses the class fallback.
      const canUpdate = token === 'reader' ? false : token === 'publisher' ? true : undefined;
      return { data: Object.entries(templates).map(([code, spec]) => templateCard(code, spec, canUpdate)) };
    }
    if (path === '/classes/Cst_QueryTemplate') {
      return token === 'unverified' ? { status: 503 } : { data: { _can_update: true } };
    }
    if (path === '/classes/Asset/cards') return { data: rows(token) };
  });
  const request = await backend(t, mock, redis.origin);
  const open = (code) => request('/public-snapshots/' + code + '/run?json=true');
  const refreshPath = (code) => '/templates/' + code + '/refresh-snapshot';
  const refresh = (code, token, expectedMode, expectedSnapshotRevision) =>
    request(refreshPath(code) + '?cmdpTableShell=1', {
      token, method: 'POST', body: { expectedMode, expectedSnapshotRevision }
    });
  const assertCapability = async (code, token, mode, snapshotRevision) => {
    const response = await request(refreshPath(code), { token });
    assert.equal(response.status, 200, JSON.stringify(response.json));
    assert.equal(response.json.available, true);
    assert.equal(response.json.mode, mode);
    assert.equal(response.json.snapshotRevision, snapshotRevision);
  };
  const assertDenied = (response, status, reason) => {
    assert.equal(response.status, status, JSON.stringify(response.json));
    assert.equal(response.json.reason, reason);
    assert.equal(response.json.result, undefined);
    assert.equal(response.json.tableView, undefined);
  };
  const assertNoReportReads = (since) => {
    const aclPaths = ['/sessions/current', '/classes/Cst_QueryTemplate/cards', '/classes/Cst_QueryTemplate'];
    assert.deepEqual(calls.slice(since).filter(({ path }) => !aclPaths.includes(path)), []);
  };
  for (const [code, spec] of Object.entries(templates)) {
    const published = await publish(request, code, spec, 'publisher');
    assert.equal(published.status, 200, JSON.stringify(published.json));
  }

  const before = await open('SharedAccess');
  const revision = before.json.cache.snapshotRevision;
  assert.ok(revision);
  const beforeChecks = calls.length;
  await assertCapability('SharedAccess', 'reader', 'personal', revision);
  await assertCapability('SharedAccess', 'independent-editor', 'shared', revision);
  assertDenied(await refresh('SharedAccess', 'reader', 'shared', revision), 403, 'template_update_forbidden');
  assertDenied(await request(refreshPath('SharedAccess'), { token: 'unverified' }), 502, 'template_permission_check_failed');
  assertDenied(await refresh('SharedAccess', 'unverified', 'shared', revision), 502, 'template_permission_check_failed');
  assertNoReportReads(beforeChecks);
  assert.equal(redis.commits.length, 2, 'only the two initial publications wrote');
  assert.deepEqual(await open('SharedAccess'), before);

  const reader = await refresh('SharedAccess', 'reader', 'personal', revision);
  assert.equal(reader.status, 200, JSON.stringify(reader.json));
  assert.equal(reader.json.mode, 'personal');
  assert.equal(reader.json.tableView.kind, 'personal');
  assert.ok(reader.json.tableView.viewId);
  assert.deepEqual(await open('SharedAccess'), before);

  const noOptIn = await open('NoSharedOptIn');
  await assertCapability('NoSharedOptIn', 'independent-editor', 'personal', noOptIn.json.cache.snapshotRevision);
  assertDenied(await refresh('NoSharedOptIn', 'independent-editor', 'shared', noOptIn.json.cache.snapshotRevision),
    409, 'snapshot_refresh_conflict');
  const editorPersonal = await refresh('NoSharedOptIn', 'independent-editor', 'personal', noOptIn.json.cache.snapshotRevision);
  assert.equal(editorPersonal.status, 200, JSON.stringify(editorPersonal.json));
  assert.equal(editorPersonal.json.mode, 'personal');
  assert.equal(editorPersonal.json.tableView.kind, 'personal');
  assert.deepEqual(await open('NoSharedOptIn'), noOptIn);
  assert.equal(redis.commits.length, 2, 'personal refreshes did not write a public snapshot');

  const editorShared = await refresh('SharedAccess', 'independent-editor', 'shared', revision);
  assert.equal(editorShared.status, 200, JSON.stringify(editorShared.json));
  assert.equal(editorShared.json.mode, 'shared');
  assert.equal(editorShared.json.tableView.kind, 'public');
  const after = await open('SharedAccess');
  assert.notEqual(after.json.cache.snapshotRevision, revision);
  assert.equal(after.json.cache.snapshotRevision, editorShared.json.tableView.snapshotRevision);
  assert.equal(after.json.tables[0].rows[0].Code, 'independent-editor');
  assert.equal(redis.commits.length, 3);
});

test('transfer replacement checks active static readiness before revoking a published snapshot', async (t) => {
  const redis = await redisFixture(t);
  const code = 'ActiveStaticReplacement';
  const inactiveCode = 'InactiveStaticReplacement';
  const makeSpec = (filters) => ({
    version: 1, execution: { requireSourceRestriction: true }, publish: STATIC,
    steps: [{ ...SELECT, filters }], result: { tables: [TABLE] }
  });
  const original = makeSpec([{ path: 'Code', op: 'equals', value: 'original', caseSensitive: true }]);
  const valid = makeSpec([{ path: 'Code', op: 'equals', value: 'replacement', caseSensitive: true }]);
  const invalid = makeSpec([]);
  const exact = { path: 'Code', op: 'equals', value: 'original', caseSensitive: true, scope: 'include' };
  const withIdOperand = (operand) => ({
    ...original, params: { cardId: { type: 'integer', required: false } },
    steps: [
      { ...SELECT, filterJoin: 'any', filters: [
        { path: 'Code', op: 'contains', valueParam: 'cardId', scope: 'include', skipIfParamMissing: true }, exact
      ] },
      { ...SELECT, as: 'dependent', from: SELECT.as, filterJoin: 'all', filters: [
        { path: '_id', op: 'equals', ...operand }, exact
      ] }
    ],
    result: { tables: [{ ...TABLE, name: 'dependent' }] }
  });
  const templates = {
    [code]: templateCard(code, original, true),
    [inactiveCode]: { ...templateCard(inactiveCode, original, true), Active: false }
  };
  const writes = [];
  let reportCardReads = 0;
  const mock = await upstream(t, {}, async (url, token, req) => {
    const { pathname, searchParams } = url;
    if (pathname.endsWith('/Cst_QueryTemplate/cards')) return { data: Object.values(templates) };
    if (pathname.endsWith('/classes/Asset')) return { data: { name: 'Asset', active: true } };
    const target = Object.values(templates).find(({ _id }) => pathname.endsWith('/Cst_QueryTemplate/cards/' + _id));
    if (target && req.method === 'PUT') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const patch = JSON.parse(Buffer.concat(chunks).toString());
      writes.push(['PUT', target.Code]);
      Object.assign(target, patch);
      return { data: target };
    }
    if (pathname.endsWith('/Cst_QueryTemplateVersion/cards') && req.method === 'POST') {
      writes.push(['POST', 'version']);
      return { data: { _id: 1 }, status: 201 };
    }
    if (pathname.endsWith('/Asset/cards')) {
      reportCardReads++;
      const terms = [];
      const filter = searchParams.get('filter');
      if (!filter) return { status: 400 };
      const matches = sourceFilterMatcher(JSON.parse(filter).attribute, terms);
      return { data: rows('original', 'replacement').filter(matches) };
    }
  });
  const request = await backend(t, mock, redis.origin);
  const editor = { token: 'editor' };
  const templatePath = (targetCode) => '/templates/' + targetCode;
  const publicPath = '/public-snapshots/' + code + '/run?json=true';
  const prepare = async (targetCode, spec, executionReady) => {
    const exported = await request('/template-transfer/export', { ...editor, method: 'POST', body: { template: { code: 'ReplacementSource', spec } } });
    assert.equal(exported.status, 200, JSON.stringify(exported.json));
    const prepared = await request('/template-transfer/prepare', { ...editor, method: 'POST', body: {
      package: exported.json.package, mode: 'replace', targetCode, baseSpecHash: specHash(original)
    } });
    assert.equal(prepared.status, 200, JSON.stringify(prepared.json));
    if (executionReady !== undefined) {
      assert.equal(prepared.json.checks.executionReady, executionReady, JSON.stringify(prepared.json));
    }
    const { template, changes } = prepared.json;
    return { code: template.code, spec: template.spec, description: template.description,
      transferReplace: { targetId: changes.targetId, revision: changes.targetRevision } };
  };
  const replace = (body) => request(templatePath(body.code), { ...editor, method: 'PUT', body });
  const published = await publish(request, code, original);
  assert.equal(published.status, 200, JSON.stringify(published.json));
  const before = await request(publicPath);
  assert.equal(before.status, 200, JSON.stringify(before.json));
  assert.deepEqual(before.json.tables[0].rows, [{ Code: 'original' }]);
  const readsAfterPublication = reportCardReads;

  const replacement = await prepare(code, valid);
  const rejected = await replace({ ...replacement, spec: invalid });
  assert.equal(rejected.status, 422, JSON.stringify(rejected.json));
  assert.equal(rejected.json.code, 'template_transfer_incomplete');
  assert.ok(rejected.json.issues.some(({ code, path }) => code === 'report_source_restriction_required' && path === '$.spec.steps[0]'),
    JSON.stringify(rejected.json));
  assert.deepEqual(writes, []);
  assert.deepEqual(redis.snapshotRevocations, [], 'rejection must not even start snapshot revocation');
  const unchanged = await request(templatePath(code), editor);
  assert.equal(unchanged.status, 200, JSON.stringify(unchanged.json));
  assert.equal(unchanged.json.template.specHash, specHash(original));
  assert.deepEqual(await request(publicPath), before);

  for (const operand of [{ valueParam: 'cardId' }, { valueExpression: '${param.cardId}' }]) {
    const omitted = await prepare(code, withIdOperand(operand), false);
    const incompatibleReplacement = await replace(omitted);
    assert.equal(incompatibleReplacement.status, 422, JSON.stringify(incompatibleReplacement.json));
    assert.equal(incompatibleReplacement.json.code, 'template_transfer_incomplete');
    assert.ok(incompatibleReplacement.json.issues.some(({ code, path }) =>
      code === 'report_source_restriction_required' && path === '$.spec.steps[1]'), JSON.stringify(incompatibleReplacement.json));
  }
  await prepare(code, withIdOperand({ valueParam: 'cardId', skipIfParamMissing: true }), true);
  await prepare(code, {
    ...original,
    steps: [...original.steps, { ...original.steps[0], as: 'other' }, {
      type: 'unionRows', from: SELECT.as, with: 'other', as: 'combined',
      on: [{ left: 'Code', right: 'Description', output: 'CommonKey' }]
    }],
    result: { tables: [{ ...TABLE, name: 'combined', columns: ['CommonKey'] }] }
  }, true);
  const onlyRight = { type: 'composeRows', as: 'onlyRight', from: SELECT.as,
    columns: ['Code', { name: 'OnlyRight', value: 'right' }] };
  const prior = { type: 'unionRows', as: 'prior', from: SELECT.as, with: 'onlyRight', on: 'Code' };
  for (const { from, output, prefix } of [
    { from: SELECT.as, output: 'Code', prefix: [onlyRight] },
    { from: 'prior', output: 'OnlyRight', prefix: [onlyRight, prior] }
  ]) {
    const rejectedSpec = {
      ...original, steps: [...original.steps, ...prefix, {
        type: 'unionRows', from, with: SELECT.as, as: 'combined', on: [{ left: 'Code', right: 'Code', output }]
      }], result: { tables: [{ ...TABLE, name: 'combined', columns: ['Code'] }] }
    };
    const rejected = await replace(await prepare(code, rejectedSpec, false));
    assert.equal(rejected.status, 422, JSON.stringify(rejected.json));
    assert.ok(rejected.json.issues.some((issue) => issue.code === 'report_union_key_output_conflict' &&
      issue.path === `$.spec.steps[${prefix.length + 1}].on[0].output`), JSON.stringify(rejected.json));
  }
  assert.deepEqual(writes, []);
  assert.deepEqual(redis.snapshotRevocations, []);
  assert.deepEqual(await request(publicPath), before);
  assert.equal(reportCardReads, readsAfterPublication, 'transfer validation must not read report cards');

  const accepted = await replace(replacement);
  assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
  assert.equal(accepted.json.template.active, true);
  assert.equal(accepted.json.template.specHash, specHash(valid));
  assert.deepEqual(writes, [['PUT', code], ['POST', 'version']]);
  assert.equal(redis.snapshotRevocations.length, 1);
  const revoked = await request(publicPath);
  assert.equal(revoked.status, 200, JSON.stringify(revoked.json));
  assert.equal(revoked.json.snapshotFound, false);
  assert.equal(revoked.json.cache.status, 'snapshot-miss');
  assert.deepEqual(revoked.json.tables, []);
  const republished = await publish(request, code, valid);
  assert.equal(republished.status, 200, JSON.stringify(republished.json));
  assert.deepEqual((await request(publicPath)).json.tables[0].rows, [{ Code: 'replacement' }]);

  const savedInactive = await replace(await prepare(inactiveCode, invalid));
  assert.equal(savedInactive.status, 200, JSON.stringify(savedInactive.json));
  assert.equal(savedInactive.json.template.active, false);
  assert.equal(savedInactive.json.template.specHash, specHash(invalid));
});

test('transfer preserves compatible union reference and lookup types through a projection', async (t) => {
  const ref = (name, targetClass, extra = {}) => ({ name, type: 'reference', targetClass, ...extra });
  const lookup = (name, lookupType) => ({ name, type: 'lookup', lookupType });
  const reads = [];
  const mock = await upstream(t, {}, async ({ pathname }) => {
    if (pathname.endsWith('/classes/Cst_QueryTemplate')) return { data: { _can_read: true, _can_create: true } };
    if (pathname.endsWith('/classes/Asset')) return { data: { name: 'Asset', active: true } };
    if (pathname.endsWith('/classes/Asset/attributes')) return { data: [
      ref('OwnerA', 'Person'), ref('OwnerB', 'Person'), ref('OtherOwner', 'Other'),
      ref('OwnerList', 'Person', { multiple: true }), ref('HiddenOwner', 'Person', { _can_read: false }),
      lookup('StatusA', 'Statuses'), lookup('StatusB', 'Statuses'), lookup('OtherStatus', 'OtherStatuses')
    ] };
    if (pathname.endsWith('/Asset/cards')) {
      reads.push(pathname);
      return { status: 400 };
    }
    const id = /\/(?:classes\/Person\/cards|lookup_types\/Statuses\/values)\/(17|42)$/.exec(pathname)?.[1];
    if (id) {
      reads.push(pathname);
      return { data: { _id: Number(id) } };
    }
  });
  const request = await backend(t, mock);
  const post = (path, body) => request(path, { token: 'editor', method: 'POST', body });
  const valuePath = '$.spec.steps[4].filters[0].value';
  const pkg = async (left, right) => {
    const exported = await post('/template-transfer/export', { template: { code: 'PortableUnion', spec: {
      version: 1, steps: [SELECT, { ...SELECT, as: 'other' }, {
        type: 'unionRows', from: SELECT.as, with: 'other', as: 'combined', on: [{ left, right, output: 'CommonKey' }]
      }, { type: 'composeRows', from: 'combined', as: 'projected', columns: [{ name: 'Chosen', field: 'CommonKey' }] },
      { type: 'filterRows', from: 'projected', as: 'filtered', filters: [{ field: 'Chosen', op: 'equals', value: 17 }] }],
      result: { tables: [{ ...TABLE, name: 'filtered', columns: ['Chosen'] }] }
    } } });
    assert.equal(exported.status, 200, JSON.stringify(exported.json));
    return exported.json.package;
  };
  const prepare = (pkg, overrides) => post('/template-transfer/prepare', { package: pkg, mode: 'new', overrides });
  for (const [left, right, expected] of [
    ['OwnerA', 'OwnerB', { kind: 'card', className: 'Person' }],
    ['StatusA', 'StatusB', { kind: 'lookup', lookupType: 'Statuses' }]
  ]) {
    const portable = await pkg(left, right);
    const prepared = await prepare(portable, [{ path: valuePath, value: 42 }]);
    assert.equal(prepared.status, 200, JSON.stringify(prepared.json));
    assert.equal(prepared.json.checks.executionReady, true, JSON.stringify(prepared.json));
    const [reference] = prepared.json.checks.environmentReferences;
    assert.equal(reference.path, valuePath);
    assert.equal(reference.value, 42);
    for (const [key, value] of Object.entries(expected)) assert.equal(reference[key], value);
    assert.equal(prepared.json.template.spec.steps[4].filters[0].value, 42);
  }
  for (const [left, right] of [['OwnerA', 'OtherOwner'], ['OwnerA', 'OwnerList'], ['OwnerA', 'Code'],
    ['OwnerA', 'HiddenOwner'], ['StatusA', 'OtherStatus']]) {
    const prepared = await prepare(await pkg(left, right));
    assert.equal(prepared.status, 200, JSON.stringify(prepared.json));
    assert.equal(prepared.json.checks.executionReady, false, JSON.stringify(prepared.json));
    assert.ok(prepared.json.checks.issues.some(({ path, code }) =>
      path === '$.spec.steps[2].on[0].output' && code === 'template_transfer_dependency_unverified'));
    assert.deepEqual(prepared.json.checks.environmentReferences, []);
  }
  assert.deepEqual(reads.map((path) => path.replace('/cmdbuild/services/rest/v3/', '')), [
    'classes/Person/cards/17', 'classes/Person/cards/42', 'lookup_types/Statuses/values/17', 'lookup_types/Statuses/values/42'
  ]);
});

test('shared refresh rechecks publish permission after computation and keeps the original snapshot on revocation', async (t) => {
  const redis = await redisFixture(t);
  const code = 'RevokedRefresh';
  const spec = { version: 1, steps: [SELECT], result: { tables: [PAGED] }, publish: SHARED };
  const entered = deferredSignal();
  const release = deferredSignal();
  const editorPermissions = [];
  let editorCanUpdate = true;
  const mock = await upstream(t, { [code]: spec }, async ({ pathname }, token) => {
    if (pathname.endsWith('/Cst_QueryTemplate/cards') && token === 'revoked-editor') {
      editorPermissions.push(editorCanUpdate);
      return { data: [templateCard(code, spec, editorCanUpdate)] };
    }
    if (pathname.endsWith('/classes/Asset/cards')) {
      if (token === 'revoked-editor') {
        entered.resolve();
        await release.promise;
      }
      return { data: rows(token) };
    }
  });
  const request = await backend(t, mock, redis.origin);
  const initial = await publish(request, code, spec, 'publisher');
  assert.equal(initial.status, 200, JSON.stringify(initial.json));
  const publicPath = '/public-snapshots/' + code + '/run?json=true';
  const before = await request(publicPath);
  assert.equal(before.status, 200);
  assert.equal(before.json.tables[0].rows[0].Code, 'publisher');
  const pending = request('/templates/' + code + '/refresh-snapshot?cmdpTableShell=1', {
    token: 'revoked-editor', method: 'POST',
    body: { expectedMode: 'shared', expectedSnapshotRevision: before.json.cache.snapshotRevision }
  });
  try {
    await Promise.race([entered.promise, pending.then((response) => assert.fail(JSON.stringify(response)))]);
    assert.ok(editorPermissions.includes(true), 'the initial template read granted editor access');
    editorCanUpdate = false;
  } finally {
    release.resolve();
  }
  const rejected = await pending;
  assert.equal(rejected.status, 403, JSON.stringify(rejected.json));
  assert.equal(rejected.json.reason, 'template_update_forbidden');
  assert.equal(rejected.json.result, undefined);
  assert.equal(rejected.json.tableView, undefined);
  assert.equal(editorPermissions.at(-1), false);
  assert.equal(redis.commits.length, 1, 'nothing was written after revocation');
  assert.deepEqual(await request(publicPath), before);
});

test('Redis fences delayed snapshot writes and distinguishes a timeout before EVAL', async (t) => {
  const code = 'CommitDeadline';
  const spec = { version: 1, steps: [SELECT], result: { tables: [PAGED] }, publish: SHARED };
  const { request, redis, putLimits, getConfig } = await executionConfigFixture(t, { templates: { [code]: spec }, read(url, token) {
    if (url.pathname.endsWith('/classes/Asset/cards')) return { data: rows(token) };
  } });
  const timeoutMs = 1000;
  assert.equal((await publish(request, code, spec, 'original')).status, 200);
  const saved = await putLimits({ executionTimeoutMs: timeoutMs });
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  assert.equal((await getConfig()).runtimeConfig.executionLimits.executionTimeoutMs, timeoutMs);
  const publicPath = '/public-snapshots/' + code + '/run?json=true';
  const before = (await request(publicPath)).json;
  const revision = before.cache.snapshotRevision;
  assert.ok(revision);
  assert.equal(before.tables[0].rows[0].Code, 'original');
  const initialIndex = [...redis.sets].map(([key, items]) => [key, [...items]]);
  const refresh = () => request('/templates/' + code + '/refresh-snapshot?cmdpTableShell=1', {
    method: 'POST', token: 'replacement', body: { expectedMode: 'shared', expectedSnapshotRevision: revision }
  });
  const assertTimeout = (response, reason) => {
    assert.equal(response.status, 504, JSON.stringify(response.json));
    assert.equal(response.json.reason, reason);
    assert.equal(response.json.code, reason);
    assert.equal(response.json.result, undefined);
    assert.equal(response.json.tableView, undefined);
    const [limit] = response.json.diagnostics.limits;
    assert.deepEqual([limit.phase, limit.table, limit.limitName, limit.reason],
      ['commit', '', 'executionTimeoutMs', 'deadline_exceeded']);
    assert.equal(limit.source, 'runtime-settings');
    assert.equal(limit.configKey, 'executionTimeoutMs');
    assert.equal(limit.effectiveLimit, timeoutMs);
    assert.equal(limit.stepAlias, undefined);
  };

  redis.faults.timeReplyDelay = 350;
  redis.faults.beforeCommit = async ({ sampledTime, deadline }) => {
    assert.ok(deadline > redis.redisNow(), 'EVAL was sent before the translated deadline');
    assert.ok(deadline - sampledTime <= timeoutMs - 300, 'TIME reply transit consumes the commit budget');
    await new Promise((resolve) => setTimeout(resolve, deadline - redis.redisNow() + 30));
  };
  assertTimeout(await publish(request, code, spec, 'replacement'), 'draft_preview_timeout');
  assertTimeout(await refresh(), 'snapshot_refresh_timeout');
  assert.deepEqual(redis.commits.map(({ outcome }) => outcome), [1, -1, -1]);
  assert.deepEqual((await request(publicPath)).json, before);

  redis.faults.timeReplyDelay = timeoutMs + 150;
  assertTimeout(await refresh(), 'snapshot_refresh_timeout');
  assert.equal(redis.commits.length, 3, 'a TIME reply arriving out of budget cannot dispatch EVAL');
  assert.deepEqual((await request(publicPath)).json, before);
  assert.deepEqual([...redis.sets].map(([key, items]) => [key, [...items]]), initialIndex);
});

test('Redis reports an unreadable TLS CA after startup without exposing its path', async (t) => {
  const redis = await redisFixture(t);
  const directory = await mkdtemp(join(tmpdir(), 'cmdp-redis-ca-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const caFile = join(directory, 'fixture-private-ca.pem');
  await writeFile(caFile, rootCertificates[0]);
  const spec = { version: 1, steps: [SELECT], result: { tables: [TABLE] }, publish: STATIC };
  const mock = await upstream(t, { TlsFailure: spec }, () => {});
  const request = await backend(t, mock, redis.origin, {
    CMDP_LOG_LEVEL: 'warn', CMDP_LOG_FORMAT: 'json', CMDP_TLS_CA_FILE: caFile, NODE_EXTRA_CA_CERTS: caFile,
    CMDBDYNAMIC_REDIS_URL: redis.origin.replace('redis:', 'rediss:')
  });
  await unlink(caFile);
  const health = await request('/health/redis');
  assert.equal(health.status, 503);
  const { redisFailure } = health.json.redis;
  assertRootFailure(redisFailure, 'connection');
  const events = request.logs('redis.unavailable');
  assert.deepEqual(events[0].redisFailure, { ...redisFailure, operation: 'tls_ca' });
  assert.doesNotMatch(JSON.stringify(events), /fixture-private-ca|ENOENT/);
  const baseline = await readBaseline(request, 'TlsFailure');
  assert.deepEqual(snapshotStorageFailure(baseline, 'publication_baseline', 'backoff').rootFailure, redisFailure);
  assert.equal(redis.snapshotReads, 0);
});

test('snapshot commit reports a TIME failure and preserves its incident during backoff', async (t) => {
  const redis = await redisFixture(t);
  const syslog = await syslogFixture(t);
  const code = 'CommitStorageFailure';
  const spec = { version: 1, steps: [SELECT], result: { tables: [TABLE] }, publish: SHARED };
  const entered = deferredSignal();
  const release = deferredSignal();
  const mock = await upstream(t, { [code]: spec }, async (url, token) => {
    if (url.pathname.endsWith('/classes/Asset/cards')) {
      if (token === 'waiting') { entered.resolve(); await release.promise; }
      return { data: rows(token) };
    }
  });
  const env = { ...syslog.env, CMDP_LOG_LEVEL: 'warn', CMDP_LOG_FORMAT: 'json', CMDBDYNAMIC_REDIS_TIMEOUT_MS: '250' };
  const writer = await backend(t, mock, redis.origin, env);
  const witness = await backend(t, mock, redis.origin);
  const path = '/public-snapshots/' + code + '/run?json=true';
  assert.equal((await publish(writer, code, spec, 'initial')).status, 200);
  const before = await witness(path);
  const baseline = await readBaseline(writer, code);
  const write = (token) => postPublish(writer, code, spec, baseline.json.publishBaseline, token);
  const waiting = write('waiting');
  let timedOut;
  try {
    await Promise.race([entered.promise, waiting.then((response) => assert.fail(JSON.stringify(response)))]);
    redis.faults.timeReplyDelay = 500;
    timedOut = await write('timed-out');
  } finally {
    release.resolve();
  }
  const paused = await waiting;
  assert.equal(timedOut.status, 503, JSON.stringify(timedOut.json));
  const first = timedOut.json.diagnostics.snapshotStorage;
  assert.deepEqual(first, { phase: 'snapshot_commit', cause: 'timeout', incidentId: first.incidentId, timeoutMs: 250, operation: 'TIME' });
  assert.match(first.incidentId, /^[0-9a-f-]{36}$/);
  assert.equal(paused.status, 503, JSON.stringify(paused.json));
  const second = paused.json.diagnostics.snapshotStorage;
  assert.equal(second.phase, 'snapshot_commit');
  assert.equal(second.cause, 'backoff');
  assert.equal(second.rootFailure.incidentId, first.incidentId);
  assert.equal(second.rootFailure.timeoutMs, 250);
  assert.equal(redis.commits.length, 1, 'neither failed commit dispatched EVAL');
  assert.deepEqual(await witness(path), before);
  const stdoutEvents = writer.logs('snapshot.commit_failed');
  assert.equal(stdoutEvents.length, 2);
  const syslogCommits = () => syslog.events.filter((entry) => entry.event === 'snapshot.commit_failed');
  const syslogDeadline = Date.now() + 2000;
  while (syslogCommits().length < 2 && Date.now() < syslogDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  for (const events of [stdoutEvents, syslogCommits()]) {
    assert.deepEqual(events.map(({ snapshotStorage }) => snapshotStorage), [first, second]);
    assert.doesNotMatch(JSON.stringify(events), privateRedisDetails);
  }
});

test('lost Redis ACK permits same-instance readback without repeating the write', async (t) => {
  const redis = await redisFixture(t);
  const code = 'CommitAck';
  const spec = { version: 1, steps: [SELECT], result: { tables: [PAGED] }, publish: SHARED };
  const mock = await upstream(t, { [code]: spec }, (url, token) => {
    if (url.pathname.endsWith('/classes/Asset/cards')) return { data: rows(token) };
  });
  const env = { CMDP_DRAFT_PREVIEW_TIMEOUT_MS: '1000', CMDBDYNAMIC_REDIS_TIMEOUT_MS: '2000' };
  const writer = await backend(t, mock, redis.origin, env);
  assert.equal((await publish(writer, code, spec, 'original')).status, 200);
  const publicPath = '/public-snapshots/' + code + '/run?json=true';
  const before = await writer(publicPath);
  const assertUnknown = (response) => {
    assert.equal(response.status, 503, JSON.stringify(response.json));
    assert.equal(response.json.reason, 'snapshot_commit_outcome_unknown');
    assert.equal(response.json.code, response.json.reason);
    assert.equal(response.json.result, undefined);
    assert.equal(response.json.tableView, undefined);
    const diagnostics = response.json.diagnostics.snapshotStorage;
    assert.equal(diagnostics.phase, 'snapshot_commit');
    assert.equal(diagnostics.operation, 'EVAL');
    assert.match(diagnostics.incidentId, /^[0-9a-f-]{36}$/);
    assert.doesNotMatch(JSON.stringify(diagnostics), privateRedisDetails);
  };

  redis.faults.commitAck = 'hold';
  assertUnknown(await writer('/templates/' + code + '/refresh-snapshot?cmdpTableShell=1', {
    method: 'POST', token: 'shared', body: {
      expectedMode: 'shared', expectedSnapshotRevision: before.json.cache.snapshotRevision
    }
  }));
  const shared = await writer(publicPath);
  assert.equal(shared.status, 200);
  assert.notEqual(shared.json.cache.snapshotRevision, before.json.cache.snapshotRevision);
  assert.equal(shared.json.tables[0].rows[0].Code, 'shared');

  redis.faults.commitAck = 'drop';
  assertUnknown(await publish(writer, code, spec, 'republished'));
  const republished = await writer(publicPath);
  assert.equal(republished.status, 200);
  assert.notEqual(republished.json.cache.snapshotRevision, shared.json.cache.snapshotRevision);
  assert.equal(republished.json.tables[0].rows[0].Code, 'republished');
  assert.deepEqual(redis.commits.map(({ outcome }) => outcome), [1, 1, 1], 'each write was dispatched exactly once');
});

test('a timed out Publish cannot replace a newer first publication or republish', { timeout: 10000 }, async (t) => {
  const redis = await redisFixture(t);
  const code = 'LatePublish';
  const spec = { version: 1, steps: [SELECT], result: { tables: [PAGED] }, publish: SHARED };
  const mock = await upstream(t, { [code]: spec }, (url, token) => {
    if (url.pathname.endsWith('/classes/Asset/cards')) return { data: rows(token) };
  });
  const env = { CMDBDYNAMIC_REDIS_TIMEOUT_MS: '400', CMDP_DRAFT_PREVIEW_TIMEOUT_MS: '5000' };
  const writer = await backend(t, mock, redis.origin, env);
  const competitor = await backend(t, mock, redis.origin, env);
  const publicPath = '/public-snapshots/' + code + '/run?cmdpTableShell=1';
  assert.equal((await postPublish(writer, code, spec, undefined)).json.code, 'publication_baseline_required');
  assert.equal(redis.values.size, 0, 'reading a missing baseline does not create a generation');

  for (const action of ['first', 'replace']) {
    const baseline = await readBaseline(writer, code);
    assert.equal(baseline.status, 200);
    if (action === 'first') assert.equal(baseline.json.snapshotRevision, null);
    else assert.match(baseline.json.snapshotRevision, /^[a-f0-9]{64}$/);
    const entered = deferredSignal();
    const release = deferredSignal();
    const previousCommits = redis.commits.length;
    redis.faults.beforeCommit = () => {
      entered.resolve();
      return release.promise;
    };
    const pending = postPublish(writer, code, spec, baseline.json.publishBaseline, 'late-' + action);
    let shell;
    try {
      await Promise.race([entered.promise, pending.then((response) => assert.fail(JSON.stringify(response)))]);
      redis.faults.beforeCommit = null;
      const uncertain = await pending;
      assert.equal(uncertain.status, 503);
      assert.equal(uncertain.json.code, 'snapshot_commit_outcome_unknown');
      assert.deepEqual((await readBaseline(competitor, code)).json, baseline.json);
      const winning = await postPublish(competitor, code, spec, baseline.json.publishBaseline, 'winner-' + action);
      assert.equal(winning.status, 200, JSON.stringify(winning.json));
      shell = await competitor(publicPath);
      assert.equal(shell.json.tableView.snapshotRevision, winning.json.cache.snapshotRevision);
    } finally {
      redis.faults.beforeCommit = null;
      release.resolve();
    }
    // The fixture resumes the delayed Redis command after the winner wrote.
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(redis.commits.slice(previousCommits).map(({ outcome }) => outcome), [0, 1]);
    assert.deepEqual(await competitor(publicPath), shell);
    const page = await competitor('/public-snapshots/' + code + '/table-page?cmdpTable=' + encodeURIComponent(JSON.stringify({
      table: 'items', op: 'rows', limit: 10, snapshotRevision: shell.json.tableView.snapshotRevision
    })));
    assert.deepEqual(page.json.table.rows, [{ Code: 'winner-' + action }]);
    const stale = await postPublish(writer, code, spec, baseline.json.publishBaseline);
    assert.equal(stale.status, 409);
    assert.equal(stale.json.code, 'snapshot_publish_conflict');
    assert.equal(redis.commits.length, previousCommits + 2);
  }
  const state = [...redis.values.keys()].find((key) => key.includes(':snapshot-state:'));
  redis.values.set(state, 'pending:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
  const blocked = await readBaseline(writer, code);
  assert.equal(blocked.status, 409);
  assert.equal(blocked.json.code, 'snapshot_revocation_pending');
});

test('Publish baseline uses the configured exact or ignore key and never the public fallback', async (t) => {
  const redis = await redisFixture(t);
  const spec = { version: 1, steps: [SELECT], result: { tables: [TABLE] }, publish: { ...SHARED, paramsMode: 'exact' } };
  const ignore = { ...spec, publish: { ...SHARED, paramsMode: 'ignore' } };
  const mock = await upstream(t, { Exact: spec, Ignore: ignore }, (url) => {
    if (url.pathname.endsWith('/classes/Asset/cards')) return { data: rows('asset') };
  });
  const request = await backend(t, mock, redis.origin);
  const params = { count: 2, enabled: false };
  const exact = await readBaseline(request, 'Exact', params);
  assert.equal(exact.status, 200);
  assert.equal((await postPublish(request, 'Exact', spec, exact.json.publishBaseline, 'editor', { count: '2', enabled: false })).status, 409);
  assert.equal((await postPublish(request, 'Exact', spec, exact.json.publishBaseline, 'editor', params)).status, 200);
  assert.equal((await readBaseline(request, 'Exact', {})).json.snapshotRevision, null);
  const ignored = await readBaseline(request, 'Ignore');
  assert.equal(ignored.status, 200);
  assert.equal((await postPublish(request, 'Ignore', ignore, ignored.json.publishBaseline, 'editor', params)).status, 200);
  assert.match((await readBaseline(request, 'Ignore', params)).json.snapshotRevision, /^[a-f0-9]{64}$/);
});

test('a stored page size reaches the public table and details only after shared refresh', async (t) => {
  const redis = await redisFixture(t);
  const code = 'PageSizing';
  const largeTable = { mode: 'key', groupKeys: ['Band'],
    selector: { kind: 'result', source: 'items', idField: 'Category', labelField: 'Category', matchField: 'Category' } };
  const spec = { version: 1, params: { system: { type: 'string', default: 'Default system' } },
    steps: [SELECT, { type: 'enrichRows', from: 'items', as: 'view', purpose: 'viewComposer',
    columns: [{ path: 'Band', as: 'Band' }] }],
    result: { tables: [{ name: 'view', title: 'Report for ${param.system}', columns: ['Band', 'Code'], presentation: { largeTable } }] }, publish: SHARED };
  const config = { _id: 9, Code: ROOT, RootCode: ROOT, Active: true,
    RuntimeConfigJson: JSON.stringify({ executionLimits: { reportPageSize: 3 } }) };
  const records = Array.from({ length: 12 * 4 * 4 }, (_, index) => ({
    _id: index + 1, Code: 'item-' + index, Category: 'cat-' + Math.floor(index / 16), Band: 'band-' + Math.floor(index / 4) % 4
  }));
  const mock = await upstream(t, { [code]: spec }, async (url, token, req) => {
    if (url.pathname.endsWith('/sessions/current') && token === 'admin') {
      return { data: { username: token, role: 'Admin', rolePrivileges: { admin_classes_modify: true } } };
    }
    if (url.pathname.endsWith('/Cst_QueryToolConfig/cards/9') && req.method === 'PUT') {
      const input = [];
      for await (const chunk of req) input.push(chunk);
      Object.assign(config, JSON.parse(Buffer.concat(input)));
      return { data: config };
    }
    if (url.pathname.endsWith('/Cst_QueryToolConfig/cards')) return { data: [config] };
    if (url.pathname.endsWith('/classes/Asset/cards')) return { data: records };
  });
  const request = await backend(t, mock, redis.origin);
  const published = await publish(request, code, spec);
  assert.equal(published.status, 200, JSON.stringify(published.json));
  const shellPath = '/public-snapshots/' + code + '/run?cmdpTableShell=1';
  const page = (snapshotRevision, query) => request('/public-snapshots/' + code + '/table-page?cmdpTable=' +
    encodeURIComponent(JSON.stringify({ table: 'view', snapshotRevision, ...query })));
  const verify = async (view, size) => {
    assert.equal(view.pageSize, size);
    const options = await page(view.snapshotRevision, { op: 'options', limit: 10 });
    assert.equal(options.status, 200, JSON.stringify(options.json));
    assert.equal(options.json.items.length, 10);
    assert.equal(options.json.total, 12);
    const key = options.json.items[0].key;
    const summary = await page(view.snapshotRevision, { op: 'rows', key, limit: view.pageSize });
    assert.equal(summary.status, 200, JSON.stringify(summary.json));
    assert.equal(summary.json.table.rows.length, size);
    assert.equal(summary.json.total, 4);
    const details = await page(view.snapshotRevision, { op: 'details', key, group: summary.json.groupIds[0], limit: view.pageSize });
    assert.equal(details.status, 200, JSON.stringify(details.json));
    assert.equal(details.json.table.rows.length, size);
    assert.equal(details.json.total, 4);
  };
  const initialShell = (await request(shellPath)).json;
  assert.equal(initialShell.result.tables[0].title, 'Report for Default system');
  const before = initialShell.tableView;
  await verify(before, 3);
  config.RuntimeConfigJson = JSON.stringify({ executionLimits: { reportPageSize: 2 } });
  assert.deepEqual((await request(shellPath)).json.tableView, before);
  const readerRefresh = await request('/templates/' + code + '/refresh-snapshot?cmdpTableShell=1', { token: 'reader', method: 'POST',
    body: { expectedMode: 'personal', expectedSnapshotRevision: before.snapshotRevision } });
  assert.equal(readerRefresh.status, 200, JSON.stringify(readerRefresh.json));
  assert.equal(readerRefresh.json.tableView.kind, 'personal');
  assert.deepEqual((await request(shellPath)).json.tableView, before);
  const refreshed = await request('/templates/' + code + '/refresh-snapshot?cmdpTableShell=1', { token: 'editor', method: 'POST',
    body: { expectedMode: 'shared', expectedSnapshotRevision: before.snapshotRevision } });
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.json));
  assert.notEqual(refreshed.json.tableView.snapshotRevision, before.snapshotRevision);
  const updatedShell = (await request(shellPath)).json;
  assert.deepEqual(updatedShell.tableView, refreshed.json.tableView);
  assert.equal(updatedShell.result.tables[0].title, 'Report for Default system');
  await verify(refreshed.json.tableView, 2);
});

const executionConfigPath = (root = ROOT) => '/config?root=' + encodeURIComponent(root);

async function executionConfigFixture(t, { templates = {}, configs = { [ROOT]: {} }, read = () => {}, configRead } = {}) {
  const cards = Object.entries(configs).map(([root, runtimeConfig], index) => ({
    _id: index + 1, Code: root, RootCode: root, Active: true, Description: `Settings for ${root}`,
    RuntimeConfigJson: JSON.stringify(runtimeConfig)
  }));
  const writes = [];
  const payloads = [];
  const mock = await upstream(t, templates, async (url, token, req) => {
    if (url.pathname.endsWith('/sessions/current')) {
      return { data: { username: token, role: token === 'admin' ? 'Admin' : 'Reader',
        rolePrivileges: { admin_classes_modify: token === 'admin' } } };
    }
    for (const card of cards) {
      const path = '/classes/' + card.RootCode.replace(/QueryTool$/, '') + 'QueryToolConfig/cards';
      if (req.method === 'GET' && url.pathname.endsWith(path)) return configRead?.(card) || { data: [card] };
      if (req.method === 'POST' && url.pathname.endsWith(path)) {
        writes.push({ root: card.RootCode, method: req.method });
        return { status: 409 };
      }
      if (req.method === 'PUT' && url.pathname.endsWith(path + '/' + card._id)) {
        const input = [];
        for await (const chunk of req) input.push(chunk);
        const payload = JSON.parse(Buffer.concat(input));
        writes.push({ root: card.RootCode, method: req.method });
        payloads.push(payload);
        Object.assign(card, payload);
        return { data: card };
      }
    }
    return read(url, token);
  });
  const redis = await redisFixture(t);
  const request = await backend(t, mock, redis.origin, { CMDBDYNAMIC_REDIS_TIMEOUT_MS: '2000' });
  const putLimits = (executionLimits, { root = ROOT, token = 'admin', withCsrf, extraRuntime = {}, ...metadata } = {}) =>
    request(executionConfigPath(root) + '&scope=execution', { token, method: 'PUT', withCsrf,
      body: { ...metadata, runtimeConfig: { ...extraRuntime, executionLimits } } });
  const getConfig = async (root = ROOT) => {
    const response = await request(executionConfigPath(root), { token: 'admin' });
    assert.equal(response.status, 200, JSON.stringify(response.json));
    assert.equal(response.json.root, root);
    return response.json.config;
  };
  return { request, redis, putLimits, getConfig, writes, payloads, mock };
}

test('cache quotas and execution limits share the runtime card lease across workers', { timeout: 12000 }, async (t) => {
  const inside = deferredSignal();
  const resume = deferredSignal();
  let pause = false;
  const { request, redis, putLimits, mock, payloads } = await executionConfigFixture(t, {
    configRead(card) {
      if (!pause) return;
      pause = false;
      const snapshot = { ...card };
      inside.resolve();
      return resume.promise.then(() => ({ data: [snapshot] }));
    }
  });
  const other = await backend(t, mock, redis.origin, { CMDBDYNAMIC_REDIS_TIMEOUT_MS: '2000' });
  const path = '/config?configScope=cache';
  const admin = { token: 'admin' };
  const { revision, runtimeConfig } = (await request(path, admin)).json;
  const save = () => other(path, { ...admin, method: 'PUT', body: { revision, runtimeConfig: {
    cacheLimits: { ...runtimeConfig.cacheLimits, maxEntries: 789 }
  } } });
  pause = true;
  const changing = putLimits({ maxRowsMax: 1300 });
  try {
    await inside.promise;
    const conflict = await save();
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json.code, 'runtime_config_busy');
  } finally { resume.resolve(); }
  assert.equal((await changing).status, 200);
  redis.faults.rejectMirror = true;
  const saved = await save();
  assert.equal(saved.status, 200);
  assert.equal(saved.json.warning, 'cache_policy_sync_pending');
  const config = JSON.parse(payloads.at(-1).RuntimeConfigJson);
  assert.deepEqual(config.executionLimits, JSON.parse(payloads.at(-2).RuntimeConfigJson).executionLimits);
  assert.equal(config.cacheLimits.maxEntries, 789);
  const value = (part) => [...redis.values].find(([key]) => key.includes(part))[1];
  assert.notEqual(JSON.parse(value(':cache-policy-v3:')).revision, value(':cache-policy-revision:'));
  redis.faults.rejectMirror = false;
  const repaired = await request(path, admin);
  assert.equal(repaired.json.warning, undefined);
  assert.equal(JSON.parse(value(':cache-policy-v3:')).revision, saved.json.revision);
});

test('cache quotas are global, revision checked, and isolated from other config scopes', async (t) => {
  const { request, writes, getConfig, putLimits, payloads } = await executionConfigFixture(t, { configs: {
    [ROOT]: { runtimeCache: { refreshCooldownSec: 67 } }, Other_QueryTool: {}
  } });
  const path = '/config?configScope=cache';
  const admin = { token: 'admin' };
  assert.equal((await request(path, { token: 'editor' })).status, 403);
  const before = await request(path, admin);
  assert.equal(before.status, 200, JSON.stringify(before.json));
  const { runtimeConfig: { cacheLimits: defaults }, revision } = before.json;
  assert.equal(defaults.maxEntries, 50000);
  const put = (changes, options = {}) => request(path + '&root=Other_QueryTool', { ...admin, method: 'PUT',
    body: { revision, runtimeConfig: { cacheLimits: { ...defaults, ...changes } } }, ...options });
  assert.equal((await put({}, { token: 'editor' })).status, 403);
  assert.equal((await put({}, { withCsrf: false })).status, 403);
  for (const invalid of [{ maxSourceMiB: 15 }, { maxEntries: '500' }, { maxEntryMiB: 17, maxSourceMiB: 16 },
    { maxDependencies: 1.5 }, { maxResultMiB: 513 }, { extra: true }]) {
    assert.equal((await put(invalid)).status, 422);
  }
  assert.deepEqual(writes, []);
  const changed = await put({ maxEntries: 12345 });
  assert.equal(changed.status, 200, JSON.stringify(changed.json));
  assert.notEqual(changed.json.revision, revision);
  assert.deepEqual(writes, [{ root: ROOT, method: 'PUT' }]);
  assert.equal((await put({ maxEntries: 888 })).status, 409);
  assert.equal((await getConfig()).runtimeConfig.runtimeCache.refreshCooldownSec, 67);
  assert.equal((await getConfig()).runtimeConfig.cacheLimits, undefined);
  assert.equal((await putLimits({ maxRowsMax: 1300 }, { extraRuntime: { cacheLimits: defaults } })).status, 200);
  assert.equal(JSON.parse(payloads.at(-1).RuntimeConfigJson).cacheLimits.maxEntries, 12345);
  assert.equal((await request(path, admin)).json.runtimeConfig.cacheLimits.maxEntries, 12345);
});

test('scoped execution settings require admin and CSRF, validate bounds without writes, and merge per root', async (t) => {
  const anotherRoot = 'Other_QueryTool';
  const { putLimits, getConfig, writes, payloads } = await executionConfigFixture(t, { configs: {
    [ROOT]: { executionLimits: { maxRowsDefault: 321, reportPageSize: 13 },
      runtimeCache: { refreshCooldownSec: 67 }, assistant: { llm: { maxTokens: 4096 } } },
    [anotherRoot]: { executionLimits: { reportPageSize: 27 } }
  } });
  const original = await getConfig();
  const other = await getConfig(anotherRoot);
  const changes = { maxRowsMax: 1500, maxSelectionScanRowsDefault: 15000, executionTimeoutMs: 90000 };
  const { executionLimits: defaults } = original.runtimeConfig;
  assert.equal(defaults.maxRowsMax, 2000);
  assert.equal(defaults.maxPagedRows, 10000);
  assert.equal(defaults.executionTimeoutMs, 60000);
  assert.equal(defaults.maxRestCallsDefault, 10000);
  assert.equal(defaults.maxRestCallsMax, 10000);
  assert.equal(defaults.maxSelectionScanRowsDefault, 10000);
  assert.equal(defaults.maxSelectionScanRowsMax, 10000);

  const readerDenied = await putLimits(changes, { token: 'editor' });
  assert.equal(readerDenied.status, 403, JSON.stringify(readerDenied.json));
  assert.equal(readerDenied.json.code, 'report_execution_limits_forbidden');
  const csrfDenied = await putLimits(changes, { withCsrf: false });
  assert.equal(csrfDenied.status, 403, JSON.stringify(csrfDenied.json));
  for (const [key, value] of [
    ['maxRestCallsMax', 10001], ['maxSelectionScanRowsMax', 100001], ['maxRowsMax', 10001],
    ['maxPagedRows', 50001], ['executionTimeoutMs', 300001], ['maxPagedRows', 0],
    ['maxPagedRows', '15000'], ['executionTimeoutMs', 999], ['executionTimeoutMs', 1000.5],
    ['maxPagedRows', defaults.maxRowsMax], ['maxRestCallsDefault', defaults.maxRestCallsMax + 1]
  ]) {
    const invalid = await putLimits({ [key]: value });
    assert.equal(invalid.status, 422, `${key}: ${JSON.stringify(invalid.json)}`);
    assert.equal(invalid.json.code, 'runtime_config_invalid');
    assert.ok(invalid.json.errors.some(({ path }) => path === 'executionLimits.' + key), JSON.stringify(invalid.json));
  }
  assert.deepEqual(writes, []);
  assert.deepEqual(await getConfig(), original);

  const saved = await putLimits(changes, { active: false, description: 'Do not overwrite', extraRuntime: {
    runtimeCache: { refreshCooldownSec: 2 }, assistant: { llm: { maxTokens: 512 } }
  } });
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  const expected = { ...original, runtimeConfig: { ...original.runtimeConfig,
    executionLimits: { ...defaults, ...changes, maxRowsDefault: 15000, maxRowsPreviewDefault: 15000,
      maxRowsDataPreviewDefault: 15000, maxPagedRows: 15000, maxSelectionScanRowsMax: 15000,
      maxRelationsPerCardDefault: 15000, maxRelationsPerCardMax: 15000 } } };
  assert.deepEqual(JSON.parse(payloads[0].RuntimeConfigJson).executionLimits, { ...changes, reportPageSize: 13 });
  assert.deepEqual(saved.json.config, expected);
  assert.deepEqual(await getConfig(), expected);
  assert.deepEqual(await getConfig(anotherRoot), other);
  assert.deepEqual(writes, [{ root: ROOT, method: 'PUT' }]);
  assert.deepEqual(Object.keys(payloads[0]), ['RuntimeConfigJson']);
});

test('scoped execution settings never write from an unconfirmed configuration read', async (t) => {
  let failure;
  const { putLimits, writes } = await executionConfigFixture(t, { configRead: (card) => {
    if (failure === 'malformed') return { data: [{ ...card, RuntimeConfigJson: '{' }] };
    if (failure === 'upstream-error') return { success: false, data: [], total: 1 };
    if (failure === 'incomplete') return { data: [card], total: 2 };
    if (failure === 'unknown') return { data: [], total: null };
    if (failure === 'denied') return { data: [{ ...card, _can_read: false }] };
  } });
  for (failure of ['malformed', 'upstream-error', 'incomplete', 'unknown', 'denied']) {
    const result = await putLimits({ reportPageSize: 17 });
    assert.equal(result.status, failure === 'denied' ? 403 : 502, `${failure}: ${JSON.stringify(result.json)}`);
  }
  assert.deepEqual(writes, []);
});

test('dynamic first pages and options fail closed on runtime config errors, but existing views stay readable', async (t) => {
  const plain = { version: 1, steps: [SELECT], result: { tables: [PAGED] } };
  const keyed = { ...plain, result: { tables: [{ ...TABLE, presentation: { largeTable: { mode: 'key',
    selector: { kind: 'result', source: 'items', idField: 'Code', labelField: 'Code', matchField: 'Code' }
  } } }] } };
  const card = { _id: 1, Code: ROOT, Active: true };
  let config = { data: [] };
  let configReads = 0;
  let cardReads = 0;
  const mock = await upstream(t, { ConfigPlain: plain, ConfigKeyed: keyed }, (url) => {
    if (url.pathname.endsWith('/Cst_QueryToolConfig/cards')) { configReads++; return config; }
    if (url.pathname.endsWith('/classes/Asset/cards')) {
      cardReads++;
      return { data: [{ _id: 1, Code: 'a' }, { _id: 2, Code: 'b' }] };
    }
  });
  const request = await backend(t, mock, undefined, { CMDBUILD_RETRY_MAX_ATTEMPTS: '1' });
  const page = (name, op, extra = {}) => request(`/templates/${name}/table-page?` + new URLSearchParams({
    cmdpTable: JSON.stringify({ table: 'items', op, limit: 1, ...extra })
  }), { token: 'editor' });

  const first = await page('ConfigPlain', 'rows');
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.ok(first.json.viewId);
  assert.equal(first.json.total, 2);
  config = { data: [{ ...card, Active: false, RuntimeConfigJson: '{inactive-private' }] };
  const inactive = await page('ConfigKeyed', 'options');
  assert.equal(inactive.status, 200, JSON.stringify(inactive.json));
  assert.equal(inactive.json.items.length, 1);
  assert.equal(inactive.json.total, 2);

  for (const [failure, status, reason] of [
    [{ status: 503, data: 'private-upstream' }, 502, 'report_runtime_config_unavailable'],
    [{ success: false }, 502, 'report_runtime_config_unavailable'],
    [{ data: 'private-upstream' }, 502, 'report_runtime_config_unavailable'],
    [{ data: [], total: 1 }, 502, 'report_runtime_config_unavailable'],
    [{ data: [{ ...card, RuntimeConfigJson: '{malformed-private' }] }, 502, 'report_runtime_config_unavailable'],
    [{ data: [{ ...card, RuntimeConfigJson: '{"executionLimits":[]}' }] }, 502, 'report_runtime_config_unavailable'],
    [{ status: 401 }, 403, 'data_access_denied'],
    [{ data: [{ ...card, _can_read: false }] }, 403, 'data_access_denied']
  ]) {
    config = failure;
    const before = cardReads;
    for (const response of [await page('ConfigPlain', 'rows'), await page('ConfigKeyed', 'options')]) {
      assert.equal(response.status, status, JSON.stringify(response.json));
      assert.equal(response.json.reason, reason);
      assert.equal(response.json.viewId, undefined);
      assert.doesNotMatch(JSON.stringify(response.json), /private/);
    }
    assert.equal(cardReads, before);
    const reads = configReads;
    const next = await page('ConfigPlain', 'rows', { viewId: first.json.viewId, offset: 1 });
    assert.equal(next.status, 200, JSON.stringify(next.json));
    assert.equal(next.json.table.rows[0].Code, 'b');
    assert.equal(configReads, reads);
    assert.equal(cardReads, before);
  }
});

test('scoped general settings patch only the cooldown in raw storage and never overwrite malformed config', async (t) => {
  const raw = { runtimeCache: { refreshCooldownSec: 5, other: ['keep'] }, executionLimits: { reportPageSize: 7 },
    assistant: { diagnostics: { extension: true }, prompt: { extension: 'keep' } }, d2: null, extension: { value: 1 } };
  let card = { _id: 1, Code: ROOT, RootCode: ROOT, Description: '', Active: false, RuntimeConfigJson: JSON.stringify(raw) };
  let readOverride;
  const writes = [];
  const mock = await upstream(t, {}, async (url, _token, req) => {
    if (req.method === 'GET' && url.pathname.endsWith('/Cst_QueryToolConfig/cards')) {
      return readOverride || { data: card ? [card] : [] };
    }
    if (req.method === 'PUT' && url.pathname.endsWith('/Cst_QueryToolConfig/cards/1') ||
        req.method === 'POST' && url.pathname.endsWith('/Cst_QueryToolConfig/cards')) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const payload = JSON.parse(Buffer.concat(chunks));
      writes.push({ method: req.method, ...payload, RuntimeConfigJson: JSON.parse(payload.RuntimeConfigJson) });
      card = { _id: 1, ...card, ...payload };
      return { data: card };
    }
  });
  const request = await backend(t, mock);
  const put = (refreshCooldownSec) => request(executionConfigPath() + '&scope=general', {
    token: 'editor', method: 'PUT', body: { active: true, description: 'ignored',
      runtimeConfig: { runtimeCache: { refreshCooldownSec, other: ['ignored'] }, executionLimits: { reportPageSize: 99 } } }
  });
  assert.equal((await put('60')).status, 422);
  assert.deepEqual(writes, []);
  const patched = await put(60);
  assert.equal(patched.status, 200, JSON.stringify(patched.json));
  assert.equal(card.Active, false);
  assert.equal(card.Description, '');
  assert.deepEqual(writes, [{ method: 'PUT', RuntimeConfigJson: { ...raw, runtimeCache: { ...raw.runtimeCache, refreshCooldownSec: 60 } } }]);

  card = { _id: 1, Code: ROOT, RuntimeConfigJson: { extension: null } };
  assert.equal((await put(70)).status, 200);
  assert.deepEqual(writes[1], { method: 'PUT', RuntimeConfigJson: { extension: null, runtimeCache: { refreshCooldownSec: 70 } } });
  assert.equal(Object.hasOwn(card, 'Active'), false);
  assert.equal(Object.hasOwn(card, 'Description'), false);
  assert.equal(Object.hasOwn(card, 'RootCode'), false);

  for (const malformed of [undefined, '{malformed-private', '[]', 'null', '{"runtimeCache":null}', '{"runtimeCache":[]}']) {
    card.RuntimeConfigJson = malformed;
    const refused = await put(80);
    assert.equal(refused.status, 502, JSON.stringify(refused.json));
    assert.equal(refused.json.code, 'runtime_config_unavailable');
    assert.doesNotMatch(JSON.stringify(refused.json), /malformed-private/);
    assert.equal(card.RuntimeConfigJson, malformed);
  }
  for (const invalidRead of [{ success: false }, { data: [], total: 1 }]) {
    readOverride = invalidRead;
    assert.equal((await put(80)).status, 502);
  }
  readOverride = { data: [{ ...card, _can_read: false }] };
  assert.equal((await put(80)).status, 403);
  assert.equal(writes.length, 2);

  readOverride = undefined;
  card = undefined;
  assert.equal((await put(90)).status, 200);
  assert.deepEqual(writes[2], { method: 'POST', Code: ROOT, RootCode: ROOT, Active: true,
    Description: `CMDB Dynamic Pages config for ${ROOT}`, RuntimeConfigJson: { runtimeCache: { refreshCooldownSec: 90 } } });
});

test('scoped execution settings let the same BFF scan and publish 15000 rows in a plain paged table', async (t) => {
  const code = 'ScopedPlainPagedLimits';
  const spec = { version: 1, steps: [SELECT], result: { tables: [PAGED] }, publish: STATIC };
  const records = Array.from({ length: 15000 }, (_, i) => ({ _id: i + 1, Code: `asset-${i + 1}` }));
  const { request, redis, putLimits, getConfig } = await executionConfigFixture(t, { templates: { [code]: spec }, read(url) {
    if (!url.pathname.endsWith('/classes/Asset/cards')) return;
    const start = Number(url.searchParams.get('start') || 0);
    const limit = Number(url.searchParams.get('limit') || records.length);
    return { data: records.slice(start, start + limit), total: records.length };
  } });
  const save = async (limits) => {
    const response = await putLimits(limits);
    assert.equal(response.status, 200, JSON.stringify(response.json));
    const config = (await getConfig()).runtimeConfig.executionLimits;
    for (const [key, value] of Object.entries(limits)) assert.equal(config[key], value, key);
  };
  const blockedByOutput = await publish(request, code, spec);
  assert.equal(blockedByOutput.status, 422, JSON.stringify(blockedByOutput.json));
  assert.equal(blockedByOutput.json.code, 'table_result_incomplete');
  assert.ok(blockedByOutput.json.diagnostics.limits.some(({ rowLimitCauses, effectiveLimit }) =>
    effectiveLimit === 10000 && rowLimitCauses?.includes('pagedCeiling')), JSON.stringify(blockedByOutput.json));

  assert.equal((await putLimits({ maxSelectionScanRowsDefault: 15000, maxSelectionScanRowsMax: 10000 })).status, 422);
  assert.equal(redis.commits.length, 0);

  await save({ maxSelectionScanRowsDefault: 15000 });
  const published = await publish(request, code, spec);
  assert.equal(published.status, 200, JSON.stringify(published.json).slice(0, 2000));
  assert.equal(redis.commits.length, 1);
  const shell = await request(`/public-snapshots/${code}/run?cmdpTableShell=1`);
  assert.equal(shell.status, 200, JSON.stringify(shell.json));
  const { snapshotRevision, pageSize } = shell.json.tableView;
  assert.ok(snapshotRevision);
  assert.equal(snapshotRevision, published.json.cache.snapshotRevision);
  assert.equal(pageSize, 50);
  const query = new URLSearchParams({ cmdpTable: JSON.stringify({
    table: 'items', op: 'rows', offset: 14999, limit: 1, snapshotRevision
  }) });
  const page = await request(`/public-snapshots/${code}/table-page?${query}`);
  assert.equal(page.status, 200, JSON.stringify(page.json));
  assert.equal(page.json.total, 15000);
  assert.equal(page.json.incomplete, false);
  assert.deepEqual(page.json.table.rows, [{ Code: 'asset-15000' }]);
});

test('scoped execution settings raise a 1000-call REST budget without replacing a snapshot on failure', async (t) => {
  const code = 'ScopedRestBudget';
  const spec = { version: 1, steps: [{ ...SELECT, columns: [{ path: 'Reference.Code', as: 'Detail' }] }],
    result: { tables: [{ ...TABLE, columns: ['Code', 'Detail'] }] }, publish: STATIC };
  let total = 1;
  let listReads = 0;
  let detailReads = 0;
  const { request, redis, putLimits, getConfig } = await executionConfigFixture(t, { templates: { [code]: spec }, read(url) {
    if (url.pathname.endsWith('/classes/Asset/attributes')) return { data: [
      { name: 'Code', type: 'string', active: true },
      { name: 'Reference', type: 'reference', targetClass: 'Target', active: true }
    ] };
    if (url.pathname.endsWith('/classes/Asset/cards')) {
      listReads += 1;
      const start = Number(url.searchParams.get('start') || 0);
      const limit = Number(url.searchParams.get('limit') || total);
      const data = Array.from({ length: Math.max(0, Math.min(limit, total - start)) }, (_, index) => ({
        _id: start + index + 1, Code: `asset-${start + index + 1}`, Reference: start + index + 1
      }));
      return { data, total };
    }
    const card = /\/classes\/Target\/cards\/(\d+)$/.exec(url.pathname);
    if (!card) return;
    detailReads += 1;
    return { data: { _id: Number(card[1]), Code: `detail-${card[1]}` } };
  } });
  const setBudget = async (budget) => {
    const response = await putLimits({ maxRowsMax: 900, maxSelectionScanRowsDefault: budget });
    assert.equal(response.status, 200, JSON.stringify(response.json));
    const { maxRestCallsDefault, maxRestCallsMax } = (await getConfig()).runtimeConfig.executionLimits;
    assert.equal(maxRestCallsDefault, budget);
    assert.equal(maxRestCallsMax, budget);
  };
  await setBudget(1000);
  const initial = await publish(request, code, spec);
  assert.equal(initial.status, 200, JSON.stringify(initial.json));
  const publicRun = () => request(`/public-snapshots/${code}/run?json=true`);
  const before = await publicRun();
  assert.equal(before.status, 200);
  assert.deepEqual(before.json.tables[0].rows, [{ Code: 'asset-1', Detail: 'detail-1' }]);
  assert.ok(before.json.cache.snapshotRevision);

  total = 1000;
  listReads = detailReads = 0;
  const failed = await publish(request, code, spec);
  assert.equal(failed.status, 422, JSON.stringify(failed.json));
  assert.equal(failed.json.code, 'table_result_incomplete');
  assert.equal(failed.json.result, undefined);
  const diagnostic = failed.json.diagnostics?.limits?.find(({ limitName }) => limitName === 'maxRestCalls');
  assert.ok(diagnostic, JSON.stringify(failed.json));
  assert.equal(diagnostic.effectiveLimit, 1000);
  assert.equal(diagnostic.observed, 1000);
  assert.equal(diagnostic.unit, 'calls');
  assert.equal(diagnostic.reason, 'limit_exceeded');
  const breakdown = diagnostic.restCallsByOperation;
  assert.ok(breakdown, JSON.stringify(diagnostic));
  assert.ok(Object.entries(breakdown).every(([operation, count]) =>
    ['cards', 'lists', 'lookups', 'other', 'relations', 'schema'].includes(operation) && Number.isSafeInteger(count) && count >= 0));
  assert.equal(Object.values(breakdown).reduce((sum, count) => sum + count, 0), 1000);
  assert.ok(breakdown.cards > 0 && breakdown.lists > 0);
  assert.equal(breakdown.lists, listReads);
  assert.equal(breakdown.cards, detailReads);
  assert.equal(redis.commits.length, 1);
  assert.deepEqual(await publicRun(), before);

  await setBudget(1200);
  listReads = detailReads = 0;
  const published = await publish(request, code, spec);
  assert.equal(published.status, 200, JSON.stringify(published.json).slice(0, 2000));
  assert.equal(detailReads, total);
  assert.equal(redis.commits.length, 2);
  const after = await publicRun();
  assert.equal(after.status, 200);
  assert.equal(after.json.cache.snapshotRevision, published.json.cache.snapshotRevision);
  assert.notEqual(after.json.cache.snapshotRevision, before.json.cache.snapshotRevision);
  assert.equal(after.json.tables[0].rows.length, total);
  assert.deepEqual(after.json.tables[0].rows.at(-1), { Code: 'asset-' + total, Detail: 'detail-' + total });
});

function toggleSpec(mode, publish = STATIC) {
  const largeTable = { mode, groupKeys: ['Description'], reductions: [{ column: 'Code', kind: 'count' }] };
  const steps = mode === 'key' ? [{ ...SELECT, as: 'source' }, {
    type: 'enrichRows', from: 'source', as: 'items', purpose: 'viewComposer',
    columns: [{ path: 'Description', as: 'Description' }]
  }] : [SELECT];
  if (mode === 'key') largeTable.selector = {
    kind: 'result', source: 'source', idField: 'Description', labelField: 'Description', matchField: 'Description'
  };
  return { version: 1, steps, publish,
    result: { tables: [{ ...TABLE, columns: ['Description', 'Code'], presentation: { largeTable } }] } };
}

const toggleCards = rows('needle-1', 'needle-2', 'needle-3', 'skip').map((card, index) => ({ ...card,
  Description: index === 2 ? 'west' : 'east', Private: 'not projected'
}));

function togglePage(request, collection, code, query, options) {
  return request(`/${collection}/${code}/table-page?cmdpTable=` + encodeURIComponent(JSON.stringify({
    table: 'items', op: 'rows', ...query
  })), options);
}

function assertCsv(response, lines) {
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.contentType, 'text/csv; charset=utf-8');
  assert.match(response.disposition, /^attachment;.*\.csv/iu);
  assert.equal(response.csv, '\uFEFF' + lines.join('\r\n') + '\r\n');
}

async function lookupDisplayFixture(t, baseTable, {
  published = false, autoPage = false, multiple = false, previousType = 'Models', redisUrl
} = {}) {
  const redis = redisUrl ? { origin: redisUrl } : await redisFixture(t);
  const prefix = 'lookup-' + randomUUID();
  const table = { ...baseTable, columns: ['Status', 'PreviousStatus'] };
  const spec = { version: 1, steps: [SELECT], ...(published ? { publish: STATIC } : {}),
    result: { tables: [table], presentation: { csvExport: true,
      tables: [{ name: table.name, lookupDisplay: { Status: 'fullPath' } }] } } };
  const cards = [
    { _id: 1, Class: 'Asset', Code: 'A', Status: 17, _Status_description: 'Alpha', PreviousStatus: 18, _PreviousStatus_description: 'Beta' },
    { _id: 2, Class: 'Asset', Code: 'B', Status: 18, _Status_description: 'Beta', PreviousStatus: 17, _PreviousStatus_description: 'Alpha' }
  ];
  const parent = { _id: 11, _type: 'Types', description: 'Laptop' };
  const catalogs = {
    Models: [
      { _id: 17, _type: 'Models', description: 'Alpha', parent_id: 11, parent_type: 'Types' },
      { _id: 18, _type: 'Models', description: 'Beta', parent_id: 11, parent_type: 'Types' }
    ],
    Types: [parent]
  };
  const reads = [];
  const catalogReads = [];
  const code = { name: 'Code', type: 'string', active: true, _can_read: true };
  const origin = await upstream(t, { LookupPath: spec }, ({ pathname, searchParams }, token, req) => {
    reads.push(pathname);
    if (pathname.endsWith('/classes/Asset')) return { data: { name: 'Asset', active: true, _can_read: true } };
    if (pathname.endsWith('/Asset/attributes')) return { data: [code, ...table.columns.map((name) =>
      ({ name, type: multiple && name === 'Status' ? 'lookupArray' : 'lookup',
        lookupType: name === 'PreviousStatus' ? previousType : 'Models', active: true, _can_read: true }))] };
    if (pathname.endsWith('/Asset/cards')) return { data: cards };
    if (pathname.endsWith('/classes/Target')) return { data: { name: 'Target', active: true, _can_read: true } };
    if (pathname.endsWith('/Target/attributes')) return { data: [code] };
    if (pathname.endsWith('/Target/cards')) return { data: rows('B', 'unmatched', 'A') };
    const [, type, id] = /\/lookup_types\/(Models|Types|Older)\/values(?:\/(\d+))?$/.exec(pathname) || [];
    if (!type) return;
    if (id) {
      if (req.method !== 'GET') return { status: 405 };
      if (type === 'Types' && token === 'reader') return { status: 403 };
      const data = catalogs[type].find((entry) => String(entry._id) === id);
      return data ? { data } : { status: 404 };
    }
    catalogReads.push(type);
    const start = Number(searchParams.get('start'));
    const limit = Number(searchParams.get('limit'));
    if (req.method !== 'GET' || !searchParams.has('start') || !Number.isInteger(start) || start < 0 ||
        !Number.isInteger(limit) || limit < 1) return { status: 400 };
    if (type === 'Types' && token === 'reader') return { status: 403 };
    return { data: catalogs[type].slice(start, start + limit), total: catalogs[type].length };
  });
  t.after(() => assert.deepEqual(reads.filter((path) => /\/cards\/\d+/.test(path)), [],
    'lookup paths must not trigger individual card reads'));
  const startBackend = () => backend(t, origin, redis.origin, {
    CMDBDYNAMIC_REDIS_KEY_PREFIX: prefix,
    CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: '1', ...(autoPage ? { CMDP_EXECUTION_MAX_ROWS_ABSOLUTE: '1' } : {})
  });
  return { request: await startBackend(), startBackend, spec, parent, reads, catalogReads, redis, catalogs, cards };
}

const lookupDisplayRows = (parent) => [
  { Status: parent + ' \\ Alpha', PreviousStatus: 'Beta' },
  { Status: parent + ' \\ Beta', PreviousStatus: 'Alpha' }
];

test('lookupDisplay leaves existing reports on leaf labels without loading dictionaries', async (t) => {
  const { request, spec, reads } = await lookupDisplayFixture(t, TABLE);
  delete spec.result.presentation.tables[0].lookupDisplay;
  const result = await request('/templates/LookupPath/run?json=1', { token: 'editor' });
  assert.equal(result.status, 200, JSON.stringify(result.json));
  assert.deepEqual(result.json.tables[0].rows.map((row) => row.Status), ['Alpha', 'Beta']);
  assert.deepEqual(reads.filter((path) => path.includes('/lookup_types/')), []);
});

test('lookupDisplay uses each union branch dictionary even with the same class and overlapping IDs', async (t) => {
  const { request, spec, catalogs, catalogReads } = await lookupDisplayFixture(t, TABLE, { previousType: 'Older' });
  catalogs.Older = catalogs.Models.map((item) => ({ ...item, _type: 'Older', parent_id: 12 }));
  catalogs.Types.push({ _id: 12, _type: 'Types', description: 'Printer' });
  spec.steps = [{ ...SELECT, as: 'current' }, { ...SELECT, as: 'old' },
    { type: 'unionRows', from: 'current', with: 'old', as: 'combined', distinct: false,
      on: [{ left: 'Status', right: 'PreviousStatus', output: 'CommonModel' }] },
    { type: 'enrichRows', from: 'combined', as: TABLE.name, columns: [{ path: 'CommonModel', as: 'Model' }] }];
  spec.result.tables = [{ ...TABLE, columns: ['Model'] }];
  spec.result.presentation.tables = [{ name: TABLE.name, lookupDisplay: { Model: 'fullPath' } }];
  const result = await request('/templates/LookupPath/run?json=1', { token: 'editor' });
  assert.equal(result.status, 200, JSON.stringify(result.json));
  assert.deepEqual(result.json.tables[0].rows.map((row) => row.Model),
    ['Laptop \\ Alpha', 'Laptop \\ Beta', 'Printer \\ Beta', 'Printer \\ Alpha']);
  assert.deepEqual(catalogReads, ['Models', 'Types', 'Older']);
});

test('lookupDisplay preserves translated leaves and other paths in a partially available lookupArray', async (t) => {
  const { request, cards } = await lookupDisplayFixture(t, TABLE, { multiple: true });
  Object.assign(cards[0], { Status: [17, 19], _Status_description: ['Alpha', 'Missing'],
    _Status_description_translation: ['Альфа', ''] });
  Object.assign(cards[1], { Status: [17], _Status_description: ['Alpha'] });
  const result = await request('/templates/LookupPath/run?json=1', { token: 'editor' });
  assert.equal(result.status, 200, JSON.stringify(result.json));
  assert.deepEqual(result.json.tables[0].rows.map((row) => row.Status), ['Laptop \\ Альфа, Missing', 'Laptop \\ Alpha']);
});

test('lookupDisplay expands different IDs with the same label into separate hierarchy rows', async (t) => {
  const { request, spec, cards, catalogs } = await lookupDisplayFixture(t, TABLE, { multiple: true });
  catalogs.Types.push({ _id: 12, _type: 'Types', description: 'Printer' });
  Object.assign(catalogs.Models[1], { parent_id: 12, description: 'Alpha' });
  cards.splice(1);
  Object.assign(cards[0], { Status: [17, 18], _Status_description: ['Alpha', 'Alpha'], _Status_code: ['A', 'B'] });
  spec.steps = [{ ...SELECT, as: 'assets' }, {
    type: 'enrichRows', from: 'assets', as: TABLE.name, columns: [{ path: 'Status', multiMode: 'rows' }]
  }];
  spec.result.tables[0] = { ...TABLE, columns: ['Status'] };
  const result = await request('/templates/LookupPath/run?json=1', { token: 'editor' });
  assert.equal(result.status, 200, JSON.stringify(result.json));
  assert.deepEqual(result.json.tables[0].rows, [{ Status: 'Laptop \\ Alpha' }, { Status: 'Printer \\ Alpha' }]);
});

test('lookupDisplay preserves lookupArray order, column separator and empty values in a final projection', async (t) => {
  const { request, spec, cards, catalogReads } = await lookupDisplayFixture(t, TABLE, { multiple: true });
  Object.assign(cards[0], { Status: [18, 17], _Status_description: ['Beta', 'Alpha'] });
  Object.assign(cards[1], { Status: [], _Status_description: [] });
  spec.steps = [{ ...SELECT, as: 'assets' }, {
    type: 'enrichRows', purpose: 'viewComposer', from: 'assets', as: TABLE.name,
    columns: [{ path: 'Status', as: 'Status', separator: ' / ' }]
  }];
  spec.result.tables[0] = { ...TABLE, columns: ['Status'], presentation: { lookupDisplay: { Status: 'fullPath' } } };
  delete spec.result.presentation.tables;
  const result = await request('/templates/LookupPath/run?json=1', { token: 'editor' });
  assert.equal(result.status, 200, JSON.stringify(result.json));
  assert.deepEqual(result.json.tables[0].rows, [{ Status: 'Laptop \\ Beta / Laptop \\ Alpha' }, { Status: '' }]);
  assert.deepEqual(catalogReads, ['Models', 'Types']);
});

for (const source of [TABLE.name, 'assets']) {
  test('lookupDisplay uses paths as labels but raw ids for selection and grouping from ' + source, async (t) => {
    const largeTable = { mode: 'key', groupKeys: ['Status'],
      selector: { kind: 'result', source, idField: 'Status', labelField: 'Status', matchField: 'Status' } };
    const { request, spec, catalogs, cards } = await lookupDisplayFixture(t, { ...TABLE, presentation: { largeTable } });
    if (source !== TABLE.name) {
      spec.steps = [{ ...SELECT, as: source }, {
        type: 'enrichRows', purpose: 'viewComposer', from: source, as: TABLE.name,
        columns: spec.result.tables[0].columns.map((path) => ({ path, as: path }))
      }];
    }
    catalogs.Types.push({ _id: 12, _type: 'Types', description: 'Printer' });
    Object.assign(catalogs.Models[1], { parent_id: 12, description: 'Alpha' });
    cards[1]._Status_description = 'Alpha';
    const page = (query) => togglePage(request, 'templates', 'LookupPath', query, { token: 'editor' });
    const options = await page({ op: 'options' });
    assert.equal(options.status, 200, JSON.stringify(options.json));
    assert.deepEqual(options.json.items.map(({ label }) => label).sort(), ['Laptop \\ Alpha', 'Printer \\ Alpha']);
    for (const { key, label } of options.json.items) {
      const result = await page({ key, view: 'summary' });
      assert.equal(result.status, 200, JSON.stringify(result.json));
      assert.equal(result.json.total, 1);
      assert.equal(result.json.table.rows[0].Status, label);
      const details = await page({ key, viewId: result.json.viewId, view: 'rows', search: label.split(' ')[0] });
      assert.equal(details.status, 200, JSON.stringify(details.json));
      assert.equal(details.json.total, 1);
      assert.equal(details.json.table.rows[0].Status, label);
    }
  });
}

test('lookupDisplay follows both colliding and unprefixed right columns in one joinRows projection', async (t) => {
  const { request, spec, cards } = await lookupDisplayFixture(t, TABLE);
  cards[0]._PreviousStatus_description_translation = 'Translated';
  spec.steps = [
    { ...SELECT, as: 'left', className: 'Target', columns: [{ path: 'Code', as: 'Status' }] },
    { ...SELECT, as: 'right' },
    { type: 'joinRows', from: 'left', with: 'right', as: 'items', on: ['Code'], rightPrefix: 'rhs_' }
  ];
  spec.result = { tables: [{ ...TABLE, columns: ['Status', 'rhs_Status', 'PreviousStatus'],
    presentation: { lookupDisplay: { rhs_Status: 'fullPath', PreviousStatus: 'fullPath' } } }] };
  const result = await request('/templates/LookupPath/run?json=1', { token: 'editor' });
  assert.equal(result.status, 200, JSON.stringify(result.json));
  assert.deepEqual(result.json.tables[0].rows, [
    { Status: 'B', rhs_Status: 'Laptop \\ Beta', PreviousStatus: 'Laptop \\ Alpha' },
    { Status: 'A', rhs_Status: 'Laptop \\ Alpha', PreviousStatus: 'Laptop \\ Translated' }
  ]);
});

test('lookupDisplay shows one reference lookup label per record in rows, pages and CSV', async (t) => {
  const column = 'Filial.TKM_ORTPgroup';
  const label = 'Региональная группа Волга и Юг';
  const asset = { _id: 1, Filial: 42, _Filial_description: 'Branch', _Filial_code: 'BR' };
  const report = (table, multiMode) => ({ version: 1, steps: [{ ...SELECT, as: 'assets' },
    { type: 'enrichRows', from: 'assets', as: TABLE.name, columns: [{ path: column, multiMode }] }],
    result: { presentation: { csvExport: true }, tables: [{ ...table, columns: [column] }] } });
  const lookups = [];
  const paged = report(PAGED, 'join');
  paged.result.tables[0].presentation = { ...PAGED.presentation, columnLinks: {
    [column]: { mode: 'link', urlTemplate: '/regions?name=${mysource.value}' }
  } };
  const origin = await upstream(t, { GroupRows: report(TABLE, 'rows'), GroupPage: paged }, ({ pathname }) => {
    if (pathname.includes('/lookup_types/')) lookups.push(pathname);
    if (pathname.endsWith('/Asset/cards')) return { data: [asset] };
    if (pathname.endsWith('/Asset/cards/1')) return { data: asset };
    if (pathname.endsWith('/Asset/attributes')) return { data: [
      { name: 'Filial', type: 'reference', targetClass: 'Target', active: true, _can_read: true }
    ] };
    if (pathname.endsWith('/Target/attributes')) return { data: [
      { name: 'TKM_ORTPgroup', type: 'lookup', lookupType: 'L_GroupORTP', active: true, _can_read: true }
    ] };
    if (pathname.endsWith('/Target/cards/42')) return { data: { _id: 42, TKM_ORTPgroup: 17,
      _TKM_ORTPgroup_description: label, _TKM_ORTPgroup_code: 'L_GroupORTP_1' } };
  });
  const request = await backend(t, origin, null);
  const ordinary = await request('/templates/GroupRows/run?json=1', { token: 'editor' });
  assert.equal(ordinary.status, 200, JSON.stringify(ordinary.json));
  assert.deepEqual(ordinary.json.tables[0].rows, [{ [column]: label }]);
  const page = (query) => togglePage(request, 'templates', 'GroupPage', query, { token: 'editor' });
  const first = await page({});
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.deepEqual(first.json.table.rows, [{ [column]: label }]);
  assert.equal(first.json.table.cellLinks[0][column].href, '/regions?name=' + label);
  assertCsv(await page({ op: 'exportCsv', viewId: first.json.viewId }), ['"' + column + '"', '"' + label + '"']);
  assert.deepEqual(lookups, []);
});

test('lookupDisplay resolves each related lookupArray in table rows and CSV', async (t) => {
  const spec = { version: 1, steps: [{ ...SELECT, as: 'assets' }, {
    type: 'enrichRows', from: 'assets', as: 'items',
    columns: [{ path: '{Owns:Target}.Status', as: 'Models', separator: ' / ' }]
  }], result: { presentation: { csvExport: true }, tables: [{ ...PAGED, columns: ['Models'],
    presentation: { ...PAGED.presentation, lookupDisplay: { Models: 'fullPath' } } }] } };
  const expanded = { ...spec, steps: [spec.steps[0], { ...spec.steps[1], as: 'related' },
    { type: 'enrichRows', from: 'related', as: 'items',
      columns: [{ path: 'Models', multiMode: 'rows', emptyRow: false }] }] };
  const origin = await upstream(t, { RelatedModels: spec, ExpandedModels: expanded }, ({ pathname }) => {
    if (pathname.endsWith('/domains/Owns')) return { data: { name: 'Owns', source: 'Asset', destination: 'Target' } };
    if (pathname.endsWith('/Asset/cards')) return { data: rows('owner') };
    if (pathname.endsWith('/Asset/cards/1')) return { data: rows('owner')[0] };
    if (pathname.endsWith('/Asset/cards/1/relations')) return { data: [41, 42].map((id) => ({
      _id: id, _domain: 'Owns', _sourceType: 'Asset', _sourceId: 1, _destinationType: 'Target', _destinationId: id
    })) };
    if (pathname.endsWith('/Target/attributes')) return { data: [
      { name: 'Status', type: 'lookupArray', lookupType: 'Models', active: true, _can_read: true }
    ] };
    if (pathname.endsWith('/Target/cards/41')) return { data: { _id: 41, Status: [18, 17],
      _Status_description: ['Beta', 'Alpha'], _Status_description_translation: ['First', ''] } };
    if (pathname.endsWith('/Target/cards/42')) return { data: { _id: 42, Status: [18],
      _Status_description: ['Beta'], _Status_description_translation: ['Last'] } };
    if (pathname.endsWith('/lookup_types/Models/values')) return { data: [
      { _id: 17, description: 'Alpha', parent_id: 11, parent_type: 'Models' },
      { _id: 18, description: 'Beta', parent_id: 11, parent_type: 'Models' },
      { _id: 11, description: 'Laptop' }
    ] };
  });
  const request = await backend(t, origin, null);
  const page = (query) => togglePage(request, 'templates', 'RelatedModels', query, { token: 'editor' });
  const first = await page({});
  assert.equal(first.status, 200, JSON.stringify(first.json));
  const expected = 'Laptop \\ First / Laptop \\ Alpha / Laptop \\ Last';
  assert.deepEqual(first.json.table.rows, [{ Models: expected }]);
  assertCsv(await page({ op: 'exportCsv', viewId: first.json.viewId }), ['"Models"', '"' + expected + '"']);
  const expandedPage = (query) => togglePage(request, 'templates', 'ExpandedModels', query, { token: 'editor' });
  const result = await expandedPage({});
  assert.equal(result.status, 200, JSON.stringify(result.json));
  const labels = ['Laptop \\ First', 'Laptop \\ Alpha', 'Laptop \\ Last'];
  assert.deepEqual(result.json.table.rows, labels.map((Models) => ({ Models })));
  assertCsv(await expandedPage({ op: 'exportCsv', viewId: result.json.viewId }),
    ['"Models"', ...labels.map((label) => '"' + label + '"')]);
});

test('lookupDisplay bypasses the result cache when only the first card supplies a missing label', async (t) => {
  const { request, cards, catalogs } = await lookupDisplayFixture(t, TABLE);
  delete catalogs.Models[0].description;
  cards[0]._Status_description_translation = 'Translated';
  Object.assign(cards[1], { Status: 17, _Status_description: 'Alpha' });
  for (let i = 0; i < 2; i++) {
    const result = await request('/templates/LookupPath/run?json=1', { token: 'editor' });
    assert.equal(result.status, 200, JSON.stringify(result.json));
    assert.deepEqual(result.json.tables[0].rows.map((row) => row.Status), ['Laptop \\ Translated', 'Alpha']);
    assert.equal(result.json.cache.status, 'bypass');
  }
});

test('lookupDisplay follows the right lookup through matchRows and an enrichRows alias', async (t) => {
  const { request, spec, catalogReads } = await lookupDisplayFixture(t, TABLE);
  spec.steps = [
    { ...SELECT, as: 'left', className: 'Target' },
    { ...SELECT, as: 'right', columns: ['Code', 'Status'] },
    { type: 'matchRows', from: 'left', with: 'right', as: 'matched', rightPrefix: 'right_',
      rules: [{ leftColumn: 'Code', operator: 'equals', rightColumn: 'Code' }] },
    { type: 'enrichRows', from: 'matched', as: 'items', columns: [{ path: 'right_Status', as: 'Model' }] }
  ];
  spec.result = { tables: [{ ...TABLE, columns: ['Code', 'Model'] }],
    presentation: { tables: [{ name: TABLE.name, lookupDisplay: { Model: 'fullPath' } }] } };
  const response = await request('/templates/LookupPath/run?json=1', { token: 'editor' });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.deepEqual(response.json.tables[0].rows, [
    { Code: 'B', Model: 'Laptop \\ Beta' }, { Code: 'A', Model: 'Laptop \\ Alpha' }
  ]);
  assert.deepEqual(catalogReads, ['Models', 'Types']);
});

test('lookupDisplay hits both Redis catalog sources across result keys and reloads them on forceRefresh', async (t) => {
  const { request, startBackend, spec, redis, catalogReads, parent } = await lookupDisplayFixture(t, TABLE);
  spec.params = { asset: { type: 'string', required: true } };
  spec.steps = [{ ...SELECT, as: 'assets' }, { type: 'filterRows', from: 'assets', as: 'items',
    filters: [{ field: 'Code', op: 'equals', valueParam: 'asset' }] }];
  const otherBackend = await startBackend();
  const run = async (client, asset, forceRefresh = false) => {
    const response = await client('/templates/LookupPath/run?json=1', {
      token: 'editor', method: 'POST', body: { params: { asset }, forceRefresh }
    });
    assert.equal(response.status, 200, JSON.stringify(response.json));
    const { cache } = response.json;
    assert.equal(cache.backend, 'redis');
    assert.equal(cache.status, forceRefresh ? 'force-refresh' : 'miss', JSON.stringify(cache));
    assert.ok(cache.key);
    return response.json;
  };
  const first = await run(request, 'A');
  assert.equal(first.cache.sourceStatus, 'miss');
  assert.deepEqual(first.tables[0].rows, [lookupDisplayRows('Laptop')[0]]);
  assert.deepEqual(catalogReads, ['Models', 'Types']);

  // A card-list hit alone is not evidence that either lookup catalog came from Redis.
  const hits = [];
  redis.faults.onSourceHit = ({ value }) => {
    if (Array.isArray(value) && value[0]?.label) hits.push(value.map((entry) => entry.label));
  };
  parent.description = 'Notebook';
  const second = await run(otherBackend, 'B');
  assert.notEqual(second.cache.key, first.cache.key);
  assert.equal(second.cache.sourceStatus, 'hit');
  assert.deepEqual(hits, [['Alpha', 'Beta'], ['Laptop']]);
  assert.deepEqual(second.tables[0].rows, [lookupDisplayRows('Laptop')[1]]);
  assert.deepEqual(catalogReads, ['Models', 'Types']);

  const refreshed = await run(otherBackend, 'B', true);
  assert.equal(refreshed.cache.sourceStatus, 'miss');
  assert.deepEqual(refreshed.tables[0].rows, [lookupDisplayRows('Notebook')[1]]);
  assert.deepEqual(catalogReads, ['Models', 'Types', 'Models', 'Types']);
});

async function lookupAccessFixture(t, redis, { classChecks = true, separateSelector = false } = {}) {
  const session = { username: 'editor', role: 'Reader', tenant: 'main', language: 'en', locale: 'en-US',
    multigroup: false, rolePrivileges: { readTypes: true } };
  const access = { types: true };
  const catalogs = {
    Models: [
      { _id: 15, description: 'Unused model' },
      { _id: 17, description: 'Alpha', parent_id: 16, parent_type: 'Models' },
      { _id: 16, description: 'Series', parent_id: 11, parent_type: 'Types' }
    ],
    Types: [{ _id: 10, description: 'Unused type' }, { _id: 11, description: 'Laptop' }]
  };
  const spec = { version: 1, cache: { scopeMode: 'permissionOnly' }, steps: [SELECT], result: {
    tables: [{ name: 'items', columns: ['Status'] }],
    presentation: { tables: [{ name: 'items', lookupDisplay: { Status: 'fullPath' } }] }
  } };
  const catalogReads = [];
  const probes = [];
  const cardReads = [];
  const origin = await upstream(t, { LookupAccess: spec }, ({ pathname }, token, req) => {
    if (pathname.endsWith('/sessions/current')) return { data: { ...session, username: token } };
    if (pathname.endsWith('/classes/Hidden')) return { status: 403 };
    if (pathname.endsWith('/classes/Asset')) return { data: { name: 'Asset', active: true, _can_read: true } };
    if (pathname.endsWith('/Asset/attributes')) return { data: ['Status', 'Restricted', ...(separateSelector ? ['Category'] : [])].map((name) => ({
      name, type: 'lookup', lookupType: 'Models', active: true, _can_read: name !== 'Restricted'
    })) };
    if (/\/Asset\/cards(?:\/|$)/.test(pathname)) cardReads.push(pathname);
    if (pathname.endsWith('/Asset/cards')) return { data: [
      { _id: 1, Class: 'Asset', Status: 17, _Status_description: 'Alpha', Restricted: 16, _Restricted_description: 'Private',
        ...(separateSelector ? { Category: 15, _Category_description: 'Unused model' } : {}) }
    ] };
    const [, type, id] = /\/lookup_types\/(Models|Types)\/values(?:\/(\d+))?$/.exec(pathname) || [];
    if (!type) return;
    if (req.method !== 'GET') return { status: 405 };
    if (id) probes.push({ type, id: Number(id), token });
    else catalogReads.push(type);
    if (type === 'Types' && id && access.typeProbe) return access.typeProbe;
    if (type === 'Types' && !access.types) return { status: 403 };
    if (!id) return { data: catalogs[type] };
    const data = catalogs[type].find((entry) => entry._id === Number(id));
    return data ? { data } : { status: 404 };
  });
  const request = await backend(t, origin, redis?.origin, { CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: classChecks ? '1' : '0' });
  const run = async (token = 'editor') => {
    const response = await request('/templates/LookupAccess/run', { token });
    assert.equal(response.status, 200, JSON.stringify(response.json));
    return response.json;
  };
  const page = (token, query = {}) => togglePage(request, 'templates', 'LookupAccess', query, { token });
  const resetReads = () => {
    probes.length = catalogReads.length = cardReads.length = 0;
  };
  const assertLookupProbes = (token) => {
    assert.deepEqual(catalogReads, [], 'a cache hit must not reload either dictionary');
    assert.deepEqual(cardReads, [], 'a cache hit must not fetch cards');
    assert.deepEqual(probes.map((probe) => probe.type).sort(), ['Models', 'Types']);
    for (const probe of probes) {
      assert.equal(probe.token, token);
      assert.ok((probe.type === 'Models' ? [16, 17] : [11]).includes(probe.id), JSON.stringify(probe));
    }
  };
  return { session, access, spec, catalogs, catalogReads, probes, cardReads, resetReads, assertLookupProbes, run, page, request };
}

const lookupAccessPath = 'Laptop \\ Series \\ Alpha';
const lookupAccessPartial = 'Series \\ Alpha';

for (const mode of ['permissionOnly', 'visibilityHash']) {
  test('lookupDisplay fullPath shares ordinary results after one value GET per used type: ' + mode, async (t) => {
    const redis = await redisFixture(t);
    const { spec, run, catalogReads, cardReads, resetReads, assertLookupProbes } = await lookupAccessFixture(t, redis);
    spec.cache.scopeMode = mode;
    const first = await run('editor');
    assert.equal(first.cache.status, 'miss');
    assert.deepEqual(first.result.tables[0].rows, [{ Status: lookupAccessPath }]);
    assert.deepEqual(catalogReads, ['Models', 'Types']);
    assert.ok(cardReads.length);
    for (const token of ['reader', 'reader', 'editor']) {
      resetReads();
      const hit = await run(token);
      assert.equal(hit.cache.status, 'hit', JSON.stringify(hit.cache));
      assert.equal(hit.cache.scope, 'endpoint');
      assert.equal(hit.cache.dependencies.lookups, 2);
      assert.equal(hit.cache.key, first.cache.key);
      assert.deepEqual(hit.result.tables[0].rows, [{ Status: lookupAccessPath }]);
      assertLookupProbes(token);
    }
    assert.equal([...redis.values.keys()].filter((key) => key.includes(':runtime-result-generation:')).length, 1);
  });

  for (const options of [false, true]) {
    test('lookupDisplay fullPath shares ' + (options ? 'options' : 'paged rows') + ' and rechecks parent access: ' + mode, async (t) => {
      const { spec, page, access, catalogReads, resetReads, assertLookupProbes } = await lookupAccessFixture(t, await redisFixture(t));
      spec.cache.scopeMode = mode;
      spec.result.tables[0].presentation = options ? { largeTable: { mode: 'key',
        selector: { kind: 'result', source: 'items', idField: 'Status', labelField: 'Status', matchField: 'Status' } } }
        : PAGED.presentation;
      const read = async (token, status, label) => {
        const result = await page(token, options ? { op: 'options' } : {});
        assert.equal(result.status, 200, JSON.stringify(result.json));
        const { items, table, pageCache } = result.json;
        assert.deepEqual(options ? items.map((item) => item.label) : table.rows.map((row) => row.Status), [label]);
        assert.equal(pageCache.status, status, JSON.stringify(pageCache));
        return result.json;
      };
      await read('editor', 'built', lookupAccessPath);
      assert.deepEqual(catalogReads, ['Models', 'Types']);
      resetReads();
      const hit = await read('reader', 'hit', lookupAccessPath);
      assert.equal(hit.pageCache.scope, 'endpoint');
      assert.equal(hit.pageCache.dependencies.lookups, 2);
      assertLookupProbes('reader');
      access.types = false;
      const partial = await read('reader', 'bypass', lookupAccessPartial);
      assert.doesNotMatch(JSON.stringify(partial), /Laptop/);
    });
  }
}

test('lookupDisplay refuses a cached selection label after the parent probe alone is denied', async (t) => {
  const { spec, page, access } = await lookupAccessFixture(t, await redisFixture(t));
  spec.result.tables[0].presentation = { largeTable: { mode: 'key',
    selector: { kind: 'result', source: 'items', idField: 'Status', labelField: 'Status', matchField: 'Status' } } };
  const options = () => page('reader', { op: 'options' });
  const { key } = (await options()).json.items[0];
  const rows = () => page('reader', { key });
  assert.equal((await rows()).json.selectedOption.label, lookupAccessPath);
  access.typeProbe = { status: 403 };
  const expired = await rows();
  assert.equal(expired.status, 404, JSON.stringify(expired.json));
  assert.equal(expired.json.reason, 'table_key_unavailable');
  const current = await options();
  assert.deepEqual(current.json.items.map((item) => item.label), [lookupAccessPartial]);
  const partial = await rows();
  assert.equal(partial.status, 200, JSON.stringify(partial.json));
  assert.equal(partial.json.selectedOption.label, lookupAccessPartial);
  assert.equal(partial.json.pageCache.reason, 'lookup_access_unconfirmed');
  assert.equal(partial.json.pageCache.status, 'bypass');
  assert.doesNotMatch(JSON.stringify(partial.json), /Laptop/);
});

test('lookupDisplay fullPath rechecks a live view before paging or exporting CSV', async (t) => {
  for (const mode of ['permissionOnly', 'visibilityHash']) await t.test(mode, async (t) => {
    const { spec, page, request, access, resetReads, assertLookupProbes } = await lookupAccessFixture(t, await redisFixture(t));
    spec.cache.scopeMode = mode;
    spec.result.tables[0].presentation = PAGED.presentation;
    spec.result.presentation.csvExport = true;
    const first = await page('reader');
    assert.equal(first.status, 200, JSON.stringify(first.json));
    assert.deepEqual(first.json.table.rows, [{ Status: lookupAccessPath }]);
    const { viewId } = first.json;
    assert.ok(viewId);
    const csv = { op: 'exportCsv', viewId };
    await t.test('CSV verifies the viewer without reloading dictionaries or cards', async () => {
      resetReads();
      assertCsv(await page('reader', csv), ['"Status"', '"' + lookupAccessPath + '"']);
      assertLookupProbes('reader');
    });
    const post = (query) => request('/templates/LookupAccess/table-page', { method: 'POST', token: 'reader',
      body: { table: 'items', viewId, ...query } });
    const values = { op: 'filterValues', column: 'Status', valueSearch: 'laptop' };
    resetReads();
    assert.deepEqual((await post(values)).json.items, [{ value: lookupAccessPath, count: 1 }]);
    assertLookupProbes('reader');
    access.types = false;
    for (const query of [values, { op: 'rows', columnFilters: [{ column: 'Status', contains: 'lap' }] },
      { op: 'exportCsv', filtered: true, search: 'lap' }]) {
      const denied = await post(query);
      assert.equal(denied.status, 409);
      assert.equal(denied.json.reason, 'table_view_expired');
      assert.equal(denied.csv, undefined);
      assert.doesNotMatch(JSON.stringify(denied.json), /Laptop/);
    }
    for (const query of [csv, { op: 'rows', viewId }]) await t.test(query.op + ' after revocation', async () => {
      const denied = await page('reader', query);
      assert.doesNotMatch(denied.csv || JSON.stringify(denied.json), /Laptop/);
      assert.ok([403, 409].includes(denied.status), JSON.stringify(denied.json));
      if (denied.status === 409) assert.equal(denied.json.reason, 'table_view_expired');
      assert.equal(denied.csv, undefined);
      assert.equal(denied.json.table, undefined);
    });
  });
});

test('lookupDisplay fullPath rebuilds the accessible prefix on denied, unknown or deleted parents', async (t) => {
  for (const scenario of ['403', 'unknown', '404']) await t.test(scenario, async (t) => {
    const { access, catalogs, run, resetReads, probes, catalogReads } = await lookupAccessFixture(t, await redisFixture(t));
    const first = await run();
    assert.deepEqual(first.result.tables[0].rows, [{ Status: lookupAccessPath }]);
    assert.equal(first.cache.status, 'miss');
    resetReads();
    if (scenario === '403') access.types = false;
    if (scenario === 'unknown') {
      access.typeProbe = { data: {} };
      catalogs.Types[1]._can_read = false;
    }
    if (scenario === '404') catalogs.Types.pop();
    const partial = await run();
    assert.doesNotMatch(JSON.stringify(partial), /Laptop/);
    assert.deepEqual(partial.result.tables[0].rows, [{ Status: lookupAccessPartial }]);
    assert.equal(partial.cache.status, 'bypass');
    assert.deepEqual(probes.filter(({ type }) => type === 'Types'), [{ type: 'Types', id: 11, token: 'editor' }]);
    if (scenario === '404') assert.ok(catalogReads.includes('Types'), 'a deleted value must trigger a catalog reload');
  });
});

for (const first of ['A', 'B']) {
  test('lookupDisplay repairs retired parents across parameters and workers on a ' +
      (first === 'A' ? 'result' : 'source') + ' hit', async (t) => {
    const { request, startBackend, spec, catalogs, catalogReads } = await lookupDisplayFixture(t, TABLE,
      { redisUrl: process.env.CMDP_TEST_CALL_REPORT_REDIS_URL });
    const second = await startBackend();
    spec.params = { asset: { type: 'string', required: true } };
    spec.steps = [{ ...SELECT, as: 'assets' }, { type: 'filterRows', from: 'assets', as: 'items',
      filters: [{ field: 'Code', op: 'equals', valueParam: 'asset' }] }];
    const run = async (client, asset, parent) => {
      const response = await client('/templates/LookupPath/run?json=1', {
        token: client === request ? 'editor' : 'viewer', method: 'POST', body: { params: { asset } }
      });
      assert.equal(response.status, 200, JSON.stringify(response.json));
      assert.deepEqual(response.json.tables[0].rows, [lookupDisplayRows(parent)[asset === 'A' ? 0 : 1]]);
      return response.json.cache.status;
    };
    assert.equal(await run(request, 'A', 'Laptop'), 'miss');
    catalogs.Types[0] = { _id: 12, _type: 'Types', description: 'Desktop' };
    for (const model of catalogs.Models) model.parent_id = 12;
    catalogReads.length = 0;
    assert.equal(await run(second, first, 'Desktop'), 'miss');
    assert.deepEqual(catalogReads.splice(0), ['Models', 'Types']);
    assert.equal(await run(request, first === 'A' ? 'B' : 'A', 'Desktop'), 'miss');
    assert.equal(await run(request, 'A', 'Desktop'), 'hit');
    assert.equal(await run(second, 'B', 'Desktop'), 'hit');
    assert.deepEqual(catalogReads, []);
  });
}

test('lookupDisplay refreshes affected cards after retiring the direct value but keeps the parent catalog', async (t) => {
  const { request, catalogs, cards, reads, catalogReads } = await lookupDisplayFixture(t, TABLE,
    { redisUrl: process.env.CMDP_TEST_CALL_REPORT_REDIS_URL });
  const run = async () => {
    const result = await request('/templates/LookupPath/run?json=1', { token: 'editor' });
    assert.equal(result.status, 200, JSON.stringify(result.json));
    return result.json;
  };
  assert.equal((await run()).cache.status, 'miss');
  catalogs.Models[0]._id = 19;
  catalogs.Models[0].description = 'Gamma';
  cards[0].Status = 19;
  cards[0]._Status_description = 'Gamma';
  catalogReads.length = 0;
  const before = reads.length;
  const fresh = await run();
  assert.equal(fresh.tables[0].rows[0].Status, 'Laptop \\ Gamma');
  assert.equal(fresh.cache.status, 'miss');
  assert.equal((await run()).cache.status, 'hit');
  assert.equal(reads.slice(before).filter((path) => path.endsWith('/Asset/cards')).length, 1);
  assert.deepEqual(catalogReads, ['Models']);
});

test('lookupDisplay does not reuse supplied labels from another user or change them with caching', async (t) => {
  const { request, spec, cards } = await lookupDisplayFixture(t, TABLE);
  for (const mode of ['disabled', 'permissionOnly', 'privateUser']) {
    spec.cache = mode === 'disabled' ? { enabled: false } : { scopeMode: mode };
    for (const token of ['editor', 'viewer']) {
      cards[0].Status = { description: 'Alpha', fullPath: [token, 'Alpha'] };
      cards[1].Status = { _id: 18, description: 'Beta', fullPath: token + ' \\ Beta' };
      const response = await request('/templates/LookupPath/run?json=1', { token });
      assert.equal(response.status, 200, JSON.stringify(response.json));
      assert.deepEqual(response.json.tables[0].rows, lookupDisplayRows(token));
      if (mode !== 'disabled') {
        assert.equal(response.json.cache.status, 'bypass');
        assert.equal(response.json.cache.reason, 'lookup_supplied_unverified');
      }
    }
  }
});

test('lookupDisplay counts selector-only types once on rows and rechecks them on the prepared view', async (t) => {
  const { page, spec, probes } = await lookupAccessFixture(t, await redisFixture(t));
  spec.steps.push({ ...SELECT, as: 'opts' });
  spec.result.tables.push({ name: 'opts', columns: ['Status'] });
  spec.result.presentation.tables[0].name = 'opts';
  spec.result.tables[0].presentation = { largeTable: { mode: 'key',
    selector: { kind: 'result', source: 'opts', idField: 'Status', labelField: 'Status', matchField: 'Status' } } };
  const opts = await page('editor', { op: 'options' });
  assert.equal(opts.status, 200);
  assert.equal(opts.json.pageCache.dependencies.lookups, 2);
  assert.equal(opts.json.pageCache.lookupChecks, undefined);
  const key = opts.json.items[0].key;
  let viewId;
  for (const pass of ['rows', 'view']) {
    probes.length = 0;
    const row = await page('editor', { key, viewId });
    assert.equal(row.status, 200, JSON.stringify(row.json));
    assert.equal(row.json.pageCache.dependencies.lookups, 2, pass);
    assert.equal(row.json.pageCache.lookupChecks, 2);
    assert.equal(row.json.pageCache.lookupConfirmed, 2);
    assert.equal(probes.length, 2);
    viewId = row.json.viewId;
    assert.ok(viewId);
  }
});

test('lookupDisplay checks distinct selector and row samples of one type once each', async (t) => {
  const { page, spec, probes, catalogs, resetReads, catalogReads } =
    await lookupAccessFixture(t, await redisFixture(t), { separateSelector: true });
  spec.steps.push({ ...SELECT, as: 'opts' });
  spec.result.tables.push({ name: 'opts', columns: ['Category'] });
  spec.result.presentation.tables.push({ name: 'opts', lookupDisplay: { Category: 'fullPath' } });
  spec.result.tables[0].presentation = { largeTable: { mode: 'key',
    selector: { kind: 'result', source: 'opts', idField: 'Category', labelField: 'Category', matchField: 'Category' } } };
  const opts = await page('editor', { op: 'options' });
  assert.equal(opts.status, 200, JSON.stringify(opts.json));
  const { key } = opts.json.items[0];
  const first = await page('editor', { key });
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.equal(first.json.table.rows[0].Status, lookupAccessPath);
  assert.ok(first.json.viewId);
  for (const viewId of [undefined, first.json.viewId]) {
    resetReads();
    const result = await page('editor', { key, viewId });
    assert.equal(result.status, 200, JSON.stringify(result.json));
    assert.equal(result.json.pageCache.status, viewId ? 'view' : 'hit');
    assert.equal(result.json.pageCache.dependencies.lookups, 2);
    assert.deepEqual(probes.map(({ type, id }) => [type, id]), [['Models', 15], ['Models', 17], ['Types', 11]]);
    assert.deepEqual(catalogReads, []);
  }
  catalogs.Models.splice(1, 1);
  resetReads();
  const retired = await page('editor', { key });
  assert.ok(probes.some(({ id }) => id === 17));
  // Replacing the shared Models source also expires the selector pinned to its old version.
  assert.equal(retired.status, 404, JSON.stringify(retired.json));
  assert.equal(retired.json.reason, 'table_key_unavailable');
  assert.deepEqual(catalogReads, ['Models']);
  assert.doesNotMatch(JSON.stringify(retired.json), /Laptop/);
});

test('lookupDisplay replaces a deleted parent sample only after a complete fresh read', async (t) => {
  const { run, catalogs, resetReads, probes, catalogReads } = await lookupAccessFixture(t, await redisFixture(t));
  assert.equal((await run()).cache.status, 'miss');
  catalogs.Models[2].parent_id = 12;
  catalogs.Types[1] = { _id: 12, description: 'Desktop' };
  resetReads();
  const fresh = await run('reader');
  assert.equal(fresh.cache.status, 'miss');
  assert.equal(fresh.result.tables[0].rows[0].Status, 'Desktop \\ Series \\ Alpha');
  assert.deepEqual(catalogReads, ['Models', 'Types']);
  assert.equal(probes.find(({ type }) => type === 'Types').id, 11);
  resetReads();
  const hit = await run('editor');
  assert.equal(hit.cache.status, 'hit');
  assert.deepEqual(hit.result.tables[0].rows, fresh.result.tables[0].rows);
  assert.deepEqual(catalogReads, []);
  assert.equal(probes.find(({ type }) => type === 'Types').id, 12);
});

test('lookupDisplay fullPath stays personal without class checks', async (t) => {
  const { run } = await lookupAccessFixture(t, await redisFixture(t), { classChecks: false });
  const first = await run('editor');
  const other = await run('reader');
  assert.equal(first.cache.scope, 'per-user', JSON.stringify(first.cache));
  assert.equal(first.cache.reason, 'lookup_policy_disabled');
  assert.equal(other.cache.scope, 'per-user');
  assert.notEqual(first.cache.key, other.cache.key);
  assert.equal((await run('reader')).cache.status, 'hit');
});

test('lookupDisplay fullPath separates result and catalog entries by language, locale and tenant', async (t) => {
  const { session, run, catalogs, catalogReads, resetReads } = await lookupAccessFixture(t, await redisFixture(t));
  const original = { ...session };
  const first = await run();
  assert.equal(first.cache.status, 'miss');
  for (const [change, label] of [[{ language: 'ru' }, 'Localized'], [{ locale: 'en-GB' }, 'Notebook'], [{ tenant: 'other' }, 'Desktop']]) {
    Object.assign(session, original, change);
    catalogs.Types[1].description = label;
    resetReads();
    const result = await run();
    assert.equal(result.cache.status, 'miss');
    assert.notEqual(result.cache.key, first.cache.key);
    assert.deepEqual(result.result.tables[0].rows, [{ Status: label + ' \\ Series \\ Alpha' }]);
    assert.deepEqual(catalogReads, ['Models', 'Types']);
  }
});

test('lookupDisplay fullPath keeps privateUser and explicit user sharing isolated', async (t) => {
  for (const cache of [{ scopeMode: 'privateUser' }, { scopeMode: 'permissionOnly', shareMode: 'user' },
    { scopeMode: 'visibilityHash', shareMode: 'user' }]) await t.test(cache.scopeMode, async (t) => {
    const { spec, run } = await lookupAccessFixture(t, await redisFixture(t));
    spec.cache = cache;
    const first = await run('editor');
    const other = await run('reader');
    assert.equal(first.cache.status, 'miss');
    assert.equal(other.cache.status, 'miss');
    assert.equal(other.cache.scope, 'per-user');
    assert.notEqual(other.cache.key, first.cache.key);
    const hit = await run('reader');
    assert.equal(hit.cache.status, 'hit');
    assert.equal(hit.cache.key, other.cache.key);
    assert.deepEqual(hit.result.tables[0].rows, [{ Status: lookupAccessPath }]);
  });
});

test('lookupDisplay leaf preserves the existing per-user result scope', async (t) => {
  const { session, spec, catalogReads, run } = await lookupAccessFixture(t);
  spec.cache.shareMode = 'user';
  spec.result.presentation.tables[0].lookupDisplay.Status = 'leaf';
  const first = await run();
  assert.equal(first.cache.status, 'miss');
  session.rolePrivileges = { readTypes: false };
  session.multigroup = true;
  const second = await run();
  assert.equal(second.cache.status, 'hit');
  assert.equal(second.cache.key, first.cache.key);
  assert.deepEqual(catalogReads, []);
});

test('lookupDisplay expires the same user page owner when the permission scope changes', async (t) => {
  const { request, spec, session } = await lookupAccessFixture(t);
  spec.result.tables[0].presentation = PAGED.presentation;
  const page = (viewId) => togglePage(request, 'templates', 'LookupAccess', { viewId }, { token: 'editor' });
  const first = await page();
  assert.equal(first.status, 200, JSON.stringify(first.json));
  const { viewId } = first.json;
  assert.ok(viewId);
  assert.equal((await page(viewId)).status, 200);
  session.rolePrivileges = { readTypes: false };
  assert.equal((await page(viewId)).status, 409);
  session.rolePrivileges = { readTypes: true };
  session.multigroup = true;
  assert.equal((await page(viewId)).status, 409);
});

test('lookupDisplay keeps only proven named metadata in a partial visibilityHash report', async (t) => {
  const { spec, run } = await lookupAccessFixture(t);
  spec.cache.scopeMode = 'visibilityHash';
  spec.steps.push({ ...SELECT, className: 'Hidden', as: 'denied' });
  spec.result.tables[0].columns.push('Restricted');
  spec.result.tables[0].columnLabels = { Status: 'Model', Restricted: 'Private' };
  spec.result.tables.push({ ...TABLE, name: 'denied' });
  spec.result.presentation.tables[0].lookupDisplay.Restricted = 'fullPath';
  spec.result.presentation.tables.push({ name: 'denied', title: 'Private' });
  for (const status of ['miss', 'hit']) {
    const { result, cache } = await run();
    assert.equal(cache.status, status);
    assert.deepEqual(result.reportAccess, { partial: true, unavailableBlocks: 1 });
    assert.deepEqual(result.presentation.tables, [{ name: 'items', lookupDisplay: { Status: 'fullPath' } }]);
    assert.deepEqual(result.tables.map(({ columns, columnLabels, rows }) => ({ columns, columnLabels, rows })), [
      { columns: ['Status'], columnLabels: { Status: 'Model' }, rows: [{ Status: 'Laptop \\ Series \\ Alpha' }] }
    ]);
    assert.doesNotMatch(JSON.stringify(result), /Restricted|Private/);
  }
});

test('lookupDisplay retries an incomplete hierarchy without Redis before caching the complete path', async (t) => {
  const { access, catalogReads, run } = await lookupAccessFixture(t);
  access.types = false;
  const partial = await run();
  assert.deepEqual(partial.result.tables[0].rows, [{ Status: 'Series \\ Alpha' }]);
  assert.equal(partial.cache.status, 'bypass');
  access.types = true;
  const complete = await run();
  assert.equal(complete.cache.backend, 'memory');
  assert.equal(complete.cache.status, 'miss');
  assert.deepEqual(complete.result.tables[0].rows, [{ Status: 'Laptop \\ Series \\ Alpha' }]);
  assert.equal((await run()).cache.status, 'hit');
  assert.deepEqual(catalogReads, ['Models', 'Types', 'Models', 'Types']);
});

test('lookupDisplay isolates cached parent labels across users on a Types 403', async (t) => {
  const { request, catalogReads } = await lookupDisplayFixture(t, TABLE);
  const run = (token) => request('/templates/LookupPath/run?json=1', { token });
  const allowed = await run('editor');
  assert.equal(allowed.status, 200, JSON.stringify(allowed.json));
  assert.deepEqual(allowed.json.tables[0].rows, lookupDisplayRows('Laptop'));
  assert.equal((await run('editor')).json.cache.status, 'hit');
  assert.deepEqual(catalogReads, ['Models', 'Types']);
  const restricted = await run('reader');
  assert.equal(restricted.status, 200, JSON.stringify(restricted.json));
  assert.equal(restricted.json.cache.status, 'bypass');
  assert.deepEqual(catalogReads, ['Models', 'Types', 'Models']);
  assert.doesNotMatch(JSON.stringify(restricted.json), /Laptop/);
  assert.deepEqual(restricted.json.tables[0].rows, [
    { Status: 'Alpha', PreviousStatus: 'Beta' }, { Status: 'Beta', PreviousStatus: 'Alpha' }
  ]);
  catalogReads.length = 0;
  const stillAllowed = await run('editor');
  assert.equal(stillAllowed.json.cache.status, 'hit');
  assert.deepEqual(stillAllowed.json.tables[0].rows, lookupDisplayRows('Laptop'));
  assert.deepEqual(catalogReads, []);
});

async function assertLookupDisplayPage(page, parent) {
  const second = await page({ offset: 1, limit: 1 });
  assert.equal(second.status, 200, JSON.stringify(second.json));
  assert.equal(second.json.total, 2);
  const expected = lookupDisplayRows(parent);
  assert.deepEqual(second.json.table.rows, expected.slice(1));
  assertCsv(await page({ op: 'exportCsv' }), ['"Status";"PreviousStatus"',
    ...expected.map(({ Status, PreviousStatus }) => '"' + Status + '";"' + PreviousStatus + '"')]);
}

for (const autoPage of [false, true]) {
  test('lookupDisplay keeps per-column paths through Redis hits and forceRefresh: ' +
    (autoPage ? 'automatic pages and CSV' : 'ordinary JSON'), async (t) => {
    const { request, parent } = await lookupDisplayFixture(t, TABLE, { autoPage });
    const path = '/templates/LookupPath/run?' + (autoPage ? 'cmdpTableShell=1' : 'json=1');
    const run = async (status, label) => {
      const response = await request(path, { token: 'editor',
        ...(status === 'force-refresh' ? { method: 'POST', body: { forceRefresh: true } } : {}) });
      assert.equal(response.status, 200, JSON.stringify(response.json));
      const { cache, tables, tableView } = response.json;
      assert.equal(cache.status, status, JSON.stringify(cache));
      assert.equal(cache.backend, 'redis');
      if (!autoPage) return assert.deepEqual(tables[0].rows, lookupDisplayRows(label));
      assert.ok(tableView?.viewId);
      await assertLookupDisplayPage((query) => togglePage(request, 'templates', 'LookupPath',
        { viewId: tableView.viewId, ...query }, { token: 'editor' }), label);
    };
    await run('miss', 'Laptop');
    parent.description = 'Notebook';
    await run('hit', 'Laptop');
    await run('force-refresh', 'Notebook');
    await run('hit', 'Notebook');
  });
}

test('lookupDisplay enforces the prepared view budget and recovery policy on rows and CSV', async (t) => {
  const executionTimeoutMs = 1000;
  const report = (table) => ({ version: 1, steps: [SELECT], result: {
    tables: [{ ...table, columns: ['Status'] }],
    presentation: { csvExport: true, tables: [{ name: 'items', lookupDisplay: { Status: 'fullPath' } }] }
  } });
  const model = { _id: 17, description: 'Alpha', parent_type: 'Types', parent_id: 11 };
  const parent = { _id: 11, description: 'Laptop' };
  let probe;
  const origin = await upstream(t, { Automatic: report(TABLE), Explicit: report(PAGED) }, async ({ pathname }) => {
    if (pathname.endsWith('/Cst_QueryToolConfig/cards')) return { data: [{ _id: 1, Code: ROOT, Active: true,
      RuntimeConfigJson: JSON.stringify({ executionLimits: { maxRowsMax: 1, executionTimeoutMs } }) }] };
    if (pathname.endsWith('/classes/Asset')) return { data: { name: 'Asset', active: true, _can_read: true } };
    if (pathname.endsWith('/Asset/attributes')) return { data: [
      { name: 'Status', type: 'lookup', lookupType: 'Models', active: true, _can_read: true }
    ] };
    if (pathname.endsWith('/Asset/cards')) return { data: [1, 2].map((_id) =>
      ({ _id, Class: 'Asset', Status: 17, _Status_description: 'Alpha' })) };
    if (pathname.endsWith('/Models/values')) return { data: [model] };
    if (pathname.endsWith('/Models/values/17')) return { data: model };
    if (pathname.endsWith('/Types/values')) return { data: [parent] };
    if (pathname.endsWith('/Types/values/11')) {
      if (probe === 'denied') return { status: 403 };
      if (probe === 'slow') await new Promise((resolve) => setTimeout(resolve, executionTimeoutMs + 400));
      return { data: parent };
    }
  });
  const request = await backend(t, origin, undefined, { CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: '1' });
  const session = { token: 'editor' };
  for (const code of ['Automatic', 'Explicit']) await t.test(code, async (t) => {
    probe = 'allowed';
    const page = (query) => togglePage(request, 'templates', code, query, session);
    const initial = code === 'Automatic' ? await request('/templates/Automatic/run?cmdpTableShell=1', session) : await page({});
    assert.equal(initial.status, 200, JSON.stringify(initial.json));
    const viewId = initial.json.tableView?.viewId || initial.json.viewId;
    assert.ok(viewId);
    assert.equal((await page({ viewId, offset: 1 })).json.table.rows[0].Status, 'Laptop \\ Alpha');
    for (const op of ['rows', 'exportCsv']) await t.test(op, async () => {
      probe = 'slow';
      const timeout = await page({ op, viewId });
      assert.equal(timeout.status, 504, JSON.stringify(timeout.json));
      assert.equal(timeout.json.reason, 'draft_preview_timeout');
      assert.ok(timeout.json.diagnostics.limits.some((item) => item.limitName === 'executionTimeoutMs' &&
        item.effectiveLimit === executionTimeoutMs && item.reason === 'deadline_exceeded'));
      assert.equal(timeout.csv, undefined);
      probe = 'denied';
      const expired = await page({ op, viewId });
      assert.equal(expired.status, 409, JSON.stringify(expired.json));
      assert.equal(expired.json.reason, 'table_view_expired');
      assert.equal(expired.json.recoverable === true, code === 'Explicit' && op === 'rows');
      assert.equal(expired.csv, undefined);
      assert.doesNotMatch(JSON.stringify(expired.json), /Laptop/);
    });
  });
});

test('lookupDisplay resolves explicit largeTable rows and CSV again after forceRefresh', async (t) => {
  const { request, parent } = await lookupDisplayFixture(t, PAGED);
  const page = (query) => togglePage(request, 'templates', 'LookupPath', query, { token: 'editor' });
  const checkView = async (label) => {
    const first = await page({ limit: 1 });
    assert.equal(first.status, 200, JSON.stringify(first.json));
    assert.deepEqual(first.json.table.rows, lookupDisplayRows(label).slice(0, 1));
    const { viewId } = first.json;
    assert.ok(viewId);
    await assertLookupDisplayPage((query) => page({ viewId, ...query }), label);
    return viewId;
  };
  const viewId = await checkView('Laptop');
  parent.description = 'Notebook';
  const fresh = await request('/templates/LookupPath/run?cmdpTableShell=1',
    { token: 'editor', method: 'POST', body: { forceRefresh: true } });
  assert.equal(fresh.status, 200, JSON.stringify(fresh.json));
  assert.equal((await page({ viewId })).status, 409);
  await checkView('Notebook');
});

test('lookupDisplay publishes resolved largeTable rows and CSV without live lookup reads', async (t) => {
  const { request, spec, parent, reads } = await lookupDisplayFixture(t, PAGED, { published: true });
  const published = await publish(request, 'LookupPath', spec);
  assert.equal(published.status, 200, JSON.stringify(published.json));
  const before = reads.length;
  parent.description = 'Notebook';
  const shell = await request('/public-snapshots/LookupPath/run?cmdpTableShell=1');
  assert.equal(shell.status, 200, JSON.stringify(shell.json));
  const { snapshotRevision } = shell.json.tableView;
  assert.ok(snapshotRevision);
  await assertLookupDisplayPage((query) => togglePage(request, 'public-snapshots', 'LookupPath',
    { snapshotRevision, ...query }), 'Laptop');
  assert.equal(reads.length, before, 'anonymous pages and CSV must use only the published snapshot');
});

test('exportCsv reads every sorted row for one public snapshot key without applying search', async (t) => {
  const redis = await redisFixture(t);
  const spec = toggleSpec('key');
  spec.result.presentation = { csvExport: true };
  const cards = Array.from({ length: 101 }, (_, i) => ({
    _id: i + 1, Code: 'asset-' + (i + 1), Description: 'Зал; "А"', Private: 'not projected'
  }));
  cards.push({ _id: 102, Code: 'outside-key', Description: 'west' });
  const calls = [];
  const origin = await upstream(t, { CsvSnapshot: spec }, ({ pathname }) => {
    calls.push(pathname);
    if (pathname.endsWith('/Asset/cards')) return { data: cards };
  });
  const request = await backend(t, origin, redis.origin);
  const published = await publish(request, 'CsvSnapshot', spec);
  assert.equal(published.status, 200, JSON.stringify(published.json));
  const before = calls.length;
  const shell = await request('/public-snapshots/CsvSnapshot/run?cmdpTableShell=1');
  assert.equal(shell.status, 200, JSON.stringify(shell.json));
  const { snapshotRevision } = shell.json.tableView;
  assert.ok(snapshotRevision);
  const page = (query) => togglePage(request, 'public-snapshots', 'CsvSnapshot', { snapshotRevision, ...query });
  const options = await page({ op: 'options' });
  assert.equal(options.status, 200, JSON.stringify(options.json));
  const key = options.json.items.find(({ label }) => label === 'Зал; "А"').key;
  const query = { key, view: 'rows', sort: 'Code', direction: 'desc', search: 'asset-101' };
  const filtered = await page({ ...query, limit: 1 });
  assert.equal(filtered.status, 200, JSON.stringify(filtered.json));
  assert.equal(filtered.json.total, 1);
  assert.deepEqual(filtered.json.table.rows, [{ Description: 'Зал; "А"', Code: 'asset-101' }]);
  const download = (extra) => page({ ...query, op: 'exportCsv', ...extra });
  assertCsv(await download(), ['"Description";"Code"',
    ...Array.from({ length: 101 }, (_, i) => '"Зал; ""А""";"asset-' + (101 - i) + '"')]);
  const missing = await download({ key: undefined, search: undefined });
  assert.equal(missing.status, 400);
  assert.equal(missing.json.reason, 'table_page_invalid');
  assert.equal((await download({ snapshotRevision: undefined })).status, 409);
  assert.equal(calls.length, before, 'public CSV must not contact CMDBuild');

  cards[0].Code = 'republished';
  const replacement = await publish(request, 'CsvSnapshot', spec);
  assert.equal(replacement.status, 200, JSON.stringify(replacement.json));
  assert.notEqual(replacement.json.cache.snapshotRevision, snapshotRevision);
  const after = calls.length;
  const stale = await download();
  assert.equal(stale.status, 409);
  assert.equal(stale.json.reason, 'table_snapshot_changed');
  assert.equal(calls.length, after, 'stale CSV must not contact CMDBuild');
});

test('exportCsv retains selector diagnostics and labels when only the dynamic key list was truncated', async (t) => {
  const spec = { version: 1, steps: [
    { ...SELECT, as: 'choices', title: 'Available assets', className: 'Target', limit: 2 },
    { ...SELECT, title: 'Asset details' }
  ], result: { presentation: { csvExport: true }, tables: [{ ...TABLE, presentation: { largeTable: {
    mode: 'key', selector: { kind: 'result', source: 'choices', idField: 'Code', labelField: 'Description', matchField: 'Code' }
  } } }] } };
  const origin = await upstream(t, { CsvSelector: spec }, ({ pathname }) => {
    if (pathname.endsWith('/Target/cards')) return { data: [
      { _id: 1, Code: 'A', Description: 'First' }, { _id: 2, Code: 'B', Description: 'Second' }
    ], total: 3 };
    if (pathname.endsWith('/Asset/cards')) return { data: rows('B') };
  });
  const request = await backend(t, origin);
  const page = (query) => togglePage(request, 'templates', 'CsvSelector', query, { token: 'editor' });
  const options = await page({ op: 'options' });
  assert.equal(options.status, 200, JSON.stringify(options.json));
  const { key } = options.json.items.find(({ label }) => label === 'Second');
  const selected = await page({ key });
  assert.equal(selected.status, 200, JSON.stringify(selected.json));
  assert.deepEqual(selected.json.selectedOption, { key, label: 'Second' });
  assert.deepEqual(selected.json.table.rows, [{ Code: 'B' }]);
  assert.equal(selected.json.incomplete, true);
  const download = await page({ key, viewId: selected.json.viewId, op: 'exportCsv' });
  assert.equal(download.status, 422);
  assert.equal(download.json.reason, 'table_result_incomplete');
  assert.deepEqual(download.json.diagnostics?.limits.map((item) => [
    item.phase, item.table, item.stepAlias, item.stepLabel, item.sourceLabel, item.limitName, item.observed, item.total, item.effectiveLimit
  ]), [['selector', 'items', 'choices', 'Available assets', 'Asset details', 'maxSelectionScanRows', 2, 3, 2]]);
});

test('exportCsv preserves the selected lookup path for a non-first dynamic key', async (t) => {
  const largeTable = { mode: 'key', selector: {
    kind: 'result', source: 'items', idField: 'Status', labelField: 'Status', matchField: 'Status'
  } };
  const { request } = await lookupDisplayFixture(t, { ...TABLE, presentation: { largeTable } });
  const page = (query) => togglePage(request, 'templates', 'LookupPath', query, { token: 'editor' });
  const options = await page({ op: 'options' });
  assert.equal(options.status, 200, JSON.stringify(options.json));
  const second = lookupDisplayRows('Laptop')[1];
  const { key } = options.json.items.find(({ label }) => label === second.Status);
  const selected = await page({ key });
  assert.equal(selected.status, 200, JSON.stringify(selected.json));
  assert.deepEqual(selected.json.selectedOption, { key, label: second.Status });
  assert.deepEqual(selected.json.table.rows, [second]);
  assertCsv(await page({ key, viewId: selected.json.viewId, op: 'exportCsv' }),
    ['"Status";"PreviousStatus"', '"' + second.Status + '";"Alpha"']);
});

test('exportCsv and snapshot publication report the combined subclass scan budget and keep the old revision', async (t) => {
  const redis = await redisFixture(t);
  const spec = { version: 1, steps: [{ ...SELECT, scanLimit: 5 }],
    result: { presentation: { csvExport: true }, tables: [TABLE] } };
  const published = { ...spec, publish: STATIC };
  const classes = [{ name: 'Asset', active: true, prototype: true },
    ...['First', 'Second'].map((name) => ({ name, parent: 'Asset', active: true }))];
  let second = rows('D');
  const origin = await upstream(t, { CsvSubclasses: spec, PublishedSubclasses: published }, ({ pathname, searchParams }) => {
    if (pathname.endsWith('/classes')) return { data: classes };
    if (pathname.endsWith('/First/cards')) return { data: rows('A', 'B', 'C') };
    if (pathname.endsWith('/Second/cards')) return { data: second.slice(0, Number(searchParams.get('limit'))), total: second.length };
  });
  const request = await backend(t, origin, redis.origin, { CMDP_EXECUTION_MAX_ROWS_ABSOLUTE: '2' });
  const initial = await publish(request, 'PublishedSubclasses', published);
  assert.equal(initial.status, 200, JSON.stringify(initial.json));
  const before = await request('/public-snapshots/PublishedSubclasses/run?cmdpTableShell=1');
  assert.equal(before.status, 200, JSON.stringify(before.json));
  second = rows('D', 'E', 'F', 'G');
  const run = await request('/templates/CsvSubclasses/run?cmdpTableShell=1', { token: 'editor' });
  assert.equal(run.status, 200, JSON.stringify(run.json));
  const { result, tableView } = run.json;
  const [scan] = result.limitDiagnostics;
  assert.deepEqual([scan.limitName, scan.returned, scan.total, scan.configuredLimit], ['maxSelectionScanRows', 5, 7, 5]);
  const download = await togglePage(request, 'templates', 'CsvSubclasses',
    { op: 'exportCsv', viewId: tableView.viewId }, { token: 'editor' });
  const replacement = await publish(request, 'PublishedSubclasses', published);
  for (const response of [download, replacement]) {
    assert.equal(response.status, 422, JSON.stringify(response.json));
    assert.equal(response.json.reason, 'table_result_incomplete');
    const [limit] = response.json.diagnostics.limits;
    assert.deepEqual([limit.limitName, limit.observed, limit.total, limit.effectiveLimit], ['maxSelectionScanRows', 5, 7, 5]);
  }
  assert.deepEqual(await request('/public-snapshots/PublishedSubclasses/run?cmdpTableShell=1'), before);
});

test('POST table-page bounds JSON and rejects ambiguous or unknown fields before loading data', async (t) => {
  const calls = [];
  const origin = await upstream(t, {}, ({ pathname }) => { calls.push(pathname); });
  const request = await backend(t, origin, undefined, { CMDP_LOG_LEVEL: 'debug', CMDP_DIAGNOSTIC_MODE: 'Verbose' });
  const path = '/public-snapshots/Report/table-page';
  const marker = 'private-filter-' + randomUUID();
  const payload = { table: 'items', op: 'rows', columnFilters: [{ column: 'Code', values: [marker] }] };
  const raw = (body, headers = {}) => fetch(request.origin + '/cmdbuild/custom-api' + path, {
    method: 'POST', headers: { origin: request.origin, 'content-type': 'application/json', ...headers },
    body, duplex: 'half', signal: AbortSignal.timeout(8000)
  });
  assert.equal((await raw('{}', { origin: 'https://other.test' })).status, 403);
  assert.equal((await raw('{}', { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await raw('{"table":')).status, 400);
  const large = JSON.stringify({ ...payload, columnFilters: [{ column: 'Code', values: ['x'.repeat(1024 * 1024)] }] });
  assert.equal((await raw(large)).status, 413);
  assert.equal((await raw((async function* () { yield large.slice(0, 4096); yield large.slice(4096); })())).status, 413);
  for (const body of [{ query: payload }, { ...payload, unknown: true }, { ...payload, filtered: true },
    { ...payload, selections: [{ unknown: marker }] }, { ...payload, columnFilters: [{ column: 'Code' }, { column: 'Code' }] },
    { ...payload, columnFilters: [{ column: 'Code', extra: marker }] }, { ...payload, columnFilters: [{ column: 'Code', values: [1] }] },
    { ...payload, op: 'filterValues' }, { ...payload, op: 'exportCsv', filtered: 'true' }]) {
    const invalid = await request(path, { method: 'POST', withCsrf: false, body });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.json.reason, 'table_page_invalid');
    assert.ok(!JSON.stringify(invalid.json).includes(marker));
  }
  assert.equal((await request(path + '?cmdpTable=%7B%7D', { method: 'POST', withCsrf: false, body: payload })).status, 400);
  assert.equal((await togglePage(request, 'public-snapshots', 'Report', { unknown: true })).status, 400);
  assert.equal((await request('/templates/Report/table-page', { token: 'reader', method: 'POST', withCsrf: false, body: payload })).status, 403);
  assert.deepEqual(calls, []);
  assert.ok(request.logs('report.table_page_failed').length > 0);
  assert.equal(request.logged(marker), false);
});

test('POST table-page filters a prepared dynamic view and exports only the requested rows', async (t) => {
  const spec = toggleSpec('all', { mode: 'dynamic' });
  spec.result.presentation = { csvExport: true };
  const calls = [];
  let denied = false;
  const origin = await upstream(t, { FilterDynamic: spec }, ({ pathname }) => {
    calls.push(pathname);
    if (pathname.endsWith('/Cst_QueryTemplate/cards') && denied) return { status: 403 };
    if (pathname.endsWith('/Asset/cards')) return { data: toggleCards };
  });
  const request = await backend(t, origin);
  const reader = { token: 'reader' };
  const first = await togglePage(request, 'templates', 'FilterDynamic', { limit: 1 }, reader);
  assert.equal(first.status, 200, JSON.stringify(first.json));
  const { viewId } = first.json;
  assert.ok(viewId);
  const before = calls.length;
  const post = (query, options = reader) => request('/templates/FilterDynamic/table-page', {
    ...options, method: 'POST', body: { table: 'items', op: 'rows', viewId, view: 'rows', ...query }
  });
  const columnFilters = [{ column: 'Description', values: ['east'] }, { column: 'Code', contains: 'ＥＥＤ' }];
  const query = { columnFilters, search: 'ＮＥＥＤＬＥ', sort: 'Code', direction: 'desc' };
  const filtered = await post({ ...query, limit: 1 });
  assert.equal(filtered.status, 200, JSON.stringify(filtered.json));
  assert.equal(filtered.json.viewId, viewId);
  assert.deepEqual([filtered.json.total, filtered.json.unfilteredTotal], [2, 4]);
  assert.deepEqual(filtered.json.table.rows, [{ Description: 'east', Code: 'needle-2' }]);
  const many = Array.from({ length: 1000 }, (_, i) => 'needle-' + (i + 10));
  const largePage = await post({ columnFilters: [{ column: 'Code', values: [...many, 'needle-2'] }] });
  assert.deepEqual(largePage.json.table.rows, filtered.json.table.rows);
  const values = { op: 'filterValues', column: 'Description', columnFilters, valueSearch: 'WE', offset: 0, limit: 50 };
  const variants = await post(values);
  assert.equal(variants.status, 200, JSON.stringify(variants.json));
  assert.deepEqual(variants.json.items, [{ value: 'west', count: 1 }]);
  assert.deepEqual([variants.json.total, variants.json.offset, variants.json.limit], [1, 0, 50]);
  assert.equal(variants.json.table, undefined);
  assertCsv(await post({ ...query, op: 'exportCsv', filtered: true }),
    ['"Description";"Code"', '"east";"needle-2"', '"east";"needle-1"']);
  assertCsv(await post({ ...query, op: 'exportCsv', filtered: false }),
    ['"Description";"Code"', '"east";"skip"', '"west";"needle-3"', '"east";"needle-2"', '"east";"needle-1"']);
  assert.equal((await post({ columnFilters: [{ column: 'Description', values: [] }] })).json.total, 0);
  assert.equal((await post({ ...values, column: 'Private' })).status, 400);
  assert.equal((await post({ ...values, viewId: undefined, view: undefined })).status, 409);
  assert.equal((await post(values, { token: 'other' })).status, 409);
  assert.equal((await post({ ...query, op: 'exportCsv', filtered: true }, { token: 'other' })).status, 409);
  assert.equal((await post(values, { withCsrf: false })).status, 401);
  denied = true;
  assert.equal((await post(values)).status, 403);
  assert.ok(calls.slice(before).every((path) => path.endsWith('/sessions/current') || path.endsWith('/Cst_QueryTemplate/cards')),
    'filtering a prepared view must not reload report data');
});

test('POST table-page uses the current public snapshot key and revision without a session', async (t) => {
  const redis = await redisFixture(t);
  const spec = toggleSpec('key');
  spec.result.presentation = { csvExport: true };
  const calls = [];
  const origin = await upstream(t, { FilterPublic: spec }, ({ pathname }) => {
    calls.push(pathname);
    if (pathname.endsWith('/Asset/cards')) return { data: toggleCards };
  });
  const request = await backend(t, origin, redis.origin);
  const published = await publish(request, 'FilterPublic', spec);
  assert.equal(published.status, 200, JSON.stringify(published.json));
  const before = calls.length;
  const base = '/public-snapshots/FilterPublic';
  const { snapshotRevision } = (await request(base + '/run?cmdpTableShell=1')).json.tableView;
  const options = await togglePage(request, 'public-snapshots', 'FilterPublic', { op: 'options', snapshotRevision });
  const { key } = options.json.items.find((item) => item.label === 'east');
  const post = (query, extra = {}) => request(base + '/table-page', { method: 'POST', withCsrf: false,
    body: { table: 'items', op: 'rows', snapshotRevision, key, view: 'rows', ...query }, ...extra });
  const columnFilters = [{ column: 'Code', values: ['skip'], exclude: true }];
  const values = { op: 'filterValues', column: 'Description', valueSearch: '', columnFilters, limit: 50 };
  const variants = await post(values);
  assert.equal(variants.status, 200, JSON.stringify(variants.json));
  assert.deepEqual(variants.json.items, [{ value: 'east', count: 2 }]);
  const page = await post({ columnFilters, sort: 'Code' });
  assert.equal(page.status, 200, JSON.stringify(page.json));
  assert.deepEqual([page.json.total, page.json.unfilteredTotal], [2, 3]);
  assert.deepEqual(page.json.table.rows.map((row) => row.Code), ['needle-1', 'needle-2']);
  assertCsv(await post({ op: 'exportCsv', filtered: true, columnFilters, search: '2' }),
    ['"Description";"Code"', '"east";"needle-2"']);
  for (const op of ['rows', 'filterValues', 'exportCsv']) {
    const stale = await post({ ...(op === 'filterValues' ? values : { op, columnFilters }),
      ...(op === 'exportCsv' ? { filtered: true } : {}), snapshotRevision: 'stale' });
    assert.equal(stale.status, 409);
    assert.equal(stale.json.reason, 'table_snapshot_changed');
    assert.equal(stale.csv, undefined);
  }
  assert.equal((await request(base + '/run', { method: 'POST', withCsrf: false, body: {} })).status, 405);
  assert.equal(calls.length, before, 'anonymous snapshot reads must not contact CMDBuild');
});

test('exportCsv reuses only the current session view for dynamic summaries and rows', async (t) => {
  const redis = await redisFixture(t);
  const spec = toggleSpec('all', { mode: 'dynamic' });
  spec.result.presentation = { csvExport: true, reportPageSize: 1 };
  spec.result.tables[0].columnLabels = { Description: 'Зона' };
  let reads = 0;
  const origin = await upstream(t, { CsvDynamic: spec }, ({ pathname }) => {
    if (pathname.endsWith('/Asset/cards')) {
      reads++;
      return { data: toggleCards };
    }
  });
  const request = await backend(t, origin, redis.origin);
  const page = (query, token = 'reader') => togglePage(request, 'templates', 'CsvDynamic', query, { token });
  const summary = { view: 'summary', sort: 'Code', direction: 'asc' };
  const prepared = await page({ ...summary, limit: 1 });
  assert.equal(prepared.status, 200, JSON.stringify(prepared.json));
  assert.equal(prepared.json.total, 2);
  assert.deepEqual(prepared.json.table.rows, [{ Description: 'west', Code: 1 }]);
  const { viewId } = prepared.json;
  assert.ok(viewId);
  assert.ok(reads > 0);
  const before = reads;
  const query = { ...summary, op: 'exportCsv', viewId, search: 'east' };
  assertCsv(await page(query), ['"Зона";"Code"', '"west";"1"', '"east";"3"']);
  assertCsv(await page({ ...query, view: 'rows', direction: 'desc' }), [
    '"Зона";"Code"', '"east";"skip"', '"west";"needle-3"', '"east";"needle-2"', '"east";"needle-1"'
  ]);
  assert.equal((await page({ ...query, viewId: undefined })).status, 409);
  assert.equal((await page(query, 'different-reader')).status, 409);
  const cleared = await request('/templates/CsvDynamic/cache/clear', { method: 'POST', token: 'editor',
    body: { expectedSpecHash: specHash(spec) } });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.json));
  const stale = await page(query);
  assert.equal(stale.status, 409);
  assert.equal(stale.json.reason, 'table_view_expired');
  assert.equal(reads, before, 'CSV must never rebuild the view from source cards');
});

test('exportCsv keeps a personal refresh separate from the public snapshot and other sessions', async (t) => {
  const redis = await redisFixture(t);
  const spec = toggleSpec('all');
  spec.result.presentation = { csvExport: true };
  const origin = await upstream(t, { PersonalCsv: spec }, ({ pathname }, token) => {
    if (pathname.endsWith('/Asset/cards')) return { data: [
      { _id: 1, Description: 'Zone', Code: token === 'reader' ? 'personal' : 'public' }
    ] };
  });
  const request = await backend(t, origin, redis.origin);
  assert.equal((await publish(request, 'PersonalCsv', spec)).status, 200);
  const shell = await request('/public-snapshots/PersonalCsv/run?cmdpTableShell=1');
  const { snapshotRevision } = shell.json.tableView;
  const personal = await request('/templates/PersonalCsv/refresh-snapshot?cmdpTableShell=1', {
    method: 'POST', token: 'reader', body: { expectedMode: 'personal', expectedSnapshotRevision: snapshotRevision }
  });
  assert.equal(personal.status, 200);
  const download = { op: 'exportCsv', view: 'rows' };
  const own = { ...download, viewId: personal.json.tableView.viewId };
  const values = (token, withCsrf = true) => request('/templates/PersonalCsv/table-page', { token, withCsrf, method: 'POST',
    body: { ...own, op: 'filterValues', table: 'items', column: 'Code', valueSearch: '' } });
  assert.deepEqual((await values('reader')).json.items, [{ value: 'personal', count: 1 }]);
  assert.equal((await values('other')).status, 409);
  assert.equal((await values('reader', false)).status, 403);
  assertCsv(await togglePage(request, 'templates', 'PersonalCsv', own, { token: 'reader' }),
    ['"Description";"Code"', '"Zone";"personal"']);
  assert.equal((await togglePage(request, 'templates', 'PersonalCsv', own, { token: 'other' })).status, 409);
  assertCsv(await togglePage(request, 'public-snapshots', 'PersonalCsv', { ...download, snapshotRevision }),
    ['"Description";"Code"', '"Zone";"public"']);
});

test('exportCsv is forbidden by default and when disabled for both snapshots and dynamic views', async (t) => {
  const redis = await redisFixture(t);
  const specs = {
    PublicDefault: toggleSpec('all'), PublicDisabled: toggleSpec('all'),
    DynamicDefault: toggleSpec('all', { mode: 'dynamic' }), DynamicDisabled: toggleSpec('all', { mode: 'dynamic' })
  };
  specs.PublicDisabled.result.presentation = { csvExport: false };
  specs.DynamicDisabled.result.presentation = { csvExport: false };
  let reads = 0;
  const origin = await upstream(t, specs, ({ pathname }) => {
    if (pathname.endsWith('/Asset/cards')) {
      reads++;
      return { data: toggleCards };
    }
  });
  const request = await backend(t, origin, redis.origin);
  for (const [code, spec] of Object.entries(specs)) {
    const snapshot = spec.publish.mode === 'staticSnapshot';
    const page = (query) => snapshot ? togglePage(request, 'public-snapshots', code, query)
      : togglePage(request, 'templates', code, query, { token: 'reader' });
    const prepared = snapshot ? await publish(request, code, spec) : await page({});
    assert.equal(prepared.status, 200, JSON.stringify(prepared.json));
    const scope = snapshot ? { snapshotRevision: prepared.json.cache.snapshotRevision } : { viewId: prepared.json.viewId };
    assert.ok(scope.snapshotRevision || scope.viewId, code);
    const allowed = await page(scope);
    assert.equal(allowed.status, 200, code);
    assert.equal(allowed.json.total, 2, code);
    const before = reads;
    const denied = await page({ op: 'exportCsv', ...scope });
    assert.equal(denied.status, 403, code);
    assert.equal(denied.json.reason, 'csv_export_disabled', code);
    assert.equal(denied.json.success, false, code);
    assert.equal(denied.json.table, undefined, code);
    const filtered = await request(`/${snapshot ? 'public-snapshots' : 'templates'}/${code}/table-page`, {
      method: 'POST', ...(snapshot ? { withCsrf: false } : { token: 'reader' }),
      body: { table: 'items', op: 'exportCsv', filtered: true, search: 'east', ...scope }
    });
    assert.equal(filtered.status, 403, code);
    assert.equal(filtered.json.reason, 'csv_export_disabled', code);
    assert.equal(filtered.csv, undefined);
    assert.equal(reads, before, code);
  }
});

async function runCsvWithLimitedSource(t, code, threshold) {
  const limited = { ...SELECT, limit: 1 };
  const presentation = { csvExport: true };
  const origin = await upstream(t, {
    CsvDependent: {
      version: 1, steps: [limited, { type: 'expandRelations', as: 'related', from: 'items', domain: 'Owns', fetchRelated: false }],
      result: { presentation, tables: [{ name: 'related', columns: ['RelatedId'] }] }
    },
    CsvIndependent: {
      version: 1, steps: [limited, { ...SELECT, as: 'targets', className: 'Target' }],
      result: { presentation, tables: [TABLE, { name: 'targets', columns: ['Code'], published: true }] }
    }
  }, ({ pathname }) => {
    if (pathname.endsWith('/domains/Owns')) return { data: { name: 'Owns', source: 'Asset', destination: 'Target' } };
    if (pathname.endsWith('/Asset/cards')) return { data: [{ _id: 1, Code: 'first' }], total: 2 };
    if (pathname.endsWith('/Asset/cards/1/relations')) return { data: [41, 42].map((id) => ({
      _id: id, _domain: 'Owns', _sourceType: 'Asset', _sourceId: 1, _destinationType: 'Target', _destinationId: id
    })) };
    if (pathname.endsWith('/Target/cards')) return { data: [41, 42].map((_id) => ({ _id, Code: 'target-' + _id })) };
  });
  const request = await backend(t, origin, null, { CMDP_EXECUTION_MAX_ROWS_ABSOLUTE: String(threshold) });
  const reader = { token: 'reader' };
  const run = await request('/templates/' + code + '/run?cmdpTableShell=1', reader);
  assert.equal(run.status, 200, JSON.stringify(run.json));
  const { result, tableView } = run.json;
  assert.equal(result.trace.find(({ as }) => as === 'items')?.truncated, true);
  const [table] = result.tables;
  const page = (op) => togglePage(request, 'templates', code, { table: table.name, viewId: tableView?.viewId, op }, reader);
  return { table, tableView, page };
}

test('exportCsv rejects an automatic index when expandRelations depends on a truncated selection', async (t) => {
  const { table, tableView, page } = await runCsvWithLimitedSource(t, 'CsvDependent', 1);
  assert.equal(table.name, 'related');
  assert.equal(table.autoPageThreshold, 1);
  assert.ok(tableView.viewId);
  assert.equal(table.truncated, true);
  const rows = await page('rows');
  assert.equal(rows.status, 200, JSON.stringify(rows.json));
  assert.equal(rows.json.total, 2);
  assert.equal(rows.json.incomplete, true);
  const download = await page('exportCsv');
  assert.equal(download.status, 422);
  assert.equal(download.json.reason, 'table_result_incomplete');
  assert.ok(download.json.diagnostics.limits.some(({ stepAlias, limitName }) =>
    stepAlias === 'items' && ['maxRows', 'maxSelectionScanRows'].includes(limitName)));
});

test('exportCsv marks an ordinary table incomplete when its relation source was truncated', async (t) => {
  const { table, tableView } = await runCsvWithLimitedSource(t, 'CsvDependent', 2);
  assert.equal(tableView, undefined);
  assert.equal(table.name, 'related');
  assert.equal(table.rows.length, 2);
  assert.equal(table.truncated, true);
});

test('exportCsv keeps a complete dynamic table available despite an unrelated truncated block', async (t) => {
  const { table, tableView, page } = await runCsvWithLimitedSource(t, 'CsvIndependent', 1);
  assert.equal(table.name, 'targets');
  assert.ok(tableView.viewId);
  assert.equal(table.truncated, false);
  const rows = await page('rows');
  assert.equal(rows.status, 200, JSON.stringify(rows.json));
  assert.equal(rows.json.incomplete, false);
  assertCsv(await page('exportCsv'), ['"Code"', '"target-41"', '"target-42"']);
});

test('keyed 4200-row snapshot survives a Redis read timeout and recovers the same page', async (t) => {
  const redis = await redisFixture(t);
  const code = 'LargeKeyedSnapshot';
  const scanLimit = 5000;
  const spec = toggleSpec('key');
  spec.steps[0].scanLimit = scanLimit;
  const cards = Array.from({ length: 4200 }, (_, index) => ({
    _id: index + 1, Code: 'asset-' + String(index + 1).padStart(4, '0'), Description: index % 2 ? 'west' : 'east'
  }));
  const calls = [];
  const mock = await upstream(t, { [code]: spec }, (url) => {
    calls.push(url.pathname);
    if (url.pathname.endsWith('/Cst_QueryToolConfig/cards')) return { data: [{
      _id: 1, Code: ROOT, RootCode: ROOT, Active: true, RuntimeConfigJson: JSON.stringify({ executionLimits: {
        maxSelectionScanRowsDefault: scanLimit, maxSelectionScanRowsMax: scanLimit
      } })
    }] };
    if (!url.pathname.endsWith('/classes/Asset/cards')) return;
    const start = Number(url.searchParams.get('start') || 0);
    const limit = Number(url.searchParams.get('limit') || cards.length);
    return { data: cards.slice(start, start + limit), total: cards.length };
  });
  const request = await backend(t, mock, redis.origin, {
    CMDP_EXECUTION_MAX_ROWS_ABSOLUTE: '2000', CMDP_LARGE_TABLE_MAX_ROWS: String(scanLimit),
    CMDBDYNAMIC_REDIS_TIMEOUT_MS: '1000', CMDBDYNAMIC_REDIS_RETRY_AFTER_MS: '1000'
  });
  const baseline = await readBaseline(request, code);
  assert.equal(baseline.status, 200);
  assert.equal(baseline.json.snapshotRevision, null);
  const published = await postPublish(request, code, spec, baseline.json.publishBaseline);
  assert.equal(published.status, 200, JSON.stringify(published.json).slice(0, 2000));
  assert.equal(redis.commits.length, 1);
  const callsAfterPublish = calls.length;
  const shellPath = `/public-snapshots/${code}/run?cmdpTableShell=1`;
  const shell = await request(shellPath);
  assert.equal(shell.status, 200);
  const { snapshotRevision } = shell.json.tableView;
  const page = (query) => togglePage(request, 'public-snapshots', code, { snapshotRevision, ...query });
  const options = await page({ op: 'options' });
  assert.equal(options.status, 200, JSON.stringify(options.json));
  const key = options.json.items.find(({ label }) => label === 'east').key;
  const query = { key, view: 'rows', offset: 2098, limit: 2, sort: 'Code', direction: 'asc' };
  const before = await page(query);
  assert.equal(before.status, 200, JSON.stringify(before.json));
  assert.equal(before.json.total, 2100);
  assert.equal(before.json.incomplete, false);
  assert.deepEqual(before.json.table.rows, [{ Description: 'east', Code: 'asset-4197' }, { Description: 'east', Code: 'asset-4199' }]);

  const storedValues = [...redis.values];
  const storedIndexes = [...redis.sets].map(([name, members]) => [name, [...members]]);
  redis.faults.snapshotRead = 'timeout';
  assert.equal(snapshotStorageFailure(await page(query), 'snapshot_read', 'timeout').timeoutMs, 1000);
  const readsAfterTimeout = redis.snapshotReads;
  redis.faults.snapshotRead = '';
  const { retryAfterMs, rootFailure } = snapshotStorageFailure(await request(shellPath), 'snapshot_read', 'backoff');
  assertRootFailure(rootFailure, 'timeout', 1000);
  assert.equal(redis.snapshotReads, readsAfterTimeout);
  await new Promise((resolve) => setTimeout(resolve, retryAfterMs + 20));
  assert.deepEqual(await request(shellPath), shell);
  assert.deepEqual(await page(query), before);
  redis.faults.snapshotRead = 'connection';
  snapshotStorageFailure(await request(shellPath), 'snapshot_read', 'connection');
  const next = snapshotStorageFailure(await request(shellPath), 'snapshot_read', 'backoff');
  assertRootFailure(next.rootFailure, 'connection');
  assert.notEqual(next.rootFailure.incidentId, rootFailure.incidentId, 'a new outage cannot inherit the recovered incident');
  assert.equal(calls.length, callsAfterPublish, 'public reads must not contact CMDBuild');
  assert.equal(redis.commits.length, 1, 'read recovery must not rewrite the snapshot');
  assert.deepEqual([...redis.values], storedValues);
  assert.deepEqual([...redis.sets].map(([name, members]) => [name, [...members]]), storedIndexes);
});

test('summary/rows toggle uses the published all or keyed index and rejects stale revisions', async (t) => {
  const redis = await redisFixture(t);
  const specs = { ToggleAll: toggleSpec('all'), ToggleKey: toggleSpec('key'),
    Ungrouped: { ...toggleSpec('all'), result: { tables: [PAGED] } } };
  let version = '';
  const calls = [];
  const mock = await upstream(t, specs, ({ pathname }) => {
    calls.push(pathname);
    if (pathname.endsWith('/Asset/cards')) return { data: toggleCards.map((card) => ({ ...card, Code: card.Code + version })) };
  });
  const request = await backend(t, mock, redis.origin);
  for (const [code, spec] of Object.entries(specs)) {
    const published = await publish(request, code, spec);
    assert.equal(published.status, 200, JSON.stringify(published.json));
    const before = calls.length;
    const shell = await request(`/public-snapshots/${code}/run?cmdpTableShell=1`);
    assert.equal(shell.status, 200, JSON.stringify(shell.json));
    const { snapshotRevision } = shell.json.tableView;
    const page = (query) => togglePage(request, 'public-snapshots', code, { snapshotRevision, ...query });
    if (code === 'Ungrouped') {
      assert.equal((await page({ view: 'summary' })).status, 200);
      const invalid = await page({ view: 'rows' });
      assert.equal(invalid.status, 400);
      assert.equal(invalid.json.reason, 'table_page_invalid');
    } else {
      const keyed = code === 'ToggleKey';
      const options = keyed && await page({ op: 'options' });
      if (keyed) assert.equal(options.status, 200, JSON.stringify(options.json));
      const scope = keyed ? { key: options.json.items.find(({ label }) => label === 'east').key } : {};
      const summary = await page(scope);
      assert.equal(summary.status, 200, JSON.stringify(summary.json));
      assert.deepEqual(await page({ ...scope, view: 'summary' }), summary);
      assert.equal(summary.json.total, keyed ? 1 : 2);
      assert.equal(summary.json.groupIds.length, summary.json.total);
      const raw = await page({ ...scope, view: 'rows', sort: 'Code', direction: 'desc', search: 'NEEDLE',
        offset: keyed ? 0 : 1, limit: 1 });
      assert.equal(raw.status, 200, JSON.stringify(raw.json));
      assert.equal(raw.json.total, keyed ? 2 : 3);
      assert.deepEqual(raw.json.table.rows, [{ Description: 'east', Code: 'needle-2' }]);
      assert.equal(Object.hasOwn(raw.json, 'groupIds'), false);
      assert.deepEqual(raw.json.table.presentation.largeTable, { mode: keyed ? 'key' : 'all', groupKeys: ['Description'] });
      const east = summary.json.table.rows.findIndex(({ Description }) => Description === 'east');
      const group = summary.json.groupIds[east];
      const details = await page({ ...scope, op: 'details', group });
      assert.equal(details.status, 200, JSON.stringify(details.json));
      assert.equal(details.json.total, 3);
      for (const query of [
        { view: 'raw' }, { view: '' }, { view: null }, { view: ['rows'] }, { view: 1 },
        { op: 'options', view: 'rows' }, { op: 'options', view: 'summary' },
        { op: 'details', view: 'rows', group },
        { op: 'details', view: 'summary', group }
      ]) {
        const invalid = await page({ ...scope, ...query });
        assert.equal(invalid.status, 400, JSON.stringify(query));
        assert.equal(invalid.json.reason, 'table_page_invalid');
      }
      if (keyed) {
        assert.equal(calls.length, before, 'public paging contacted CMDBuild');
        version = '-new';
        assert.equal((await publish(request, code, spec)).status, 200);
        version = '';
        const afterRepublish = calls.length;
        const stale = await page({ ...scope, view: 'rows' });
        assert.equal(stale.status, 409);
        assert.equal(stale.json.reason, 'table_snapshot_changed');
        const current = await request(`/public-snapshots/${code}/run?cmdpTableShell=1`);
        const fresh = await page({ ...scope, view: 'rows', snapshotRevision: current.json.tableView.snapshotRevision });
        assert.equal(fresh.status, 200, JSON.stringify(fresh.json));
        assert.match(fresh.json.table.rows[0].Code, /-new$/u);
        assert.equal(calls.length, afterRepublish);
        continue;
      }
    }
    assert.equal(calls.length, before, 'public paging contacted CMDBuild');
  }
});

test('summary/rows toggle requires the existing private index and preserves session and template checks', async (t) => {
  const redis = await redisFixture(t);
  const personalSpec = toggleSpec('all');
  const specs = { Dynamic: toggleSpec('key', { mode: 'dynamic' }), Personal: personalSpec };
  const calls = [];
  let denyTemplate = false;
  const mock = await upstream(t, specs, ({ pathname }, token) => {
    calls.push(pathname);
    if (pathname.endsWith('/sessions/current') && token === 'expired') return { status: 401 };
    if (pathname.endsWith('/Cst_QueryTemplate/cards') && denyTemplate) return { status: 403 };
    if (pathname.endsWith('/Asset/cards')) return { data: toggleCards };
  });
  const request = await backend(t, mock, redis.origin);
  const reader = { token: 'reader' };
  const page = (code, query, session = reader) => togglePage(request, 'templates', code, query, session);
  const options = await page('Dynamic', { op: 'options' });
  assert.equal(options.status, 200, JSON.stringify(options.json));
  const key = options.json.items.find(({ label }) => label === 'east').key;
  const otherKey = options.json.items.find(({ label }) => label === 'west').key;
  const prepared = await page('Dynamic', { key, view: 'summary' });
  assert.equal(prepared.status, 200, JSON.stringify(prepared.json));
  assert.equal(prepared.json.total, 1);
  const published = await publish(request, 'Personal', personalSpec);
  assert.equal(published.status, 200, JSON.stringify(published.json));
  const shell = await request('/public-snapshots/Personal/run?cmdpTableShell=1');
  const personal = await request('/templates/Personal/refresh-snapshot?cmdpTableShell=1', { ...reader, method: 'POST',
    body: { expectedMode: 'personal', expectedSnapshotRevision: shell.json.tableView.snapshotRevision } });
  assert.equal(personal.status, 200, JSON.stringify(personal.json));
  assert.equal(personal.json.tableView.kind, 'personal');
  const before = calls.length;
  for (const [code, viewId, scope, total] of [
    ['Dynamic', prepared.json.viewId, { key }, 2], ['Personal', personal.json.tableView.viewId, {}, 3]
  ]) {
    assert.ok(viewId);
    const rawQuery = { ...scope, view: 'rows', viewId, search: 'NEEDLE', sort: 'Code', direction: 'desc', limit: 1 };
    const raw = await page(code, rawQuery);
    assert.equal(raw.status, 200, JSON.stringify(raw.json));
    assert.equal(raw.json.viewId, viewId);
    assert.equal(raw.json.total, total);
    assert.equal(Object.hasOwn(raw.json, 'groupIds'), false);
    assert.deepEqual(raw.json.table.rows, [code === 'Dynamic' ? { Description: 'east', Code: 'needle-2' }
      : { Description: 'west', Code: 'needle-3' }]);
    const summary = await page(code, { ...scope, view: 'summary', viewId });
    assert.equal(summary.status, 200, JSON.stringify(summary.json));
    assert.equal(summary.json.viewId, viewId);
    assert.ok(summary.json.groupIds.length);
    for (const failure of [
      await page(code, { ...rawQuery, viewId: undefined }),
      await page(code, { ...rawQuery, viewId: 'not-a-prepared-view' }),
      await page(code, rawQuery, { token: 'other-reader' }),
      ...(code === 'Dynamic' ? [await page(code, { ...rawQuery, key: otherKey })] : [])
    ]) {
      assert.equal(failure.status, 409);
      assert.equal(failure.json.reason, 'table_view_expired');
    }
    assert.equal((await page(code, rawQuery, { token: 'expired' })).status, 401);
    denyTemplate = true;
    assert.equal((await page(code, rawQuery)).status, 403);
    denyTemplate = false;
  }
  assert.ok(calls.slice(before).every((path) => /\/(?:sessions\/current|Cst_QueryTemplate\/cards)$/u.test(path)),
    'private paging made CMDBBuild reads other than session and saved template checks');
});

test('snapshot command ACL denial and pre-write read failure are definitive; script errors are not', async (t) => {
  const redis = await redisFixture(t);
  const code = 'CommitDenial';
  const spec = { version: 1, steps: [SELECT], result: { tables: [TABLE] }, publish: SHARED };
  const mock = await upstream(t, { [code]: spec }, (url, token) => {
    if (url.pathname.endsWith('/classes/Asset/cards')) {
      if (token === 'read-failure') return { status: 502 };
      return { data: rows(token) };
    }
  });
  const writer = await backend(t, mock, redis.origin);
  const publicPath = '/public-snapshots/' + code + '/run?json=true';
  assert.equal((await publish(writer, code, spec, 'original')).status, 200);
  const before = await writer(publicPath);

  const readFailed = await publish(writer, code, spec, 'read-failure');
  assert.equal(readFailed.status, 502, JSON.stringify(readFailed.json));
  assert.equal(readFailed.json.reason, 'snapshot_refresh_data_unavailable');
  assert.equal(redis.commits.length, 1);
  assert.deepEqual(await writer(publicPath), before);

  redis.faults.commitAck = 'denied';
  const denied = await publish(writer, code, spec, 'acl-denied');
  assert.equal(denied.status, 503, JSON.stringify(denied.json));
  assert.equal(denied.json.reason, 'snapshot_storage_unavailable');
  assert.equal(redis.commits[1].outcome, undefined);
  assert.deepEqual(await writer(publicPath), before);

  redis.faults.commitAck = 'script-error';
  const uncertain = await publish(writer, code, spec, 'script-error');
  assert.equal(uncertain.status, 503, JSON.stringify(uncertain.json));
  assert.equal(uncertain.json.reason, 'snapshot_commit_outcome_unknown');
  assert.equal((await writer(publicPath)).json.tables[0].rows[0].Code, 'script-error');
  assert.equal(redis.commits.length, 3);
});

test('shared refresh uses Redis revision CAS to reject a competing republish', async (t) => {
  const redis = await redisFixture(t);
  const code = 'CommitCas';
  const spec = { version: 1, steps: [SELECT], result: { tables: [TABLE] }, publish: SHARED };
  const mock = await upstream(t, { [code]: spec }, (url, token) => {
    if (url.pathname.endsWith('/classes/Asset/cards')) return { data: rows(token) };
  });
  const env = { CMDBDYNAMIC_REDIS_TIMEOUT_MS: '2000' };
  const writer = await backend(t, mock, redis.origin, env);
  const competitor = await backend(t, mock, redis.origin, env);
  assert.equal((await publish(writer, code, spec, 'original')).status, 200);
  const publicPath = '/public-snapshots/' + code + '/run?json=true';
  const before = await competitor(publicPath);
  const entered = deferredSignal();
  const release = deferredSignal();
  redis.faults.beforeCommit = () => {
    entered.resolve();
    return release.promise;
  };
  const pending = writer('/templates/' + code + '/refresh-snapshot', {
    method: 'POST', token: 'stale-writer',
    body: { expectedMode: 'shared', expectedSnapshotRevision: before.json.cache.snapshotRevision }
  });
  let current;
  try {
    await Promise.race([entered.promise, pending.then((response) => assert.fail(JSON.stringify(response)))]);
    redis.faults.beforeCommit = null;
    assert.equal((await publish(competitor, code, spec, 'competitor')).status, 200);
    current = await competitor(publicPath);
  } finally {
    release.resolve();
  }
  const stale = await pending;
  assert.equal(stale.status, 409, JSON.stringify(stale.json));
  assert.equal(stale.json.reason, 'snapshot_refresh_conflict');
  assert.equal(redis.commits[1].outcome, 0);
  assert.notEqual(current.json.cache.snapshotRevision, before.json.cache.snapshotRevision);
  assert.equal(current.json.tables[0].rows[0].Code, 'competitor');
  assert.deepEqual(await competitor(publicPath), current);
});

test('personal refresh timing out at the final recheck neither returns a view nor replaces existing data', async (t) => {
  const redis = await redisFixture(t);
  const code = 'PersonalCommitDeadline';
  const spec = { version: 1, steps: [SELECT], result: { tables: [PAGED] }, publish: STATIC };
  let timeOut = false;
  let readRows = false;
  let delayed = false;
  const mock = await upstream(t, { [code]: spec }, async (url, token) => {
    if (url.pathname.endsWith('/classes/Asset/cards')) {
      if (timeOut && token === 'reader') readRows = true;
      return { data: rows(timeOut ? 'candidate' : token) };
    }
    if (readRows && url.pathname.endsWith('/classes/Cst_QueryTemplate/cards')) {
      readRows = false;
      delayed = true;
      await new Promise((resolve) => setTimeout(resolve, 1150));
    }
  });
  const request = await backend(t, mock, redis.origin, { CMDP_DRAFT_PREVIEW_TIMEOUT_MS: '1000' });
  assert.equal((await publish(request, code, spec, 'original')).status, 200);
  const publicPath = '/public-snapshots/' + code + '/run?json=true';
  const before = await request(publicPath);
  const refresh = () => request('/templates/' + code + '/refresh-snapshot?cmdpTableShell=1', {
    method: 'POST', token: 'reader',
    body: { expectedMode: 'personal', expectedSnapshotRevision: before.json.cache.snapshotRevision }
  });
  const open = await refresh();
  assert.equal(open.status, 200);
  const viewId = open.json.tableView.viewId;
  assert.ok(viewId);
  timeOut = true;
  const expired = await refresh();
  assert.equal(delayed, true, 'the timeout happened at the final template recheck');
  assert.equal(expired.status, 504, JSON.stringify(expired.json));
  assert.equal(expired.json.reason, 'snapshot_refresh_timeout');
  assert.equal(expired.json.diagnostics.limits[0].phase, 'commit');
  assert.equal(expired.json.result, undefined);
  assert.equal(expired.json.tableView, undefined);
  const page = await request('/templates/' + code + '/table-page?cmdpTable=' +
    encodeURIComponent(JSON.stringify({ table: 'items', op: 'rows', viewId })), { token: 'reader' });
  assert.equal(page.status, 200);
  assert.equal(page.json.table.rows[0].Code, 'reader');
  assert.deepEqual(await request(publicPath), before);
  assert.equal(redis.commits.length, 1, 'only the initial publication wrote to Redis');
});

test('lookupDisplay in a called report does not personalize or format its raw export', async (t) => {
  const output = { fields: [{ name: 'Code', type: 'string' }], keys: ['Code'] };
  const source = { version: 1, steps: [SELECT], reportExports: [{ ...output, name: 'codes', source: 'items' }],
    result: { tables: [{ name: 'items', columns: ['Code', 'Status'], presentation: { lookupDisplay: { Status: 'fullPath' } } }] } };
  const parent = { version: 1, steps: [{ type: 'callReport', as: 'items', reportCode: 'Source',
    exportName: 'codes', output, bindings: {} }], result: { tables: [TABLE] } };
  const reads = [];
  const origin = await upstream(t, { Source: source, Viewer: parent }, ({ pathname }) => {
    if (pathname.includes('/lookup_types/')) reads.push(pathname);
    if (pathname.endsWith('/classes/Asset')) return { data: { name: 'Asset', active: true, _can_read: true } };
    if (pathname.endsWith('/classes/Asset/cards')) return { data: rows('A') };
  });
  const request = await backend(t, origin, (await redisFixture(t)).origin, { CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: '1' });
  for (const [token, status] of [['editor', 'miss'], ['reader', 'hit']]) {
    const response = await request('/templates/Viewer/run', { token });
    assert.equal(response.status, 200, JSON.stringify(response.json));
    assert.deepEqual(response.json.result.tables[0].rows, [{ Code: 'A' }]);
    assert.equal(response.json.result.trace[0].reportCall.cache, status);
  }
  assert.deepEqual(reads, []);
});

for (const size of [5000, 15000]) test('shared fullPath rechecks two types across workers for ' + size + ' rows', async (t) => {
  const redisUrl = process.env.CMDP_TEST_CALL_REPORT_REDIS_URL || (await redisFixture(t)).origin;
  const cards = Array.from({ length: size }, (_, i) => ({ _id: i + 1, Class: 'Asset', Status: 17, _Status_description: 'Alpha' }));
  const table = { ...PAGED, columns: ['Status'], presentation: { ...PAGED.presentation, lookupDisplay: { Status: 'fullPath' } } };
  const spec = { version: 1, cache: { scopeMode: 'permissionOnly' }, steps: [SELECT], result: { tables: [table] } };
  const catalogs = { Models: { _id: 17, description: 'Alpha', parent_type: 'Types', parent_id: 12 },
    Types: { _id: 12, description: 'Parent' } };
  let lists = 0;
  const reads = [];
  const origin = await upstream(t, { Full: spec, Another: spec }, ({ pathname, searchParams }, token) => {
    if (pathname.endsWith('/Cst_QueryToolConfig/cards')) return { data: [{ _id: 1, Code: ROOT, RootCode: ROOT, Active: true,
      RuntimeConfigJson: JSON.stringify({ executionLimits: { maxPagedRows: 15000, maxSelectionScanRowsMax: 15000,
        maxSelectionScanRowsDefault: 15000 } }) }] };
    if (pathname.endsWith('/classes/Asset')) return { data: { name: 'Asset', active: true, _can_read: true } };
    if (pathname.endsWith('/Asset/attributes')) return { data: [
      { name: 'Status', type: 'lookup', lookupType: 'Models', active: true, _can_read: true }
    ] };
    if (pathname.endsWith('/Asset/cards')) {
      lists++;
      const start = Number(searchParams.get('start'));
      return { data: cards.slice(start, start + Number(searchParams.get('limit'))), total: size };
    }
    const match = /\/lookup_types\/(Models|Types)\/values(?:\/(\d+))?$/.exec(pathname);
    if (!match) return;
    const [, type, id] = match;
    reads.push([type, id]);
    if (type === 'Types' && token === 'limited') return { status: 403 };
    return { data: id ? catalogs[type] : [catalogs[type]] };
  });
  const env = { CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: '1', CMDBDYNAMIC_REDIS_KEY_PREFIX: 'lookup-' + randomUUID() };
  const first = await backend(t, origin, redisUrl, env);
  const second = await backend(t, origin, redisUrl, env);
  const start = performance.now();
  const cold = await togglePage(first, 'templates', 'Full', { limit: 1 }, { token: 'editor' });
  const coldMs = Math.round(performance.now() - start);
  assert.equal(cold.json.pageCache?.status, 'built', JSON.stringify(cold.json));
  assert.equal(cold.json.total, size);
  assert.equal(lists, size / 1000 * 2);
  assert.deepEqual(reads.splice(0), [['Models', undefined], ['Types', undefined]]);
  const coldLists = lists;
  const warmStart = performance.now();
  const warm = await togglePage(second, 'templates', 'Full', { offset: size - 1, limit: 1 }, { token: 'reader' });
  const warmMs = Math.round(performance.now() - warmStart);
  assert.equal(warm.json.pageCache?.status, 'hit', JSON.stringify(warm.json));
  assert.deepEqual(warm.json.table.rows, [{ Status: 'Parent \\ Alpha' }]);
  assert.deepEqual(reads.splice(0), [['Models', '17'], ['Types', '12']]);
  assert.equal(lists, coldLists);
  t.diagnostic(`${size} fullPath: cold ${coldMs} ms/${coldLists} lists, warm ${warmMs} ms/0 lists/2 probes`);
  // A different template misses the finished index but can still hit the shared source.
  const limited = await togglePage(second, 'templates', 'Another', { limit: 1 }, { token: 'limited' });
  assert.equal(limited.json.pageCache?.status, 'bypass');
  assert.equal(limited.json.pageCache.reason, 'lookup_access_unconfirmed');
  assert.deepEqual(limited.json.table.rows, [{ Status: 'Alpha' }]);
  assert.doesNotMatch(JSON.stringify(limited.json), /Parent/);
  assert.ok(reads.some(([type, id]) => type === 'Types' && id === '12'));
});

test('verified LRU eviction between two steps does not invalidate the running report', async (t) => {
  const spec = { version: 1, cache: { ttlSeconds: 60 }, steps: [SELECT, { ...SELECT, as: 'again' },
    { type: 'unionRows', as: 'combined', from: 'items', with: 'again', on: 'Code', distinct: false }],
    result: { tables: [{ ...TABLE, name: 'combined' }] } };
  const redis = await redisFixture(t);
  redis.faults.missPinnedSource = true;
  let lists = 0;
  const origin = await upstream(t, { Repeat: spec }, ({ pathname }) => {
    if (pathname.endsWith('/classes/Asset')) return { data: { name: 'Asset', active: true, _can_read: true } };
    if (pathname.endsWith('/Asset/cards')) {
      lists++;
      return { data: rows('stable'), total: 1 };
    }
  });
  const request = await backend(t, origin, redis.origin, { CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: '1' });
  const run = () => request('/templates/Repeat/run?json=1', { token: 'editor' });
  const cold = await run();
  assert.equal(cold.status, 200, JSON.stringify(cold.json));
  assert.equal(cold.json.cache.status, 'miss');
  assert.deepEqual(cold.json.tables[0].rows.map((row) => row.Code), ['stable', 'stable']);
  assert.equal(redis.sourceEntries.size, 1);
  assert.ok(!redis.sourceEvents.includes('pinned-miss'));
  const initial = lists;
  assert.equal((await run()).json.cache.status, 'hit');
  assert.equal(lists, initial);
});

test('class proof preserves target columns, copied projections and IPv4 results across cache modes', async (t) => {
  const cases = [
    { name: 'Direct', steps: [{ ...SELECT, className: 'Target', from: 'items', as: 'result' }],
      row: { Source_Zone: 'zone' } },
    { name: 'Enriched', steps: [
      { type: 'enrichRows', purpose: 'viewComposer', from: 'items', as: 'enriched',
        columns: [{ path: 'Owner.Description', as: 'Owner.Description', multiMode: 'join', emptyRow: true }] },
      { type: 'expandRelations', from: 'enriched', as: 'result', domain: 'Owns', targetClass: 'Target', direction: 'source' }
    ], row: { 'Source_Owner.Description': 'owner' } },
    { name: 'IPv4', steps: [{ type: 'filterRows', as: 'result', from: 'items',
      filters: [{ column: 'Code', operator: 'ipv4InCidr', value: '192.0.2.0/24' }] }], row: { Code: '192.0.2.1' } }
  ];
  const templates = {};
  const modes = ['permissionOnly', 'visibilityHash', 'disabled'];
  for (const scopeMode of modes) for (const { name, steps, row } of cases) {
    templates[name + scopeMode] = { version: 1, cache: { scopeMode, enabled: scopeMode !== 'disabled' },
      steps: [SELECT, ...steps], result: { tables: [{ name: 'result', columns: Object.keys(row) }] } };
  }
  const asset = { _id: 501, Code: '192.0.2.1', Owner: 42 };
  const target = { _id: 41, Code: 'server', Source_Zone: 'zone' };
  let denied = false;
  const origin = await upstream(t, templates, ({ pathname: path }) => {
    if (path.endsWith('/domains/Owns')) return { data: { name: 'Owns', active: true, source: 'Asset', destination: 'Target', _can_read: true } };
    if (/classes\/(Asset|Target|Hidden)$/.test(path)) return { data: { name: path.split('/').at(-1),
      active: true, prototype: false, _can_read: !denied } };
    if (path.endsWith('/attributes')) {
      const data = ['Code', 'Description'].map((name) => ({ name, type: 'string', active: true, _can_read: true }));
      if (path.endsWith('/Target/attributes')) data.push({ name: 'Source_Zone', type: 'string', active: true, _can_read: true });
      if (path.endsWith('/Asset/attributes')) data.push({ name: 'Owner', type: 'reference', targetClass: 'Hidden', active: true, _can_read: true });
      return { data };
    }
    if (path.endsWith('/Asset/cards')) return { data: [asset] };
    if (path.endsWith('/Asset/cards/501')) return { data: asset };
    if (path.endsWith('/Asset/cards/501/relations')) return { data: [{ _id: 1, _sourceType: 'Asset', _sourceId: 501,
      _destinationType: 'Target', _destinationId: 41, _domain: 'Owns' }] };
    if (path.endsWith('/Hidden/cards/42')) return { data: { _id: 42, Description: 'owner' } };
    if (path.endsWith('/Target/cards')) return { data: [target] };
    if (path.endsWith('/Target/cards/41')) return { data: target };
  });
  const request = await backend(t, origin, null, { CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: '1' });
  for (const mode of modes) for (const { name, row } of cases) {
    const run = (token) => request('/templates/' + name + mode + '/run?json=1', { token });
    for (const [token, status] of [['reader', 'miss'], ['different-reader', 'hit']]) {
      const result = await run(token);
      assert.equal(result.status, 200, name + mode);
      assert.deepEqual(result.json.tables[0].rows, [row]);
      assert.equal(result.json.cache.status, mode === 'disabled' ? 'disabled' : status);
    }
    if (mode === 'disabled') continue;
    denied = true;
    const blocked = await run('different-reader');
    assert.equal(blocked.status, 403);
    assert.equal(blocked.json.tables, undefined);
    denied = false;
  }
});

test('ordinary noCache=1 runs keep the template refresh policy and reread only for the current viewer', async (t) => {
  const spec = { version: 1, cache: { allowManualRefresh: true }, steps: [SELECT], result: { tables: [TABLE] } };
  let reads = 0;
  const mock = await upstream(t, { Report: spec, Locked: { ...spec, cache: { allowManualRefresh: false } } },
    ({ pathname }, token) => {
      if (pathname.endsWith('/classes/Asset')) return token === 'denied' ? { status: 403 }
        : { data: { name: 'Asset', active: true, _can_read: true } };
      if (pathname.endsWith('/Asset/cards')) return { data: rows('row-' + ++reads) };
    });
  const request = await backend(t, mock, null, { CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: '1' });
  const run = (query, code = 'Report', token = 'reader') =>
    request('/templates/' + code + '/run?cmdpTableShell=1' + query, { token });
  const warm = await run('');
  assert.equal(warm.json.cache.status, 'miss');
  for (const [index, status] of ['bypass', 'refresh', 'refresh'].entries()) {
    const response = await run('&noCache=1' + (index ? '&refresh=1' : ''));
    assert.equal(response.status, 200);
    const { cache, result } = response.json;
    assert.equal(cache?.allowManualRefresh, true);
    assert.equal(cache.noCache, true);
    assert.equal(cache.enabled, false);
    assert.equal(cache.status, status);
    assert.equal(cache.resultStatus, 'bypass');
    assert.equal(cache.sourceStatus, 'bypass');
    assert.equal(cache.reason, 'disabled');
    assert.equal(cache.nextRefreshAllowedAt, undefined);
    assert.equal(result.tables[0].rows[0].Code, 'row-' + (index + 2));
  }
  const other = await run('', 'Report', 'different-reader');
  assert.equal(other.json.cache.status, 'hit');
  assert.equal(other.json.cache.noCache, undefined);
  assert.deepEqual(other.json.result.tables, warm.json.result.tables);
  const denied = await run('&noCache=1&refresh=1', 'Report', 'denied');
  assert.equal(denied.status, 403);
  assert.equal(denied.json.result, undefined);
  assert.equal(reads, 4);
  for (const query of ['&noCache=1', '&noCache=1&refresh=1&forceRefresh=1']) {
    const locked = await run(query, 'Locked');
    assert.equal(locked.status, 200);
    assert.equal(locked.json.cache.allowManualRefresh, false);
    assert.equal(locked.json.cache.status, 'bypass');
  }
});

test('ordinary reports honor global result limits on cold and warm reads', async (t) => {
  const spec = { version: 1, cache: { scopeMode: 'permissionOnly' }, steps: [SELECT], result: { tables: [TABLE] } };
  const cacheLimits = { maxEntryMiB: 1, maxSourceMiB: 16, maxEntries: 110, maxDependencies: 500, maxResultMiB: 16 };
  const rows = Array.from({ length: 150 }, (_, i) => ({ _id: i + 1, Code: String(i).padEnd(12500, 'X') }));
  const mock = await upstream(t, { Report: spec }, ({ pathname, searchParams }) => {
    if (pathname.endsWith('/Cst_QueryToolConfig/cards')) return { data: [{ _id: 1, Code: ROOT, Active: true,
      RuntimeConfigJson: JSON.stringify({ cacheLimits }) }] };
    if (pathname.endsWith('/classes/Asset')) return { data: { name: 'Asset', active: true, _can_read: true } };
    if (pathname.endsWith('/Asset/cards')) {
      const start = Number(searchParams.get('start') || 0);
      return { data: rows.slice(start, start + Number(searchParams.get('limit') || rows.length)), total: rows.length };
    }
  });
  const request = await backend(t, mock, null, { CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: '1' });
  const run = async (query) => {
    const response = await request('/templates/Report/run?' + query, { token: 'reader' });
    assert.equal(response.status, 200);
    assert.equal((response.json.result ?? response.json).tables[0].rows.length, rows.length);
    return response.json.cache;
  };
  assert.equal((await run('cmdpTableShell=1')).status, 'miss');
  assert.equal((await run('cmdpTableShell=1')).status, 'hit');
  cacheLimits.maxResultMiB = 1;
  for (const query of ['cmdpTableShell=1', 'json=1', 'json=1']) {
    const cache = await run(query);
    assert.equal(cache.status, 'bypass');
    assert.equal(cache.reason, 'result_too_large');
    assert.equal(cache.resultLimit.limit, 1048576);
    assert.ok(cache.resultLimit.observed > cache.resultLimit.limit);
  }
});

test('a quota revision change during calculation vetoes L2 publication without dropping the live result', async (t) => {
  const redis = await redisFixture(t);
  let cacheRevision = 'first';
  const spec = { version: 1, cache: { scopeMode: 'permissionOnly' }, steps: [SELECT], result: { tables: [TABLE] } };
  const mock = await upstream(t, { Report: spec }, ({ pathname }) => {
    if (pathname.endsWith('/Cst_QueryToolConfig/cards')) return { data: [{ _id: 1, Code: ROOT, Active: true,
      RuntimeConfigJson: JSON.stringify({ cacheRevision }) }] };
    if (pathname.endsWith('/classes/Asset')) return { data: { name: 'Asset', active: true, _can_read: true } };
    if (pathname.endsWith('/Asset/cards')) {
      cacheRevision = 'second';
      redis.values.set('publication-test:cache-policy-revision:' + ROOT, cacheRevision);
      return { data: [{ _id: 1, Code: 'live' }] };
    }
  });
  const request = await backend(t, mock, redis.origin, { CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: '1' });
  const run = async () => (await request('/templates/Report/run?json=1', { token: 'reader' })).json;
  const first = await run();
  assert.deepEqual(first.tables[0].rows, [{ Code: 'live' }]);
  assert.equal(first.cache.reason, 'policy_changed');
  assert.equal([...redis.values.keys()].some((key) => key.includes(':runtime:')), false);
  assert.equal((await run()).cache.status, 'miss');
  assert.equal((await run()).cache.status, 'hit');
});

test('verified quotas: a metadata-only source permits L2 reuse and a smaller result budget takes effect live', async (t) => {
  const redisUrl = process.env.CMDP_TEST_CALL_REPORT_REDIS_URL || (await redisFixture(t)).origin;
  const spec = { version: 1, cache: { ttlSeconds: 60 }, steps: [SELECT], result: { tables: [PAGED] } };
  const cacheLimits = { maxEntryMiB: 1, maxSourceMiB: 16, maxEntries: 110, maxDependencies: 500, maxResultMiB: 16 };
  const rows = Array.from({ length: 600 }, (_, i) => ({ _id: 1 + i, Code: 'item-' + i + 'a'.repeat(1800) }));
  let lists = 0;
  const origin = await upstream(t, { Quotas: spec }, ({ pathname, searchParams }, token) => {
    if (pathname.endsWith('/sessions/current') && token === 'admin') {
      return { data: { username: token, role: 'Admin', rolePrivileges: { admin_classes_modify: true } } };
    }
    if (pathname.endsWith('/Cst_QueryToolConfig/cards')) return { data: [{ _id: 1, Code: ROOT, RootCode: ROOT, Active: true,
      RuntimeConfigJson: JSON.stringify({ cacheLimits }) }] };
    if (pathname.endsWith('/classes/Asset')) return { data: { name: 'Asset', active: true, _can_read: true } };
    if (pathname.endsWith('/Asset/cards')) {
      lists++;
      const start = Number(searchParams.get('start') || 0);
      return { data: rows.slice(start, start + Number(searchParams.get('limit') || rows.length)), total: rows.length };
    }
  });
  const env = { CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: '1', CMDBDYNAMIC_REDIS_KEY_PREFIX: 'test-' + randomUUID() };
  const a = await backend(t, origin, redisUrl, env);
  const b = await backend(t, origin, redisUrl, env);
  let viewId;
  async function page(request, token) {
    const response = await togglePage(request, 'templates', 'Quotas', { limit: 1 }, { token });
    assert.equal(response.status, 200, JSON.stringify(response.json).slice(0, 400));
    assert.equal(response.json.total, rows.length);
    viewId = response.json.viewId;
    return response.json.pageCache;
  }
  const cold = await page(a, 'alice');
  assert.equal(cold.status, 'built', JSON.stringify(cold));
  assert.equal(cold.sourceReason, 'entry_too_large');
  assert.equal(cold.sourceLimit.limit, 1048576);
  assert.ok(cold.sourceLimit.observed > cold.sourceLimit.limit);
  const prior = lists;
  assert.equal((await page(b, 'bob')).status, 'hit');
  assert.equal(lists, prior);
  cacheLimits.maxResultMiB = 1;
  const reduced = await page(b, 'bob');
  assert.equal(reduced.status, 'bypass');
  assert.equal(reduced.reason, 'result_too_large');
  assert.equal(reduced.resultLimit.limit, 1048576);
  assert.ok(reduced.resultLimit.observed > reduced.resultLimit.limit);
  const next = await togglePage(b, 'templates', 'Quotas', { limit: 1, offset: 1, viewId }, { token: 'bob' });
  assert.equal(next.status, 200);
  assert.equal(next.json.pageCache.status, 'view');
  assert.equal(next.json.pageCache.resultStatus, 'bypass');
  assert.equal(next.json.pageCache.reason, reduced.reason);
  assert.deepEqual(next.json.pageCache.resultLimit, reduced.resultLimit);
  assert.equal(next.json.tableCache, undefined);
  assert.equal(next.json.pageCache.sourceStatus, 'not_read');
  assert.equal(next.json.pageCache.sourceReason, 'entry_too_large');
  assert.deepEqual(next.json.pageCache.sourceLimit, reduced.sourceLimit);
  const path = '/config?configScope=cache';
  assert.equal((await a(path, { token: 'alice' })).status, 403);
  const stats = async () => {
    const response = await a(path, { token: 'admin' });
    assert.equal(response.status, 200);
    assert.equal(response.json.cacheStats?.hour?.minutes, 60);
    return response.json.cacheStats.hour;
  };
  let hour = await stats();
  if (process.env.CMDP_TEST_CALL_REPORT_REDIS_URL) {
    // The result counters are best effort and don't hold up the report response.
    for (let i = 0; i < 10 && hour.resultMisses < 2; i++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      hour = await stats();
    }
    assert.equal(hour.templates.length, 1);
    const [row] = hour.templates;
    assert.equal(row.templateCode, 'Quotas');
    assert.equal(row.runs, 3);
    assert.equal(row.hits, 1);
    assert.equal(hour.rebuilds, 2);
    assert.ok(row.bytes > reduced.resultLimit.observed);
    assert.equal(hour.failures.result_too_large, 1);
    assert.ok(hour.failures.entry_too_large > 0);
    assert.equal(row.writeFailures, hour.writeFailures);
    assert.doesNotMatch(JSON.stringify(hour), /item-|alice|bob/);
  }
});

for (const size of [5000, 15000]) test('verified runtime shares a full ' + size + '-row index across workers', async (t) => {
  const redisUrl = process.env.CMDP_TEST_CALL_REPORT_REDIS_URL || (await redisFixture(t)).origin;
  const records = Array.from({ length: size }, (_, i) => ({ _id: i + 1, Code: 'item-' + (i + 1) }));
  const spec = { version: 1, cache: { ttlSeconds: 60 }, steps: [SELECT], result: { tables: [PAGED] } };
  let lists = 0;
  let deny = false;
  const origin = await upstream(t, { Paged: spec, Other: spec }, (url, token) => {
    const path = url.pathname;
    if (path.endsWith('/sessions/current')) return { data: { username: token, role: 'role-' + token } };
    if (path.endsWith('/Cst_QueryToolConfig/cards')) return { data: [{ _id: 1, Code: ROOT, RootCode: ROOT, Active: true,
      RuntimeConfigJson: JSON.stringify({ executionLimits: { maxPagedRows: 15000, maxSelectionScanRowsMax: 15000,
        maxSelectionScanRowsDefault: 15000 } }) }] };
    if (path.endsWith('/classes/Asset')) return { data: { name: 'Asset', active: true, _can_read: !deny } };
    if (path.endsWith('/Asset/cards')) {
      lists++;
      const start = Number(url.searchParams.get('start') || 0);
      return { data: records.slice(start, start + Number(url.searchParams.get('limit') || size)), total: size };
    }
  });
  const env = { CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: undefined, CMDBDYNAMIC_REDIS_KEY_PREFIX: 'test-' + randomUUID() };
  const workers = [await backend(t, origin, redisUrl, env), await backend(t, origin, redisUrl, env)];
  const page = (i, code = 'Paged', args = {}) => togglePage(workers[i % 2], 'templates', code,
    { offset: i, limit: 10, ...args }, { token: 'viewer-' + i });
  const started = performance.now();
  const batch = await Promise.all(Array.from({ length: 10 }, (_, i) => page(i)));
  const coldMs = Math.round(performance.now() - started);
  for (const [i, response] of batch.entries()) {
    assert.equal(response.status, 200, JSON.stringify(response.json).slice(0, 600));
    assert.equal(response.json.total, size);
    assert.equal(response.json.table.rows[0].Code, records[i].Code);
    assert.equal(response.json.pageCache.scope, 'endpoint');
  }
  assert.equal(batch.filter(({ json }) => json.pageCache.status === 'built').length, 1, JSON.stringify(batch[0].json.pageCache));
  assert.equal(new Set(batch.map(({ json }) => json.viewId)).size, 10);
  const coldLists = lists;
  assert.equal(coldLists, 2 * size / 1000, 'one full scan and its consistency check, not one per viewer');
  const repeatedAt = performance.now();
  const repeated = await Promise.all(Array.from({ length: 10 }, (_, i) => page(i)));
  const repeatedMs = Math.round(performance.now() - repeatedAt);
  for (const [i, response] of repeated.entries()) {
    assert.equal(response.status, 200);
    assert.equal(response.json.pageCache.status, 'hit');
    assert.deepEqual(response.json.table.rows, batch[i].json.table.rows);
  }
  assert.equal(lists, coldLists, 'access checks must not issue card-list reads');
  const warmAt = performance.now();
  const warm = await page(11, 'Paged', { sort: 'Code', search: 'item-1', offset: 0 });
  assert.equal(warm.json.pageCache.status, 'hit');
  assert.equal(warm.json.pageCache.rows, size);
  assert.equal(warm.json.pageCache.sourceStatus, 'not_read');
  assert.equal(warm.json.pageCache.dependencies.classes, 1);
  assert.ok(warm.json.pageCache.bytes > size);
  assert.equal(warm.json.manifest, undefined);
  const warmMs = Math.round(performance.now() - warmAt);
  const other = await page(12, 'Other');
  assert.equal(other.json.pageCache.status, 'built');
  assert.equal(other.json.pageCache.sourceStatus, 'hit');
  assert.equal(lists, coldLists);
  assert.ok(Date.parse(other.json.tableCache.expiresAt) <= Date.parse(warm.json.tableCache.expiresAt));
  t.diagnostic(`${size} synthetic cards: ten cold viewers ${coldMs} ms/${coldLists} lists, ten warm viewers ${repeatedMs} ms/0 lists, warm viewer ${warmMs} ms/0 lists`);
  const mismatch = await page(2, 'Paged', { viewId: batch[0].json.viewId });
  assert.equal(mismatch.status, 409);
  assert.equal(mismatch.json.recoverable, undefined);
  const missing = await page(2, 'Paged', { viewId: randomUUID() });
  assert.equal(missing.status, 409);
  assert.equal(missing.json.recoverable, true);
  const cleared = await workers[1]('/templates/Paged/cache/clear', { method: 'POST', token: 'editor',
    body: { expectedSpecHash: specHash(spec) } });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.json));
  const stale = await page(0, 'Paged', { viewId: batch[0].json.viewId });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.table, undefined);
  deny = true;
  const forbidden = await page(14);
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.json.table, undefined);
});

test('verified runtime refresh isolates parameters and invalidates dependent results across templates', async (t) => {
  const redisUrl = process.env.CMDP_TEST_CALL_REPORT_REDIS_URL || (await redisFixture(t)).origin;
  const spec = { version: 1, cache: { ttlSeconds: 60 }, params: { card: { type: 'integer', default: 1 } },
    steps: [{ ...SELECT, filters: [{ path: '_id', op: 'equals', valueParam: 'card' }] }], result: { tables: [TABLE] } };
  const lists = [];
  let version = 'old';
  const origin = await upstream(t, { Main: spec, Neighbor: spec }, (url) => {
    if (url.pathname.endsWith('/classes/Asset')) return { data: { name: 'Asset', active: true, _can_read: true } };
    if (url.pathname.endsWith('/Asset/cards')) {
      const id = Number(JSON.parse(url.searchParams.get('filter')).attribute.simple.value[0]);
      lists.push(id);
      return { data: [{ _id: id, Code: version + id }] };
    }
  });
  const request = await backend(t, origin, redisUrl, { CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: undefined,
    CMDBDYNAMIC_REDIS_KEY_PREFIX: 'test-' + randomUUID() });
  const run = async (name, card, extra = '') => {
    const response = await request('/templates/' + name + '/run?json=1' + (card ? '&card=' + card : '') + extra, { token: 'editor' });
    assert.equal(response.status, 200, JSON.stringify(response.json));
    return response.json;
  };
  const first = await run('Main');
  assert.equal(first.cache.status, 'miss');
  assert.equal(first.cache.refreshAllowed, true);
  assert.equal(first.cache.manifest, undefined);
  assert.equal((await run('Main', 1)).cache.status, 'hit');
  assert.equal((await run('Main', 2)).cache.status, 'miss');
  assert.equal((await run('Neighbor', 1)).cache.sourceStatus, 'hit');
  version = 'new';
  const refresh = await request('/templates/Main/run', { method: 'POST', token: 'editor',
    body: { params: { card: 1 }, forceRefresh: true } });
  assert.equal(refresh.status, 200, JSON.stringify(refresh.json));
  assert.equal(refresh.json.result.tables[0].rows[0].Code, 'new1');
  assert.equal((await run('Main')).cache.status, 'hit');
  const neighbor = await run('Neighbor', 1);
  assert.equal(neighbor.tables[0].rows[0].Code, 'new1');
  assert.equal(neighbor.cache.sourceStatus, 'hit');
  assert.equal((await run('Main', 2)).cache.status, 'hit');
  assert.equal((await run('Main', 2)).tables[0].rows[0].Code, 'old2');
  assert.deepEqual(lists, [1, 2, 1]);
  const clear = await request('/templates/Main/cache/clear', { method: 'POST', token: 'editor', body: { expectedSpecHash: specHash(spec) } });
  assert.equal(clear.status, 200, JSON.stringify(clear.json));
  assert.equal((await run('Main', 2)).tables[0].rows[0].Code, 'new2');
  assert.equal((await run('Neighbor', 1)).cache.status, 'hit');
  assert.deepEqual(lists, [1, 2, 1, 2]);
});

test('verified access budget exhaustion is not a permission change', async (t) => {
  const spec = { version: 1, steps: [SELECT], result: { tables: [TABLE] } };
  const origin = await upstream(t, { Checked: spec }, (url) => {
    if (url.pathname.endsWith('/Cst_QueryToolConfig/cards')) return { data: [{ _id: 1, Code: ROOT, RootCode: ROOT, Active: true,
      RuntimeConfigJson: JSON.stringify({ executionLimits: { maxRestCallsDefault: 6, maxRestCallsMax: 6 } }) }] };
    if (url.pathname.endsWith('/classes/Asset')) return { data: { name: 'Asset', active: true, _can_read: true } };
    if (url.pathname.endsWith('/Asset/cards')) return { data: rows('current') };
  });
  const request = await backend(t, origin, null, { CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: '1' });
  const result = await request('/templates/Checked/run?json=1&maxRestCalls=6', { token: 'reader' });
  assert.equal(result.status, 422, JSON.stringify(result.json).slice(0, 500));
  const limit = result.json.diagnostics.limits[0];
  assert.equal(limit.phase, 'access');
  assert.equal(limit.limitName, 'maxRestCalls');
  assert.equal(limit.effectiveLimit, 6);
  assert.equal(limit.observed, 6);
  assert.equal(Object.values(limit.restCallsByOperation).reduce((a, b) => a + b), 6);
});

test('permissionOnly shares results, pages and source cards for an active field without _can_read until access changes', async (t) => {
  const redis = await redisFixture(t);
  const spec = { version: 1, cache: { scopeMode: 'permissionOnly' }, steps: [SELECT], result: { tables: [TABLE] } };
  const asset = { name: 'Asset', active: true, _can_read: true };
  const code = { name: 'Code', type: 'string', active: true };
  let marker = 'cached-code';
  const { request, reads } = await sourceReadFixture(t, {
    redis, env: { CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: '1' },
    templates: { Checked: spec, Paged: { ...spec, result: { tables: [PAGED] } } },
    cards: () => [{ _id: 1, Code: marker }],
    readExtra({ pathname }) {
      if (pathname.endsWith('/classes/Asset')) return { data: asset };
      if (pathname.endsWith('/Asset/attributes')) return { data: [code] };
    }
  });
  const run = (token) => request('/templates/Checked/run?json=1', { token });
  const page = (token) => togglePage(request, 'templates', 'Paged', {}, { token });
  const expected = [{ Code: marker }];
  const first = await run('reader');
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.equal(first.json.cache.status, 'miss');
  assert.deepEqual(first.json.tables[0].rows, expected);
  const coldReads = reads.length;
  assert.ok(coldReads > 0);
  marker = 'fresh-code';
  const hit = await run('different-reader');
  assert.equal(hit.status, 200, JSON.stringify(hit.json));
  assert.equal(hit.json.cache.status, 'hit');
  assert.deepEqual(hit.json.tables[0].rows, expected);

  // A different template builds its index from L2, not from the cached report.
  const built = await page('different-reader');
  assert.equal(built.status, 200, JSON.stringify(built.json));
  assert.equal(built.json.pageCache.status, 'built');
  assert.equal(built.json.pageCache.sourceStatus, 'hit');
  assert.deepEqual(built.json.table.rows, expected);
  const warm = await page('reader');
  assert.equal(warm.status, 200, JSON.stringify(warm.json));
  assert.equal(warm.json.pageCache.status, 'hit');
  assert.deepEqual(warm.json.table.rows, expected);
  assert.equal(reads.length, coldReads, 'shared results and L2 must not reread cards');

  for (const [item, key] of [[code, '_can_read'], [code, 'active'], [asset, '_can_read']]) {
    const previous = item[key];
    item[key] = false;
    for (const read of [run, page]) {
      const denied = await read('different-reader');
      assert.equal(denied.status, 403, `${read.name} with ${item.name}.${key}=false: ${JSON.stringify(denied.json)}`);
      assert.equal(denied.json.tables, undefined);
      assert.equal(denied.json.table, undefined);
    }
    item[key] = previous;
  }
  assert.equal(reads.length, coldReads);
  delete asset._can_read;
  const unconfirmed = await run('different-reader');
  assert.equal(unconfirmed.status, 200, JSON.stringify(unconfirmed.json));
  assert.equal(unconfirmed.json.cache.status, 'bypass');
  assert.deepEqual(unconfirmed.json.tables[0].rows, [{ Code: marker }]);
  const unconfirmedPage = await page('different-reader');
  assert.equal(unconfirmedPage.status, 200, JSON.stringify(unconfirmedPage.json));
  assert.equal(unconfirmedPage.json.pageCache.status, 'bypass');
  assert.deepEqual(unconfirmedPage.json.table.rows, [{ Code: marker }]);
});

const missingCodeReadIssue = {
  mode: 'visibilityHash', kind: 'attribute', className: 'Asset', field: 'Code', issue: 'missing_read'
};

test('visibilityHash cannot reuse another reader without a field read flag and private refresh tolerates absent metadata totals', async (t) => {
  const spec = { version: 1, cache: { scopeMode: 'visibilityHash' }, steps: [SELECT], result: { tables: [TABLE] } };
  const redis = await redisFixture(t);
  const origin = await upstream(t, { Checked: spec, Personal: { ...spec, cache: { scopeMode: 'privateUser' } } }, (url, token) => {
    if (url.pathname.endsWith('/classes/Asset')) return { data: { name: 'Asset', active: true, _can_read: token !== 'denied' } };
    if (url.pathname.endsWith('/Asset/attributes')) return {
      data: [{ name: 'Code', type: 'string', active: true, ...(token === 'unknown' ? {} : { _can_read: true }) }],
      total: token === 'private' ? null : 1
    };
    if (url.pathname.endsWith('/Asset/cards')) return { data: rows(token) };
  });
  const request = await backend(t, origin, redis.origin, { CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: '1' });
  const run = (name, token) => request('/templates/' + name + '/run?json=1', { token });
  assert.equal((await run('Checked', 'first')).json.cache.status, 'miss');
  const unproved = await run('Checked', 'unknown');
  assert.equal(unproved.status, 200, JSON.stringify(unproved.json));
  assert.equal(unproved.json.cache.status, 'bypass');
  assert.equal(unproved.json.cache.resultStatus, 'bypass');
  assert.equal(unproved.json.cache.reason, 'metadata_permission_unconfirmed');
  assert.deepEqual(unproved.json.cache.accessIssue, missingCodeReadIssue);
  assert.equal(unproved.json.tables[0].rows[0].Code, 'unknown');
  const fresh = await request('/templates/Personal/run', { token: 'private', method: 'POST', body: { refresh: true } });
  assert.equal(fresh.status, 200, JSON.stringify(fresh.json));
  assert.equal(fresh.json.result.tables[0].rows[0].Code, 'private');
  assert.equal(fresh.json.cache.allowManualRefresh, true);
  assert.equal(fresh.json.cache.status, 'refresh');
  assert.equal(fresh.json.cache.resultStatus, 'bypass');
  assert.equal((await run('Personal', 'denied')).status, 403);
});

test('paged refresh expires session-only views even when metadata prevents result caching', async (t) => {
  const redis = await redisFixture(t);
  const spec = { version: 1, cache: { scopeMode: 'visibilityHash' }, steps: [SELECT], result: { tables: [PAGED] } };
  let marker = 'old';
  const origin = await upstream(t, { Paged: spec }, (url) => {
    if (url.pathname.endsWith('/classes/Asset')) return { data: { name: 'Asset', active: true, _can_read: true } };
    if (url.pathname.endsWith('/Asset/attributes')) return { data: [{ name: 'Code', type: 'string', active: true }], total: 1 };
    if (url.pathname.endsWith('/Asset/cards')) return { data: rows(marker) };
  });
  const request = await backend(t, origin, redis.origin, { CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: '1' });
  const page = (viewId) => togglePage(request, 'templates', 'Paged', { viewId }, { token: 'editor' });
  const first = await page();
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.equal(first.json.pageCache.status, 'bypass');
  assert.equal(first.json.pageCache.reason, 'metadata_permission_unconfirmed');
  assert.deepEqual(first.json.pageCache.accessIssue, missingCodeReadIssue);
  assert.ok(first.json.viewId);
  assert.equal((await page(first.json.viewId)).json.pageCache.status, 'view');
  marker = 'new';
  const fresh = await request('/templates/Paged/run?cmdpTableShell=1', {
    token: 'editor', method: 'POST', body: { forceRefresh: true }
  });
  assert.equal(fresh.status, 200, JSON.stringify(fresh.json));
  assert.equal((await page(first.json.viewId)).status, 409);
  assert.equal((await page()).json.table.rows[0].Code, 'new');
  assert.ok(![...redis.values.keys()].some((key) => key.includes(':runtime:')));
});

test('verified result cannot be published by a worker which lost the page lease', async (t) => {
  const redis = await redisFixture(t);
  const spec = { version: 1, steps: [SELECT], result: { tables: [TABLE] } };
  let lease;
  const origin = await upstream(t, { Checked: spec }, (url) => {
    if (url.pathname.endsWith('/classes/Asset')) return { data: { name: 'Asset', active: true, _can_read: true } };
    if (url.pathname.endsWith('/Asset/cards')) {
      lease = [...redis.values.keys()].find((key) => key.includes(':report-page:v1:lease:'));
      if (lease) redis.values.set(lease, 'next-worker');
      return { data: rows('current') };
    }
  });
  const request = await backend(t, origin, redis.origin, { CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: '1' });
  const result = await request('/templates/Checked/run?json=1', { token: 'editor' });
  assert.equal(result.status, 200, JSON.stringify(result.json));
  assert.ok(lease);
  assert.equal(redis.values.get(lease), 'next-worker');
  assert.equal(result.json.cache.resultStatus, 'bypass');
  assert.ok(![...redis.values.keys()].some((key) => key.includes(':runtime:')));
});

test('verified refresh cannot acknowledge an unconfirmed source fence', async (t) => {
  const spec = { version: 1, steps: [SELECT], result: { tables: [TABLE] } };
  const redis = await redisFixture(t);
  const origin = await upstream(t, { Checked: spec }, (url) => {
    if (url.pathname.endsWith('/classes/Asset')) return { data: { name: 'Asset', active: true, _can_read: true } };
    if (url.pathname.endsWith('/Asset/cards')) return { data: rows('current') };
  });
  const request = await backend(t, origin, redis.origin, { CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: '1' });
  assert.equal((await request('/templates/Checked/run?json=1', { token: 'editor' })).json.cache.status, 'miss');
  redis.faults.sourceUnavailable = true;
  const failed = await request('/templates/Checked/run', { method: 'POST', token: 'editor', body: { forceRefresh: true } });
  assert.equal(failed.status, 503, JSON.stringify(failed.json));
  assert.equal(failed.json.diagnostics.runtimeStorage.phase, 'source_cache');
  assert.equal(failed.json.reason, 'runtime_cache_unavailable');
  assert.equal(failed.json.result, undefined);
});

test('class access cache rechecks metadata without reading cards on a warm hit', async (t) => {
  const spec = { version: 1, cache: { scopeMode: 'permissionOnly' },
    steps: [SELECT], result: { tables: [TABLE] } };
  const redis = await redisFixture(t);
  const reads = [];
  let denied = false;
  let revokedProbes = 0;
  let marker = 'before-policy';
  const mock = await upstream(t, { ClassProof: spec, RevokedBuild: spec }, (url, token) => {
    if (url.pathname.endsWith('/classes/Asset')) {
      return (denied && token === 'second') || (token === 'revoked' && ++revokedProbes > 1) ? { status: 403 }
        : { data: { name: 'Asset', active: true, _can_read: true, prototype: false } };
    }
    if (url.pathname.endsWith('/classes/Asset/cards')) {
      reads.push(token);
      return { data: rows(marker) };
    }
  });
  const request = await backend(t, mock, redis.origin, { CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: '1' });
  const otherBackend = await backend(t, mock, redis.origin, { CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: '1' });
  const legacy = await backend(t, mock, redis.origin, { CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: '0' });
  const run = (token) => request('/templates/ClassProof/run?json=true', { token });
  const previous = await legacy('/templates/ClassProof/run?json=true', { token: 'first' });
  assert.equal(previous.status, 200, JSON.stringify(previous.json));
  assert.equal(previous.json.cache.status, 'miss');
  marker = 'after-policy';
  reads.length = 0;
  const first = await run('first');
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.equal(first.json.cache.status, 'miss');
  assert.notEqual(first.json.cache.key, previous.json.cache.key);
  assert.notDeepEqual(first.json.tables, previous.json.tables);
  const second = await otherBackend('/templates/ClassProof/run?json=true', { token: 'second' });
  assert.equal(second.status, 200, JSON.stringify(second.json));
  assert.equal(second.json.cache.status, 'hit');
  assert.equal(second.json.cache.backend, 'redis');
  assert.deepEqual(second.json.tables, first.json.tables);
  assert.ok(reads.length > 0);
  assert.ok(reads.every((token) => token === 'first'), 'warm hit must not read reports cards');
  const count = reads.length;
  denied = true;
  const forbidden = await run('second');
  assert.equal(forbidden.status, 403, JSON.stringify(forbidden.json));
  assert.equal(forbidden.json.tables, undefined);
  assert.equal(reads.length, count);
  const revokedBuild = await request('/templates/RevokedBuild/run?json=true', { token: 'revoked' });
  assert.equal(revokedBuild.status, 403, JSON.stringify(revokedBuild.json));
  assert.equal(revokedBuild.json.tables, undefined);
  const rebuilt = await otherBackend('/templates/RevokedBuild/run?json=true', { token: 'first' });
  assert.equal(rebuilt.status, 200, JSON.stringify(rebuilt.json));
  assert.equal(rebuilt.json.cache.status, 'miss', 'the revoked result must not reach Redis');
});

test('class access skips shared results when the current tenant is unconfirmed', async (t) => {
  const spec = { version: 1, cache: { scopeMode: 'permissionOnly' }, steps: [SELECT], result: { tables: [TABLE] } };
  const redis = await redisFixture(t);
  const mock = await upstream(t, { TenantCache: spec }, (url, token) => {
    if (url.pathname.endsWith('/sessions/current')) return { data: {
      username: token, role: 'Reader', availableTenants: ['one', 'two'],
      ...(token.startsWith('confirmed-') ? { currentTenant: 'one' } : {})
    } };
    if (url.pathname.endsWith('/classes/Asset')) return { data: { name: 'Asset', active: true, _can_read: true } };
    if (url.pathname.endsWith('/Asset/cards')) return { data: [{ _id: 1, Code: token }] };
  });
  const request = await backend(t, mock, redis.origin, { CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: '1' });
  const run = (token) => request('/templates/TenantCache/run?json=true', { token });
  for (const token of ['unknown-one', 'unknown-two']) {
    const result = await run(token);
    assert.equal(result.status, 200, JSON.stringify(result.json));
    assert.equal(result.json.cache.status, 'bypass');
    assert.equal(result.json.cache.reason, 'active_tenant_unconfirmed');
    assert.deepEqual(result.json.tables[0].rows, [{ Code: token }]);
  }
  assert.equal((await run('confirmed-a')).json.cache.status, 'miss');
  assert.equal((await run('confirmed-b')).json.cache.status, 'hit');
});

test('class access checks prefixed selections before reading cards', async (t) => {
  const target = { type: 'selectCards', className: 'Target', as: 'targets', from: SELECT.as };
  const modes = ['permissionOnly', 'privateUser'];
  const templates = {};
  for (const scopeMode of modes) {
    const report = (steps, columns = ['Code']) => ({ version: 1, cache: { scopeMode },
      steps: [SELECT, ...steps], result: { tables: [{ name: steps.at(-1).as, columns }] } });
    templates['Denied_' + scopeMode] = report([{ ...target, sourcePrefix: 'Source.', filters: [{ path: 'Area', op: 'exists' }] }]);
    templates['Ambiguous_' + scopeMode] = report([{ ...target, sourcePrefix: 'Asset_' },
      { type: 'filterRows', as: 'filtered', from: target.as,
        filters: [{ column: 'Code', matchCondition: true, operator: 'contains', value: 'B' }] }], ['Code', 'Asset_Zone']);
    templates['Id_' + scopeMode] = report([{ ...target, sourcePrefix: 'I', filters: [{ path: 'Id', op: 'equals', value: 2 }] }]);
  }
  const reads = [];
  const mock = await upstream(t, templates, ({ pathname }) => {
    const match = /\/classes\/(Asset|Target)(?:\/(attributes|cards))?$/.exec(pathname);
    if (!match) return;
    const [, name, kind] = match;
    if (!kind) return { data: { name, active: true, _can_read: true } };
    if (kind === 'attributes') {
      const fields = name === 'Asset' ? ['Code', 'Zone'] : ['Code', 'Area', 'Asset_Zone'];
      return { data: fields.map((field) => ({ name: field, type: 'string', active: true, _can_read: field !== 'Area' })) };
    }
    reads.push(name);
    return { data: [name === 'Asset' ? { _id: 1, Code: 'A', Zone: 'North' } : { _id: 2, Code: 'B', Asset_Zone: 'South' }] };
  });
  const request = await backend(t, mock, null, { CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: '1' });
  const run = (code) => request('/templates/' + code + '/run?json=true', { token: 'reader' });
  for (const mode of modes) {
    const denied = await run('Denied_' + mode);
    assert.equal(denied.status, 403, JSON.stringify(denied.json));
    const ambiguous = await run('Ambiguous_' + mode);
    assert.equal(ambiguous.status, 422, JSON.stringify(ambiguous.json));
    assert.equal(ambiguous.json.reason, 'report_class_access_unconfirmed');
  }
  assert.deepEqual(reads, []);
  for (const mode of modes) {
    const allowed = await run('Id_' + mode);
    assert.equal(allowed.status, 200, JSON.stringify(allowed.json));
    assert.deepEqual(allowed.json.tables[0].rows, [{ Code: 'B' }]);
  }
});

test('class access field cache never serves a full result for a limited field set', async (t) => {
  const both = { ...TABLE, columns: ['Code', 'Description'] };
  const spec = { version: 1, cache: { scopeMode: 'visibilityHash' }, steps: [SELECT], result: { tables: [both] } };
  const guarded = { ...spec, steps: [{ ...SELECT, filters: [{ path: 'Description', op: 'equals', value: 'Restricted' }] }] };
  const permissionOnly = { ...spec, cache: { scopeMode: 'permissionOnly' } };
  const independent = { ...spec, steps: [SELECT, { ...guarded.steps[0], as: 'restricted' }],
    result: { tables: [TABLE, { ...both, name: 'restricted' }] } };
  const reads = [];
  const mock = await upstream(t, { FieldProof: spec, Guarded: guarded, FullOnly: permissionOnly,
    Independent: independent }, (url, token) => {
    if (url.pathname.endsWith('/classes/Asset')) {
      return { data: { name: 'Asset', active: true, _can_read: true, prototype: false } };
    }
    if (url.pathname.endsWith('/classes/Asset/attributes')) return { data: [
      { name: 'Code', active: true, type: 'string', _can_read: true },
      { name: 'Description', active: true, type: 'string', _can_read: token === 'full' }
    ] };
    if (url.pathname.endsWith('/classes/Asset/cards')) {
      reads.push(token);
      // A producer may unexpectedly receive the field in the raw upstream record.
      return { data: [{ _id: 1, Code: 'public', Description: 'restricted-field-value' }] };
    }
  });
  const request = await backend(t, mock, null, { CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: '1' });
  const run = (token, code = 'FieldProof') => request('/templates/' + code + '/run?json=true', { token });
  const restricted = await run('restricted-first');
  assert.equal(restricted.status, 200, JSON.stringify(restricted.json));
  assert.deepEqual(restricted.json.reportAccess, { partial: true });
  assert.deepEqual(restricted.json.tables[0].rows, [{ Code: 'public' }]);
  assert.doesNotMatch(JSON.stringify(restricted.json), /restricted-field-value/);
  const allowed = await run('full');
  assert.equal(allowed.status, 200, JSON.stringify(allowed.json));
  assert.notEqual(allowed.json.cache.key, restricted.json.cache.key);
  assert.equal(allowed.json.tables[0].rows[0].Description, 'restricted-field-value');
  const count = reads.length;
  const same = await run('restricted-second');
  assert.equal(same.status, 200, JSON.stringify(same.json));
  assert.equal(same.json.cache.status, 'hit');
  assert.equal(same.json.cache.key, restricted.json.cache.key);
  assert.deepEqual(same.json.tables[0].rows, restricted.json.tables[0].rows);
  for (const code of ['Guarded', 'FullOnly']) {
    const forbidden = await run('restricted-first', code);
    assert.equal(forbidden.status, 403, JSON.stringify(forbidden.json));
    assert.equal(forbidden.json.tables, undefined);
  }
  assert.equal(reads.length, count);
  const available = await run('restricted-first', 'Independent');
  assert.equal(available.status, 200, JSON.stringify(available.json));
  assert.deepEqual(available.json.reportAccess, { unavailableBlocks: 1 });
  assert.deepEqual(available.json.tables.map(({ name, rows }) => [name, rows]), [['items', [{ Code: 'public' }]]]);
  assert.doesNotMatch(JSON.stringify(available.json), /restricted-field-value/);
});

test('Viewer context is opaque and binds the actual account and inputs, independent of cache and parameter order', async t => {
  const spec = { version: 1, steps: [SELECT], result: { tables: [PAGED] } };
  const mock = await upstream(t, { Paged: spec }, () => undefined);
  const request = await backend(t, mock);
  async function context(token, params) {
    const response = await fetch(request.origin + '/cmdbuild/custom-api/templates/Paged/run?' + params,
      { headers: { cookie: 'CMDBuild-Authorization=' + token } });
    assert.equal(response.status, 200, await response.text());
    return response.headers.get('x-cmdp-viewer-context');
  }
  const params = 'cmdpTableShell=1&region=North&selected=1';
  const first = await context('reader', params);
  assert.match(first, /^[a-f0-9]{64}$/);
  assert.equal(await context('reader', 'selected=1&region=North&noCache=1&cmdpTableShell=1'), first);
  assert.notEqual(await context('reader', params.replace('North', 'South')), first);
  assert.notEqual(await context('other', params), first);
});

test('Viewer direct URL opens a paged relation report independently of caching and keeps the reason for a bypass', async (t) => {
  const relation = { type: 'expandRelations', as: 'related', from: 'items', domain: 'Owns', targetClass: 'Target',
    direction: 'source', sourceClassColumn: 'Class', sourceIdColumn: '_id', sourceClass: 'Asset', perCardLimit: 100 };
  const table = { ...PAGED, name: 'related', columns: ['Code', 'SourceId'] };
  const spec = { version: 1, cache: { scopeMode: 'permissionOnly' }, steps: [SELECT, relation], result: { tables: [table] } };
  const templates = { Paged: spec, Disabled: { ...spec, cache: { ...spec.cache, enabled: false } },
    Unverified: { ...spec, steps: [SELECT, { ...relation, unknownOption: 'not-for-logs' }] } };
  let currentCode = 'server';
  let reads = 0;
  const mock = await upstream(t, templates, (url) => {
    const path = url.pathname;
    if (path.endsWith('/domains/Owns')) return { data: { name: 'Owns', active: true, source: 'Asset', destination: 'Target', _can_read: true } };
    if (/\/classes\/(Asset|Target)$/.test(path)) return { data: { name: path.split('/').at(-1), active: true, _can_read: true } };
    if (path.endsWith('/Asset/cards')) return { data: [{ _id: 501, Code: 'asset' }] };
    if (path.endsWith('/Asset/cards/501/relations')) {
      reads++;
      return { data: [{ _id: 1, _sourceType: 'Asset', _sourceId: 501, _destinationType: 'Target', _destinationId: 41, _domain: 'Owns' }] };
    }
    if (path.endsWith('/Target/cards/41')) return { data: { _id: 41, Code: currentCode } };
  });
  const request = await backend(t, mock, null, { CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: '1', CMDP_LOG_LEVEL: 'info' });
  async function open(code, token, bypass = '', refresh = false) {
    const html = await request('/cmdbuild/dynamicpages/ui/run/' + code + '?input=private-string', { token });
    assert.equal(html.status, 200);
    assert.match(html.html, /"openRoute":"session"/);
    assert.match(html.html, /"publicRuntime":false/);
    const openId = /"openId":"([0-9a-f-]{36})"/.exec(html.html)[1];
    const options = { token, headers: { 'x-cmdp-open-id': openId } };
    const run = await request('/templates/' + code + '/run?cmdpTableShell=1' + bypass + (refresh ? '&refresh=1' : ''), options);
    assert.equal(run.json.tableView?.kind, 'dynamic', JSON.stringify(run.json));
    if (refresh) {
      assert.equal(run.json.cache.status, 'refresh');
      assert.equal(run.json.cache.resultStatus, 'bypass');
    }
    const query = { table: 'related', op: 'rows', offset: 0, limit: 50 };
    const path = '/templates/' + code + '/table-page?cmdpTable=' + encodeURIComponent(JSON.stringify(query));
    const page = await request(path + bypass, options);
    assert.equal(page.status, 200, JSON.stringify(page.json));
    assert.deepEqual(page.json.table.rows, [{ Code: refresh ? 'new' : 'server', SourceId: '501' }]);
    return page.json.pageCache;
  }
  const cold = await open('Paged', 'reader');
  assert.equal(cold.status, 'built', JSON.stringify(cold));
  const count = reads;
  assert.ok(count > 0);
  assert.equal((await open('Paged', 'different-reader')).status, 'hit');
  assert.equal(reads, count);
  assert.equal((await open('Paged', 'reader', '&noCache=1')).reason, 'disabled');
  currentCode = 'new';
  const beforeRefresh = reads;
  assert.equal((await open('Paged', 'reader', '&noCache=1', true)).reason, 'disabled');
  assert.ok(reads > beforeRefresh);
  assert.equal((await open('Paged', 'reader')).status, 'hit');
  currentCode = 'server';
  assert.equal((await open('Disabled', 'reader')).reason, 'disabled');
  const bypass = await open('Unverified', 'reader');
  assert.equal(bypass.reason, 'unsupported_plan');
  assert.deepEqual(bypass.accessIssue, { mode: 'permissionOnly', kind: 'plan', issue: 'unknown_setting',
    stepAlias: 'related', stepIndex: 1, stepType: 'expandRelations', setting: 'unknownOption', domain: 'Owns' });
  const logs = request.logs('http.request.finish').filter((entry) => entry.reportOpenId);
  assert.ok(logs.some((entry) => entry.path.endsWith('/table-page')));
  assert.doesNotMatch(JSON.stringify(logs), /private-string|not-for-logs|cmdpTable=/);
});

test('class access relation cache rechecks the domain and related class before serving', async (t) => {
  const spec = { version: 1, cache: { scopeMode: 'permissionOnly' },
    steps: [SELECT, { type: 'expandRelations', as: 'related', from: 'items', domain: 'Owns',
      targetClass: 'Target', direction: 'source' }],
    result: { tables: [{ name: 'related', columns: ['Code', 'SourceId'] }] } };
  const collision = { ...spec, steps: [SELECT, { ...spec.steps[1], sourcePrefix: 'S' }] };
  const reads = [];
  let denied = '';
  const mock = await upstream(t, { DomainProof: spec, RelationCollision: collision }, (url, token) => {
    const path = url.pathname;
    if (path.endsWith('/domains/Owns')) return denied === 'domain' ? { status: 403 } : {
      data: { name: 'Owns', active: true, source: 'Asset', destination: 'Target', _can_read: true }
    };
    if (path.endsWith('/classes/Asset') || path.endsWith('/classes/Target')) {
      const name = path.split('/').at(-1);
      return denied === 'target' && name === 'Target' ? { status: 403 }
        : { data: { name, active: true, prototype: false, _can_read: true } };
    }
    if (path.endsWith('/Asset/cards')) {
      reads.push([token, 'cards']);
      return { data: [{ _id: 501, Code: 'asset', ...(token === 'collision' ? { ourceId: 'unexpected' } : {}) }] };
    }
    if (path.endsWith('/Asset/cards/501/relations')) {
      reads.push([token, 'relations']);
      return { data: [{ _id: 1, _sourceType: 'Asset', _sourceId: 501,
        _destinationType: 'Target', _destinationId: 41, _domain: 'Owns' }] };
    }
    if (path.endsWith('/Target/cards/41')) {
      reads.push([token, 'related']);
      return { data: { _id: 41, Code: 'target' } };
    }
  });
  const request = await backend(t, mock, null, { CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: '1' });
  const run = (token) => request('/templates/DomainProof/run?json=true', { token });
  const first = await run('first');
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.deepEqual(first.json.tables[0].rows, [{ Code: 'target', SourceId: '501' }]);
  assert.ok(reads.some(([, kind]) => kind === 'relations'));
  const count = reads.length;
  const second = await run('second');
  assert.equal(second.status, 200, JSON.stringify(second.json));
  assert.equal(second.json.cache.status, 'hit');
  assert.deepEqual(second.json.tables, first.json.tables);
  for (const decision of ['domain', 'target']) {
    denied = decision;
    const result = await run('second');
    assert.equal(result.status, 403, JSON.stringify(result.json));
    assert.equal(result.json.tables, undefined);
  }
  assert.equal(reads.length, count);
  denied = '';
  const ordinary = await backend(t, mock, null, { CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: '0' });
  const conflicted = await ordinary('/templates/RelationCollision/run?json=1&noCache=1', { token: 'collision' });
  assert.equal(conflicted.status, 422, JSON.stringify(conflicted.json));
  assert.equal(conflicted.json.reason, 'report_relation_field_conflict');
  assert.equal(conflicted.json.tables, undefined);
});

test('permissionOnly domain sample gates warm results and sources with the current session', async (t) => {
  const redis = await redisFixture(t);
  const table = { name: 'related', columns: ['Code'] };
  const spec = { version: 1, cache: { scopeMode: 'permissionOnly' },
    steps: [SELECT, { type: 'expandRelations', as: 'related', from: 'items', domain: 'Owns',
      targetClass: 'Target', direction: 'inverse', fetchRelated: false }], result: { tables: [table] } };
  const domain = { name: 'Owns', active: true, source: 'Target', destination: 'Asset' };
  const relation = { _id: 812345671, _domain: 'Owns', _sourceType: 'Asset', _sourceId: 812345672,
    _destinationType: 'Target', _destinationId: 812345673, _direction: 'inverse' };
  const detail = { _id: relation._id, _domain: 'Owns', _sourceType: 'Target', _sourceId: relation._destinationId,
    _destinationType: 'Asset', _destinationId: relation._sourceId };
  const probes = [];
  const lists = [];
  let probe = { data: detail };
  let marker = 'shared';
  const { request, reads } = await sourceReadFixture(t, {
    redis, env: { CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: '1', CMDP_LOG_LEVEL: 'debug', CMDP_DIAGNOSTIC_MODE: 'Verbose' },
    templates: { Sampled: spec, SamplePage: { ...spec, result: { tables: [{ ...table, presentation: PAGED.presentation }] } } },
    cards: () => [{ _id: relation._sourceId, Code: 'driver' }],
    readExtra({ pathname }, token) {
      if (token === 'other-tenant' && pathname.endsWith('/sessions/current')) {
        return { data: { username: token, tenant: 'another' } };
      }
      const name = pathname.split('/').at(-1);
      if (['Asset', 'Target'].includes(name)) return { data: { name, active: true, _can_read: true } };
      if (pathname.endsWith('/domains/Owns')) return { data: domain };
      if (pathname.endsWith('/Asset/cards/' + relation._sourceId + '/relations')) {
        lists.push(token);
        return { data: [{ ...relation, _id: 99, _domain: 'Other' }, { ...relation, _destinationCode: marker }] };
      }
      if (pathname.endsWith('/domains/Owns/relations/' + relation._id)) {
        probes.push(token);
        return probe;
      }
    }
  });
  const run = (token) => request('/templates/Sampled/run?json=1', { token });
  const page = (token) => togglePage(request, 'templates', 'SamplePage', { table: 'related' }, { token });
  const first = await run('reader');
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.equal(first.json.cache.status, 'bypass');
  assert.equal(first.json.cache.accessIssue.issue, 'domain_sample_missing');
  assert.deepEqual(first.json.tables[0].rows, [{ Code: 'shared' }]);
  assert.deepEqual(probes, []);
  assert.deepEqual(lists, ['reader']);
  assert.equal(redis.sourceEntries.size, 0);

  const built = await run('reader');
  assert.equal(built.status, 200, JSON.stringify(built.json));
  assert.equal(built.json.cache.status, 'miss');
  assert.equal(probes.at(-1), 'reader');
  const fullReads = reads.length;
  marker = 'fresh';
  const hit = await run('different-reader');
  assert.equal(hit.json.cache?.status, 'hit', JSON.stringify(hit.json));
  assert.equal(probes.at(-1), 'different-reader');
  assert.deepEqual(hit.json.tables[0].rows, [{ Code: 'shared' }]);
  const index = await page('reader');
  assert.equal(index.json.pageCache?.sourceStatus, 'hit', JSON.stringify(index.json));
  assert.equal(probes.at(-1), 'reader');
  assert.equal((await page('different-reader')).json.pageCache.status, 'hit');
  assert.equal(probes.at(-1), 'different-reader');
  assert.deepEqual(lists, ['reader', 'reader']);
  assert.equal(reads.length, fullReads);

  const events = redis.sourceEvents.length;
  for (probe of [{ status: 403 }, { data: { ...detail, permissions: { _can_read: false } } }]) {
    const denied = await page('blocked');
    assert.equal(denied.status, 403, JSON.stringify(denied.json));
    assert.equal(denied.json.table, undefined);
    assert.equal(probes.at(-1), 'blocked');
  }
  domain._can_read = false;
  const before = probes.length;
  assert.equal((await run('reader')).status, 403);
  assert.equal(probes.length, before, 'explicit metadata denial needs no sample');
  assert.equal(lists.length, 2);
  delete domain._can_read;
  const isolated = await run('other-tenant');
  assert.equal(isolated.json.cache?.accessIssue?.issue, 'domain_sample_missing', JSON.stringify(isolated.json));
  assert.equal(probes.length, before, 'an unrelated tenant must not even probe this relation');
  for (probe of [{ status: 404 }, { data: { ...detail, _domain: 'Other' } }, { data: { ...detail, _id: 2 } },
    { data: { ...detail, _domain: 'Other', domain: 'Owns' } },
    { data: { ...detail, _sourceId: 9 } }, { data: { ...detail, _destinationType: 'Other' } },
    { data: { ...detail, permissions: 'invalid' } }, { success: false, data: detail }]) {
    const fresh = await page('different-reader');
    assert.equal(fresh.status, 200, JSON.stringify(fresh.json));
    assert.equal(fresh.json.pageCache.status, 'bypass');
    assert.equal(fresh.json.pageCache.accessIssue.issue, 'domain_sample_unconfirmed');
    assert.deepEqual(fresh.json.table.rows, [{ Code: 'fresh' }]);
  }
  assert.equal(redis.sourceEvents.length, events);
  assert.ok(request.logs('diagnostic.cmdbuild.request.finish').some(({ path }) => path?.endsWith('/relations/[REDACTED]')));
  assert.ok(request.logs('diagnostic.report.domain_access').some((event) => event.domainChecks === 1 &&
    event.domainConfirmed === 1 && event.domainCheckMs >= 0 && event.confirmedDomains?.[0] === 'Owns'));
  for (const id of [relation._id, relation._sourceId, relation._destinationId]) assert.equal(request.logged(String(id)), false);
});

test('permissionOnly domain samples require a real selected relation for every domain', async (t) => {
  const columns = ['{Owns:Target}.Code', '{Uses:Target}.Code'];
  const spec = { version: 1, cache: { scopeMode: 'permissionOnly' }, steps: [{ ...SELECT, columns }],
    result: { tables: [{ ...PAGED, columns }] } };
  const relation = { _sourceType: 'Asset', _sourceId: 501, _destinationType: 'Target', _direction: 'direct' };
  const links = [{ ...relation, _id: 1, _domain: 'Owns', _destinationId: 41 }];
  const probes = [];
  let lists = 0;
  const { request } = await sourceReadFixture(t, {
    redis: await redisFixture(t), env: { CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: '1', CMDP_DIAGNOSTIC_MODE: 'Basic' },
    templates: { Both: spec }, cards: () => [{ _id: 501, Code: 'driver' }],
    readExtra({ pathname }) {
      const name = pathname.split('/').at(-1);
      if (['Asset', 'Target'].includes(name)) return { data: { name, active: true, _can_read: true } };
      if (['Owns', 'Uses'].includes(name)) return { data: { name, active: true, source: 'Asset', destination: 'Target' } };
      if (pathname.endsWith('/Asset/cards/501/relations')) {
        lists++;
        return { data: links };
      }
      const link = links.find((item) => pathname.endsWith('/domains/' + item._domain + '/relations/' + item._id));
      if (link) {
        probes.push(link._domain);
        return { data: link };
      }
      if (pathname.endsWith('/Target/cards/41')) return { data: { _id: 41, Code: 'owned' } };
      if (pathname.endsWith('/Target/cards/42')) return { data: { _id: 42, Code: 'used' } };
    }
  });
  const page = async (status) => {
    const result = await togglePage(request, 'templates', 'Both', {}, { token: 'reader' });
    assert.equal(result.status, 200, JSON.stringify(result.json));
    assert.equal(result.json.pageCache.status, status, JSON.stringify(result.json.pageCache));
    return result.json.table.rows;
  };
  await page('bypass');
  assert.deepEqual(probes, []);
  assert.equal(lists, 1);
  await page('bypass');
  assert.deepEqual(probes, ['Owns']);
  links.push({ ...relation, _id: 2, _domain: 'Uses', _destinationId: 42 });
  await page('bypass');
  assert.equal(lists, 3);
  await page('built');
  probes.length = 0;
  assert.deepEqual(await page('hit'), [{ '{Owns:Target}.Code': 'owned', '{Uses:Target}.Code': 'used' }]);
  assert.deepEqual(new Set(probes), new Set(['Owns', 'Uses']));
  assert.equal(lists, 4, 'two paths share the same cold read, warm results need no list');
  const events = request.logs('diagnostic.report.domain_access');
  assert.ok(events.some((event) => event.domainChecks === 2 && event.domainConfirmed === 2));
  assert.doesNotMatch(JSON.stringify(events), /domainCheckMs|confirmedDomains|Owns|Uses/);
  assert.ok(request.logs('diagnostic.cmdbuild.request.finish').some(({ path }) =>
    path?.endsWith('/domains/[REDACTED]/relations/[REDACTED]')));
});

test('permissionOnly caches two expandRelations branches on one domain and rechecks a disabled subclass', async (t) => {
  const expand = { type: 'expandRelations', from: 'rules', domain: 'AppliesTo', direction: 'direct',
    purpose: 'objectMatching', distinct: true };
  const match = { type: 'matchRows', with: 'addresses', rightPrefix: 'Address_', purpose: 'objectMatching' };
  const columns = ['SourceCode', 'RelatedClass', 'Code', 'Address_Code'];
  const spec = {
    version: 1, publish: { mode: 'dynamicUser' }, cache: { scopeMode: 'permissionOnly' },
    params: { prefix: { type: 'string', required: true }, rule: { type: 'string', required: true } },
    steps: [
      { type: 'selectCards', as: 'addresses', className: 'Address', columns: ['Code'],
        filters: [{ path: 'Code', op: 'matches', regexExpression: '^${param.prefix}' }] },
      { type: 'selectCards', as: 'rules', className: 'Rule',
        filters: [{ path: 'Code', op: 'equals', valueExpression: '${param.rule}' }] },
      { ...expand, as: 'hosts', targetClass: 'Host' },
      { ...match, as: 'exact', from: 'hosts', rules: [{ leftColumn: 'Code', operator: 'equals', rightColumn: 'Code' }] },
      { ...expand, as: 'networks', targetClass: 'Network' },
      { ...match, as: 'contained', from: 'networks',
        rules: [{ leftColumn: 'Code', operator: 'ipv4CidrContains', rightColumn: 'Code' }] },
      { type: 'unionRows', as: 'combined', from: 'exact', with: 'contained', on: ['Address_Code'], distinct: true },
      { type: 'enrichRows', as: 'items', from: 'combined', purpose: 'viewComposer',
        columns: columns.map((path) => ({ path, as: path })) }
    ],
    result: { tables: [{ ...PAGED, columns }] }
  };
  const classes = [
    { name: 'Address' }, { name: 'Rule' }, { name: 'Endpoint', prototype: true },
    { name: 'Host', parent: 'Endpoint' }, { name: 'Network', parent: 'Endpoint' }
  ].map((entry) => ({ active: true, _can_read: true, prototype: false, ...entry }));
  const domain = { name: 'AppliesTo', active: true, _can_read: true, source: 'Rule', destination: 'Endpoint',
    destinations: ['Host', 'Network', 'RetiredEndpoint'], disabledDestinationDescendants: ['RetiredEndpoint'] };
  const relation = { _sourceType: 'Rule', _sourceId: 501, _domain: 'AppliesTo', _direction: 'direct' };
  const data = {
    'Address/cards': rows('192.0.2.7', '198.51.100.8', '192.0.2.9'),
    'Rule/cards': [{ _id: 501, Code: 'published' }],
    'Rule/cards/501/relations': [
      { ...relation, _id: 1, _destinationType: 'Host', _destinationId: 41 },
      { ...relation, _id: 2, _destinationType: 'Network', _destinationId: 42 },
      { ...relation, _id: 3, _domain: 'Other', _destinationType: 'Host', _destinationId: 43 }
    ],
    'Host/cards/41': { _id: 41, Code: '192.0.2.7' },
    'Network/cards/42': { _id: 42, Code: '198.51.100.0/24' }
  };
  const reads = [];
  const mock = await upstream(t, { AddressRules: spec }, ({ pathname }) => {
    if (pathname.endsWith('/classes')) return { data: classes };
    if (pathname.endsWith('/domains/AppliesTo')) return { data: domain };
    const path = pathname.split('/classes/')[1];
    const entry = classes.find(({ name }) => name === path);
    if (entry) return { data: entry };
    if (path && classes.some(({ name }) => path.startsWith(name + '/cards'))) {
      reads.push(path);
      return Object.hasOwn(data, path) ? { data: data[path] } : { status: 404 };
    }
  });
  const redis = await redisFixture(t);
  const request = await backend(t, mock, redis.origin, { CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: '1' });
  const params = { prefix: '1', rule: 'published' };
  const shell = await request('/templates/AddressRules/run?' + new URLSearchParams({ ...params, cmdpTableShell: '1' }),
    { token: 'reader' });
  assert.equal(shell.status, 200, JSON.stringify(shell.json));
  assert.equal(shell.json.result.tables[0].presentation.largeTable.mode, 'all');
  const page = (token, prefix = params.prefix) => request('/templates/AddressRules/table-page?' + new URLSearchParams({
    ...params, prefix, cmdpTable: JSON.stringify({ table: 'items', op: 'rows' })
  }), { token });
  const expected = [
    { SourceCode: 'published', RelatedClass: 'Host', Code: '192.0.2.7', Address_Code: '192.0.2.7' },
    { SourceCode: 'published', RelatedClass: 'Network', Code: '198.51.100.0/24', Address_Code: '198.51.100.8' }
  ];
  const built = await page('reader');
  assert.equal(built.status, 200, JSON.stringify(built.json));
  assert.equal(built.json.pageCache.status, 'built', JSON.stringify(built.json.pageCache));
  assert.deepEqual(built.json.table.rows, expected);
  assert.deepEqual(new Set(reads), new Set(Object.keys(data)));
  assert.equal(reads.filter((path) => path.endsWith('/relations')).length, 1, 'one complete read for both branches');
  const coldReads = reads.length;
  const hit = await page('different-reader');
  assert.equal(hit.status, 200, JSON.stringify(hit.json));
  assert.equal(hit.json.pageCache.status, 'hit');
  assert.equal(hit.json.pageCache.sourceStatus, 'not_read');
  assert.deepEqual(hit.json.table.rows, expected);
  assert.equal(reads.length, coldReads);

  const filtered = await page('different-reader', '198');
  assert.equal(filtered.status, 200, JSON.stringify(filtered.json));
  assert.equal(filtered.json.pageCache.status, 'built');
  assert.deepEqual(filtered.json.table.rows, [expected[1]]);
  assert.equal(filtered.json.pageCache.sourceStatus, 'hit', JSON.stringify(filtered.json.pageCache));
  assert.equal(reads.length, coldReads, 'changing the address filter must reuse cached relations and cards');

  domain.disabledDestinationDescendants.push('Network');
  const denied = await page('different-reader');
  assert.equal(denied.status, 422, JSON.stringify(denied.json));
  assert.equal(denied.json.reason, 'report_class_access_unconfirmed');
  const issue = denied.json.diagnostics?.classAccess?.accessIssue;
  assert.equal(issue?.issue, 'domain_endpoint_disabled', JSON.stringify(denied.json));
  assert.equal(issue.domain, 'AppliesTo');
  assert.equal(issue.stepAlias, 'networks');
  assert.equal(issue.targetClass, 'Network');
  assert.equal(denied.json.table, undefined);
  assert.equal(denied.json.viewId, undefined);
  assert.equal(reads.length, coldReads, 'the disabled branch must fail before reading any report data');
});

async function relationProjectionFixture(t, scopeMode, { classes, domain, relations, steps, drivers = { Asset: 501 } }) {
  const catalog = classes.map((entry) => ({ active: true, _can_read: true, prototype: false, ...entry }));
  const templates = Object.fromEntries(Object.entries(steps).map(([code, step]) => [code, {
    version: 1, cache: scopeMode === 'disabled' ? { enabled: false } : { scopeMode },
    steps: [SELECT, { type: 'expandRelations', as: 'related', from: 'items', domain: domain.name,
      direction: 'direct', fetchRelated: false, ...step }],
    result: { tables: [{ ...PAGED, name: 'related', columns: ['RelatedClass', 'Code'] }] }
  }]));
  let relationReads = 0;
  const origin = await upstream(t, templates, ({ pathname, searchParams }) => {
    if (pathname.endsWith('/classes')) return { data: catalog };
    const entry = catalog.find(({ name }) => pathname.endsWith('/classes/' + name));
    if (entry) return { data: entry };
    if (pathname.endsWith('/domains/' + domain.name)) return { data: { active: true, _can_read: true, ...domain } };
    for (const [name, id] of Object.entries(drivers)) {
      if (pathname.endsWith('/' + name + '/cards')) return { data: [{ _id: id, Code: 'source', _type: name }] };
      if (pathname.endsWith('/' + name + '/cards/' + id + '/relations')) {
        relationReads++;
        if (typeof relations === 'function') return relations(searchParams);
        return { data: relations.filter((row) => row._sourceId === id || row._destinationId === id) };
      }
    }
  });
  const redis = sharedSourceTestRedisUrl ? { origin: sharedSourceTestRedisUrl,
    env: { CMDBDYNAMIC_REDIS_KEY_PREFIX: 'relation-source-test-' + randomUUID() } } : await redisFixture(t);
  const request = await backend(t, origin, redis.origin, { CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: '1', ...redis.env });
  const page = (code, query = {}, token = 'reader') => togglePage(request, 'templates', code, { table: 'related', ...query }, { token });
  const checkRows = async (code, expected) => {
    const beforeFirst = relationReads;
    const first = await page(code);
    const beforeRepeat = relationReads;
    const repeat = await page(code);
    const disabled = scopeMode === 'disabled';
    const statuses = disabled ? ['bypass', 'bypass'] : ['built', 'hit'];
    assert.deepEqual([first, repeat].map(({ status, json }) => ({
      status, cache: json.pageCache?.status, total: json.total, rows: json.table?.rows
    })), statuses.map((cache) => ({ status: 200, cache, total: expected.length, rows: expected })));
    const coldReads = beforeRepeat - beforeFirst;
    if (disabled) assert.ok(coldReads > 0 && coldReads <= Object.keys(drivers).length);
    assert.equal(relationReads - beforeRepeat, disabled ? coldReads : 0);
  };
  return { page, checkRows, request };
}

test('relation sources prove the end before sharing results and keep the preparation reason on a view', async (t) => {
  const relation = { _sourceType: 'Asset', _sourceId: 501, _destinationType: 'Site', _domain: 'At',
    _direction: 'direct', _id: 1, _destinationId: 41, _destinationCode: 'office' };
  const plan = {
    classes: [{ name: 'Asset' }, { name: 'Site' }], domain: { name: 'At', source: 'Asset', destination: 'Site' },
    steps: { Sites: { targetClass: 'Site', label: 'Office sites' } }
  };
  for (const mode of ['permissionOnly', 'visibilityHash', 'privateUser']) await t.test(mode, async (t) => {
    const offsets = [];
    const { page } = await relationProjectionFixture(t, mode, { ...plan, relations: (query) => {
      const start = Number(query.get('start'));
      offsets.push(start);
      return { data: start ? [] : [relation], total: null };
    } });
    const cold = await page('Sites');
    assert.equal(cold.json.pageCache?.status, 'built', JSON.stringify(cold.json));
    assert.deepEqual(cold.json.table.rows, [{ RelatedClass: 'Site', Code: 'office' }]);
    const warm = await page('Sites', {}, mode === 'privateUser' ? 'reader' : 'different-reader');
    assert.equal(warm.json.pageCache.status, 'hit');
    assert.deepEqual(offsets, [0, 1]);
  });
  await t.test('unidentified domain prevents reuse, without hiding the known rows', async (t) => {
    const { page } = await relationProjectionFixture(t, 'permissionOnly', { ...plan,
      relations: [relation, { _id: 2, _sourceId: 501 }] });
    const cold = await page('Sites');
    const cache = cold.json.pageCache;
    assert.equal(cache?.reason, 'incomplete_source', JSON.stringify(cold.json));
    assert.equal(cache.sourceDetail.issue, 'invalid_relation');
    assert.equal(cache.sourceDetail.domain, 'At');
    assert.equal(cache.sourceDetail.stepLabel, 'Office sites');
    assert.equal(cache.sourceDetail.received, 2);
    assert.equal(cache.sourceDetail.matched, 1);
    assert.equal(cold.json.table.rows.length, 1);
    assert.ok(cold.json.viewId);
    const next = await page('Sites', { viewId: cold.json.viewId });
    assert.equal(next.json.pageCache.status, 'view');
    assert.equal(next.json.pageCache.resultStatus, 'bypass');
    assert.equal(next.json.pageCache.sourceStatus, 'not_read');
    assert.deepEqual(next.json.pageCache.sourceDetail, cache.sourceDetail);
    assert.equal((await page('Sites')).json.pageCache.status, 'bypass');
  });
  for (const mode of ['disabled', 'permissionOnly']) await t.test('same paged data without a total: ' + mode, async (t) => {
    const rows = [relation, { ...relation, _id: 2, _destinationId: 42, _destinationCode: 'branch' }];
    const offsets = [];
    const { page, request } = await relationProjectionFixture(t, mode, { ...plan, relations: (query) => {
      const start = Number(query.get('start'));
      offsets.push(start);
      return { data: rows.slice(start, start + 1), total: null };
    } });
    const result = await page('Sites');
    assert.equal(result.status, 200, JSON.stringify(result.json));
    assert.deepEqual(result.json.table.rows.map((row) => row.Code), ['office', 'branch']);
    assert.deepEqual(offsets.slice(0, 3), [0, 1, 2]);
    assert.equal(result.json.pageCache.status, mode === 'disabled' ? 'bypass' : 'built');
    if (mode === 'permissionOnly') {
      const before = offsets.length;
      const query = encodeURIComponent(JSON.stringify({ table: 'related', op: 'rows' }));
      const direct = await request('/templates/Sites/table-page?noCache=1&cmdpTable=' + query, { token: 'reader' });
      assert.equal(direct.json.pageCache?.reason, 'disabled', JSON.stringify(direct.json));
      assert.deepEqual(direct.json.table.rows, result.json.table.rows);
      assert.deepEqual(offsets.slice(before, before + 3), [0, 1, 2]);
      const after = offsets.length;
      assert.equal((await page('Sites')).json.pageCache.status, 'hit');
      assert.equal(offsets.length, after);
    }
  });
  for (const change of ['shift', 'conflicting-total']) await t.test('no mixed table on ' + change, async (t) => {
    let reads = 0;
    const { page } = await relationProjectionFixture(t, 'permissionOnly', { ...plan, relations: (query) => {
      const start = Number(query.get('start'));
      const index = start + Number(++reads > 1 && change === 'shift');
      return { data: [{ ...relation, _id: index + 1, _destinationId: index + 41, _destinationCode: 'site' + index }],
        total: change === 'conflicting-total' && reads === 2 ? 1 : 2 };
    } });
    const first = await page('Sites');
    assert.equal(first.status, 422, JSON.stringify(first.json));
    assert.equal(first.json.diagnostics.limits[0].reason, 'completeness_unconfirmed');
    assert.equal(first.json.viewId, undefined);
    const stable = await page('Sites');
    assert.equal(stable.json.pageCache?.status, 'built', JSON.stringify(stable.json));
    assert.equal((await page('Sites')).json.pageCache.status, 'hit');
  });
});

test('expandRelations rebuilds a superclass selection without a newly disabled subclass', async (t) => {
  for (const mode of ['disabled', 'privateUser', 'permissionOnly', 'visibilityHash']) await t.test(mode, async (t) => {
    const domain = { name: 'At', source: 'Asset', destination: 'Site', destinations: ['Host', 'Net'],
      disabledDestinationDescendants: [] };
    const relation = { _sourceType: 'Asset', _sourceId: 501, _domain: 'At', _direction: 'direct' };
    const { page, checkRows } = await relationProjectionFixture(t, mode, {
      classes: [{ name: 'Asset' }, { name: 'Site', prototype: true },
        { name: 'Host', parent: 'Site' }, { name: 'Net', parent: 'Site' }],
      domain, steps: { AllSites: { targetClass: 'Site' }, OnlyNet: { targetClass: 'Net' } },
      relations: [
        { ...relation, _id: 1, _destinationType: 'Host', _destinationId: 41, _destinationCode: 'host-41' },
        { ...relation, _id: 2, _destinationType: 'Net', _destinationId: 42, _destinationCode: 'net-42' }
      ]
    });
    const host = { RelatedClass: 'Host', Code: 'host-41' };
    await checkRows('AllSites', [host, { RelatedClass: 'Net', Code: 'net-42' }]);
    // Existing links remain in the complete card response when the domain changes.
    domain.disabledDestinationDescendants.push('Net');
    if (mode === 'permissionOnly') {
      const denied = await page('OnlyNet');
      assert.equal(denied.status, 422, JSON.stringify(denied.json));
      assert.equal(denied.json.reason, 'report_class_access_unconfirmed');
      assert.equal(denied.json.diagnostics?.classAccess?.accessIssue?.issue, 'domain_endpoint_disabled');
      assert.equal(denied.json.table, undefined);
    }
    await checkRows('AllSites', [host]);
  });
});

test('expandRelations rejects only unreadable links selected by the domain and direction', async (t) => {
  const relation = { _sourceType: 'Asset', _sourceId: 501, _destinationType: 'Asset', _domain: 'Links', _direction: 'direct' };
  const outgoing = { ...relation, _id: 1, _destinationId: 41, _destinationCode: 'outgoing' };
  const expected = [{ RelatedClass: 'Asset', Code: 'outgoing' }];
  const plan = {
    classes: [{ name: 'Asset' }], domain: { name: 'Links', source: 'Asset', destination: 'Asset' },
    steps: { Outgoing: { targetClass: 'Asset' }, Incoming: { targetClass: 'Asset', direction: 'inverse' } }
  };
  for (const mode of ['disabled', 'privateUser', 'permissionOnly', 'visibilityHash']) await t.test(mode, async (t) => {
    const { page, checkRows } = await relationProjectionFixture(t, mode, {
      ...plan, relations: [outgoing, { ...relation, _id: 2, _destinationId: 42, _direction: 'inverse', _can_read: false }]
    });
    await t.test('direct ignores a denied inverse link', () => checkRows('Outgoing', expected));
    await t.test('inverse still rejects the selected link after a direct read', async () => {
      const denied = await page('Incoming');
      assert.equal(denied.status, 403, JSON.stringify(denied.json));
      assert.equal(denied.json.reason, 'data_access_denied');
      assert.equal(denied.json.table, undefined);
      assert.equal(denied.json.viewId, undefined);
    });
  });
  await t.test('privateUser ignores a denied direct link in another domain', async (t) => {
    const { checkRows } = await relationProjectionFixture(t, 'privateUser', {
      ...plan, relations: [outgoing, { ...relation, _id: 3, _destinationId: 43, _domain: 'Other', _can_read: false }]
    });
    await checkRows('Outgoing', expected);
  });
});

test('relation execution: polymorphic sources agree with and without a verified cache', async (t) => {
  const classes = [{ name: 'Asset', prototype: true }, { name: 'Printer', parent: 'Asset' },
    { name: 'Laptop', parent: 'Asset' }, { name: 'Site' }];
  const domain = { name: 'At', source: 'Asset', destination: 'Site', sources: ['Printer', 'Laptop'] };
  const printer = { _id: 1, _domain: 'At', _sourceType: 'Printer', _sourceId: 501,
    _destinationType: 'Site', _destinationId: 41, _destinationCode: 'north' };
  const laptop = { ...printer, _id: 2, _sourceType: 'Laptop', _sourceId: 502,
    _destinationId: 42, _destinationCode: 'south', _direction: 'direct' };
  const cases = [
    ...[true, false].map((readable) => ({
      name: 'excluded source with a ' + (readable ? 'readable' : 'denied') + ' link and a root target',
      domain: { ...domain, disabledSourceDescendants: ['Printer'] },
      relations: [{ ...printer, _direction: 'direct', _can_read: readable }, laptop], code: 'south'
    })),
    {
      name: 'both infers inverse from ancestry without a direction flag',
      domain: { name: 'At', source: 'Site', destination: 'Asset', destinations: ['Printer', 'Laptop'] },
      direction: 'both', relations: [printer], code: 'north'
    },
    {
      name: 'a parent endpoint with the same card ID anchors the concrete source',
      relations: [{ ...printer, _sourceType: 'Asset', _direction: 'direct' }], code: 'north'
    },
    {
      name: 'unambiguous domain and class names resolve to their catalog spelling',
      relations: [{ ...printer, _domain: 'at', _sourceType: 'printer', _destinationType: 'site', _direction: 'direct' }],
      code: 'north'
    }
  ];
  for (const scenario of cases) await t.test(scenario.name, async (t) => {
    for (const mode of ['disabled', 'permissionOnly']) await t.test(mode, async (t) => {
      const { checkRows } = await relationProjectionFixture(t, mode, {
        classes, drivers: { Printer: 501, Laptop: 502 }, domain: scenario.domain || domain,
        relations: scenario.relations,
        steps: { Sites: { targetClass: 'Site', direction: scenario.direction || 'direct' } }
      });
      await checkRows('Sites', [{ RelatedClass: 'Site', Code: scenario.code }]);
    });
  });
});

test('relation execution: declared branches survive filtering and skip excluded path drivers', async (t) => {
  for (const mode of ['disabled', 'permissionOnly']) await t.test(mode, async (t) => {
    const classes = [{ name: 'Asset', prototype: true }, { name: 'Printer', parent: 'Asset' },
      { name: 'Laptop', parent: 'Asset' }, { name: 'Site' }].map((entry) => ({ active: true, _can_read: true, ...entry }));
    const domain = { name: 'At', active: true, _can_read: true, source: 'Asset', destination: 'Site',
      disabledSourceDescendants: ['Printer'] };
    const path = '{At:Site}.Code';
    const filter = { type: 'filterRows', from: 'items', as: 'filtered', filters: [{ column: 'Code', value: 'printer' }] };
    const expand = { type: 'expandRelations', as: 'related', from: 'filtered', domain: 'At',
      direction: 'direct', targetClass: 'Site', fetchRelated: false };
    const spec = (steps, columns = ['Code']) => ({
      version: 1, cache: mode === 'disabled' ? { enabled: false } : { scopeMode: mode }, steps,
      result: { tables: [{ ...PAGED, name: steps.at(-1).as, columns }] }
    });
    const templates = {
      Filtered: spec([SELECT, filter, expand]),
      Retained: spec([SELECT, filter,
        { type: 'differenceRows', as: 'other', from: 'items', with: 'filtered', on: ['Code'] },
        { type: 'intersectRows', as: 'common', from: 'filtered', with: 'items', on: ['Code'] },
        { type: 'differenceRows', as: 'remaining', from: 'common', with: 'other', on: ['Code'] },
        { type: 'semiJoinRows', as: 'matched', from: 'remaining', with: 'items',
          rules: [{ leftColumn: 'Code', rightColumn: 'Code', operator: 'equals' }] },
        { type: 'enrichRows', as: 'view', from: 'matched', purpose: 'viewComposer', columns: [{ path: 'Code', as: 'Code' }] },
        { ...expand, from: 'view' }]),
      Paths: spec([{ ...SELECT, columns: [path] }], ['Code', path]),
      PathFilter: spec([{ ...SELECT, filters: [{ path, op: 'equals', value: 'south' }] }]),
      ExcludedPath: spec([{ ...SELECT, className: 'Printer', columns: [path] }], [path]),
      ExcludedNested: spec([{ ...SELECT, columns: ['Owner.' + path] }], ['Owner.' + path]),
      ExcludedBranch: spec([{ ...SELECT, className: 'Printer' },
        { ...filter, filters: [{ column: 'Code', value: 'no-match' }] }, expand])
    };
    const reads = [];
    const origin = await upstream(t, templates, ({ pathname }) => {
      if (pathname.endsWith('/classes')) return { data: classes };
      const key = pathname.split('/classes/')[1];
      const entry = classes.find(({ name }) => name === key);
      if (entry) return { data: entry };
      if (pathname.endsWith('/domains/At')) return { data: domain };
      if (key === 'Printer/attributes' || key === 'Laptop/attributes') return { data: [
        ...['Code', 'Description'].map((name) => ({ name, type: 'string', active: true, _can_read: true })),
        { name: 'Owner', type: 'reference', targetClass: 'Printer', active: true, _can_read: true }
      ] };
      if (key === 'Printer/cards/501') return { data: { _id: 501, Code: 'printer' } };
      if (key === 'Site/cards/41') return { data: { _id: 41, Code: 'south' } };
      for (const [name, id] of [['Printer', 501], ['Laptop', 502]]) {
        if (key === name + '/cards') return { data: [{ _id: id, _type: name, Code: name.toLowerCase(), Owner: 501 }] };
        if (key === name + '/cards/' + id + '/relations') {
          reads.push(name);
          // Printer exceeds the per-card limit, Laptop fits exactly.
          return { total: name === 'Printer' ? 2 : 1, data: [{ _id: id + 1, _domain: 'At', _direction: 'direct',
            _sourceType: name, _sourceId: id, _destinationType: 'Site', _destinationId: 41 }] };
        }
      }
    });
    const redis = await redisFixture(t);
    const request = await backend(t, origin, redis.origin, {
      CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: '1', CMDP_REPORT_RELATIONS_CAP: '1'
    });
    const page = (code) => togglePage(request, 'templates', code,
      { table: templates[code].result.tables[0].name }, { token: 'reader' });
    for (const code of ['Filtered', 'Retained', 'Paths']) await t.test(code, async () => {
      reads.length = 0;
      const expected = code === 'Paths' ? [{ Code: 'printer', [path]: '' }, { Code: 'laptop', [path]: 'south' }] : [];
      for (const status of mode === 'disabled' ? ['bypass', 'bypass'] : ['built', 'hit']) {
        const result = await page(code);
        assert.equal(result.status, 200, JSON.stringify(result.json));
        assert.deepEqual(result.json.table.rows, expected);
        assert.ok(!result.json.incomplete);
        assert.equal(result.json.pageCache.status, status);
      }
      assert.deepEqual(reads, code === 'Paths' ? (mode === 'disabled' ? ['Laptop', 'Laptop'] : ['Laptop']) : []);
    });
    await t.test('path predicates skip the excluded driver too', async () => {
      reads.length = 0;
      const result = await page('PathFilter');
      assert.equal(result.status, 200, JSON.stringify(result.json));
      assert.deepEqual(result.json.table.rows, [{ Code: 'laptop' }]);
      assert.ok(!result.json.incomplete);
      assert.ok(!reads.includes('Printer'));
    });
    for (const code of ['ExcludedPath', 'ExcludedNested', 'ExcludedBranch']) await t.test(code, async () => {
      reads.length = 0;
      const result = await page(code);
      assert.equal(result.status, 422, JSON.stringify(result.json));
      assert.equal(result.json.diagnostics?.classAccess?.accessIssue?.issue, 'domain_endpoint_disabled');
      assert.deepEqual(reads, []);
    });
    await t.test('the same limit still applies once the driver is allowed', async () => {
      reads.length = 0;
      domain.disabledSourceDescendants = [];
      const result = await page('ExcludedPath');
      assert.equal(result.status, 200, JSON.stringify(result.json));
      assert.equal(result.json.incomplete, true);
      assert.deepEqual(reads, ['Printer']);
    });
  });
});

test('relation execution: a concrete target with all descendants disabled is not an empty selection', async (t) => {
  for (const mode of ['disabled', 'permissionOnly']) await t.test(mode, async (t) => {
    const domain = { name: 'At', source: 'Asset', destination: 'Site', destinations: ['Host', 'Net'],
      disabledDestinationDescendants: [] };
    const { page, checkRows } = await relationProjectionFixture(t, mode, {
      classes: [{ name: 'Asset' }, { name: 'Site', prototype: false },
        { name: 'Host', parent: 'Site' }, { name: 'Net', parent: 'Site' }],
      domain, steps: { Sites: { targetClass: 'Site' } }, relations: []
    });
    await checkRows('Sites', []);
    domain.disabledDestinationDescendants.push('Host', 'Net');
    const denied = await page('Sites');
    assert.equal(denied.status, 422, JSON.stringify(denied.json));
    assert.equal(denied.json.reason, 'report_class_access_unconfirmed');
    assert.equal(denied.json.diagnostics?.classAccess?.accessIssue?.issue, 'domain_endpoint_disabled');
    assert.equal(denied.json.table, undefined);
    assert.equal(denied.json.viewId, undefined);
  });
});

test('relation execution: an ambiguous self-domain is never cached as an empty result', async (t) => {
  for (const mode of ['disabled', 'permissionOnly']) await t.test(mode, async (t) => {
    const row = { _id: 41, _sourceType: 'Asset', _sourceId: 501, _domain: 'Links',
      _destinationType: 'Asset', _destinationId: 502, _destinationCode: 'second' };
    const { page, checkRows } = await relationProjectionFixture(t, mode, {
      classes: [{ name: 'Asset' }], domain: { name: 'Links', source: 'Asset', destination: 'Asset' },
      steps: { Both: { targetClass: 'Asset', direction: 'both' } }, relations: [row]
    });
    const failed = await page('Both');
    assert.equal(failed.status, 422, JSON.stringify(failed.json));
    assert.equal(failed.json.diagnostics.classAccess.accessIssue.issue, 'domain_direction_ambiguous');
    row._is_direct = false;
    await checkRows('Both', [{ RelatedClass: 'Asset', Code: 'second' }]);
  });
});

test('relation execution: a disabled direction on a self-domain does not hide permitted inverse rows', async (t) => {
  for (const mode of ['disabled', 'permissionOnly']) await t.test(mode, async (t) => {
    const relation = { _sourceType: 'Printer', _sourceId: 501, _domain: 'Links', _destinationType: 'Laptop' };
    const { checkRows } = await relationProjectionFixture(t, mode, {
      classes: [{ name: 'Asset', prototype: true }, { name: 'Printer', parent: 'Asset' }, { name: 'Laptop', parent: 'Asset' }],
      domain: { name: 'Links', source: 'Asset', destination: 'Asset', disabledSourceDescendants: ['Printer'] },
      drivers: { Printer: 501 }, steps: { Both: { targetClass: 'Laptop', direction: 'both' } },
      relations: [
        { ...relation, _id: 1, _direction: 'direct', _destinationId: 41, _destinationCode: 'excluded' },
        { ...relation, _id: 2, _direction: 'inverse', _destinationId: 42, _destinationCode: 'allowed' }
      ]
    });
    await checkRows('Both', [{ RelatedClass: 'Laptop', Code: 'allowed' }]);
  });
});

test('relation execution: two domain paths share one cold card relations GET', async (t) => {
  const columns = ['{Owns:Target}.Code', '{Uses:Target}.Code'];
  const spec = { version: 1, cache: { scopeMode: 'permissionOnly' }, steps: [{ ...SELECT, columns }],
    result: { tables: [{ ...PAGED, columns }] } };
  const relation = { _sourceType: 'Asset', _sourceId: 501, _destinationType: 'Target', _direction: 'direct' };
  let relationReads = 0;
  const disabledDestinationDescendants = [];
  const { request } = await sourceReadFixture(t, {
    templates: { TwoDomains: spec, NoCache: { ...spec, cache: { enabled: false } } },
    redis: await redisFixture(t), env: { CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: '1' },
    cards: () => [{ _id: 501, Code: 'owner' }],
    readExtra({ pathname }) {
      const name = pathname.split('/').at(-1);
      if (['Asset', 'Target'].includes(name)) return { data: { name, active: true, _can_read: true } };
      if (['Owns', 'Uses'].includes(name)) {
        return { data: { name, active: true, _can_read: true, source: 'Asset', destination: 'Target', disabledDestinationDescendants } };
      }
      if (pathname.endsWith('/Asset/cards/501/relations')) {
        relationReads++;
        return { data: [
          { ...relation, _id: 1, _domain: 'Owns', _destinationId: 41 },
          { ...relation, _id: 2, _domain: 'Uses', _destinationId: 42 }
        ] };
      }
      if (pathname.endsWith('/Target/cards/41')) return { data: { _id: 41, Code: 'owned' } };
      if (pathname.endsWith('/Target/cards/42')) return { data: { _id: 42, Code: 'used' } };
    }
  });
  const counts = [];
  for (const status of ['built', 'hit']) {
    const result = await togglePage(request, 'templates', 'TwoDomains', {}, { token: 'reader' });
    assert.equal(result.status, 200, JSON.stringify(result.json));
    assert.deepEqual(result.json.table.rows, [{ '{Owns:Target}.Code': 'owned', '{Uses:Target}.Code': 'used' }]);
    assert.equal(result.json.pageCache.status, status, JSON.stringify(result.json.pageCache));
    counts.push(relationReads);
  }
  assert.deepEqual(counts, [1, 1], 'cumulative card relations GETs after cold and warm reads');
  disabledDestinationDescendants.push('Target');
  for (const template of ['TwoDomains', 'NoCache']) {
    const result = await togglePage(request, 'templates', template, {}, { token: 'reader' });
    assert.equal(result.status, 422, JSON.stringify(result.json));
    assert.equal(result.json.diagnostics?.classAccess?.accessIssue?.issue, 'domain_endpoint_disabled');
  }
  assert.equal(relationReads, 1);
});

test('visibilityHash shares only a complete visibility proof and isolates an identical partial first page', async (t) => {
  const full = { version: 1, cache: { scopeMode: 'visibilityHash' },
    steps: [SELECT], result: { tables: [TABLE] } };
  const partial = { ...full, steps: [{ ...SELECT, scanLimit: 1001,
    filters: [{ path: 'Code', op: 'matches', regex: '^match' }] }] };
  let deny = '';
  const mock = await upstream(t, { Full: full, Partial: partial }, (url, token) => {
    if (token === 'partial-a' && ((deny === 'fields' && url.pathname.endsWith('/classes/Asset/attributes')) ||
      (deny === 'classes' && url.pathname.endsWith('/classes')))) return { status: 403 };
    if (!url.pathname.endsWith('/classes/Asset/cards')) return;
    if (!token.startsWith('partial-')) return { data: rows('same') };
    const start = Number(url.searchParams.get('start') || 0);
    const limit = Number(url.searchParams.get('limit') || 500);
    const data = Array.from({ length: 1000 }, (_, i) => ({ _id: i + 1, Code: 'same-' + i }))
      .concat([{ _id: 1001, Code: 'match-' + token }]);
    return { data: data.slice(start, start + limit), total: data.length };
  });
  const request = await backend(t, mock);
  const run = (name, token) => request('/templates/' + name + '/run?json=true', { token });
  const [one, two] = [await run('Full', 'one'), await run('Full', 'two')];
  assert.equal(one.status, 200, JSON.stringify(one.json));
  assert.equal(one.json.cache.scopeMode, 'visibilityHash');
  assert.equal(one.json.cache.configuredScopeMode, 'visibilityHash');
  assert.equal(one.json.cache.resultScopeReason, undefined);
  assert.equal(one.json.cache.key, two.json.cache.key);
  assert.equal(two.json.cache.status, 'hit');

  const first = await run('Partial', 'partial-a');
  const second = await run('Partial', 'partial-b');
  for (const [result, token] of [[first, 'partial-a'], [second, 'partial-b']]) {
    assert.equal(result.status, 200, JSON.stringify(result.json));
    assert.equal(result.json.cache.scopeMode, 'privateUser');
    assert.equal(result.json.cache.configuredScopeMode, 'visibilityHash');
    assert.equal(result.json.cache.resultScopeReason, 'visibility_unconfirmed');
    assert.equal(result.json.cache.reason, undefined);
    assert.equal(result.json.cache.accessProbe.reason, 'visibility_unconfirmed');
    assert.deepEqual(result.json.cache.accessProbe.checkedClasses, []);
    assert.deepEqual(result.json.tables[0].rows, [{ Code: 'match-' + token }]);
  }
  assert.notEqual(first.json.cache.key, second.json.cache.key);
  const privateHit = (await run('Partial', 'partial-a')).json.cache;
  assert.equal(privateHit.status, 'hit');
  assert.equal(privateHit.resultScopeReason, 'visibility_unconfirmed');
  for (const deniedSurface of ['fields', 'classes']) {
    deny = deniedSurface;
    const forbidden = await run('Partial', 'partial-a');
    assert.equal(forbidden.status, 403, JSON.stringify(forbidden.json));
    assert.equal(forbidden.json.reason, 'data_access_denied');
    assert.deepEqual(forbidden.json.tables || forbidden.json.result?.tables || [], []);
  }
});

function sourceFilterMatcher(node, terms) {
  for (const join of ['and', 'or']) {
    if (Object.keys(node || {}).length === 1 && Array.isArray(node[join]) && node[join].length >= 2) {
      const matches = node[join].map((child) => sourceFilterMatcher(child, terms));
      return (card) => join === 'and' ? matches.every((match) => match(card)) : matches.some((match) => match(card));
    }
  }
  const { attribute, operator, value, parameterType } = node?.simple || {};
  if (Object.keys(node || {}).length !== 1 || operator !== 'equal' || typeof attribute !== 'string' ||
    !Array.isArray(value) || value.length !== 1 || typeof value[0] !== 'string' ||
    (parameterType !== undefined && parameterType !== 'fixed')) throw new Error('Unsupported fixture filter');
  terms.push([attribute, value[0]]);
  return (card) => {
    const actual = card[attribute === 'Id' ? '_id' : attribute];
    return actual != null && String(actual) === value[0];
  };
}

async function sourceReadFixture(t, { templates = {}, cards, rejectFilter = () => false, readExtra = () => {}, redis,
  unknownTotal = false, userForToken, env } = {}) {
  const reads = [];
  const origin = await upstream(t, templates, (url, token) => {
    const extra = readExtra(url, token);
    if (extra) return extra;
    const domain = /\/domains\/(Owns|AssetTarget)$/.exec(url.pathname);
    if (domain) return { data: { name: domain[1], source: 'Asset', destination: 'Target' } };
    const attrs = /\/classes\/(Asset|Target)\/attributes$/.exec(url.pathname);
    if (attrs) return { data: [
      { name: 'Code', type: 'string', active: true, _can_read: true },
      { name: 'Description', type: 'string', active: true, _can_read: true },
      { name: 'Address', type: 'ipAddress', active: true, _can_read: true },
      { name: 'Site', type: 'reference', targetClass: 'Target', active: true, _can_read: true },
      { name: 'Rank', type: 'integer', active: true, _can_read: true },
      { name: 'Enabled', type: 'boolean', active: true, _can_read: true }
    ] };
    const list = /\/classes\/(Asset|Target)\/cards$/.exec(url.pathname);
    if (!list) return;
    const rawFilter = url.searchParams.get('filter');
    const start = Number(url.searchParams.get('start') || 0);
    const limit = Number(url.searchParams.get('limit') || 1000);
    const read = { className: list[1], token, rawFilter, start, limit, terms: [] };
    reads.push(read);
    let matches = () => true;
    try {
      if (rawFilter !== null) {
        const filter = JSON.parse(rawFilter);
        if (Object.keys(filter || {}).length !== 1) throw new Error('Unsupported fixture filter');
        matches = sourceFilterMatcher(filter.attribute, read.terms);
        const rejected = rejectFilter(read);
        if (rejected) return rejected === true ? { status: 400 } : rejected;
      }
    } catch {
      return { status: 400 };
    }
    const data = cards(read.className, token).filter(matches);
    return { data: data.slice(start, start + limit), total: unknownTotal ? null : data.length };
  }, userForToken);
  const request = await backend(t, origin, redis?.origin, env);
  const draft = (action, spec, { token = 'editor', params = {}, maxRows } = {}) =>
    request('/draft/' + action + '?includeDiagrams=false' + (maxRows ? '&maxRows=' + maxRows : ''), {
      token, method: 'POST', body: { template: { code: 'SourceReadFixture', spec }, params }
    });
  return { origin, reads, request, draft };
}

const eq = (path, value, extra = {}) => ({ path, op: 'equals', value, ...extra });
const strictSource = { requireSourceRestriction: true };
const sourceSpec = (steps, execution = strictSource) => ({
  version: 1, execution, steps, result: { tables: steps.map(({ as }) => ({ ...TABLE, name: as })) }
});

function assertSourceRead(result, alias, mode, upstreamCount, localCount) {
  const source = result.trace.find(({ as }) => as === alias)?.sourceRead;
  assert.ok(source, `Missing sourceRead for ${alias}: ${JSON.stringify(result.trace)}`);
  assert.deepEqual([source.mode, source.upstreamCount, source.localCount], [mode, upstreamCount, localCount]);
  if (mode !== 'filtered' || source.reason !== undefined) assert.match(source.reason, /^[a-z][a-z0-9_-]*$/);
}

const sourceCacheParamSpec = (execution = {}, scanLimit = 8, table = TABLE) => ({
  version: 1, execution, cache: { scopeMode: 'privateUser', ttlSeconds: 90 },
  params: { network: { type: 'string', required: true } },
  steps: [{ ...SELECT, scanLimit, filters: [{ path: 'Address', op: 'ipv4InCidr', valueParam: 'network' }] }],
  result: { tables: [table] }
});
const sourceCacheFixtureRows = (tag) => [
  { _id: 1, Code: `First${tag}`, Address: '192.0.2.7' },
  { _id: 2, Code: `Second${tag}`, Address: '198.51.100.8' }
];
const cacheTestNetworkA = '192.0.2.0/24';
const cacheTestNetworkB = '198.51.100.0/24';
const sourceCacheRunPath = (code, network, query = {}) => `/templates/${code}/run?` + new URLSearchParams({ network, ...query });
function assertSourceCacheTrace(response, status, savedRestCalls) {
  assert.equal(response.status, 200, JSON.stringify(response.json));
  const evidence = response.json.sourceCache?.[0] ?? response.json.result?.trace.find(({ as }) => as === 'items')?.sourceRead.cache;
  assert.equal(evidence?.status, status);
  assert.equal(evidence?.savedRestCalls, savedRestCalls);
  return evidence;
}

const sharedSourceEnv = (classes, domains = '') => ({
  CMDBDYNAMIC_SHARED_REPORT_SOURCE_CLASSES: classes,
  CMDBDYNAMIC_SHARED_REPORT_SOURCE_DOMAINS: domains,
  CMDBDYNAMIC_SHARED_REPORT_SOURCE_FRESHNESS_SEC: '30',
  CMDBDYNAMIC_SHARED_REPORT_SOURCE_RETENTION_SEC: '120'
});

function assertSharedSourceEvidence(response, alias, status, savedRestCalls) {
  assert.equal(response.status, 200, JSON.stringify(response.json));
  const evidence = response.json.sourceCache?.find((entry) => entry.alias === alias);
  assert.ok(evidence, `missing sourceCache diagnostics for ${alias}`);
  assert.deepEqual([evidence.scope, evidence.status, evidence.savedRestCalls], ['shared', status, savedRestCalls]);
  return evidence;
}

async function sharedCardSourceScenario(t, redis, cardCount = 2) {
  const spec = { ...sourceCacheParamSpec({}, cardCount + 1), cache: { scopeMode: 'permissionOnly', ttlSeconds: 90 } };
  const records = sourceCacheFixtureRows('');
  if (cardCount > 2) {
    const fillers = Array.from({ length: cardCount - 2 }, (_, index) => ({
      _id: index + 2, Code: `asset-${index + 2}`, Address: '203.0.113.1'
    }));
    records[1]._id = cardCount;
    records.splice(1, 0, ...fillers);
  }
  const probes = [];
  const { request, reads, origin } = await sourceReadFixture(t, {
    redis, templates: { SharedCardA: spec, SharedCardB: spec },
    cards: (_, token) => token === 'other-role' ? sourceCacheFixtureRows('Role')
      : token === 'other-tenant' ? sourceCacheFixtureRows('Tenant') : records,
    readExtra(url, token) {
      if (url.pathname.endsWith('/Cst_QueryToolConfig/cards')) return { data: [
        { Code: ROOT, RuntimeConfigJson: JSON.stringify({ executionLimits: { maxSelectionScanRowsDefault: 15001 } }) }
      ] };
      if (url.pathname.endsWith('/sessions/current')) {
        return { data: { username: token, role: token === 'other-role' ? 'Auditor' : 'Reader',
          tenant: token === 'other-tenant' ? 'TenantB' : 'TenantA' } };
      }
      if (url.pathname.endsWith('/Asset/attributes')) probes.push(token);
      if (token === 'denied' && url.pathname.endsWith('/Asset/cards')) return { status: 403 };
    },
    env: { ...sharedSourceEnv('Asset'), ...redis.env }
  });
  const otherBackend = await backend(t, origin, redis.origin, { ...sharedSourceEnv('Asset'), ...redis.env });
  const run = (bff, code, network, token) => bff(sourceCacheRunPath(code, network, { json: '1' }), { token });
  const startCold = performance.now();
  const cold = await run(request, 'SharedCardA', cacheTestNetworkA, 'alice');
  const coldMs = Math.round(performance.now() - startCold);
  assertSharedSourceEvidence(cold, 'items', 'miss', 0);
  assert.deepEqual(cold.json.tables[0].rows, [{ Code: 'First' }]);
  const coldScans = reads.filter(({ token, limit }) => token === 'alice' && limit > 1).length;
  const sourcePages = Math.ceil(cardCount / 1000);
  assert.equal(coldScans, sourcePages * (sourcePages > 1 ? 2 : 1), 'cold multi-page source must verify every page');

  const startWarm = performance.now();
  const warm = await run(otherBackend, 'SharedCardB', cacheTestNetworkB, 'bob');
  const warmMs = Math.round(performance.now() - startWarm);
  const evidence = assertSharedSourceEvidence(warm, 'items', 'hit', sourcePages);
  assert.equal(warm.json.cache.status, 'miss', 'second template must calculate its own result');
  for (const response of [cold, warm]) {
    assert.equal(response.json.cache.configuredScopeMode, 'permissionOnly');
    assert.equal(response.json.cache.scopeMode, 'privateUser');
    assert.equal(response.json.cache.resultScopeReason, 'shared_source_scope');
    assert.equal(response.json.cache.reason, undefined);
  }
  assert.deepEqual(warm.json.tables[0].rows, [{ Code: 'Second' }]);
  assert.ok(probes.includes('bob'), 'warm source must confirm current class attributes');
  const warmReads = reads.filter(({ token }) => token === 'bob');
  assert.ok(warmReads.length > 0 && warmReads.length <= 3 && warmReads.every(({ limit }) => limit === 1),
    'warm run must only probe card access');
  assert.equal(evidence.freshUntil, cold.json.sourceCache[0].freshUntil, 'a hit must not renew freshness');
  t.diagnostic(`${cardCount} synthetic cards; cold ${coldMs} ms/${coldScans} source page reads; ` +
    `warm ${warmMs} ms/0 source page reads/${warmReads.length} one-card probes; savedRestCalls=${sourcePages}`);

  for (const [token, expected] of [['other-role', 'SecondRole'], ['other-tenant', 'SecondTenant']]) {
    const isolated = await run(otherBackend, 'SharedCardB', cacheTestNetworkB, token);
    assertSharedSourceEvidence(isolated, 'items', 'miss', 0);
    assert.deepEqual(isolated.json.tables[0].rows, [{ Code: expected }]);
    assert.ok(reads.some((read) => read.token === token && read.limit > 1));
  }
  const denied = await run(otherBackend, 'SharedCardB', cacheTestNetworkB, 'denied');
  assert.equal(denied.status, 403, JSON.stringify(denied.json));
  assert.deepEqual(denied.json.tables ?? [], [], 'a warm source cannot override a data access denial');
}

test('shared source cards opt-in crosses templates and processes, not role or tenant', async (t) => {
  await sharedCardSourceScenario(t, await redisFixture(t), 15_000);
});

// Set only for an approved Redis fixture; that run uses a unique namespace with expiring keys.
const sharedSourceTestRedisUrl = process.env.CMDP_SHARED_SOURCE_API_REDIS_URL;

test('shared source opt-in rechecks class and field access before a warm personal result', async (t) => {
  const redis = await redisFixture(t);
  for (const classes of ['Asset', 'Target']) {
    await t.test(classes === 'Asset' ? 'listed class' : 'unlisted class', async (t) => {
      let denied = '';
      const spec = {
        version: 1, cache: { scopeMode: 'permissionOnly', ttlSeconds: 90 },
        steps: [{ ...SELECT, columns: ['Code', 'Rank'] }],
        result: { tables: [{ ...TABLE, columns: ['Code', 'Rank'] }] }
      };
      const { request } = await sourceReadFixture(t, {
        redis, templates: { SharedGrantCheck: spec }, cards: () => [{ _id: 1, Code: 'First', Rank: 42 }],
        readExtra({ pathname, searchParams }) {
          if (denied === 'class' && pathname.endsWith('/Asset/cards')) return { status: 403 };
          if (denied === 'projection' && pathname.endsWith('/Asset/cards') &&
            searchParams.get('attributes')?.split(',').includes('Rank')) return { status: 403 };
          if (denied === 'field' && pathname.endsWith('/Asset/attributes')) {
            return { data: [{ name: 'Code', type: 'string' }, { name: 'Rank', type: 'integer', _can_read: false }] };
          }
        },
        env: { ...sharedSourceEnv(classes), ...redis.env }
      });
      const run = () => request('/templates/SharedGrantCheck/run?json=1', { token: 'editor' });
      const cold = await run();
      assert.equal(cold.status, 200, JSON.stringify(cold.json));
      assert.equal((await run()).json.cache.status, 'hit');
      for (const revoked of ['field', 'projection', 'class']) {
        denied = revoked;
        const result = await run();
        assert.equal(result.status, 403, JSON.stringify(result.json));
        assert.deepEqual(result.json.tables ?? [], []);
      }
    });
  }
});

test('shared source permission probes preserve a strict upstream card filter', async (t) => {
  const redis = await redisFixture(t);
  const spec = {
    ...sourceSpec([{ ...SELECT, filters: [eq('Rank', 7)] }]),
    cache: { scopeMode: 'permissionOnly', ttlSeconds: 90 }
  };
  let denied = false;
  const projectionFilters = [];
  const { request, reads } = await sourceReadFixture(t, {
    redis, templates: { SharedStrictA: spec, SharedStrictB: spec },
    cards: () => [{ _id: 1, Code: 'First', Rank: 7 }, { _id: 2, Code: 'Second', Rank: 8 }],
    readExtra({ pathname, searchParams }) {
      if (pathname.endsWith('/Asset/cards') && searchParams.get('attributes') === 'Rank') {
        assert.equal(searchParams.get('limit'), '1');
        projectionFilters.push(searchParams.get('filter'));
        if (denied) return { status: 403 };
      }
    },
    env: { ...sharedSourceEnv('Asset'), ...redis.env }
  });
  const run = (name) => request('/templates/' + name + '/run?json=1', { token: 'editor' });
  assertSharedSourceEvidence(await run('SharedStrictA'), 'items', 'miss', 0);
  assertSharedSourceEvidence(await run('SharedStrictB'), 'items', 'hit', 1);
  assert.ok(reads.length >= 3);
  assert.ok(reads.every(({ rawFilter, terms }) => rawFilter && terms.some(([field, value]) => field === 'Rank' && value === '7')),
    JSON.stringify(reads));
  assert.deepEqual(projectionFilters, [reads[0].rawFilter, reads[0].rawFilter]);
  const before = reads.length;
  denied = true;
  const rejection = await run('SharedStrictB');
  assert.equal(rejection.status, 403, JSON.stringify(rejection.json));
  assert.deepEqual(rejection.json.tables ?? [], []);
  assert.equal(reads.length, before, 'the denied projection must not retry as a broader card scan');
});

test('shared source projection denial prevents publish and shared refresh writes', async (t) => {
  const redis = await redisFixture(t);
  const code = 'SharedProjectionPublication';
  const spec = {
    ...sourceSpec([{ ...SELECT, columns: ['Code', 'Enabled'], filters: [eq('Rank', 7)] }]),
    publish: SHARED, cache: { scopeMode: 'permissionOnly', ttlSeconds: 90 }
  };
  let denied = true;
  const projectionFilters = [];
  const { request, reads } = await sourceReadFixture(t, {
    redis, templates: { [code]: spec }, env: sharedSourceEnv('Asset'),
    cards: () => [{ _id: 1, Code: 'First', Rank: 7, Enabled: true }],
    readExtra({ pathname, searchParams }) {
      if (pathname.endsWith('/Asset/cards') && searchParams.get('attributes') === 'Enabled,Rank') {
        assert.equal(searchParams.get('limit'), '1');
        projectionFilters.push(searchParams.get('filter'));
        if (denied) return { status: 403 };
      }
    }
  });
  const forbidden = await publish(request, code, spec);
  assert.equal(forbidden.status, 403, JSON.stringify(forbidden.json));
  assert.equal(redis.commits.length, 0);
  assert.equal(reads.length, 0, 'no broader read after the projection denial');

  denied = false;
  const published = await publish(request, code, spec);
  assert.equal(published.status, 200, JSON.stringify(published.json));
  const revision = published.json.cache.snapshotRevision;
  assert.equal(redis.commits.length, 1);
  const before = reads.length;
  denied = true;
  const refreshed = await request(`/templates/${code}/refresh-snapshot?cmdpTableShell=1`, { token: 'editor', method: 'POST',
    body: { expectedMode: 'shared', expectedSnapshotRevision: revision } });
  assert.equal(refreshed.status, 403, JSON.stringify(refreshed.json));
  assert.equal(redis.commits.length, 1);
  assert.equal(reads.length, before, 'refresh must not retry without the approved projection');
  assert.deepEqual(projectionFilters, Array(3).fill(reads[0].rawFilter));
  assert.ok(reads[0].rawFilter);
  const stillPublished = await request(`/public-snapshots/${code}/run?json=true`);
  assert.equal(stillPublished.status, 200, JSON.stringify(stillPublished.json));
  assert.equal(stillPublished.json.cache.snapshotRevision, revision);
});

test('an empty card probe cannot authorize cached rows in Run or Publish', async (t) => {
  const redis = await redisFixture(t);
  const code = 'SharedEmptyProbe';
  const staticCode = 'SharedEmptyProbePublication';
  const spec = { ...sourceSpec([{ ...SELECT, columns: ['Code'], filters: [eq('Rank', 7)] }]),
    execution: { requireSourceRestriction: false },
    cache: { scopeMode: 'permissionOnly', ttlSeconds: 90 } };
  const staticSpec = { ...spec, publish: SHARED };
  let visible = true;
  const { request } = await sourceReadFixture(t, {
    redis, templates: { [code]: spec, [staticCode]: staticSpec }, env: sharedSourceEnv('Asset'),
    cards: () => visible ? [{ _id: 1, Code: 'Previously visible', Rank: 7 }] : []
  });
  const run = () => request('/templates/' + code + '/run?json=true', { token: 'editor' });
  const warm = await run();
  assert.equal(warm.status, 200, JSON.stringify(warm.json));
  assert.deepEqual(warm.json.tables[0].rows, [{ Code: 'Previously visible' }]);
  assert.ok(redis.sourceEntries.size);
  visible = false;
  const empty = await run();
  assert.equal(empty.status, 200, JSON.stringify(empty.json));
  assert.deepEqual(empty.json.tables[0].rows, []);
  assert.equal((await publish(request, staticCode, staticSpec)).status, 200);
  const snapshot = await request('/public-snapshots/' + staticCode + '/run?json=true');
  assert.equal(snapshot.status, 200, JSON.stringify(snapshot.json));
  assert.deepEqual(snapshot.json.tables[0].rows, []);
});

test('shared source cards opt-in against real Redis with a CMDBuild REST fixture', { skip: !sharedSourceTestRedisUrl }, async (t) => {
  await sharedCardSourceScenario(t, { origin: sharedSourceTestRedisUrl,
    env: { CMDBDYNAMIC_REDIS_KEY_PREFIX: `shared-source-api-test-${randomUUID()}` } });
});

test('shared source refresh invalidates other results and paged views, but noCache leaves them intact', async (t) => {
  for (const realRedis of [false, true]) {
    await t.test(realRedis ? 'real Redis' : 'fake Redis', { skip: realRedis && !sharedSourceTestRedisUrl }, async (t) => {
      const redis = realRedis ? { origin: sharedSourceTestRedisUrl,
        env: { CMDBDYNAMIC_REDIS_KEY_PREFIX: `shared-source-api-test-${randomUUID()}` } } : await redisFixture(t);
      const env = { ...sharedSourceEnv('Asset'), ...redis.env };
      const cache = { scopeMode: 'permissionOnly', ttlSeconds: 90 };
      const ordinary = { ...sourceCacheParamSpec(), cache };
      const paged = { ...sourceCacheParamSpec({}, 8, PAGED), cache };
      let tag = 'Old';
      const { request: a, reads, origin } = await sourceReadFixture(t, {
        redis, env, templates: { RefreshSharedA: ordinary, RefreshSharedB: ordinary, RefreshSharedPaged: paged },
        cards: () => sourceCacheFixtureRows(tag)
      });
      const b = await backend(t, origin, redis.origin, env);
      const run = (request, code, query = {}) => request(sourceCacheRunPath(code, cacheTestNetworkA, { json: '1', ...query }),
        { token: 'editor' });
      const first = (query) => run(a, 'RefreshSharedA', query);
      const second = (query) => run(b, 'RefreshSharedB', query);
      const page = (viewId) => b('/templates/RefreshSharedPaged/table-page?' + new URLSearchParams({
        network: cacheTestNetworkA, cmdpTable: JSON.stringify({ op: 'rows', table: 'items', viewId })
      }), { token: 'editor' });
      const assertResult = (response, code, status) => {
        assert.equal(response.status, 200, JSON.stringify(response.json));
        assert.equal(response.json.cache?.status, status);
        assert.deepEqual(response.json.tables[0].rows, [{ Code: code }]);
      };
      const assertPage = (response, code) => {
        assert.equal(response.status, 200, JSON.stringify(response.json));
        assert.deepEqual(response.json.table.rows, [{ Code: code }]);
        assert.ok(response.json.viewId);
        return response.json.viewId;
      };
      const scans = () => reads.filter(({ limit }) => limit > 1).length;

      assertSharedSourceEvidence(await first(), 'items', 'miss', 0);
      const secondCold = await second();
      assertResult(secondCold, 'FirstOld', 'miss');
      assertSharedSourceEvidence(secondCold, 'items', 'hit', 1);
      assertResult(await second(), 'FirstOld', 'hit');
      const oldView = assertPage(await page(), 'FirstOld');
      assert.equal(scans(), 1, 'both other templates must use the already warm source');

      tag = 'New';
      const bypass = await second({ noCache: '1' });
      assertResult(bypass, 'FirstNew', undefined);
      assert.equal(bypass.json.sourceCache, undefined);
      assert.equal(scans(), 2, 'noCache reads the changed upstream source directly');
      assertResult(await second(), 'FirstOld', 'hit');
      assert.equal(assertPage(await page(oldView), 'FirstOld'), oldView, 'noCache must not rotate the shared source');
      assert.equal(scans(), 2);

      const refreshed = await first({ refresh: '1' });
      assertResult(refreshed, 'FirstNew', 'refresh');
      assertSharedSourceEvidence(refreshed, 'items', 'miss', 0);
      assert.equal(scans(), 3, 'refresh must read the source even while it is fresh');

      const expired = await page(oldView);
      assert.equal(expired.status, 409, JSON.stringify(expired.json));
      assert.equal(expired.json.reason, 'table_view_expired');
      const rebuilt = await second();
      assertResult(rebuilt, 'FirstNew', 'miss');
      assertSharedSourceEvidence(rebuilt, 'items', 'hit', 1);
      assertResult(await second(), 'FirstNew', 'hit');
      assert.notEqual(assertPage(await page(), 'FirstNew'), oldView);
      assert.equal(scans(), 3, 'rebuilding the result and view must reuse the refreshed source');
    });
  }
});

test('native relation reads use the current session and memoize only within a request', async (t) => {
  const spec = { version: 1, cache: { scopeMode: 'permissionOnly', ttlSeconds: 90 },
    steps: [{ ...SELECT, columns: [{ path: '{AssetTarget:Target}.Code', as: 'ViaPath' }], filters: [eq('_id', 501)] },
      { type: 'expandRelations', as: 'related', from: 'items', domain: 'AssetTarget', includeSource: true }],
    result: { tables: [{ name: 'related', columns: ['Code', 'Domain', 'Source_ViaPath'] }] } };
  for (const [label, classes] of [['with shared cards', 'Asset,Target'], ['only the retired domain variable', '']]) {
    await t.test(label, async (t) => {
      const redis = await redisFixture(t);
      const relationReads = [];
      let denyBob = false;
      // Isolate native reads from the separate private result cache when shared cards are disabled.
      const template = classes ? spec : { ...spec, execution: strictSource };
      const { request } = await sourceReadFixture(t, {
        redis, templates: { SharedRelationA: template, SharedRelationB: template },
        cards: (name) => name === 'Asset' ? [{ _id: 501, Code: 'anchor' }] : [],
        readExtra({ pathname }, token) {
          if (pathname.endsWith('/Asset/cards/501/relations')) {
            relationReads.push(token);
            if (token === 'bob' && denyBob) return { status: 403 };
            const targetId = token === 'alice' ? 41 : 42;
            return { data: [{ _id: targetId, _sourceType: 'Asset', _sourceId: 501,
              _destinationType: 'Target', _destinationId: targetId, _domain: 'AssetTarget' }] };
          }
          if (pathname.endsWith('/Target/cards/41')) return { data: { _id: 41, Code: 'alice-only' } };
          if (pathname.endsWith('/Target/cards/42')) return { data: { _id: 42, Code: 'bob-only' } };
        },
        env: { ...sharedSourceEnv(classes, 'AssetTarget'), ...redis.env }
      });
      const run = (code, token) => request(`/templates/${code}/run?json=1`, { token });
      for (const [code, token] of [['SharedRelationA', 'alice'], ['SharedRelationB', 'bob'], ['SharedRelationB', 'bob']]) {
        const response = await run(code, token);
        assert.equal(response.status, 200, JSON.stringify(response.json));
        assert.equal(response.json.cache.configuredScopeMode, 'permissionOnly');
        assert.equal(response.json.cache.status, 'bypass');
        assert.equal(response.json.cache.reason, classes ? 'relation_visibility_recheck' : 'source_restriction_policy');
        assert.equal(response.json.cache.resultScopeReason, undefined);
        assert.deepEqual(response.json.tables[0].rows, [{ Code: `${token}-only`, Domain: 'AssetTarget', Source_ViaPath: `${token}-only` }]);
        assert.ok(!response.json.sourceCache?.some(({ alias }) => alias === 'related'));
      }
      assert.deepEqual(relationReads, ['alice', 'bob', 'bob'], 'the deep path and expansion share one native GET within each request');
      if (classes) assert.ok(redis.sourceEntries.size > 0, 'the test exercised shared card storage');
      assert.ok([...redis.sourceEntries.values()].every((entry) => !JSON.stringify(entry).includes('AssetTarget')), 'relations are not stored');
      denyBob = true;
      const rejection = await run('SharedRelationB', 'bob');
      assert.equal(rejection.status, 403, JSON.stringify(rejection.json));
      assert.deepEqual(rejection.json.tables ?? [], []);
      assert.deepEqual(relationReads, ['alice', 'bob', 'bob', 'bob']);
    });
  }
});

test('ordinary result generations fence an old in-flight build in Redis across two BFFs and in memory', async (t) => {
  for (const shared of [true, false]) {
    await t.test(shared ? 'two BFFs with Redis' : 'one BFF with memory', async (t) => {
      const redis = shared ? await redisFixture(t) : null;
      const code = 'ResultGenerationRace';
      const entered = deferredSignal();
      const release = deferredSignal();
      let current = 'Old';
      const mock = await upstream(t, { [code]: sourceCacheParamSpec() }, async (url, token) => {
        if (!url.pathname.endsWith('/classes/Asset/cards')) return;
        const captured = current;
        if (token === 'slow') { entered.resolve(); await release.promise; }
        return { data: sourceCacheFixtureRows(captured) };
      }, () => 'same-user');
      const a = await backend(t, mock, redis?.origin);
      const b = shared ? await backend(t, mock, redis.origin) : a;
      const run = (request, token, query = {}) =>
        request(sourceCacheRunPath(code, cacheTestNetworkA, { json: '1', ...query }), { token });
      const pending = run(a, 'slow');
      let refreshed;
      try {
        await Promise.race([entered.promise, pending.then((response) => assert.fail(JSON.stringify(response)))]);
        current = 'New';
        refreshed = await b(sourceCacheRunPath(code, cacheTestNetworkA, { json: '1' }), {
          token: 'editor', method: 'POST', body: { forceRefresh: true, params: { network: cacheTestNetworkA } }
        });
        assert.equal(refreshed.status, 200, JSON.stringify(refreshed.json));
        assert.equal(refreshed.json.cache.status, 'force-refresh');
        assert.deepEqual(refreshed.json.tables[0].rows, [{ Code: 'FirstNew' }]);
      } finally { release.resolve(); }
      const old = await pending;
      assert.equal(old.status, 200, JSON.stringify(old.json));
      assert.deepEqual(old.json.tables[0].rows, [{ Code: 'FirstOld' }]);
      assert.equal(old.json.cache.key, refreshed.json.cache.key, 'the public key must remain logical');
      const hit = await run(a, 'editor');
      assert.equal(hit.status, 200, JSON.stringify(hit.json));
      assert.equal(hit.json.cache.status, 'hit');
      assert.deepEqual(hit.json.tables[0].rows, [{ Code: 'FirstNew' }]);
      if (shared) assert.equal([...redis.values.keys()].filter((key) => key.includes(':runtime:')).length, 1);
    });
  }
});

test('ordinary result generations rotate on accepted refresh failure, but not on a source refresh failure or wait', async (t) => {
  const redis = await redisFixture(t);
  const code = 'ResultGenerationRefresh';
  let reads = 0;
  let reject = false;
  const mock = await upstream(t, { [code]: sourceCacheParamSpec() }, (url) => {
    if (url.pathname.endsWith('/Cst_QueryToolConfig/cards')) {
      return { data: [{ Code: ROOT, RuntimeConfigJson: JSON.stringify({ runtimeCache: { refreshCooldownSec: 60 } }) }] };
    }
    if (!url.pathname.endsWith('/classes/Asset/cards')) return;
    reads++;
    return reject ? { status: 403 } : { data: sourceCacheFixtureRows(reads === 1 ? 'Old' : 'New') };
  });
  const a = await backend(t, mock, redis.origin);
  const b = await backend(t, mock, redis.origin);
  const run = (request, query = {}) => request(sourceCacheRunPath(code, cacheTestNetworkA, { json: '1', ...query }), { token: 'editor' });
  const initial = await run(a);
  assert.equal(initial.status, 200, JSON.stringify(initial.json));
  assert.deepEqual(initial.json.tables[0].rows, [{ Code: 'FirstOld' }]);
  const [generationKey] = [...redis.values.keys()].filter((key) => key.includes(':runtime-result-generation:'));
  assert.ok(generationKey);
  const initialGeneration = redis.values.get(generationKey);

  redis.faults.sourceUnavailable = true;
  const unavailable = await run(b, { refresh: '1' });
  assert.equal(unavailable.status, 503, JSON.stringify(unavailable.json));
  assert.equal(unavailable.json.reason, 'runtime_cache_unavailable');
  assert.equal(redis.values.get(generationKey), initialGeneration);
  assert.equal(reads, 1);
  redis.faults.sourceUnavailable = false;

  reject = true;
  const denied = await run(b, { refresh: '1' });
  assert.equal(denied.status, 403, JSON.stringify(denied.json));
  const acceptedGeneration = redis.values.get(generationKey);
  assert.notEqual(acceptedGeneration, initialGeneration);
  const wait = await run(a, { refresh: '1' });
  assert.equal(wait.status, 200, JSON.stringify(wait.json));
  assert.equal(wait.json.cache.status, 'refresh-wait');
  assert.equal(wait.json.result, undefined);
  assert.equal(reads, 2);
  assert.equal(redis.values.get(generationKey), acceptedGeneration);

  reject = false;
  const recovered = await run(a);
  assert.equal(recovered.status, 200, JSON.stringify(recovered.json));
  assert.equal(recovered.json.cache.status, 'miss');
  assert.deepEqual(recovered.json.tables[0].rows, [{ Code: 'FirstNew' }]);
  assert.equal((await run(b)).json.cache.status, 'hit');
});

test('ordinary result generation replaces a warm hit across both BFFs even when Refresh cannot store the new rows', async (t) => {
  const redis = await redisFixture(t);
  const code = 'UnstableRefreshResult';
  const records = Array.from({ length: 1001 }, (_, index) => ({
    _id: index + 1, Code: 'Old-' + (index + 1), Address: index === 0 ? '192.0.2.7' : '203.0.113.1'
  }));
  let unstablePage = 0;
  let refreshing = false;
  const { origin, request: a, reads } = await sourceReadFixture(t, {
    redis, templates: { [code]: sourceCacheParamSpec({}, 1100) },
    cards: () => {
      if (!refreshing) return records;
      const Code = ++unstablePage % 3 === 0 ? 'ChangedDuringVerification' : 'New';
      return [{ ...records[0], Code }, ...records.slice(1)];
    }
  });
  const b = await backend(t, origin, redis.origin);
  const run = (request, query = {}) => request(sourceCacheRunPath(code, cacheTestNetworkA, { json: '1', ...query }), { token: 'editor' });
  const warm = await run(a);
  assertSourceCacheTrace(warm, 'miss', 0);
  const hit = await run(b);
  assert.equal(hit.json.cache.status, 'hit');
  assert.deepEqual(hit.json.tables[0].rows, [{ Code: 'Old-1' }]);
  assert.equal(reads.length, 4);
  const physicalEntries = () => [...redis.values].filter(([key]) => key.includes(':runtime:'));
  const oldEntries = physicalEntries();
  assert.equal(oldEntries.length, 1);
  assert.equal(redis.sourceEntries.size, 1);

  refreshing = true;
  const refreshed = await run(b, { refresh: '1' });
  assert.equal(assertSourceCacheTrace(refreshed, 'bypass', 0).reason, 'source_changed_during_scan');
  assert.equal(refreshed.json.cache.status, 'bypass');
  assert.equal(refreshed.json.cache.reason, 'incomplete');
  assert.equal(refreshed.json.tables[0].truncated, true);
  assert.deepEqual(refreshed.json.tables[0].rows, [{ Code: 'New' }]);
  assert.deepEqual(physicalEntries(), oldEntries, 'unverified refresh must not store a new result');
  assert.equal(redis.sourceEntries.size, 1, 'unverified refresh must not store a new source');

  for (const request of [a, b]) {
    const subsequent = await run(request);
    assert.equal(assertSourceCacheTrace(subsequent, 'bypass', 0).reason, 'source_changed_during_scan');
    assert.equal(subsequent.json.cache.status, 'bypass');
    assert.equal(subsequent.json.tables[0].truncated, true);
    assert.deepEqual(subsequent.json.tables[0].rows, [{ Code: 'New' }]);
  }
  assert.equal(reads.length, 13, 'each post-rotation request must actually read and verify its source');
  assert.deepEqual(physicalEntries(), oldEntries, 'the old physical entry remains but is no longer addressable');
});

test('ordinary result refresh fails closed when the access probe cannot address a warm result', async (t) => {
  const redis = await redisFixture(t);
  const code = 'ResultGenerationProbe';
  const spec = { ...sourceCacheParamSpec(), cache: { scopeMode: 'permissionOnly', ttlSeconds: 90 } };
  let probeUnavailable = false;
  let reads = 0;
  const mock = await upstream(t, { [code]: spec }, (url) => {
    if (url.pathname.endsWith('/classes/Asset/attributes')) {
      return probeUnavailable ? { status: 503 } : {
        data: ['Code', 'Description', 'Address'].map((name) => ({ name, type: 'string', active: true }))
      };
    }
    if (!url.pathname.endsWith('/classes/Asset/cards')) return;
    reads++;
    return { data: sourceCacheFixtureRows(probeUnavailable ? 'Bypass' : 'Warm') };
  });
  const a = await backend(t, mock, redis.origin);
  const b = await backend(t, mock, redis.origin);
  const path = sourceCacheRunPath(code, cacheTestNetworkA, { json: '1' });
  const run = (request, target = path) => request(target, { token: 'editor' });
  const warm = await run(a);
  assert.equal(warm.status, 200, JSON.stringify(warm.json));
  assert.equal(warm.json.cache.status, 'miss');
  const generations = () => [...redis.values].filter(([key]) => /:(?:report-source-epoch|runtime-result-generation):/.test(key));
  const before = generations();

  probeUnavailable = true;
  const bypass = await run(b);
  assert.equal(bypass.status, 200, JSON.stringify(bypass.json));
  assert.equal(bypass.json.cache.status, 'bypass');
  assert.deepEqual(bypass.json.tables[0].rows, [{ Code: 'FirstBypass' }]);
  const readsBeforeRefresh = reads;
  const rejected = await run(b, path + '&refresh=1');
  assert.equal(rejected.status, 503, JSON.stringify(rejected.json));
  assert.equal(rejected.json.reason, 'runtime_cache_unavailable');
  assert.equal(reads, readsBeforeRefresh);
  assert.deepEqual(generations(), before);

  probeUnavailable = false;
  const hit = await run(b);
  assert.equal(hit.json.cache.status, 'hit');
  assert.deepEqual(hit.json.tables[0].rows, [{ Code: 'FirstWarm' }]);
});

test('ordinary result generation registry revokes cold builds on template invalidation across BFFs', async (t) => {
  const redis = await redisFixture(t);
  const code = 'ResultGenerationInvalidation';
  const original = sourceCacheParamSpec();
  const next = sourceCacheParamSpec({}, 9);
  const templates = { [code]: original };
  const entered = deferredSignal();
  const release = deferredSignal();
  const mock = await upstream(t, templates, async (url, token, req) => {
    if (req.method === 'PUT' && url.pathname.endsWith('/Cst_QueryTemplate/cards/' + code)) {
      templates[code] = next;
      return { data: templateCard(code, next, true) };
    }
    if (!url.pathname.endsWith('/classes/Asset/cards')) return;
    if (token === 'slow') { entered.resolve(); await release.promise; }
    return { data: sourceCacheFixtureRows(token === 'slow' ? 'Old' : 'New') };
  }, () => 'same-user');
  const a = await backend(t, mock, redis.origin);
  const b = await backend(t, mock, redis.origin);
  const path = sourceCacheRunPath(code, cacheTestNetworkA, { json: '1' });
  const pending = a(path, { token: 'slow' });
  const generationKeys = () => [...redis.values.keys()].filter((key) => key.includes(':runtime-result-generation:'));
  try {
    await Promise.race([entered.promise, pending.then((response) => assert.fail(JSON.stringify(response)))]);
    assert.equal(generationKeys().length, 1);
    const change = await b('/templates/' + code, { token: 'editor', method: 'PUT', body: { code, spec: next } });
    assert.equal(change.status, 200, JSON.stringify(change.json));
    assert.equal(change.json.cacheInvalidation.runtime.complete, true);
    assert.equal(generationKeys().length, 0);
  } finally { release.resolve(); }
  assert.equal((await pending).status, 200);
  assert.ok(![...redis.values.keys()].some((key) => key.includes(':runtime:')));
  const fresh = await a(path, { token: 'editor' });
  assert.equal(fresh.status, 200, JSON.stringify(fresh.json));
  assert.equal(fresh.json.cache.status, 'miss');
  assert.deepEqual(fresh.json.tables[0].rows, [{ Code: 'FirstNew' }]);
});

test('Redis report source reuses a complete CIDR source for a different parameter with fixed expiry and session isolation', async (t) => {
  const redis = await redisFixture(t);
  const spec = sourceCacheParamSpec();
  const { request, reads } = await sourceReadFixture(t, { redis, templates: { WarmSource: spec },
    cards: (_, token) => sourceCacheFixtureRows(token === 'token-b' ? 'Other' : ''), userForToken: () => 'same-user' });
  const run = (network, token = 'token-a', query = {}) => request(sourceCacheRunPath('WarmSource', network, { json: '1', ...query }), { token });
  const first = await run(cacheTestNetworkA);
  assertSourceCacheTrace(first, 'miss', 0);
  assert.equal(first.json.tables[0].rows[0].Code, 'First');
  assert.equal(reads.length, 1);
  const [entry] = redis.sourceEntries.values();
  assert.equal(entry.expiresAt - entry.startedAt, 90_000);
  const second = await run(cacheTestNetworkB);
  assertSourceCacheTrace(second, 'hit', 1);
  assert.equal(second.json.tables[0].rows[0].Code, 'Second');
  assert.equal(reads.length, 1);
  assert.equal(second.json.cache.expiresAt, first.json.cache.expiresAt);
  assert.equal(second.json.cache.expiresAt, new Date(entry.expiresAt).toISOString());
  assert.equal(redis.sourceEvents.filter((event) => event === 'store').length, 1);

  const otherSession = await run(cacheTestNetworkB, 'token-b', { maxRows: '15' });
  assertSourceCacheTrace(otherSession, 'miss', 0);
  assert.equal(otherSession.json.tables[0].rows[0].Code, 'SecondOther');
  assert.equal(reads.length, 2);

  const forced = await request(sourceCacheRunPath('WarmSource', cacheTestNetworkB, { json: '1' }), {
    token: 'token-a', method: 'POST', body: { params: { network: cacheTestNetworkB }, forceRefresh: true }
  });
  assertSourceCacheTrace(forced, 'miss', 0);
  assert.equal(reads.length, 3);
  redis.faults.sourceTimeOffset = 91_000;
  const expired = await run('203.0.113.0/24');
  assertSourceCacheTrace(expired, 'miss', 0);
  assert.equal(reads.length, 4);
});

// The common upstream only emits meta.total. This fixture controls offsets on card lists.
async function cardOffsetFixture(t, read, { scanLimit = 8, maxRestCallsDefault = 1000, verified = false } = {}) {
  const redis = await redisFixture(t);
  const code = 'CardOffsets';
  const spec = sourceCacheParamSpec({}, scanLimit);
  const reads = [];
  const server = http.createServer((req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://fixture');
    let data = [];
    let meta;
    let status = 200;
    if (pathname.endsWith('/sessions/current')) data = { username: 'editor', role: 'Reader' };
    if (pathname.endsWith('/Cst_QueryTemplate/cards')) data = [templateCard(code, spec, true)];
    if (pathname.endsWith('/Cst_QueryToolConfig/cards')) data = [{ _id: 1, Code: ROOT, RootCode: ROOT, Active: true,
      RuntimeConfigJson: JSON.stringify({ executionLimits: { maxRestCallsDefault } }) }];
    if (pathname.endsWith('/classes')) data = [{ name: 'Asset', active: true }];
    if (pathname.endsWith('/classes/Asset')) data = { name: 'Asset', active: true, _can_read: true };
    if (pathname.endsWith('/attributes')) data = ['Code', 'Description', 'Address'].map((name) => ({
      name, type: name === 'Address' ? 'ipAddress' : 'string', active: true, _can_read: true
    }));
    if (pathname.endsWith('/classes/Asset/cards')) {
      const start = Number(searchParams.get('start'));
      const limit = Number(searchParams.get('limit'));
      reads.push([start, limit]);
      ({ data = [], meta = { start }, status = 200 } = read(start, limit, reads.length));
    }
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ success: status === 200, data, meta: meta || { total: data.length ?? 1 } }));
  });
  const port = await listen(server);
  t.after(() => close(server));
  const request = await backend(t, 'http://127.0.0.1:' + port, redis.origin, {
    CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: verified ? '1' : '0',
    CMDP_REPORT_REST_CAP: String(maxRestCallsDefault)
  });
  const run = (network = cacheTestNetworkA, query = {}) =>
    request(sourceCacheRunPath(code, network, { json: '1', ...query }), { token: 'editor' });
  return { redis, reads, run };
}

test('card lists without total confirm a short page and reread a nonempty probe before caching', async (t) => {
  const records = sourceCacheFixtureRows('');
  const { redis, reads, run } = await cardOffsetFixture(t, (start) => ({ data: records.slice(start, start + 1), meta: {} }));
  const cold = await run(cacheTestNetworkB);
  assertSourceCacheTrace(cold, 'miss', 0);
  assert.deepEqual(cold.json.tables[0].rows, [{ Code: 'Second' }]);
  const scan = [[0, 8], [1, 1], [1, 7], [2, 1]];
  assert.deepEqual(reads, [...scan, ...scan]);
  assert.equal(redis.sourceEntries.size, 1);
  const warm = await run();
  assertSourceCacheTrace(warm, 'hit', scan.length);
  assert.deepEqual(warm.json.tables[0].rows, [{ Code: 'First' }]);
  assert.equal(reads.length, 8);
  const direct = await run(cacheTestNetworkB, { noCache: '1' });
  assert.deepEqual(direct.json.tables, cold.json.tables);
  assert.deepEqual(reads.slice(8), scan);
  assert.equal(redis.sourceEvents.filter((event) => event === 'store').length, 1);
});

test('card lists with total continue past a short page without probing', async (t) => {
  const records = sourceCacheFixtureRows('');
  const { reads, run } = await cardOffsetFixture(t, (start) => ({
    data: records.slice(start, start + 1), meta: { total: records.length }
  }));
  const cold = await run(cacheTestNetworkB);
  assertSourceCacheTrace(cold, 'miss', 0);
  assert.deepEqual(cold.json.tables[0].rows, [{ Code: 'Second' }]);
  assertSourceCacheTrace(await run(), 'hit', 2);
  assert.deepEqual(reads, [[0, 8], [1, 7], [0, 8], [1, 7]]);
  const direct = await run(cacheTestNetworkB, { noCache: '1' });
  assert.deepEqual(direct.json.tables, cold.json.tables);
  assert.deepEqual(reads.slice(4), [[0, 8], [1, 7]]);
});

test('card lists without total confirm an exact scan boundary with one empty probe', async (t) => {
  const records = sourceCacheFixtureRows('');
  const { reads, run } = await cardOffsetFixture(t, (start, limit) => ({ data: records.slice(start, start + limit) }), { scanLimit: 2 });
  assertSourceCacheTrace(await run(), 'miss', 0);
  assertSourceCacheTrace(await run(cacheTestNetworkB), 'hit', 2);
  assert.deepEqual(reads, [[0, 2], [2, 1]]);
});

test('card lists without total use an empty continuation as the final probe at exact REST budget', async (t) => {
  const records = sourceCacheFixtureRows('');
  const { reads, run } = await cardOffsetFixture(t, (start) => ({
    data: records.slice(start, start + 1), meta: { start, limit: 1 }
  }), { maxRestCallsDefault: 4 });
  for (const query of [{}, { noCache: '1' }]) {
    const before = reads.length;
    const response = await run(cacheTestNetworkB, query);
    assert.equal(response.status, 200, JSON.stringify(response.json));
    if (!query.noCache) assert.equal(assertSourceCacheTrace(response, 'bypass', 0).reason, 'source_verification_unavailable');
    assert.deepEqual(response.json.tables[0].rows, [{ Code: 'Second' }]);
    assert.equal(response.json.tables[0].truncated, false);
    assert.deepEqual(reads.slice(before), [[0, 8], [1, 1], [2, 1]]);
  }
});

test('card lists charge mandatory probes and continuations to the same REST budget with and without caching', async (t) => {
  const records = sourceCacheFixtureRows('');
  for (const [total, scan] of [
    [2, [[0, 8]]],
    [undefined, [[0, 8]]],
    [undefined, [[0, 8], [1, 1]]],
    [undefined, [[0, 8], [1, 1], [1, 7]]]
  ]) {
    const maxRestCallsDefault = scan.length + 1;
    const { redis, reads, run } = await cardOffsetFixture(t, (start) => ({
      data: records.slice(start, start + 1), meta: { start, total }
    }), { maxRestCallsDefault });
    for (const query of [{}, { noCache: '1' }]) {
      const before = reads.length;
      const response = await run(cacheTestNetworkB, query);
      assert.equal(response.status, 422, JSON.stringify(response.json));
      assert.equal(response.json.code, 'report_execution_limit');
      const [limit] = response.json.diagnostics.limits;
      assert.equal(limit.limitName, 'maxRestCalls');
      assert.equal(limit.observed, maxRestCallsDefault);
      assert.equal(limit.restCallsByOperation.lists, scan.length);
      assert.deepEqual(reads.slice(before), scan);
    }
    assert.equal(redis.sourceEntries.size, 0);
    assert.ok(![...redis.values.keys()].some((key) => key.includes(':runtime:')));
  }
});

test('card lists distinguish a verification budget shortfall from an incomplete scan', async (t) => {
  const records = sourceCacheFixtureRows('');
  const { redis, reads, run } = await cardOffsetFixture(t, (start) => ({
    data: records.slice(start, start + 1)
  }), { verified: true, maxRestCallsDefault: 11 });
  const response = await run(cacheTestNetworkB);
  assert.equal(response.status, 200, JSON.stringify(response.json));
  const { cache, tables } = response.json;
  assert.equal(cache.status, 'bypass');
  assert.equal(cache.sourceDetail.issue, 'verification_budget');
  assert.equal(cache.sourceDetail.requiredCalls, 4);
  assert.equal(cache.sourceDetail.remainingCalls, 3);
  assert.equal(tables[0].truncated, false);
  assert.deepEqual(tables[0].rows, [{ Code: 'Second' }]);
  assert.deepEqual(reads, [[0, 8], [1, 1], [1, 7], [2, 1]]);
  assert.equal(redis.sourceEntries.size, 0);
  const direct = await run(cacheTestNetworkB, { noCache: '1' });
  assert.deepEqual(direct.json.tables, tables);
});

test('card lists distinguish optional verification failure, changed rows and duplicate IDs', async (t) => {
  const [first, second] = sourceCacheFixtureRows('');
  let mode;
  let call;
  const { redis, reads, run } = await cardOffsetFixture(t, (start) => {
    call++;
    if (call === 3 && mode === 'probe_failed') return { status: 400 };
    const card = start ? (mode === 'duplicate_id' ? { ...first, _id: '1' } : second)
      : call === 3 ? { ...first, Code: 'Changed' } : first;
    return { data: [card], meta: { start, total: 2 } };
  }, { verified: true });
  for (mode of ['probe_failed', 'source_changed', 'duplicate_id']) {
    call = 0;
    const before = reads.length;
    const response = await run();
    assert.equal(response.status, 200, JSON.stringify(response.json));
    const { cache, tables } = response.json;
    assert.equal(cache.status, 'bypass', mode);
    assert.equal(cache.sourceDetail.issue, mode);
    assert.equal(tables[0].truncated, mode !== 'probe_failed', mode);
    assert.equal(reads.length - before, mode === 'duplicate_id' ? 2 : 3);
    assert.equal(redis.sourceEntries.size, 0);
    assert.ok(![...redis.values.keys()].some((key) => key.includes(':runtime:')));
    if (mode === 'duplicate_id') {
      assert.deepEqual(tables[0].rows, [{ Code: 'First' }, { Code: 'First' }]);
      call = 0;
      const direct = await run(cacheTestNetworkA, { noCache: '1' });
      assert.deepEqual(direct.json.tables, tables);
    }
  }
});

test('card lists without total reject offset changes on verification and preserve a probe denial', async (t) => {
  const records = sourceCacheFixtureRows('');
  let deny = false;
  const { redis, run } = await cardOffsetFixture(t, (start, limit, call) => {
    if (deny && start) return { status: 403 };
    return { data: records.slice(start, start + 1), meta: call === 5 ? { start: 1 } : { start } };
  });
  const changed = await run();
  assert.equal(assertSourceCacheTrace(changed, 'bypass', 0).reason, 'source_changed_during_scan');
  assert.equal(changed.json.tables[0].truncated, true);
  deny = true;
  assert.equal((await run()).status, 403);
  assert.equal((await run(cacheTestNetworkA, { noCache: '1' })).status, 403);
  assert.equal(redis.sourceEntries.size, 0);
});

test('card lists without total never cache unconfirmed offsets, repeated IDs or failed probes', async (t) => {
  const [first, second] = sourceCacheFixtureRows('');
  let mode;
  const { redis, reads, run } = await cardOffsetFixture(t, (start, limit) => {
    if (!start) return { data: [first], meta: mode === 'repeat' ? {} : { start } };
    if (mode === 'ignored') return { meta: { start: 0 } };
    if (mode === 'repeat') return { data: [first], meta: {} };
    if (mode === 'changed') return { data: limit === 1 ? [second] : [{ ...second, _id: 3 }] };
    if (mode === 'disappeared') return { data: limit === 1 ? [second] : [] };
    if (mode === 'invalid') return { data: [{ Code: 'invalid' }] };
    return { status: 400 };
  });
  for (mode of ['ignored', 'repeat', 'changed', 'disappeared', 'invalid', 'failed']) {
    for (const query of [{}, {}, { noCache: '1' }]) {
      const before = reads.length;
      const response = await run(cacheTestNetworkA, query);
      assert.equal(response.status, 200, mode);
      if (!query.noCache) assert.equal(assertSourceCacheTrace(response, 'bypass', 0).reason, 'incomplete_source', mode);
      assert.equal(response.json.tables[0].truncated, true, mode);
      assert.equal(reads.length - before, ['changed', 'disappeared'].includes(mode) ? 3 : 2, mode);
      if (mode === 'repeat') assert.deepEqual(response.json.tables[0].rows, [{ Code: 'First' }]);
      assert.equal(redis.sourceEntries.size, 0, mode);
    }
  }
});

test('Redis report source never stores a partial scan and does not mask a strict read or Redis failure', async (t) => {
  const redis = await redisFixture(t);
  const { request, reads, draft } = await sourceReadFixture(t, { redis,
    templates: { PartialSource: sourceCacheParamSpec({}, 1), StrictSource: sourceCacheParamSpec(strictSource),
      UnavailableSource: sourceCacheParamSpec(), DisabledSource: { ...sourceCacheParamSpec(), cache: { enabled: false } } },
    cards: () => sourceCacheFixtureRows('') });
  const run = (code, network) => request(sourceCacheRunPath(code, network, { json: '1' }), { token: 'editor' });
  for (const network of [cacheTestNetworkA, cacheTestNetworkB]) {
    assert.equal(assertSourceCacheTrace(await run('PartialSource', network), 'bypass', 0).reason, 'incomplete_source');
  }
  assert.equal(redis.sourceEntries.size, 0);
  assert.equal(reads.length, 2);
  const strict = await run('StrictSource', cacheTestNetworkA);
  assert.equal(strict.status, 422);
  assert.equal(strict.json.code, 'report_source_restriction_required');
  assert.equal(reads.length, 2);

  redis.faults.sourceUnavailable = true;
  const unavailable = await run('UnavailableSource', cacheTestNetworkA);
  assert.equal(assertSourceCacheTrace(unavailable, 'bypass', 0).reason, 'redis_unavailable');
  assert.equal(unavailable.json.tables[0].rows[0].Code, 'First');
  assert.equal(reads.length, 3);
  assert.equal(redis.sourceEntries.size, 0);

  const disabled = await run('DisabledSource', cacheTestNetworkA);
  assert.equal(disabled.status, 200);
  assert.equal(disabled.json.sourceCache, undefined);
  const preview = await draft('preview', sourceCacheParamSpec(), { params: { network: cacheTestNetworkA } });
  assert.equal(preview.status, 200);
  assert.equal(preview.json.result.trace[0].sourceRead.cache, undefined);
});

test('Redis report source shares a complete list between dynamic page preparations and paged refresh rotates its generation', async (t) => {
  const redis = await redisFixture(t);
  const { request, reads } = await sourceReadFixture(t, { redis, templates: { PagedSource: sourceCacheParamSpec({}, 8, PAGED) },
    cards: () => sourceCacheFixtureRows(''), readExtra: (url) => url.pathname.endsWith('/Cst_QueryToolConfig/cards')
      ? { data: [{ Code: ROOT, RuntimeConfigJson: JSON.stringify({ runtimeCache: { refreshCooldownSec: 60 } }) }] }
      : undefined });
  const page = (network) => request('/templates/PagedSource/table-page?' + new URLSearchParams({
    network, cmdpTable: JSON.stringify({ op: 'rows', table: 'items' })
  }), { token: 'editor' });
  assert.equal((await page(cacheTestNetworkA)).status, 200);
  assert.equal(reads.length, 1);
  assert.equal((await page(cacheTestNetworkB)).status, 200);
  assert.equal(reads.length, 1);
  const refresh = () => request(sourceCacheRunPath('PagedSource', cacheTestNetworkA, { cmdpTableShell: '1', refresh: '1' }), { token: 'editor' });
  const refreshed = await refresh();
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.json));
  assert.equal(refreshed.json.cache.status, 'refresh');
  assert.equal((await page(cacheTestNetworkA)).status, 200);
  assert.equal(reads.length, 2);
  const wait = await refresh();
  assert.equal(wait.status, 200);
  assert.equal(wait.json.cache.status, 'refresh-wait');
  assert.ok(Date.parse(wait.json.cache.nextRefreshAllowedAt) > Date.now());
  assert.equal(wait.json.result, undefined);
  assert.equal(reads.length, 2);
  redis.faults.sourceUnavailable = true;
  const unavailable = await refresh();
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.json.reason, 'runtime_cache_unavailable');
  assert.equal(reads.length, 2);
});

test('visibilityHash reads freshly after permissions change without populating Redis source storage', async (t) => {
  const redis = await redisFixture(t);
  let revoke = false;
  const spec = { ...sourceCacheParamSpec(), cache: { scopeMode: 'visibilityHash', ttlSeconds: 90 } };
  const { request } = await sourceReadFixture(t, { redis, templates: { VisibleSource: spec },
    readExtra: (url) => url.pathname.endsWith('/classes/Asset/attributes')
      ? { data: [{ name: 'Address', type: 'string', active: true, _can_read: true }] } : undefined,
    cards: (_, token) => (revoke || token === 'other' ? sourceCacheFixtureRows('').slice(1) : sourceCacheFixtureRows('')) });
  const run = (token) => request(sourceCacheRunPath('VisibleSource', cacheTestNetworkA, { json: '1' }), { token });
  const initial = await run('original');
  assert.equal(initial.status, 200, JSON.stringify(initial.json));
  assert.deepEqual(initial.json.tables[0].rows, [{ Code: 'First' }]);
  assert.equal(initial.json.cache.scopeMode, 'visibilityHash');
  revoke = true;
  const after = await run('original');
  const other = await run('other');
  for (const response of [after, other]) {
    assert.equal(response.status, 200, JSON.stringify(response.json));
    assert.deepEqual(response.json.tables[0].rows, []);
  }
  assert.notEqual(initial.json.cache.key, after.json.cache.key);
  assert.equal(other.json.cache.status, 'hit');
  assert.equal(redis.sourceEntries.size, 0);
});

test('dynamic keyed views inherit the option expiry and reject selection that expires during preparation', async (t) => {
  const redis = await redisFixture(t);
  const keyed = { version: 1, cache: { scopeMode: 'privateUser', ttlSeconds: 1 }, steps: [SELECT], result: { tables: [{
    ...TABLE, presentation: { largeTable: { mode: 'key', selector: {
      kind: 'class', source: 'Target', idField: 'Code', labelField: 'Code', matchField: 'Code'
    } } }
  }] } };
  let lagMs = 0;
  const mock = await upstream(t, { ShortView: keyed, ExpiringSelection: keyed }, async (url) => {
    if (url.pathname.endsWith('/classes/Target/cards')) return { data: [{ _id: 1, Code: 'one' }] };
    if (url.pathname.endsWith('/classes/Asset/cards')) {
      if (lagMs) await new Promise((resolve) => setTimeout(resolve, lagMs));
      return { data: [{ _id: 1, Code: 'one' }] };
    }
  });
  const request = await backend(t, mock, redis.origin);
  const page = (code, query) => request(`/templates/${code}/table-page?` + new URLSearchParams({
    cmdpTable: JSON.stringify({ table: 'items', ...query })
  }), { token: 'editor' });
  const options = await page('ShortView', { op: 'options' });
  assert.equal(options.status, 200, JSON.stringify(options.json));
  const [optionSource] = redis.sourceEntries.values();
  assert.ok(optionSource);
  lagMs = 350;
  const key = options.json.items[0].key;
  const prepared = await page('ShortView', { op: 'rows', key });
  assert.equal(prepared.status, 200, JSON.stringify(prepared.json));
  await new Promise((resolve) => setTimeout(resolve, Math.max(optionSource.expiresAt + 70 - Date.now(), 0)));
  const expired = await page('ShortView', { op: 'rows', key, viewId: prepared.json.viewId });
  assert.equal(expired.status, 409, JSON.stringify(expired.json));

  assert.equal((await page('ExpiringSelection', { op: 'options' })).status, 200);
  lagMs = 1100;
  const expiredDuringBuild = await page('ExpiringSelection', { op: 'rows', key });
  assert.equal(expiredDuringBuild.status, 404, JSON.stringify(expiredDuringBuild.json));
  assert.equal(expiredDuringBuild.json.reason, 'table_key_unavailable');
  assert.equal(expiredDuringBuild.json.diagnostics.selectorOwner.table, 'items');
  assert.equal(expiredDuringBuild.json.viewId, undefined);
});

test('source read pushes typed AND before pagination and keeps both OR branches local', async (t) => {
  const cards = [
    { _id: 501, Code: 'wrong-site', Site: 42, Rank: 7, Enabled: false, Description: 'Keep' },
    { _id: 502, Code: 'wrong-rank', Site: 41, Rank: 8, Enabled: false, Description: 'Keep' },
    { _id: 503, Code: 'wrong-flag', Site: 41, Rank: 7, Enabled: true, Description: 'Keep' },
    { _id: 504, Code: 'id-branch', Site: 41, Rank: 7, Enabled: false, Description: 'discard' },
    { _id: 505, Code: 'text-branch', Site: 41, Rank: 7, Enabled: false, Description: 'keep' },
    { _id: 506, Code: 'no-branch', Site: 41, Rank: 7, Enabled: false, Description: 'discard' }
  ].map((card) => ({ ...card, _Site_description: 'Same display label' }));
  const { reads, draft } = await sourceReadFixture(t, { cards: () => cards });
  const spec = sourceSpec([{ ...SELECT, scanLimit: 3, filterJoin: 'any', filters: [
    eq('Site', 41, { compareAs: 'id' }), eq('Rank', 7), eq('Enabled', false),
    eq('_id', 504, { scope: 'include' }), eq('Description', 'Keep', { scope: 'include' })
  ] }]);
  const response = await draft('preview', spec);
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.deepEqual(response.json.result.tables[0].rows, [{ Code: 'id-branch' }, { Code: 'text-branch' }]);
  assertSourceRead(response.json.result, 'items', 'filtered', 3, 2);
  assert.equal(reads.length, 1);
  assert.equal(reads[0].limit, 3);
  assert.deepEqual(reads[0].terms.slice().sort(), [['Enabled', 'false'], ['Rank', '7'], ['Site', '41']]);
});

const optionalCardId = { cardId: { type: 'integer', required: false } };

test('Extraction and Run select the same IDs for literal and parameter Code, with draft-only filter evidence', async (t) => {
  const input = 'Directum RX';
  const { request, reads } = await sourceReadFixture(t, { cards: () => [
    { _id: 1, Code: input }, { _id: 2, Code: input.toUpperCase() }, { _id: 3, Code: 'Other' }
  ] });
  const preview = async (spec, extraction, params, parameterOverrides) => {
    const response = await request('/draft/preview' + (extraction ? '?includeDiagrams=false&extractionSource=items' : ''), {
      token: 'editor', method: 'POST', body: { template: { code: 'GroupReport', spec }, params, parameterOverrides }
    });
    assert.equal(response.status, 200, JSON.stringify(response.json));
    return response.json.result;
  };
  for (const caseSensitive of [true, false]) {
    for (const operand of [{ value: input }, { valueExpression: '${param.is}' }]) {
      const spec = sourceSpec([{ ...SELECT, filters: [{ path: 'Code', op: 'equals', caseSensitive, ...operand }] }],
        { requireSourceRestriction: false });
      spec.result.tables[0].columns = ['_id', 'Code'];
      spec.params = { is: { type: 'string', required: true, default: 'Old' } };
      const ids = (result) => result.tables[0].rows.map((row) => Number(row._id));
      const run = await preview(spec, false, { is: input });
      const nextRead = reads.length;
      const extracted = await preview(spec, true, { is: input }, ['is']);
      assert.deepEqual(ids(run), caseSensitive ? [1] : [1, 2]);
      assert.deepEqual(ids(extracted), ids(run));
      assert.equal(run.trace[0].sourceRead.filters, undefined);
      assert.deepEqual(reads[nextRead].terms, caseSensitive ? [['Code', input]] : []);
      assert.ok(reads.slice(nextRead + 1).every(({ terms }) => terms.length && terms.every(([field]) => field === 'Id')));
      const [condition] = extracted.trace[0].sourceRead.filters;
      assert.equal(condition.execution, caseSensitive ? 'upstream_and_local' : 'local');
      assert.equal(condition.evaluated, caseSensitive ? 1 : 3);
      assert.equal(condition.matched, ids(run).length);
      if (operand.valueExpression) {
        assert.equal(condition.origin, 'input');
        assert.equal(condition.showInput, true);
        assert.equal(condition.parameterName, 'is');
      }
    }
  }
  const spec = sourceSpec([{ ...SELECT, filters: [
    { path: 'Code', op: 'equals', valueExpression: '${param.is}', skipIfParamMissing: true },
    { path: 'Code', op: 'equals', valueParam: 'accessToken' }
  ] }], { requireSourceRestriction: false });
  spec.params = { is: { type: 'string', required: false }, accessToken: { type: 'string', required: true } };
  const result = await preview(spec, true, { accessToken: input }, ['accessToken']);
  const [skipped, masked] = result.trace[0].sourceRead.filters;
  assert.equal(skipped.execution, 'skipped');
  assert.equal(skipped.evaluated, 0);
  assert.equal(masked.showInput, undefined);
  assert.equal(masked.length, undefined);
  assert.equal(JSON.stringify(result.trace).includes(input), false);
  spec.params.is.default = input;
  const fallback = await preview(spec, true, { is: input, accessToken: input }, ['accessToken']);
  assert.equal(fallback.trace[0].sourceRead.filters[0].origin, 'default');
});

test('selectCards optional parameter: omits missing include rules before AND and OR REST pushdown', async (t) => {
  const { reads, draft } = await sourceReadFixture(t, { cards: () => [
    { _id: 501, Code: 'both', Rank: 7, Site: 41, Enabled: true },
    { _id: 502, Code: 'rank-only', Rank: 7, Site: 42, Enabled: true },
    { _id: 503, Code: 'site-only', Rank: 8, Site: 41, Enabled: true },
    { _id: 504, Code: 'neither', Rank: 8, Site: 42, Enabled: true },
    { _id: 505, Code: 'disabled', Rank: 7, Site: 41, Enabled: false }
  ] });
  for (const [filterJoin, operand, codes] of [
    ['all', { valueParam: 'cardId' }, ['both']],
    ['any', { valueExpression: '${param.cardId}' }, ['both', 'rank-only', 'site-only']]
  ]) {
    const spec = { ...sourceSpec([{ ...SELECT, scanLimit: 3, filterJoin, filters: [
      eq('Enabled', true),
      { path: '_id', op: 'equals', scope: 'include', skipIfParamMissing: true, ...operand },
      eq('Rank', 7, { scope: 'include' }), eq('Site', 41, { scope: 'include', compareAs: 'id' })
    ] }]), params: optionalCardId };
    const before = reads.length;
    const response = await draft('preview', spec);
    assert.equal(response.status, 200, `${filterJoin}: ${JSON.stringify(response.json)}`);
    assert.deepEqual(response.json.result.tables[0].rows, codes.map((Code) => ({ Code })));
    assertSourceRead(response.json.result, 'items', 'filtered', codes.length, codes.length);
    assert.deepEqual(reads.slice(before).map(({ terms }) => terms), [
      [['Enabled', 'true'], ['Rank', '7'], ['Site', '41']]
    ]);
    const { attribute } = JSON.parse(reads[before].rawFilter);
    assert.equal(attribute.and.length, filterJoin === 'all' ? 3 : 2);
    if (filterJoin === 'any') assert.equal(attribute.and[1].or.length, 2);
  }
});

test('selectCards optional parameter: omits only the missing exclude rule', async (t) => {
  const { reads, draft } = await sourceReadFixture(t, { cards: () => [
    { _id: 501, Code: 'first', Rank: 7, Enabled: true },
    { _id: 502, Code: 'second', Rank: 7, Enabled: true },
    { _id: 503, Code: 'disabled', Rank: 7, Enabled: false },
    { _id: 504, Code: 'outside', Rank: 8, Enabled: true }
  ] });
  const spec = { ...sourceSpec([{ ...SELECT, filters: [
    eq('Rank', 7), eq('Enabled', false, { scope: 'exclude' }),
    { path: '_id', op: 'equals', scope: 'exclude', valueParam: 'cardId', skipIfParamMissing: true }
  ] }]), params: optionalCardId };
  for (const [params, codes] of [[{}, ['first', 'second']], [{ cardId: 501 }, ['second']]]) {
    const response = await draft('preview', spec, { params });
    assert.equal(response.status, 200, JSON.stringify(response.json));
    assert.deepEqual(response.json.result.tables[0].rows, codes.map((Code) => ({ Code })));
    assertSourceRead(response.json.result, 'items', 'filtered', 3, codes.length);
  }
  assert.deepEqual(reads.map(({ terms }) => terms), [[['Rank', '7']], [['Rank', '7']]]);
});

test('selectCards with no filters obeys the source read policy', async (t) => {
  const { reads, draft } = await sourceReadFixture(t, { cards: () => [
    { _id: 501, Code: 'first' }, { _id: 502, Code: '' }
  ] });
  const steps = [{ ...SELECT, filters: [] }];

  const blocked = await draft('preview', sourceSpec(steps));
  assert.equal(blocked.status, 422, JSON.stringify(blocked.json));
  assert.equal(blocked.json.code, 'report_source_restriction_required');
  assert.deepEqual(reads, []);

  const allowed = await draft('preview', sourceSpec(steps, { requireSourceRestriction: false }));
  assert.equal(allowed.status, 200, JSON.stringify(allowed.json));
  assert.deepEqual(allowed.json.result.tables[0].rows, [{ Code: 'first' }, { Code: '' }]);
  assertSourceRead(allowed.json.result, 'items', 'broad', 2, 2);
  assert.deepEqual(reads.map(({ rawFilter }) => rawFilter), [null]);
});

test('selectCards strict diagnostics separates an omitted exclude from a blocking predicate', async (t) => {
  const { reads, draft } = await sourceReadFixture(t, { cards: () => [] });
  const response = await draft('preview', { ...sourceSpec([{ ...SELECT, filters: [
    { path: 'Rank', op: 'equals', scope: 'exclude', valueParam: 'cardId', skipIfParamMissing: true },
    { path: 'Code', op: 'equals', value: 'private-fixture-value' }
  ] }]), params: optionalCardId });
  assert.equal(response.status, 422, JSON.stringify(response.json));
  assert.equal(response.json.code, 'report_source_restriction_required');
  const sourceRead = response.json.diagnostics.sourceRead;
  const { reason, field, operator, conditionIndex, skippedCondition } = sourceRead;
  assert.deepEqual({ reason, field, operator, conditionIndex }, {
    reason: 'case_insensitive_text', field: 'Code', operator: 'equals', conditionIndex: 2
  });
  assert.deepEqual(skippedCondition, { field: 'Rank', operator: 'equals', conditionIndex: 1, parameterName: 'cardId' });
  assert.doesNotMatch(JSON.stringify(sourceRead), /private-fixture-value/);
  assert.deepEqual(reads, []);
});

test('selectCards optional parameter: preserves source policy, defaults and filtered misses', async (t) => {
  const redis = await redisFixture(t);
  const code = 'OptionalSourcePublication';
  const condition = { path: '_id', op: 'equals', valueParam: 'cardId' };
  const makeSpec = (filters, execution = strictSource) => ({
    ...sourceSpec([{ ...SELECT, filters }], execution), params: optionalCardId, publish: STATIC
  });
  const paramsWithDefault = { cardId: { ...optionalCardId.cardId, default: 501 } };
  const optional = { ...condition, skipIfParamMissing: true };
  const spec = makeSpec([optional]);
  const { reads, request, draft } = await sourceReadFixture(t, { redis, templates: { [code]: spec }, cards: () => [
    { _id: 501, Code: 'first' }, { _id: 502, Code: 'second' }
  ] });

  for (const filter of [condition, { ...condition, skipIfParamMissing: false }]) {
    const unguarded = makeSpec([filter]);
    const invalid = await draft('preview', unguarded);
    assert.equal(invalid.status, 400, JSON.stringify(invalid.json));
    assert.ok(invalid.json.errors.some(({ path }) => path === '$.params.cardId.default'));

    const response = await draft('preview', { ...unguarded, params: paramsWithDefault, defaults: { cardId: '' } });
    assert.equal(response.status, 422, JSON.stringify(response.json));
    assert.equal(response.json.code, 'report_source_filter_invalid');
  }
  const mixed = await draft('preview', makeSpec([optional, condition]));
  assert.equal(mixed.status, 422, JSON.stringify(mixed.json));
  assert.equal(mixed.json.code, 'report_source_filter_invalid');

  const exclude = eq('_id', 888, { scope: 'exclude' });
  for (const [response, conditionIndex] of [
    [await draft('preview', makeSpec([exclude, optional])), 2],
    [await publish(request, code, spec), 1]
  ]) {
    assert.equal(response.status, 422, JSON.stringify(response.json));
    assert.equal(response.json.code, 'report_source_restriction_required');
    const diagnostic = response.json.diagnostics?.sourceRead ?? response.json.sourceRead;
    const { reason, parameterName, field, operator, conditionIndex: index } = diagnostic;
    assert.deepEqual({ reason, parameterName, field, operator, conditionIndex: index }, {
      reason: 'optional_parameter_skipped', parameterName: 'cardId', field: '_id', operator: 'equals', conditionIndex
    });
  }
  assert.deepEqual(reads, []);
  assert.equal(redis.commits.length, 0);

  const { execution, ...implicitPolicy } = spec;
  for (const relaxed of [implicitPolicy, makeSpec([optional], { requireSourceRestriction: false })]) {
    const response = await draft('preview', relaxed);
    assert.equal(response.status, 200, JSON.stringify(response.json));
    assert.deepEqual(response.json.result.tables[0].rows, [{ Code: 'first' }, { Code: 'second' }]);
    assertSourceRead(response.json.result, 'items', 'broad', 2, 2);
  }
  assert.deepEqual(reads.splice(0).map(({ rawFilter }) => rawFilter), [null, null]);

  const defaulted = await draft('preview', { ...spec, params: paramsWithDefault });
  assert.equal(defaulted.status, 200, JSON.stringify(defaulted.json));
  assert.deepEqual(defaulted.json.result.tables[0].rows, [{ Code: 'first' }]);
  assertSourceRead(defaulted.json.result, 'items', 'filtered', 1, 1);

  const miss = await draft('preview', makeSpec([optional], { requireSourceRestriction: false }), { params: { cardId: 999 } });
  assert.equal(miss.status, 200, JSON.stringify(miss.json));
  assert.deepEqual(miss.json.result.tables[0].rows, []);
  assertSourceRead(miss.json.result, 'items', 'filtered', 0, 0);
  assert.deepEqual(reads.map(({ terms }) => terms), [[['Id', '501']], [['Id', '999']]]);
});

test('an incomplete selection is not reused as a complete runtime result', async (t) => {
  const redis = await redisFixture(t);
  const spec = { ...sourceSpec([{ ...SELECT, limit: 2 }], { requireSourceRestriction: false }),
    cache: { scopeMode: 'privateUser', ttlSeconds: 90 } };
  let cards = rows('one', 'two', 'three');
  const fixture = await sourceReadFixture(t, { redis, templates: { Incomplete: spec }, cards: () => cards });
  const run = () => fixture.request('/templates/Incomplete/run?cmdpTableShell=1', { token: 'editor' });
  const initial = await run();
  assert.equal(initial.status, 200);
  assert.equal(initial.json.result.tables[0].truncated, true);
  assert.equal(initial.json.cache.status, 'bypass');
  cards = rows('changed', 'two');
  const next = await run();
  assert.equal(next.json.cache.status, 'miss');
  assert.equal(next.json.result.tables[0].rows[0].Code, 'changed');
  assert.equal(next.json.result.tables[0].truncated, false);
  assert.equal((await run()).json.cache.status, 'hit');
});

test('selectCards optional parameter: caches absent and explicit inputs separately in Run', async (t) => {
  const redis = await redisFixture(t);
  const spec = { ...sourceSpec([{ ...SELECT, filters: [
    { path: '_id', op: 'equals', valueParam: 'cardId', skipIfParamMissing: true }
  ] }], { requireSourceRestriction: false }), params: optionalCardId,
    cache: { scopeMode: 'privateUser', ttlSeconds: 90 } };
  const { reads, request } = await sourceReadFixture(t, { redis, templates: { OptionalSourceCache: spec }, cards: () => [
    { _id: 501, Code: 'first' }, { _id: 502, Code: 'second' }
  ] });
  for (const [query, status, codes] of [
    ['', 'miss', ['first', 'second']], ['&cardId=501', 'miss', ['first']],
    ['', 'hit', ['first', 'second']], ['&cardId=501', 'hit', ['first']]
  ]) {
    const response = await request('/templates/OptionalSourceCache/run?json=1' + query, { token: 'editor' });
    assert.equal(response.status, 200, JSON.stringify(response.json));
    assert.equal(response.json.cache.status, status);
    assert.equal(response.json.cache.configuredScopeMode, 'privateUser');
    assert.equal(response.json.cache.resultScopeReason, 'configured_private');
    assert.deepEqual(response.json.tables[0].rows, codes.map((Code) => ({ Code })));
  }
  assert.equal(reads.length, 2);
  assert.equal(reads[0].rawFilter, null);
  assert.deepEqual(reads[1].terms, [['Id', '501']]);
});

test('selectCards optional parameter: cache probes omit only dependencies of the skipped rule', async (t) => {
  const redis = await redisFixture(t);
  const code = 'OptionalProbeDependencies';
  const spec = {
    ...sourceSpec([{ ...SELECT, filters: [
      { path: 'Rank', op: 'equals', valueParam: 'rank', skipIfParamMissing: true }
    ] }], { requireSourceRestriction: false }),
    result: { tables: [{ ...TABLE, columns: ['Code', 'Enabled'] }] },
    params: { rank: { type: 'integer', required: false } },
    cache: { scopeMode: 'permissionOnly', ttlSeconds: 90 }
  };
  let rankReadable = false;
  const projections = [];
  const { request } = await sourceReadFixture(t, {
    redis, templates: { [code]: spec, OptionalVisibility: { ...spec, cache: { ...spec.cache, scopeMode: 'visibilityHash' } } }, cards: () => [
      { _id: 501, Code: 'first', Enabled: true, ...(rankReadable ? { Rank: 7 } : {}) },
      { _id: 502, Code: 'second', Enabled: true, ...(rankReadable ? { Rank: 8 } : {}) }
    ],
    readExtra({ pathname, searchParams }) {
      if (pathname.endsWith('/Asset/attributes')) return { data: [
        { name: 'Code', type: 'string', _can_read: true },
        { name: 'Enabled', type: 'boolean', _can_read: true },
        { name: 'Rank', type: 'integer', _can_read: rankReadable }
      ] };
      const fields = searchParams.get('attributes')?.split(',');
      if (pathname.endsWith('/Asset/cards') && fields) projections.push(fields);
    }
  });
  const run = (query = '') => request(`/templates/${code}/run?json=1${query}`, { token: 'editor' });
  const expectRows = (response, cacheStatus, codes) => {
    assert.equal(response.status, 200, JSON.stringify(response.json));
    assert.equal(response.json.cache.status, cacheStatus);
    assert.deepEqual(response.json.tables[0].rows, codes.map((Code) => ({ Code, Enabled: 'true' })));
  };
  expectRows(await run(), 'miss', ['first', 'second']);
  expectRows(await run(), 'hit', ['first', 'second']);
  assert.ok(projections.some((fields) => fields.includes('Enabled')), 'the output field is still probed');
  assert.ok(projections.every((fields) => !fields.includes('Rank')), 'the skipped filter field must not be probed');

  rankReadable = true;
  const before = projections.length;
  expectRows(await run('&rank=7'), 'miss', ['first']);
  expectRows(await run('&rank=7'), 'hit', ['first']);
  assert.ok(projections.slice(before).some((fields) => fields.includes('Rank')), 'an effective filter field must be probed');
  rankReadable = false;
  const bypassed = await run('&rank=7');
  expectRows(bypassed, 'bypass', []);
  assert.equal(bypassed.json.cache.reason, 'access_probe_unconfirmed');
  assert.equal(bypassed.json.cache.configuredScopeMode, 'permissionOnly');
  assert.equal(bypassed.json.cache.resultScopeReason, undefined);
  expectRows(await run(), 'hit', ['first', 'second']);

  const visible = (query = '') => request('/templates/OptionalVisibility/run?json=1' + query, { token: 'editor' });
  expectRows(await visible(), 'miss', ['first', 'second']);
  expectRows(await visible(), 'hit', ['first', 'second']);
  const denied = await visible('&rank=7');
  assert.equal(denied.status, 403, JSON.stringify(denied.json));
  assert.equal(denied.json.tables, undefined);
  expectRows(await visible(), 'hit', ['first', 'second']);
});

test('selectCards optional parameter: only reads a skipped reference path when a result uses it', async (t) => {
  let detailsRead = 0;
  const { draft } = await sourceReadFixture(t, {
    cards: () => [{ _id: 501, Code: 'first', Rank: 7, Site: 41 }],
    readExtra({ pathname }) {
      if (!pathname.endsWith('/Target/cards/41')) return;
      detailsRead += 1;
      return { data: { _id: 41, Code: 'site' } };
    }
  });
  const spec = {
    ...sourceSpec([{ ...SELECT, filters: [
      eq('Rank', 7),
      { path: 'Site.Code', op: 'equals', valueParam: 'site', skipIfParamMissing: true }
    ] }]),
    params: { site: { type: 'string', required: false } }
  };
  const omitted = await draft('preview', spec);
  assert.equal(omitted.status, 200, JSON.stringify(omitted.json));
  assert.deepEqual(omitted.json.result.tables[0].rows, [{ Code: 'first' }]);
  assert.equal(detailsRead, 0);

  const projected = await draft('preview', { ...spec, result: { tables: [
    { ...spec.result.tables[0], columns: ['Code', 'Site.Code'] }
  ] } });
  assert.equal(projected.status, 200, JSON.stringify(projected.json));
  assert.deepEqual(projected.json.result.tables[0].rows, [{ Code: 'first', 'Site.Code': 'site' }]);
  assert.equal(detailsRead, 1);
});

test('selectCards optional parameter: publishes relaxed input and preserves false and zero as operands', async (t) => {
  const redis = await redisFixture(t);
  const makeSpec = (field, definition, execution) => ({
    ...sourceSpec([{ ...SELECT, filters: [{ path: field, op: 'equals', valueParam: 'input', skipIfParamMissing: true }] }], execution),
    params: { input: { ...definition, required: false } },
    publish: { ...STATIC, paramsMode: 'exact' }
  });
  const templates = {
    OptionalPublishAll: makeSpec('Rank', { type: 'integer' }, { requireSourceRestriction: false }),
    OptionalPublishFalse: makeSpec('Enabled', { type: 'boolean', default: false }, strictSource),
    OptionalPublishZero: makeSpec('Rank', { type: 'integer' }, strictSource)
  };
  const { reads, request } = await sourceReadFixture(t, { redis, templates, cards: () => [
    { _id: 501, Code: 'first', Rank: 0, Enabled: false },
    { _id: 502, Code: 'second', Rank: 1, Enabled: true }
  ] });
  for (const [code, params, expected] of [
    ['OptionalPublishAll', {}, ['first', 'second']],
    ['OptionalPublishFalse', {}, ['first']],
    ['OptionalPublishZero', { input: 0 }, ['first']]
  ]) {
    const response = await publish(request, code, templates[code], 'editor', params);
    assert.equal(response.status, 200, JSON.stringify(response.json));
    assert.deepEqual(response.json.result.tables[0].rows, expected.map((Code) => ({ Code })));
  }
  assert.deepEqual(reads.map(({ terms }) => terms), [[], [['Enabled', 'false']], [['Rank', '0']]]);
});

test('selectCards optional parameter: does not read the child class of an empty driver', async (t) => {
  const { reads, draft } = await sourceReadFixture(t, { cards: (className) => className === 'Target'
    ? [{ _id: 41, Code: 'driver-decoy' }] : [{ _id: 501, Code: 'child-decoy' }] });
  const spec = { ...sourceSpec([
    { ...SELECT, as: 'drivers', className: 'Target', filters: [eq('_id', 999)] },
    { ...SELECT, from: 'drivers', filters: [
      { path: '_id', op: 'equals', valueExpression: '${param.cardId}', skipIfParamMissing: true }
    ] }
  ]), params: optionalCardId };
  const response = await draft('preview', spec);
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.deepEqual(response.json.result.tables.find(({ name }) => name === 'items').rows, []);
  assert.deepEqual(reads.map(({ className, terms }) => [className, terms]), [['Target', [['Id', '999']]]]);
});

test('source read batches typed reference keys and preserves driver order, duplicates and rechecks', async (t) => {
  const { reads, draft } = await sourceReadFixture(t, { cards: (name) => name === 'Target' ? [
    { _id: 41, Code: 'first-driver', Enabled: true },
    { _id: 42, Code: 'second-driver', Enabled: true },
    { _id: 41, Code: 'repeated-driver', Enabled: true }
  ] : [
    { _id: 501, Code: 'first', Site: 41, _Site_description: 'Shared label' },
    { _id: 502, Code: 'second', Site: 42, _Site_description: 'Shared label' },
    { _id: 503, Code: 'decoy', Site: 43, _Site_description: 'Shared label' }
  ] });
  const spec = sourceSpec([
    { ...SELECT, as: 'drivers', className: 'Target', filters: [eq('Enabled', true)] },
    { ...SELECT, from: 'drivers', filters: [{ path: 'Site', op: 'equals', compareAs: 'id', valueExpression: '${previous._id}' }] }
  ]);
  const response = await draft('preview', spec);
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.deepEqual(response.json.result.tables.find(({ name }) => name === 'items').rows,
    [{ Code: 'first' }, { Code: 'second' }, { Code: 'first' }]);
  assert.deepEqual(reads.map(({ className, terms }) => [className, terms]), [
    ['Target', [['Enabled', 'true']]], ['Asset', [['Site', '41'], ['Site', '42']]]
  ]);
});

test('source read normalizes Id, CSV reference lists and bare typed expressions before the REST and local predicates', async (t) => {
  const { reads, draft } = await sourceReadFixture(t, { cards: () => [
    { _id: 501, Code: 'first', Site: 17, Enabled: false },
    { _id: 502, Code: 'second', Site: 21, Enabled: false },
    { _id: 503, Code: 'not selected', Site: 21, Enabled: true }
  ] });
  const make = (filters) => sourceSpec([{ ...SELECT, filters }]);
  for (const field of ['Id', '_id']) {
    const response = await draft('preview', make([eq(field, 501)]));
    assert.equal(response.status, 200, JSON.stringify(response.json));
    assert.deepEqual(response.json.result.tables[0].rows, [{ Code: 'first' }]);
  }
  const spec = make([
    { path: 'Site', op: 'in', compareAs: 'id', valueExpression: '${param.sites}' },
    { path: 'Enabled', op: 'equals', valueExpression: '${param.enabled}' }
  ]);
  for (const sites of ['17, 21', [17, 21]]) {
    const response = await draft('preview', spec, { params: { sites, enabled: false } });
    assert.equal(response.status, 200, JSON.stringify(response.json));
    assert.deepEqual(response.json.result.tables[0].rows, [{ Code: 'first' }, { Code: 'second' }]);
    assert.deepEqual(reads.at(-1).terms, [['Site', '17'], ['Site', '21'], ['Enabled', 'false']]);
  }
  const before = reads.length;
  const invalid = await draft('preview', spec, { params: { sites: '17, invalid', enabled: false } });
  assert.equal(invalid.status, 422, JSON.stringify(invalid.json));
  assert.equal(invalid.json.code, 'report_source_filter_invalid');
  assert.equal(invalid.json.diagnostics.sourceRead.reason, 'invalid_filter_value');
  assert.equal(reads.length, before);
  assert.doesNotMatch(JSON.stringify(invalid.json.diagnostics), /17, invalid/);
});

test('source read leaves an OR with an unresolved operand local and preserves short-circuit evaluation', async (t) => {
  const { reads, draft } = await sourceReadFixture(t, { cards: (name) => name === 'Target'
    ? [{ _id: 41, Code: 'driver', Enabled: true }]
    : [{ _id: 501, Code: 'visible', Rank: 7, Enabled: true }] });
  const spec = sourceSpec([
    { ...SELECT, as: 'drivers', className: 'Target', filters: [eq('Enabled', true)] },
    { ...SELECT, from: 'drivers', filterJoin: 'any', filters: [
      eq('Enabled', true), eq('Rank', 7, { scope: 'include' }),
      { path: 'Rank', op: 'equals', scope: 'include', valueExpression: '${previous.OptionalRank}' }
    ] }
  ]);
  const response = await draft('preview', spec);
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.deepEqual(response.json.result.tables.find(({ name }) => name === 'items').rows, [{ Code: 'visible' }]);
  assert.deepEqual(reads.filter(({ className }) => className === 'Asset').map(({ terms }) => terms), [[['Enabled', 'true']]]);
});

test('source read treats text and reference labels as local and strict policy blocks before any business list', async (t) => {
  const redis = await redisFixture(t);
  const marker = 'fixture-private-filter-value';
  const steps = [{ ...SELECT, filters: [eq('Description', marker), eq('Site', '41')] }];
  const spec = { ...sourceSpec(steps), publish: STATIC };
  const code = 'StrictSourcePublication';
  const { request, reads, draft } = await sourceReadFixture(t, { redis, templates: { [code]: spec }, cards: () => [
    { _id: 501, Code: 'visible', Description: marker.toUpperCase(), Site: 42, _Site_description: '41' },
    { _id: 502, Code: 'other', Description: 'other', Site: 41, _Site_description: 'Head Office' }
  ] });
  const invalid = await draft('validate', sourceSpec(steps, { requireSourceRestriction: 'true' }));
  assert.equal(invalid.status, 400, JSON.stringify(invalid.json));
  assert.ok(invalid.json.errors.some(({ path }) => path === '$.execution.requireSourceRestriction'));
  const blocked = await draft('preview', spec);
  const publication = await publish(request, code, spec);
  const orOnly = await draft('preview', sourceSpec([{ ...SELECT, scanLimit: 2, filterJoin: 'any', filters: [
    eq('_id', 501, { scope: 'include' }), eq('Description', marker, { scope: 'include' })
  ] }]));
  for (const response of [blocked, publication, orOnly]) {
    assert.equal(response.status, 422, JSON.stringify(response.json));
    assert.equal(response.json.code, 'report_source_restriction_required');
    const diagnostics = response.json.diagnostics?.sourceRead ?? response.json.sourceRead;
    assert.ok(diagnostics, JSON.stringify(response.json));
    assert.equal(diagnostics.mode, 'broad');
    assert.match(diagnostics.reason, /^[a-z][a-z0-9_-]*$/);
    assert.deepEqual([diagnostics.upstreamCount, diagnostics.localCount], [0, 0]);
    assert.doesNotMatch(JSON.stringify(diagnostics), /fixture-private-filter-value|filter=|https?:\/\//i);
  }
  assert.deepEqual(reads, []);
  assert.equal(redis.commits.length, 0);

  const implicit = { version: spec.version, steps, result: spec.result, publish: spec.publish };
  for (const relaxed of [implicit, { ...spec, execution: { requireSourceRestriction: false } }]) {
    const response = await draft('preview', relaxed);
    assert.equal(response.status, 200, JSON.stringify(response.json));
    assert.deepEqual(response.json.result.tables[0].rows, [{ Code: 'visible' }]);
    assertSourceRead(response.json.result, 'items', 'broad', 2, 1);
  }
  assert.deepEqual(reads.map(({ rawFilter }) => rawFilter), [null, null]);
});

test('source read diagnoses the blocking text rule and pushes exact strings without a broad retry', async (t) => {
  const needle = 'CaseProbe';
  let reject = false;
  const { reads, draft } = await sourceReadFixture(t, {
    rejectFilter: () => reject,
    cards: () => [
      { _id: 501, Code: needle, Description: 'DEMO' },
      { _id: 502, Code: needle.toLowerCase(), Description: 'demo' }
    ]
  });
  const run = (filters, filterJoin = 'all', params = {}, definitions = {}) =>
    draft('preview', { ...sourceSpec([{ ...SELECT, filters, filterJoin }]), params: definitions }, { params });
  const exact = { path: 'Code', op: 'equals', scope: 'include', valueExpression: '${param.code}', caseSensitive: true };
  const id = eq('_id', 501, { scope: 'include' });
  const definitions = { code: { type: 'string', required: true } };
  const lower = { ...exact, caseSensitive: false };
  const blocked = await run([id, lower], 'any', { code: needle }, definitions);
  assert.equal(blocked.status, 422, JSON.stringify(blocked.json));
  assert.equal(blocked.json.code, 'report_source_restriction_required');
  assert.deepEqual(blocked.json.diagnostics.sourceRead, {
    mode: 'broad', reason: 'case_insensitive_text', stepAlias: 'items', stepType: 'selectCards',
    upstreamCount: 0, localCount: 0, field: 'Code', operator: 'equals', conditionIndex: 2
  });
  assert.doesNotMatch(JSON.stringify([blocked.json.diagnostics, blocked.json.result.trace]), /CaseProbe/);
  const missing = await run([exact], 'all', {}, definitions);
  assert.equal(missing.status, 422, JSON.stringify(missing.json));
  assert.equal(missing.json.code, 'report_source_parameter_required');
  assert.equal(missing.json.diagnostics.sourceRead.reason, 'missing_parameter');
  assert.equal(missing.json.diagnostics.sourceRead.conditionIndex, 1);
  assert.deepEqual(reads, []);

  const success = await run([exact, eq('Description', 'demo')], 'all', { code: needle }, definitions);
  assert.equal(success.status, 200, JSON.stringify(success.json));
  assert.deepEqual(success.json.result.tables[0].rows, [{ Code: needle }]);
  assert.deepEqual(reads.map(({ terms }) => terms), [[['Code', needle]]]);
  const list = await run([{ ...exact, op: 'in', valueExpression: 'CaseProbe,caseprobe' }]);
  assert.equal(list.status, 200, JSON.stringify(list.json));
  assert.deepEqual(reads.at(-1).terms, [['Code', needle], ['Code', needle.toLowerCase()]]);
  const anchored = await run([id, lower], 'all', { code: needle.toLowerCase() }, definitions);
  assert.equal(anchored.status, 200, JSON.stringify(anchored.json));
  assert.deepEqual(anchored.json.result.tables[0].rows, [{ Code: needle }]);
  assert.deepEqual(reads.at(-1).terms, [['Id', '501']]);

  reject = true;
  const failed = await run([exact], 'all', { code: needle }, definitions);
  assert.equal(failed.status, 422, JSON.stringify(failed.json));
  assert.equal(failed.json.code, 'report_source_filter_rejected');
  assert.equal(failed.json.diagnostics.sourceRead.field, 'Code');
  assert.ok(reads.every(({ rawFilter }) => rawFilter !== null));
});

test('source read validates mandatory IDs before reading and keeps diagnostics within the REST budget', async (t) => {
  let attributeCalls = 0;
  let denyAttributes = false;
  const { reads, request, draft } = await sourceReadFixture(t, {
    cards: () => [],
    readExtra: (url) => {
      if (!url.pathname.endsWith('/Asset/attributes')) return;
      attributeCalls++;
      if (denyAttributes) return { status: 403 };
    }
  });
  const missingId = {
    ...sourceSpec([{ ...SELECT, filters: [eq('_id', 501), { path: 'Site', op: 'equals', compareAs: 'id', valueParam: 'site' }] }]),
    params: { site: { type: 'integer', default: 42 } }, defaults: { site: '' }
  };
  const invalid = await draft('preview', missingId);
  assert.equal(invalid.status, 422, JSON.stringify(invalid.json));
  assert.equal(invalid.json.code, 'report_source_filter_invalid');
  assert.equal(invalid.json.diagnostics.sourceRead.conditionIndex, 2);
  const strictText = sourceSpec([{ ...SELECT, filters: [eq('Code', 'ABC')] }]);
  const before = attributeCalls;
  const withinBudget = await request('/draft/preview?includeDiagrams=false&maxRestCalls=1', {
    token: 'editor', method: 'POST', body: { template: { code: 'SourceReadFixture', spec: strictText } }
  });
  assert.equal(withinBudget.status, 422, JSON.stringify(withinBudget.json));
  assert.equal(withinBudget.json.code, 'report_source_restriction_required');
  assert.equal(withinBudget.json.diagnostics.sourceRead.conditionIndex, 1);
  assert.equal(attributeCalls, before);
  denyAttributes = true;
  const noSchema = await draft('preview', strictText);
  assert.equal(noSchema.status, 422, JSON.stringify(noSchema.json));
  assert.equal(noSchema.json.code, 'report_source_restriction_required');
  assert.equal(noSchema.json.diagnostics.sourceRead.reason, 'unsupported_filter');
  assert.equal(attributeCalls, before + 1);
  assert.deepEqual(reads, []);
});

test('source read never falls back to an unfiltered list on a filtered miss or upstream rejection', async (t) => {
  const { reads, draft } = await sourceReadFixture(t, {
    cards: () => [{ _id: 501, Code: 'visible' }],
    rejectFilter: ({ terms }) => terms.some(([field, value]) => field === 'Id' && value === '501') ||
      (terms.some(([field, value]) => field === 'Id' && value === '502') ? { status: 200, success: false } : false)
  });
  const selectById = (path, value) => sourceSpec([{ ...SELECT, filters: [eq(path, value)] }]);
  const empty = await draft('preview', selectById('_id', 999));
  assert.equal(empty.status, 200, JSON.stringify(empty.json));
  assert.deepEqual(empty.json.result.tables[0].rows, []);
  assertSourceRead(empty.json.result, 'items', 'filtered', 0, 0);
  const rejected = await draft('preview', selectById('Id', 501));
  assert.equal(rejected.status, 422, JSON.stringify(rejected.json));
  assert.equal(rejected.json.code, 'report_source_filter_rejected');
  const rejectedBody = await draft('preview', selectById('Id', 502));
  assert.equal(rejectedBody.status, 422, JSON.stringify(rejectedBody.json));
  assert.equal(rejectedBody.json.code, 'report_source_filter_rejected');
  assert.deepEqual(reads.map(({ terms }) => terms), [[['Id', '999']], [['Id', '501']], [['Id', '502']]]);
});

test('source read reuses only identical REST lists within the same execution and current session', async (t) => {
  let revision = 0;
  const { reads, draft } = await sourceReadFixture(t, { cards: (_, token) => [
    { _id: 501, Code: `first-${token}-${revision}`, Rank: 7 },
    { _id: 502, Code: `second-${token}-${revision}`, Rank: 8 }
  ] });
  const selection = (as, rank) => ({ ...SELECT, as, filters: [eq('Rank', rank)] });
  const spec = sourceSpec([selection('first', 7), selection('same', 7), selection('narrowed', 8)]);
  for (const token of ['reader-a', 'reader-b', 'reader-a']) {
    revision += 1;
    const before = reads.length;
    const response = await draft('preview', spec, { token });
    assert.equal(response.status, 200, JSON.stringify(response.json));
    const tables = new Map(response.json.result.tables.map(({ name, rows }) => [name, rows]));
    assert.deepEqual(tables.get('first'), [{ Code: `first-${token}-${revision}` }]);
    assert.deepEqual(tables.get('same'), tables.get('first'));
    assert.deepEqual(tables.get('narrowed'), [{ Code: `second-${token}-${revision}` }]);
    assert.deepEqual(reads.slice(before).map(({ token, terms }) => [token, terms]), [
      [token, [['Rank', '7']]], [token, [['Rank', '8']]]
    ]);
  }
});

test('source read preserves Code and Id pushdown behind a declared class selector in strict mode', async (t) => {
  const records = [{ _id: 501, Code: 'wanted' }, { _id: 502, Code: 'other' }];
  const keyed = (field, source) => ({ ...sourceSpec([SELECT]), result: { tables: [{
    ...TABLE, presentation: { largeTable: { mode: 'key', selector: {
      kind: 'class', source, idField: field, labelField: 'Code', matchField: field
    } } }
  }] } });
  const templates = { KeyByCode: keyed('Code', 'Target'), KeyById: keyed('_id', 'Asset') };
  const { request, reads } = await sourceReadFixture(t, {
    templates, cards: (name) => name === 'Target' ? [{ _id: 41, Code: 'wanted' }] : records
  });
  for (const [code, selectorClass, expected] of [
    ['KeyByCode', 'Target', ['Code', 'wanted']], ['KeyById', 'Asset', ['Id', '501']]
  ]) {
    const page = (query) => togglePage(request, 'templates', code, query, { token: 'reader' });
    const before = reads.length;
    const options = await page({ op: 'options' });
    assert.equal(options.status, 200, JSON.stringify(options.json));
    const key = options.json.items.find(({ label }) => label === 'wanted')?.key;
    assert.ok(key, JSON.stringify(options.json));
    assert.deepEqual(reads.slice(before).map(({ className, rawFilter }) => [className, rawFilter]), [[selectorClass, null]]);
    const selected = await page({ key });
    assert.equal(selected.status, 200, JSON.stringify(selected.json));
    assert.deepEqual(selected.json.table.rows, [{ Code: 'wanted' }]);
    assert.deepEqual(reads.slice(before + 1).map(({ className, terms }) => [className, terms]), [['Asset', [expected]]]);
  }
});

test('source read publication reuses identical lists across selector and paged phases', async (t) => {
  const redis = await redisFixture(t);
  const code = 'MixedSourceReuse';
  const first = { ...SELECT, scanLimit: 5, filters: [eq('Rank', 7)] };
  const spec = { ...sourceSpec([{ ...first, as: 'choices' }, first]), publish: STATIC,
    result: { tables: [{ ...TABLE, presentation: { largeTable: {
      mode: 'key', selector: { kind: 'result', source: 'choices', idField: 'Code', labelField: 'Code', matchField: 'Code' }
    } } }] } };
  const { request, reads } = await sourceReadFixture(t, { redis, templates: { [code]: spec }, cards: () => [
    { _id: 501, Code: 'wanted', Rank: 7 }, { _id: 502, Code: 'other', Rank: 8 }
  ] });
  const published = await publish(request, code, spec);
  assert.equal(published.status, 200, JSON.stringify(published.json));
  const snapshot = await request(`/public-snapshots/${code}/run?cmdpTableShell=1`);
  assert.equal(snapshot.status, 200, JSON.stringify(snapshot.json));
  const response = await fetch(request.origin + '/cmdbuild/custom-api/public-snapshots/' + code + '/run?cmdpTableShell=1');
  await response.text();
  assert.match(response.headers.get('x-cmdp-viewer-context'), /^[a-f0-9]{64}$/);
  const { snapshotRevision } = snapshot.json.tableView;
  assert.equal(snapshotRevision, published.json.cache.snapshotRevision);
  const options = await togglePage(request, 'public-snapshots', code, { op: 'options', snapshotRevision });
  assert.equal(options.status, 200, JSON.stringify(options.json));
  assert.deepEqual(options.json.items.map(({ label }) => label), ['wanted']);
  const page = await togglePage(request, 'public-snapshots', code, { key: options.json.items[0].key, snapshotRevision });
  assert.equal(page.status, 200, JSON.stringify(page.json));
  assert.deepEqual(page.json.table.rows, [{ Code: 'wanted' }]);
  assert.deepEqual(reads.map(({ terms }) => terms), [[['Rank', '7']]]);
});

test('source read publication can reuse an empty cached lookahead at exact REST budget', async (t) => {
  const redis = await redisFixture(t);
  const code = 'SourceLookaheadReuse';
  const first = { ...SELECT, scanLimit: 1, filters: [eq('Rank', 7)] };
  const spec = { ...sourceSpec([{ ...first, as: 'choices' }, first]), publish: STATIC,
    result: { tables: [{ ...TABLE, presentation: { largeTable: {
      mode: 'key', selector: { kind: 'result', source: 'choices', idField: 'Code', labelField: 'Code', matchField: 'Code' }
    } } }] } };
  const { request, reads } = await sourceReadFixture(t, { redis, templates: { [code]: spec }, unknownTotal: true,
    cards: () => [{ _id: 501, Code: 'wanted', Rank: 7 }],
    readExtra: (url) => url.pathname.endsWith('/Cst_QueryToolConfig/cards') ? { data: [
      { _id: 1, Code: ROOT, RootCode: ROOT, Active: true, RuntimeConfigJson: JSON.stringify({ executionLimits: { maxRestCallsDefault: 6 } }) }
    ] } : undefined });
  const response = await publish(request, code, spec);
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.deepEqual(reads.map(({ start, limit }) => [start, limit]), [[0, 1], [1, 1]]);
});

test('source read matches 300 drivers against 15000 cards with 15 filtered source lists', async (t) => {
  const drivers = Array.from({ length: 300 }, (_, index) => ({ _id: index + 1, Code: 'driver', Enabled: true }));
  const cards = Array.from({ length: 15000 }, (_, index) => ({
    _id: index + 1, Code: `asset-${index + 1}`, Site: index % 300 + 1, Enabled: index < 300
  }));
  const { reads, draft } = await sourceReadFixture(t, { cards: (name) => name === 'Target' ? drivers : cards });
  const spec = sourceSpec([
    { ...SELECT, as: 'drivers', className: 'Target', filters: [eq('Enabled', true)] },
    { ...SELECT, from: 'drivers', filters: [
      eq('Enabled', true), { path: 'Site', op: 'equals', compareAs: 'id', valueColumn: '_id' }
    ] }
  ]);
  const response = await draft('preview', spec, { maxRows: 400 });
  assert.equal(response.status, 200, JSON.stringify(response.json).slice(0, 1000));
  assert.deepEqual(response.json.result.tables.find(({ name }) => name === 'items').rows,
    cards.filter(({ Enabled }) => Enabled).map(({ Code }) => ({ Code })));
  assertSourceRead(response.json.result, 'items', 'filtered', 300, 300);
  const lists = reads.filter(({ className }) => className === 'Asset');
  assert.equal(lists.length, 15);
  assert.ok(lists.every(({ terms, rawFilter }) => rawFilter !== null &&
    terms.filter(([field]) => field === 'Site').length === 20));
});

test('source read narrows 15000 cards over eleven key changes and stays within the caller visibility', async (t) => {
  const cards = Array.from({ length: 15000 }, (_, index) => ({
    _id: index + 1, Code: `asset-${index + 1}`, Site: index % 300 + 1
  }));
  const { reads, draft } = await sourceReadFixture(t, {
    cards: (_, token) => token === 'limited' ? cards.filter((card) => Math.floor((card._id - 1) / 300) % 2 === 0) : cards
  });
  const spec = { ...sourceSpec([{ ...SELECT, filters: [{ path: 'Site', op: 'equals', compareAs: 'id', valueParam: 'key' }] }]),
    params: { key: { type: 'integer', required: true } } };
  const durations = [];
  for (let key = 1; key <= 11; key++) {
    const started = performance.now();
    const response = await draft('preview', spec, { params: { key }, maxRows: 70 });
    durations.push(performance.now() - started);
    assert.equal(response.status, 200, JSON.stringify(response.json));
    assert.deepEqual(response.json.result.tables[0].rows.map(({ Code }) => Code),
      cards.filter(({ Site }) => Site === key).map(({ Code }) => Code));
    assertSourceRead(response.json.result, 'items', 'filtered', 50, 50);
  }
  const limited = await draft('preview', spec, { token: 'limited', params: { key: 1 } });
  assert.equal(limited.status, 200, JSON.stringify(limited.json));
  assertSourceRead(limited.json.result, 'items', 'filtered', 25, 25);
  const empty = await draft('preview', spec, { params: { key: 301 } });
  assert.equal(empty.status, 200, JSON.stringify(empty.json));
  assertSourceRead(empty.json.result, 'items', 'filtered', 0, 0);
  const missing = await draft('preview', spec);
  assert.equal(missing.status, 422, JSON.stringify(missing.json));
  assert.equal(missing.json.code, 'report_source_parameter_required');
  assert.equal(reads.length, 13);
  assert.ok(reads.every(({ rawFilter }) => rawFilter !== null));
  durations.sort((a, b) => a - b);
  t.diagnostic(`Synthetic p95 across 11 uncached requests: ${Math.round(durations[Math.ceil(durations.length * 0.95) - 1])} ms`);
});

test('source read reuses anchored relation and detail reads without listing the related class', async (t) => {
  const anchoredReads = [];
  const { reads, draft } = await sourceReadFixture(t, {
    cards: (name) => name === 'Asset' ? [{ _id: 501, Code: 'anchor' }] : [],
    readExtra({ pathname }) {
      if (pathname.endsWith('/Asset/cards/501/relations')) {
        anchoredReads.push('relations');
        return { data: [
          { _id: 1, _sourceType: 'Asset', _sourceId: 501, _destinationType: 'Target', _destinationId: 41, _domain: 'Owns' },
          { _id: 2, _sourceType: 'Asset', _sourceId: 501, _destinationType: 'Target', _destinationId: 42, _domain: 'Other' }
        ] };
      }
      if (pathname.endsWith('/Target/cards/41')) {
        anchoredReads.push('card');
        return { data: { _id: 41, Code: 'related' } };
      }
    }
  });
  const relation = { type: 'expandRelations', from: 'items', domain: 'Owns' };
  const spec = sourceSpec([
    { ...SELECT, filters: [eq('_id', 501)] },
    { ...relation, as: 'related' }, { ...relation, as: 'sameRelated' }
  ]);
  const response = await draft('preview', spec);
  assert.equal(response.status, 200, JSON.stringify(response.json));
  for (const alias of ['related', 'sameRelated']) {
    assert.deepEqual(response.json.result.tables.find(({ name }) => name === alias).rows, [{ Code: 'related' }]);
    assertSourceRead(response.json.result, alias, 'anchored', 2, 1);
  }
  assert.deepEqual(reads.map(({ className, terms }) => [className, terms]), [['Asset', [['Id', '501']]]]);
  assert.deepEqual(anchoredReads, ['relations', 'card']);
});

test('a denied relation read fences a late successful computation across Redis-backed processes', async (t) => {
  const redis = await redisFixture(t);
  const spec = { version: 1, steps: [SELECT, { type: 'expandRelations', as: 'related',
    from: 'items', domain: 'AssetTarget', targetClass: 'Target', targetColumns: ['Code'] }],
    result: { tables: [{ name: 'related', columns: ['Code'] }] } };
  const entered = deferredSignal();
  const release = deferredSignal();
  let allowed = false;
  const mock = await upstream(t, { Related: spec }, async (url, token) => {
    if (url.pathname.endsWith('/classes/Asset/cards')) return { data: rows('asset') };
    if (url.pathname.endsWith('/domains/AssetTarget')) return { data: { name: 'AssetTarget', source: 'Asset', destination: 'Target' } };
    if (url.pathname.endsWith('/classes/Target/cards/1')) return { data: rows('related')[0] };
    if (!url.pathname.endsWith('/relations')) return;
    if (token === 'slow') { entered.resolve(); await release.promise; }
    else if (!allowed) return { status: 403 };
    return { data: [{ domain: 'AssetTarget', _sourceType: 'Asset', _sourceId: 1,
      _destinationType: 'Target', _destinationId: 1, _destinationCode: 'related' }] };
  }, () => 'same-user');
  const a = await backend(t, mock, redis.origin);
  const b = await backend(t, mock, redis.origin);
  const run = (request, token) => request('/templates/Related/run?json=true', { token });
  const pending = run(a, 'slow');
  try {
    await Promise.race([entered.promise, pending.then((response) => assert.fail(JSON.stringify(response)))]);
    const denied = await run(b, 'denied');
    assert.equal(denied.status, 403, JSON.stringify(denied.json));
  } finally { release.resolve(); }
  const stale = await pending;
  assert.equal(stale.status, 403, JSON.stringify(stale.json));
  assert.equal(stale.json.reason, 'data_access_denied');
  assert.deepEqual(redis.events, ['begin', 'begin', 'revoke', 'write-rejected']);
  assert.ok(![...redis.values.keys()].some((key) => key.includes(':runtime:')));
  assert.equal((await run(b, 'denied')).status, 403);
  allowed = true;
  const recovered = await run(b, 'allowed');
  assert.equal(recovered.status, 200, JSON.stringify(recovered.json));
  assert.equal(recovered.json.cache.status, 'miss');
  assert.deepEqual(recovered.json.tables[0].rows, [{ Code: 'related' }]);
  assert.equal((await run(a, 'allowed')).json.cache.status, 'hit');
  redis.faults.runtimeRead = true;
  const unavailable = await run(a, 'allowed');
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.json.reason, 'runtime_cache_unavailable');
  assert.doesNotMatch(JSON.stringify(unavailable.json), /fixture backend unavailable/);
});

const ipv4SourceAddress = '192.0.2.10';

function ipv4SourceFixture(t, { readExtra, ...options }) {
  return sourceReadFixture(t, {
    ...options,
    readExtra(url) {
      if (url.pathname.endsWith('/Asset/attributes')) return { data: [
        { name: 'Code', type: 'string', active: true, _can_read: true },
        { name: 'Rank', type: 'integer', active: true, _can_read: true },
        { name: 'Address', type: 'ipAddress', active: true, _can_read: true },
        { name: 'AddressText', type: 'string', active: true, _can_read: true },
        { name: 'Addresses', type: 'ipAddress', multiValued: true, active: true, _can_read: true },
        { name: 'OtherAddresses', type: 'ipAddress', multiple: true, active: true, _can_read: true }
      ] };
      return readExtra?.(url);
    }
  });
}

test('IPv4 source read restricts native equals before pagination and rechecks returned cards', async (t) => {
  const wanted = { _id: 503, Code: 'wanted', Address: ipv4SourceAddress };
  const different = { _id: 501, Code: 'different', Address: '192.0.2.11' };
  const lexicalDecoy = { _id: 502, Code: 'noncanonical', Address: '192.0.2.010' };
  const observed = [];
  let overinclusive = false;
  const { reads, draft } = await ipv4SourceFixture(t, {
    cards: () => [different, lexicalDecoy, wanted],
    readExtra(url) {
      if (!overinclusive || !url.pathname.endsWith('/Asset/cards')) return;
      observed.push(url.searchParams.get('filter'));
      return { data: [lexicalDecoy, wanted], total: 2 };
    }
  });
  const spec = { ...sourceSpec([{ ...SELECT, scanLimit: 2, filters: [
    { path: 'Address', op: 'equals', valueExpression: '${param.address}' }
  ] }]), params: { address: { type: 'string', required: true } } };
  const expectedFilter = { attribute: { simple: { attribute: 'Address', operator: 'equal', value: [ipv4SourceAddress] } } };
  const run = () => draft('preview', spec, { params: { address: ipv4SourceAddress } });

  const filtered = await run();
  assert.equal(filtered.status, 200, JSON.stringify(filtered.json));
  assert.deepEqual(filtered.json.result.tables[0].rows, [{ Code: 'wanted' }]);
  assertSourceRead(filtered.json.result, 'items', 'filtered', 1, 1);
  assert.equal(reads.length, 1);
  assert.equal(reads[0].limit, 2);
  assert.deepEqual(JSON.parse(reads[0].rawFilter), expectedFilter);

  overinclusive = true;
  const rechecked = await run();
  assert.equal(rechecked.status, 200, JSON.stringify(rechecked.json));
  assert.deepEqual(rechecked.json.result.tables[0].rows, [{ Code: 'wanted' }]);
  assertSourceRead(rechecked.json.result, 'items', 'filtered', 2, 1);
  assert.deepEqual(observed.map((filter) => JSON.parse(filter)), [expectedFilter]);
});

test('IPv4 source read keeps a mixed OR local and blocks a strict unanchored OR without scanning', async (t) => {
  const { reads, draft } = await ipv4SourceFixture(t, { cards: () => [
    { _id: 501, Code: 'native', Address: ipv4SourceAddress, Rank: 7 },
    { _id: 502, Code: 'text', AddressText: ipv4SourceAddress, Rank: 7 },
    { _id: 503, Code: 'neither', Address: '192.0.2.11', Rank: 7 }
  ] });
  const branches = ['Address', 'AddressText'].map((field) => eq(field, ipv4SourceAddress, { scope: 'include' }));
  const preview = (filters) => draft('preview', sourceSpec([{ ...SELECT, filterJoin: 'any', filters }]));

  const blocked = await preview(branches);
  assert.equal(blocked.status, 422, JSON.stringify(blocked.json));
  assert.equal(blocked.json.code, 'report_source_restriction_required');
  assert.deepEqual(reads, []);

  const anchored = await preview([eq('Rank', 7), ...branches]);
  assert.equal(anchored.status, 200, JSON.stringify(anchored.json));
  assert.deepEqual(anchored.json.result.tables[0].rows, [{ Code: 'native' }, { Code: 'text' }]);
  assertSourceRead(anchored.json.result, 'items', 'filtered', 3, 2);
  assert.deepEqual(reads.map(({ terms }) => terms), [[['Rank', '7']]]);
});

test('IPv4 source read never scans without a filter after upstream rejection', async (t) => {
  const { reads, draft } = await ipv4SourceFixture(t, {
    cards: () => [{ _id: 501, Code: 'native', Address: ipv4SourceAddress }],
    rejectFilter: () => ({ status: 422 })
  });
  for (const requireSourceRestriction of [true, false]) {
    const spec = sourceSpec([{ ...SELECT, filters: [eq('Address', ipv4SourceAddress)] }], { requireSourceRestriction });
    const before = reads.length;
    const rejected = await draft('preview', spec);
    assert.equal(rejected.status, 422, JSON.stringify(rejected.json));
    assert.equal(rejected.json.code, 'report_source_filter_rejected');
    assert.equal(rejected.json.diagnostics.sourceRead.reason, 'upstream_rejected_filter');
    const attempts = reads.slice(before);
    assert.ok(attempts.length > 0);
    assert.ok(attempts.every(({ rawFilter }) => rawFilter && rawFilter === attempts[0].rawFilter));
    assert.deepEqual(attempts[0].terms, [['Address', ipv4SourceAddress]]);
  }
});

test('IPv4 source read leaves noncanonical operands and non-native predicates local', async (t) => {
  const noncanonical = '192.0.2.010';
  const { reads, draft } = await ipv4SourceFixture(t, { cards: () => [
    { _id: 501, Code: 'native', Address: ipv4SourceAddress, AddressText: ipv4SourceAddress },
    { _id: 502, Code: 'noncanonical', Address: noncanonical }
  ] });
  const preview = (filter, execution) => draft('preview', sourceSpec([{ ...SELECT, filters: [filter] }], execution));
  const localPredicates = [
    ...[noncanonical, ` ${ipv4SourceAddress}`, `${ipv4SourceAddress}\n`, `${ipv4SourceAddress}/32`,
      '256.0.2.10', '2001:db8::10', [ipv4SourceAddress], `${ipv4SourceAddress},192.0.2.11`]
      .map((value) => eq('Address', value, { caseSensitive: true })),
    eq('AddressText', ipv4SourceAddress), eq('Site.Address', ipv4SourceAddress), eq('Addresses', ipv4SourceAddress),
    eq('OtherAddresses', ipv4SourceAddress),
    eq('Address', ipv4SourceAddress, { op: 'in', caseSensitive: true }),
    eq('Address', '192.0.2.0/24', { op: 'ipv4InCidr' }), eq('Address', ipv4SourceAddress, { negate: true })
  ];
  for (const filter of localPredicates) {
    const blocked = await preview(filter);
    assert.equal(blocked.status, 422, JSON.stringify({ filter, response: blocked.json }));
    assert.equal(blocked.json.code, 'report_source_restriction_required');
  }
  assert.deepEqual(reads, []);

  const local = await preview(eq('Address', noncanonical), { requireSourceRestriction: false });
  assert.equal(local.status, 200, JSON.stringify(local.json));
  assert.deepEqual(local.json.result.tables[0].rows, [{ Code: 'noncanonical' }]);
  assertSourceRead(local.json.result, 'items', 'broad', 2, 1);
  assert.equal(reads.length, 1);
  assert.equal(reads[0].rawFilter, null);

  const text = await preview(eq('AddressText', ipv4SourceAddress, { caseSensitive: true }));
  assert.equal(text.status, 200, JSON.stringify(text.json));
  assert.deepEqual(text.json.result.tables[0].rows, [{ Code: 'native' }]);
  assert.deepEqual(reads.slice(1).map(({ terms }) => terms), [[['AddressText', ipv4SourceAddress]]]);
});

test('source read uses previous raw reference IDs for REST and local ID filters', async (t) => {
  let invalidDriver = false;
  const { reads, draft } = await sourceReadFixture(t, { cards: (name) => name === 'Target' ? (
    invalidDriver ? [{ _id: 1, Site: { description: '42' }, Enabled: true }] : [
      { _id: 1, Site: 41, _Site_description: '42', Enabled: true },
      { _id: 2, Site: { _id: 43, description: '44' }, Enabled: true }
    ]
  ) : [
    { _id: 501, Code: 'first', Site: 41, Rank: 7 },
    { _id: 502, Code: 'first-label', Site: 42, Rank: 7 },
    { _id: 503, Code: 'second', Site: 43, Rank: 7 },
    { _id: 504, Code: 'second-label', Site: 44, Rank: 7 }
  ] });
  const preview = (operand, localOnly = false) => {
    const filter = { path: 'Site', op: 'equals', compareAs: 'id', ...operand };
    return draft('preview', sourceSpec([
      { ...SELECT, as: 'drivers', className: 'Target', filters: [eq('Enabled', true)] },
      { ...SELECT, from: 'drivers', filters: localOnly
        ? [eq('Rank', 7), { ...filter, scope: 'include' }, eq('Description', 'never', { scope: 'include' })]
        : [filter] }
    ]));
  };
  for (const operand of [{ valueColumn: 'Site' }, { sourceColumn: 'Site' }, { fromColumn: 'Site' },
    { valueExpression: '${previous.Site}' }]) {
    for (const localOnly of [false, true]) {
      const before = reads.length;
      const response = await preview(operand, localOnly);
      assert.equal(response.status, 200, JSON.stringify(response.json));
      assert.deepEqual(response.json.result.tables.find(({ name }) => name === 'items').rows,
        [{ Code: 'first' }, { Code: 'second' }]);
      assertSourceRead(response.json.result, 'items', 'filtered', localOnly ? 4 : 2, 2);
      assert.deepEqual(reads.slice(before).map(({ className, terms }) => [className, terms]), [
        ['Target', [['Enabled', 'true']]], ['Asset', localOnly ? [['Rank', '7']] : [['Site', '41'], ['Site', '43']]]
      ]);
    }
  }
  invalidDriver = true;
  const before = reads.length;
  const invalid = await preview({ valueExpression: '${previous.Site}' });
  assert.equal(invalid.status, 422, JSON.stringify(invalid.json));
  assert.equal(invalid.json.code, 'report_source_filter_invalid');
  assert.deepEqual(reads.slice(before).map(({ className }) => className), ['Target']);
});

test('Redis source cache measures a cold and warm CIDR run for 15000 cards', async (t) => {
  const cards = Array.from({ length: 15000 }, (_, index) => ({
    _id: index + 1, Code: 'asset-' + (index + 1),
    Address: index === 0 ? '192.0.2.7' : index === 14999 ? '198.51.100.8' : '203.0.113.1'
  }));
  const redis = await redisFixture(t);
  const spec = sourceCacheParamSpec({}, 15001);
  const { request, reads } = await sourceReadFixture(t, {
    redis, templates: { LargeSource: spec }, cards: () => cards, env: { CMDP_LARGE_TABLE_MAX_ROWS: '15001' }
  });
  const run = (network) => request(sourceCacheRunPath('LargeSource', network, { json: '1' }), { token: 'editor' });
  const elapsed = async (network) => {
    const start = performance.now();
    const readsBefore = reads.length;
    const response = await run(network);
    return { ms: Math.round(performance.now() - start), lists: reads.length - readsBefore, response };
  };
  const cold = await elapsed(cacheTestNetworkA);
  const warm = await elapsed(cacheTestNetworkB);
  assertSourceCacheTrace(cold.response, 'miss', 0);
  assertSourceCacheTrace(warm.response, 'hit', 15);
  assert.deepEqual(cold.response.json.tables[0].rows, [{ Code: 'asset-1' }]);
  assert.deepEqual(warm.response.json.tables[0].rows, [{ Code: 'asset-15000' }]);
  assert.deepEqual([cold.lists, warm.lists], [30, 0]);
  t.diagnostic(`15000 synthetic cards; cold ${cold.ms} ms/${cold.lists} lists, warm ${warm.ms} ms/${warm.lists} lists`);
});

test('Redis skips both source and result entries if verification observes changed values at the same total', async (t) => {
  const records = Array.from({ length: 1001 }, (_, index) => ({
    _id: index + 1, Code: 'before-' + (index + 1), Address: index === 0 ? '192.0.2.7' : '203.0.113.1'
  }));
  const redis = await redisFixture(t);
  let page = 0;
  const { request, reads } = await sourceReadFixture(t, {
    redis, templates: { ChangedSource: sourceCacheParamSpec({}, 1100) },
    cards: () => ++page === 3 ? [{ ...records[0], Code: 'changed-on-verification' }, ...records.slice(1)] : records
  });
  const run = () => request(sourceCacheRunPath('ChangedSource', cacheTestNetworkA, { json: '1' }), { token: 'editor' });
  const rejected = await run();
  assert.equal(assertSourceCacheTrace(rejected, 'bypass', 0).reason, 'source_changed_during_scan');
  assert.equal(rejected.json.tables[0].truncated, true);
  assert.deepEqual(rejected.json.tables[0].rows, [{ Code: 'before-1' }]);
  assert.deepEqual(reads.map(({ start, limit }) => [start, limit]), [[0, 1000], [1000, 100], [0, 1000]]);
  assert.equal(redis.sourceEntries.size, 0);
  const retried = await run();
  assertSourceCacheTrace(retried, 'miss', 0);
  assert.equal(reads.length, 7, 'same params must not hit a derived result left by the unverified run');
  assert.equal(redis.sourceEntries.size, 1);
});

test('Redis does not exceed the REST budget to verify a source or mask a verification access denial', async (t) => {
  const records = Array.from({ length: 1001 }, (_, index) => ({
    _id: index + 1, Code: 'asset-' + (index + 1), Address: index === 0 ? '192.0.2.7' : '203.0.113.1'
  }));
  for (const deny of [false, true]) {
    const redis = await redisFixture(t);
    let assetReads = 0;
    const { request, reads } = await sourceReadFixture(t, {
      redis, templates: { GuardedSource: sourceCacheParamSpec({}, 1100) }, cards: () => records,
      env: { CMDP_REPORT_REST_CAP: deny ? '10000' : '3' },
      readExtra: (url) => {
        if (!deny && url.pathname.endsWith('/Cst_QueryToolConfig/cards')) {
          return { data: [{ Code: ROOT, RuntimeConfigJson: JSON.stringify({ executionLimits: { maxRestCallsDefault: 3 } }) }] };
        }
        if (deny && url.pathname.endsWith('/classes/Asset/cards') && ++assetReads === 3) return { status: 403 };
      }
    });
    const response = await request(sourceCacheRunPath('GuardedSource', cacheTestNetworkA, { json: '1' }), { token: 'editor' });
    if (deny) assert.equal(response.status, 403, JSON.stringify(response.json));
    else assert.equal(assertSourceCacheTrace(response, 'bypass', 0).reason, 'source_verification_unavailable');
    assert.equal(reads.length, 2);
    assert.equal(redis.sourceEntries.size, 0);
  }
});

// Shared source lease contention and fences for pinned views and publications.
test('shared source refresh waits with metadata and rejects a scan started before its boundary', async (t) => {
  const redis = await redisFixture(t);
  const code = 'PinnedSourceRace';
  const spec = { ...sourceCacheParamSpec(), cache: { scopeMode: 'permissionOnly', ttlSeconds: 90 } };
  const entered = deferredSignal();
  const waiting = deferredSignal();
  const release = deferredSignal();
  const scans = [];
  let tag = 'Old';
  const mock = await upstream(t, { [code]: spec }, async (url) => {
    if (url.pathname.endsWith('/Asset/attributes')) return { data: ['Code', 'Address'].map((name) => ({ name, type: 'string', active: true })) };
    if (!url.pathname.endsWith('/Asset/cards')) return;
    const captured = tag;
    if (Number(url.searchParams.get('limit')) > 1) {
      scans.push(captured);
      if (captured === 'Old') { entered.resolve(); await release.promise; }
    }
    return { data: sourceCacheFixtureRows(captured) };
  });
  const env = sharedSourceEnv('Asset');
  const a = await backend(t, mock, redis.origin, env);
  const b = await backend(t, mock, redis.origin, env);
  const path = sourceCacheRunPath(code, cacheTestNetworkA, { json: '1' });
  const initial = a(path, { token: 'editor' });
  let refresh;
  try {
    await Promise.race([entered.promise, initial.then((r) => assert.fail(JSON.stringify(r)))]);
    const before = redis.sourceEvents.length;
    tag = 'New';
    let polls = 0;
    redis.faults.onSourceMetadata = () => { if (++polls === 2) waiting.resolve(); };
    refresh = b(path + '&refresh=1', { token: 'editor' });
    await Promise.race([waiting.promise, refresh.then((r) => assert.fail(JSON.stringify(r)))]);
    assert.deepEqual(redis.sourceEvents.slice(before), ['miss'], 'wait polls must not read or extend payloads');
    assert.deepEqual(scans, ['Old'], 'refresh must wait for the current lease owner');
  } finally { release.resolve(); }
  await initial;
  const refreshed = await refresh;
  assertSharedSourceEvidence(refreshed, 'items', 'miss', 0);
  assert.deepEqual(refreshed.json.tables[0].rows, [{ Code: 'FirstNew' }]);
  assert.deepEqual(scans, ['Old', 'New']);
});

test('shared source expiry during dynamic page preparation prevents issuing a view', async (t) => {
  const redis = await redisFixture(t);
  const code = 'PinnedPageExpiry';
  const spec = { ...sourceCacheParamSpec({}, 8, PAGED), cache: { scopeMode: 'permissionOnly', ttlSeconds: 90 } };
  const { request } = await sourceReadFixture(t, { redis, env: sharedSourceEnv('Asset'), templates: { [code]: spec },
    cards: () => sourceCacheFixtureRows('') });
  // Advance past freshness at the fence, while the payload is still retained.
  redis.faults.onSourceCheck = () => { redis.faults.sourceTimeOffset = 31_000; };
  const response = await request(`/templates/${code}/table-page?` + new URLSearchParams({
    network: cacheTestNetworkA, cmdpTable: JSON.stringify({ table: 'items', op: 'rows' })
  }), { token: 'editor' });
  assert.equal(redis.sourceEntries.size, 1);
  assert.equal(response.status, 409, JSON.stringify(response.json));
  assert.equal(response.json.reason, 'table_view_expired');
  assert.equal(response.json.viewId, undefined);
});

test('shared source fallback is scoped to the source, not the entire build', async (t) => {
  const cache = { scopeMode: 'permissionOnly', ttlSeconds: 90 };
  const base = { ...sourceCacheParamSpec(), cache };
  const [a] = base.steps;
  const both = (second) => ({ ...base, steps: [a, { ...a, as: 'second', ...second }],
    result: { tables: [TABLE, { ...TABLE, name: 'second' }] } });
  const run = (request, code) => request(sourceCacheRunPath(code, cacheTestNetworkA, { json: '1' }), { token: 'editor' });
  await t.test('cached A and legitimately incomplete B may coexist', async (t) => {
    const redis = await redisFixture(t);
    const { request, reads } = await sourceReadFixture(t, { redis, env: sharedSourceEnv('Asset,Target'),
      templates: { WarmPinnedA: base, DistinctSourceBypass: both({ className: 'Target', scanLimit: 2 }) },
      cards: (name) => name === 'Target' ? [...sourceCacheFixtureRows('Target'), { _id: 3, Code: 'Third' }] : sourceCacheFixtureRows('Asset') });
    const warm = await run(request, 'WarmPinnedA');
    assertSharedSourceEvidence(warm, 'items', 'miss', 0);
    assert.deepEqual(warm.json.tables.find(({ name }) => name === 'items')?.rows, [{ Code: 'FirstAsset' }]);
    const response = await run(request, 'DistinctSourceBypass');
    assertSharedSourceEvidence(response, 'items', 'hit', 1);
    assert.equal(response.json.sourceCache.find(({ alias }) => alias === 'second')?.status, 'bypass');
    assert.deepEqual(response.json.tables.find(({ name }) => name === 'second')?.rows, [{ Code: 'FirstTarget' }]);
    assert.equal(reads.filter(({ className, limit }) => className === 'Asset' && limit > 1).length, 1);
    assert.equal(redis.sourceEntries.size, 1);
  });
  await t.test('a missing version of the same source fences the build before REST fallback', async (t) => {
    const redis = await redisFixture(t);
    redis.faults.missPinnedSource = true;
    const { request, reads } = await sourceReadFixture(t, { redis, env: sharedSourceEnv('Asset'),
      templates: { RepeatedPinnedSource: both({}) }, cards: () => sourceCacheFixtureRows('') });
    const response = await run(request, 'RepeatedPinnedSource');
    assert.ok(redis.sourceEvents.includes('pinned-miss'), 'the second read must require the exact pinned version');
    assert.equal(response.status, 409, JSON.stringify(response.json));
    assert.equal(response.json.reason, 'table_view_expired');
    assert.equal(reads.filter(({ limit }) => limit > 1).length, 1, 'no fallback scan for the pinned source');
  });
});

test('shared source version changed at snapshot EVAL prevents publish and shared refresh writes', async (t) => {
  const redis = await redisFixture(t);
  const code = 'PinnedPublication';
  const spec = { ...sourceCacheParamSpec(), publish: SHARED, cache: { scopeMode: 'permissionOnly', ttlSeconds: 90 } };
  const { request } = await sourceReadFixture(t, { redis, env: sharedSourceEnv('Asset'), templates: { [code]: spec },
    cards: () => sourceCacheFixtureRows('') });
  const params = { network: cacheTestNetworkA };
  const initial = await publish(request, code, spec, 'editor', params);
  assert.equal(initial.status, 200, JSON.stringify(initial.json));
  assert.equal(redis.commits.at(-1).outcome, 1);
  assert.ok(redis.sourceEntries.size, 'the publication must pin a shared version');
  const before = await readBaseline(request, code, params);
  const snapshotState = () => [...redis.values].filter(([key]) => /:(snapshot|snapshot-state):/.test(key));
  const snapshotIndexes = () => [...redis.sets].filter(([key]) => key.includes(':snapshot-index:'))
    .map(([key, ids]) => [key, [...ids]]);
  const state = snapshotState();
  const indexes = snapshotIndexes();
  let attempts = 0;
  redis.faults.beforeCommit = () => {
    attempts++;
    for (const entry of redis.sourceEntries.values()) entry.version = randomUUID();
  };
  for (const invoke of [
    () => publish(request, code, spec, 'editor', params),
    () => request(`/templates/${code}/refresh-snapshot?` + new URLSearchParams(params), {
      method: 'POST', token: 'editor',
      body: { expectedMode: 'shared', expectedSnapshotRevision: before.json.snapshotRevision }
    })
  ]) {
    const response = await invoke();
    assert.equal(response.status, 409, JSON.stringify(response.json));
    assert.equal(response.json.reason, 'table_view_expired');
    assert.equal(redis.commits.at(-1).outcome, -2);
    assert.deepEqual(snapshotState(), state);
    assert.deepEqual(snapshotIndexes(), indexes);
  }
  assert.equal(attempts, 2);
  assert.equal(redis.commits.length, 3);
});

test('snapshot source check reports a proven pre-write failure during publish and shared refresh', async (t) => {
  const redis = await redisFixture(t);
  const code = 'SnapshotSourceCheckFailure';
  const spec = { ...sourceCacheParamSpec(), publish: SHARED, cache: { scopeMode: 'permissionOnly', ttlSeconds: 90 } };
  const { request } = await sourceReadFixture(t, { redis, env: { ...sharedSourceEnv('Asset'), CMDP_LOG_LEVEL: 'warn',
    CMDP_DIAGNOSTIC_MODE: 'off' }, templates: { [code]: spec }, cards: () => sourceCacheFixtureRows('') });
  const params = { network: cacheTestNetworkA };
  assert.equal((await publish(request, code, spec, 'editor', params)).status, 200);
  const before = await readBaseline(request, code, params);
  const storage = () => JSON.stringify([
    [...redis.values].filter(([key]) => /:(snapshot|snapshot-state):/.test(key)),
    [...redis.sets].filter(([key]) => key.includes(':snapshot-index:')).map(([key, ids]) => [key, [...ids]])
  ]);
  const original = storage();
  const requestIds = ['snapshot-source-publish-denied', 'snapshot-source-refresh-unavailable'];
  for (const [index, outcome, cause] of [[0, -4, 'access_denied'], [1, -3, 'unavailable']]) {
    redis.faults.sourceCommitFailure = outcome;
    const headers = { 'x-request-id': requestIds[index] };
    const response = index === 0
      ? await request(publishPath(code), { method: 'POST', token: 'editor', headers,
        body: { savedSpecHash: specHash(spec), params, publishBaseline: before.json.publishBaseline } })
      : await request(`/templates/${code}/refresh-snapshot?` + new URLSearchParams(params), { method: 'POST', token: 'editor', headers,
        body: { expectedMode: 'shared', expectedSnapshotRevision: before.json.snapshotRevision } });
    assert.equal(response.status, 503, JSON.stringify(response.json));
    assert.equal(response.json.code, 'snapshot_storage_unavailable');
    const diagnostic = response.json.diagnostics.snapshotStorage;
    assert.equal(diagnostic.phase, 'snapshot_source_check');
    assert.equal(diagnostic.cause, cause);
    assert.equal(diagnostic.operation, 'EVAL');
    assert.deepEqual(request.logs('snapshot.commit_failed').find(({ requestId }) => requestId === requestIds[index])?.snapshotStorage, diagnostic);
    assert.equal(redis.commits.at(-1).outcome, outcome);
    assert.equal(storage(), original);
  }
});

test('pinned selector checks identify the stale owner and distinguish Redis unavailability', async (t) => {
  const redis = await redisFixture(t);
  const code = 'PinnedSelectorOwners';
  const keyed = (name, source, parameter) => ({ ...TABLE, name, presentation: { largeTable: {
    mode: 'key', selector: { kind: 'class', source, parameter, idField: 'Code', labelField: 'Code', matchField: 'Code' }
  } } });
  const spec = {
    version: 1,
    cache: { scopeMode: 'permissionOnly', ttlSeconds: 90 },
    params: { assetCode: { type: 'string', default: 'Asset' }, targetCode: { type: 'string', default: 'Target' } },
    steps: [
      { ...SELECT, filters: [eq('Code', undefined, { valueParam: 'assetCode' })] },
      { ...SELECT, as: 'targets', className: 'Target', filters: [eq('Code', undefined, { valueParam: 'targetCode' })] }
    ],
    result: { tables: [keyed('items', 'Asset', 'assetCode'), keyed('targets', 'Target', 'targetCode')] }
  };
  const { request, reads } = await sourceReadFixture(t, { redis, env: sharedSourceEnv('Asset,Target'),
    templates: { [code]: spec }, cards: (name) => rows(name) });
  const page = (query) => request(`/templates/${code}/table-page?` + new URLSearchParams({
    cmdpTable: JSON.stringify(query)
  }), { token: 'editor' });
  const optionsA = await page({ table: 'items', op: 'options' });
  const optionsB = await page({ table: 'targets', op: 'options' });
  assert.equal(optionsA.status, 200, JSON.stringify(optionsA.json));
  assert.equal(optionsB.status, 200, JSON.stringify(optionsB.json));
  const query = { table: 'items', op: 'rows', key: optionsA.json.items[0].key,
    selections: [['targets', optionsB.json.items[0].key]] };
  const shellUpdate = () => request(`/templates/${code}/run?` + new URLSearchParams({
    cmdpTableShell: '1', cmdpTable: JSON.stringify({ op: 'dependents', changed: ['items'],
      selections: [['items', query.key], ...query.selections] })
  }), { token: 'editor' });
  assert.equal(redis.sourceEntries.size, 2);
  const [, target] = redis.sourceEntries.values();
  const readCount = reads.length;
  redis.faults.sourceUnavailable = true;
  for (const unavailable of [await page(query), await shellUpdate()]) {
    assert.equal(unavailable.status, 503, JSON.stringify(unavailable.json));
    assert.equal(unavailable.json.reason, 'report_source_unavailable');
    assert.equal(unavailable.json.diagnostics?.selectorOwner, undefined);
    assert.doesNotMatch(JSON.stringify(unavailable.json), /optional source cache unavailable/);
  }
  redis.faults.sourceUnavailable = false;
  target.version = randomUUID();
  for (const stale of [await page(query), await shellUpdate()]) {
    assert.equal(stale.status, 404, JSON.stringify(stale.json));
    assert.equal(stale.json.reason, 'table_key_unavailable');
    assert.deepEqual(stale.json.diagnostics.selectorOwner, { table: 'targets', parameter: 'targetCode' });
    assert.equal(stale.json.viewId, undefined);
  }
  assert.equal(reads.length, readCount, 'an invalid selector must fail before reading report rows');
});
