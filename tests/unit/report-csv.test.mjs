import assert from 'node:assert/strict';
import test from 'node:test';
import { reportCsvChunks, reportCsvFilename } from '../../scripts/report-csv.mjs';

const csv = (table) => [...reportCsvChunks(table)].join('');

test('CSV uses visible columns, localized labels, BOM and quoted UTF-8 values in display order', () => {
  assert.equal(csv({
    columns: ['B', 'A', 'C', 'D', 'E'], columnLabels: { B: 'Имя; "Б"', E: '' },
    rows: [{ A: 0, B: 'дом\r\nофис;"а"', C: null, E: false, hidden: 'not projected' }]
  }), '\ufeff"Имя; ""Б""";"A";"C";"D";"E"\r\n"дом\r\nофис;""а""";"0";"";"";"false"\r\n');
  assert.equal(csv({ columns: ['A'], rows: [] }), '\ufeff"A"\r\n');
});

test('CSV escapes formula-like text and column labels without converting numeric negatives', () => {
  const values = ['=5', ' +3', '-2', '\tdata', '\rdata', '\ndata', ' @sum', '\ufeff＝x'];
  assert.equal(csv({ columns: ['A'], columnLabels: { A: '=1' }, rows: [...values, -5].map((A) => ({ A })) }),
    '\ufeff"\'=1"\r\n' + values.map((text) => '"\'' + text + '"\r\n').join('') + '"-5"\r\n');
});

test('CSV chunks preserve all rows and exactly one header across chunk boundaries', () => {
  const rows = Array.from({ length: 15000 }, (_, id) => ({ id }));
  const parts = [...reportCsvChunks({ columns: ['id'], rows })];
  assert.ok(parts.length > 1);
  assert.equal(parts.join(''), '\ufeff"id"\r\n' + rows.map(({ id }) => '"' + id + '"\r\n').join(''));
});

test('CSV filenames are dated and bounded, without path separators or invalid header characters', () => {
  const date = new Date('2026-01-02T05:30:00Z');
  assert.equal(reportCsvFilename('Отчёт', date), 'Отчёт-2026-01-02.csv');
  assert.equal(reportCsvFilename('', date), 'report-2026-01-02.csv');
  const filename = reportCsvFilename('../a\\b:\r\n"c\ud800' + 'x'.repeat(300), date);
  assert.doesNotMatch(filename, /[\\/:"\r\n]|\.\./u);
  assert.doesNotThrow(() => encodeURIComponent(filename));
  assert.ok(filename.length < 100);
});
