import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { BlockList, isIPv4 } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const upstream = 'http://127.0.0.1:8090';
const rest = '/cmdbuild/services/rest/v3';
const api = '/cmdbuild/custom-api';
const className = 'CmdpIpv4Benchmark';
const sourcePath = `${rest}/classes/${className}/cards`;
const ipField = 'IpAddr';
const scanLimit = 10000;
const pageLimit = 1000;
const ttlSeconds = 120;
const cidrs = ['198.18.1.20/32', '198.18.4.1/32'];
const sampleCodes = ['CMDP-IPV4-00276', 'CMDP-IPV4-01001'];
const cwd = fileURLToPath(new URL('..', import.meta.url));
const emit = (fields) => console.log(JSON.stringify(fields));

class SmokeError extends Error {}
function check(condition, message) {
  if (!condition) throw new SmokeError(message);
}

function request(origin, path, { query = {}, headers = {}, method = 'GET', body, timeout = 15000 } = {}) {
  const url = new URL(path, origin);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  return fetch(url, { method, headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(timeout) });
}

async function readJson(origin, path, options) {
  const response = await request(origin, path, options);
  return { status: response.status, json: await response.json().catch(() => null) };
}

function success(reply, label) {
  check(reply.status >= 200 && reply.status < 300 && reply.json?.success === true, `${label}: HTTP ${reply.status}.`);
  return reply.json;
}

function id(value) {
  const text = String(value);
  check(/^[1-9][0-9]*$/.test(text) && Number.isSafeInteger(Number(text)), 'Invalid or missing card ID.');
  return text;
}

const ids = (rows) => rows.map((row) => id(row._id)).sort();
const leaf = (attribute, value) => ({ simple: { attribute, operator: 'equal', value: [value] } });
const filter = (attribute, values) => JSON.stringify({ attribute: values.length === 1
  ? leaf(attribute, values[0]) : { or: values.map((value) => leaf(attribute, value)) } });

function inSubnet(rows, cidr) {
  const [network, prefix] = cidr.split('/');
  const subnet = new BlockList();
  subnet.addSubnet(network, Number(prefix));
  return ids(rows.filter((row) => {
    const ip = String(row[ipField] ?? '').replace(/\/32$/, '');
    check(isIPv4(ip), 'Benchmark response is missing a valid IPv4 field.');
    return subnet.check(ip);
  }));
}

function connectionConfig() {
  const cookie = process.env.CMDBUILD_COOKIE_HEADER?.split(';').map((item) => item.trim())
    .find((item) => item.startsWith('CMDBuild-Authorization='));
  check(cookie, 'Supply an existing local session via CMDBUILD_COOKIE_HEADER.');
  const token = decodeURIComponent(cookie.slice(cookie.indexOf('=') + 1));
  check(token && !/[\r\n]/.test(token), 'Invalid CMDBuild session cookie.');
  const redisUrl = process.env.CMDBDYNAMIC_REDIS_URL || 'redis://127.0.0.1:6379/0';
  const redis = new URL(redisUrl);
  check(['redis:', 'rediss:'].includes(redis.protocol) && redis.hostname === '127.0.0.1' && (redis.port || '6379') === '6379',
    'Redis must use the local stand at 127.0.0.1:6379.');
  const root = process.env.CMDBDYNAMIC_ROOT || 'Cst_QueryTool';
  check(/^[A-Za-z][A-Za-z0-9_]*$/.test(root), 'Invalid CMDBDYNAMIC_ROOT.');
  return { cookie, token, redisUrl, root };
}

async function listen(server) {
  const ready = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await ready;
  return server.address().port;
}

async function close(server) {
  if (!server?.listening) return;
  const closed = once(server, 'close');
  server.close();
  server.closeAllConnections();
  await closed;
}

function makeRelay({ token, templateCards, configCards, businessReads }) {
  return createServer(async (req, res) => {
    try {
      const target = new URL(req.url, upstream);
      const path = target.pathname.replace(/\/$/, '');
      if (req.method !== 'GET' || target.origin !== upstream || req.headers['cmdbuild-authorization'] !== token) {
        res.writeHead(403).end();
        return;
      }
      const readingSource = path === sourcePath;
      const metadata = path === `${rest}/sessions/current` || path === `${rest}/classes` ||
        /^\/classes\/[A-Za-z][A-Za-z0-9_]*(?:\/attributes)?$/.test(path.slice(rest.length));
      if (!path.startsWith(`${rest}/`) || !(readingSource || metadata || [templateCards, configCards].includes(path))) {
        res.writeHead(405).end();
        return;
      }
      const observed = readingSource ? {} : null;
      if (observed) {
        businessReads.push(observed);
        const start = Number(target.searchParams.get('start') || 0);
        const limit = Number(target.searchParams.get('limit'));
        if (target.searchParams.has('filter') || !Number.isInteger(start) || start < 0 ||
          !Number.isInteger(limit) || limit < 1 || limit > pageLimit || start + limit > scanLimit) {
          res.writeHead(422).end();
          return;
        }
        Object.assign(observed, { start, limit });
      }
      const headers = { accept: 'application/json', 'CMDBuild-Authorization': token };
      if (req.headers['cmdbuild-view']) headers['CMDBuild-View'] = req.headers['cmdbuild-view'];
      const actual = await fetch(target, { headers, redirect: 'error', signal: AbortSignal.timeout(12000) });
      const body = await actual.text();
      if (observed) {
        observed.status = actual.status;
        const json = JSON.parse(body);
        if (json.success === true && Array.isArray(json.data)) {
          observed.rows = json.data.map(({ _id, [ipField]: ip }) => ({ _id, [ipField]: ip }));
          observed.total = Number(json.meta?.total);
        }
      }
      res.writeHead(actual.status, { 'content-type': actual.headers.get('content-type') || 'application/json' }).end(body);
    } catch {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    }
  });
}

function completeSource(reads) {
  let offset = 0;
  const raw = [];
  check(reads.length > 0, 'Cold run made no upstream card-list reads.');
  for (const { status, start, limit, total, rows } of reads) {
    check(status === 200 && start === offset && total === scanLimit && rows?.length > 0 && rows.length <= limit,
      'Cold run did not read contiguous, unfiltered benchmark pages with the expected total.');
    raw.push(...rows);
    offset += rows.length;
  }
  check(raw.length === scanLimit && new Set(ids(raw)).size === scanLimit,
    'Cold run did not read exactly 10,000 distinct authorized benchmark cards.');
  return raw;
}

function startBff(port, relayPort, redisUrl, prefix) {
  const redisEnv = ['CMDBDYNAMIC_REDIS_PASSWORD', 'CMDBDYNAMIC_REDIS_PASSWORD_FILE', 'CMDBDYNAMIC_REDIS_TIMEOUT_MS'];
  const forwarded = Object.fromEntries(redisEnv.filter((name) => process.env[name] !== undefined)
    .map((name) => [name, process.env[name]]));
  const processHandle = spawn(process.execPath, ['scripts/dev-proxy-server.mjs'], {
    cwd, stdio: 'ignore', env: {
      ...forwarded, NODE_ENV: 'test', PROXY_HOST: '127.0.0.1', PROXY_PORT: String(port),
      CMDP_PUBLIC_ORIGIN: `http://127.0.0.1:${port}`, CMDBUILD_ORIGIN: `http://127.0.0.1:${relayPort}`,
      CMDBUILD_RETRY_ENABLED: 'false', CMDBDYNAMIC_REDIS_ENABLED: 'true', CMDBDYNAMIC_REDIS_REQUIRED: 'true',
      CMDBDYNAMIC_REDIS_URL: redisUrl, CMDBDYNAMIC_REDIS_KEY_PREFIX: prefix, CMDP_LOG_LEVEL: 'silent', CMDP_LOG_TARGET: 'stdout'
    }
  });
  let exited = false;
  const done = new Promise((resolve) => {
    const end = () => { exited = true; resolve(); };
    processHandle.once('error', end);
    processHandle.once('close', end);
  });
  return { processHandle, done, exited: () => exited };
}

async function stopBff(child) {
  if (!child || child.exited()) return;
  child.processHandle.kill('SIGTERM');
  const limit = setTimeout(() => child.processHandle.kill('SIGKILL'), 2500);
  try {
    await child.done;
  } finally {
    clearTimeout(limit);
  }
}

async function requireRedis(origin, child) {
  const deadline = Date.now() + 10000;
  for (;;) {
    const live = await readJson(origin, '/health/live', { timeout: 500 }).catch(() => null);
    check(!child.exited() && Date.now() < deadline, 'Ephemeral BFF did not start.');
    if (live?.status === 200 && live.json?.live === true) break;
    await delay(100);
  }
  const redis = await readJson(origin, '/health/redis', { timeout: 4000 });
  check(redis.status === 200 && redis.json?.redis?.ok === true && redis.json.redis.backend === 'redis',
    `Ephemeral BFF Redis unavailable: HTTP ${redis.status}.`);
}

function verifyRun(reply, phase, code, cidr, expected, savedCalls) {
  const json = success(reply, `Saved ${phase} run`);
  const table = json.tables?.find(({ name }) => name === 'items');
  check(json.action === 'run' && json.template?.code === code && json.params?.cidr === cidr &&
    Array.isArray(table?.rows) && table.truncated === false && isDeepStrictEqual(ids(table.rows.map((row) => row.values ?? row)), expected),
    `Saved ${phase} rows differ from the CIDR subset of the observed source.`);
  const resultCache = json.cache;
  const expires = Date.parse(resultCache?.expiresAt);
  const lifetime = expires - Date.parse(resultCache?.generatedAt);
  check(resultCache?.scopeMode === 'privateUser' && resultCache.status === 'miss' && resultCache.backend === 'redis' &&
    expires > Date.now() && lifetime > 0 && lifetime <= ttlSeconds * 1000,
    `Saved ${phase} run did not create a fresh private Redis result bounded by the configured TTL.`);
  const sourceCache = json.sourceCache?.find(({ alias }) => alias === 'items');
  const reason = ['redis_unavailable', 'incomplete_source', 'source_changed_during_scan', 'source_verification_unavailable',
    'row_budget', 'entry_too_large', 'capacity', 'superseded', 'expired']
    .includes(sourceCache?.reason) ? ` (${sourceCache.reason})` : '';
  check(sourceCache?.status === (savedCalls ? 'hit' : 'miss') && sourceCache.savedRestCalls === savedCalls,
    `Saved ${phase} source cache diagnostics did not match the relay${reason}.`);
  return { phase, http: reply.status, rows: table.rows.length, resultCache: resultCache.status,
    expiresAt: resultCache.expiresAt, sourceCache: sourceCache.status, savedRestCalls: sourceCache.savedRestCalls };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') {
    console.log(`Usage: node scripts/smoke-report-source-cache.mjs --live
  --help  Print this help without opening connections or writing anything.
  --live  After integration and approval, create and remove one temporary saved template.

Required: CMDBUILD_COOKIE_HEADER for an existing local session with create/delete access
to the technical template class and read access to CmdpIpv4Benchmark.
Optional: CMDBDYNAMIC_ROOT, CMDBDYNAMIC_REDIS_URL, CMDBDYNAMIC_REDIS_PASSWORD[_FILE].
The fixed stand ports are unchanged. Only the ephemeral BFF uses a fresh Redis prefix.
The cold run reads all 10,000 authorized benchmark cards twice; the warm /32 must read none.
No schema, benchmark data, or existing templates are modified. No Redis flush or scan.`);
    return;
  }
  check(args.length === 1 && args[0] === '--live', 'Explicit --live required. See --help.');
  const { cookie, token, redisUrl, root } = connectionConfig();
  const stamp = randomUUID().replaceAll('-', '');
  const code = `CmdpSourceCache${stamp}`;
  const description = `Temporary report source cache smoke ${randomUUID()}`;
  const prefix = root.endsWith('QueryTool') ? root.slice(0, -'QueryTool'.length) : `${root}_`;
  const templateClass = `${rest}/classes/${prefix}QueryTemplate`;
  const templateCards = `${templateClass}/cards`;
  const configCards = `${rest}/classes/${prefix}QueryToolConfig/cards`;
  const direct = (path, options) => readJson(upstream, path, { ...options,
    headers: { accept: 'application/json', 'CMDBuild-Authorization': token } });
  const session = success(await direct(`${rest}/sessions/current`), 'Current CMDBuild session').data;
  check(typeof session?.username === 'string' && session.username, 'Cannot confirm the current session owner.');

  const sample = success(await direct(sourcePath, { query: { limit: sampleCodes.length, filter: filter('Code', sampleCodes) } }), 'Benchmark sample').data;
  check(Array.isArray(sample) && isDeepStrictEqual(sample.map(({ Code }) => Code).sort(), [...sampleCodes].sort()),
    'The authorized benchmark sample does not contain the expected fixture cards.');
  const expected = sampleCodes.map((name) => [id(sample.find(({ Code }) => Code === name)._id)]);
  check(expected[0][0] !== expected[1][0] && isDeepStrictEqual(cidrs.map((cidr) => inSubnet(sample, cidr)), expected),
    'The two known /32 operands must match one distinct benchmark card each.');
  const permission = success(await direct(templateClass), 'Existing template class').data;
  check(permission?._can_create === true && permission._can_delete === true, 'Session needs template class create and delete permissions.');

  const lookup = async () => {
    const cards = success(await direct(templateCards, { query: { limit: 2, filter: filter('Code', [code]) } }), 'Temporary template lookup').data;
    check(Array.isArray(cards) && cards.length <= 1 && cards.every((row) => row.Code === code), 'Temporary template identity is ambiguous.');
    return cards[0];
  };
  const businessReads = [];
  const relay = makeRelay({ token, templateCards, configCards, businessReads });
  const reservation = createServer();
  let child;
  let attemptedCreate = false;
  let createdId;
  let interrupted = false;
  const interrupt = () => { interrupted = true; };
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  try {
    const relayPort = await listen(relay);
    const port = await listen(reservation);
    await close(reservation);
    const origin = `http://127.0.0.1:${port}`;
    const start = async () => {
      child = startBff(port, relayPort, redisUrl, `cmdp-source-cache-smoke-${stamp}`);
      await requireRedis(origin, child);
    };
    await start();
    check(!await lookup(), 'Temporary template Code already exists; refusing to reuse it.');
    check(!interrupted, 'Smoke interrupted before creating the template.');

    const spec = {
      version: 1, publish: { mode: 'dynamicUser' }, cache: { scopeMode: 'privateUser', ttlSeconds },
      execution: { requireSourceRestriction: false },
      params: { cidr: { type: 'string', required: true } },
      steps: [{ type: 'selectCards', as: 'items', className, scanLimit, filters: [
        { path: ipField, op: 'ipv4InCidr', valueParam: 'cidr' }
      ] }],
      result: { tables: [{ name: 'items', columns: ['_id'] }] }
    };
    emit({ phase: 'create-temporary-template', code });
    attemptedCreate = true;
    // Seed just the card, without the version history written by the Designer API.
    const saved = success(await direct(templateCards, { method: 'POST', body: {
      Code: code, Description: description, Active: true, SpecJson: JSON.stringify(spec), Owner: session.username,
      ParamsSchemaJson: '{}', ResultSchemaJson: '{}', UpdatedAt: new Date().toISOString()
    } }), 'Create temporary template card');
    createdId = id(saved.data?._id ?? saved.data);
    const stored = await lookup();
    check(stored?.Description === description && id(stored._id) === createdId, 'Temporary template readback did not confirm ownership.');

    const run = (cidr) => readJson(origin, `${api}/templates/${code}/run`, {
      query: { root, cidr, json: '1', maxRows: '2' }, headers: { cookie, accept: 'application/json' }, timeout: 70000
    });
    const cold = await run(cidrs[0]);
    success(cold, 'Saved cold run');
    const coldReads = businessReads.length;
    const verificationStart = businessReads.findIndex(({ start }, index) => index > 0 && start === 0);
    check(verificationStart > 0, 'The cold run made no independent verification pass.');
    const raw = completeSource(businessReads.slice(0, verificationStart));
    const repeated = completeSource(businessReads.slice(verificationStart));
    check(isDeepStrictEqual(raw, repeated), 'The two cold reads did not agree.');
    check(isDeepStrictEqual(cidrs.map((cidr) => inSubnet(raw, cidr)), expected),
      'The two known /32 operands did not each match the expected card in the observed raw source.');
    const coldEvidence = verifyRun(cold, 'cold', code, cidrs[0], expected[0], 0);
    emit({ ...coldEvidence, upstreamCardLists: coldReads, rawRows: raw.length });

    // Reuse the Redis prefix and CMDBuild session, but not the first BFF's memory.
    await stopBff(child);
    check(!interrupted, 'Smoke interrupted before the second run.');
    await start();
    const warm = await run(cidrs[1]);
    const warmReads = businessReads.length - coldReads;
    check(warmReads === 0, `Second CIDR made ${warmReads} business card-list reads; expected zero.`);
    const warmEvidence = verifyRun(warm, 'warm', code, cidrs[1], expected[1], verificationStart);
    check(warmEvidence.expiresAt === coldEvidence.expiresAt, 'The second CIDR did not retain the expiry of the cached source.');
    emit({ ...warmEvidence, upstreamCardLists: warmReads, restartedBff: true });
    check(!interrupted, 'Smoke interrupted.');
  } finally {
    try {
      await stopBff(child);
      await close(reservation);
      await close(relay);
      if (attemptedCreate) {
        try {
          const own = await lookup();
          if (own) {
            check(own.Description === description && (!createdId || id(own._id) === createdId), 'Ownership cannot be confirmed.');
            const removed = await direct(`${templateCards}/${id(own._id)}`, { method: 'DELETE' });
            check([200, 204].includes(removed.status) && removed.json?.success !== false, `Delete: HTTP ${removed.status}.`);
            check(!await lookup(), 'Temporary template is still visible.');
          }
          emit({ phase: 'temporary-template-absent', code });
        } catch (error) {
          throw new SmokeError(`Cleanup not confirmed for ${code}. ${error instanceof SmokeError ? error.message : ''}`);
        }
      }
    } finally {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', interrupt);
    }
  }
  check(!interrupted, 'Smoke interrupted.');
  emit({ phase: 'pass', sameSession: true, upstreamCardLists: [businessReads.length, 0] });
}

try {
  await main();
} catch (error) {
  console.error(error instanceof SmokeError ? error.message : 'Report source cache smoke failed (network, configuration, or response error).');
  process.exitCode = 1;
}
