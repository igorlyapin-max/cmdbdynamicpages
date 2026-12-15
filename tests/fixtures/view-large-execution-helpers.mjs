import assert from 'node:assert/strict';
import { createReportCellComparator } from '../../scripts/report-table-pages.mjs';
import { reportCsvChunks, reportCsvFilename } from '../../scripts/report-csv.mjs';

function functionSource(source, name) {
  const start = source.indexOf('\nfunction ' + name + '(');
  const end = source.indexOf('\n}', start);
  assert.ok(start >= 0 && end > start, name);
  return source.slice(start + 1, end + 2);
}

export function bindViewLargeExecutionHelpers(proxySource) {
  const helpers = [
    'readStepOrParam', 'normalizeStringList', 'normalizePathColumnSpecs', 'normalizeComposeColumns', 'composeRightAlias', 'reportLookupOrigins',
    'buildMatchRowsColumnMapping', 'buildRightColumnMapping', 'normalizeRowOperationKeys', 'reportClosedOutputFields',
    'operationInputAliases', 'executionScopeFromAliases', 'isRawObjectGroupTableNameServer', 'visibleRuntimeResultTables',
    'normalizeRuntimeOutputMode', 'runtimeResultOutputMode', 'publishedReportTables',
    'resultDiagramSourceName', 'normalizeDiagramMappingList', 'diagramMappingSourceName', 'diagramExecutionScope',
    'optionalSelectionParamName', 'isOptionalSelectionParam', 'selectionSkipMissingParam',
    'renderViewLargeExecutionHelpers'
  ];
  return Function('createReportCellComparator', 'reportCsvChunks', 'reportCsvFilename',
    helpers.map((name) => functionSource(proxySource, name)).join('\n') +
    '\nreturn renderViewLargeExecutionHelpers;')(createReportCellComparator, reportCsvChunks, reportCsvFilename);
}
