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
const relationDomain = 'C2MTestCIAddressDomain';
const anchorClass = 'C2MTestCI';
const relatedClass = 'C2MTestAddress';
const anchorCards = `${rest}/classes/${anchorClass}/cards`;
const relationPath = (anchor) => `${anchorCards}/${anchor}/relations`;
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

function emitCacheModes(phase, code, result, source) {
  const known = (value, ...values) => values.includes(value) ? value : 'unknown';
  emit({ phase: 'cache-modes', run: phase, code,
    resultMode: known(result?.scopeMode, 'privateUser', 'permissionOnly', 'visibilityHash', 'disabled'),
    resultStatus: known(result?.status, 'miss', 'hit', 'bypass', 'disabled'),
    resultBackend: known(result?.backend, 'redis', 'memory'),
    sourceScope: known(source?.scope, 'shared', 'private'),
    sourceStatus: known(source?.status, 'miss', 'hit', 'bypass'),
    ...(source?.reason ? { sourceReason: known(source.reason, 'redis_unavailable', 'incomplete_source',
      'source_changed_during_scan', 'source_verification_unavailable', 'visibility_unconfirmed',
      'source_wait_timeout', 'row_budget', 'entry_too_large', 'capacity', 'superseded', 'expired') } : {}),
    savedRestCalls: Number.isSafeInteger(source?.savedRestCalls) ? source.savedRestCalls : null });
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

function makeRelay({ token, templateCards, configCards, businessReads, authorizationReads, shared, relations }) {
  return createServer(async (req, res) => {
    try {
      const target = new URL(req.url, upstream);
      const path = target.pathname.replace(/\/$/, '');
      if (req.method !== 'GET' || target.origin !== upstream || req.headers['cmdbuild-authorization'] !== token) {
        res.writeHead(403).end();
        return;
      }
      const readingSource = !relations && path === sourcePath;
      const readingRelations = relations?.paths.has(path);
      const relationProof = relations && [anchorCards, `${rest}/classes/${relatedClass}/cards`,
        `${rest}/domains/${relationDomain}`].includes(path);
      const metadata = path === `${rest}/sessions/current` || path === `${rest}/classes` ||
        /^\/classes\/[A-Za-z][A-Za-z0-9_]*(?:\/attributes)?$/.test(path.slice(rest.length));
      if (!path.startsWith(`${rest}/`) || !(readingSource || readingRelations || relationProof || metadata ||
        [templateCards, configCards].includes(path))) {
        res.writeHead(405).end();
        return;
      }
      if (readingRelations) relations.reads.push(path);
      const query = target.searchParams;
      const projection = query.get('attrs') ?? query.get('attributes');
      // Both the finished-result precheck and the source proof sample at most one card.
      const authorizationProbe = shared && readingSource && !query.has('filter') &&
        (!query.has('start') || query.get('start') === '0') &&
        query.get('limit') === '1' && [null, '_id', ipField].includes(projection);
      if (authorizationProbe) authorizationReads.count += 1;
      const observed = readingSource && !authorizationProbe ? {} : null;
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

function startBff(port, relayPort, redisUrl, prefix, shared, relations) {
  const redisEnv = ['CMDBDYNAMIC_REDIS_PASSWORD', 'CMDBDYNAMIC_REDIS_PASSWORD_FILE', 'CMDBDYNAMIC_REDIS_TIMEOUT_MS'];
  const forwarded = Object.fromEntries(redisEnv.filter((name) => process.env[name] !== undefined)
    .map((name) => [name, process.env[name]]));
  const processHandle = spawn(process.execPath, ['scripts/dev-proxy-server.mjs'], {
    cwd, stdio: 'ignore', env: {
      ...forwarded, NODE_ENV: 'test', PROXY_HOST: '127.0.0.1', PROXY_PORT: String(port),
      CMDP_PUBLIC_ORIGIN: `http://127.0.0.1:${port}`, CMDBUILD_ORIGIN: `http://127.0.0.1:${relayPort}`,
      CMDBUILD_RETRY_ENABLED: 'false', CMDBDYNAMIC_REDIS_ENABLED: 'true', CMDBDYNAMIC_REDIS_REQUIRED: 'true',
      CMDBDYNAMIC_REDIS_URL: redisUrl, CMDBDYNAMIC_REDIS_KEY_PREFIX: prefix, CMDP_LOG_LEVEL: 'silent', CMDP_LOG_TARGET: 'stdout',
      ...(shared ? { CMDBDYNAMIC_SHARED_REPORT_SOURCE_CLASSES: className,
        CMDBDYNAMIC_SHARED_REPORT_SOURCE_RETENTION_SEC: String(ttlSeconds) } : {}),
      ...(relations ? { CMDBDYNAMIC_SHARED_REPORT_SOURCE_CLASSES: `${anchorClass},${relatedClass}`,
        CMDBDYNAMIC_SHARED_REPORT_SOURCE_DOMAINS: relationDomain,
        CMDBDYNAMIC_SHARED_REPORT_SOURCE_RETENTION_SEC: String(ttlSeconds) } : {})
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

function verifyRun(reply, phase, code, cidr, expected, savedCalls, shared) {
  const json = success(reply, `Saved ${phase} run`);
  const resultCache = json.cache;
  const sourceCache = json.sourceCache?.find(({ alias }) => alias === 'items');
  const table = json.tables?.find(({ name }) => name === 'items');
  check(json.action === 'run' && json.template?.code === code && json.params?.cidr === cidr &&
    Array.isArray(table?.rows) && table.truncated === false && isDeepStrictEqual(ids(table.rows.map((row) => row.values ?? row)), expected),
    `Saved ${phase} rows differ from the CIDR subset of the observed source.`);
  const expires = Date.parse(resultCache?.expiresAt);
  const lifetime = expires - Date.parse(resultCache?.generatedAt);
  // Shared source opt-in does not share the derived result cache.
  const scopeMode = 'privateUser';
  check(resultCache?.scopeMode === scopeMode && resultCache.status === 'miss' && resultCache.backend === 'redis' &&
    expires > Date.now() && lifetime > 0 && lifetime <= ttlSeconds * 1000,
    `Saved ${phase} run did not create a fresh ${scopeMode} Redis result bounded by the configured TTL.`);
  const reason = ['redis_unavailable', 'incomplete_source', 'source_changed_during_scan', 'source_verification_unavailable',
    'row_budget', 'entry_too_large', 'capacity', 'superseded', 'expired']
    .includes(sourceCache?.reason) ? ` (${sourceCache.reason})` : '';
  check(sourceCache?.status === (savedCalls ? 'hit' : 'miss') && sourceCache.savedRestCalls === savedCalls &&
    (!shared || sourceCache.scope === 'shared' && sourceCache.freshUntil > Date.now()),
    `Saved ${phase} source cache diagnostics did not match the relay${reason}.`);
  return { phase, http: reply.status, rows: table.rows.length, resultCache: resultCache.status,
    expiresAt: resultCache.expiresAt, sourceCache: sourceCache.status, savedRestCalls: sourceCache.savedRestCalls,
    ...(shared ? { code, sourceScope: sourceCache.scope, freshUntil: sourceCache.freshUntil, sourceBytes: sourceCache.bytes } : {}) };
}

async function findRelationAnchors(direct) {
  const { data } = success(await direct(anchorCards, { query: { limit: 10 } }), 'Relation anchor cards');
  check(Array.isArray(data), 'Relation smoke could not read anchor cards.');
  const candidates = [];
  for (const anchor of new Set(ids(data))) {
    const { data: rows, meta } = success(await direct(relationPath(anchor), { query: { limit: 10 } }), 'Anchor relations');
    if (!Array.isArray(rows) || !rows.length || meta?.total == null || Number(meta.total) !== rows.length) continue;
    const matching = rows.filter((row) => (row.domain || row.Domain || row.domainCode || row.DomainCode ||
      row._domain || row._type) === relationDomain);
    if (!matching.length || matching.length > 4) continue;
    const expected = matching.map((row) => id(row._id)).sort();
    check(new Set(expected).size === expected.length, 'Duplicate native relation IDs for an anchor.');
    candidates.push({ anchor, expected });
    if (candidates.length >= 2 && candidates.some(({ expected: ids }) => ids.length === 1)) break;
  }
  const single = candidates.find(({ expected }) => expected.length === 1);
  const other = candidates.find((candidate) => candidate !== single);
  check(single && other, `Expected two readable ${relationDomain} anchors with complete per-card totals, one with a single relation.`);
  return [other, single];
}

function relationSpec() {
  return {
    version: 1, publish: { mode: 'dynamicUser' }, cache: { scopeMode: 'permissionOnly', ttlSeconds },
    params: { anchor: { type: 'integer', required: true } },
    steps: [{ type: 'selectCards', as: 'anchors', className: anchorClass, filters: [
      { path: '_id', op: 'equals', valueParam: 'anchor' }
    ] }, { type: 'expandRelations', as: 'related', from: 'anchors', domain: relationDomain, fetchRelated: false }],
    result: { tables: [{ name: 'related', columns: ['SourceId', 'RelationId', 'Domain', 'RelatedClass'] }] }
  };
}

async function runRelationPhase({ origin, cookie, root, code, anchors, reads, phase }) {
  const warm = phase === 'warm';
  const sourceStatus = warm ? 'hit' : 'miss';
  for (const { anchor, expected } of anchors) {
    const start = performance.now();
    const before = reads.length;
    const json = success(await readJson(origin, `${api}/templates/${code}/run`, {
      query: { root, anchor, json: '1', maxRows: '8' }, headers: { cookie, accept: 'application/json' }, timeout: 70000
    }), `Saved ${phase} relation run`);
    const source = json.sourceCache?.find(({ alias }) => alias === 'related');
    emitCacheModes(phase, code, json.cache, source);
    const observed = reads.slice(before);
    check(isDeepStrictEqual(observed, warm ? [] : [relationPath(anchor)]),
      `Saved ${phase} run for anchor ${anchor} made ${observed.length} relation GETs; expected ${warm ? 0 : 1}.`);
    const table = json.tables?.find(({ name }) => name === 'related');
    const rows = table?.rows?.map((row) => row.values ?? row);
    check(json.action === 'run' && json.template?.code === code && String(json.params?.anchor) === anchor &&
      table?.truncated === false && Array.isArray(rows) && rows.every((row) =>
        String(row.SourceId) === anchor && row.Domain === relationDomain && row.RelatedClass === relatedClass) &&
      isDeepStrictEqual(rows.map((row) => id(row.RelationId)).sort(), expected),
    `Saved ${phase} run did not return the expected native relations for anchor ${anchor}.`);
    check(json.cache?.status === 'bypass' && json.cache.reason === 'relation_visibility_recheck' &&
      source?.scope === 'shared' && source.status === sourceStatus && source.savedRestCalls === Number(warm),
    `Saved ${phase} run for anchor ${anchor} did not prove a shared relation ${sourceStatus} (source=${source?.status || 'missing'}).`);
    emit({ phase, code, anchor, rows: rows.length, upstreamRelationGets: observed.length, resultCache: json.cache.status,
      sourceScope: source.scope, sourceCache: source.status, savedRestCalls: source.savedRestCalls,
      elapsedMs: Math.round(performance.now() - start), sourceBytes: source.bytes });
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') {
    console.log(`Usage: node scripts/smoke-report-source-cache.mjs --live [--shared | --relations]
  --help  Print this help without opening connections or writing anything.
  --live  After integration and approval, create and remove one temporary saved template.
  --shared  With --live, use two temporary permissionOnly templates and require a cross-template shared hit.
  --relations  With --live, use two temporary templates and verify one cold and zero warm native relation GETs per CI anchor.

Required: CMDBUILD_COOKIE_HEADER for an existing local session with create/delete access
to the technical template class and read access to CmdpIpv4Benchmark (card modes)
or ${relationDomain} and both endpoint classes (relation mode).
Optional: CMDBDYNAMIC_ROOT, CMDBDYNAMIC_REDIS_URL, CMDBDYNAMIC_REDIS_PASSWORD[_FILE].
The fixed stand ports are unchanged. Only the ephemeral BFF uses a fresh Redis prefix.
The cold run reads all 10,000 authorized benchmark cards twice; the warm /32 must not scan any pages.
No schema, benchmark data, or existing templates are modified. No Redis flush or scan.`);
    return;
  }
  const shared = args.includes('--shared');
  const relationMode = args.includes('--relations');
  check(args.includes('--live') && !(shared && relationMode) && args.length === (shared || relationMode ? 2 : 1),
    'Explicit --live with at most one scenario flag required. See --help.');
  const { cookie, token, redisUrl, root } = connectionConfig();
  const stamp = randomUUID().replaceAll('-', '');
  const code = `CmdpSourceCache${stamp}`;
  const codes = shared || relationMode ? [code, `${code}B`] : [code];
  const warmCode = codes.at(-1);
  const description = `Temporary report source cache smoke ${randomUUID()}`;
  const prefix = root.endsWith('QueryTool') ? root.slice(0, -'QueryTool'.length) : `${root}_`;
  const templateClass = `${rest}/classes/${prefix}QueryTemplate`;
  const templateCards = `${templateClass}/cards`;
  const configCards = `${rest}/classes/${prefix}QueryToolConfig/cards`;
  const direct = (path, options) => readJson(upstream, path, { ...options,
    headers: { accept: 'application/json', 'CMDBuild-Authorization': token } });
  const session = success(await direct(`${rest}/sessions/current`), 'Current CMDBuild session').data;
  check(typeof session?.username === 'string' && session.username, 'Cannot confirm the current session owner.');
  if (shared || relationMode) check(typeof session.role === 'string' && session.role.trim() && !session.multigroup && !session.multiGroup,
    'Shared smoke requires a single-role CMDBuild session.');

  const anchors = relationMode ? await findRelationAnchors(direct) : null;
  let expected;
  if (!relationMode) {
    const sample = success(await direct(sourcePath, { query: { limit: sampleCodes.length, filter: filter('Code', sampleCodes) } }), 'Benchmark sample').data;
    check(Array.isArray(sample) && isDeepStrictEqual(sample.map(({ Code }) => Code).sort(), [...sampleCodes].sort()),
      'The authorized benchmark sample does not contain the expected fixture cards.');
    expected = sampleCodes.map((name) => [id(sample.find(({ Code }) => Code === name)._id)]);
    check(expected[0][0] !== expected[1][0] && isDeepStrictEqual(cidrs.map((cidr) => inSubnet(sample, cidr)), expected),
      'The two known /32 operands must match one distinct benchmark card each.');
  }
  const permission = success(await direct(templateClass), 'Existing template class').data;
  check(permission?._can_create === true && permission._can_delete === true, 'Session needs template class create and delete permissions.');

  const lookup = async (templateCode) => {
    const cards = success(await direct(templateCards, { query: { limit: 2, filter: filter('Code', [templateCode]) } }), 'Temporary template lookup').data;
    check(Array.isArray(cards) && cards.length <= 1 && cards.every((row) => row.Code === templateCode), 'Temporary template identity is ambiguous.');
    return cards[0];
  };
  const businessReads = [];
  const authorizationReads = { count: 0 };
  const relations = anchors && { paths: new Set(anchors.map(({ anchor }) => relationPath(anchor))), reads: [] };
  const relay = makeRelay({ token, templateCards, configCards, businessReads, authorizationReads, shared, relations });
  const reservation = createServer();
  let child;
  const attemptedCreates = new Map();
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
      child = startBff(port, relayPort, redisUrl, `cmdp-source-cache-smoke-${stamp}`, shared, relationMode);
      await requireRedis(origin, child);
    };
    await start();
    const spec = relationMode ? relationSpec() : {
      version: 1, publish: { mode: 'dynamicUser' }, cache: { scopeMode: shared ? 'permissionOnly' : 'privateUser', ttlSeconds },
      execution: { requireSourceRestriction: false },
      params: { cidr: { type: 'string', required: true } },
      steps: [{ type: 'selectCards', as: 'items', className, scanLimit, filters: [
        { path: ipField, op: 'ipv4InCidr', valueParam: 'cidr' }
      ] }],
      result: { tables: [{ name: 'items', columns: ['_id'] }] }
    };
    for (const templateCode of codes) {
      check(!await lookup(templateCode), 'Temporary template Code already exists; refusing to reuse it.');
      check(!interrupted, 'Smoke interrupted before creating the template.');
      emit({ phase: 'create-temporary-template', code: templateCode });
      attemptedCreates.set(templateCode, null);
      // Seed just the card, without the version history written by the Designer API.
      const saved = success(await direct(templateCards, { method: 'POST', body: {
        Code: templateCode, Description: description, Active: true, SpecJson: JSON.stringify(spec), Owner: session.username,
        ParamsSchemaJson: '{}', ResultSchemaJson: '{}', UpdatedAt: new Date().toISOString()
      } }), 'Create temporary template card');
      const createdId = id(saved.data?._id ?? saved.data);
      attemptedCreates.set(templateCode, createdId);
      const stored = await lookup(templateCode);
      check(stored?.Description === description && id(stored._id) === createdId, 'Temporary template readback did not confirm ownership.');
    }

    if (relations) {
      const run = (templateCode, phase) => runRelationPhase({ origin, cookie, root, code: templateCode, anchors, reads: relations.reads, phase });
      await run(code, 'cold');
      await stopBff(child);
      check(!interrupted, 'Smoke interrupted before the second run.');
      await start();
      await run(warmCode, 'warm');
    } else {
      const run = (templateCode, cidr) => readJson(origin, `${api}/templates/${templateCode}/run`, {
        query: { root, cidr, json: '1', maxRows: '2' }, headers: { cookie, accept: 'application/json' }, timeout: 70000
      });
      const coldStart = performance.now();
      const cold = await run(code, cidrs[0]);
      const coldMs = Math.round(performance.now() - coldStart);
      if (shared) emitCacheModes('cold', code, cold.json?.cache, cold.json?.sourceCache?.find(({ alias }) => alias === 'items'));
      success(cold, 'Saved cold run');
      const coldReads = businessReads.length;
      const verificationStart = businessReads.findIndex(({ start }, index) => index > 0 && start === 0);
      check(verificationStart > 0, 'The cold run made no independent verification pass.');
      const raw = completeSource(businessReads.slice(0, verificationStart));
      const repeated = completeSource(businessReads.slice(verificationStart));
      check(isDeepStrictEqual(raw, repeated), 'The two cold reads did not agree.');
      check(isDeepStrictEqual(cidrs.map((cidr) => inSubnet(raw, cidr)), expected),
        'The two known /32 operands did not each match the expected card in the observed raw source.');
      const coldEvidence = verifyRun(cold, 'cold', code, cidrs[0], expected[0], 0, shared);
      const coldAuthorizationReads = authorizationReads.count;
      emit({ ...coldEvidence, upstreamCardLists: coldReads, rawRows: raw.length,
        ...(shared ? { elapsedMs: coldMs, authorizationCardLists: coldAuthorizationReads } : {}) });

      // Reuse the Redis prefix and CMDBuild session, but not the first BFF's memory.
      await stopBff(child);
      check(!interrupted, 'Smoke interrupted before the second run.');
      await start();
      const warmStart = performance.now();
      const warm = await run(warmCode, cidrs[1]);
      const warmMs = Math.round(performance.now() - warmStart);
      if (shared) emitCacheModes('warm', warmCode, warm.json?.cache, warm.json?.sourceCache?.find(({ alias }) => alias === 'items'));
      const warmReads = businessReads.length - coldReads;
      check(warmReads === 0, `Second CIDR made ${warmReads} business card-list reads; expected zero.`);
      const warmEvidence = verifyRun(warm, 'warm', warmCode, cidrs[1], expected[1], verificationStart, shared);
      const expiry = shared ? 'freshUntil' : 'expiresAt';
      check(warmEvidence[expiry] === coldEvidence[expiry], 'The second CIDR did not retain the expiry of the cached source.');
      emit({ ...warmEvidence, upstreamCardLists: warmReads, restartedBff: true,
        ...(shared ? { elapsedMs: warmMs, authorizationCardLists: authorizationReads.count - coldAuthorizationReads } : {}) });
    }
    check(!interrupted, 'Smoke interrupted.');
  } finally {
    try {
      await stopBff(child);
      await close(reservation);
      await close(relay);
      const cleanupErrors = [];
      for (const [templateCode, createdId] of attemptedCreates) {
        try {
          const own = await lookup(templateCode);
          if (own) {
            check(own.Description === description && (!createdId || id(own._id) === createdId), 'Ownership cannot be confirmed.');
            const removed = await direct(`${templateCards}/${id(own._id)}`, { method: 'DELETE' });
            check([200, 204].includes(removed.status) && removed.json?.success !== false, `Delete: HTTP ${removed.status}.`);
            check(!await lookup(templateCode), 'Temporary template is still visible.');
          }
          emit({ phase: 'temporary-template-absent', code: templateCode });
        } catch (error) {
          cleanupErrors.push(`Cleanup not confirmed for ${templateCode}. ${error instanceof SmokeError ? error.message : ''}`);
        }
      }
      check(!cleanupErrors.length, cleanupErrors.join(' '));
    } finally {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', interrupt);
    }
  }
  check(!interrupted, 'Smoke interrupted.');
  emit(relations ? { phase: 'pass', domain: relationDomain, distinctTemplates: true, restartedBff: true,
    anchors: anchors.length, upstreamRelationGetsPerAnchor: [1, 0] } :
    { phase: 'pass', sameSession: true, upstreamCardLists: [businessReads.length, 0],
    ...(shared ? { sourceScope: 'shared', distinctTemplates: true } : {}) });
}

try {
  await main();
} catch (error) {
  console.error(error instanceof SmokeError ? error.message : 'Report source cache smoke failed (network, configuration, or response error).');
  process.exitCode = 1;
}
