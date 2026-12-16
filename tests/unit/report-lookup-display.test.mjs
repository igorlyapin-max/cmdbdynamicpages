import assert from 'node:assert/strict';
import test from 'node:test';
import { checkLookupSample, createLookupDisplay, readLookupValues } from '../../scripts/report-lookup-display.mjs';

test('lookup sample checks require the right type, value and readable response', async () => {
  const probe = (response) => checkLookupSample(async (path, options) => {
    assert.equal(path, '/cmdbuild/services/rest/v3/lookup_types/Device%20types/values/42');
    assert.equal(options.advisory, true);
    return response;
  }, 'Device types', '42');
  for (const [data, expected] of [
    [{ _id: 42, _type: 'Device types' }, 'allowed'], [{ id: '42' }, 'allowed'],
    [{ _id: 42, _can_read: false }, 'denied'], [{ _id: 42, permissions: { canRead: false } }, 'denied'],
    [{ _id: 42, _type: 'Other' }, 'unconfirmed'], [{ _id: 43 }, 'unconfirmed'], [null, 'unconfirmed']
  ]) assert.equal(await probe({ ok: true, json: { data } }), expected);
  assert.equal(await probe({ ok: true, json: { success: false, data: { _id: 42 } } }), 'unconfirmed');
  for (const [statusCode, expected] of [[403, 'denied'], [404, 'missing'], [500, 'unconfirmed']]) {
    assert.equal(await probe({ statusCode }), expected);
  }
  for (const [type, id] of [['..', '42'], ['A/B', '42'], ['A', '../42'], ['A', '0']]) {
    assert.equal(await checkLookupSample(assert.fail, type, id), 'unconfirmed');
  }
});

test('filtered lookup catalogs must not be stored as complete dictionaries', async () => {
  const result = await readLookupValues(async () => ({ ok: true, json: { data: [
    { _id: 7, description: 'Visible' }, { _id: 8, description: 'Private', _can_read: false }
  ] } }), 'Models');
  assert.equal(result.reason, 'lookup_incomplete');
  assert.deepEqual(result.value.map(({ label }) => label), ['Visible']);
});

function hierarchy(catalogs) {
  const calls = [];
  const warnings = [];
  async function request(path) {
    const url = new URL(path, 'http://test.invalid');
    const name = decodeURIComponent(url.pathname.split('/').at(-2));
    const start = Number(url.searchParams.get('start'));
    const limit = Number(url.searchParams.get('limit'));
    calls.push([name, start]);
    const values = catalogs[name];
    if (!Array.isArray(values)) return values || { ok: false, statusCode: 404 };
    return { ok: true, json: { data: values.slice(start, start + limit), meta: { total: values.length } } };
  }
  return { calls, warnings, display: createLookupDisplay((type) => readLookupValues(request, type),
    (reason) => warnings.push(reason)) };
}

const models = [
  { _id: 1, description: 'HP 4000', parent_type: 'Types', parent_id: 1 },
  { _id: 2, description: 'HP 4000', parent_type: 'Types', parent_id: 2 }
];
const types = [
  { _id: 1, description: 'Printer', _description_translation: 'Принтер', parent_type: 'Categories', parent_id: 3 },
  { _id: 2, description: 'Scanner', _description_translation: 'Сканер', parent_type: 'Categories', parent_id: 3 }
];

test('lookup paths use typed IDs, translations and one read per type for 15000 rows', async () => {
  const { calls, warnings, display } = hierarchy({ Models: models, Types: types,
    Categories: [{ _id: 3, description: 'Оргтехника', parent_type: 'Optional', parent_id: null }] });
  const printer = 'Оргтехника \\ Принтер \\ HP 4000';
  const scanner = 'Оргтехника \\ Сканер \\ HP 4000';
  for (let i = 0; i < 15000; i++) {
    assert.equal(await display('Models', i % 2 + 1, 'HP 4000'), i % 2 ? scanner : printer);
  }
  assert.equal(await display('Models', [{ _id: 1 }, '2'], '', '; '), printer + '; ' + scanner);
  assert.equal(await display('Categories', 3, 'Оргтехника'), 'Оргтехника');
  assert.deepEqual(calls, [['Models', 0], ['Types', 0], ['Categories', 0]]);
  assert.deepEqual(warnings, []);
});

test('empty values and supplied paths do not read dictionaries', async () => {
  const { display, calls } = hierarchy({});
  assert.equal(await display('Models', null, ''), '');
  assert.equal(await display('Models', [], ''), '');
  assert.equal(await display('Models', { _id: 3, fullPath: ['Types', 'HP'] }, 'HP'), 'Types \\ HP');
  assert.deepEqual(calls, []);
});

test('supplied paths retain their labels without claiming a verified chain of parents', async () => {
  const samples = new Map();
  const warnings = [];
  const display = createLookupDisplay(() => assert.fail('unexpected lookup'), (reason) => warnings.push(reason), { samples });
  assert.equal(await display('Models', { fullPath: 'Supplied' }, 'Leaf'), 'Supplied');
  assert.equal(await display('Models', { _id: 7, fullPath: ['Printer', 'Laser'] }, ''), 'Printer \\ Laser');
  assert.equal(samples.size, 0);
  assert.deepEqual(warnings, ['lookup_supplied_unverified']);
});

test('a prepared view records the first available value for each type even after a missing row', async () => {
  const samples = new Map();
  const warnings = [];
  const catalogs = { Models: [{ id: '7', label: 'Laser', parentId: '4', parentType: 'Types' }],
    Types: [{ id: '4', label: 'Printer' }] };
  const display = createLookupDisplay(async (type) => ({ value: catalogs[type] }), (reason) => warnings.push(reason), { samples });
  assert.equal(await display('Models', 8, 'Retired'), 'Retired');
  assert.equal(await display('Models', { _id: 7 }, ''), 'Printer \\ Laser');
  assert.deepEqual([...samples], [['Models', '7'], ['Types', '4']]);
  assert.deepEqual(warnings, ['lookup_value_unavailable']);
});

test('paging follows the total and never reads a lookup by card ID', async () => {
  const { calls, warnings, display } = hierarchy({ 'Device types': Array.from({ length: 1001 },
    (_, i) => ({ _id: i + 1, description: 'Type ' + i })) });
  assert.equal(await display('Device types', 1001, ''), 'Type 1000');
  assert.deepEqual(calls, [['Device types', 0], ['Device types', 1000]]);
  assert.deepEqual(warnings, []);
});

test('lookup paging follows all total aliases and an upstream page cap without a total', async () => {
  for (const key of ['total', 'total_count', 'totalCount', null]) for (const nested of [false, true]) {
    const offsets = [];
    const result = await readLookupValues(async (path) => {
      const start = Number(new URL(path, 'http://test.invalid').searchParams.get('start'));
      offsets.push(start);
      const json = { data: models.slice(start, start + 1), meta: { start } };
      if (key) (nested ? json.meta : json)[key] = '2';
      else json.meta.limit = 1;
      return { ok: true, json };
    }, 'Models');
    assert.equal(result.reason, undefined);
    assert.deepEqual(result.value.map((item) => item.id), ['1', '2']);
    assert.deepEqual(offsets, key ? [0, 1] : [0, 1, 2]);
    assert.equal(result.savedRestCalls, offsets.length);
  }
});

test('lookup paging rejects contradictory totals, wrong offsets and missing pages', async () => {
  for (const invalid of [
    { total: 1, meta: { totalCount: 2 } }, { total_count: 'invalid' },
    { meta: { start: 1 } }, { meta: { limit: 0 } }, { meta: { count: 3 } }, { total: 3 }
  ]) {
    const result = await readLookupValues(async (path) => ({ ok: true,
      json: { data: path.includes('start=0') ? models : [], ...invalid } }), 'Models');
    assert.equal(result.reason, 'lookup_incomplete', JSON.stringify(invalid));
  }
});

test('lookup translation fallback is local to the card, including cached and unresolved results', async () => {
  const { display, warnings } = hierarchy({ Models: models, Types: types, Categories: [{ _id: 3, description: 'A' }] });
  assert.equal(await display('Models', 1, 'Модель', ', ', { translations: 'Модель' }), 'A \\ Принтер \\ Модель');
  assert.equal(await display('Models', 1, 'HP 4000'), 'A \\ Принтер \\ HP 4000');
  assert.equal(await display('Models', [1, 404, 2], '', ' / ', { descriptions: ['HP 4000', 'Other', 'HP 4000'] }),
    'A \\ Принтер \\ HP 4000 / Other / A \\ Сканер \\ HP 4000');
  assert.deepEqual(warnings, ['lookup_value_unavailable']);
});

test('a missing dictionary label never binds a cached path to the first card translation', async () => {
  for (const translatedFirst of [true, false]) {
    const { display, warnings, calls } = hierarchy({
      Models: [{ _id: 1, parent_type: 'Types', parent_id: 2 }],
      Types: [{ _id: 2, description: 'Printer' }]
    });
    for (const translated of [translatedFirst, !translatedFirst, translatedFirst]) {
      const result = await display('Models', 1, 'HP', ', ', { translations: translated ? 'Laser' : '' });
      assert.equal(result, translated ? 'Printer \\ Laser' : 'HP');
    }
    assert.deepEqual(warnings, ['lookup_value_unavailable']);
    assert.deepEqual(calls, [['Models', 0], ['Types', 0]]);
  }
});

test('related lookup arrays keep per-card order, translations, missing positions and separator', async () => {
  const { display, warnings } = hierarchy({ Models: models, Types: types, Categories: [{ _id: 3, description: 'A' }] });
  assert.equal(await display('Models', [[2, 404], [], [1, 2]], '', ' / ', {
    translations: [['First', ''], [], ['', 'Last']],
    descriptions: [['HP', 'Missing'], [], ['HP', 'HP']]
  }), 'A \\ Сканер \\ First / Missing / A \\ Принтер \\ HP 4000 / A \\ Сканер \\ Last');
  assert.deepEqual(warnings, ['lookup_value_unavailable']);
});

test('missing, denied or unreadable parents preserve only visible labels and warn once per reason', async () => {
  for (const Categories of [undefined, { ok: false, statusCode: 403 }, [],
    [{ _id: 3, _can_read: false, description: 'Private' }]]) {
    const { calls, warnings, display } = hierarchy({ Models: models, Types: types, Categories });
    for (let i = 0; i < 8; i++) assert.equal(await display('Models', 1, 'HP 4000'), 'Принтер \\ HP 4000');
    assert.equal(calls.length, 3);
    assert.ok(warnings.includes('lookup_value_unavailable'));
    assert.equal(warnings.length, new Set(warnings).size);
  }
});

test('lookup cycles stop before repeating an edge and preserve the accessible chain', async () => {
  const { calls, warnings, display } = hierarchy({ A: [{ _id: 1, description: 'Leaf', parent_type: 'B', parent_id: 1 }],
    B: [{ _id: 1, description: 'Parent', parent_type: 'A', parent_id: 1 }] });
  assert.equal(await display('A', 1, 'Leaf'), 'Parent \\ Leaf');
  assert.deepEqual(warnings, ['lookup_cycle']);
  assert.equal(calls.length, 2);
});

test('an ambiguous page or missing type cannot silently select a different branch', async () => {
  const { display, warnings } = hierarchy({ Models: [
    { _id: 1, description: 'Only', parent_id: 1 }, { _id: 2, _type: 'Other', description: 'Wrong' }
  ] });
  assert.equal(await display('Models', 1, 'Only'), 'Only');
  assert.equal(await display('Models', 2, 'Leaf'), 'Leaf');
  assert.ok(warnings.includes('lookup_incomplete'));
  assert.ok(warnings.includes('lookup_parent_type_missing'));
});
