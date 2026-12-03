import assert from 'node:assert/strict';
import test from 'node:test';
import {
  REPORT_EXECUTION_CAPS,
  defaultRuntimeConfig,
  mergeRuntimeConfigDefaults,
  normalizeConfigPayload,
  validateReportExecutionLimitConfig
} from '../../scripts/dev-proxy-server.mjs';

test('report execution hard caps cover every field and valid saved settings survive normalization', () => {
  const defaults = defaultRuntimeConfig().executionLimits;
  assert.deepEqual(Object.keys(defaults).sort(), Object.keys(REPORT_EXECUTION_CAPS).sort());
  const executionLimits = { ...REPORT_EXECUTION_CAPS };
  const runtimeConfig = { executionLimits, runtimeCache: { refreshCooldownSec: 89 } };
  assert.deepEqual(validateReportExecutionLimitConfig(runtimeConfig), []);
  assert.deepEqual(mergeRuntimeConfigDefaults(runtimeConfig).executionLimits, executionLimits);
  const saved = normalizeConfigPayload({ RuntimeConfigJson: JSON.stringify(runtimeConfig) }, 'Cst_QueryTool');
  assert.deepEqual(JSON.parse(saved.RuntimeConfigJson).executionLimits, executionLimits);
  assert.equal(JSON.parse(saved.RuntimeConfigJson).runtimeCache.refreshCooldownSec, 89);
});

test('partial stored settings get bounded defaults without replacing explicit valid settings', () => {
  const runtimeConfig = mergeRuntimeConfigDefaults({ executionLimits: {
    maxRowsMax: 2, maxRelationsPerCardMax: 3, maxSelectionScanRowsMax: 4, maxRestCallsMax: 5,
    maxClassesMax: 6, maxDomainsMax: 7, maxTraversalDepthMax: 1,
    maxPagedRows: 30000, executionTimeoutMs: 200000, reportPageSize: 89
  } });
  assert.deepEqual(runtimeConfig.executionLimits, {
    maxRowsDefault: 2, maxRowsPreviewDefault: 2, maxRowsDataPreviewDefault: 2,
    maxRowsMax: 2, maxRelationsPerCardDefault: 3, maxRelationsPerCardMax: 3,
    maxSelectionScanRowsDefault: 4, maxSelectionScanRowsMax: 4, maxRestCallsDefault: 5, maxRestCallsMax: 5,
    maxClassesDefault: 6, maxClassesMax: 6, maxDomainsDefault: 7, maxDomainsMax: 7,
    maxTraversalDepthDefault: 1, maxTraversalDepthMax: 1,
    maxPagedRows: 30000, executionTimeoutMs: 200000, reportPageSize: 89
  });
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
  assert.equal(errorByField({ maxRestCallsMax: 1100 }, 'maxRestCallsDefault').max, 1100);
  assert.equal(errorByField({ maxRowsMax: 1000 }, 'maxPagedRows').min, 1001);
  assert.equal(errorByField({ executionTimeoutMs: 999 }, 'executionTimeoutMs').min, 1000);
  assert.deepEqual(errorsFor({ maxRestCallsDefault: 1700, maxRowsMax: 1000, maxPagedRows: 1001 }, current), []);
  for (const invalid of [null, [], true, 'bad']) {
    assert.equal(errorsFor(invalid, current)[0].path, 'executionLimits');
  }
});
