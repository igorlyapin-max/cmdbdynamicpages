// Also embedded in the Viewer: keep these functions independent of Node APIs.
export function reportCsvFilename(title, date = new Date()) {
  const base = String(title || '').replace(/[\x00-\x1f\x7f<>:"/\\|?*\u202a-\u202e\u2066-\u2069\ud800-\udfff]+/gu, '_')
    .trim().replace(/^\.+|\.+$/gu, '');
  return (Array.from(base).slice(0, 80).join('') || 'report') + '-' + date.toISOString().slice(0, 10) + '.csv';
}

export function* reportCsvChunks({ columns, columnLabels, rows }) {
  function cell(value) {
    let text = String(value ?? '');
    // CSV quoting alone does not stop spreadsheet applications evaluating formulas.
    if (typeof value !== 'number' && /^(?:[\t\r\n]|[\s\x00-\x1f]*[=+\-@\uff1d\uff0b\uff0d\uff20])/u.test(text)) text = "'" + text;
    return '"' + text.replace(/"/g, '""') + '"';
  }
  const headers = columns.map((key) => cell(columnLabels && Object.hasOwn(columnLabels, key) && columnLabels[key] || key));
  let chunk = '\ufeff' + headers.join(';') + '\r\n';
  for (const row of rows) {
    chunk += columns.map((key) => cell(Object.hasOwn(row, key) ? row[key] : '')).join(';') + '\r\n';
    if (chunk.length >= 65536) {
      yield chunk;
      chunk = '';
    }
  }
  if (chunk) yield chunk;
}
