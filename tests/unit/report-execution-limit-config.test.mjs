import assert from 'node:assert/strict';
import test from 'node:test';
import {
  REPORT_EXECUTION_CAPS,
  defaultRuntimeConfig,
  mergeRuntimeConfigDefaults,
  normalizeConfigPayload,
  validateReportExecutionLimitConfig
} from '../../scripts/dev-proxy-server.mjs';

test('an explicit Compose default and an omitted paging default give identical scan budgets', async () => {
  const keys = ['CMDP_REPORT_RESULT_CAP', 'CMDP_LARGE_TABLE_MAX_ROWS'];
  const previous = keys.map((key) => process.env[key]);
  try {
    process.env.CMDP_REPORT_RESULT_CAP = '3000';
    delete process.env.CMDP_LARGE_TABLE_MAX_ROWS;
    const direct = (await import('../../scripts/dev-proxy-server.mjs?direct-limit')).defaultRuntimeConfig().executionLimits;
    process.env.CMDP_LARGE_TABLE_MAX_ROWS = '10000';
    const compose = (await import('../../scripts/dev-proxy-server.mjs?compose-limit')).defaultRuntimeConfig().executionLimits;
    assert.deepEqual(compose, direct);
    assert.equal(compose.maxPagedRows, 3000);
    assert.equal(compose.maxSelectionScanRowsDefault, 10000);
  } finally {
    keys.forEach((key, i) => {
      if (previous[i] === undefined) delete process.env[key];
      else process.env[key] = previous[i];
    });
  }
});

test('report execution has three settings and round-trips derived budgets without persisting them', () => {
  const defaults = defaultRuntimeConfig().executionLimits;
  assert.deepEqual([defaults.maxRowsMax, defaults.maxSelectionScanRowsDefault, defaults.executionTimeoutMs], [2000, 10000, 60000]);
  assert.deepEqual(Object.keys(defaults).sort(), Object.keys(REPORT_EXECUTION_CAPS).sort());
  const executionLimits = { ...REPORT_EXECUTION_CAPS };
  const runtimeConfig = { executionLimits, runtimeCache: { refreshCooldownSec: 89 } };
  assert.deepEqual(validateReportExecutionLimitConfig(runtimeConfig), []);
  assert.deepEqual(mergeRuntimeConfigDefaults(runtimeConfig).executionLimits, executionLimits);
  const saved = normalizeConfigPayload({ RuntimeConfigJson: JSON.stringify(runtimeConfig) }, 'Cst_QueryTool');
  const stored = JSON.parse(saved.RuntimeConfigJson).executionLimits;
  assert.deepEqual(stored, { maxRowsMax: 10000, maxSelectionScanRowsDefault: 100000,
    executionTimeoutMs: 300000, reportPageSize: 100, maxTraversalDepthDefault: 5 });
  assert.deepEqual(mergeRuntimeConfigDefaults({ executionLimits: stored }).executionLimits, executionLimits);
  const simple = normalizeConfigPayload({ RuntimeConfigJson: '{}' }, 'Cst_QueryTool');
  assert.deepEqual(JSON.parse(simple.RuntimeConfigJson).executionLimits,
    { maxRowsMax: 2000, maxSelectionScanRowsDefault: 10000, executionTimeoutMs: 60000 });
  assert.equal(JSON.parse(saved.RuntimeConfigJson).runtimeCache.refreshCooldownSec, 89);
});

test('existing reports use the widest working allowance, not obsolete independent technical limits', () => {
  const runtimeConfig = mergeRuntimeConfigDefaults({ executionLimits: {
    maxRowsMax: 2, maxRelationsPerCardMax: 3, maxSelectionScanRowsMax: 4, maxRestCallsMax: 5,
    maxClassesMax: 6, maxDomainsMax: 7, maxTraversalDepthMax: 1,
    maxPagedRows: 30000, executionTimeoutMs: 200000, reportPageSize: 89
  } });
  assert.deepEqual(runtimeConfig.executionLimits, {
    maxRowsDefault: 30000, maxRowsPreviewDefault: 30000, maxRowsDataPreviewDefault: 30000,
    maxRowsMax: 2, maxRelationsPerCardDefault: 30000, maxRelationsPerCardMax: 30000,
    maxSelectionScanRowsDefault: 30000, maxSelectionScanRowsMax: 30000, maxRestCallsDefault: 10000, maxRestCallsMax: 10000,
    maxClassesDefault: 50000, maxClassesMax: 50000, maxDomainsDefault: 50000, maxDomainsMax: 50000,
    maxTraversalDepthDefault: 1, maxTraversalDepthMax: 5,
    maxPagedRows: 30000, executionTimeoutMs: 200000, reportPageSize: 89
  });
  assert.deepEqual(mergeRuntimeConfigDefaults(runtimeConfig).executionLimits, runtimeConfig.executionLimits);
  const small = mergeRuntimeConfigDefaults({ executionLimits: { maxSelectionScanRowsDefault: 250 } }).executionLimits;
  assert.deepEqual([small.maxRowsMax, small.maxPagedRows, small.maxRelationsPerCardMax, small.maxRestCallsMax], [250, 250, 250, 1000]);
});

test('execution limit patches validate all hard caps and cross-check against stored values before normalization', () => {
  const errorsFor = (executionLimits, current) => validateReportExecutionLimitConfig({ executionLimits }, current);
  for (const [key, cap] of Object.entries(REPORT_EXECUTION_CAPS)) {
    for (const invalidValue of [cap + 1, '1', 1.5, null]) {
      assert.ok(errorsFor({ [key]: invalidValue }).some((error) => error.path === `executionLimits.${key}`));
    }
  }
  const current = mergeRuntimeConfigDefaults({ executionLimits: {
    maxRowsDefault: 500, maxRowsMax: 800, maxPagedRows: 1000, maxRestCallsDefault: 1200, maxRestCallsMax: 1800
  } }).executionLimits;
  const errorByField = (patch, key) => errorsFor(patch, current).find((error) => error.path === `executionLimits.${key}`);
  assert.equal(errorByField({ maxSelectionScanRowsDefault: 700 }, 'maxRowsMax').max, 700);
  assert.equal(errorByField({ maxRowsMax: 1001 }, 'maxRowsMax').max, 1000);
  assert.equal(errorByField({ executionTimeoutMs: 999 }, 'executionTimeoutMs').min, 1000);
  assert.deepEqual(errorsFor({ maxRowsMax: 1000, maxSelectionScanRowsDefault: 1000 }, current), []);
  for (const invalid of [null, [], true, 'bad']) {
    assert.equal(errorsFor(invalid, current)[0].path, 'executionLimits');
  }
});
