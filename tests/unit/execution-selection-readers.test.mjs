import assert from 'node:assert/strict';
import test from 'node:test';
import { buildResultDiagrams, executeEnrichRows, executeMatchRows, executeSelectCards, executeUnionRows,
  materializeExtractionTableRows } from '../../scripts/dev-proxy-server.mjs';
import { runtimeRowValue } from '../../scripts/runtime-row-semantics.mjs';
import { encodeLargeTableKey } from '../../scripts/report-table-pages.mjs';

const classesPath = '/cmdbuild/services/rest/v3/classes';
const classItem = (name, fields = {}) => ({ name, active: true, ...fields });
const page = (data, meta) => ({ ok: true, statusCode: 200, json: { data, meta } });
const cards = (count, start = 0) => Array.from({ length: count }, (_, i) => ({
  _id: start + i + 1, Code: 'card-' + (start + i + 1)
}));

function fixture(handler, limits = {}) {
  const requests = [];
  const evidence = [];
  const request = async (path, options) => {
    const url = new URL(path, 'http://mock');
    const start = Number(url.searchParams.get('start') || 0);
    const limit = Number(url.searchParams.get('limit') || 0);
    requests.push({ path: url.pathname, start, limit, query: url.searchParams, options });
    return handler(url.pathname, start, limit);
  };
  request.getRestCalls = () => requests.length;
  request.recordReportLimit = (item) => evidence.push(item);
  const run = (step = {}, context = {}, strict = true, restriction = null) => executeSelectCards(
    request, { as: 'asset', className: 'Asset', ...step }, {}, context,
    { maxRows: 2, maxSelectionScanRows: 2, maxSelectionScanRowsMax: 10000, maxClasses: 500, maxClassesMax: 500,
      maxRestCalls: 1000, ...limits }, null, new Set(), strict, restriction
  );
  return { run, requests, evidence };
}

function branchFixture(branch) {
  return fixture((path) => {
    if (path === classesPath) return page([classItem('Asset')], { total: 1 });
    if (path.endsWith('/Asset/attributes')) return page([
      { name: 'Filial', type: 'reference', targetClass: 'Branch', active: true }
    ]);
    if (path.endsWith('/Asset/cards')) return page([{ _id: 1, Filial: 2, _Filial_description: 'Branch', _Filial_code: 'BR' }], { total: 1 });
    if (path.endsWith('/Branch/cards/2')) return page({ _id: 2, ...branch });
    assert.fail('Unexpected read: ' + path);
  });
}

test('a reference path projects one label but still filters by lookup code and exposes explicitly selected code', async () => {
  const path = 'Filial.TKM_ORTPgroup';
  const description = 'Региональная группа Волга и Юг';
  const { run, requests } = branchFixture({ TKM_ORTPgroup: 42,
    _TKM_ORTPgroup_description: description, _TKM_ORTPgroup_code: 'L_GroupORTP_1' });
  const selected = await run({ columns: [path, 'Filial._TKM_ORTPgroup_code', 'Filial._id'],
    filters: [{ path, op: 'equals', value: 'L_GroupORTP_1' }] });
  assert.equal(selected.rows.length, 1);
  const [row] = selected.rows;
  assert.equal(row.Filial, 'Branch');
  assert.equal(row[path], description);
  assert.equal(runtimeRowValue(row, path), 42);
  assert.equal(row['Filial._TKM_ORTPgroup_code'], 'L_GroupORTP_1');
  assert.equal(row['Filial._id'], '2');
  assert.equal(requests.filter(({ path }) => path.endsWith('/Branch/cards/2')).length, 1);
  const [diagram] = buildResultDiagrams({ result: { diagrams: [{ name: 'branches',
    nodeMappings: [{ from: 'asset', fields: { id: '_id', label: path } }] }] } }, { asset: selected }, {}, { maxRows: 10 });
  assert.equal(diagram.nodes[0].label, description);
});

test('lookup and reference paths prefer translation, description, code and finally the original value', async () => {
  const { run } = branchFixture({
    Region: 5, _Region_description_translation: 'Юг', _Region_description: 'South', _Region_code: 'S',
    Office: 6, _Office_description: 'Main, office', _Office_code: 'HQ',
    Other: 7, _Other_code: 'Other code', NoLabel: 8
  });
  const columns = ['Region', 'Office', 'Other', 'NoLabel'].map((key) => 'Filial.' + key);
  const { rows: [row] } = await run({ columns });
  assert.deepEqual(columns.map((key) => row[key]), ['Юг', 'Main, office', 'Other code', '8']);
  assert.deepEqual(columns.map((key) => runtimeRowValue(row, key)), [5, 6, 7, 8]);
});

test('lookup arrays retain per-item labels, custom separators and IDs when reusing a path in rows mode', async () => {
  const { run } = branchFixture({ Tags: [11, 12, 13], _Tags_description_translation: ['Волга', '', ''],
    _Tags_description: ['Volga', 'Юг, Восток', ''], _Tags_code: ['A', 'B', 'C'] });
  const path = 'Filial.Tags';
  const selected = await run({ columns: [{ path, separator: ' / ' }] });
  assert.equal(selected.rows[0][path], 'Волга / Юг, Восток / C');
  assert.deepEqual(runtimeRowValue(selected.rows[0], path), [11, 12, 13]);
  const { rows } = await executeEnrichRows(assert.fail, { from: 'asset', columns: [{ path, as: 'Label', multiMode: 'rows' }] },
    {}, { asset: selected }, { maxRows: 10 });
  assert.deepEqual(rows.map((row) => [row.Label, runtimeRowValue(row, 'Label')]), [['Волга', 11], ['Юг, Восток', 12], ['C', 13]]);
});

test('selectCards keeps array shape and equal labels until enrichRows expands a lookup', async () => {
  for (const ids of [[11], [11, 12]]) {
    const { run } = fixture((path) => {
      if (path === classesPath) return page([classItem('Asset')], { total: 1 });
      assert.ok(path.endsWith('/Asset/cards'));
      return page([{ _id: 1, Tags: ids, _Tags_description: ids.map(() => 'One') }], { total: 1 });
    });
    const selected = await run({ columns: [{ path: 'Tags', multiMode: 'rows', separator: ' / ' }] });
    assert.equal(selected.rows.length, 1);
    assert.deepEqual(runtimeRowValue(selected.rows[0], 'Tags'), ids);
    assert.equal(selected.rows[0].Tags, ids.map(() => 'One').join(' / '));
    const expanded = await executeEnrichRows(assert.fail, { from: 'asset', columns: [{ path: 'Tags', multiMode: 'rows' }] },
      {}, { asset: selected }, { maxRows: 10 });
    assert.deepEqual(expanded.rows.map((row) => runtimeRowValue(row, 'Tags')), ids);
  }
});

async function projectRelatedLookups(cards, fullPath = true) {
  const request = async (url) => {
    const path = url.split('?')[0];
    if (path === classesPath) return page([classItem('Asset'), classItem('Target')], { total: 2 });
    if (path.endsWith('/domains/Owns')) return page({ name: 'Owns', source: 'Asset', destination: 'Target' });
    if (path.endsWith('/Asset/cards/1')) return page({ _id: 1 });
    if (path.endsWith('/Asset/cards/1/relations')) return page(cards.map(({ _id }) => ({
      _id, _domain: 'Owns', _sourceType: 'Asset', _sourceId: 1, _destinationType: 'Target', _destinationId: _id
    })), { total: cards.length });
    if (path.includes('/Target/cards/')) return page(cards.find((card) => path.endsWith('/' + card._id)));
    assert.fail('Unexpected read: ' + path);
  };
  if (fullPath) request.lookupFields = new Set(['Status']);
  const limits = { maxRows: 10, maxRelationsPerCard: 10, maxRelationsPerCardMax: 100 };
  const asset = { rows: [{ Class: 'Asset', _id: 1 }] };
  const first = await executeEnrichRows(request, { from: 'asset', columns: [
    { path: '{Owns:Target}.Status', as: 'Regions' }, { path: '{Owns:Target}._id', as: 'Branch' }
  ] }, {}, { asset }, limits);
  const project = (columns) => executeEnrichRows(assert.fail, { from: 'first', columns }, {}, { first }, limits);
  return { first, project };
}

test('reprojecting related lookup leaves preserves translations and fallback codes with emptyRow false', async () => {
  for (const parts of [['_description_translation', '_description_translation'], ['_code', '_code'],
    ['_description_translation', '_code']]) {
    const { first, project } = await projectRelatedLookups(parts.map((part, i) => ({
      _id: 41 + i, Status: 17 + i, ['_Status' + part]: 'Label ' + i
    })));
    assert.equal(first.rows[0].Regions, 'Label 0, Label 1');
    const { rows } = await project([{ path: 'Regions', as: 'Final', emptyRow: false, separator: ' / ' }]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].Final, 'Label 0 / Label 1');
    assert.deepEqual(runtimeRowValue(rows[0], 'Final'), [17, 18]);
  }
});

test('lookup arrays from two related cards expand after projection without losing card correlation', async () => {
  const { first, project } = await projectRelatedLookups([
    { _id: 41, Status: [17, 18], _Status_description: ['Same', 'South'], _Status_description_translation: ['', 'Юг'] },
    { _id: 42, Status: [19, 20], _Status_description: ['Same', ''], _Status_code: ['A', 'B'] }
  ], false);
  assert.deepEqual(runtimeRowValue(first.rows[0], 'Regions'), [[17, 18], [19, 20]]);
  const column = { path: 'Regions', as: 'Final', multiMode: 'rows', separator: ' / ' };
  const { rows } = await project([column]);
  assert.deepEqual(rows.map((row) => [row.Final, runtimeRowValue(row, 'Final')]),
    [['Same', 17], ['Юг', 18], ['Same', 19], ['B', 20]]);
  const joined = await project([{ ...column, multiMode: 'join' }]);
  assert.equal(joined.rows[0].Final, 'Same / Юг / Same / B');
  const paired = await project([{ ...column, correlationKey: 'branch' },
    { path: 'Branch', as: 'Owner', multiMode: 'rows', correlationKey: 'branch' }]);
  assert.deepEqual(paired.rows.map((row) => [row.Owner, row.Final]), [['41', 'Same / Юг'], ['42', 'Same / B']]);
});

test('equal lookup descriptions from separate cards do not merge different IDs', async () => {
  const { first, project } = await projectRelatedLookups([
    { _id: 41, Status: 17, _Status_description: 'Alpha' },
    { _id: 42, Status: 18, _Status_description: 'Alpha' }
  ], false);
  assert.equal(first.rows[0].Regions, 'Alpha, Alpha');
  const { rows } = await project([{ path: 'Regions', as: 'Final', multiMode: 'rows' }]);
  assert.deepEqual(rows.map((row) => runtimeRowValue(row, 'Final')), [17, 18]);
});

test('lookup IDs and labels survive a match prefix and a common union column', async () => {
  const { first } = await projectRelatedLookups([
    { _id: 41, Status: [17, 18], _Status_description_translation: ['Alpha', 'Beta'] },
    { _id: 42, Status: [19], _Status_code: ['C'] }
  ]);
  const limits = { maxRows: 10 };
  const source = { rows: [{ Parent: 1 }] };
  const matched = await executeMatchRows({ from: 'source', with: 'first', rightPrefix: 'branch_',
    rules: [{ leftColumn: 'Parent', rightColumn: '_id', operator: 'equals' }] }, {}, { source, first }, limits);
  const union = executeUnionRows({ from: 'matched', with: 'first', distinct: false,
    on: [{ left: 'branch_Regions', right: 'Regions', output: 'Common' }] }, { matched, first }, limits);
  const { rows } = await executeEnrichRows(assert.fail, { from: 'union', columns: [
    { path: 'Common', as: 'Final', multiMode: 'rows', emptyRow: false }
  ] }, {}, { union }, limits);
  const expected = [['Alpha', 17], ['Beta', 18], ['C', 19]];
  assert.deepEqual(rows.map((row) => [row.Final, runtimeRowValue(row, 'Final')]), [...expected, ...expected]);
});

function extraction(count, readPage, fields = ['SerialNumber']) {
  const rows = cards(count).map((card) => ({ Class: 'Asset', ...card }));
  const request = async (path) => {
    const url = new URL(path, 'http://mock');
    if (url.pathname === classesPath + '/Asset/attributes') return page(fields.map((name) => ({ name, type: 'string' })));
    assert.equal(url.pathname, classesPath + '/Asset/cards');
    return readPage(url.searchParams, path);
  };
  request.extractionCards = new Map(rows.map((card) => ['Asset:' + card._id, { card, fromList: true }]));
  return { request, run: () => materializeExtractionTableRows(request, rows, ['Code'], { attributes: new Map() }) };
}

test('extraction keeps its deadline and never merges a batch interrupted on a later page', async () => {
  const timeout = Object.assign(new Error('timeout'), { code: 'draft_preview_timeout' });
  const starts = [];
  const { request, run } = extraction(3, (query) => {
    const start = Number(query.get('start'));
    starts.push(start);
    return page([{ _id: start + 1, SerialNumber: 'detail' }], { total: 3 });
  });
  request.assertDeadline = () => { if (starts.length === 2) throw timeout; };
  await assert.rejects(run(), (error) => error === timeout);
  assert.deepEqual(starts, [0, 1]);
  for (const { card } of request.extractionCards.values()) assert.equal(Object.hasOwn(card, 'SerialNumber'), false);
});

test('extraction fails closed on an absent detail, duplicate ID or impossible page metadata', async () => {
  const unexpected = () => assert.fail('unexpected retry');
  const absent = extraction(1, unexpected);
  absent.request.extractionCards.set('Asset:1', { card: null, statusCode: 404 });
  await assert.rejects(absent.run(), { code: 'extraction_cards_incomplete' });
  for (const response of [
    page([cards(1)[0], { _id: '1' }]), page(cards(1), { total: 1 }),
    page(cards(2), { total: 'invalid' }), page(cards(2), { count: 3 })
  ]) {
    const { run } = extraction(2, (query) => query.has('start') ? unexpected() : response);
    await assert.rejects(run(), { code: 'extraction_cards_incomplete', statusCode: 422 });
  }
});

test('extraction splits long Id filters before reading without dropping attributes or skipping a batch', async () => {
  const fields = Array.from({ length: 80 }, (_, i) => 'ProjectedAttribute' + i);
  const batches = [];
  const { run } = extraction(23, (query, path) => {
    assert.ok(Buffer.byteLength(path) <= 4096);
    assert.equal(query.get('attributes'), fields.join(','));
    const { attribute } = JSON.parse(query.get('filter'));
    const ids = (attribute.or || [attribute]).map(({ simple }) => Number(simple.value[0]));
    batches.push(ids);
    return page(ids.map((_id) => ({ _id, [fields[0]]: 'SN-' + _id })), { total: ids.length });
  }, fields);
  const { rows } = await run();
  assert.ok(batches[0].length < 20);
  assert.deepEqual(batches.flat(), cards(23).map(({ _id }) => _id));
  assert.equal(rows.at(-1)[fields[0]], 'SN-23');
  await assert.rejects(extraction(1, () => assert.fail('unprojected read'), ['X'.repeat(4096)]).run(),
    { code: 'extraction_cards_incomplete' });
});

test('strict selection uses exactly one lookahead with the same filter, even on ordinary tables', async () => {
  for (const probe of [[], cards(1, 2)]) {
    const f = fixture((path, start) => path === classesPath
      ? page([classItem('Asset')], { total: 1 })
      : start ? page(probe, { count: probe.length }) : page(cards(2).map((row) => ({ ...row, Code: 'wanted' })), { count: 2 }));
    const result = await f.run({}, {}, true, { field: 'Code', idField: 'Code', value: 'wanted', token: encodeLargeTableKey('wanted') });
    assert.equal(result.truncated, Boolean(probe.length));
    assert.deepEqual(result.rows.map((row) => row._id), [1, 2]);
    assert.deepEqual(f.requests.slice(1).map(({ start, limit }) => [start, limit]), [[0, 2], [2, 1]]);
    const filter = f.requests[1].query.get('filter');
    assert.ok(filter);
    assert.equal(f.requests[2].query.get('filter'), filter);
    assert.deepEqual(f.evidence.map((item) => [item.limitName, item.reason, item.observed]),
      probe.length ? [['maxSelectionScanRows', 'limit_exceeded', 2]] : []);
  }
});

test('selection follows the server page cap and advances by the cards received, even without a total', async () => {
  for (const strict of [true, false]) for (const [count, total] of [[3, undefined], [4, undefined], [5, 5], [6, undefined]]) {
    const f = fixture((path, start, limit) => {
      if (path === classesPath) return page([classItem('Asset')], { total: 1 });
      const cap = Math.min(2, limit);
      const data = cards(count).slice(start, start + cap);
      return page(data, { start: String(start), limit: String(cap), count: data.length, total });
    }, { maxRows: 5 });
    const result = await f.run({}, {}, strict);
    assert.deepEqual(result.rows.map(({ _id }) => _id), cards(Math.min(5, count)).map(({ _id }) => _id));
    assert.equal(result.truncated, count > 5);
    assert.deepEqual(f.requests.slice(1).map(({ start }) => start),
      count === 3 ? [0, 2, 3] : count === 6 ? [0, 2, 4, 5] : [0, 2, 4]);
    assert.deepEqual(f.evidence.map(({ reason }) => reason), count > 5 ? ['limit_exceeded'] : []);
  }
});

test('selection rejects inconsistent page metadata, including an empty lookahead at the wrong offset', async () => {
  for (const [offset, meta] of [
    [2, { start: 3 }], [2, { start: 1, total: 2 }], [2, { start: 'invalid' }], [2, { limit: 0 }],
    [0, { start: 1, total: 2 }], [0, { limit: 1 }], [0, { limit: 'invalid' }], [0, { total: 2, totalCount: 3 }]
  ]) {
    const f = fixture((path, start) => path === classesPath ? page([classItem('Asset')], { total: 1 })
      : page(start ? [] : cards(2), start === offset ? meta : { count: 2 }));
    const result = await f.run();
    assert.equal(result.truncated, true, JSON.stringify(meta));
    assert.deepEqual(f.requests.slice(1).map(({ start }) => start), offset ? [0, 2] : [0]);
    assert.deepEqual(f.evidence.map(({ reason, limitHit }) => [reason, limitHit]), [['completeness_unconfirmed', false]]);
  }
});

test('strict selection rejects a short count conflict and prioritizes a consistent total above the scan cap', async () => {
  for (const [meta, reason, total, continuation = false] of [
    [{ count: 2 }, 'completeness_unconfirmed', undefined],
    [{ count: 9, total: 1 }, undefined, 1],
    [{ count: 0 }, undefined, null, true],
    [{ total: 2 }, 'completeness_unconfirmed', 2, true],
    [{ total: 0 }, 'completeness_unconfirmed', undefined],
    [{ total: 'invalid' }, 'completeness_unconfirmed', undefined],
    [{ count: 2, total: 3 }, 'limit_exceeded', 3, true]
  ]) {
    const f = fixture((path, start) => {
      if (path === classesPath) return page([classItem('Asset')], { total: 1 });
      if (start) return page(total === 3 ? cards(1, start) : [], { total });
      return page(cards(1), meta);
    });
    assert.equal((await f.run()).truncated, Boolean(reason));
    assert.deepEqual(f.requests.slice(1).map(({ start }) => start), continuation ? [0, 1] : [0]);
    assert.deepEqual(f.evidence.map((item) => [item.reason, item.observed, item.total]), reason ? [[reason, total === 3 ? 2 : 1, total]] : []);
  }
});

test('strict selection keeps total across missing pages and rejects contradictory totals', async () => {
  for (const [later, complete] of [[undefined, true], [1001, true], [1002, false], [1000, false]]) {
    const f = fixture((path, start) => {
      if (path === classesPath) return page([classItem('Asset')], { total: 1 });
      return start ? page(cards(1, start), { count: 1001, total: later }) : page(cards(1000), { total: '1001' });
    }, { maxRows: 1002, maxSelectionScanRows: 1002 });
    assert.equal((await f.run()).truncated, !complete);
    assert.deepEqual(f.requests.slice(1).map(({ start, limit }) => [start, limit]), [[0, 1000], [1000, 2]]);
    assert.deepEqual(f.evidence.map((item) => item.reason), complete ? [] : ['completeness_unconfirmed']);
  }
});

test('strict selection does not probe without a REST slot, or accept a repeated lookahead row', async () => {
  for (const maxRestCalls of [2, 3]) {
    const f = fixture((path, start) => path === classesPath
      ? page([classItem('Asset')], { total: 1 }) : page(cards(start ? 1 : 2)), { maxRestCalls });
    assert.equal((await f.run()).truncated, true);
    assert.equal(f.requests.length, maxRestCalls);
    assert.deepEqual(f.evidence.map(({ limitName, reason, observed, total }) => [limitName, reason, observed, total]), maxRestCalls === 2
      ? [['maxRestCalls', 'limit_exceeded', 2, undefined]]
      : [['maxSelectionScanRows', 'completeness_unconfirmed', 2, undefined]]);
  }
});

test('ordinary selection probes count-only pages within budget and never returns the extra card', async () => {
  for (const count of [1, 2, 3]) for (const confirmed of [false, true]) {
    const f = fixture((path, start, limit) => {
      if (path === classesPath) return page([classItem('Asset')], { total: 1 });
      const data = cards(count).slice(start, start + limit);
      return page(data, { count: data.length, ...(confirmed ? { total: count } : {}) });
    });
    const result = await f.run({}, {}, false);
    assert.equal(result.rows.length, Math.min(2, count));
    assert.equal(result.truncated, count > 2);
    assert.deepEqual(f.requests.slice(1).map(({ start, limit }) => [start, limit]),
      confirmed ? [[0, 2]] : [[0, 2], [Math.min(count, 2), 1]]);
    assert.deepEqual(f.evidence.map(({ reason }) => reason), count > 2 ? ['limit_exceeded'] : []);
  }
  const capped = fixture((path) => path === classesPath ? page([classItem('Asset')], { total: 1 })
    : page(cards(2), { count: 2 }), { maxSelectionScanRowsMax: 2 });
  assert.equal((await capped.run({}, {}, false)).truncated, true);
  assert.equal(capped.requests.length, 2);
  assert.equal(capped.evidence[0].reason, 'completeness_unconfirmed');
});

function pagedCatalog(items, detail, { repeat = false, denyCards = false } = {}) {
  return (path, start, limit) => {
    if (path === classesPath) return page(items.slice(repeat ? 0 : start, (repeat ? 0 : start) + limit), { total: items.length });
    if (path === classesPath + '/Asset') return detail === null ? { ok: false, statusCode: 404 } : page(detail);
    assert.match(path, /\/cards$/);
    return denyCards ? { ok: false, statusCode: 403 } : page([], { total: 0 });
  };
}

test('selection reports the shared scan budget and totals across subclasses, not the final allowance', async () => {
  const classes = [classItem('Asset', { prototype: true }), ...['First', 'Second'].map((name) => classItem(name, { parent: 'Asset' }))];
  for (const [step, limits, configKey, requested] of [
    [{ scanLimit: 5 }, { maxRows: 10 }, 'scanLimit', 5],
    [{ scanLimit: 9 }, { maxRows: 10, maxSelectionScanRowsMax: 5 }, 'maxSelectionScanRowsMax', 9],
    [{ filters: [{ path: 'Code', op: 'matches', regex: '^absent' }] }, { maxRows: 2, maxSelectionScanRows: 5 }, 'maxSelectionScanRowsDefault', undefined],
    [{}, { maxRows: 4, maxSelectionScanRowsMax: 5 }, 'maxSelectionScanRowsMax', 7]
  ]) {
    const f = fixture((path, start, limit) => {
      if (path === classesPath) return page(classes, { total: classes.length });
      const total = path.endsWith('/First/cards') ? 3 : 4;
      return page(cards(total).slice(start, start + limit), { total });
    }, limits);
    const result = await f.run(step);
    assert.equal(result.truncated, true);
    assert.equal(result.scannedCards, 5);
    assert.equal(result.selectionScan.scanLimit, 5);
    assert.equal(result.selectionScan.availableTotal, 7);
    const scan = f.evidence.filter(({ limitName }) => limitName === 'maxSelectionScanRows');
    assert.deepEqual(scan, [result.selectionScan.evidence]);
    assert.deepEqual(scan.map((item) => [item.observed, item.total, item.effectiveLimit, item.configKey, item.requested]),
      [[5, 7, 5, configKey, requested]]);
  }
});

test('selection exhausts the shared scan only when another subclass still needs a read', async () => {
  for (const [step, limits, configKey] of [
    [{ scanLimit: 5 }, { maxRows: 10 }, 'scanLimit'],
    [{}, { maxRows: 5, maxSelectionScanRowsMax: 5 }, 'maxSelectionScanRowsMax']
  ]) for (const more of [false, true]) {
    const classes = [classItem('Asset', { prototype: true }), classItem('First', { parent: 'Asset' }),
      classItem('Second', { parent: 'Asset' })];
    if (more) classes.push(classItem('Third', { parent: 'Asset' }));
    const f = fixture((path) => {
      if (path === classesPath) return page(classes, { total: classes.length });
      if (path.endsWith('/First/cards')) return page(cards(2), { total: 2 });
      assert.equal(path, classesPath + '/Second/cards');
      return page(cards(3, 2), { total: 3 });
    }, limits);
    const result = await f.run(step);
    assert.deepEqual(f.requests.slice(1).map(({ limit }) => limit), [5, 3]);
    assert.deepEqual(result.rows.map(({ _id }) => _id), [1, 2, 3, 4, 5]);
    assert.equal(result.truncated, more);
    assert.equal(result.rowLimitReached, false);
    if (!more) {
      assert.equal(result.selectionScan, null);
      assert.deepEqual(f.evidence, []);
      continue;
    }
    assert.equal(result.selectionScan.availableTotal, null);
    assert.deepEqual(result.selectionScan.classes, ['Third']);
    assert.deepEqual(f.evidence, [result.selectionScan.evidence]);
    const [scan] = f.evidence;
    assert.equal(scan.limitName, 'maxSelectionScanRows');
    assert.equal(scan.configKey, configKey);
    assert.equal(scan.reason, 'limit_exceeded');
    assert.equal(scan.limitHit, true);
    assert.deepEqual([scan.effectiveLimit, scan.observed, scan.unit], [5, 5, 'cards']);
    assert.equal(Object.hasOwn(scan, 'total'), false);
  }
});

test('a later subclass hitting the scan limit cannot hide an inconsistent page', async () => {
  const classes = [classItem('Asset', { prototype: true }),
    ...['First', 'Second', 'Third'].map((name) => classItem(name, { parent: 'Asset' }))];
  const f = fixture((path) => {
    if (path === classesPath) return page(classes, { total: classes.length });
    if (path.endsWith('/First/cards')) return page(cards(1), { start: 1, total: 1 });
    assert.equal(path, classesPath + '/Second/cards');
    return page(cards(1, 1), { total: 2 });
  }, { maxRows: 5 });
  const result = await f.run({ scanLimit: 2 });
  assert.equal(result.truncated, true);
  assert.deepEqual(f.evidence.map(({ reason, limitHit }) => [reason, limitHit]), [['completeness_unconfirmed', false]]);
});

test('selection does not invent aggregate totals for missing metadata or reinterpret calls as cards', async () => {
  const classes = [classItem('Asset', { prototype: true }), ...['First', 'Second'].map((name) => classItem(name, { parent: 'Asset' }))];
  for (const maxRestCalls of [3, 4]) {
    const f = fixture((path, start) => {
      if (path === classesPath) return page(classes, { total: classes.length });
      if (path.endsWith('/First/cards')) return page(cards(3));
      return page(cards(2), maxRestCalls === 3 ? {} : { total: 4 });
    }, { maxRows: 10, maxRestCalls });
    const { selectionScan } = await f.run({ scanLimit: 5 });
    assert.equal(selectionScan.availableTotal, null);
    assert.deepEqual(f.evidence, [selectionScan.evidence]);
    const { unit, observed, effectiveLimit, total } = selectionScan.evidence;
    assert.deepEqual([unit, observed, effectiveLimit, total],
      maxRestCalls === 3 ? ['calls', 3, 3, undefined] : ['cards', 5, 5, undefined]);
  }
});

test('strict class selection is independent of global catalog size at 500 and 501', async () => {
  const leaf = classItem('Asset', { prototype: false, _can_read: true });
  for (const size of [500, 501]) {
    const items = [...Array.from({ length: size - 1 }, (_, i) => classItem('Other' + i)), leaf];
    const f = fixture(pagedCatalog(items, leaf), { maxClasses: 1 });
    assert.equal((await f.run()).truncated, false);
    assert.deepEqual(f.evidence, []);
    assert.deepEqual(f.requests.map(({ path, start, limit }) => [path, start, limit]), [
      [classesPath, 0, 500],
      ...(size === 501 ? [[classesPath + '/Asset', 0, 0], [classesPath, 500, 500]] : []),
      [classesPath + '/Asset/cards', 0, 2]
    ]);
    assert.equal(f.requests[0].query.get('scope'), 'service');
    if (size === 501) {
      assert.equal(f.requests[1].query.get('scope'), 'service');
      assert.deepEqual(f.requests[1].options, { optionalMissing: true });
    }
  }
});

test('strict class selection pages for every required descendant and reports 501, not global catalog size', async () => {
  const root = classItem('Asset', { prototype: true, _can_read: false });
  const bridge = classItem('Bridge', { parent: 'Asset', prototype: true, _can_read: false });
  for (const required of [500, 501]) {
    const items = [
      root, bridge, classItem('Hidden', { parent: 'Bridge', _can_read: false }), classItem('Unrelated'),
      ...Array.from({ length: required }, (_, i) => classItem('Child' + i, { parent: 'Bridge' }))
    ];
    const f = fixture(pagedCatalog(items, root));
    assert.equal((await f.run()).truncated, required > 500);
    assert.deepEqual(f.requests.filter((item) => item.path === classesPath).map(({ start, limit }) => [start, limit]),
      [[0, 500], [500, 500]]);
    const cardRequests = f.requests.filter((item) => item.path.endsWith('/cards'));
    assert.deepEqual(cardRequests.map(({ path }) => path), required === 500
      ? Array.from({ length: required }, (_, i) => classesPath + '/Child' + i + '/cards') : []);
    assert.deepEqual(f.evidence.map((item) => [item.limitName, item.reason, item.effectiveLimit, item.observed]),
      required === 500 ? [] : [['maxClasses', 'limit_exceeded', 500, 501]]);
  }
});

test('strict class lookup does not infer leafhood or read denied classes from partial metadata', async () => {
  const root = classItem('Asset');
  const items = [root, ...Array.from({ length: 499 }, (_, i) => classItem('Other' + i)),
    classItem('Child', { parent: 'Asset' })];
  for (const detail of [null, root, classItem('Wrong', { prototype: false, _can_read: true }),
    classItem('Asset', { prototype: false, _can_read: true })]) {
    const f = fixture(pagedCatalog(items, detail));
    assert.equal((await f.run()).truncated, false);
    assert.equal(f.requests.at(-1).path, classesPath + '/Child/cards');
  }
  const repeated = fixture(pagedCatalog(items, root, { repeat: true }));
  assert.equal((await repeated.run()).truncated, true);
  assert.equal(repeated.requests.length, 3);
  assert.equal(repeated.evidence[0].reason, 'completeness_unconfirmed');

  const deniedMetadata = fixture(pagedCatalog([classItem('Asset', { _can_read: false })]));
  await assert.rejects(deniedMetadata.run(), { cmdbuildStatus: 403 });
  assert.equal(deniedMetadata.requests.length, 1);

  const leaf = classItem('Asset', { prototype: false, _can_read: true });
  const deniedRead = fixture(pagedCatalog(items.slice(1).map((item) => ({ ...item, parent: 'Class' })), leaf, { denyCards: true }),
    { maxClassesMax: 499 });
  await assert.rejects(deniedRead.run(), /cards request for Asset failed with status 403/);
  assert.equal(deniedRead.requests.at(-1).path, classesPath + '/Asset/cards');
});

test('strict selection class budget spans driver-resolved class names, and row evidence identifies the owner', async () => {
  const names = [classItem('Asset'), classItem('Other')];
  const scoped = fixture(pagedCatalog(names), { maxClasses: 1 });
  const context = { driver: { rows: [{ Type: 'Asset' }, { Type: 'Other' }] } };
  assert.equal((await scoped.run({ className: '', from: 'driver', classColumn: 'Type' }, context)).truncated, true);
  assert.deepEqual(scoped.evidence.map((item) => [item.limitName, item.observed]), [['maxClasses', 2]]);
  for (const largeTableExecution of [false, true]) {
    const f = fixture((path) => path === classesPath ? page(names, { total: 2 }) : page(cards(2), { total: 2 }),
      { largeTableExecution });
    const result = await f.run({ className: '', from: 'driver', classColumn: 'Type' }, context);
    assert.equal(result.rowLimitReached, true);
    assert.deepEqual(f.evidence.map((item) => [item.limitName, item.source, item.configKey]), [
      ['maxRows', 'runtime-settings', 'maxSelectionScanRowsDefault']
    ]);
  }
});
