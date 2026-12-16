import assert from 'node:assert/strict';
import test from 'node:test';
import { renderCellTemplate, renderDynamicPagesShell, tablePageResult } from '../../scripts/dev-proxy-server.mjs';
import { reportCsvChunks } from '../../scripts/report-csv.mjs';
import {
  LARGE_TABLE_DEFAULT_PAGE_SIZE,
  LARGE_TABLE_MAX_PAGE_SIZE,
  LARGE_TABLE_ROW_BUDGET,
  LARGE_TABLE_MAX_MEMBERSHIPS,
  LARGE_TABLE_MAX_AGGREGATE_CELL_LENGTH,
  normalizeLargeTablePresentation,
  validateLargeTablePresentation,
  buildLargeTableIndex,
  createReportCellComparator,
  createViewerFilters,
  encodeLargeTableKey,
  resolveLargeTableKey,
  queryLargeTableExport,
  queryLargeTablePage
} from '../../scripts/report-table-pages.mjs';

const selector = { kind: 'result', source: 'parents', idField: 'identity', labelField: 'title', matchField: 'Parent' };
const allConfig = { mode: 'all', groupKeys: [], reductions: [] };
const keyConfig = { ...allConfig, mode: 'key', selector };

function table(config, columns, rows) {
  return { name: 'result', published: true, columns, rows, presentation: { largeTable: config } };
}

test('large tables are opt-in and normalized without copying unrelated configuration', () => {
  assert.equal(normalizeLargeTablePresentation(undefined), null);
  assert.equal(normalizeLargeTablePresentation({}), null);
  assert.deepEqual(validateLargeTablePresentation(null), []);
  assert.equal(buildLargeTableIndex(table(undefined, ['N'], [{ N: 1 }])), null);
  assert.equal(queryLargeTablePage(null), null);
  assert.deepEqual(normalizeLargeTablePresentation({ mode: 'all' }), allConfig);
  assert.deepEqual(normalizeLargeTablePresentation({
    mode: 'key', selector: { ...selector, kind: 'class', source: ' ParentClass ', parameter: ' object ', extra: 7 },
    groupKeys: [' Group '], reductions: [{ column: ' Info ', kind: 'tuples', fields: [' Proto ', 'Port'], separator: ' | ', unknown: true }]
  }), {
    mode: 'key', selector: { ...selector, kind: 'class', source: 'ParentClass', parameter: 'object' },
    groupKeys: ['Group'], reductions: [{ column: 'Info', kind: 'tuples', fields: ['Proto', 'Port'], separator: ' | ' }]
  });
});

test('validation distinguishes hidden selector match from forbidden hidden group and reduction fields', () => {
  const catalog = { fields: ['Parent', 'Visible', 'Ports', 'Hidden'], visibleFields: ['Visible', 'Ports'], optionFields: new Set(['identity', 'title']) };
  assert.deepEqual(validateLargeTablePresentation(keyConfig, catalog), []);
  assert.deepEqual(validateLargeTablePresentation({
    ...keyConfig,
    selector: { ...selector, labelField: 'notAvailable' },
    groupKeys: ['Visible', 'Hidden'],
    reductions: [
      { column: 'Ports', kind: 'tuples', fields: ['Ports', 'Hidden'] },
      { column: 'Ports', kind: 'count', separator: '!' },
      { column: 'Visible', kind: 'unique' }
    ]
  }, catalog).map(({ path }) => path), [
    'selector.labelField', 'groupKeys[1]', 'reductions[0].fields[1]', 'reductions[1].column',
    'reductions[1].separator', 'reductions[2].column'
  ]);
  assert.throws(() => buildLargeTableIndex(table({ ...allConfig, groupKeys: ['Hidden'] }, ['Visible'], [])),
    { code: 'invalid_large_table_presentation' });
});

test('option keys preserve scalar types and CMDB card identity; matches accept arrays and private raw values', () => {
  const identities = [7, '7', false, 0, { Class: 'A', _id: 7, secret: 'private' }, { className: 'B', id: 7 }];
  const [number, string, bool, zero, a, b] = identities.map(encodeLargeTableKey);
  assert.equal(new Set(identities.map(encodeLargeTableKey)).size, identities.length);
  assert.equal(encodeLargeTableKey({ _type: 'A', _id: 7 }), a);
  for (const value of [null, {}, ['7'], Infinity, NaN, '']) assert.equal(encodeLargeTableKey(value), null);
  const rows = ['number and class A', 'string', 'false', 'zero', 'class B', 'unmatched', 'number again'].map((Value) => ({ Value }));
  const options = identities.map((identity) => ({ identity, title: 'Same label', extra: 'not projected' }));
  const index = buildLargeTableIndex(table(keyConfig, ['Value'], rows), [
    { identity: 7, title: '' }, ...options, { identity: 7, title: 'Ignored' }, { identity: {}, title: 'No identity' }
  ], { matchValues: [[7, 7, { className: 'A', id: 7 }], '7', false, 0, { class: 'B', id: 7 }, null, 7] });
  const optionPage = queryLargeTablePage(index, { op: 'options', search: 'ＳＡＭＥ' });
  assert.equal(optionPage.total, 6);
  assert.deepEqual(optionPage.items.map((item) => Object.keys(item)), Array.from({ length: 6 }, () => ['key', 'label']));
  assert.deepEqual(new Set(optionPage.items.map((item) => item.key)), new Set([number, string, bool, zero, a, b]));
  assert.deepEqual(resolveLargeTableKey(index, a), { className: 'A', id: 7 });
  assert.equal(resolveLargeTableKey(index, bool), false);
  assert.equal(resolveLargeTableKey(index, encodeLargeTableKey('unknown')), null);
  assert.deepEqual([number, string, bool, zero, a, b].map((key) => queryLargeTablePage(index, { key }).table.rows.map(({ Value }) => Value)), [
    ['number and class A', 'number again'], ['string'], ['false'], ['zero'], ['number and class A'], ['class B']
  ]);
  assert.equal(queryLargeTablePage(index).total, 0);
  assert.equal(queryLargeTablePage(index, { key: encodeLargeTableKey('unknown') }).total, 0);
});

test('matches the 400-option/4,000-row workload without sending unrelated rows or all options', () => {
  const options = Array.from({ length: 400 }, (_, identity) => ({ identity, title: `Object ${String(identity).padStart(3, '0')}` }));
  const rows = Array.from({ length: 4000 }, (_, Value) => ({
    Value, Parent: Value < 350 ? [0, Value % 400] : Value % 400, hidden: 'not shown'
  }));
  const index = buildLargeTableIndex(table(keyConfig, ['Value'], rows), options);
  const first = queryLargeTablePage(index, new URLSearchParams('op=options'));
  assert.equal(first.total, 400);
  assert.equal(first.items.length, 50);
  assert.deepEqual(queryLargeTablePage(index, { op: 'options', search: '399' }).items, [
    { key: encodeLargeTableKey(399), label: 'Object 399' }
  ]);
  const scoped = queryLargeTablePage(index, { key: first.items[0].key, sort: 'Value', offset: 95, limit: 200 });
  assert.equal(scoped.total, 359);
  assert.equal(scoped.limit, 100);
  assert.deepEqual(scoped.table.rows, Array.from({ length: 100 }, (_, i) => ({ Value: 95 + i })));
  assert.equal(queryLargeTablePage(index, { key: encodeLargeTableKey(399) }).total, 10);
});

test('pages 6,000 rows after global numeric sorting and visible search, with deterministic ties', () => {
  const rows = Array.from({ length: 6000 }, (_, i) => ({ Key: 6000 - i, Text: i % 100 === 0 ? 'needle' : 'hay' }));
  const base = table(allConfig, ['Key', 'Text'], rows);
  const index = buildLargeTableIndex(base);
  const page = queryLargeTablePage(index, { sort: 'Key', direction: 'asc' });
  assert.equal(page.total, 6000);
  assert.equal(page.limit, LARGE_TABLE_DEFAULT_PAGE_SIZE);
  assert.deepEqual(page.table.rows.map((row) => row.Key), Array.from({ length: 50 }, (_, i) => i + 1));
  assert.deepEqual(queryLargeTablePage(index, { sort: 'Key', search: 'NEEDLE', offset: 49, limit: 5 }).table.rows.map((row) => row.Key), [
    5000, 5100, 5200, 5300, 5400
  ]);
  assert.deepEqual(queryLargeTablePage(index, { sort: 'Text', direction: 'asc', limit: 2 }).table.rows.map((row) => row.Key), [5999, 5998]);
  const values = [null, '2', 10, 2, '10', true, false, '-2', '-10', '1.2', '1.10'];
  const typed = buildLargeTableIndex(table(allConfig, ['Value'], values.map((Value) => ({ Value }))));
  assert.deepEqual(queryLargeTablePage(typed, { sort: 'Value' }).table.rows.map((row) => row.Value),
    [false, true, 2, 10, '-10', '-2', '1.10', '1.2', '2', '10', null]);
});

test('Viewer filters run standalone and distinguish exact values, blanks and normalized substrings', () => {
  const { match, facets } = Function('return (' + createViewerFilters.toString() + ')();')();
  const columns = ['Name', 'State'];
  const rows = ['Alpha', 'Ａlpha', 'alpha', ' Alpha ', '', null, 'Alpha'].map((Name, i) =>
    ({ Name, State: i === 6 ? 'closed' : 'Open', Hidden: 'private' }));
  const text = (row, column) => String(row[column] ?? '');
  const select = (filter) => match(rows, columns, '', [{ column: 'Name', ...filter }], text);
  assert.deepEqual(select({}), rows);
  assert.deepEqual(select({ values: [] }), []);
  assert.deepEqual(select({ values: [], exclude: true }), rows);
  assert.deepEqual(select({ values: [''] }), rows.slice(4, 6));
  assert.deepEqual(select({ values: ['Alpha', 'Alpha'] }), [rows[0], rows[6]]);
  assert.deepEqual(select({ contains: 'ＡLP', values: ['Alpha', ' Alpha '], exclude: true }), rows.slice(1, 3));
  assert.deepEqual(match(rows, columns, 'private', [], text), []);
  const columnFilters = [{ column: 'Name', values: [], contains: 'missing' }, { column: 'State', contains: 'ＰＥＮ' }];
  const query = { column: 'Name', search: 'Ｏpen', columnFilters, valueSearch: 'ALP' };
  const result = facets(rows, columns, query, text);
  assert.equal(result.total, 4);
  assert.deepEqual(new Set(result.items.map(({ value }) => value)), new Set(rows.slice(0, 4).map(({ Name }) => Name)));
  assert.ok(result.items.every(({ count }) => count === 1));
  assert.deepEqual(facets(rows, columns, { ...query, column: 'State', valueSearch: '' }, text).items, []);
  assert.equal(facets(rows, columns, { column: 'Name', search: 'alpha' }, text).total, 4);
  const reads = [];
  const read = (row, column) => {
    reads.push(column);
    return text(row, column);
  };
  assert.deepEqual(match(rows, columns, 'open', columnFilters, read), []);
  assert.deepEqual(reads, []);
  assert.deepEqual(match([rows[0]], columns, 'open', [{ column: 'Name', contains: 'a' }], read), [rows[0]]);
  assert.deepEqual(reads, ['Name', 'State']);
});

test('filterValues counts the selected display values before pagination without filtering its own column', () => {
  const rows = Array.from({ length: 120 }, (_, i) => ({ Item: 'Item ' + (i % 60), State: 'open' }));
  rows.push({ Item: 'Item 2', State: 'closed' }, { Item: 'extra', State: 'closed' });
  const index = buildLargeTableIndex(table(allConfig, ['Item', 'State'], rows));
  const query = { op: 'filterValues', column: 'Item', valueSearch: 'ＩＴＥＭ', search: 'open',
    columnFilters: [{ column: 'Item', values: ['Item 1'] }, { column: 'State', values: ['closed'], exclude: true }] };
  const items = Array.from({ length: 60 }, (_, i) => ({ value: 'Item ' + i, count: 2 }));
  for (const offset of [0, 50, 100]) {
    assert.deepEqual(queryLargeTablePage(index, { ...query, offset }), {
      items: items.slice(offset, offset + 50), total: 60, offset, limit: 50
    });
  }
  const typed = buildLargeTableIndex(table(allConfig, ['Value'], [false, 0, '0', null, '', [], ['a', 'b'], '__proto__']
    .map((Value) => ({ Value }))));
  const values = queryLargeTablePage(typed, { op: 'filterValues', column: 'Value' });
  assert.deepEqual(Object.fromEntries(values.items.map(({ value, count }) => [value, count])),
    { '': 3, false: 1, 0: 2, 'a,b': 1, ['__proto__']: 1 });
  const arrayQuery = { search: 'a,b', columnFilters: [{ column: 'Value', values: ['a,b'] }] };
  assert.deepEqual(queryLargeTablePage(typed, arrayQuery).table.rows, [{ Value: ['a', 'b'] }]);
  const csv = queryLargeTableExport(typed, { ...arrayQuery, op: 'exportCsv', filtered: true });
  assert.equal([...reportCsvChunks(csv)].join(''), '\ufeff"Value"\r\n"a,b"\r\n');
  const narrowed = queryLargeTablePage(typed, { ...arrayQuery, op: 'filterValues', column: 'Value',
    columnFilters: [{ column: 'Value', values: ['a,b', '0', '0'] }] });
  assert.equal(narrowed.total, 1);
  assert.equal(narrowed.unavailable, 1);
});

test('Viewer filters use resolved link text while CSV keeps original typed values and all matching pages', () => {
  const source = table(allConfig, ['Value'], [{ Value: -23 }, { Value: '-23' }, { Value: 15 }]);
  source.presentation.columnLinks = { Value: { mode: 'link', textTemplate: 'custom', urlTemplate: '/item' } };
  source.cellMeta = { 1: { Value: { attribute: 'Second' } } };
  const index = buildLargeTableIndex(source, [], {
    resolveCellLinks: (_, i) => ({ Value: { href: '/internal/' + i, text: i === 2 ? 'Other' : 'Shown' } })
  });
  for (const search of ['internal', 'Second', '-23']) assert.equal(queryLargeTablePage(index, { search }).total, 0);
  const query = { search: 'ＳＨＯＷ', columnFilters: [{ column: 'Value', values: ['Shown'] }], offset: 1, limit: 1 };
  const page = queryLargeTablePage(index, query);
  assert.equal(page.unfilteredTotal, 3);
  assert.equal(page.total, 2);
  assert.deepEqual(page.table.rows, [{ Value: '-23' }]);
  assert.equal(page.table.cellLinks[0].Value.text, 'Shown');
  assert.equal(page.table.cellMeta[0].Value.attribute, 'Second');
  assert.deepEqual(queryLargeTablePage(index, { op: 'filterValues', column: 'Value', search: 'show' }).items,
    [{ value: 'Shown', count: 2 }]);
  const csv = { ...query, op: 'exportCsv' };
  for (const options of [csv, { ...csv, filtered: false }]) {
    assert.deepEqual(queryLargeTableExport(index, options).rows, source.rows);
  }
  const filtered = queryLargeTableExport(index, { ...csv, filtered: true });
  assert.deepEqual(filtered.rows, source.rows.slice(0, 2));
  assert.equal([...reportCsvChunks(filtered)].join(''), '\uFEFF"Value"\r\n"-23"\r\n"\'-23"\r\n');
  assert.deepEqual(queryLargeTableExport(index, { ...csv, filtered: true, search: '',
    columnFilters: [{ column: 'Value', values: [] }] }).rows, []);
});

test('Viewer filters scope summaries, raw rows, counts and sorted CSV to the same selected key', () => {
  const config = { ...keyConfig, groupKeys: ['Group'], reductions: [{ column: 'Count', kind: 'count' }] };
  const rows = [
    { Group: 'A', Count: 8, Parent: 1 }, { Group: 'B', Count: 3, Parent: 1 },
    { Group: 'A', Count: 1, Parent: 1 }, { Group: 'A', Count: 20, Parent: 2 }
  ];
  const index = buildLargeTableIndex(table(config, ['Group', 'Count'], rows), [{ identity: 1 }, { identity: 2 }]);
  const key = encodeLargeTableKey(1);
  const query = { key, columnFilters: [{ column: 'Count', values: ['2'] }], sort: 'Count' };
  const summary = queryLargeTablePage(index, query);
  assert.equal(summary.unfilteredTotal, 2);
  assert.equal(summary.total, 1);
  assert.deepEqual(summary.table.rows, [{ Group: 'A', Count: 2 }]);
  assert.equal(queryLargeTablePage(index, { key, op: 'details', group: summary.groupIds[0] }).total, 2);
  assert.deepEqual(queryLargeTableExport(index, { ...query, op: 'exportCsv', filtered: true }).rows, summary.table.rows);
  const facets = { ...query, op: 'filterValues', column: 'Count' };
  assert.deepEqual(queryLargeTablePage(index, facets).items, [{ value: '1', count: 1 }, { value: '2', count: 1 }]);
  assert.deepEqual(queryLargeTablePage(index, { ...facets, view: 'rows' }).items,
    ['1', '3', '8'].map((value) => ({ value, count: 1 })));
  const raw = { key, view: 'rows', columnFilters: [{ column: 'Group', values: ['A'] }], sort: 'Count', limit: 1 };
  const page = queryLargeTablePage(index, raw);
  assert.equal(page.unfilteredTotal, 3);
  assert.equal(page.total, 2);
  assert.deepEqual(page.table.rows, [{ Group: 'A', Count: 1 }]);
  assert.deepEqual(queryLargeTableExport(index, { ...raw, op: 'exportCsv', filtered: true }).rows,
    [{ Group: 'A', Count: 1 }, { Group: 'A', Count: 8 }]);
});

test('Viewer rejects unknown, hidden, duplicate or malformed filters even on empty scopes', () => {
  const index = buildLargeTableIndex(table(allConfig, ['Name', 'Other'], []));
  const values = { op: 'filterValues', column: 'Name' };
  const invalid = { code: 'invalid_large_table_query' };
  for (const columnFilters of [null, {}, '[]', [null], [{}], [{ column: 'Hidden' }], [{ column: 0 }],
    [{ column: 'Name', unknown: true }], [{ column: 'Name', contains: null }], [{ column: 'Name', values: 'A' }],
    [{ column: 'Name', values: [0] }], [{ column: 'Name', exclude: false }], [{ column: 'Name' }, { column: 'Name' }]]) {
    for (const query of [{}, values]) assert.throws(() => queryLargeTablePage(index, { ...query, columnFilters }), invalid);
    assert.throws(() => queryLargeTableExport(index, { op: 'exportCsv', filtered: true, columnFilters }), invalid);
  }
  for (const query of [{ unknown: 1 }, { op: 'filterValues' }, { ...values, column: 'Hidden' }, { ...values, column: 1 },
    { ...values, valueSearch: false }, { ...values, view: 'rows' }, { op: 'options', columnFilters: [] },
    { column: 'Name' }, { filtered: true }, { search: null }, { viewId: 1 }, { selections: 'invalid' }]) {
    assert.throws(() => queryLargeTablePage(index, query), invalid);
  }
  assert.throws(() => queryLargeTableExport(index, { op: 'exportCsv', filtered: 'true' }), invalid);
});

test('presentation and interactive sorts use the same stable natural order before page slicing', () => {
  const rows = ['A10', 'a2', null, ['A10'], 'A3', 'A2', ['a2', 10], ['A2'], ['A2', 2], '', false, 10, 2, undefined]
    .map((Value, Id) => ({ Value, Id }));
  const source = table(allConfig, ['Value', 'Id'], rows);
  const shell = renderDynamicPagesShell({ mode: 'designer', session: {} });
  const start = shell.indexOf('  var compareReportCells =');
  const end = shell.indexOf('  function groupRowsForPresentation(', start);
  assert.ok(start >= 0 && end > start);
  assert.ok(shell.includes(createReportCellComparator.toString()));
  const sortRows = Function('createReportCellComparator', shell.slice(start, end) +
    '\nreturn sortRowsForPresentation;')(createReportCellComparator);
  const ids = (items) => items.map(({ Id }) => Id);
  const unsorted = buildLargeTableIndex(source);
  const indexed = rows.map((row) => ({ ...row, __cmdpRowIndex: row.Id }));
  for (const [direction, expected] of [
    ['asc', [10, 12, 11, 9, 1, 5, 4, 0, 7, 8, 6, 3, 2, 13]],
    ['desc', [2, 13, 3, 6, 8, 7, 0, 4, 1, 5, 9, 11, 12, 10]]
  ]) {
    const presentation = { ...source.presentation, sortColumn: 'Value', sortDirection: direction };
    const index = buildLargeTableIndex({ ...source, presentation });
    assert.deepEqual(ids(queryLargeTablePage(index).table.rows), expected);
    for (let offset = 0; offset < rows.length; offset += 5) {
      const page = queryLargeTablePage(unsorted, { sort: 'Value', direction, limit: 5, offset });
      assert.deepEqual(ids(page.table.rows), expected.slice(offset, offset + 5));
    }
    assert.deepEqual(ids(sortRows(indexed, presentation)), expected);
    const previous = sortRows(indexed, { sortColumn: 'Id', sortDirection: 'desc' }, source);
    assert.deepEqual(ids(sortRows(previous, presentation, source)), expected);
    assert.deepEqual(ids(indexed), ids(rows));
  }
});

test('header sorts use resolved link labels before slicing while configured sorts use cell values', () => {
  const source = table(allConfig, ['Value'], [{ Value: 1 }, { Value: 2 }, { Value: 3 }]);
  source.presentation.sortColumn = 'Value';
  source.presentation.columnLinks = { Value: { mode: 'link', urlTemplate: '/item', textTemplate: '${mysource.label}' } };
  const labels = ['A10', 'A2', 'A3'];
  const index = buildLargeTableIndex(source, [], {
    resolveCellLinks: (_, i) => ({ Value: { text: labels[i], href: '/item/' + i } })
  });
  assert.deepEqual(queryLargeTablePage(index, { limit: 1 }).table.rows, [{ Value: 1 }]);
  const page = queryLargeTablePage(index, { sort: 'Value', direction: 'asc', offset: 1, limit: 1 });
  assert.deepEqual(page.table.rows, [{ Value: 3 }]);
  assert.equal(page.table.cellLinks[0].Value.text, 'A3');
  assert.deepEqual(queryLargeTableExport(index, { op: 'exportCsv', sort: 'Value', direction: 'asc' }), {
    columns: ['Value'], columnLabels: {}, rows: [{ Value: 2 }, { Value: 3 }, { Value: 1 }]
  });
});

test('exports all 15,000 projected rows in configured order without page search, offset or limit', () => {
  const rows = Array.from({ length: 15_000 }, (_, Id) => ({
    Id, Title: { label: `Item ${Id}`, private: 'not projected' }, Hidden: 'private'
  }));
  const source = table(allConfig, ['Id', 'Title'], rows);
  source.columnLabels = { Title: 'Name', Hidden: 'Private' };
  source.presentation.sortColumn = 'Id';
  source.presentation.sortDirection = 'desc';
  const index = buildLargeTableIndex(source, [], { maxRows: rows.length });
  const query = new URLSearchParams('op=exportCsv&search=missing&offset=100&limit=10');
  assert.deepEqual(queryLargeTableExport(index, query), {
    columns: ['Id', 'Title'], columnLabels: { Title: 'Name' },
    rows: rows.map(({ Id }) => ({ Id, Title: `Item ${Id}` })).reverse()
  });
  assert.equal(index.rows[0].visible.Id, 0);
});

test('exports the selected key across all 327 rows or 109 summaries in Viewer order', () => {
  const rows = Array.from({ length: 327 }, (_, Value) => ({ Group: Value % 109, Value, Parent: [0, 0] }));
  rows.push({ Group: 0, Value: 999, Parent: 1 });
  const options = [{ identity: 0 }, { identity: 1 }];
  const config = { ...keyConfig, groupKeys: ['Group'], reductions: [{ column: 'Value', kind: 'count' }] };
  const index = buildLargeTableIndex(table(config, ['Group', 'Value'], rows), options);
  const query = { op: 'exportCsv', key: encodeLargeTableKey(0), sort: 'Group', direction: 'desc' };
  const summary = queryLargeTableExport(index, query);
  assert.deepEqual(summary.rows, Array.from({ length: 109 }, (_, i) => ({ Group: 108 - i, Value: 3 })));
  assert.deepEqual(queryLargeTableExport(index, { ...query, view: 'summary' }), summary);
  const raw = { ...query, view: 'rows', sort: 'Value' };
  const exported = queryLargeTableExport(index, raw);
  assert.deepEqual(exported.rows, Array.from({ length: 327 }, (_, i) => ({ Group: (326 - i) % 109, Value: 326 - i })));
  for (const [selection, result] of [[query, summary], [raw, exported]]) {
    const page = queryLargeTablePage(index, { ...selection, op: 'rows', offset: 100 });
    assert.deepEqual(result.rows.slice(page.offset, page.offset + page.limit), page.table.rows);
  }
});

test('export requires a known key but accepts a selected option with no matches', () => {
  const source = table(keyConfig, ['Name'], [{ Name: 'one', Parent: 1 }]);
  const index = buildLargeTableIndex(source, [{ identity: 1 }, { identity: 2 }]);
  for (const key of [undefined, '', 'invalid', encodeLargeTableKey(3)]) {
    assert.throws(() => queryLargeTableExport(index, { op: 'exportCsv', key }), { code: 'invalid_large_table_query' });
  }
  assert.deepEqual(queryLargeTableExport(index, { op: 'exportCsv', key: encodeLargeTableKey(2) }), {
    columns: ['Name'], columnLabels: {}, rows: []
  });
});

test('export rejects incomplete results, other operations, invalid views and hidden sort fields', () => {
  const source = table(allConfig, ['Name'], [{ Name: 'one', Hidden: 1 }]);
  const index = buildLargeTableIndex(source);
  const query = { op: 'exportCsv' };
  assert.throws(() => queryLargeTablePage(index, query), { code: 'invalid_large_table_query' });
  for (const invalid of [
    {}, { op: 'rows' }, { op: 'details' }, { op: 'options' }, { ...query, view: 'raw' },
    { ...query, view: 'rows' }, { ...query, sort: 'Hidden' }, { ...query, direction: 'up' },
    new URLSearchParams('op=exportCsv&op=rows')
  ]) assert.throws(() => queryLargeTableExport(index, invalid), { code: 'invalid_large_table_query' });
  const incomplete = buildLargeTableIndex({ ...source, truncated: true });
  assert.throws(() => queryLargeTableExport(incomplete, query), { code: 'table_result_incomplete', statusCode: 422 });
});

test('prebuilds scoped groups, keeps tuple associations and paginates original details', () => {
  const config = { ...keyConfig, groupKeys: ['IP'], reductions: [
    { column: 'Service', kind: 'tuples', fields: ['Protocol', 'Port'] },
    { column: 'Count', kind: 'count' },
    { column: 'Name', kind: 'unique', separator: ' | ' }
  ] };
  const rows = [
    { IP: '10.0.0.1', Protocol: 'UDP', Port: 53, Name: 'Beta', Secret: 'raw secret' },
    { IP: '10.0.0.1', Protocol: 'TCP', Port: 443, Name: 'Alpha' },
    { IP: '10.0.0.1', Protocol: 'TCP', Port: 80, Name: 'Alpha' },
    { IP: '10.0.0.1', Protocol: 'UDP', Port: 53, Name: 'Beta' },
    { IP: '10.0.0.1', Protocol: 'UDP', Port: 999, Name: 'Not this scope' },
    { IP: '10.0.0.2', Protocol: 'TCP', Port: 22, Name: 'Other group' }
  ];
  const source = table(config, ['IP', 'Service', 'Protocol', 'Port', 'Count', 'Name'], rows);
  source.cellMeta = { 0: { Port: { attribute: 'Port', sourceId: 'hidden source ID' } } };
  const index = buildLargeTableIndex(source, [{ identity: 1, title: 'One' }, { identity: 2, title: 'Two' }],
    { matchValues: [1, 1, [1, 2], 1, 2, 1],
      resolveCellLinks: (_row, index) => index === null ? {} : { Port: { href: '/card/' + index, text: 'Open', target: 'self' } } });
  const key = encodeLargeTableKey(1);
  const secondKey = encodeLargeTableKey(2);
  const page = queryLargeTablePage(index, { key, sort: 'IP', limit: 1 });
  assert.equal(page.total, 2);
  assert.deepEqual(page.table.rows[0], {
    IP: '10.0.0.1', Service: 'TCP [80, 443]; UDP [53]', Protocol: 'TCP, UDP', Port: '53, 80, 443', Count: 4, Name: 'Alpha | Beta'
  });
  assert.deepEqual(page.table.cellMeta, {});
  assert.deepEqual(page.table.cellLinks, {}, 'aggregates must not inherit card links');
  const [group] = page.groupIds;
  assert.notEqual(queryLargeTablePage(index, { key, limit: 1, offset: 1 }).groupIds[0], group);
  assert.equal(queryLargeTablePage(index, { key, search: '443' }).total, 1);
  assert.equal(queryLargeTablePage(index, { key, search: 'raw secret' }).total, 0);
  assert.equal(queryLargeTablePage(index, { key: secondKey }).table.rows[0].Service, 'TCP [80]; UDP [999]');
  assert.equal(queryLargeTablePage(index, { op: 'details', key: secondKey, group }).total, 2);
  assert.equal(queryLargeTablePage(index, { op: 'details', group }).total, 0);
  const detail = queryLargeTablePage(index, { op: 'details', key, group, sort: 'Port', direction: 'desc', offset: 2, limit: 1 });
  assert.equal(detail.total, 4);
  assert.equal(detail.table.rows[0].Port, 53);
  assert.deepEqual(detail.table.cellMeta, { 0: { Port: { attribute: 'Port' } } });
  assert.deepEqual(detail.table.cellLinks, { 0: { Port: { href: '/card/0', text: 'Open', target: 'self' } } });
  assert.equal(Object.hasOwn(detail.table.rows[0], 'Secret'), false);
  assert.deepEqual(queryLargeTablePage(JSON.parse(JSON.stringify(index)), { key, limit: 1 }), page);
});

test('typed private group keys may share the same display without exposing raw values', () => {
  const config = { ...allConfig, groupKeys: ['Group'], reductions: [{ column: 'Count', kind: 'count' }] };
  const raw = { className: 'Parent', id: 'private-key-one' };
  const source = table(config, ['Group', 'Count'], [
    { Group: 'Same display' }, { Group: 'Same display' }, { Group: 'Same display' }
  ]);
  const index = buildLargeTableIndex(source, [], { groupValues: [[raw], [{ ...raw, internal: 'private' }], [{ ...raw, id: 1 }]] });
  const result = queryLargeTablePage(index);
  assert.deepEqual(result.table.rows, [{ Group: 'Same display', Count: 2 }, { Group: 'Same display', Count: 1 }]);
  assert.equal(new Set(result.groupIds).size, 2);
  assert.doesNotMatch(JSON.stringify(index), /private-key-one|internal/);
  assert.throws(() => buildLargeTableIndex(source, [], { groupValues: [[raw]] }), { code: 'invalid_large_table_rows' });
});

test('summary/rows toggle pages projected rows with the same all or keyed index', () => {
  const rows = [
    { Group: 'Shared', Value: 10, Text: { label: 'Needle', private: 'private-value' }, Parent: 'A' },
    { Group: 'Shared', Value: 2, Text: 'needle', Parent: 'A' },
    { Group: 'Shared', Value: 12, Text: 'needle', Parent: 'B' },
    { Group: 'Other', Value: 4, Text: 'skip', Parent: 'A' }
  ];
  for (const config of [allConfig, keyConfig]) {
    const source = table({ ...config, groupKeys: ['Group'] }, ['Group', 'Value', 'Text'], rows);
    source.truncated = true;
    source.cellMeta = { 0: { Text: { attribute: 'Label', sourceId: 'private-id' } } };
    const options = [{ identity: 'A', title: 'A' }, { identity: 'B', title: 'B' }, { identity: 'C', title: 'C' }];
    const index = JSON.parse(JSON.stringify(buildLargeTableIndex(source, options)));
    const scope = config.mode === 'key' ? { key: encodeLargeTableKey('A') } : {};
    const query = { op: 'rows', ...scope, search: 'ＮＥＥＤＬＥ', sort: 'Value', direction: 'desc', limit: 1 };
    const summary = queryLargeTablePage(index, query);
    assert.deepEqual(queryLargeTablePage(index, { ...query, view: 'summary' }), summary);
    assert.equal(summary.total, 1);
    assert.equal(summary.groupIds.length, 1);

    const raw = queryLargeTablePage(index, { ...query, view: 'rows', offset: config.mode === 'key' ? 0 : 1 });
    assert.equal(raw.total, config.mode === 'key' ? 2 : 3);
    assert.equal(raw.incomplete, true);
    assert.equal(Object.hasOwn(raw, 'groupIds'), false);
    assert.deepEqual(raw.table.rows, [{ Group: 'Shared', Value: 10, Text: 'Needle' }]);
    assert.deepEqual(raw.table.cellMeta, { 0: { Text: { attribute: 'Label' } } });
    assert.equal(queryLargeTablePage(index, { ...scope, op: 'rows', view: 'rows', search: 'private-value' }).total, 0);
    if (config.mode === 'key') {
      assert.deepEqual(queryLargeTablePage(index, { op: 'rows', view: 'rows', key: encodeLargeTableKey('C') }).table.rows, []);
    }
    assert.deepEqual(queryLargeTablePage(index, query), summary);
  }
});

test('summary/rows toggle rejects malformed views, inapplicable operations and ungrouped raw requests', () => {
  const source = table({ ...allConfig, groupKeys: ['Value'] }, ['Value'], [{ Value: 1 }]);
  const index = buildLargeTableIndex(source);
  for (const view of ['', null, false, 1, ['rows'], 'raw', 'Rows', ' rows ']) {
    assert.throws(() => queryLargeTablePage(index, { op: 'rows', view }), { code: 'invalid_large_table_query' });
  }
  for (const op of ['options', 'details']) {
    for (const view of ['summary', 'rows']) {
      assert.throws(() => queryLargeTablePage(index, { op, view }), { code: 'invalid_large_table_query' });
    }
  }
  assert.throws(() => queryLargeTablePage(index, new URLSearchParams('op=rows&view=summary&view=rows')),
    { code: 'invalid_large_table_query' });
  const ungrouped = buildLargeTableIndex(table(allConfig, ['Value'], [{ Value: 1 }]));
  assert.deepEqual(queryLargeTablePage(ungrouped, { op: 'rows', view: 'summary' }), queryLargeTablePage(ungrouped));
  assert.throws(() => queryLargeTablePage(ungrouped, { op: 'rows', view: 'rows' }), { code: 'invalid_large_table_query' });
});

test('projects regular page metadata to local indexes and makes a detached immutable index', () => {
  const source = table(allConfig, ['Text'], [{ Text: 0 }, { Text: { label: 'Display', data: 'sensitive' }, Hidden: 'hidden data' }]);
  source.columnLabels = { Text: 'Title', Hidden: 'hidden label' };
  source.presentation.columnLinks = { Text: { mode: 'auto', internal: 'private config' }, Hidden: { mode: 'link' } };
  source.cellMeta = {
    1: { Text: { attributeType: 'url', autoHref: 'https://example.test/page', sourceId: 'private field', sourceUrls: { internal: 'secret' } },
      Hidden: { attribute: 'hidden' } }
  };
  const index = buildLargeTableIndex(source);
  source.rows[1].Text.label = 'changed';
  source.columnLabels.Text = 'changed';
  const page = queryLargeTablePage(index, { offset: 1, limit: 1 });
  assert.deepEqual(page.table.rows, [{ Text: 'Display' }]);
  assert.deepEqual(page.table.columnLabels, { Text: 'Title' });
  assert.deepEqual(page.table.cellMeta, { 0: { Text: { attributeType: 'url', autoHref: 'https://example.test/page' } } });
  assert.deepEqual(page.table.presentation.columnLinks, { Text: { mode: 'auto' } });
  assert.doesNotMatch(JSON.stringify(index), /sensitive|hidden data|sourceId|private config|private field|sourceUrls/);
  assert.throws(() => { index.rows[1].visible.Text = 'changed'; }, TypeError);
  assert.equal(queryLargeTablePage(index, { search: 'hidden data' }).total, 0);
  assert.throws(() => queryLargeTablePage(index, { sort: 'Hidden' }), { code: 'invalid_large_table_query' });
});

test('legacy public pages use saved params and visible columns without reconstructing card IDs', () => {
  const legacy = table(allConfig, ['Simple', 'Reference', 'HiddenField', 'Unsafe', 'Site'], [{
    Simple: 'Visible', Reference: 'Lost origin', HiddenField: 'Not a link', Unsafe: 'Not a link', Site: '', Secret: 'hidden'
  }]);
  legacy.presentation.columnLinks = {
    Simple: { mode: 'link', urlTemplate: '/search?q=${row.Simple}&site=${row.Site}&region=${param.region}&enabled=${param.enabled}&hint=${param.hint}' },
    Reference: { mode: 'link', urlTemplate: '/cards/${mysource.sourceId}' },
    HiddenField: { mode: 'link', urlTemplate: '/search?q=${row.Secret}' },
    Unsafe: { mode: 'link', urlTemplate: 'javascript:${mysource.value}' }
  };
  const query = { op: 'rows' };
  const params = { region: 0, enabled: false, hint: '' };
  const old = JSON.parse(JSON.stringify(buildLargeTableIndex(legacy)));
  const page = tablePageResult(old, query, params);
  assert.deepEqual(page.table.cellLinks, {
    0: { Simple: { href: '/search?q=Visible&site=&region=0&enabled=false&hint=', text: 'Visible', target: 'self' } }
  });
  assert.doesNotMatch(JSON.stringify(page.table.rows), /Secret|hidden/);
  assert.deepEqual(tablePageResult(old, query, {}).table.cellLinks, {});
  assert.equal(renderCellTemplate('/cards/${mysource.sourceId}', { mysource: { sourceId: '' } }, true), '');
  assert.equal(renderCellTemplate('/cards/${row._id}', { row: { _id: '' } }, true), '');
  const resolved = buildLargeTableIndex(legacy, [], { resolveCellLinks: () => ({}) });
  assert.deepEqual(tablePageResult(resolved, query, params).table.cellLinks, {}, 'never retry a resolved index');
});

test('grouped pages resolve explicit links against their own row and never inherit member links in Summary', () => {
  const source = table({ ...allConfig, groupKeys: ['Site'] }, ['Site', 'Card', 'Unsafe', 'HiddenField', 'Auto'], [
    { Site: 'West', Card: 'Second', Unsafe: 'x', HiddenField: 'y', Auto: 'z', Secret: 'hidden' },
    { Site: 'East', Card: 'Third', Unsafe: 'x', HiddenField: 'y', Auto: 'z' },
    { Site: 'West', Card: 'First', Unsafe: 'x', HiddenField: 'y', Auto: 'z' }
  ]);
  source.presentation.columnLinks = {
    Site: { mode: 'link', urlTemplate: '/search?site=${row.Site}&region=${param.region}' },
    Card: { mode: 'link', urlTemplate: '/cards/${mysource.sourceId}' },
    Unsafe: { mode: 'link', urlTemplate: 'javascript:${mysource.value}' },
    HiddenField: { mode: 'link', urlTemplate: '/search?q=${row.Secret}' },
    Auto: { mode: 'auto' }
  };
  source.cellMeta = { 0: { Card: { sourceId: '99' }, Auto: { autoHref: '/cards/99' } } };
  const params = { region: 0 };
  const siteLink = { href: '/search?site=West&region=0', text: 'West', target: 'self' };
  const old = JSON.parse(JSON.stringify(buildLargeTableIndex(source)));
  const summaryQuery = { sort: 'Site', offset: 1, limit: 1 };
  const summary = tablePageResult(old, summaryQuery, params);
  assert.deepEqual(summary.table.cellLinks, { 0: { Site: siteLink } });
  assert.deepEqual(summary.table.cellMeta, {});
  const detailsQuery = { op: 'details', group: summary.groupIds[0], sort: 'Card', offset: 1, limit: 1 };
  for (const query of [detailsQuery, { view: 'rows', sort: 'Card', offset: 1, limit: 1 }]) {
    const page = tablePageResult(old, query, params);
    assert.equal(page.table.rows[0].Card, 'Second');
    assert.deepEqual(page.table.cellLinks, { 0: { Site: siteLink } });
  }

  const resolved = JSON.parse(JSON.stringify(buildLargeTableIndex(source, [], {
    resolveCellLinks: (row, index) => ({
      Site: { ...siteLink, href: '/search?site=' + row.Site + '&region=0', text: row.Site },
      ...(index === 0 ? { Card: { href: '/cards/99', text: row.Card, target: 'self' } } : {})
    })
  })));
  assert.deepEqual(tablePageResult(resolved, summaryQuery, params).table.cellLinks, { 0: { Site: siteLink } });
  for (const query of [detailsQuery, { view: 'rows', sort: 'Card', offset: 1, limit: 1 }]) {
    assert.deepEqual(tablePageResult(resolved, query, params).table.cellLinks,
      { 0: { Site: siteLink, Card: { href: '/cards/99', text: 'Second', target: 'self' } } });
  }

  const resolvedWithoutLinks = JSON.parse(JSON.stringify(buildLargeTableIndex(source, [], { resolveCellLinks: () => ({}) })));
  assert.deepEqual(tablePageResult(resolvedWithoutLinks, summaryQuery, params).table.cellLinks, {});
  delete resolvedWithoutLinks.summaryCellLinksResolved;
  assert.deepEqual(tablePageResult(resolvedWithoutLinks, summaryQuery, params).table.cellLinks, { 0: { Site: siteLink } });
  assert.deepEqual(tablePageResult(resolvedWithoutLinks, detailsQuery, params).table.cellLinks, {}, 'do not retry resolved members');
});

test('sets incomplete on every operation and rejects malformed pagination and keys', () => {
  const source = table(keyConfig, ['Name'], [{ Name: 'one', Parent: 1 }]);
  source.truncated = true;
  const index = buildLargeTableIndex(source, [{ identity: 1, title: 'One' }]);
  for (const op of ['options', 'rows', 'details']) assert.equal(queryLargeTablePage(index, { op }).incomplete, true);
  assert.equal(queryLargeTablePage(index, { limit: 1000 }).limit, LARGE_TABLE_MAX_PAGE_SIZE);
  for (const query of [
    { op: 'bad' }, { limit: '-5' }, { limit: 0 }, { offset: '1e3' }, { offset: 1.2 }, { direction: 'up' }, { key: 'one' }, { group: 'bad' },
    new URLSearchParams('limit=2&limit=5')
  ]) assert.throws(() => queryLargeTablePage(index, query), { code: 'invalid_large_table_query' });
});

test('enforces original row and derived membership budgets without publishing a partial index', () => {
  const rows = Array.from({ length: LARGE_TABLE_ROW_BUDGET }, (_, index) => ({ Value: index }));
  assert.equal(queryLargeTablePage(buildLargeTableIndex(table(allConfig, ['Value'], rows))).total, LARGE_TABLE_ROW_BUDGET);
  assert.throws(() => buildLargeTableIndex(table(allConfig, ['Value'], [...rows, {}])), { code: 'large_table_row_limit' });
  const options = [{ identity: 1, title: 'One' }];
  assert.throws(() => buildLargeTableIndex(table(keyConfig, ['Value'], [{ Value: 'one' }, { Value: 'two' }]), options, {
    matchValues: [Array(LARGE_TABLE_MAX_MEMBERSHIPS / 2).fill(1), Array(LARGE_TABLE_MAX_MEMBERSHIPS / 2 + 1).fill(1)]
  }), { code: 'large_table_membership_limit' });
});

test('limits very broad aggregate cell text without dropping any detail rows', () => {
  const config = { ...allConfig, groupKeys: ['Parent'], reductions: [{ column: 'Values', kind: 'tuples', fields: ['Parent', 'Values'] }] };
  const rows = Array.from({ length: 6000 }, (_, Value) => ({ Parent: 'Group', Values: `Record-${Value}` }));
  const index = buildLargeTableIndex(table(config, ['Parent', 'Values'], rows));
  const page = queryLargeTablePage(index);
  assert.equal(page.table.rows.length, 1);
  assert.equal(page.incomplete, false);
  const text = page.table.rows[0].Values;
  assert.equal(text.length, LARGE_TABLE_MAX_AGGREGATE_CELL_LENGTH);
  assert.match(text, /\.\.\.$/u);
  const detail = queryLargeTablePage(index, { op: 'details', group: page.groupIds[0], offset: 5975 });
  assert.equal(detail.total, 6000);
  assert.deepEqual(detail.table.rows.at(-1), rows.at(-1));
});

test('bounds total precomputed aggregate text across independently expandable groups', () => {
  const config = { ...allConfig, groupKeys: ['Group'] };
  const Value = 'x'.repeat(LARGE_TABLE_MAX_AGGREGATE_CELL_LENGTH);
  const rows = Array.from({ length: 4097 }, (_, Group) => ({ Group, Value }));
  assert.throws(() => buildLargeTableIndex(table(config, ['Group', 'Value'], rows)), { code: 'large_table_aggregate_limit' });
});
