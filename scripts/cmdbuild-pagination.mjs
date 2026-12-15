export function executionPageCount(value) {
  const count = typeof value === 'number' || typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : null;
  return Number.isSafeInteger(count) && count >= 0 ? count : null;
}

export function responseTotalCount(response, onConflict) {
  const json = response && response.json && typeof response.json === 'object' && !Array.isArray(response.json) ? response.json : {};
  const meta = json.meta && typeof json.meta === 'object' && !Array.isArray(json.meta) ? json.meta : {};
  const values = [
    json.total,
    json.totalCount,
    json.total_count,
    meta.total,
    meta.totalCount,
    meta.total_count
  ];
  const totals = new Set(values.filter((value) => value != null).map(executionPageCount));
  if (totals.has(null) || totals.size > 1) {
    onConflict?.();
    return null;
  }
  return totals.values().next().value ?? null;
}

export function selectionPageEvidence(response, start, limit, knownTotal) {
  const data = response.json?.data;
  const rows = Array.isArray(data) ? data : [];
  const meta = response.json?.meta;
  let invalid = !response.ok || response.json?.success === false || !Array.isArray(data) ||
    meta?.start !== undefined && executionPageCount(meta.start) !== start;
  const reportedTotal = responseTotalCount(response, () => { invalid = true; });
  const nextTotal = reportedTotal ?? knownTotal;
  const totalConflict = nextTotal !== null && nextTotal < start + rows.length ||
    reportedTotal !== null && knownTotal !== null && reportedTotal !== knownTotal;
  // A page filled up to the server's smaller cap is not evidence of the end.
  const cap = meta?.limit === undefined ? limit : executionPageCount(meta.limit);
  const pageLimit = Math.min(limit, cap);
  invalid ||= !pageLimit || rows.length > pageLimit;
  const short = rows.length < pageLimit;
  return {
    rows, short, pageLimit, total: invalid || totalConflict ? null : nextTotal,
    conflict: invalid || totalConflict || short && nextTotal === null && executionPageCount(meta?.count) > rows.length
  };
}
