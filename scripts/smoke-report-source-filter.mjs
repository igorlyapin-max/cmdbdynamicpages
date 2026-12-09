import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const upstream = 'http://127.0.0.1:8090';
const rest = '/cmdbuild/services/rest/v3';
const api = '/cmdbuild/custom-api';
const root = fileURLToPath(new URL('..', import.meta.url));
const identifier = /^[A-Za-z][A-Za-z0-9_]*$/;
const relayRoute = /^(?:sessions\/current|classes(?:\/[A-Za-z][A-Za-z0-9_]*(?:\/(?:attributes|cards))?)?)\/?$/;
const validId = (value) => /^[1-9][0-9]*$/.test(String(value)) && Number.isSafeInteger(Number(value));
const same = (actual, expected) => isDeepStrictEqual(actual, expected);
const emit = (fields) => console.log(JSON.stringify(fields));

class SmokeError extends Error {}
function check(condition, message) {
  if (!condition) throw new SmokeError(message);
}

async function request(origin, path, query, options) {
  const url = new URL(path, origin);
  for (const [key, value] of Object.entries(query || {})) {
    url.searchParams.set(key, typeof value === 'object' ? JSON.stringify(value) : value);
  }
  const response = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(8000) });
  return { status: response.status, headers: response.headers, json: await response.json().catch(() => null) };
}

async function sessionCookie() {
  const supplied = process.env.CMDBUILD_COOKIE_HEADER?.split(';').map((item) => item.trim())
    .find((item) => item.startsWith('CMDBuild-Authorization='));
  if (supplied) return supplied;
  let { CMDBUILD_USERNAME: username, CMDBUILD_PASSWORD: password, CMDBUILD_ROLE: role } = process.env;
  if (!username && !password && process.argv.includes('--local-demo')) {
    const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
    const limited = manifest.scripts['e2e:limited'];
    const setting = (name) => limited.match(new RegExp(`(?:^| )CMDBUILD_${name}=([^ ]+)`))?.[1];
    [username, password, role] = ['USERNAME', 'PASSWORD', 'ROLE'].map(setting);
  }
  check(username && password, 'Supply CMDBUILD_COOKIE_HEADER, CMDBUILD_USERNAME/CMDBUILD_PASSWORD, or --local-demo.');
  const login = await request(upstream, `${rest}/sessions/`, { ext: true }, {
    method: 'POST', headers: { origin: upstream, 'content-type': 'application/json' },
    body: JSON.stringify({ username, password, scope: 'ui', ...(role ? { role } : {}) })
  });
  const cookie = login.headers.getSetCookie().map((item) => item.split(';')[0])
    .find((item) => item.startsWith('CMDBuild-Authorization='));
  check(login.status === 200 && login.json?.success && cookie, `Local CMDBuild session login failed: HTTP ${login.status}.`);
  return cookie;
}

async function findFixture(get) {
  const catalog = await get('/classes', { limit: 40 });
  check(catalog.status === 200 && Array.isArray(catalog.json?.data), `Class catalog unavailable: HTTP ${catalog.status}.`);
  for (const cls of catalog.json.data) {
    if (cls.prototype || cls._can_read !== true || !identifier.test(cls.name)) continue;
    const { json } = await get(`/classes/${cls.name}/attributes`, { limit: 100 });
    const refs = Array.isArray(json?.data) ? json.data.filter(({ name, type, active, multiValued, _can_read }) =>
      identifier.test(name) && String(type).toLowerCase() === 'reference' && active !== false && !multiValued && _can_read !== false) : [];
    if (!refs.length) continue;
    const path = `/classes/${cls.name}/cards`;
    const cards = await get(path, { limit: 8 });
    for (const { name: ref } of refs) {
      const usable = Array.isArray(cards.json?.data) ? cards.json.data.filter((row) => validId(row._id) && validId(row[ref])) : [];
      const a = usable?.find(({ Code }) => typeof Code === 'string' && /[a-z]/i.test(Code) && Code.length <= 256 && !Code.includes(','));
      if (!a) continue;
      const b = usable.find((row) => String(row[ref]) !== String(a[ref]));
      if (b) return { cls, ref, a, b, path: `${rest}${path}` };
    }
  }
  throw new SmokeError('No readable sample with a case-testable Code and distinct direct reference IDs; no fixture was created.');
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

const leaf = (attribute, value) => ({ simple: { attribute, operator: 'equal', value: [String(value)] } });
const either = (...or) => ({ or });
const both = (...and) => ({ attribute: { and } });
const ids = (rows) => Array.isArray(rows) ? rows.map((row) => String(row._id)).sort() : null;
const eq = (path, value, extra = {}) => ({ path, op: 'equals', value, ...extra });
const member = (path, value, extra = {}) => ({ path, op: 'in', value, ...extra });

async function main() {
  if (process.argv.includes('--help')) {
    console.log('Usage: node scripts/smoke-report-source-filter.mjs [--local-demo]');
    console.log('Uses the fixed local CMDBuild stand and an ephemeral BFF; never saves drafts or fixtures.');
    return;
  }
  const cookie = await sessionCookie();
  const token = cookie.slice(cookie.indexOf('=') + 1);
  const get = (path, query) => request(upstream, rest + path, query, { headers: { 'CMDBuild-Authorization': token } });
  const session = await get('/sessions/current');
  check(session.status === 200 && session.json?.success, `Current CMDBuild session unavailable: HTTP ${session.status}.`);
  const { rolePrivileges = {} } = session.json.data;
  emit({ case: 'session', http: session.status, schemaModify: ['admin_classes_modify', 'admin_domains_modify']
    .some((name) => rolePrivileges[name] === true) });
  const { cls, ref, a, b, path } = await findFixture(get);
  emit({ case: 'fixture', readable: cls._can_read, creatable: cls._can_create === true, referenceCount: 2 });

  const matches = new Set();
  let cardReads = 0;
  const relay = createServer(async (req, res) => {
    try {
      const target = new URL(req.url, upstream);
      if (req.method !== 'GET' || target.origin !== upstream || !target.pathname.startsWith(rest + '/') ||
        !relayRoute.test(target.pathname.slice(rest.length + 1))) {
        res.writeHead(405).end();
        return;
      }
      if (target.pathname.replace(/\/$/, '') === path) {
        cardReads++;
        matches.add(target.searchParams.get('filter'));
      }
      const headers = { accept: 'application/json' };
      for (const name of ['cmdbuild-authorization', 'cmdbuild-view']) {
        if (req.headers[name]) headers[name] = req.headers[name];
      }
      const actual = await fetch(target, { headers, redirect: 'error', signal: AbortSignal.timeout(5000) });
      res.writeHead(actual.status, { 'content-type': actual.headers.get('content-type') || 'application/json' });
      res.end(Buffer.from(await actual.arrayBuffer()));
    } catch {
      res.writeHead(502).end();
    }
  });
  let child;
  let childDone;
  try {
    const relayPort = await listen(relay);
    const reservation = createServer();
    const port = await listen(reservation);
    await close(reservation);
    const origin = `http://127.0.0.1:${port}`;
    child = spawn(process.execPath, ['scripts/dev-proxy-server.mjs'], {
      cwd: root, stdio: 'ignore', env: {
        NODE_ENV: 'test', PROXY_HOST: '127.0.0.1', PROXY_PORT: String(port), CMDP_PUBLIC_ORIGIN: origin,
        CMDBUILD_ORIGIN: `http://127.0.0.1:${relayPort}`, CMDBUILD_RETRY_ENABLED: 'false',
        CMDBDYNAMIC_REDIS_ENABLED: 'false', CMDBDYNAMIC_REDIS_REQUIRED: 'false',
        CMDBDYNAMIC_HEALTH_REDIS_REQUIRED: 'false', CMDP_LOG_TARGET: 'stdout', CMDP_LOG_LEVEL: 'silent'
      }
    });
    childDone = once(child, 'exit').catch(() => {});
    const started = Date.now();
    for (;;) {
      const live = await request(origin, '/health/live').catch(() => null);
      if (live?.status === 200) break;
      check(Date.now() - started < 7500 && child.exitCode === null, 'Ephemeral BFF did not start.');
      await delay(80);
    }

    const header = { cookie, origin, 'content-type': 'application/json' };
    const csrf = await request(origin, `${api}/csrf`, {}, { headers: header });
    check(csrf.status === 200 && typeof csrf.json?.token === 'string', `BFF CSRF unavailable: HTTP ${csrf.status}.`);
    const code = `CmdpSourceFilter${randomUUID().replaceAll('-', '')}`;
    const draft = (action, filters, authenticated = true, steps) => request(origin, `${api}/draft/${action}`, { includeDiagrams: false }, {
      method: 'POST', headers: authenticated ? { ...header, 'x-cmdbdynamicpages-csrf': csrf.json.token } : {
        origin, 'content-type': 'application/json'
      },
      body: JSON.stringify({ template: { code, spec: {
        version: 1, execution: { requireSourceRestriction: true },
        steps: steps || [{ type: 'selectCards', as: 'items', className: cls.name, scanLimit: 4, filters }],
        result: { tables: [{ name: 'items', columns: ['_id'] }] }
      } }, params: {} })
    });

    const sourceIds = [a._id, b._id];
    const refs = [a[ref], b[ref]].map(String);
    const idOr = either(...sourceIds.map((id) => leaf('Id', id)));
    const compare = { compareAs: 'id' };
    const hit = [member('_id', sourceIds), eq(ref, refs[0], compare)];
    const validation = await draft('validate', hit);
    check(validation.status === 200 && validation.json?.success, `Draft validate failed: HTTP ${validation.status}.`);
    const anonymous = await draft('preview', hit, false);
    check(anonymous.status === 401, `Anonymous draft preview: expected 401, got ${anonymous.status}.`);
    emit({ case: 'draft guards', validate: validation.status, unauthenticated: anonymous.status });

    for (const [name, filters, expectedWire, expected] of [
      ['and', hit, both(idOr, leaf(ref, refs[0])), [a._id]],
      ['nested-or', [member('_id', sourceIds), member(ref, refs, compare)],
        both(idOr, either(...refs.map((id) => leaf(ref, id)))), sourceIds],
      ['filtered-miss', [eq('_id', a._id), eq(ref, refs[1], compare)], both(leaf('Id', a._id), leaf(ref, refs[1])), []]
    ]) {
      const expectedIds = expected.map(String).sort();
      const direct = await get(path.slice(rest.length), { limit: 4, filter: expectedWire });
      check(direct.status === 200 && direct.json?.success && same(ids(direct.json.data), expectedIds),
        `${name}: direct CMDBuild filter does not match expected cards (HTTP ${direct.status}).`);
      matches.clear();
      const preview = await draft('preview', filters);
      const result = preview.json?.result;
      const observed = matches.size === 1 && [...matches][0] !== null && same(JSON.parse([...matches][0]), expectedWire);
      check(preview.status === 200 && preview.json?.success && observed,
        `${name}: BFF did not emit the exact filter or preview failed (HTTP ${preview.status}, wire match ${observed}).`);
      const trace = result?.trace?.find(({ as }) => as === 'items')?.sourceRead;
      check(same(ids(result?.tables?.[0]?.rows), expectedIds) && trace?.mode === 'filtered' &&
        trace.upstreamCount === expected.length && trace.localCount === expected.length,
      `${name}: BFF result IDs or filtered trace counts did not match.`);
      emit({ case: name, cmdbuild: direct.status, preview: preview.status, wireMatch: observed,
        upstreamCount: trace.upstreamCount, localCount: trace.localCount });
    }

    matches.clear();
    const localCode = await draft('preview', [eq('Code', a.Code)]);
    check(localCode.status === 422 && localCode.json?.diagnostics?.sourceRead?.reason === 'case_insensitive_text' && matches.size === 0,
      `Case-insensitive Code was not blocked before the cards read (HTTP ${localCode.status}).`);
    emit({ case: 'code-default-blocked', http: localCode.status, cardReads: matches.size });

    const alternateCode = a.Code.replace(/[a-z]/i, (ch) => ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase());
    for (const [name, value, expectedIds] of [
      ['code-exact-case', a.Code, [String(a._id)]], ['code-different-case', alternateCode, []]
    ]) {
      matches.clear();
      const wire = both(leaf('Id', a._id), leaf('Code', value));
      const direct = await get(path.slice(rest.length), { limit: 4, filter: wire });
      const preview = await draft('preview', [eq('_id', a._id), eq('Code', value, { caseSensitive: true })]);
      const observed = matches.size === 1 && [...matches].every((item) => item !== null && same(JSON.parse(item), wire));
      const rows = ids(preview.json?.result?.tables?.[0]?.rows);
      check(direct.status === 200 && Array.isArray(direct.json?.data) && preview.status === 200 && observed && same(rows, expectedIds),
        `${name}: exact Code did not produce the expected preview (HTTP ${preview.status}, wire match ${observed}).`);
      emit({ case: name, cmdbuild: direct.status, cmdbuildMatches: direct.json.data.length, preview: preview.status, previewMatches: rows.length, wireMatch: observed });
    }

    matches.clear();
    cardReads = 0;
    const batch = await draft('preview', [], true, [
      { type: 'selectCards', as: 'drivers', className: cls.name, scanLimit: 4, filters: [member('_id', sourceIds)] },
      { type: 'selectCards', as: 'items', className: cls.name, from: 'drivers', scanLimit: 4, filters: [
        { path: 'Id', op: 'equals', valueColumn: '_id' },
        member(ref, refs, compare)
      ] }
    ]);
    const batchedFilter = both(either(...refs.map((id) => leaf(ref, id))), idOr);
    const observed = [...matches].some((wire) => wire !== null && same(JSON.parse(wire), batchedFilter));
    check(batch.status === 200 && same(ids(batch.json?.result?.tables?.[0]?.rows), sourceIds.map(String).sort()) &&
      cardReads === 2 && observed, `Batched driver keys: expected one driver and one grouped read (HTTP ${batch.status}, reads ${cardReads}).`);
    emit({ case: 'batched-driver-keys', http: batch.status, cardReads, wireMatch: observed });

    matches.clear();
    const invalid = await draft('preview', [eq(ref, `0${refs[0]}`, compare)]);
    check(invalid.status === 422 && invalid.json?.code === 'report_source_filter_invalid' && matches.size === 0,
      `Noncanonical reference ID was not blocked before the cards read (HTTP ${invalid.status}, reads ${matches.size}).`);
    emit({ case: 'noncanonical-reference-id', http: invalid.status, cardReads: matches.size });
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await Promise.race([childDone, delay(2500)]);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await childDone;
    }
    await close(relay);
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof SmokeError ? error.message : `Live smoke failed: ${error.cause?.code || error.name}.`);
  process.exitCode = 1;
}
