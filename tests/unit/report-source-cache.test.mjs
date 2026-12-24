import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { prepareReportClassAccess } from '../../scripts/report-class-access.mjs';
import { areReportSourceVersionsCurrent } from '../../scripts/report-source-redis.mjs';
import {
  createVerifiedSourceCache, dependencyMapWithHash, executeExpandRelations, executeSelectCards, pageCacheEvidence,
  verifiedSourceRefsCurrent
} from '../../scripts/dev-proxy-server.mjs';

const limits = { maxRows: 10, maxClasses: 10, maxRestCalls: 100, maxRelationsPerCard: 5 };
const select = { type: 'selectCards', as: 'items', className: 'Asset' };
const expand = { type: 'expandRelations', as: 'sites', from: 'items', domain: 'At', targetClass: 'Site' };
const table = { name: 'items', columns: ['Code'] };
const relation = { _id: 7, _domain: 'At', _sourceType: 'Asset', _sourceId: 1, _destinationType: 'Site', _destinationId: 2 };
const response = (data, total = data?.length) => ({ ok: true, statusCode: 200,
  json: { success: true, data, meta: { total } } });

// Keep the real Redis codec, including key hashing, timestamps and version fences.
function sourceStore() {
  const entries = new Map();
  const leases = new Map();
  let sequence = 0;
  const command = async ([op, script, count, key, ...args]) => {
    if (op === 'INCR') return ++sequence;
    if (op === 'SET') {
      if (leases.has(script)) return null;
      leases.set(script, count);
      return 'OK';
    }
    assert.equal(op, 'EVAL');
    if (key.includes(':lease:')) return Number(leases.get(key) === args[0] && leases.delete(key));
    if (script.includes('version ~= ARGV[i + 1]')) {
      args = args.slice(count - 1);
      return Number(args.every((id, i) => i % 2 || entries.get(id)?.version === args[i + 1]));
    }
    if (script.includes('verified-v2:put')) {
      const lease = args.slice(0, count - 1).find((name) => name.includes(':lease:'));
      const [id, , , , , token, , , , , , payload] = args.slice(count - 1);
      assert.equal(leases.get(lease), token);
      const data = JSON.parse(payload);
      if (entries.get(id)?.readOrder >= data.readOrder) return 'superseded';
      entries.set(id, data);
      return 'stored';
    }
    args = args.slice(count - 1);
    const entry = entries.get(args[0]);
    if (!entry || entry.freshUntil <= Date.now()) return null;
    if (script.includes('return version')) return entry.startedAt < args[1] ? null : entry.version;
    if (args[2] && args[2] !== entry.version || entry.startedAt < args[3]) return null;
    entry.freshUntil = entry.expiresAt = Math.max(entry.freshUntil, Math.min(entry.retentionCap, entry.startedAt + Number(args[1])));
    return [JSON.stringify(entry), entry.freshUntil];
  };
  return { command, entries };
}

function fixture() {
  const store = sourceStore();
  const metadata = (name) => ({ name, active: true, _can_read: true });
  const fields = ['Code', 'Description'].map((name) => ({ ...metadata(name), type: 'string' }));
  const classes = ['Asset', 'Site', 'Other'].map(metadata);
  const data = {
    attributes: { Asset: [...fields, { ...metadata('SiteId'), type: 'reference', targetClass: 'Site' }], Site: fields, Other: fields },
    list: response([{ _id: 1, Code: 'first', SiteId: 2 }]), relations: response([relation]),
    card: response({ _id: 2, Code: 'related' })
  };
  const reads = { lists: 0, relations: 0, cards: 0 };
  const upstream = async (path) => {
    const route = path.split('?')[0];
    if (route.endsWith('/classes')) return response(classes);
    if (route.endsWith('/attributes')) return response(data.attributes[route.split('/').at(-2)]);
    if (route.endsWith('/domains/At')) return response({ ...metadata('At'), source: 'Asset', destination: 'Site' });
    if (route.endsWith('/domains/Backup')) return response({ ...metadata('Backup'), source: 'Asset', destination: 'Site' });
    if (route.endsWith('/Asset/cards')) {
      reads.lists++;
      return typeof data.list === 'function' ? data.list(new URL(path, 'http://local').searchParams) : data.list;
    }
    if (route.endsWith('/Asset/cards/1/relations')) {
      reads.relations++;
      return typeof data.relations === 'function' ? data.relations(new URL(path, 'http://local').searchParams) : data.relations;
    }
    if (route.endsWith('/Site/cards/2')) { reads.cards++; return data.card; }
    if (route.endsWith('/Site/cards/3')) { reads.cards++; return response({ _id: 3, Code: 'alternate' }); }
    const item = classes.find(({ name }) => route.endsWith('/classes/' + name));
    assert.ok(item, path);
    return response(item);
  };
  const create = async ({ mode = 'permissionOnly', user = 'one', role = 'A', tenant = 'demo', ttlSeconds = 60,
    steps = [select], tables = [table], code = 'First', ...options } = {}) => {
    const spec = { version: 1, steps, result: { tables } };
    const proof = mode === 'privateUser' ? null : await prepareReportClassAccess({ spec, mode, request: upstream });
    if (proof) assert.equal(proof.ok, true, proof.reason);
    const state = createVerifiedSourceCache('session-' + user, 'root', { code, spec }, { username: user, role, tenant },
      { enabled: true, scopeMode: mode, ttlSeconds, shareMode: mode === 'privateUser' ? 'user' : 'endpoint' },
      { proof, deadlineAt: Date.now() + 2000, ...options });
    state.command = store.command;
    const request = Object.assign((path) => upstream(path), {
      reportSourceCache: state, getRestCallBreakdown: () => ({ ...reads }), maxRelationsPerCard: limits.maxRelationsPerCard,
      getRestCalls: () => reads.lists + reads.relations + reads.cards
    });
    const dependencies = dependencyMapWithHash(proof?.executionSpec || spec);
    return {
      state, request,
      select: (step = steps[0], budget = limits) => executeSelectCards(request, step, {}, {}, budget, dependencies, new Set(), false, null, [], { cache: state }),
      expand: (budget = limits) => executeExpandRelations(request, expand, {}, { items: { rows: [{ Class: 'Asset', _id: 1 }] } }, budget)
    };
  };
  return { create, data, reads, store };
}

test('a verified build reuses the pinned source after eviction, without losing the UUID fence', async () => {
  const { create, reads, store } = fixture();
  const run = await create();
  await run.select();
  const initial = reads.lists;
  const [key, record] = [...store.entries][0];
  store.entries.delete(key);
  assert.equal((await run.select()).rows[0].Code, 'first');
  assert.equal(reads.lists, initial);
  assert.equal(run.state.refs.size, 1);
  store.entries.set(key, { ...record, version: randomUUID() });
  assert.equal(await areReportSourceVersionsCurrent(store.command, run.state.namespace, [...run.state.refs]), false);
});

test('verified lists share across reports, policies and roles but not across permissions, filters or tenants', async () => {
  const { create, data, reads, store } = fixture();
  data.list.json.data[0].NotInSchema = 'unproved';
  const first = await create();
  assert.equal((await first.select()).rows[0].Code, 'first');
  const extra = { ...select, as: 'extra', className: 'Other' };
  const second = await create({ steps: [select, extra], code: 'Second', role: 'B', user: 'two', mode: 'visibilityHash' });
  assert.equal((await second.select()).rows[0].Code, 'first');
  assert.deepEqual(second.state.reads, new Set(['hit']));
  assert.equal(second.state.skipResultCache, false);
  assert.deepEqual(first.state.refs, second.state.refs);
  assert.equal(first.state.refs.size, 1);
  assert.match([...first.state.refs.keys()][0], /^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify([...store.entries.values()]), /unproved|session-one/);
  await (await create({ tenant: 'other' })).select();
  const filtered = { ...select, filters: [{ path: '_id', op: 'equals', value: 1 }] };
  await (await create({ steps: [filtered] })).select();
  data.attributes.Asset[1] = { ...data.attributes.Asset[1], _can_read: false };
  data.list.json.data[0].Description = 'unproved';
  const limited = await create();
  await limited.select();
  assert.equal(limited.state.skipResultCache, false);
  assert.deepEqual(limited.state.reads, new Set(['miss']));
  assert.doesNotMatch(JSON.stringify([...store.entries.values()]), /unproved/);
  assert.equal(reads.lists, 4);
});

test('privateUser needs no proof, isolates sessions, and cannot populate an attested source', async () => {
  const { create, reads } = fixture();
  const mode = 'privateUser';
  await (await create({ mode })).select();
  await (await create({ mode, code: 'Second' })).select();
  await (await create({ mode, user: 'two' })).select();
  await (await create()).select();
  assert.equal(reads.lists, 3);
});

test('the consumer TTL is measured from the scan, not from a hit; generation and epoch invalidate independently', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  const { create, reads, store } = fixture();
  const start = Date.now();
  await (await create({ ttlSeconds: 1 })).select();
  assert.equal([...store.entries.values()][0].retentionCap, start + 600 * 3600_000);
  assert.equal([...store.entries.values()][0].freshUntil, start + 1000);
  t.mock.timers.tick(900);
  const longer = await create({ ttlSeconds: 10 });
  await longer.select();
  assert.equal(longer.state.expiresAt, start + 10_000);
  assert.equal(reads.lists, 1);
  t.mock.timers.tick(200);
  await (await create({ ttlSeconds: 1 })).select();
  const refreshOrder = await store.command(['INCR']);
  // All reads on either side of this fence share a wall-clock millisecond.
  await (await create({ refreshOrder })).select();
  await (await create({ refreshOrder })).select();
  const templateEpoch = randomUUID();
  await (await create({ templateEpoch })).select();
  await (await create({ templateEpoch })).select();
  assert.equal(reads.lists, 4);
});

const related = { steps: [select, expand], tables: [{ name: 'sites', columns: ['Code'] }] };

test('page evidence separates relation reads from lists and individual related cards', async () => {
  const { create, reads } = fixture();
  const viewer = { cacheConfig: { enabled: true } };
  const evidence = (sources) => pageCacheEvidence({ tableCache: {}, sources }, viewer);
  const cold = await create(related);
  assert.equal(evidence(cold.state).sourceStatusByKind, undefined);
  await cold.select();
  assert.deepEqual(evidence(cold.state).sourceStatusByKind, { cards: 'miss' });

  const partial = await create(related);
  await partial.select();
  const listOnly = evidence(partial.state);
  await partial.expand();
  assert.deepEqual(listOnly.sourceStatusByKind, { cards: 'hit' });
  const page = evidence(partial.state);
  assert.equal(page.sourceStatus, 'mixed');
  assert.deepEqual(page.sourceStatusByKind, { cards: 'mixed', relations: 'miss' });
  assert.deepEqual(reads, { lists: 1, relations: 1, cards: 1 });

  const warm = await create(related);
  await warm.expand();
  assert.deepEqual(evidence(warm.state).sourceStatusByKind, { cards: 'hit', relations: 'hit' });
  assert.deepEqual(pageCacheEvidence({ status: 'hit', sources: warm.state }, viewer),
    { status: 'hit', sourceStatus: 'not_read' });
  assert.equal(evidence({ reads: new Set(['hit']) }).sourceStatusByKind, undefined);
});

test('a bypass affects only the measured source kind', async () => {
  const { create, data } = fixture();
  const report = await create(related);
  data.relations.json.meta.total = 3;
  await report.expand();
  assert.deepEqual(report.state.sourceStatusByKind, { relations: 'bypass', cards: 'miss' });
  const unavailable = await create(related);
  unavailable.state.unavailable = true;
  data.relations = response([]);
  await unavailable.expand();
  assert.deepEqual(unavailable.state.sourceStatusByKind, { relations: 'bypass' });
});

test('a reference path preserves the id without sharing unproved nested attributes or labels', async () => {
  const { create, data, reads, store } = fixture();
  data.attributes.Site = [{ name: 'Code', active: true, _can_read: true, type: 'string' }];
  data.list.json.data[0].SiteId = { _id: 2, _description: 'unproved', Private: 'unproved' };
  data.list.json.data[0]._SiteId_description = 'unproved';
  const path = { ...select, columns: ['SiteId.Code'] };
  for (const user of ['one', 'two']) {
    const report = await create({ user, steps: [path], tables: [{ ...table, columns: ['SiteId.Code'] }] });
    assert.equal((await report.select()).rows[0]['SiteId.Code'], 'related');
    assert.equal(report.state.skipResultCache, false);
  }
  assert.deepEqual(reads, { lists: 1, relations: 0, cards: 1 });
  assert.doesNotMatch(JSON.stringify([...store.entries.values()]), /unproved/);
});

test('complete relations and Reference reads share versions; refreshing one list leaves unrelated versions intact', async () => {
  const { create, data, reads, store } = fixture();
  const cold = await create(related);
  await cold.select();
  assert.equal((await cold.expand()).rows[0].Code, 'related');
  assert.equal(cold.state.refs.size, 3);
  const warm = await create({ ...related, user: 'two', role: 'B' });
  await warm.select();
  assert.equal((await warm.expand()).rows[0].Code, 'related');
  assert.deepEqual(warm.state.refs, cold.state.refs);
  const refresh = await create({ ...related, refresh: true });
  data.list = response([{ _id: 1, Code: 'refreshed', SiteId: 2 }]);
  await refresh.select();
  assert.equal((await refresh.select()).rows[0].Code, 'refreshed');
  const current = (refs) => areReportSourceVersionsCurrent(store.command, cold.state.namespace, refs);
  const refs = [...cold.state.refs];
  assert.equal(await current(refs), false);
  assert.equal(await current(refs.slice(1)), true);
  assert.equal(await current([...refresh.state.refs]), true);
  const path = { ...select, columns: ['SiteId.Code'] };
  const reference = await create({ steps: [path], tables: [{ ...table, columns: ['SiteId.Code'] }] });
  assert.equal((await reference.select()).rows[0]['SiteId.Code'], 'related');
  assert.deepEqual(reads, { lists: 2, relations: 1, cards: 1 });
});

test('only complete relation projections are shared, including empty results and the original limit evidence', async () => {
  for (const matching of [false, true]) {
    const { create, data, reads, store } = fixture();
    const other = { ...relation, _id: 8, _domain: 'OtherDomain', _destinationDescription: 'ExcludedLabel' };
    data.attributes.Site = data.attributes.Site.map((field) => field.name === 'Description'
      ? { ...field, _can_read: false } : field);
    data.relations = response([other, ...(matching ? [{ ...relation, _destinationDescription: 'UnprovedLabel' }] : [])]);
    const cold = await create(related);
    const first = await cold.expand();
    assert.equal(first.rows.length, Number(matching));
    assert.equal(cold.state.skipResultCache, false);
    const warm = await create(related);
    assert.deepEqual((await warm.expand()).rows, first.rows);
    assert.equal(warm.state.reads.has('hit'), true);
    assert.equal(reads.relations, 1);
    assert.doesNotMatch(JSON.stringify([...store.entries.values()]), /OtherDomain|ExcludedLabel|UnprovedLabel/);
    if (matching) {
      const smaller = await create(related);
      const limited = await smaller.expand({ ...limits, maxRelationsPerCard: 1 });
      assert.equal(smaller.state.skipResultCache, true);
      assert.equal(limited.relationLimitReached, true);
      assert.equal(reads.relations, 2);
    }
  }
});

for (const kind of ['cards', 'relations']) {
  for (const total of [1001, 5000, 15000]) test(`${kind} replay inherits the first total and caches ${total} rows`, async () => {
    const { create, data, reads } = fixture();
    const budget = { ...limits, maxRows: 20000, maxRelationsPerCard: 20000 };
    const calls = [];
    const cards = kind === 'cards';
    data[cards ? 'list' : 'relations'] = (query) => {
      const start = Number(query.get('start'));
      const limit = Number(query.get('limit'));
      calls.push([start, limit]);
      const rows = Array.from({ length: Math.min(1000, limit, total - start) }, (_, i) => {
        const id = start + i + 1;
        return cards ? { _id: id, Code: String(id) } : { ...relation, _id: id, _destinationId: id === total ? 3 : 2 };
      });
      return { ok: true, statusCode: 200, json: { success: true, data: rows,
        meta: { start, count: total, ...(!start ? { total } : {}) } } };
    };
    const scan = [];
    for (let start = 0; start < total; start += 1000) scan.push([start, cards ? 1000 : budget.maxRelationsPerCard + 1 - start]);
    for (const status of ['miss', 'hit']) {
      const run = await create({ ...related, user: status, deadlineAt: Date.now() + 30000 });
      const result = cards ? await run.select(select, budget) : await run.expand(budget);
      assert.equal(result.truncated, false, run.state.sourceDetail?.issue);
      assert.equal(result.rows.length, total);
      assert.equal(result.rows.at(-1).Code, cards ? String(total) : 'alternate');
      assert.equal(run.state.sourceStatusByKind[kind], status);
      assert.equal(run.state.skipResultCache, false);
      assert.deepEqual(calls, [...scan, ...scan]);
      assert.equal(reads.cards, cards ? 0 : 2);
    }
  });

  test(`${kind} replay keeps the total learned by a probe and rejects changed evidence`, async () => {
    for (const change of ['none', 'probe-total', 'count', 'reported-total', 'duplicate']) {
      const { create, data } = fixture();
      const cards = kind === 'cards';
      const scan = cards ? [[0, 10], [1, 1], [1, 9], [2, 8]] : [[0, 6], [1, 1], [2, 4]];
      const calls = [];
      data[cards ? 'list' : 'relations'] = (query) => {
        const start = Number(query.get('start'));
        const limit = Number(query.get('limit'));
        const replay = calls.length >= scan.length;
        calls.push([start, limit]);
        const id = replay && change === 'duplicate' && start === 2 ? 1 : start + 1;
        const row = cards ? { _id: id, Code: String(id) } : { ...relation, _id: id };
        const meta = { start };
        if (limit === 1) meta.total = replay && change === 'probe-total' ? 4 : 3;
        else if (start) {
          meta.count = replay && change === 'count' ? 4 : 3;
          if (replay && change === 'reported-total') meta.total = 3;
        }
        return { ok: true, statusCode: 200, json: { success: true, data: [row], meta } };
      };
      const run = await create(related);
      const result = cards ? await run.select() : await run.expand();
      const changed = change !== 'none';
      assert.equal(result.truncated, changed, change);
      assert.equal(run.state.sourceDetail?.issue, changed ? 'source_changed' : undefined, change);
      assert.equal(run.state.sourceStatusByKind[kind], changed ? 'bypass' : 'miss', change);
      const replayCount = change === 'probe-total' ? 2 : cards && ['count', 'reported-total'].includes(change) ? 3 : scan.length;
      assert.deepEqual(calls, [...scan, ...scan.slice(0, replayCount)], change);
    }
  });
}

test('complete relation scans use raw offsets and never cache ambiguous pages', async () => {
  for (const scenario of ['total', 'no-total', 'repeat', 'conflict', 'failed', 'unknown-domain']) {
    const { create, data, reads } = fixture();
    const offsets = [];
    data.relations = (query) => {
      assert.deepEqual(JSON.parse(query.get('filter')).attribute.simple, { attribute: '_type', operator: 'equal', value: ['At'] });
      const start = Number(query.get('start'));
      offsets.push(start);
      if (scenario === 'unknown-domain') return response([{ _id: 9 }, relation]);
      if (!start) return response([relation], scenario === 'total' ? 2 : null);
      if (scenario === 'repeat') return response([relation], null);
      if (scenario === 'failed') return { ok: false, statusCode: 502 };
      const next = { ...relation, _id: 8, _destinationId: 3 };
      if (scenario === 'conflict') return response([next], 1);
      return response(start === 1 ? [next] : [], scenario === 'total' ? 2 : null);
    };
    const cold = await create(related);
    const first = await cold.expand();
    const expectedIssue = { repeat: 'duplicate_id', failed: 'probe_failed', conflict: 'page_conflict',
      'unknown-domain': 'invalid_relation' }[scenario];
    assert.equal(cold.state.sourceDetail?.issue, expectedIssue, scenario);
    assert.equal(cold.state.skipResultCache, Boolean(expectedIssue), scenario);
    const count = reads.relations;
    const warm = await create({ ...related, user: 'two' });
    assert.deepEqual((await warm.expand()).rows, first.rows);
    if (expectedIssue) {
      assert.equal(reads.relations, 2 * count);
      assert.equal(first.rows.length, 1);
    } else {
      assert.deepEqual(offsets, scenario === 'total' ? [0, 1, 0, 1] : [0, 1, 2, 0, 1, 2]);
      assert.deepEqual(first.rows.map((row) => row.Code), ['related', 'alternate']);
      assert.equal(warm.state.sourceStatusByKind.relations, 'hit');
    }
  }
});

test('relation page replay distinguishes a changed set from budget, transport and access failures', async () => {
  for (const issue of ['source_changed', 'verification_budget', 'probe_failed', 'denied']) {
    const { create, data, reads } = fixture();
    data.relations = (query) => {
      const start = Number(query.get('start'));
      if (reads.relations === 3 && ['probe_failed', 'denied'].includes(issue)) {
        return { ok: false, statusCode: issue === 'denied' ? 403 : 502 };
      }
      const shifted = issue === 'source_changed' && reads.relations > 1;
      return response([{ ...relation, _id: 7 + start + Number(shifted), _destinationId: 2 + start }], 2);
    };
    const run = await create(related);
    if (issue === 'verification_budget') run.request.remainingRestCalls = () => 1;
    if (issue === 'denied') {
      await assert.rejects(run.expand(), (error) => error.statusCode === 403 || error.cmdbuildStatus === 403);
      continue;
    }
    const first = await run.expand();
    assert.equal(first.truncated, issue === 'source_changed');
    assert.equal(run.state.skipResultCache, true);
    assert.equal(run.state.sourceDetail.issue, issue);
    if (issue === 'verification_budget') {
      assert.equal(run.state.sourceDetail.requiredCalls, 2);
      assert.equal(run.state.sourceDetail.remainingCalls, 1);
      assert.equal(reads.relations, 2);
    }
    const count = reads.relations;
    await (await create(related)).expand();
    assert.ok(reads.relations > count, issue);
  }
});

test('an unrelated domain without ID counts towards the raw offset of a mandatory end probe', async () => {
  const { create, data } = fixture();
  const offsets = [];
  data.relations = (query) => {
    const offset = Number(query.get('start'));
    offsets.push(offset);
    return response(offset ? [] : [{ _domain: 'OtherDomain' }, relation], null);
  };
  const cold = await create(related);
  assert.equal((await cold.expand()).rows.length, 1);
  const warm = await create(related);
  assert.equal((await warm.expand()).rows.length, 1);
  assert.equal(warm.state.sourceStatusByKind.relations, 'hit');
  assert.deepEqual(offsets, [0, 2]);
});

test('an ID-less foreign page ignoring start cannot consume the full request budget', async () => {
  const { create, data, reads } = fixture();
  data.relations = () => response([{ _domain: 'OtherDomain' }], null);
  const run = await create(related);
  assert.equal((await run.expand()).truncated, true);
  assert.equal(run.state.sourceDetail.issue, 'page_conflict');
  assert.equal(reads.relations, 2);
});

test('an unrelated named domain needs no relation identifiers, but cannot enter the cached projection', async () => {
  const { create, data, reads, store } = fixture();
  data.relations = response([{ _domain: 'OtherDomain', _destinationDescription: 'Unneeded' }, relation]);
  for (let i = 0; i < 2; i++) {
    const run = await create(related);
    assert.equal((await run.expand()).rows.length, 1);
    assert.equal(run.state.skipResultCache, false);
  }
  assert.equal(reads.relations, 1);
  assert.doesNotMatch(JSON.stringify([...store.entries.values()]), /OtherDomain|Unneeded/);
});

test('different domain paths share a raw read but keep separate projections with its original order and age', async () => {
  const { create, data, reads, store } = fixture();
  data.relations = (query) => {
    assert.deepEqual(JSON.parse(query.get('filter')).attribute.simple, { attribute: '_type', operator: 'in', value: ['At', 'Backup'] });
    return response([relation, { ...relation, _id: 8, _domain: 'Backup', _destinationId: 3 }]);
  };
  const paths = [{ path: '{At:Site}.Code', as: 'PrimarySite' }, { path: '{Backup:Site}.Code', as: 'BackupSite' }];
  const plan = { steps: [{ ...select, columns: paths }], tables: [{ ...table, columns: paths.map((p) => p.as) }] };
  for (const role of ['A', 'B']) {
    const execution = await create({ ...plan, role });
    const { rows } = await execution.select();
    assert.equal(rows[0].PrimarySite, 'related');
    assert.equal(rows[0].BackupSite, 'alternate');
    assert.equal(execution.state.skipResultCache, false);
    assert.deepEqual(reads, { lists: 1, relations: 1, cards: 2 });
    const subsets = [...store.entries.values()].filter((entry) => entry.value.total === 2);
    assert.deepEqual(subsets.map((entry) => entry.value.rows.map((row) => row._domain)), [['At'], ['Backup']]);
    assert.equal(subsets[0].readOrder, subsets[1].readOrder);
    assert.equal(subsets[0].startedAt, subsets[1].startedAt);
  }
});

test('absent proof, partial or conflicting reads, and Redis failure do not publish a result', async () => {
  for (const scenario of ['missing-proof', 'no-total', 'truncated', 'unanchored', 'denied', 'related-id', 'redis']) {
    const { create, data, reads } = fixture();
    const { state, select, expand } = await create({ ...related, ...(scenario === 'missing-proof' ? { proof: null } : {}) });
    if (scenario === 'no-total') delete data.list.json.meta.total;
    if (scenario === 'truncated') data.relations.json.meta.total = 3;
    if (scenario === 'unanchored') data.relations.json.data[0] = { ...relation, _sourceId: 99, _domain: 'Other' };
    if (scenario === 'denied') {
      data.relations.json.data[0] = { ...relation, permissions: { canRead: false } };
      await assert.rejects(expand(), { cmdbuildStatus: 403 });
      assert.equal(state.refs.size, 0);
      assert.equal(reads.cards, 0);
      continue;
    }
    if (scenario === 'related-id') data.card.json.data._id = 99;
    if (scenario === 'redis') state.command = async () => { throw new Error('offline'); };
    if (['truncated', 'unanchored', 'related-id'].includes(scenario)) await expand();
    else await select();
    assert.equal(state.skipResultCache, true, scenario);
    assert.equal(state.reads.has('bypass'), true, scenario);
    if (scenario === 'truncated' || scenario === 'related-id') {
      // A complete card remains reusable independently of a truncated relation page, and vice versa.
      assert.equal(state.refs.size, 1, scenario);
      await (await create(related)).expand();
      // Both attempts to complete the truncated page hit the repeated first relation.
      assert.equal(reads.relations, scenario === 'truncated' ? 4 : 1);
      assert.equal(reads.cards, scenario === 'related-id' ? 2 : 1);
    } else assert.equal(state.refs.size, 0, scenario);
  }
});

test('refusing the list payload does not mask a later failure to verify relations', async () => {
  const { create, data, store } = fixture();
  const run = await create(related);
  run.state.command = async (args) => {
    if (args[0] === 'EVAL' && args[1].includes('verified-v2:put')) return ['entry_too_large', 0, 100, 101, 'bytes'];
    return store.command(args);
  };
  await run.select();
  assert.equal(run.state.skipResultCache, false);
  assert.equal(run.state.refs.size, 1);
  data.relations = response([{ ...relation, _id: undefined }]);
  await run.expand();
  assert.equal(run.state.skipResultCache, true);
  assert.equal(run.state.resultBlockReason, 'incomplete_source');
  assert.equal(run.state.sourceDetail.issue, 'invalid_relation');
  assert.equal(run.state.bypassReason, 'entry_too_large');
  assert.equal(run.state.sourceLimit.limitName, 'maxEntryMiB');
});

test('a full version budget does not fail execution or issue a check larger than Redis accepts', async () => {
  const { create } = fixture();
  const { state, select } = await create();
  assert.equal(state.limits.maxDependencies, 10000);
  state.limits = { ...state.limits, maxDependencies: 1024 };
  for (let i = 0; i < 1024; i++) state.refs.set(String(i).padStart(64, '0'), randomUUID());
  assert.equal((await select()).rows[0].Code, 'first');
  assert.equal(state.refs.size, 1024);
  assert.equal(state.skipResultCache, true);
  assert.equal(await verifiedSourceRefsCurrent([], Date.now() + 1000), true);
  assert.equal(await verifiedSourceRefsCurrent([...state.refs], Date.now() - 1), false);
  assert.deepEqual(state.sourceLimit, { limitName: 'maxDependencies', unit: 'entries', observed: 1025, limit: 1024 });
  assert.equal(await verifiedSourceRefsCurrent(Array(100001).fill(['f'.repeat(64), randomUUID()])), false);
  assert.equal(await verifiedSourceRefsCurrent([...state.refs, ['0'.repeat(64), randomUUID()]]), false);
  assert.equal(await verifiedSourceRefsCurrent([['non-opaque-key', randomUUID()]]), false);
});
