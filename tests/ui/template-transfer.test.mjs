import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright';
import { CACHE_LIMIT_RANGES, REPORT_CACHE_LIMITS } from '../../scripts/report-cache-policy.mjs';
import { buildLargeTableIndex, queryLargeTablePage } from '../../scripts/report-table-pages.mjs';
import { defaultRuntimeConfig, executeEnrichRows, renderDynamicPagesShell, validateTemplateSpec, validateTemplateSpecForStorage } from '../../scripts/dev-proxy-server.mjs';
import { resolveTemplateParameters } from '../../scripts/template-parameters.mjs';
import { bindViewLargeExecutionHelpers } from '../fixtures/view-large-execution-helpers.mjs';

const source = readFileSync(new URL('../../scripts/dev-proxy-server.mjs', import.meta.url), 'utf8');
const names = [
  'templateTransferOwner', 'templateTransferOwnerIsCurrent', 'templateTransferDraft', 'renderTemplateTransfer',
  'refreshTemplateTransfer', 'templateTransferError', 'readTemplateTransferFile', 'prepareTemplateTransfer',
  'stageTemplateTransfer', 'exportTemplateTransfer', 'handleTemplateTransferChange', 'captureTemplateEditorSnapshot',
  'saveTemplate', 'saveTemplateSnapshot', 'readEditorPayload', 'runtimeSettingsScope', 'runtimeSettingsScopeIsCurrent',
  'readTemplateCode', 'readTemplateDescription', 'readTemplateActive', 'renderTemplateEditor', 'renderTemplateCopySelector',
  'renderReportExportEditor', 'renderReportExportRows', 'readReportExportRows', 'validateReportExports', 'reportExportTypes',
  'stagedTemplateTransfer', 'templateVersionOwner', 'templateVersionOwnerIsCurrent', 'fetchVersions', 'loadVersion', 'renderVersions',
  'clearDraftExecutionState', 'selectedExtractionSource', 'renderActionButton', 'publishModelForSpec',
  'templateWriteKey', 'templateWritePending', 'templateTransferActionState', 'templateSaveBlockTitle', 'templateSavedInactive', 'templatePublishBlockTitle',
  'templatePublicationActivityBlockTitle',
  'publicationCacheClearBlockTitle',
  'templatePublicationNotice', 'verifyPublishedSnapshotRead', 'runtimeQuery', 'publicSnapshotRunPath', 'publicSnapshotRevision',
  'syncImportedDiagramSaveGate', 'renderTemplateTransferIssues', 'renderTemplateTransferSaveIssues',
  'applyPublicationToSpec', 'publicationRefreshConsentMissing', 'handlePublicationRefreshChange',
  'renderPublicationEditor', 'applyPublicationEditor', 'publishSnapshot', 'validateUiResponse',
  'isSnapshotHash', 'isSnapshotResult', 'isPersistedSnapshotCache', 'validateSnapshotMutationResponse',
  'inferStoredViewLargeTable', 'inferViewComposerModel', 'normalizeViewComposerColumn', 'renderViewComposerMultiModeOptions',
  'viewLargeColumnOptions', 'viewLargeAttributeIsMultiple', 'viewLargeClassFieldOptions', 'viewLargeResultOptions',
  'viewLargeDeclaredColumns', 'viewLargeSourceFields', 'viewLargeMaterializedFields', 'viewLargeSourceFieldOptions', 'viewLargeSimpleFieldOptions',
  'viewLargeSelectionClassNames', 'viewLargeFieldMetadata', 'viewLargeSimpleFieldModel', 'renderViewLargeSimpleFieldOptions',
  'hydrateViewLargeSimpleFields', 'viewLargeSimpleFieldStatus', 'catalogAttributeLoadKey',
  'viewLargeAdvancedResultFields', 'viewLargeResultFieldAvailable', 'boundedReportSetting', 'currentReportRowLimits',
  'executionLimitCap', 'reportRequestTimeoutMs', 'draftPreviewRequestTimeoutMs',
  'diagramImportUniqueStageCardSources',
  'diagramImportLabelAutocompleteQuery', 'diagramImportLabelAutocompleteHost', 'closeDiagramImportLabelAutocomplete',
  'diagramTemplateExpressionCandidates', 'diagramTemplateParameterTokenRows', 'renderDiagramImportLabelAutocomplete',
  'viewLargeSimpleSelector', 'viewLargeSelectorMode', 'renderViewLargeChoiceOptions', 'renderFieldHelp',
  'renderViewLargeField', 'renderViewLargeSelect', 'renderViewLargePicker', 'renderViewLargeSelectorFields',
  'renderViewLargeFilter', 'renderViewLargeReductionFields', 'renderViewLargeReductions',
  'renderViewLargeTableDetails', 'renderViewLargeGroupPicker', 'renderViewLargeTable', 'renderViewComposerColumnRow', 'renderViewComposerEditor', 'unavailableSourceOption',
  'renderSourceReadPolicy', 'defaultsToRestrictedSourceRead', 'applySourceReadPolicy',
  'renderColumnSelectOptions', 'normalizeColumnOption', 'columnOptionLabel', 'uniqueList', 'renderCatalogFieldPicker',
  'classPickerKinds', 'classPickerSelectedOptions', 'catalogClassLabel', 'refreshClassPicker', 'renderCatalogPickerPagination',
  'catalogFieldPickerSelectedLabel', 'renderCatalogFieldPickerPrompt', 'renderCompactMultiSelect', 'compactMultiSelectSummary',
  'catalogFieldPickerOptions', 'catalogFieldPickerMatches', 'renderCatalogFieldPickerRows', 'selectCatalogFieldPickerField',
  'catalogFieldReadable', 'viewColumnQueryText', 'catalogPickerSearchQuery', 'viewColumnSearchContext',
  'designerColumnCaption', 'objectSelectionPrefixForColumn',
  'viewColumnSearchOptions', 'pagedCatalogPickerRows', 'renderMatchingFieldPage', 'matchingDirectField', 'matchingExactCatalogField',
  'syncCompactMultiSelectOption', 'handleViewLargeTableChange', 'markViewLargeTableEdited', 'readViewLargeTableDraft',
  'readViewLargeSelectorDraft', 'captureViewLargeSelectorDrafts', 'rebindViewLargeTableSource',
  'captureViewComposerDraftFromDom', 'readViewComposerColumnRows', 'readViewComposerFields', 'validateViewComposerDraft',
  'findResultTableByName', 'buildViewComposerSpec', 'applyViewComposerEditor', 'runDraftAction', 'readSpecWithEditorBlocks'
];
const functions = names.map((name) => {
  const start = source.indexOf('  function ' + name + '(');
  assert.ok(start >= 0, name);
  return source.slice(start, source.indexOf('\n  }', start) + 4);
}).join('\n');
const viewLargeExecutionHelpers = bindViewLargeExecutionHelpers(source)();
const translations = [...source.matchAll(/^      ((?:active|templateActivation|templateParameterLabel|diagramImportLabelAutocompleteEmpty|transfer|publication|viewComposer|viewLarge|multiSelect|fieldPicker|classPicker|fieldRequired|fieldHelpAria|sourceRead)\w*): ('[^\n]*'),$/gm)].map((match) => [match[1], Function('return ' + match[2])()]);
const split = translations.findIndex(([key], index) => index > 0 && key === translations[0][0]);
const en = Object.fromEntries(translations.slice(0, split));
const ru = Object.fromEntries(translations.slice(split));
const styles = source.split('\n').find((line) => line.includes('#cmdp-template-transfer{'));
const publicationStyles = source.split('\n').find((line) => line.includes('#cmdp-publish-refresh-settings:not([hidden])'));
const largeTableStyles = source.split('\n').find((line) => line.includes('#cmdp-view-large-table{'));
const helpStyles = source.split('\n').filter((line) => line.includes('.field-help-button{') ||
  line.includes('.field-help[data-positioned-field-help]') || line.includes('#cmdp-view-large-table .field-label-row')).join('\n');
const actionLines = source.split('\n').filter((line) => line.includes("if (action === 'template-transfer-") ||
  ['save-template', 'load-version', 'apply-publication', 'publish-snapshot'].some((action) => line.includes("if (action === '" + action + "')")));
const viewSourceChange = source.match(/^    if \(target\.id === 'cmdp-view-source'\) \{\n[\s\S]*?^    }/m)?.[0];
assert.ok(viewSourceChange, 'Designer view-source change handler');
const helpStart = source.lastIndexOf("  document.addEventListener('focusin'", source.indexOf('  function positionFieldHelp('));
const helpEnd = source.indexOf("  document.addEventListener('pointerdown'", helpStart);
assert.ok(helpStart >= 0 && helpEnd > helpStart, 'Designer field help handlers');
const helpEvents = source.slice(helpStart, helpEnd);
const helpEscape = source.match(/^    if \(target .*matches\('\.field-help-button'\).*event.key === 'Escape'\) \{\n[\s\S]*?^    }/m)?.[0];
assert.ok(helpEscape, 'Designer field help Escape handler');

const harness = `
var apiPrefix = '/api';
var boot = { templateTransferMaxBytes: 131072, snapshotRefreshTimeoutMs: 70000,
  reportRowLimits: { ordinary: 1800, paged: 8000, recommendedOrdinary: 2000, recommendedPaged: 10000 } };
var CMDB_BUILD_VIEW_KIND = 'cmdb-build-view';
var state = { root: 'Root_A', session: 'session-A', sessionInstance: 1, templateEditorInstance: 1, templates: [], selectedTemplate: null, designerSection: 'template', templateVersions: [], uiDiagnosticRevision: 0,
  catalogAttributeLoaded: { item: true, service: true, rightcard: true, parent: true },
  pendingTemplateWrites: new Map(), templatePublicationNotices: new Map(), get savingTemplate() { return templateWritePending(readTemplateCode()); } };
window.evidence = { requests: [], downloads: [], captures: [], errors: [] };
window.lang = 'en';
var translations = ${JSON.stringify({ en, ru })};
function t(key, params) { return (translations[window.lang][key] || key).replace(/\\{(\\w+)\\}/g, function(match, name) { return params && params[name] !== undefined ? params[name] : match; }); }
function designerSectionUrl(section) { return '/' + section; }
function extractionResultOptions(spec, tables, options = {}) {
  const names = [...new Set([finalBaseResultAlias(spec), ...tables.map(table => table.name)])].filter(Boolean);
  return names.filter(name => !options.executableOnly || spec.steps?.some(step => step.as === name))
    .map(name => ({ name, label: name }));
}
function escapeHtml(value) { return String(value == null ? '' : value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;'); }
function pretty(value) { return JSON.stringify(value, null, 2); }
function cloneJsonValue(value) { return JSON.parse(JSON.stringify(value)); }
function defaultSpec() { return {version:1}; }
function defaultRuntimeConfig() { return { executionLimits: ${JSON.stringify(defaultRuntimeConfig().executionLimits)} }; }
function templateKindForSpec() { return 'dsl'; }
function readValue(id) { return document.getElementById(id)?.value || ''; }
function hasField(id) { return Boolean(document.getElementById(id)); }
function readChecked(id) { return document.getElementById(id).checked; }
function normalizeTemplateProtection(value) { return value; }
function applyTemplateKindFromEditor(value) { return value; }
function readCurrentParamsSchema() { return JSON.parse(readValue('cmdp-params-schema')); }
function readCurrentResultSchema() { return JSON.parse(readValue('cmdp-result-schema')); }
function readSpecWithParamEditor() { return { spec: state.selectedTemplate.spec, examples: {} }; }
function readExtractionStepFields() { return null; }
function readDataSelectionStepFields() { return null; }
function applyVisualizationToSpec(spec) { return spec; }
function applyCacheToSpec(spec) { return spec; }
function applyCmdbBuildViewToSpec(spec) { return spec; }
function applyAssistantDraftFromDomToSpec(spec) { return spec; }
function readCurrentSpec() { return state.selectedTemplate.spec; }
function firstResultTable(spec) { return spec.result?.tables?.[0] || {}; }
function finalResultTableForSpec(spec) { return firstResultTable(spec); }
function finalBaseResultAlias(spec) { return getStoredVisualModel(spec, 'viewComposer')?.source?.alias || firstResultTable(spec).name || ''; }
function resultTablesForSpec(spec) { return spec.result?.tables || []; }
function reportExportSources(spec) { return { stages: [], tables: resultTablesForSpec(spec) }; }
function renderExtractionResultOptions(value, spec, tables, options) {
  return renderColumnSelectOptions(options ? options.map(option => option.name) : [...new Set([value, ...(tables || []).map(table => table.name)])], value);
}
function renderVisualizationModeOptions() { return '<option value="table">Table</option>'; }
function tableColumnsForAlias(spec, alias) { return resultTablesForSpec(spec).find(table => table.name === alias)?.columns || []; }
function getStoredVisualModel(spec, kind) { return spec.visualModels?.find(item => item.mode === kind); }
function upsertStoredVisualModel(spec, data) { spec.visualModels = [data]; }
function cloneSpecForEdit(spec) { return structuredClone(spec); }
function diagramInitialColumnOptionRowsForSource(_spec, _source, selected) { return selected ? [{value:selected,label:selected}] : []; }
function diagramColumnOptionRowsForSource(spec, alias) {
  const step = spec.steps?.find(item => item.as === alias);
  const paths = alias === 'services' ? ['Owner.Description'] : [];
  return (step?.columns || ['_id', 'Description', 'HiddenParentId']).filter(value => typeof value === 'string')
    .concat(paths).map(value => ({value, label:value}));
}
function sourceClassForAlias(spec, alias) { return spec.steps?.find(step => step.as === alias)?.className || ''; }
function catalogScopePathOptions(className) {
  return className === 'Service' ? [{ value: 'Owner.Description', label: 'Owner.Description' }] : [];
}
function catalogAttributeOptions(className) {
  return [{name:'Code',description:'Code'},{name:'_id',description:'Identifier'},{name:'Description',description:'Description'}].concat({
    Item: [{name:'HiddenParentId',type:'integer'},{name:'ScopeIds',type:'lookupArray'},{name:'Region',type:'string'}],
    Service: [{name:'ScopeIds',type:'lookupArray'},{name:'Environment',type:'string'}],
    RightCard: [{name:'TagSet',type:'lookupArray'},{name:'Region',type:'string'},{name:'Segment',type:'string'}]
  }[className] || []);
}
function catalogClassByName(name) {
  return { name, description: name, attributes: catalogAttributeOptions(name).concat(
    name === 'Service' ? [{name:'Owner',type:'reference',targetClass:'Parent'}] : []
  ) };
}
function catalogClassOptionRows() { return [{name:'Parent',label:'Parent'}]; }
function scheduleFieldPickerMenuPosition() {}
function isReferenceAttribute(attribute) { return attribute.type === 'reference'; }
function inferObjectGroupModel() { return {}; }
function objectSelectionsFromModel() { return []; }
function objectSelectionIndexFromList() { return -1; }
function hydrateMatchingFieldLabels() {}
function closeCatalogFieldPickers() { document.querySelectorAll('[data-catalog-field-picker-menu]').forEach(menu => { menu.hidden = true; }); }
function getParamRows(spec) { return Object.keys(spec.params || {}).map(name => ({name})); }
function userFacingResultLabel(name) { return name; }
function assistantObjectFlowOutputManifest() { return {assistantManaged:false}; }
function authoringPreviewPath() { return '/api/draft/preview'; }
function routeUiRequestDiagnostic() {}
function renderRunParamsEditor() { return ''; }
function d2WorkflowStatusForEditor() { return {}; }
function readRunParams() { return {}; }
function exactReportLaunchQuery() { return {}; }
function refreshTemplateLaunchUrl() {}
function captureVisibleDesignerState() {
  evidence.captures.push('visible');
  state.selectedTemplate = Object.assign({}, state.selectedTemplate || {}, {code:readValue('cmdp-code'),description:readValue('cmdp-description')});
  state.selectedTemplate.spec = applyPublicationToSpec(JSON.parse(readValue('cmdp-spec')), false);
  return true;
}
function activeDiagramImportEditorModel() { return {version:3}; }
function captureDiagramImportProposalFromDom() { return {version:3, label:readValue('diagram-edit')}; }
function diagramImportSpecWithSavedEditor(spec, diagram) { evidence.captures.push('diagram'); return Object.assign({},spec,{result:{diagrams:[diagram]}}); }
function markImportedDiagramChanged() {}
function captureAssistantPromptsFromDom() { evidence.captures.push('prompts'); state.prompt=readValue('assistant-prompt'); }
function assistantSpecWithPrompts(spec) { return Object.assign({}, spec, {authoring:{assistant:{diagramIntentPrompt:state.prompt}}}); }
function updateSelectedFromEditor(spec) { state.selectedTemplate.spec=spec; }
function hydrateDesignerStateFromTemplate() { state.templateEditorInstance++; state.viewComposerDraft=null; state.prompt=state.selectedTemplate.spec.authoring?.assistant?.diagramIntentPrompt || ''; }
function uiRequestOwner() { return { revision:0 }; }
function uiDiagnosticIsCurrent() { return true; }
function requireManualDraftReady() {}
function manualDraftError() { return ''; }
var pendingManualDraft, manualDraftTimer;
function manualDraftState() { return { fields: {} }; }
function scheduleManualDraft() {}
function runUiOperation(_action, callback) { return callback(); }
function runUiMutation(callback) { return callback(); }
function diagramImportExecutionValidationHasMappingBlocker() { return false; }
function createRequestError(result) { return new Error(result.json?.message || 'request failed'); }
function setUiError(error) { evidence.errors.push(error.message); }
function assistantTemplateRefClient() { return {root:state.root,templateCode:state.selectedTemplate.code,baseSpecHash:state.selectedTemplate.specHash}; }
function request(path, options = {}) {
  evidence.requests.push({path,method:options.method,body:options.body,timeoutMs:options.timeoutMs});
  return fetch(path,{method:options.method,body:JSON.stringify(options.body),headers:{'Content-Type':'application/json'}}).then(async response => ({ok:response.ok,status:response.status,json:await response.json()}));
}
function renderDesigner() {
  var selected=state.selectedTemplate || {code:'',description:'',spec:{},paramsSchema:{},resultSchema:{}};
  document.getElementById('app').innerHTML = renderTemplateEditor(selected) +
   '<textarea id="cmdp-spec">'+escapeHtml(pretty(selected.spec))+'</textarea>' +
   '<textarea id="cmdp-params-schema">'+escapeHtml(pretty(selected.paramsSchema || {}))+'</textarea>' +
   '<textarea id="cmdp-result-schema">'+escapeHtml(pretty(selected.resultSchema || {}))+'</textarea>' +
   '<input id="diagram-edit" value="'+escapeHtml(selected.spec.result?.diagrams?.[0]?.label || '')+'">' +
   '<textarea id="assistant-prompt">'+escapeHtml(state.prompt || '')+'</textarea>' +
   '<button data-action="save-template">Save</button>' + renderVersions() +
   (state.designerSection === 'view' ? renderViewComposerEditor(selected) +
      '<button data-action="apply-view-composer">Apply</button><button data-action="draft-preview">Preview</button>' : '') +
   (state.designerSection === 'publication' ? renderPublicationEditor(selected) + '<button data-action="apply-publication">Apply</button><button data-action="publish-snapshot">Publish</button>' : '');
  if (state.designerSection === 'publication') syncImportedDiagramSaveGate();
  hydrateViewLargeSimpleFields();
}
URL.createObjectURL = function(blob) { blob.text().then(text=>evidence.downloads.push(JSON.parse(text))); return 'blob:https://transfer.test/download'; };
URL.revokeObjectURL = function() {};
HTMLAnchorElement.prototype.click = function() {};
${functions}
${viewLargeExecutionHelpers}
${resolveTemplateParameters}
document.addEventListener('input',handleTemplateTransferChange);
document.addEventListener('change',handleTemplateTransferChange);
document.addEventListener('change',handlePublicationRefreshChange);
document.addEventListener('change', function(event) {
 var target = event.target;
 ${viewSourceChange}
 if (target.matches('[data-compact-multi-select-option]')) syncCompactMultiSelectOption(target);
 else if (target.closest('#cmdp-view-large-table') && !target.matches('[data-catalog-field-picker-search]')) handleViewLargeTableChange(target);
});
${helpEvents}
document.addEventListener('keydown', function (event) {
 var target = event.target;
 ${helpEscape}
});
document.addEventListener('input', function(event) {
 if (!event.target.matches('[data-catalog-field-picker-search]')) return;
 var picker = event.target.closest('[data-catalog-field-picker]');
 var results = picker.querySelector('[data-catalog-field-picker-results]');
 if (picker.hasAttribute('data-catalog-class-picker')) {
   refreshClassPicker(picker, event.target, picker.querySelector('[data-catalog-field-picker-value]'), results, picker.getAttribute('data-catalog-field-picker-kind'));
 } else if (event.target.value.trim() && picker.hasAttribute('data-catalog-field-picker-paged')) {
   const { rows, query } = pagedCatalogPickerRows(picker, readCurrentSpec(), event.target.value);
   renderMatchingFieldPage(picker, results, rows, query, '', {page: 0});
 } else {
   results.innerHTML = event.target.value.trim() ? renderCatalogFieldPickerRows(catalogFieldPickerOptions(picker, event.target.value), '', event.target.value) : renderCatalogFieldPickerPrompt();
 }
});
document.addEventListener('click', function(event) {
 var target=event.target.closest('[data-action]'); if (!target) return;
 var action=target.getAttribute('data-action');
 if (action === 'compact-multi-select-toggle') {
   var menu = target.parentNode.querySelector('[data-compact-multi-select-menu]');
   menu.hidden = !menu.hidden;
 }
 if (action === 'catalog-field-picker-toggle') {
   var menu = target.parentNode.querySelector('[data-catalog-field-picker-menu]');
   menu.hidden = !menu.hidden;
   if (!menu.hidden && target.parentNode.hasAttribute('data-catalog-class-picker')) {
     var search = menu.querySelector('[data-catalog-field-picker-search]');
     search.value = '';
     search.dispatchEvent(new Event('input', { bubbles: true }));
   }
 }
 if (action === 'catalog-field-picker-select') selectCatalogFieldPickerField(target);
 if (action === 'apply-view-composer') applyViewComposerEditor();
 if (action === 'draft-preview') runDraftAction('preview');
 ${actionLines.join('\n')}
});
renderDesigner();
`;

const template = { code: 'imported', description: 'Imported definition', active: true, id: 999, owner: 'foreign', specHash: 'foreign-hash', spec: { version: 1, authoring: { assistant: { diagramIntentPrompt: 'Imported prompt' } } }, paramsSchema: { type: 'object' }, resultSchema: { type: 'object' } };
const ready = { success: true, template, checks: { status: 'ready', issues: [], environmentReferences: [], summary: { fields: 2 }, executionReady: true }, changes: { mode: 'new' } };
const original = { id: 7, code: 'existing', description: 'Old', active: true, specHash: 'base-hash', owner: 'local', updatedAt: 'old-time', version: 4, spec: { version: 1 }, paramsSchema: {}, resultSchema: {} };
const targetRevision = 'sha256:' + 'a'.repeat(64);
const replacementReady = { ...ready,
  template: { ...original, description: template.description, spec: template.spec, paramsSchema: template.paramsSchema, resultSchema: template.resultSchema },
  changes: { mode: 'replace', targetId: original.id, targetRevision } };
const file = { name: 'fixture.cmdp-template.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ formatVersion: 1, template: { ...template, id: undefined } })) };
const button = (page, action) => page.locator('[data-action="template-transfer-' + action + '"]');

async function withPage(run, viewport = { width: 1280, height: 1000 }, contextOptions = {}) {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || '/usr/bin/google-chrome' });
  try {
    const page = await browser.newPage({ viewport, ...contextOptions });
    page.setDefaultTimeout(5000);
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await page.route('https://transfer.test/**', async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === '/') return route.fulfill({contentType:'text/html',body:'<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{font:14px system-ui;margin:12px}input,textarea,select{width:100%;box-sizing:border-box}input[type=checkbox]{width:auto}label{display:grid}.checkbox{display:flex;align-items:center}.checkbox input{width:auto}.row{display:flex;gap:8px}.settings-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:8px}button{min-height:32px}.section{padding:12px;border-bottom:1px solid #ccc}pre{overflow-wrap:anywhere;white-space:pre-wrap}.view-column-table-wrap{max-width:100%;overflow:auto}' + styles + publicationStyles + largeTableStyles + helpStyles + '</style></head><body><main id="app"></main></body></html>'});
      if (url.pathname.endsWith('/export')) return route.fulfill({ json: { success: true, package: { template: route.request().postDataJSON().template }, fileName: 'current.cmdp-template.json' } });
      if (url.pathname.endsWith('/prepare')) return route.fulfill({json:ready});
      if (url.pathname.endsWith('/versions')) return route.fulfill({json:{success:true,data:[]}});
      if (url.pathname.endsWith('/publish')) {
        if (route.request().method() === 'GET') {
          return route.fulfill({ json: { success: true, action: 'publish', savedSpecHash: 'a'.repeat(64),
            snapshotRevision: null, publishBaseline: 'c'.repeat(64) } });
        }
        const { savedSpecHash, params } = route.request().postDataJSON();
        return route.fulfill({ json: { success: true, action: 'publish', template: { code: 'existing', active: true },
          params, result: { tables: [] }, cache: { enabled: true, scope: 'staticSnapshot', status: 'snapshot-published',
            sharedAcrossUsers: true, backend: 'memory', key: 'a'.repeat(16), specHash: savedSpecHash, paramsHash: 'b'.repeat(64),
            publishedAt: '2026-01-01T00:00:00Z', snapshotRevision: 'd'.repeat(64) } } });
      }
      if (url.pathname === '/api/public-snapshots/existing/run') {
        return route.fulfill({ json: { success: true, action: 'run', snapshotFound: true, template: { code: 'existing' },
          params: {}, result: { tables: [] }, cache: { enabled: true, scope: 'staticSnapshot', status: 'snapshot-hit',
            sharedAcrossUsers: true, backend: 'memory', key: 'a'.repeat(16), specHash: 'a'.repeat(64), paramsHash: 'b'.repeat(64),
            publishedAt: '2026-01-01T00:00:00Z', snapshotRevision: 'd'.repeat(64) } } });
      }
      if (url.pathname === '/api/draft/preview') return route.fulfill({json:{success:true,result:{tables:[]}}});
      if (url.pathname.startsWith('/api/templates')) return route.fulfill({json:{success:true,template:{...route.request().postDataJSON(),id:7,specHash:'a'.repeat(64)},executionValidation:{executable:true}}});
      throw new Error('Unexpected request: ' + url);
    });
    await page.goto('https://transfer.test/');
    await page.addScriptTag({ content: harness });
    try { await run(page); }
    finally { assert.deepEqual(pageErrors, []); }
  } finally { await browser.close(); }
}

async function withFullDesigner({ locale, section, runtimeConfig, spec, attributes, root, viewport, configResponse, previewResponse, templateList,
  admin = true, configActive, cacheResponse }, run) {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || '/usr/bin/google-chrome' });
  const origin = 'https://designer.test';
  const base = '/cmdbuild/dynamicpages/ui/designer';
  const session = { username: 'editor', role: admin ? 'Admin' : 'Editor', rolePrivileges: { admin_classes_modify: admin } };
  let saved = { ...original, spec };
  let listedTemplates = templateList;
  const config = { exists: true, runtimeConfig: structuredClone(runtimeConfig) };
  if (configActive !== undefined) config.active = configActive;
  const cacheCalls = [];
  const writes = [];
  try {
    const page = await browser.newPage({ viewport });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.route(origin + '/**', async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname.startsWith(base)) {
        return route.fulfill({ contentType: 'text/html', body: renderDynamicPagesShell({
          mode: 'designer', session, root, designerSection: url.pathname.split('/').at(-1)
        }) });
      }
      const method = route.request().method();
      const name = url.pathname.split('/').at(-1);
      if (name === 'client-log') return route.fulfill({ status: 204 });
      if (name === 'attributes' && attributes) {
        const response = await attributes(url.pathname.split('/').at(-2));
        return route.fulfill(response);
      }
      let json = { success: true, data: [] };
      if (name === 'session') json.session = session;
      if (name === 'schema') json.schema = { root: root || 'Cst_QueryTool', ready: true };
      if (name === 'csrf') json.token = 'test-csrf';
      if (name === 'templates') json.data = listedTemplates || (spec ? [saved] : []);
      if (listedTemplates && method === 'DELETE' && url.pathname.includes('/templates/')) {
        const code = decodeURIComponent(name);
        listedTemplates = listedTemplates.filter((entry) => entry.code !== code);
      }
      if (name === 'preview' && previewResponse) return route.fulfill(previewResponse);
      if (name === 'config' && url.searchParams.get('configScope') === 'cache') {
        const call = { method, query: Object.fromEntries(url.searchParams), body: route.request().postDataJSON() };
        cacheCalls.push(call);
        if (method === 'PUT') writes.push(call);
        return route.fulfill(await cacheResponse?.(call) || { json: cachePolicyReply() });
      }
      if (name === 'config') {
        if (method === 'PUT') {
          const body = route.request().postDataJSON();
          const write = { scope: url.searchParams.get('scope'), body, ...(root ? { root: url.searchParams.get('root') } : {}) };
          writes.push(write);
          const response = configResponse?.(write, config);
          if (response) return route.fulfill(response);
          config.runtimeConfig = { ...config.runtimeConfig, ...body.runtimeConfig };
        }
        json.config = config;
      }
      if (name === 'existing' && method === 'PUT') {
        const body = route.request().postDataJSON();
        writes.push({ body });
        saved = { ...saved, ...body, specHash: 'c'.repeat(64) };
        json.template = saved;
        json.executionValidation = { executable: true };
      }
      await route.fulfill({ json });
    });
    await page.goto(origin + base + '/' + section + '?lang=' + locale);
    try { await run(page, writes, cacheCalls); }
    finally { assert.deepEqual(errors, []); }
  } finally { await browser.close(); }
}

function cachePolicyReply(cacheLimits = REPORT_CACHE_LIMITS, revision = 'cache-1', cacheStats = null) {
  return { success: true, runtimeConfig: { cacheLimits }, revision, cacheStats };
}

test('Designer sorts template rows locally with localized dates and preserves action targets', async () => {
  const entries = [
    { code: 'zulu', description: 'Gamma', active: true },
    { code: 'bravo', description: 'Alpha', active: false, updatedAt: '2026-12-10T10:30:00+03:00' },
    { code: 'delta', description: 'Beta', active: true, updatedAt: '2026-12-10T08:30:00Z' },
    { code: 'alpha', description: 'Beta', active: false, updatedAt: '2026-12-10T11:30:00+03:00' },
    { code: 'echo', description: 'Delta', active: false, updatedAt: 'invalid-date' }
  ].map((entry, index) => ({ ...original, id: index + 1, updatedAt: null, ...entry }));
  for (const locale of ['ru', 'en']) {
    const viewport = locale === 'ru' ? { width: 390, height: 844 } : { width: 1280, height: 900 };
    await withFullDesigner({ locale, viewport, section: 'templates', templateList: entries, runtimeConfig: defaultRuntimeConfig() }, async (page) => {
      const list = page.locator('#cmdp-template-list');
      const rows = list.locator('tbody tr');
      const header = (column) => list.locator(`button[data-action="sort-templates"][data-column="${column}"]`);
      const order = () => list.locator('tbody [data-action="select-template"]').evaluateAll((buttons) => buttons.map((button) => button.dataset.code));
      const rowFor = (code) => rows.filter({ has: page.locator(`[data-action="select-template"][data-code="${code}"]`) });
      await rows.nth(entries.length - 1).waitFor();
      assert.deepEqual(await list.locator('thead th').evaluateAll((cells) => cells.map((cell) =>
        cell.querySelector('[data-action="sort-templates"]')?.dataset.column || null)),
      ['description', 'code', 'active', 'updatedAt', null]);
      assert.deepEqual(await order(), entries.map(({ code }) => code), 'initially keep the API order');
      const sorted = list.locator('thead th[aria-sort]');
      assert.equal(await sorted.count(), 0);
      for (const { code, description, updatedAt } of entries) {
        const cells = rowFor(code).locator('td');
        assert.equal(await cells.count(), 5);
        assert.equal((await cells.nth(0).innerText()).trim(), description);
        assert.equal(await cells.nth(1).locator('[data-action="select-template"]').getAttribute('data-code'), code);
        assert.equal(await cells.nth(4).locator('[data-action="delete-template"]').getAttribute('data-code'), code);
        if (Number.isFinite(Date.parse(updatedAt))) {
          const expected = await page.evaluate(([locale, value]) => new Intl.DateTimeFormat(locale, {
            dateStyle: 'short', timeStyle: 'short'
          }).format(new Date(value)), [locale === 'ru' ? 'ru-RU' : 'en', updatedAt]);
          assert.equal((await cells.nth(3).innerText()).trim(), expected);
          assert.equal(await cells.nth(3).locator('time').getAttribute('datetime'), new Date(updatedAt).toISOString());
        } else {
          assert.equal((await cells.nth(3).innerText()).trim(), '\u2014');
          assert.equal(await cells.nth(3).locator('time').count(), 0);
        }
      }

      const requests = [];
      page.on('request', (request) => requests.push({ method: request.method(), path: new URL(request.url()).pathname }));
      const scenarios = [
        ['description', 'ascending', ['bravo', 'alpha', 'delta', 'echo', 'zulu']],
        ['description', 'descending', ['zulu', 'echo', 'alpha', 'delta', 'bravo']],
        ['code', 'ascending', ['alpha', 'bravo', 'delta', 'echo', 'zulu']],
        ['code', 'descending', ['zulu', 'echo', 'delta', 'bravo', 'alpha']],
        ['active', 'descending', ['delta', 'zulu', 'alpha', 'bravo', 'echo'], 'Space'],
        ['active', 'ascending', ['alpha', 'bravo', 'echo', 'delta', 'zulu'], 'Enter'],
        ['updatedAt', 'descending', ['alpha', 'delta', 'bravo', 'echo', 'zulu'], 'Enter'],
        ['updatedAt', 'ascending', ['bravo', 'alpha', 'delta', 'echo', 'zulu'], 'Space']
      ];
      for (const [column, direction, expected, key] of scenarios) {
        const control = header(column);
        if (key) {
          await control.focus();
          await control.press(key);
        } else {
          await control.click();
        }
        assert.deepEqual(await order(), expected, `${locale}: ${column} ${direction}`);
        assert.equal(await sorted.count(), 1);
        assert.equal(await sorted.getAttribute('aria-sort'), direction);
        assert.equal(await sorted.locator('[data-action="sort-templates"]').getAttribute('data-column'), column);
        assert.equal(await control.evaluate((button) => button === document.activeElement), true, `${column} retains focus`);
      }
      assert.deepEqual(requests, [], 'sorting must not call any endpoint');

      const selected = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith('/templates/delta/versions'));
      await rowFor('delta').locator('[data-action="select-template"]').click();
      assert.ok((await selected).ok());
      assert.equal(await rowFor('delta').evaluate((row) => row.classList.contains('selected')), true);

      page.once('dialog', (dialog) => dialog.accept());
      const deleted = page.waitForResponse((response) => response.request().method() === 'DELETE');
      const reloaded = page.waitForResponse((response) => response.request().method() === 'GET' &&
        new URL(response.url()).pathname.endsWith('/templates'));
      await rowFor('bravo').locator('[data-action="delete-template"]').click();
      const response = await deleted;
      assert.ok(response.ok());
      assert.match(new URL(response.url()).pathname, /\/templates\/bravo$/);
      assert.ok((await reloaded).ok());
      await rowFor('delta').waitFor();
      await rowFor('bravo').waitFor({ state: 'detached' });
    });
  }
});

for (const locale of ['ru', 'en']) {
  test(`Designer searches and pages template rows locally in ${locale}`, async () => {
    const ru = locale === 'ru';
    const viewport = ru ? { width: 390, height: 844 } : { width: 1280, height: 900 };
    const codes = Array.from({ length: 100 }, (_, i) => 'tpl_' + String(i + 1).padStart(3, '0'));
    const templateList = codes.map((code, i) => ({
      ...original, id: i + 1, code, description: i < 15 ? 'Северный склад' : i === 15 ? 'Северный офис' : 'Архив'
    })).reverse();
    await withFullDesigner({ locale, viewport, section: 'templates', templateList, runtimeConfig: defaultRuntimeConfig() }, async (page) => {
      const list = page.locator('#cmdp-template-list');
      const search = list.locator('#cmdp-template-search');
      const rows = list.locator('[data-action="select-template"]');
      const nav = list.locator('nav');
      const move = (direction) => nav.locator(`[data-move="${direction}"]`).click();
      const second = nav.locator('[data-action="template-page"][data-page="2"]');
      const checkPage = async (number, matches) => {
        const start = (number - 1) * 15;
        const range = `${start + 1}–${Math.min(start + 15, matches.length)}`;
        const text = ru ? `Показано ${range} из ${matches.length}` : `Showing ${range} of ${matches.length}`;
        await list.locator('[role="status"]').filter({ hasText: text }).waitFor();
        assert.deepEqual(await rows.evaluateAll((buttons) => buttons.map((button) => button.dataset.code)), matches.slice(start, start + 15));
        assert.equal(await nav.isVisible(), matches.length > 15);
        if (matches.length > 15) assert.equal(await nav.locator('[aria-current="page"]').innerText(), String(number));
      };

      const apiOrder = templateList.map(({ code }) => code);
      await checkPage(1, apiOrder);
      for (const control of [search, nav]) {
        const box = await control.boundingBox();
        assert.ok(box?.width > 0 && box.height > 0 && box.x >= 0 && box.x + box.width <= viewport.width);
      }
      if (ru) {
        for (const width of [320, 360, 390]) {
          await page.setViewportSize({ ...viewport, width });
          assert.ok(await list.evaluate((el) => el.scrollWidth <= el.clientWidth));
          assert.ok(await nav.evaluate((el) => el.scrollWidth <= el.clientWidth && el.clientHeight === el.querySelector('button').offsetHeight));
        }
      }
      const requests = [];
      page.on('request', (request) => requests.push(new URL(request.url()).pathname));
      await second.click();
      await checkPage(2, apiOrder);
      for (const [direction, number] of [['next', 3], ['previous', 2], ['first', 1], ['last', 7]]) {
        await move(direction);
        await checkPage(number, apiOrder);
      }
      await list.locator('[data-action="sort-templates"][data-column="code"]').click();
      await checkPage(1, codes);
      await move('last');
      await checkPage(7, codes);

      const north = codes.slice(0, 16);
      await search.fill('север');
      await checkPage(1, north);
      await second.click();
      await checkPage(2, north);
      await list.locator('[data-action="clear-template-search"]').click();
      await checkPage(1, codes);
      assert.equal(await search.inputValue(), '');
      await search.fill('TPL_100');
      await checkPage(1, ['tpl_100']);
      await search.fill('склад');
      await checkPage(1, codes.slice(0, 15));
      await search.fill('tpl_999');
      await list.getByText(ru ? 'Шаблоны не найдены.' : 'No matching templates.', { exact: true }).waitFor();
      assert.equal(await rows.count(), 0);
      assert.equal(await nav.isVisible(), false);
      await search.fill('север');
      await second.click();
      await checkPage(2, north);
      assert.deepEqual(requests, [], 'search, sorting and pagination must not call any endpoint');

      await rows.click();
      await page.locator('a[data-designer-section="template"]').click();
      await page.locator('#cmdp-template-editor').waitFor();
      assert.equal(await page.locator('#cmdp-code').inputValue(), 'tpl_016');
      await page.locator('a[data-designer-section="templates"]').click();
      await checkPage(2, north);
      assert.equal(await search.inputValue(), 'север');
      page.once('dialog', (dialog) => dialog.accept());
      const deleted = page.waitForResponse((response) => response.request().method() === 'DELETE' &&
        new URL(response.url()).pathname.endsWith('/templates/tpl_016'));
      await list.locator('[data-action="delete-template"][data-code="tpl_016"]').click();
      assert.ok((await deleted).ok());
      await checkPage(1, codes.slice(0, 15));
      assert.equal(await search.inputValue(), 'север');
    });
  });
}

for (const [ttlSeconds, hours, editedHours, savedSeconds] of [
  [undefined, '600', '600', 2_160_000],
  [28_800, '8', '36.5', 131_400],
  [601, '0.166944', undefined, 601],
  [1, '0.000278', undefined, 1]
]) {
  test(`Designer shows template cache TTL in hours and saves seconds: ${ttlSeconds ?? 'default'}`, async () => {
    const spec = {
      version: 1,
      steps: [{ type: 'selectCards', className: 'Item', as: 'items' }],
      result: { tables: [{ name: 'items', columns: ['Code'] }] },
      ...(ttlSeconds === undefined ? {} : { cache: { ttlSeconds } })
    };
    await withFullDesigner({ locale: 'en', section: 'templates', runtimeConfig: defaultRuntimeConfig(), spec }, async (page, writes) => {
      await page.locator('[data-action="select-template"][data-code="existing"]').click();
      await page.locator('a[data-designer-section="cache"]').click();
      const input = page.getByRole('spinbutton', { name: 'Template cache TTL, hours' });
      const save = page.locator('.designer-actionbar [data-action="save-template"]');
      const error = page.locator('#cmdp-manual-draft-error');
      await input.waitFor({ state: 'visible' });
      const bounds = await input.boundingBox();
      assert.ok(bounds?.width > 0 && bounds?.height > 0);
      assert.equal(await input.getAttribute('max'), '600');
      assert.equal(await input.inputValue(), hours);
      assert.equal(await input.evaluate((field) => field.validity.valid), true);
      if (ttlSeconds === 28800) {
        await input.fill('1');
        await input.press('End');
        await input.press('e');
        assert.equal(await input.evaluate((field) => field.validity.badInput), true);
        await error.filter({ hasText: 'Invalid value for Template cache TTL, hours.' }).waitFor();
        assert.equal(await save.isDisabled(), true);
        assert.equal(writes.length, 0);
        await input.fill(hours);
      }
      if (ttlSeconds === undefined) {
        await input.fill('600.01');
        await error.filter({ hasText: 'Invalid value for Template cache TTL, hours.' }).waitFor();
        assert.equal(await save.isDisabled(), true);
        assert.equal(writes.length, 0);
      }
      if (editedHours !== undefined) await input.fill(editedHours);
      const response = page.waitForResponse((res) => res.request().method() === 'PUT' && new URL(res.url()).pathname.endsWith('/templates/existing'));
      await save.click();
      await response;
      assert.equal(writes[0].body.spec.cache.ttlSeconds, savedSeconds);
      assert.equal(Object.hasOwn(writes[0].body.spec.cache, 'ttlHours'), false);
    });
  });
}

for (const section of ['visualization', 'diagram']) {
  test(`Designer output mode persists from ${section} without changing unrelated settings`, async () => {
    const spec = {
      version: 1,
      params: { region: { type: 'string', default: 'west' } },
      steps: [{ type: 'selectCards', as: 'items', className: 'Item', columns: ['Code', 'Region'], limit: 100 }],
      result: {
        emptyText: 'No matching items',
        presentation: {
          outputMode: 'both', fontSize: 'small', density: 'compact', zebra: false, filters: false, sortable: true,
          tables: [{ name: 'items', title: 'Inventory', titleAlign: 'center', sortColumn: 'Code', sortDirection: 'desc' }]
        },
        tables: [{ name: 'items', title: 'Inventory', columns: ['Code', 'Region'], presentation: {
          largeTable: { mode: 'all', groupKeys: ['Region'], reductions: [{ column: 'Code', kind: 'count' }] }
        } }]
      },
      cache: { enabled: true, ttlSeconds: 120 },
      publish: { mode: 'dynamicUser', paramsMode: 'exact' }
    };
    await withFullDesigner({ locale: 'en', section: 'templates', runtimeConfig: defaultRuntimeConfig(), spec }, async (page, writes) => {
      const modes = ['tables', 'diagrams', 'both'];
      const otherSection = section === 'diagram' ? 'visualization' : 'diagram';
      const openSection = (name) => page.locator(`a[data-designer-section="${name}"]`).click();
      const selectTemplate = () => page.locator('[data-action="select-template"][data-code="existing"]').click();
      const control = page.getByRole('radiogroup', { name: 'Runtime output' });
      const tableSettings = page.locator('#cmdp-visualization-rows');
      const assertMode = async (mode, message) => {
        await control.waitFor();
        const box = await control.boundingBox();
        assert.ok(box && box.width > 0 && box.height > 0, 'output choices have visible geometry');
        assert.deepEqual(await control.getByRole('radio').evaluateAll((radios) => radios.map((radio) => radio.value)), modes);
        assert.equal(await control.locator('input:checked').inputValue(), mode, message);
      };

      await selectTemplate();
      await openSection(section);
      await assertMode('both', 'initial mode from saved template');
      for (const [index, mode] of modes.entries()) {
        await control.locator(`label:has(input[value="${mode}"])`).click();
        await assertMode(mode, `${section} retains ${mode} after selection`);
        if (section === 'visualization') assert.equal(await tableSettings.isVisible(), mode !== 'diagrams');
        await openSection(otherSection);
        await assertMode(mode, `${otherSection} shows the unsaved ${mode} choice`);
        if (otherSection === 'visualization') assert.equal(await tableSettings.isVisible(), mode !== 'diagrams');
        await openSection(section);
        if (section === 'visualization') assert.equal(await tableSettings.isVisible(), mode !== 'diagrams');
        assert.equal(writes.length, index, 'mode switches and navigation are draft-only');
        await page.locator('[data-action="save-template"]').click();
        await page.locator('.notice.ok').getByText('Saved.', { exact: true }).waitFor();
        assert.equal(writes.length, index + 1, 'one write per explicit Save');
        const savedSpec = writes[index].body.spec;
        assert.equal(savedSpec.result.presentation.outputMode, mode, 'Save sends the selected mode');
        assert.equal(Object.hasOwn(savedSpec.result, 'diagrams'), false, 'mode selection must not create a diagram');
        const { authoring: _authoring, ...persisted } = savedSpec;
        assert.deepEqual(persisted, { ...spec, result: { ...spec.result, presentation: { ...spec.result.presentation, outputMode: mode } } });

        await openSection('templates');
        await page.reload();
        await selectTemplate();
        await openSection(otherSection);
        await assertMode(mode, `${otherSection} restores the saved ${mode} choice after reopen`);
        await openSection(section);
        await assertMode(mode, `${section} restores the saved ${mode} choice after reopen`);
      }
    });
  });
}

test('Designer table title autocomplete inserts only declared parameters and saves surrounding text', async () => {
  const spec = {
    version: 1,
    params: { region: { type: 'string' }, service: { type: 'string', description: 'Service name' } },
    steps: [
      { type: 'selectCards', as: 'items', className: 'Item', columns: ['Code'] },
      { type: 'enrichRows', as: 'itemsView', from: 'items', purpose: 'viewComposer', columns: [{ path: 'Code', as: 'Code' }] }
    ],
    result: { tables: [{ name: 'itemsView', columns: ['Code'], title: 'Inventory/{active}' }] }
  };
  await withFullDesigner({ locale: 'ru', section: 'templates', runtimeConfig: defaultRuntimeConfig(), spec }, async (page, writes) => {
    await page.locator('[data-action="select-template"][data-code="existing"]').click();
    await page.locator('a[data-designer-section="final-view"]').click();
    const title = page.getByRole('combobox', { name: 'Заголовок таблицы', exact: true });
    const list = page.locator('#cmdp-view-title-options');
    const options = list.getByRole('option');
    assert.equal(await title.inputValue(), 'Inventory/{active}');
    assert.equal(await title.getAttribute('aria-controls'), 'cmdp-view-title-options');
    assert.equal(await title.getAttribute('aria-autocomplete'), 'list');
    assert.equal(await title.getAttribute('aria-expanded'), 'false');
    await title.focus();
    await title.evaluate((input) => input.setSelectionRange('Inventory'.length, 'Inventory'.length));
    await title.pressSequentially(' ${');
    await list.waitFor({ state: 'visible' });
    const box = await list.boundingBox();
    assert.ok(box?.width > 40 && box?.height > 20);
    assert.equal(await title.getAttribute('aria-expanded'), 'true');
    assert.deepEqual(await options.evaluateAll((items) => items.map((item) => item.getAttribute('data-diagram-import-label-option'))), ['param.region', 'param.service']);
    assert.match(await options.nth(1).innerText(), /Service name/);
    await title.press('ArrowDown');
    assert.equal(await title.getAttribute('aria-activedescendant'), await options.nth(1).getAttribute('id'));
    assert.equal(await options.nth(1).getAttribute('aria-selected'), 'true');
    await title.press('Enter');
    assert.equal(await title.inputValue(), 'Inventory ${param.service}/{active}');
    assert.equal(await title.getAttribute('aria-expanded'), 'false');
    assert.equal(await title.getAttribute('aria-activedescendant'), null);

    await title.press('End');
    await title.pressSequentially(' ${Code');
    await list.waitFor({ state: 'visible' });
    assert.equal(await options.count(), 0);
    await title.press('Escape');
    assert.equal(await list.isVisible(), false);
    assert.equal(await title.inputValue(), 'Inventory ${param.service}/{active} ${Code');

    await title.fill('Inventory ${pa} / active');
    await title.evaluate((input) => input.setSelectionRange('Inventory ${pa'.length, 'Inventory ${pa'.length));
    await title.pressSequentially('ram.r');
    const region = options.filter({ hasText: '${param.region}' });
    await region.waitFor({ state: 'visible' });
    const regionBox = await region.boundingBox();
    assert.ok(regionBox?.width > 40 && regionBox?.height > 20);
    assert.equal(await options.count(), 1);
    await region.click();
    assert.equal(await title.evaluate((input) => input === document.activeElement), true);
    const expected = 'Inventory ${param.region} / active';
    assert.equal(await title.inputValue(), expected);

    assert.equal(await page.locator('.designer-actionbar [data-action="apply-view-composer"]').count(), 0);
    assert.deepEqual(writes, [], 'editing the title only changes the local draft');
    await Promise.all([
      page.waitForResponse((response) => response.request().method() === 'PUT' && new URL(response.url()).pathname.endsWith('/templates/existing')),
      page.locator('.designer-actionbar [data-action="save-template"]').click()
    ]);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].body.spec.result.tables[0].title, expected);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(new URL('templates?lang=ru', page.url()).href);
    await page.locator('[data-action="select-template"][data-code="existing"]').click();
    await page.locator('a[data-designer-section="final-view"]').click();
    assert.equal(await title.inputValue(), expected);
    assert.equal(await list.isVisible(), false);
    await title.press('End');
    await title.pressSequentially(' ${');
    await options.first().waitFor({ state: 'visible' });
    const mobileBox = await list.boundingBox();
    const inputBox = await title.boundingBox();
    assert.ok(mobileBox?.width > 40 && mobileBox.x >= 0 && mobileBox.x + mobileBox.width <= 390);
    assert.ok(mobileBox.y >= inputBox.y + inputBox.height, 'suggestions must not cover the input');
  });
});

test('Designer output mode preserves saved diagrams and unsaved editor fields', async () => {
  const diagrams = [
    { id: 'inventory', name: 'inventory', title: 'Saved inventory diagram', type: 'topology',
      source: { nodes: 'items' }, fields: { nodeId: 'Code', nodeLabel: 'Description' },
      layout: { type: 'layered' }, maxNodes: 140, metadata: { embedInSvg: false, maxBytes: 90000 } },
    { id: 'secondary', name: 'secondary', title: 'Secondary diagram', type: 'topology', nodes: [] }
  ];
  const spec = {
    version: 1,
    steps: [{ type: 'selectCards', as: 'items', className: 'Item', columns: ['Code', 'Description'] }],
    result: { tables: [{ name: 'items', title: 'Saved inventory table', columns: ['Code', 'Description'] }], diagrams,
      presentation: { outputMode: 'both' } }
  };
  await withFullDesigner({ locale: 'en', section: 'templates', runtimeConfig: defaultRuntimeConfig(), spec }, async (page, writes) => {
    const open = (section) => page.locator(`a[data-designer-section="${section}"]`).click();
    const control = page.getByRole('radiogroup', { name: 'Runtime output' });
    const choose = async (mode) => {
      await control.locator(`label:has(input[value="${mode}"])`).click();
      assert.equal(await control.locator('input:checked').inputValue(), mode);
    };
    const diagramTitle = page.locator('#cmdp-diagram-title');
    const tableTitle = page.locator('[data-visualization-field="title"]');
    await page.locator('[data-action="select-template"][data-code="existing"]').click();
    await open('diagram');
    assert.equal(await diagramTitle.inputValue(), diagrams[0].title);
    await choose('diagrams');
    assert.deepEqual(writes, []);
    await page.locator('[data-action="save-template"]').click();
    await page.locator('.notice.ok').getByText('Saved.', { exact: true }).waitFor();
    assert.equal(writes.length, 1);
    assert.equal(writes[0].body.spec.result.presentation.outputMode, 'diagrams');
    assert.deepEqual(writes[0].body.spec.result.diagrams, diagrams, 'mode-only Save keeps both ordinary diagrams unchanged');

    await open('visualization');
    await choose('both');
    await tableTitle.fill('Unsaved inventory table');
    await choose('diagrams');
    assert.equal(await tableTitle.isVisible(), false);
    await choose('both');
    assert.equal(await tableTitle.inputValue(), 'Unsaved inventory table');

    await open('diagram');
    await diagramTitle.fill('Unsaved inventory diagram');
    await choose('tables');
    assert.equal(await diagramTitle.inputValue(), 'Unsaved inventory diagram');
    await open('visualization');
    assert.equal(await tableTitle.inputValue(), 'Unsaved inventory table', 'table edit survives a section redraw');
    await open('diagram');
    assert.equal(await diagramTitle.inputValue(), 'Unsaved inventory diagram', 'diagram edit survives a section redraw in tables mode');
    assert.equal(writes.length, 1, 'draft field and mode changes do not write');
  });
});

test('Designer saves general settings without submitting an unchanged above-ceiling row limit', async () => {
  const shell = renderDynamicPagesShell({ mode: 'designer', session: {} });
  const ceiling = JSON.parse(shell.match(/window\.CMDP_BOOT=(.*?);<\/script>/)[1]).reportExecutionCaps.maxRowsMax;
  for (const locale of ['ru', 'en']) {
    await withFullDesigner({ locale, section: 'general-settings',
      runtimeConfig: { executionLimits: { ...defaultRuntimeConfig().executionLimits,
        maxRowsMax: ceiling + 200, maxSelectionScanRowsDefault: ceiling + 500, maxPagedRows: ceiling + 500 },
        runtimeCache: { refreshCooldownSec: 180 } } },
    async (page, writes) => {
      const general = page.locator('#cmdp-general-settings');
      const warning = general.getByRole('status');
      await warning.waitFor();
      assert.ok((await warning.boundingBox()).height > 0);
      assert.match(await warning.innerText(), new RegExp(String(ceiling + 200)));
      assert.match(await warning.innerText(), new RegExp(String(ceiling)));
      assert.match(await warning.innerText(), locale === 'ru' ? /Лимиты выполнения → Переход на постраничный вывод/ : /Execution limits → Switch to pagination/);
      await general.locator('#cmdp-runtime-refresh-cooldown-sec').fill('240');
      await page.locator('[data-action="save-general-settings"]').click();
      await page.locator('.notice.ok').filter({ hasText: locale === 'ru' ? 'Настройки сохранены' : 'Config saved' }).waitFor();
      assert.deepEqual(writes, [{ scope: 'general', body: { runtimeConfig: { runtimeCache: { refreshCooldownSec: 240 } } } }]);
      await page.locator('a[data-designer-section="settings"]').click();
      const maximum = page.locator('#cmdp-runtime-max-rows-max');
      assert.equal(await maximum.inputValue(), String(ceiling + 200));
      await page.locator('[data-action="save-config"]').click();
      await page.getByRole('alert').filter({ hasText: String(ceiling) }).waitFor();
      assert.equal(writes.length, 1);
      await maximum.fill(String(ceiling));
      await page.locator('[data-action="save-config"]').click();
      await page.locator('.notice.ok').filter({ hasText: locale === 'ru' ? 'Настройки сохранены' : 'Config saved' }).waitFor();
      assert.equal(writes[1].body.runtimeConfig.executionLimits.maxRowsMax, ceiling);
      assert.equal(writes[1].scope, 'execution');
      assert.deepEqual(Object.keys(writes[1].body.runtimeConfig), ['executionLimits']);
    });
  }
});

for (const locale of ['ru', 'en']) {
  test(`Designer saves global prompts while collapsed in ${locale}`, async () => {
    const ru = locale === 'ru';
    const viewport = ru ? { width: 390, height: 844 } : { width: 1280, height: 900 };
    await withFullDesigner({ locale, viewport, section: 'assistant-settings', runtimeConfig: defaultRuntimeConfig() },
      async (page, writes) => {
        const prompts = page.locator('#cmdp-global-prompts');
        const summary = prompts.locator('summary');
        const system = prompts.locator('#cmdp-assistant-system-prompt');
        await summary.waitFor();
        assert.equal(await summary.innerText(), ru ? 'Глобальные системные промпты' : 'Global system prompts');
        assert.equal(await prompts.locator('textarea').count(), 8);
        assert.equal(await prompts.locator('textarea:visible').count(), 0);
        assert.ok(await page.locator('#cmdp-assistant-llm-model').isVisible());
        assert.ok(await page.locator('#cmdp-assistant-mcp-tools').isVisible());
        await summary.press('Enter');
        await prompts.locator('summary[aria-expanded="true"]').waitFor();
        assert.equal(await prompts.locator('textarea:visible').count(), 8);
        const draft = 'Test prompt\nSecond line';
        await system.fill(draft);
        await summary.click();
        await prompts.locator('summary[aria-expanded="false"]').waitFor();
        assert.equal(await system.isVisible(), false);
        assert.equal(writes.length, 0);
        await page.locator('[data-action="save-assistant-settings"]').click();
        await page.locator('.notice.ok').filter({ hasText: ru ? 'Настройки сохранены' : 'Config saved' }).waitFor();
        assert.equal(writes.length, 1);
        assert.equal(writes[0].scope, 'assistant');
        assert.equal(writes[0].body.runtimeConfig.assistant.prompt.system, draft);
        await page.reload();
        await summary.waitFor();
        assert.equal(await system.isVisible(), false);
        await summary.click();
        assert.equal(await system.inputValue(), draft);
      });
  });

  test(`Designer MCP settings preserve bytes and milliseconds on save in ${locale}`, async () => {
    const ru = locale === 'ru';
    const viewport = ru ? { width: 390, height: 844 } : { width: 1280, height: 900 };
    const runtimeConfig = defaultRuntimeConfig();
    const originalMcp = { enabled: true, allowedTools: ['cmdbuild_class_fields'], maxContextBytes: 65537, timeoutMs: 12501 };
    runtimeConfig.assistant.mcp = { ...originalMcp, maxClasses: 12, maxDomains: 4, maxRelationDomains: 2, maxCandidateClasses: 1 };
    let rejectNextSave = false;
    await withFullDesigner({ locale, viewport, section: 'assistant-settings', root: 'Root_MCP', runtimeConfig,
      configResponse() {
        if (!rejectNextSave) return;
        rejectNextSave = false;
        return { status: 422, json: { success: false, code: 'runtime_config_invalid', errors: [
          { path: '$.runtimeConfig.assistant.mcp.maxContextBytes', min: 1024, max: 64001 }
        ] } };
      }
    }, async (page, writes) => {
      const panel = page.locator('#cmdp-assistant-settings');
      const context = panel.getByLabel(ru ? 'Максимальный размер контекста, КБ' : 'Maximum context size, KB', { exact: true });
      const timeout = panel.getByLabel(ru ? 'Время ожидания MCP и LLM, с' : 'MCP and LLM timeout, s', { exact: true });
      const enabled = panel.locator('#cmdp-assistant-mcp-enabled');
      const tools = panel.locator('#cmdp-assistant-mcp-tools');
      const save = page.locator('[data-action="save-assistant-settings"]');
      const visible = async (locator) => {
        await locator.scrollIntoViewIfNeeded();
        const box = await locator.boundingBox();
        assert.ok(await locator.isVisible() && box && box.width > 100 && box.height > 0 && box.x >= 0 && box.x + box.width <= viewport.width + 1);
      };
      await context.waitFor();
      assert.deepEqual(await panel.locator('input[id^="cmdp-assistant-mcp-"]').evaluateAll((fields) => fields.map((field) => field.id)), [
        'cmdp-assistant-mcp-enabled', 'cmdp-assistant-mcp-tools', 'cmdp-assistant-mcp-max-context-kb', 'cmdp-assistant-mcp-timeout-sec'
      ]);
      assert.equal(await enabled.isChecked(), true);
      assert.equal(await tools.inputValue(), originalMcp.allowedTools[0]);
      for (const [input, value, units] of [
        [context, '65.537', ru ? '1 КБ = 1000 байт' : '1 KB = 1000 bytes'],
        [timeout, '12.501', ru ? '1 с = 1000 мс' : '1 s = 1000 ms']
      ]) {
        await visible(input);
        assert.equal(await input.inputValue(), value);
        assert.equal(await input.getAttribute('inputmode'), 'decimal');
        const help = input.locator('..').getByRole('button');
        await help.focus();
        const tooltip = panel.locator('#' + await input.getAttribute('aria-describedby'));
        await tooltip.waitFor();
        await visible(tooltip);
        assert.ok((await tooltip.innerText()).includes(units));
        if (input === timeout) assert.match(await tooltip.innerText(), ru ? /Максимум на сервере: 300 с/ : /Server maximum: 300 s/);
        await help.press('Escape');
        await tooltip.waitFor({ state: 'hidden' });
      }
      const invalid = async (input, value, match) => {
        await input.fill(value);
        await save.click();
        await page.getByRole('alert').filter({ hasText: match }).waitFor();
        assert.equal(await input.inputValue(), value);
        assert.equal(writes.length, 0);
      };
      await invalid(context, '1.023', ru ? /Максимальный размер контекста.*1\.024/ : /Maximum context size.*1\.024/);
      await invalid(context, '1048.577', ru ? /до 1048\.576/ : /to 1048\.576/);
      await invalid(context, '12.0001', ru ? /трёх знаков/ : /three decimal places/);
      await context.fill('65.537');
      await invalid(timeout, '0,999', ru ? /Время ожидания MCP и LLM.*от 1/ : /MCP and LLM timeout.*from 1/);
      await invalid(timeout, '300.001', ru ? /до 300/ : /to 300/);
      await invalid(timeout, '1e3', ru ? /трёх знаков/ : /three decimal places/);
      await timeout.fill('12.501');
      const submit = async (expected) => {
        await Promise.all([page.waitForResponse((response) => response.request().method() === 'PUT' && response.ok()), save.click()]);
        await page.locator('.notice.ok').getByText(ru ? 'Настройки сохранены.' : 'Config saved.', { exact: true }).waitFor();
        assert.equal(writes.at(-1).scope, 'assistant');
        assert.equal(writes.at(-1).root, 'Root_MCP');
        assert.deepEqual(writes.at(-1).body.runtimeConfig.assistant.mcp, expected);
      };
      await submit(originalMcp);
      rejectNextSave = true;
      await context.fill('64,002');
      await save.click();
      await page.getByRole('alert').filter({ hasText: ru ? /Максимальный размер контекста.*64\.001/ : /Maximum context size.*64\.001/ }).waitFor();
      assert.equal(await context.inputValue(), '64,002');
      assert.equal(writes.at(-1).body.runtimeConfig.assistant.mcp.maxContextBytes, 64002);
      await enabled.uncheck();
      await tools.fill('cmdbuild_model_summary, cmdbuild_relation_hints');
      await context.fill('1,025');
      const savedSeconds = ru ? '300' : '120.007';
      await timeout.fill(savedSeconds);
      await submit({ enabled: false, allowedTools: ['cmdbuild_model_summary', 'cmdbuild_relation_hints'], maxContextBytes: 1025, timeoutMs: ru ? 300000 : 120007 });
      assert.equal(writes.length, 3);
      await page.reload();
      await visible(context);
      assert.equal(await context.inputValue(), '1.025');
      assert.equal(await timeout.inputValue(), savedSeconds);
      assert.equal(await enabled.isChecked(), false);
      assert.equal(await tools.inputValue(), 'cmdbuild_model_summary, cmdbuild_relation_hints');
    });
  });
}

test('Designer MCP manual catalog sync requests fresh data and Assistant shows only current catalog counts', async () => {
  const root = 'Root_MCP';
  await withFullDesigner({ locale: 'en', section: 'templates', root, runtimeConfig: defaultRuntimeConfig() }, async (page, writes) => {
    const api = '**/cmdbuild/custom-api/';
    const catalogRequests = [];
    await page.route(api + 'model/catalog?*', async (route) => {
      catalogRequests.push(Object.fromEntries(new URL(route.request().url()).searchParams));
      await route.fulfill({ json: { success: true, catalog: { classes: [], domains: [], limits: { includeAttributes: true } } } });
    });
    await page.locator('[data-action="new-template"]').waitFor();
    await page.locator('[data-action="sync-catalog"]').click();
    await page.getByText('catalog ready', { exact: true }).waitFor();
    assert.deepEqual(catalogRequests, [{ includeAttributes: 'true', root, refreshCatalog: '1' }]);

    const catalog = { classes: 721, domains: 86, matchedClasses: 45, selectedClasses: 13, selectedDomains: 0,
      source: 'redis', elapsedMs: 37, contextBytes: 11009, maxContextBytes: 12001, unexpected: 'UNRENDERED' };
    let outcome = 'ready';
    await page.route(api + 'assistant/object-flow/semantic-plan?*', async (route) => {
      const { stage, resumeId } = route.request().postDataJSON();
      if (outcome === 'limit') return route.fulfill({ status: 422, json: {
        success: false, code: 'assistant_semantic_plan_invalid', errors: [],
        diagnostics: { mcp: { catalog: { ...catalog, source: 'cmdbuild', selectedDomains: 5 } } },
        feedback: { code: 'semanticPlanContextIncomplete', params: {
          reason: 'maxContextBytes', settingPath: 'assistant.mcp.maxContextBytes', blockName: 'Network',
          classNames: ['Network'], requiredCount: 23, requiredBytes: 12002, effectiveLimit: 12001
        } }
      } });
      if (stage === 'context') return route.fulfill({ status: 202, json: {
        success: true, checkpoint: { resumeId, stage: 'mcpContextReady' },
        diagnostics: outcome === 'ready' ? { mcp: { catalog } } : {}
      } });
      await route.fulfill({ json: { success: true, semanticPlan: { version: 1, blocks: [] } } });
    });
    await page.locator('[data-action="new-template"]').click();
    await page.locator('[data-designer-section="assistant"]').click();
    if (!await page.locator('[data-assistant-flow-block]').count()) await page.locator('[data-action="assistant-flow-block-add"]').click();
    await page.locator('#assistant-flow-0-name').fill('Network');
    await page.locator('#assistant-flow-0-description').fill('Network cards');
    const prepare = page.locator('[data-action="assistant-flow-prepare"]');
    const report = page.locator('[data-assistant-mcp-catalog]');
    const plan = page.locator('[data-assistant-flow-semantic-plan]');
    assert.equal(await report.count(), 0);
    await prepare.click();
    await plan.waitFor();
    const box = await report.boundingBox();
    assert.ok(await report.isVisible() && box && box.width > 100 && box.height > 20);
    assert.match(await report.innerText(), /Classes: 721.*Domains: 86.*Matching classes: 45.*Selected classes: 13.*Selected domains: 0/);
    assert.match(await report.innerText(), /Source: Redis.*37 ms.*11\.009 of 12\.001 KB/);
    assert.doesNotMatch(await report.innerText(), /UNRENDERED/);
    await page.locator('#assistant-flow-0-description').fill('Active Network cards');
    assert.equal(await report.count(), 0, 'editing the request must clear old catalog counts immediately');
    outcome = 'limit';
    await prepare.click();
    const rejected = page.locator('[data-assistant-flow-rejected]');
    await rejected.waitFor();
    assert.match(await rejected.innerText(), /Required: 12\.002 KB.*Limit: 12\.001 KB/);
    assert.match(await rejected.innerText(), /Maximum context size, KB/);
    await page.locator('#cmdp-language').selectOption('ru');
    assert.match(await report.innerText(), /Выбрано доменов: 5/);
    assert.match(await report.innerText(), /Источник: CMDBuild.*11\.009 из 12\.001 КБ/);
    assert.match(await rejected.innerText(), /Требуется: 12\.002 КБ.*Лимит: 12\.001 КБ/);
    assert.match(await rejected.innerText(), /Максимальный размер контекста, КБ/);
    await page.locator('[data-designer-section="assistant-settings"]').click();
    assert.ok(await report.isVisible());
    assert.equal(await report.locator('input').count(), 0);
    await page.locator('[data-designer-section="assistant"]').click();
    outcome = 'no-catalog';
    await prepare.click();
    await plan.waitFor();
    assert.equal(await report.count(), 0);
    assert.deepEqual(writes, []);
  });
});

async function answerCacheDialog(page, button, accept) {
  const [message] = await Promise.all([page.waitForEvent('dialog').then(async (dialog) => {
    if (accept) await dialog.accept();
    else await dialog.dismiss();
    return dialog.message();
  }), button.click()]);
  return message;
}

for (const locale of ['ru', 'en']) {
  test('Designer cache limits are global, scoped and independent of execution drafts: ' + locale, async () => {
    const ru = locale === 'ru';
    const viewport = { width: ru ? 390 : 1280, height: 900 };
    await withFullDesigner({ locale, viewport, section: 'general-settings', root: 'Root_NoLocalPolicy',
      configActive: false, runtimeConfig: defaultRuntimeConfig(),
      cacheResponse: ({ method, body }) => method === 'PUT' ? { json: cachePolicyReply(body.runtimeConfig.cacheLimits, 'cache-2') } : null
    }, async (page, writes, calls) => {
      const open = (name) => page.locator('a[data-designer-section="' + name + '"]').click();
      const panel = page.locator('#cmdp-cache-policy');
      const source = panel.locator('#cmdp-cache-max-source-mib');
      const entries = panel.locator('#cmdp-cache-max-entries');
      const advanced = panel.locator('summary');
      const timeout = page.locator('#cmdp-report-timeout');
      const save = panel.getByRole('button', { name: ru ? 'Сохранить настройки кэширования' : 'Save cache settings' });
      await page.locator('#cmdp-general-settings').waitFor();
      assert.deepEqual(calls, []);
      await open('settings');
      await source.waitFor();
      assert.deepEqual(calls.map(({ method, query }) => ({ method, query })), [{ method: 'GET', query: { configScope: 'cache' } }]);
      assert.match(await panel.innerText(), ru ? /для всех корней/ : /all roots/);
      assert.equal(await panel.locator('input:visible').count(), 2);
      assert.equal(await save.isDisabled(), true);
      await advanced.click();
      await panel.locator('summary[aria-expanded="true"]').waitFor();
      assert.equal(await panel.locator('input:visible').count(), 5);
      assert.deepEqual(await panel.locator('input').evaluateAll((nodes) => nodes.map((node) =>
        [Number(node.min), Number(node.max), Number(node.value)])), Object.entries(CACHE_LIMIT_RANGES)
        .map(([key, range]) => [...range, REPORT_CACHE_LIMITS[key]]));
      const help = panel.locator('.field-help-button');
      assert.equal(await help.count(), 5);
      for (const button of await help.all()) {
        await button.scrollIntoViewIfNeeded();
        await button.focus();
        const tooltip = page.locator('#' + await button.getAttribute('aria-describedby'));
        await tooltip.waitFor();
        const bounds = await tooltip.boundingBox();
        assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= viewport.width);
        assert.match(await tooltip.innerText(), ru ? /[а-яё]/i : /[a-z]/i);
        await button.press('Escape');
        await tooltip.waitFor({ state: 'hidden' });
      }
      await timeout.fill('43');
      await entries.fill('49999');
      await page.locator('[data-action="save-config"]').click();
      await page.locator('#cmdp-designer-current-notice .notice.ok').waitFor();
      assert.equal(await entries.inputValue(), '49999');
      assert.deepEqual(Object.keys(writes[0].body.runtimeConfig), ['executionLimits']);
      assert.equal(writes[0].scope, 'execution');
      assert.equal(calls.length, 1);
      await timeout.fill('44');
      const warning = await answerCacheDialog(page, save, false);
      assert.match(warning, ru ? /для всех корней/ : /all roots/);
      assert.match(warning, /50000.*49999/);
      assert.equal(calls.length, 1);
      await answerCacheDialog(page, save, true);
      await panel.locator('.notice.ok').waitFor();
      assert.deepEqual(calls[1], { method: 'PUT', query: { configScope: 'cache' },
        body: { revision: 'cache-1', runtimeConfig: { cacheLimits: { ...REPORT_CACHE_LIMITS, maxEntries: 49999 } } } });
      assert.equal(await timeout.inputValue(), '44');
      assert.equal(await save.isDisabled(), true);
      await source.fill('300');
      await save.click();
      await panel.locator('.notice.ok').waitFor();
      assert.equal(calls[2].body.revision, 'cache-2');
      assert.equal(calls[2].body.runtimeConfig.cacheLimits.maxEntries, 49999);
      assert.equal(await panel.evaluate((node) => node.scrollWidth <= node.clientWidth), true);
    });
  });

  test('Designer cache diagnostics show actual usage, thresholds and unavailable stats: ' + locale, async () => {
    const ru = locale === 'ru';
    const limits = { ...REPORT_CACHE_LIMITS, maxSourceMiB: 100, maxEntries: 200 };
    let stats = { bytes: 80 * 1024 * 1024, entries: 159, versions: 380, hits: 21, misses: 4, resultHits: 13,
      resultMisses: 7, evictions: 12, writeFailures: 3 };
    await withFullDesigner({ locale, section: 'diagnostics', viewport: { width: ru ? 390 : 1280, height: 860 },
      runtimeConfig: defaultRuntimeConfig(), cacheResponse: () => ({ json: cachePolicyReply(limits, 'current', stats) })
    }, async (page, writes, calls) => {
      const panel = page.locator('#cmdp-diagnostics #cmdp-cache-policy');
      const usage = (key) => panel.locator('[data-cache-usage="' + key + '"]');
      await usage('bytes').waitFor();
      assert.match(await usage('bytes').innerText(), /80 \/ 100 \(80%\)/);
      assert.match(await usage('bytes').locator('.notice.warning').innerText(), /80%/);
      assert.equal(await usage('entries').locator('.notice').count(), 0);
      assert.match(await usage('versions').innerText(), /380 \/ 400 \(95%\)/);
      assert.match(await usage('versions').locator('.notice.error').innerText(), /95%/);
      const text = await panel.innerText();
      assert.match(text, ru ? /Попадания: 21. Промахи: 4/ : /Hits: 21. Misses: 4/);
      assert.match(text, ru ? /Попадания: 13. Промахи: 7/ : /Hits: 13. Misses: 7/);
      assert.match(text, ru ? /Вытеснения\s+12/ : /Evictions\s+12/);
      assert.match(text, ru ? /Отказы записи\s+3/ : /Failed writes\s+3/);
      assert.match(text, ru ? /Статистика за последние 60 минут недоступна/ : /Statistics for the last 60 minutes are unavailable/);
      assert.equal(await panel.locator('[data-cache-period="hour"]').count(), 0);
      assert.equal(await panel.evaluate((node) => node.scrollWidth <= node.clientWidth), true);
      stats = { ...stats, bytes: 512 };
      await panel.locator('[data-action="reload-cache-settings"]').click();
      await usage('bytes').getByText(ru ? 'Занято байт: 512' : 'Bytes used: 512').waitFor();
      assert.equal(await usage('bytes').locator('.notice').count(), 0);
      stats = null;
      await panel.locator('[data-action="reload-cache-settings"]').click();
      await panel.getByText(ru ? 'Статистика кэша недоступна.' : 'Cache statistics are unavailable.').waitFor();
      assert.equal(await panel.locator('progress').count(), 0);
      assert.deepEqual(calls.map(({ method }) => method), ['GET', 'GET', 'GET']);
      assert.deepEqual(writes, []);
    });
  });

  test('Designer cache diagnostics separate hourly counters and sort only the top 20 templates: ' + locale, async () => {
    const ru = locale === 'ru';
    const viewport = { width: ru ? 390 : 1280, height: 860 };
    const templates = Array.from({ length: 21 }, (_, index) => ({
      root: 'Root_A', templateCode: 'Report_' + index, runs: 3, hits: 2, misses: 1,
      bytes: (index + 1) * 1024, writeFailures: index === 0 ? 12 : index === 1 ? 10 : 0
    }));
    templates[20] = { ...templates[20], root: 'Root_<b>test</b>', templateCode: 'Large_<b>report</b>',
      runs: 6, bytes: 1.5 * 1024 * 1024, writeFailures: 2 };
    const stats = { bytes: 512, entries: 100, versions: 110, hits: 60, misses: 20, resultHits: 90,
      resultMisses: 10, evictions: 20, writeFailures: 40, hour: {
        minutes: 60, hits: 0, misses: 5, resultHits: 42, resultMisses: 21, evictions: 4, expired: 5,
        removals: 6, rebuilds: 3, writeFailures: 24, templates, failures: {
          capacity_entries: 1, capacity_bytes: 2, entry_too_large: 1, version_capacity: 1, version_unconfirmed: 1,
          source_reference_limit: 1, result_too_large: 1, redis_unavailable: 12, expired: 1, unavailable: 1, policy_changed: 1, other: 1
        }
      } };
    await withFullDesigner({ locale, viewport, section: 'diagnostics', runtimeConfig: defaultRuntimeConfig(),
      cacheResponse: () => ({ json: cachePolicyReply(REPORT_CACHE_LIMITS, 'current', stats) })
    }, async (page, writes, calls) => {
      const panel = page.locator('#cmdp-diagnostics #cmdp-cache-policy');
      const table = panel.locator('#cmdp-cache-templates');
      const rows = table.locator('tbody tr');
      const failures = table.getByRole('button', { name: ru ? 'Отказы записи' : 'Failed writes', exact: true });
      const volume = table.getByRole('button', { name: ru ? 'Объём' : 'Size', exact: true });
      const order = () => rows.locator('strong').allTextContents();
      const rates = (period) => panel.locator('[data-cache-period="' + period + '"] strong').allTextContents();
      const rate = ru ? 'Доля попаданий: ' : 'Hit rate: ';
      await table.waitFor();
      assert.deepEqual(await rates('total'), [rate + '75%', rate + '90%', '20', '40']);
      assert.deepEqual(await rates('hour'), [rate + '0%', rate + (ru ? '66,67%' : '66.67%'), '4', '24']);
      const text = await panel.innerText();
      assert.match(text, ru ? /Последние 60 минут/ : /Last 60 minutes/);
      assert.match(text, /LRU\s+4|LRU evictions\s+4/);
      assert.match(text, /TTL\s+5|TTL expirations\s+5/);
      assert.match(text, ru ? /Прочие вытеснения по квотам\s+6/ : /Other quota evictions\s+6/);
      assert.match(text, ru ? /Пересборки\s+3/ : /Rebuilds\s+3/);
      assert.match(text, ru ? /Redis недоступен\s+12/ : /Redis unavailable\s+12/);
      assert.match(text, ru ? /Настройки кэша изменились во время выполнения отчёта\s+1/ :
        /Cache settings changed while the report was running\s+1/);
      assert.match(text, ru ? /Лимит объёма кэша\s+2/ : /Cache size limit\s+2/);
      assert.doesNotMatch(text, /cacheFailure_|cacheUsage|NaN|undefined/);
      assert.equal(await table.locator('b').count(), 0);
      assert.equal(await rows.first().locator('td .muted').innerText(), templates[20].root);
      assert.deepEqual((await rows.first().locator('td').allTextContents()).slice(1), [ru ? '1,5 МиБ' : '1.5 MiB', '2', '6', '2', '1']);
      assert.equal(await table.locator('thead th').nth(3).textContent(), ru ? 'Обращения' : 'Requests');
      const top = templates.slice(1).reverse().map((row) => row.templateCode);
      assert.deepEqual(await order(), top);
      assert.equal(await table.locator('th[aria-sort="descending"] button').getAttribute('data-column'), 'bytes');
      await failures.scrollIntoViewIfNeeded();
      const box = await failures.boundingBox();
      assert.ok(box.width >= 44 && box.height >= (ru ? 44 : 12) && box.x >= 0 && box.x + box.width <= viewport.width);
      assert.equal(await panel.evaluate((node) => node.scrollWidth <= node.clientWidth), true);
      await failures.click();
      assert.deepEqual((await order()).slice(0, 2), ['Report_1', templates[20].templateCode]);
      assert.equal(await table.locator('th[aria-sort="descending"] button').getAttribute('data-column'), 'writeFailures');
      assert.ok(await failures.evaluate((node) => document.activeElement === node));
      await page.keyboard.press('Enter');
      assert.equal(await table.locator('th[aria-sort="ascending"] button').getAttribute('data-column'), 'writeFailures');
      assert.equal((await order()).at(-1), 'Report_1');
      await volume.click();
      assert.deepEqual(await order(), top);
      await volume.click();
      assert.deepEqual(await order(), top.toReversed());
      assert.equal(calls.length, 1);

      Object.assign(stats, { hits: 0, misses: 0, resultHits: 0, resultMisses: 0 });
      stats.hour = { minutes: 60, hits: 0, misses: 0, resultHits: 0, resultMisses: 0, evictions: 0,
        expired: 0, removals: 0, rebuilds: 0, writeFailures: 0, failures: {}, templates: [] };
      await panel.locator('[data-action="reload-cache-settings"]').click();
      await panel.getByText(ru ? 'Обращений за результатами шаблонов нет.' : 'No requests for template results.').waitFor();
      assert.equal(await table.count(), 0);
      assert.deepEqual((await rates('hour')).slice(0, 2), [rate + '\u2014', rate + '\u2014']);
      assert.deepEqual((await rates('total')).slice(0, 2), [rate + '\u2014', rate + '\u2014']);
      assert.match(await panel.innerText(), ru ? /Отказов записи нет/ : /No failed writes/);
      assert.deepEqual(calls.map(({ method }) => method), ['GET', 'GET']);
      assert.deepEqual(writes, []);
    });
  });
}

test('Designer cache editor validates integer limits and preserves a conflicting draft until an explicit reload', async () => {
  let response = 422;
  let revision = 'initial';
  await withFullDesigner({ locale: 'ru', section: 'settings', runtimeConfig: defaultRuntimeConfig(),
    cacheResponse({ method }) {
      if (method === 'PUT') return { status: response, json: { success: false, message: 'Internal server detail' } };
      const maxEntries = revision === 'initial' ? 50000 : 40000;
      return { json: cachePolicyReply({ ...REPORT_CACHE_LIMITS, maxEntries }, revision) };
    }
  }, async (page, writes, calls) => {
    const panel = page.locator('#cmdp-cache-policy');
    const size = panel.locator('#cmdp-cache-max-source-mib');
    const entry = panel.locator('#cmdp-cache-max-entry-mib');
    const entries = panel.locator('#cmdp-cache-max-entries');
    const save = panel.locator('[data-action="save-cache-settings"]');
    const reload = panel.locator('[data-action="reload-cache-settings"]');
    const error = panel.getByRole('alert');
    for (const invalid of ['15', '4097', '16.5', '']) {
      await size.fill(invalid);
      await save.click();
      assert.match(await error.innerText(), /целое число от 16 до 4096/);
    }
    await size.fill('32');
    await panel.locator('summary').click();
    await entry.fill('33');
    await panel.locator('summary').click();
    await save.click();
    assert.match(await error.innerText(), /не может превышать.*32 МиБ/);
    assert.ok(await entry.isVisible());
    assert.equal(await entry.getAttribute('aria-invalid'), 'true');
    assert.equal(await entry.getAttribute('aria-errormessage'), await error.getAttribute('id'));
    assert.deepEqual(writes, []);
    await entry.fill('32');
    assert.equal(await entry.getAttribute('aria-invalid'), null);
    await size.fill('256');
    await save.click();
    assert.match(await error.innerText(), /квоты/);
    assert.equal(await entry.inputValue(), '32');
    assert.ok(await save.isEnabled());
    response = 409;
    revision = 'new';
    await entries.fill('51000');
    await page.locator('[data-designer-section="diagnostics"]').click();
    await panel.getByText('Статистика кэша недоступна.').waitFor();
    await page.locator('[data-designer-section="settings"]').click();
    assert.equal(await entries.inputValue(), '51000');
    await save.click();
    assert.match(await error.innerText(), /загрузите актуальные лимиты/);
    assert.doesNotMatch(await panel.innerText(), /Internal server detail/);
    assert.equal(await entries.inputValue(), '51000');
    assert.equal(await save.isDisabled(), true);
    assert.deepEqual(writes.map(({ body }) => body.revision), ['initial', 'initial']);
    await answerCacheDialog(page, reload, false);
    assert.equal(await entries.inputValue(), '51000');
    await answerCacheDialog(page, reload, true);
    await panel.locator('#cmdp-cache-max-entries[value="40000"]').waitFor();
    assert.equal(await save.isDisabled(), true);
    assert.deepEqual(calls.map(({ method }) => method), ['GET', 'PUT', 'GET', 'PUT', 'GET']);
  });
});

test('Designer warns about a pending cache mirror and reloads without a second write', async () => {
  let saved = false;
  await withFullDesigner({ locale: 'ru', section: 'settings', runtimeConfig: defaultRuntimeConfig(),
    cacheResponse({ method }) {
      if (method === 'PUT') saved = true;
      return { json: { ...cachePolicyReply({ ...REPORT_CACHE_LIMITS, maxEntries: saved ? 51000 : 50000 },
        saved ? 'next' : 'initial'), ...(method === 'PUT' && { warning: 'cache_policy_sync_pending' }) } };
    }
  }, async (page, writes, calls) => {
    const panel = page.locator('#cmdp-cache-policy');
    await panel.locator('#cmdp-cache-max-entries').fill('51000');
    await panel.locator('[data-action="save-cache-settings"]').click();
    await panel.getByText(/Redis не подтвердил синхронизацию/).waitFor();
    const reload = panel.locator('[data-action="reload-cache-settings"]');
    await reload.click();
    await panel.locator('#cmdp-cache-max-entries[value="51000"]').waitFor();
    await panel.getByText(/Redis не подтвердил синхронизацию/).waitFor({ state: 'hidden' });
    assert.deepEqual(calls.map(({ method }) => method), ['GET', 'PUT', 'GET']);
    assert.equal(writes.length, 1);
  });
});

test('Designer cache load failure stays local and retries without replacing unsaved execution limits', async () => {
  let failed = true;
  await withFullDesigner({ locale: 'en', section: 'settings', runtimeConfig: defaultRuntimeConfig(),
    cacheResponse: () => failed ? { status: 403, json: { success: false } } : null
  }, async (page, writes, calls) => {
    const panel = page.locator('#cmdp-cache-policy');
    const timeout = page.locator('#cmdp-report-timeout');
    await panel.getByText('Could not load the cache settings.').waitFor();
    assert.equal(await panel.locator('input').count(), 0);
    await timeout.fill('46');
    failed = false;
    await panel.locator('[data-action="reload-cache-settings"]').click();
    await panel.locator('#cmdp-cache-max-entries').waitFor();
    assert.equal(await timeout.inputValue(), '46');
    assert.equal(calls.length, 2);
    assert.deepEqual(writes, []);
  });
});

test('Designer cache settings and statistics never load without admin_classes_modify', async () => {
  await withFullDesigner({ locale: 'en', section: 'settings', admin: false, runtimeConfig: defaultRuntimeConfig() },
    async (page, writes, calls) => {
      await page.locator('#cmdp-runtime-settings').waitFor();
      assert.equal(await page.locator('#cmdp-cache-policy').count(), 0);
      await page.locator('[data-designer-section="diagnostics"]').click();
      await page.locator('#cmdp-diagnostics').waitFor();
      assert.equal(await page.locator('#cmdp-cache-policy').count(), 0);
      assert.deepEqual(calls, []);
      assert.deepEqual(writes, []);
    });
});

test('Designer validates and saves only three execution limits without overwriting sibling config', async () => {
  const runtimeConfig = defaultRuntimeConfig();
  const previousLimits = structuredClone(runtimeConfig.executionLimits);
  let rejected = false;
  await withFullDesigner({ locale: 'ru', section: 'settings', root: 'Root_Limits', runtimeConfig,
    viewport: { width: 430, height: 900 },
    configResponse(write, config) {
      if (write.scope === 'assistant') {
        Object.assign(config.runtimeConfig.assistant, write.body.runtimeConfig.assistant);
        return { status: 200, json: { success: true, config } };
      }
      if (write.scope !== 'execution') return;
      if (rejected) {
        Object.assign(config.runtimeConfig.executionLimits, write.body.runtimeConfig.executionLimits,
          { maxPagedRows: 50000, maxRowsDefault: 50000, maxRowsPreviewDefault: 50000, maxRowsDataPreviewDefault: 50000,
            maxSelectionScanRowsMax: 100000 });
        return { status: 200, json: { success: true, config } };
      }
      rejected = true;
      return { status: 422, json: { success: false, code: 'runtime_config_invalid', errors: [
        { path: 'executionLimits.executionTimeoutMs', min: 1000, max: 36500 }
      ] } };
    }
  }, async (page, writes) => {
    const form = page.locator('[data-report-limit-controls]');
    const save = page.locator('[data-action="save-config"]');
    const saveAssistant = page.locator('[data-action="save-assistant-settings"]');
    const saveGeneral = page.locator('[data-action="save-general-settings"]');
    const model = page.locator('#cmdp-assistant-llm-model');
    const cooldown = page.locator('#cmdp-runtime-refresh-cooldown-sec');
    const open = async (section, target) => {
      await page.locator('a[data-designer-section="' + section + '"]').click();
      await target.waitFor();
    };
    await form.waitFor();
    assert.equal(await model.count(), 0);
    assert.equal(await cooldown.count(), 0);
    assert.equal(await saveAssistant.count(), 0);
    assert.equal(await saveGeneral.count(), 0);
    assert.equal(await form.locator('input').count(), 3);
    assert.deepEqual(await form.locator('input').evaluateAll((inputs) => inputs.map((input) => input.value)), ['2000', '10000', '60']);
    const diagnostics = form.locator('[data-report-limit-diagnostics]');
    const resultCap = diagnostics.locator('#cmdp-runtime-max-paged-rows');
    assert.equal(await resultCap.isVisible(), false);
    const help = form.getByRole('button', { name: /Переход на постраничный вывод/ });
    await help.focus();
    const tooltip = form.locator('#cmdp-runtime-max-rows-max-help');
    await tooltip.waitFor();
    assert.match(await tooltip.innerText(), /2000.*3000.*не ограничивает выборку/);
    const box = await tooltip.boundingBox();
    assert.ok(box.width > 0 && box.height > 0 && box.x >= 0 && box.x + box.width <= 430);
    await help.press('Escape');
    await tooltip.waitFor({ state: 'hidden' });
    await diagnostics.locator('summary').click();
    assert.equal(await diagnostics.locator('input').count(), 0);
    assert.deepEqual(await diagnostics.locator('output').evaluateAll((nodes) => nodes.map((node) => node.id)), [
      'cmdp-runtime-max-paged-rows', 'cmdp-runtime-report-page-size', 'cmdp-runtime-max-rest-calls-default',
      'cmdp-runtime-max-relations-per-card-default', 'cmdp-runtime-max-classes-max', 'cmdp-runtime-max-domains-max',
      'cmdp-runtime-max-traversal-depth-default', 'cmdp-runtime-max-traversal-depth-max'
    ]);
    assert.ok((await resultCap.boundingBox()).height > 0);
    assert.match(await resultCap.innerText(), /^10000\b/);
    assert.ok(await form.evaluate((el) => el.scrollWidth <= el.clientWidth), 'execution fields fit the narrow layout');
    assert.match(await page.locator('#cmdp-report-timeout-description').innerText(), /Текущее: .* с · Потолок: /);
    assert.equal(await page.locator('#cmdp-report-timeout').getAttribute('inputmode'), 'decimal');
    const fail = async (id, value, error) => {
      const field = page.locator('#' + id);
      const original = await field.inputValue();
      await field.fill(value);
      await save.click();
      await page.getByRole('alert').filter({ hasText: error }).waitFor();
      assert.equal(await field.inputValue(), value, 'invalid draft is retained');
      await field.fill(original);
      assert.deepEqual(writes, []);
    };
    await fail('cmdp-runtime-max-rows-max', '10001', /Переход на постраничный вывод.*10000/);
    await fail('cmdp-runtime-max-selection-scan-rows-default', '1999', /Переход на постраничный вывод.*Максимум карточек на выборку.*1999/);
    await fail('cmdp-runtime-max-selection-scan-rows-default', '100001', /Максимум карточек на выборку.*100000/);
    await fail('cmdp-report-timeout', '37,5011', /не более трёх знаков/);

    await open('assistant-settings', model);
    assert.equal(await form.count(), 0);
    assert.equal(await cooldown.count(), 0);
    assert.equal(await save.count(), 0);
    await model.fill('unsaved-operator-model');
    await open('general-settings', cooldown);
    assert.equal(await form.count(), 0);
    assert.equal(await model.count(), 0);
    assert.equal(await saveAssistant.count(), 0);
    await cooldown.fill('240');
    await open('settings', form);
    await page.locator('#cmdp-report-timeout').fill('37,501');
    await page.locator('#cmdp-runtime-max-rows-max').fill('10000');
    await save.click();
    await page.getByRole('alert').filter({ hasText: /Время выполнения.*36.5/ }).waitFor();
    assert.equal(await page.locator('#cmdp-report-timeout').inputValue(), '37,501');
    assert.deepEqual(writes[0].body.runtimeConfig.executionLimits, {
      maxRowsMax: 10000, maxSelectionScanRowsDefault: 10000, executionTimeoutMs: 37501
    });

    await page.locator('#cmdp-runtime-max-selection-scan-rows-default').fill('100000');
    await page.locator('#cmdp-report-timeout').fill('36,501');
    await save.click();
    await page.locator('.notice.ok').getByText('Настройки сохранены.', { exact: true }).waitFor();
    assert.deepEqual(writes[1], { scope: 'execution', root: 'Root_Limits', body: { runtimeConfig: { executionLimits: {
      maxRowsMax: 10000, maxSelectionScanRowsDefault: 100000, executionTimeoutMs: 36501
    } } } });
    await diagnostics.locator('summary').click();
    assert.match(await resultCap.innerText(), /^50000\b/);
    assert.equal(await page.locator('#cmdp-report-timeout').inputValue(), '36.501');
    await page.locator('#cmdp-report-timeout').fill('80');
    await open('assistant-settings', model);
    assert.equal(await model.inputValue(), 'unsaved-operator-model');
    await Promise.all([
      page.waitForResponse((response) => response.request().method() === 'PUT' &&
        new URL(response.url()).searchParams.get('scope') === 'assistant'),
      saveAssistant.click()
    ]);
    assert.equal(writes[2].scope, 'assistant');
    assert.equal(writes[2].root, 'Root_Limits');
    assert.deepEqual(Object.keys(writes[2].body), ['runtimeConfig']);
    assert.deepEqual(Object.keys(writes[2].body.runtimeConfig), ['assistant']);
    const assistant = writes[2].body.runtimeConfig.assistant;
    assert.deepEqual(Object.keys(assistant).sort(), ['llm', 'mcp', 'prompt', 'semanticPlan']);
    assert.equal(assistant.llm.model, 'unsaved-operator-model');
    await open('general-settings', cooldown);
    assert.equal(await cooldown.inputValue(), '240');
    await open('settings', form);
    assert.equal(await page.locator('#cmdp-report-timeout').inputValue(), '80');
    assert.match(await page.locator('#cmdp-report-timeout-description').innerText(), /36.501 с/);
    assert.equal(writes.length, 3);
  });
});

test('Designer draft preview delegates the row limit to the server and uses the timeout from its root', async () => {
  const runtimeConfig = defaultRuntimeConfig();
  Object.assign(runtimeConfig.executionLimits, { maxRowsMax: 43, executionTimeoutMs: 71250 });
  const spec = { version: 1, steps: [{ type: 'selectCards', as: 'items', className: 'Item' }],
    result: { tables: [{ name: 'items', columns: ['Code'] }] } };
  await withFullDesigner({ locale: 'en', section: 'templates', root: 'Root_Limits', runtimeConfig, spec,
    previewResponse: { status: 422, json: { success: false, code: 'preview_validation_failed', message: 'Preview rejected by test.' } }
  }, async (page) => {
    await page.locator('[data-action="select-template"][data-code="existing"]').click();
    await page.locator('a[data-designer-section="run"]').click();
    const [preview] = await Promise.all([
      page.waitForRequest((req) => new URL(req.url()).pathname.endsWith('/draft/preview')),
      page.locator('[data-action="visualize-editor"]').click()
    ]);
    const query = new URL(preview.url()).searchParams;
    assert.equal(query.get('root'), 'Root_Limits');
    assert.equal(query.has('maxRows'), false);
    const diagnostic = page.locator('[data-ui-diagnostic-report]').first();
    await diagnostic.waitFor({ state: 'attached' });
    const padding = await page.evaluate(() => window.CMDP_BOOT.draftPreviewUiGraceMs);
    assert.equal(JSON.parse(await diagnostic.textContent()).clientTimeoutMs, 71250 + padding);
  });
});

test('Designer publication errors distinguish the step limit from the result limit', async () => {
  const spec = { version: 1, publish: { mode: 'staticSnapshot', warningAccepted: true },
    steps: [{ type: 'selectCards', as: 'items', className: 'Item', limit: 5000 }],
    result: { tables: [{ name: 'items', columns: ['Code'] }] } };
  for (const locale of ['ru', 'en']) {
    const ru = locale === 'ru';
    await withFullDesigner({ locale, section: 'templates', runtimeConfig: defaultRuntimeConfig(), spec }, async (page) => {
      const limit = { table: 'items', phase: 'rows', stepType: 'selectCards', stepIndex: 0, stepLabel: 'Items',
        limitName: 'maxRows', reason: 'limit_exceeded', effectiveLimit: ru ? 5000 : 10000,
        rowLimitCauses: [ru ? 'stepLimit' : 'runtimeMaximum'], rowLimitMode: 'ordinary', canUseLargeTable: true };
      await page.route('**/templates/existing/publish?*', (route) => route.request().method() === 'GET'
        ? route.fulfill({ json: { success: true, action: 'publish', savedSpecHash: 'c'.repeat(64),
          snapshotRevision: null, publishBaseline: 'a'.repeat(64) } })
        : route.fulfill({ status: 422, json: { success: false, code: 'table_result_incomplete', diagnostics: { limits: [limit] } } }));
      await page.locator('[data-action="select-template"][data-code="existing"]').click();
      await page.locator('a[data-designer-section="publication"]').click();
      await page.locator('.designer-actionbar [data-action="publish-snapshot"]').click();
      const alert = page.locator('#cmdp-designer-publication-notice').getByRole('alert');
      await alert.waitFor();
      assert.ok((await alert.boundingBox()).height > 0);
      const message = await alert.innerText();
      assert.match(message, ru ? /5000.*Ограничить количество карточек.*очистите поле/ : /10000.*Maximum cards per selection.*paging threshold/);
      assert.doesNotMatch(message, /Всегда постранично|Always paginate|ordinary report|обычном отчёте/);
    });
  }
});

test('Designer keeps paging automatic and saves page size only on the template', async () => {
  for (const locale of ['ru', 'en']) {
    const runtimeConfig = defaultRuntimeConfig();
    const ru = locale === 'ru';
    if (ru) runtimeConfig.executionLimits.reportPageSize = 37;
    else delete runtimeConfig.executionLimits.reportPageSize;
    const spec = { version: 1, steps: [{ type: 'selectCards', as: 'items', className: 'Item', columns: ['Code'] }],
      result: { tables: [{ name: 'items', columns: ['Code'] }] } };
    await withFullDesigner({ locale, section: 'templates', runtimeConfig, spec,
      viewport: { width: ru ? 390 : 1280, height: 900 } }, async (page, writes) => {
      const open = (section) => page.locator('a[data-designer-section="' + section + '"]').click();
      const save = page.locator('.designer-actionbar [data-action="save-template"]');
      const submit = async () => {
        const [request] = await Promise.all([
          page.waitForRequest((req) => req.method() === 'PUT' && new URL(req.url()).pathname.endsWith('/templates/existing')),
          save.click()
        ]);
        await page.locator('.notice.ok').getByText(ru ? 'Сохранено.' : 'Saved.', { exact: true }).waitFor();
        return request.postDataJSON().spec.result;
      };
      await page.locator('[data-action="select-template"][data-code="existing"]').click();
      await open('final-view');
      const mode = page.locator('#cmdp-view-large-mode');
      assert.equal(await mode.inputValue(), '');
      assert.deepEqual(await mode.locator('option').allTextContents(), ru
        ? ['Автоматически', 'Всегда постранично', 'По выбранному объекту']
        : ['Automatic', 'Always paginate', 'By selected object']);
      assert.match(await page.locator('#cmdp-view-large-mode-help').textContent(), /2000.*10000/);
      await open('visualization');
      const size = page.getByRole('spinbutton', { name: ru ? 'Строк на странице' : 'Rows per page' });
      await size.waitFor();
      const box = await size.boundingBox();
      assert.ok(box.height > 0 && box.width > 0 && box.x + box.width <= page.viewportSize().width);
      assert.equal(await size.inputValue(), ru ? '37' : '50');
      const error = page.locator('#cmdp-manual-draft-error');
      for (const invalid of ['0', '1.5', '101']) {
        await size.fill(invalid);
        await error.filter({ hasText: ru ? /Строк на странице.*100/ : /Rows per page.*100/ }).waitFor();
        assert.equal(await save.isDisabled(), true);
      }
      assert.deepEqual(writes, []);
      const value = ru ? 100 : 1;
      await size.fill(String(value));
      await error.waitFor({ state: 'hidden' });
      await open('final-view');
      await open('visualization');
      assert.equal(await size.inputValue(), String(value));
      const result = await submit();
      assert.equal(result.presentation.reportPageSize, value);
      assert.equal(Object.hasOwn(result.presentation, 'csvExport'), false);
      assert.equal(result.tables[0].presentation?.largeTable, undefined);
      assert.equal(result.tables[0].presentation?.reportPageSize, undefined);
      await size.fill('');
      await page.locator('[data-authoring-unsaved]').waitFor();
      const cleared = await submit();
      assert.equal(Object.hasOwn(cleared.presentation, 'reportPageSize'), false);
      assert.equal(writes.length, 2);
    });
  }
});

test('Designer saves CSV download permission on the report and restores it after editing', async () => {
  for (const locale of ['ru', 'en']) {
    const ru = locale === 'ru';
    const spec = { version: 1, steps: [{ type: 'selectCards', as: 'items', className: 'Item', columns: ['Code'] }],
      result: { tables: [{ name: 'items', columns: ['Code'] }] } };
    await withFullDesigner({ locale, section: 'templates', runtimeConfig: defaultRuntimeConfig(), spec,
      viewport: { width: ru ? 390 : 1280, height: 900 } }, async (page, writes) => {
      const templatesUrl = page.url();
      const open = (section) => page.locator(`a[data-designer-section="${section}"]`).click();
      const edit = async () => {
        await page.locator('[data-action="select-template"][data-code="existing"]').click();
        await open('visualization');
      };
      const save = async () => {
        await page.locator('.designer-actionbar [data-action="save-template"]').click();
        await page.locator('.notice.ok').getByText(ru ? 'Сохранено.' : 'Saved.', { exact: true }).waitFor();
        return writes.at(-1).body.spec.result;
      };
      await edit();
      const group = page.getByRole('heading', { name: ru ? 'Поведение при выполнении' : 'Runtime behavior' }).locator('..');
      const name = ru ? 'Разрешить скачивание CSV' : 'Allow CSV download';
      const csv = group.getByRole('checkbox', { name, exact: true });
      const help = group.getByRole('button', { name: new RegExp(name) });
      await csv.scrollIntoViewIfNeeded();
      assert.equal(await csv.isChecked(), false);
      await help.click();
      const tooltip = group.locator('#' + await csv.getAttribute('aria-describedby'));
      await tooltip.waitFor();
      assert.match(await tooltip.innerText(), ru ? /все страницы.*текущего объекта, режима и сортировки.*найденные строки или все строки/ :
        /all pages.*current object, mode and sort order.*matching rows or all rows/);
      for (const element of [csv, help, tooltip]) {
        const box = await element.boundingBox();
        assert.ok(box && box.width > 0 && box.height > 0 && box.x >= 0 && box.x + box.width <= page.viewportSize().width);
      }
      await help.press('Escape');
      await tooltip.waitFor({ state: 'hidden' });
      await csv.check();
      await page.locator('label:has(input[name="cmdp-output-mode"][value="diagrams"])').click();
      assert.equal(await csv.isVisible(), false);
      await page.locator('label:has(input[name="cmdp-output-mode"][value="tables"])').click();
      assert.equal(await csv.isChecked(), true);
      assert.equal(writes.length, 0);
      const enabled = await save();
      assert.equal(enabled.presentation.csvExport, true);
      assert.equal(enabled.presentation.tables[0].csvExport, undefined);
      assert.equal(enabled.tables[0].presentation?.csvExport, undefined);
      await page.goto(templatesUrl);
      await edit();
      assert.equal(await csv.isChecked(), true);
      await page.locator('#cmdp-visual-report-page-size').fill('23');
      await open('final-view');
      await open('visualization');
      assert.equal((await save()).presentation.csvExport, true);
      await csv.uncheck();
      assert.equal((await save()).presentation.csvExport, false);
      assert.equal(writes.length, 3);
    });
  }
});

test('CSV download permission must be a boolean for both storage and execution', () => {
  for (const csvExport of ['true', 0, null, {}]) {
    const spec = { version: 1, steps: [], result: { presentation: { csvExport } } };
    for (const validate of [validateTemplateSpecForStorage, validateTemplateSpec]) {
      assert.ok(validate(spec).some(({ path }) => path === '$.result.presentation.csvExport'));
    }
  }
});

test('Designer rejects bad numeric input and removes a selection limit only on deliberate clear', async () => {
  const spec = { version: 1, steps: [{ type: 'selectCards', as: 'objects', className: 'Item', limit: 100 }],
    result: { tables: [{ name: 'objects', columns: ['Code'] }] } };
  await withFullDesigner({ locale: 'ru', section: 'templates', spec }, async (page, writes) => {
    await page.locator('[data-action="select-template"][data-code="existing"]').click();
    await page.locator('a[data-designer-section="object-group"]').click();
    const field = page.locator('#cmdp-object-row-limit-0');
    const save = page.locator('.designer-actionbar [data-action="save-template"]');
    const error = page.locator('#cmdp-manual-draft-error');
    const invalid = error.filter({ hasText: 'Количество карточек должно быть положительным целым числом' });
    await field.waitFor();
    assert.ok((await field.boundingBox()).width > 0);
    assert.equal(await field.getAttribute('max'), '10000');
    assert.equal(await field.getAttribute('placeholder'), 'До 10000 карточек');
    assert.equal(await page.locator('label[for="cmdp-object-row-limit-0"]').innerText(), 'Ограничить количество карточек');
    assert.equal(await field.inputValue(), '100');
    await field.fill('');
    await field.press('-');
    assert.equal(await field.evaluate((input) => input.validity.badInput), true);
    await invalid.waitFor();
    assert.equal(await save.isDisabled(), true);
    assert.equal(await field.evaluate((input) => input.validity.badInput), true);
    assert.equal(await page.locator('.designer-actionbar [data-action="apply-object-group"]').count(), 0);
    for (const value of ['0', '1.5']) {
      await field.fill(value);
      await invalid.waitFor();
      assert.equal(await save.isDisabled(), true);
      assert.equal(await field.inputValue(), value);
    }
    assert.deepEqual(writes, []);
    await field.fill('10001');
    await error.filter({ hasText: /10001.*10000.*очистите поле/ }).waitFor();
    assert.equal(await save.isDisabled(), true);
    await field.fill('5000');
    await error.waitFor({ state: 'hidden' });
    assert.equal(await page.locator('[data-row-limit-conflict]').textContent(), '');
    await Promise.all([
      page.waitForResponse((response) => new URL(response.url()).pathname.endsWith('/templates/existing') && response.request().method() === 'PUT'),
      save.click()
    ]);
    assert.equal(writes[0].body.spec.steps[0].limit, 5000);
    await page.locator('.notice.ok').getByText('Сохранено.', { exact: true }).waitFor();
    await field.fill('');
    await page.locator('[data-authoring-unsaved]').waitFor();
    await error.waitFor({ state: 'hidden' });
    assert.equal(await field.inputValue(), '');
    assert.equal(await save.isEnabled(), true);
    await Promise.all([
      page.waitForResponse((response) => new URL(response.url()).pathname.endsWith('/templates/existing') && response.request().method() === 'PUT'),
      save.click()
    ]);
    assert.equal(writes.length, 2);
    assert.equal(Object.hasOwn(writes[1].body.spec.steps[0], 'limit'), false);
  });
});

async function importFile(page) {
  await page.locator('#cmdp-transfer-file').setInputFiles(file);
  await page.waitForFunction(() => Boolean(state.templateTransfer.package));
}
async function prepare(page) {
  await button(page, 'prepare').click();
  await page.waitForFunction(() => Boolean(state.templateTransfer.prepared));
}
async function selectOriginal(page, template = original) {
  await page.evaluate((item) => { state.selectedTemplate=structuredClone(item);state.templates=[structuredClone(item)];state.templateVersions=[{id:4}];state.templateEditorInstance++;renderDesigner(); }, template);
}

async function openSimpleLargeTable(page) {
  await selectOriginal(page);
  await page.evaluate(() => {
    window.lang = 'ru';
    state.selectedTemplate.spec = {
      version: 1,
      steps: [
        { type: 'selectCards', as: 'items', className: 'Item', columns: ['Code', 'Region'] },
        { type: 'selectCards', as: 'services', className: 'Service', columns: ['Code', 'Environment'] }
      ],
      result: { tables: [{ name: 'items', columns: ['Code'] }, { name: 'services', columns: ['Code'] }] }
    };
    state.designerSection = 'view';
    renderDesigner();
  });
  await page.locator('#cmdp-view-large-mode').selectOption('key');
  return {
    mode: page.locator('#cmdp-view-large-selector-mode'),
    field: page.locator('#cmdp-view-large-simple-field'),
    advanced: (name) => page.locator(`[data-view-large-field="${name}"]`)
  };
}

test('Designer restores a hidden source field without offering stale table or visual columns', async () => {
  await withPage(async (page) => {
    const { mode, field, advanced } = await openSimpleLargeTable(page);
    await page.evaluate(() => {
      state.selectedTemplate.spec.result.tables[0].columns.push('DeclaredOnly', 'Retired.Description');
      state.selectedTemplate.spec.visualModels = [{ mode: 'viewComposer', source: { alias: 'items', columns: ['LegacyVisual'] } }];
      state.viewComposerDraft.columns = [{ field: 'Code', title: 'Code' }];
      renderDesigner();
    });
    assert.equal(await mode.inputValue({ timeout: 5000 }), 'simple');
    assert.equal(await field.isVisible(), true);
    assert.equal(await advanced('kind').isVisible(), false);
    const stale = 'option[value="DeclaredOnly"], option[value="Retired.Description"], option[value="LegacyVisual"]';
    assert.equal(await field.locator(stale).count(), 0);
    await field.selectOption('HiddenParentId');
    await mode.selectOption('advanced');
    const picker = advanced('matchField').locator('..');
    await picker.locator('[data-action="catalog-field-picker-toggle"]').click();
    await picker.getByRole('searchbox').fill('Retired.Description');
    assert.equal(await picker.getByRole('option').count(), 0);
    await mode.selectOption('simple');

    await page.locator('[data-action="save-template"]').click();
    await page.waitForFunction(() => evidence.requests.length === 1 && !state.savingTemplate);
    const { method, body: { spec } } = await page.evaluate(() => evidence.requests[0]);
    assert.equal(method, 'PUT');
    const table = spec.result.tables[0];
    assert.equal(table.presentation.largeTable.mode, 'key');
    assert.deepEqual(table.presentation.largeTable.selector, {
      kind: 'result', source: 'items', idField: 'HiddenParentId', labelField: 'HiddenParentId', matchField: 'HiddenParentId'
    });
    assert.deepEqual(table.columns, ['Code']);
    assert.ok(spec.steps.some((step) => step.purpose === 'viewComposer' && step.from === 'items' &&
      step.columns.some((column) => column.as === 'HiddenParentId' && column.path === 'HiddenParentId')));
    assert.ok(!spec.steps[0].columns.includes('HiddenParentId'));

    await page.evaluate(() => { hydrateDesignerStateFromTemplate(); renderDesigner(); });
    assert.equal(await page.locator('#cmdp-view-large-mode').inputValue(), 'key');
    assert.equal(await mode.inputValue(), 'simple');
    assert.equal(await field.inputValue(), 'HiddenParentId');
    assert.equal(await field.locator(stale).count(), 0);
    assert.equal(await advanced('kind').isVisible(), false);
    await button(page, 'export').click();
    await page.waitForFunction(() => evidence.downloads.length === 1);
    assert.deepEqual(await page.evaluate(() => evidence.downloads[0].template.spec.result.tables[0].presentation.largeTable.selector),
      table.presentation.largeTable.selector);
  });
});

test('Designer offers actual projected fields for match and join, excluding arrays from simple selection', async () => {
  await withPage(async (page) => {
    await openSimpleLargeTable(page);
    await page.evaluate(() => {
      state.viewComposerDraft = null;
      state.selectedTemplate.spec = {
        version: 1,
        steps: [
          { type: 'selectCards', as: 'cards', className: 'Item' },
          { type: 'selectCards', as: 'rightCards', className: 'RightCard' },
          { type: 'composeRows', as: 'left', from: 'cards', columns: [
            { name: 'LeftKey', field: 'Code' }, { name: 'Region', field: 'Code' },
            { name: 'M_Region', value: ['a', 'b'] }
          ] },
          { type: 'composeRows', as: 'right', from: 'rightCards', fields: [
            { name: 'RightKey', field: 'Code' }, 'Region', 'Segment', { as: 'ProjectedTags', column: 'TagSet' }
          ] },
          { type: 'matchRows', as: 'matched', from: 'left', with: 'right', rightPrefix: 'M_' },
          { type: 'joinRows', as: 'joined', from: 'left', with: 'right', rightPrefix: 'J_', on: [{ left: 'LeftKey', right: 'RightKey' }] }
        ],
        result: { tables: [{ name: 'matched', columns: ['LeftKey', 'Arbitrary'] }, { name: 'joined', columns: ['LeftKey', 'J_RightKey'] }] }
      };
      renderDesigner();
    });
    await page.locator('#cmdp-view-large-mode').selectOption('key');
    const mode = page.locator('#cmdp-view-large-selector-mode');
    const field = page.locator('#cmdp-view-large-simple-field');
    async function values() { return field.locator('option').evaluateAll((options) => options.map((option) => option.value).filter(Boolean)); }
    assert.deepEqual(await values(), ['LeftKey', 'Region', 'M_RightKey', 'M_Region_2', 'M_Segment']);
    await field.selectOption('M_Region_2');
    await mode.selectOption('advanced');
    for (const name of ['idField', 'matchField']) {
      const picker = page.locator(`[data-view-large-field="${name}"]`).locator('..');
      await picker.locator('[data-action="catalog-field-picker-toggle"]').click();
      await picker.getByRole('searchbox').fill('M_Region');
      assert.equal(await picker.locator('[data-catalog-field-picker-value="M_Region_2"]').count(), 1);
      await picker.getByRole('searchbox').fill('ProjectedTags');
      assert.equal(await picker.locator('[data-catalog-field-picker-value="M_ProjectedTags"]').count(), 1);
      await picker.locator('[data-action="catalog-field-picker-toggle"]').click();
    }
    await mode.selectOption('simple');
    await page.locator('#cmdp-view-source').selectOption('joined');
    assert.equal(await field.inputValue(), '');
    assert.deepEqual(await values(), ['LeftKey', 'Region', 'J_Region', 'Segment']);
    await field.selectOption('J_Region');
    const saved = await page.evaluate(() => readEditorPayload().spec.result.tables[0]);
    assert.equal(saved.presentation.largeTable.selector.matchField, 'J_Region');
    assert.equal(saved.columns.includes('J_Region'), false);
  });
});

test('Designer clears the old simple field on source change and prefills advanced settings from the new source', async () => {
  await withPage(async (page) => {
    const { mode, field, advanced } = await openSimpleLargeTable(page);
    assert.equal(await field.locator('option[value="Environment"]').count(), 0);
    await field.selectOption('Region', { timeout: 5000 });
    await page.locator('#cmdp-view-source').selectOption('services');
    assert.equal(await mode.inputValue(), 'simple');
    assert.equal(await field.inputValue(), '');
    assert.equal(await field.locator('option[value="Region"]').count(), 0);
    await field.selectOption('Environment');
    await mode.selectOption('advanced');
    assert.equal(await field.isVisible(), false);
    for (const [name, value] of Object.entries({
      kind: 'result', source: 'services', idField: 'Environment', labelField: 'Environment', matchField: 'Environment', parameter: ''
    })) {
      assert.equal(await advanced(name).inputValue(), value, name);
    }
  });
});

test('Designer restores each selector draft and keeps fields still valid when the source changes', async () => {
  await withPage(async (page) => {
    const { mode, field, advanced } = await openSimpleLargeTable(page);
    await field.selectOption('Code');
    await mode.selectOption('advanced');
    await advanced('source').selectOption('services');
    assert.equal(await advanced('idField').inputValue(), 'Code');
    assert.equal(await advanced('labelField').inputValue(), 'Code');
    const picker = advanced('matchField').locator('..');
    await picker.locator('[data-action="catalog-field-picker-toggle"]').click();
    await picker.getByRole('searchbox').fill('Region');
    await picker.locator('[role="option"][data-catalog-field-picker-value="Region"]').click({ timeout: 5000 });
    await mode.selectOption('simple');
    assert.equal(await field.inputValue(), 'Code');
    await mode.selectOption('advanced');
    assert.equal(await advanced('source').inputValue(), 'services');
    assert.equal(await advanced('matchField').inputValue(), 'Region');
    await page.locator('#cmdp-view-source').selectOption('services');
    assert.equal(await mode.inputValue(), 'advanced');
    assert.equal(await advanced('source').inputValue(), 'services');
    assert.equal(await advanced('idField').inputValue(), 'Code');
    assert.equal(await advanced('matchField').inputValue(), '');
    await mode.selectOption('simple');
    assert.equal(await field.inputValue(), 'Code');
    assert.deepEqual(await page.evaluate(() => readEditorPayload().spec.result.tables[0].presentation.largeTable.selector), {
      kind: 'result', source: 'services', idField: 'Code', labelField: 'Code', matchField: 'Code'
    });
  });
});

test('Designer clears projected-out advanced fields and saves the corrected binding after reopening', async () => {
  await withPage(async (page) => {
    const { mode, field, advanced } = await openSimpleLargeTable(page);
    await page.evaluate(() => {
      state.selectedTemplate.spec.steps.push({ type: 'composeRows', as: 'projected', from: 'services',
        columns: [{ name: 'Name', field: 'Code' }] });
    });
    await field.selectOption('Code');
    await mode.selectOption('advanced');
    // A full rerender picks up the new candidate without changing the draft.
    await page.evaluate(() => renderDesigner());
    await advanced('source').selectOption('projected');
    assert.equal(await advanced('idField').inputValue(), '');
    assert.equal(await advanced('labelField').inputValue(), '');
    assert.equal(await advanced('matchField').inputValue(), 'Code');
    await page.locator('[data-action="save-template"]').click();
    assert.equal(await page.evaluate(() => evidence.requests.length), 0);
    for (const name of ['idField', 'labelField']) {
      const picker = advanced(name).locator('..');
      const toggle = picker.locator('[data-action="catalog-field-picker-toggle"]');
      assert.ok((await toggle.boundingBox()).width > 0);
      await toggle.click();
      await picker.getByRole('searchbox').fill('Code');
      assert.equal(await picker.locator('[data-catalog-field-picker-value="Code"]').count(), 0);
      await picker.getByRole('searchbox').fill('Name');
      await picker.locator('[role="option"][data-catalog-field-picker-value="Name"]').click();
    }
    await page.locator('[data-action="save-template"]').click();
    await page.waitForFunction(() => evidence.requests.length === 1 && !state.savingTemplate);
    const { spec } = await page.evaluate(() => evidence.requests[0].body);
    assert.deepEqual(spec.result.tables[0].presentation.largeTable.selector,
      { kind: 'result', source: 'projected', idField: 'Name', labelField: 'Name', matchField: 'Code' });
    assert.deepEqual(validateTemplateSpecForStorage(spec), []);
    spec.result.tables[0].presentation.largeTable.selector.labelField = 'Code';
    assert.ok(validateTemplateSpecForStorage(spec).some(({ path }) => path.endsWith('.selector.labelField')));
    await page.evaluate(() => { hydrateDesignerStateFromTemplate(); renderDesigner(); });
    assert.equal(await advanced('idField').inputValue(), 'Name');
    assert.equal(await advanced('labelField').inputValue(), 'Name');
  });
});

test('Designer keeps advanced array matching and dotted paths selectable after source changes and reopen', async () => {
  await withPage(async (page) => {
    const { mode, field, advanced } = await openSimpleLargeTable(page);
    assert.equal(await field.locator('option[value="ScopeIds"]').count(), 0);
    await field.selectOption('Code');
    await mode.selectOption('advanced');
    await advanced('source').selectOption('services');
    async function pick(name, value) {
      const picker = advanced(name).locator('..');
      await picker.locator('[data-action="catalog-field-picker-toggle"]').click();
      await picker.getByRole('searchbox').fill(value);
      await picker.locator(`[role="option"][data-catalog-field-picker-value="${value}"]`).click({ timeout: 5000 });
    }
    await pick('matchField', 'ScopeIds');
    await pick('labelField', 'ScopeIds');
    assert.equal(await page.evaluate(() => readEditorPayload().spec.result.tables[0].presentation.largeTable.selector.labelField), 'ScopeIds');
    await pick('labelField', 'Owner.Description');
    await page.locator('#cmdp-view-source').selectOption('services');
    assert.equal(await advanced('matchField').inputValue(), 'ScopeIds');
    assert.equal(await advanced('labelField').inputValue(), 'Owner.Description');
    await page.locator('[data-action="save-template"]').click();
    await page.waitForFunction(() => evidence.requests.length === 1 && !state.savingTemplate);
    const table = await page.evaluate(() => evidence.requests[0].body.spec.result.tables[0]);
    const selector = { kind: 'result', source: 'services', idField: 'Code', labelField: 'Owner.Description', matchField: 'ScopeIds' };
    assert.deepEqual(table.presentation.largeTable.selector, selector);
    await page.evaluate(() => { hydrateDesignerStateFromTemplate(); renderDesigner(); });
    assert.equal(await mode.inputValue(), 'advanced');
    assert.equal(await advanced('matchField').inputValue(), 'ScopeIds');
    assert.equal(await advanced('labelField').inputValue(), 'Owner.Description');
    const index = buildLargeTableIndex({ ...table, rows: [{ Code: 'matched' }, { Code: 'other' }] },
      [{ Code: 'B', 'Owner.Description': 'Owner B' }], { matchValues: [['A', 'B'], ['C']] });
    const [option] = queryLargeTablePage(index, { op: 'options' }).items;
    assert.equal(option.label, 'Owner B');
    assert.deepEqual(queryLargeTablePage(index, { op: 'rows', key: option.key }).table.rows, [{ Code: 'matched' }]);
  });
});

test('Designer retains a stale saved filter separately and blocks apply until it is corrected', async () => {
  await withPage(async (page) => {
    const { mode, field, advanced } = await openSimpleLargeTable(page);
    const selector = { kind: 'result', source: 'items', idField: 'OtherKey', labelField: 'OtherKey', matchField: 'OtherKey' };
    await page.evaluate((binding) => {
      state.selectedTemplate.spec.result.tables[0].presentation = { largeTable: { mode: 'key', selector: binding, groupKeys: [], reductions: [] } };
      hydrateDesignerStateFromTemplate();
      renderDesigner();
    }, selector);
    assert.equal(await mode.inputValue(), 'simple');
    assert.equal(await field.inputValue(), '');
    assert.equal(await field.getAttribute('aria-invalid'), 'true');
    assert.equal(await field.locator('option[value="OtherKey"]').count(), 0);
    assert.match(await page.locator('[data-view-large-field-status]').textContent(), /OtherKey/);
    assert.deepEqual(await page.evaluate(() => readViewLargeTableDraft().selector), selector);
    await page.locator('[data-action="apply-view-composer"]').click();
    assert.match(await page.evaluate(() => evidence.errors.at(-1)), /Фильтровать по колонке/);
    await mode.selectOption('advanced');
    assert.equal(await advanced('matchField').inputValue(), '');
    await mode.selectOption('simple');
    assert.deepEqual(await page.evaluate(() => readViewLargeTableDraft().selector), selector);
    await page.locator('[data-action="save-template"]').click();
    assert.deepEqual(await page.evaluate(() => evidence.requests), []);
    assert.deepEqual(await page.evaluate(() => state.selectedTemplate.spec.result.tables[0].presentation.largeTable.selector), selector);
    await field.selectOption('Region');
    assert.equal(await field.getAttribute('aria-invalid'), null);
    await page.locator('[data-action="save-template"]').click();
    await page.waitForFunction(() => evidence.requests.length === 1 && !state.savingTemplate);
    assert.deepEqual(await page.evaluate(() => evidence.requests[0].body.spec.result.tables[0].presentation.largeTable.selector),
      { kind: 'result', source: 'items', idField: 'Region', labelField: 'Region', matchField: 'Region' });
  });
});

test('Designer hydrates a saved simple filter from permission-filtered class metadata without losing the draft', async () => {
  const classes = [];
  let finish;
  const metadataReady = new Promise(resolve => { finish = resolve; });
  const selector = { kind: 'result', source: 'software', idField: 'VendorName', labelField: 'VendorName', matchField: 'VendorName' };
  await withFullDesigner({
    locale: 'ru', section: 'templates', runtimeConfig: defaultRuntimeConfig(),
    spec: {
      version: 1, params: { target: { type: 'string', default: 'Software' } },
      steps: [
        { type: 'selectCards', as: 'software', classNameParam: 'target' },
        { type: 'enrichRows', as: 'softwareView', from: 'software', purpose: 'viewComposer',
          columns: [{ path: 'Code', as: 'Code' }, { path: 'VendorName', as: 'VendorName' }] }
      ],
      result: { tables: [{ name: 'softwareView', columns: ['Code'], title: 'Каталог',
        presentation: { largeTable: { mode: 'key', selector } } }] }
    },
    attributes: async className => {
      classes.push(className);
      await metadataReady;
      if (classes.length === 1) return { status: 403, json: { success: false } };
      return { json: { data: [
        { name: 'VendorName', description: 'Издатель', type: 'string' },
        { name: 'Release', description: 'Версия', type: 'string' },
        { name: 'Tags', type: 'lookup', multiValued: true },
        { name: 'ReadDenied', type: 'string', permissions: { _can_read: false } },
        { name: 'DisabledField', active: false }
      ] } };
    }
  }, async (page, writes) => {
    const field = page.locator('#cmdp-view-large-simple-field');
    const status = page.locator('[data-view-large-field-status]');
    const title = page.locator('#cmdp-view-title');
    try {
      await page.locator('[data-action="select-template"][data-code="existing"]').click();
      await page.locator('a[data-designer-section="final-view"]').click();
      await status.filter({ hasText: 'Загрузка полей источника…' }).waitFor();
      assert.equal(await field.isDisabled(), true);
      assert.match(await status.textContent(), /VendorName/);
      assert.equal(await field.locator('option[value="VendorName"]').count(), 0);
      await title.fill('Изменённый заголовок');
    } finally {
      finish();
    }
    await status.filter({ hasText: 'Не удалось загрузить поля источника.' }).waitFor();
    assert.match(await status.textContent(), /VendorName/);
    assert.equal(await field.getAttribute('data-view-large-saved-field'), 'VendorName');
    assert.equal(await field.isDisabled(), true);
    await page.getByRole('button', { name: 'Повторить', exact: true }).click();
    const release = field.locator('option[value="Release"]');
    await release.waitFor({ state: 'attached' });
    assert.equal(await field.isEnabled(), true);
    assert.equal(await field.inputValue(), 'VendorName');
    assert.equal(await field.locator('option[value="VendorName"]').textContent(), 'Издатель (VendorName)');
    assert.equal(await field.locator('option[value="Tags"], option[value="ReadDenied"], option[value="DisabledField"]').count(), 0);
    assert.equal(await title.inputValue(), 'Изменённый заголовок');
    assert.equal(await page.locator('#cmdp-view-large-selector-mode').inputValue(), 'simple');
    assert.deepEqual(classes, ['Software', 'Software']);
    assert.deepEqual(writes, []);
  });
});

test('Designer ignores late metadata from the previous filter source and can retry the current one', async () => {
  let finishOld;
  let oldRequests = 0;
  let currentRequests = 0;
  const oldMetadataReady = new Promise(resolve => { finishOld = resolve; });
  await withFullDesigner({
    locale: 'en', section: 'templates', runtimeConfig: defaultRuntimeConfig(),
    spec: {
      version: 1,
      steps: [
        { type: 'selectCards', as: 'software', className: 'Software' },
        { type: 'selectCards', as: 'services', className: 'Service' },
        { type: 'composeRows', as: 'projected', from: 'services', columns: [{ name: 'ProjectTags', column: 'Tags' }] }
      ],
      result: { tables: [
        { name: 'services', columns: ['Code'] },
        { name: 'projected', columns: ['ProjectTags', 'Code'] },
        { name: 'software', columns: ['Code'], presentation: { largeTable: { mode: 'key',
          selector: { kind: 'result', source: 'software', idField: 'Code', labelField: 'Code', matchField: 'Code' } } } }
      ] }
    },
    attributes: async className => {
      if (className === 'Software') {
        oldRequests++;
        await oldMetadataReady;
        return { json: { data: [{ name: 'RetiredField', type: 'string' }] } };
      }
      assert.equal(className, 'Service');
      if (++currentRequests === 1) return { status: 403, json: { success: false } };
      return { json: { data: [
        { name: 'Department', type: 'string' }, { name: 'Tags', type: 'lookupArray' }
      ] } };
    }
  }, async (page) => {
    const source = page.locator('#cmdp-view-source');
    const field = page.locator('#cmdp-view-large-simple-field');
    const status = page.locator('[data-view-large-field-status]');
    try {
      await page.locator('[data-action="select-template"][data-code="existing"]').click();
      await page.locator('a[data-designer-section="final-view"]').click();
      await status.filter({ hasText: 'Loading source fields…' }).waitFor();
      assert.equal(await source.inputValue(), 'software');
      assert.equal(await field.isDisabled(), true);
      assert.equal(await field.getAttribute('data-view-large-saved-field'), 'Code');
      assert.equal(await field.locator('option[value="Code"]').count(), 0);
      await source.selectOption('services');
      await status.filter({ hasText: 'Could not load source fields.' }).waitFor();
      assert.equal(await field.isDisabled(), true);
      assert.equal(await field.getAttribute('data-view-large-saved-field'), 'Code');
      assert.equal(await field.locator('option[value="Code"]').count(), 0);
      await page.getByRole('button', { name: 'Retry', exact: true }).click();
      await field.locator('option[value="Department"]').waitFor({ state: 'attached' });
      assert.equal(await field.inputValue(), 'Code');
      assert.equal(await field.getAttribute('data-view-large-saved-field'), null);
      await field.selectOption('Department');
      const late = page.waitForResponse(response => response.url().includes('/Software/attributes'));
      finishOld();
      await (await late).finished();
      assert.equal(await field.inputValue(), 'Department');
      assert.equal(await field.locator('option[value="RetiredField"]').count(), 0);
      await source.selectOption('projected');
      await status.filter({ hasText: 'No single-value fields are available.' }).waitFor();
      assert.equal(await field.isDisabled(), true);
      assert.deepEqual(await field.locator('option').evaluateAll(options => options.map(option => option.value)), ['']);
      assert.equal(oldRequests, 1);
      assert.equal(currentRequests, 2);
    } finally {
      finishOld();
    }
  });
});

function relationFilterSpec(parameterSources, target = {}, field = 'Code') {
  const selector = { kind: 'result', source: 'related', idField: field, labelField: field, matchField: field };
  return {
    version: 1, ...parameterSources,
    steps: [
      { type: 'selectCards', as: 'drivers', className: 'Driver' },
      { type: 'expandRelations', as: 'related', from: 'drivers', includeSource: false, targetClassParam: 'target', ...target }
    ],
    result: { tables: [{ name: 'related', columns: ['Code'], presentation: { largeTable: { mode: 'key', selector } } }] }
  };
}

async function openRelationFilter(page) {
  await page.locator('[data-action="select-template"][data-code="existing"]').click();
  await page.locator('a[data-designer-section="final-view"]').click();
  const field = page.locator('#cmdp-view-large-simple-field');
  await field.waitFor();
  const box = await field.boundingBox();
  assert.ok(box && box.width > 0 && box.height > 0);
  return field;
}

async function saveRelationFilter(page) {
  await Promise.all([
    page.waitForResponse((response) => new URL(response.url()).pathname.endsWith('/templates/existing') && response.request().method() === 'PUT'),
    page.locator('[data-action="save-template"]').click()
  ]);
}

test('Designer saves a relation filter field from the effective targetClassParam default', async () => {
  const spec = relationFilterSpec({
    defaults: { target: ' Software ' }, paramDefaults: { target: 'ShadowedDefault' },
    params: { target: { type: 'string', default: 'ShadowedDefinition' } }
  });
  const classes = [];
  await withFullDesigner({ locale: 'en', section: 'templates', runtimeConfig: defaultRuntimeConfig(), spec, attributes: (name) => {
    classes.push(name);
    return { json: { data: [{ name: 'VendorName', description: 'Vendor', type: 'string' }] } };
  } }, async (page, writes) => {
    const field = await openRelationFilter(page);
    await field.selectOption({ label: 'Vendor (VendorName)' });
    assert.deepEqual(writes, [], 'selecting a field only updates the draft');
    await saveRelationFilter(page);
    assert.deepEqual(classes, ['Software']);
    assert.equal(writes.length, 1);
    const saved = writes[0].body.spec;
    assert.deepEqual(saved.steps[1], spec.steps[1]);
    assert.deepEqual(saved.result.tables[0].presentation.largeTable.selector,
      { kind: 'result', source: 'related', idField: 'VendorName', labelField: 'VendorName', matchField: 'VendorName' });
    assert.deepEqual(saved.result.tables[0].columns, ['Code']);
    assert.deepEqual(validateTemplateSpecForStorage(saved), []);
  });
});

test('Designer loads relation metadata for valid targetClassParam list entries and filters unreadable and multiple fields', async () => {
  const spec = relationFilterSpec({ paramDefaults: { target: [' Software ', 'Hardware', 'Invalid/Class', '', 'Software'] } });
  const classes = [];
  await withFullDesigner({ locale: 'en', section: 'templates', runtimeConfig: defaultRuntimeConfig(), spec, attributes: (name) => {
    classes.push(name);
    return { json: { data: name === 'Software' ? [
      { name: 'VendorName', type: 'string' }, { name: 'ReadDenied', type: 'string', permissions: { _can_read: false } },
      { name: 'InactiveField', active: false }, { name: 'Tags', type: 'lookupArray' }
    ] : [{ name: 'SerialNumber', type: 'string' }] } };
  } }, async (page) => {
    const field = await openRelationFilter(page);
    await field.selectOption('VendorName');
    await field.selectOption('SerialNumber');
    assert.deepEqual(classes.sort(), ['Hardware', 'Software']);
    assert.equal(await field.locator('option[value="ReadDenied"], option[value="InactiveField"], option[value="Tags"]').count(), 0);
  });
});

test('Designer gives own expandRelations targetClass precedence, including empty and undefined values', async () => {
  await withPage(async (page) => {
    await selectOriginal(page);
    for (const targetClass of ['Item', '', [], undefined]) {
      const spec = relationFilterSpec({ defaults: { target: 'RightCard' } });
      await page.evaluate(({ spec, targetClass }) => {
        spec.steps[1].targetClass = targetClass; // JSON cannot carry an own undefined property.
        state.selectedTemplate.spec = spec;
        state.viewComposerDraft = null;
        state.designerSection = 'view';
        renderDesigner();
      }, { spec, targetClass });
      const field = page.locator('#cmdp-view-large-simple-field');
      const box = await field.boundingBox();
      assert.ok(box && box.width > 0 && box.height > 0);
      assert.equal(await field.locator('option[value="Region"]').count(), targetClass === 'Item' ? 1 : 0);
      assert.equal(await field.locator('option[value="HiddenParentId"]').count(), targetClass === 'Item' ? 1 : 0);
      const status = page.locator('[data-view-large-field-status]');
      assert.equal(await status.textContent(), targetClass === 'Item' ? '' : en.viewLargeFieldsDynamic);
    }
  });
});

test('Designer keeps a saved relation filter when the target is unresolved or the field is unreadable', async () => {
  for (const target of [{ type: 'string' }, { type: 'string', default: 'Software' }]) {
    const spec = relationFilterSpec({ params: { target } }, {}, 'VendorName');
    const classes = [];
    await withFullDesigner({ locale: 'en', section: 'templates', runtimeConfig: defaultRuntimeConfig(), spec, attributes: (name) => {
      classes.push(name);
      return { json: { data: [{ name: 'VendorName', type: 'string', permissions: { _can_read: false } }] } };
    } }, async (page, writes) => {
      const field = await openRelationFilter(page);
      const status = page.locator('[data-view-large-field-status]').filter({ hasText: /The saved filter field VendorName is not available/ });
      await status.waitFor();
      assert.ok((await status.boundingBox()).height > 0);
      assert.equal(await field.getAttribute('aria-invalid'), 'true');
      assert.equal(await field.inputValue(), '');
      assert.equal(await field.locator('option[value="VendorName"]').count(), 0);
      await saveRelationFilter(page);
      assert.deepEqual(classes, target.default ? ['Software'] : []);
      assert.equal(writes.length, 1);
      assert.deepEqual(writes[0].body.spec.result.tables[0].presentation.largeTable.selector,
        spec.result.tables[0].presentation.largeTable.selector);
    });
  }
});

test('Designer Big Table simple filter shows the current source and only materialized scalar fields', async () => {
  const spec = {
    version: 1,
    steps: [
      { type: 'selectCards', as: 'inventory', className: 'Inventory', columns: [
        { path: 'Owner.Description', as: 'OwnerLabel' }, { path: 'Owner.Secret', as: 'OwnerSecret' },
        { path: 'RestrictedOwner.Description', as: 'RestrictedOwnerLabel' },
        { path: 'Region', as: 'InventoryRegion' },
        { path: 'Denied', as: 'RenamedDenied' }, { path: 'Tags', as: 'RenamedTags' },
        { path: 'Missing', as: 'MissingAlias' }
      ] },
      { type: 'selectCards', as: 'services', className: 'Service' }
    ],
    result: { tables: [
      { name: 'services', title: 'Перечень услуг', columns: ['Code'] },
      { name: 'inventory', title: 'Картотека оборудования', columns: ['Code'], presentation: {
        largeTable: { mode: 'key', selector: { kind: 'result', source: 'inventory', idField: 'Code', labelField: 'Code', matchField: 'Code' } }
      } }
    ] }
  };
  const catalog = {
    Inventory: [
      { name: 'Code', description: 'Инвентарный номер', type: 'string' },
      { name: 'Region', description: 'Регион размещения', type: 'string' },
      { name: 'Owner', description: 'Владелец', type: 'reference', targetClass: 'Person' },
      { name: 'RestrictedOwner', type: 'reference', targetClass: 'RestrictedPerson' },
      { name: 'Denied', type: 'string', permissions: { _can_read: false } },
      { name: 'Tags', type: 'lookupArray' }, { name: 'Payload', type: 'json' }
    ],
    Person: [
      { name: 'Description', description: 'Имя владельца', type: 'string' },
      { name: 'Region', type: 'string' }, { name: 'Secret', type: 'string', permissions: { _can_read: false } }
    ],
    Service: [{ name: 'Availability', description: 'Доступность', type: 'boolean' }]
  };
  await withFullDesigner({ locale: 'ru', section: 'templates', runtimeConfig: defaultRuntimeConfig(), spec,
    attributes: name => name === 'RestrictedPerson' ? { status: 403, json: { success: false } } : { json: { data: catalog[name] || [] } }
  }, async (page, writes) => {
    const field = await openRelationFilter(page);
    const source = page.locator('[data-view-large-filter-source]');
    const technical = field.locator('optgroup[label="Служебные колонки"]');
    await field.selectOption('Region');
    await page.locator('[data-view-large-field-status]').filter({ hasText: 'Некоторые поля проекции не удалось загрузить.' }).waitFor();
    assert.equal(await source.isVisible(), true);
    assert.ok((await source.boundingBox()).height > 0);
    assert.match(await source.textContent(), /Картотека оборудования/);
    assert.equal(await field.locator('option[value="Code"]').textContent(), 'Инвентарный номер (Code)');
    assert.equal(await field.locator('option[value="Region"]').textContent(), 'Регион размещения (Region)');
    assert.equal(await field.locator(':scope > option[value="InventoryRegion"]').textContent(), 'Регион размещения (InventoryRegion)');
    assert.equal(await field.locator(':scope > option[value="OwnerLabel"]').textContent(), 'Имя владельца (OwnerLabel)');
    assert.deepEqual(await technical.locator('option').evaluateAll(options => options.map(option => option.value).sort()), ['Class', '_id']);
    assert.equal(await field.locator('option').evaluateAll(options => options.some(option =>
      ['OwnerSecret', 'Owner.Region', 'RestrictedOwnerLabel', 'MissingAlias', 'SourceId', 'Denied', 'RenamedDenied', 'Tags', 'RenamedTags', 'Payload'].includes(option.value))), false);

    await page.locator('#cmdp-view-source').selectOption('services');
    await field.selectOption('Availability');
    assert.match(await source.textContent(), /Перечень услуг/);
    assert.equal(await field.locator('option[value="Region"], option[value="OwnerLabel"]').count(), 0);

    await page.locator('#cmdp-view-source').selectOption('inventory');
    await field.selectOption('Region');
    await saveRelationFilter(page);
    const table = writes[0].body.spec.result.tables.find(table => table.presentation?.largeTable);
    assert.deepEqual(table.columns, ['Code']);
    assert.deepEqual(table.presentation.largeTable.selector, {
      kind: 'result', source: 'inventory', idField: 'Region', labelField: 'Region', matchField: 'Region'
    });
  });
});

test('Designer Big Table simple filter keeps an unavailable binding through a closed projection', async () => {
  const selector = { kind: 'result', source: 'closed', idField: 'DeniedAlias', labelField: 'DeniedAlias', matchField: 'DeniedAlias' };
  const spec = {
    version: 1,
    steps: [
      { type: 'selectCards', as: 'cards', className: 'Inventory' },
      { type: 'composeRows', as: 'projected', from: 'cards', columns: [
        { name: 'PublicCode', field: 'Code' }, { name: 'DeniedAlias', field: 'Denied' }, { name: 'TagList', field: 'Tags' }
      ] },
      { type: 'filterRows', as: 'closed', from: 'projected', filters: [{ field: 'PublicCode', op: 'notEmpty' }] }
    ],
    result: { tables: [{ name: 'closed', columns: ['PublicCode'], presentation: { largeTable: { mode: 'key', selector } } }] }
  };
  await withFullDesigner({ locale: 'en', section: 'templates', runtimeConfig: defaultRuntimeConfig(), spec,
    attributes: () => ({ json: { data: [
      { name: 'Code', description: 'Inventory number', type: 'string' }, { name: 'Region', type: 'string' },
      { name: 'Denied', type: 'string', permissions: { _can_read: false } }, { name: 'Tags', type: 'lookupArray' }
    ] } })
  }, async (page, writes) => {
    const field = await openRelationFilter(page);
    const status = page.locator('[data-view-large-field-status]').filter({ hasText: /DeniedAlias is not available/ });
    await status.waitFor({ state: 'visible' });
    assert.ok((await status.boundingBox()).height > 0);
    assert.equal(await field.getAttribute('aria-invalid'), 'true');
    assert.equal(await field.getAttribute('data-view-large-saved-field'), 'DeniedAlias');
    assert.deepEqual(await field.locator('option').evaluateAll(options => options.map(option => option.value)), ['', 'PublicCode']);
    assert.equal(await field.locator('optgroup').count(), 0);
    assert.equal(await field.locator('option[value="PublicCode"]').textContent(), 'Inventory number (PublicCode)');

    await saveRelationFilter(page);
    assert.deepEqual(writes[0].body.spec.result.tables[0].presentation.largeTable.selector, selector);
    await page.locator('#cmdp-designer-current-notice .notice.ok').filter({ hasText: 'Saved.' }).waitFor();
    await field.selectOption('PublicCode');
    assert.equal(await field.getAttribute('aria-invalid'), null);
    await saveRelationFilter(page);
    assert.equal(writes[1].body.spec.result.tables[0].presentation.largeTable.selector.matchField, 'PublicCode');
  });
});

test('Designer final data qualifies materialized fields by both match inputs without exposing denied projections', async () => {
  const spec = {
    version: 1,
    steps: [
      { type: 'selectCards', as: 'leftCards', className: 'Inventory' },
      { type: 'selectCards', as: 'rightCards', className: 'Service', columns: [
        { path: 'Owner.Code', as: 'OwnerCode' },
        { path: 'BlockedOwner.Code', as: 'BlockedCode' },
        { path: 'NotAReference.Code', as: 'InvalidCode' },
        { path: '{UnknownDomain:Person}.Code', as: 'DomainCode' }
      ] },
      { type: 'matchRows', as: 'matched', from: 'leftCards', with: 'rightCards', rightPrefix: 'Partner_',
        rules: [{ leftColumn: 'Code', rightColumn: 'Code' }] }
    ],
    result: { tables: [{ name: 'matched', columns: ['Code', 'Partner_OwnerCode', 'Partner_BlockedCode'] }] }
  };
  const catalog = {
    Inventory: [{ name: 'Code', description: 'Inventory number', type: 'string' }],
    Service: [
      { name: 'Code', description: 'Service number', type: 'string' },
      { name: 'Owner', description: 'Owner reference', type: 'reference', targetClass: 'Person' },
      { name: 'BlockedOwner', type: 'reference', targetClass: 'Person', _can_read: false },
      { name: 'NotAReference', type: 'string' }
    ],
    Person: [{ name: 'Code', description: 'Person number', type: 'string' }]
  };
  await withFullDesigner({ locale: 'en', section: 'templates', runtimeConfig: defaultRuntimeConfig(), spec,
    attributes: (name) => ({ json: { data: catalog[name] || [] } })
  }, async (page, writes) => {
    await page.locator('[data-action="select-template"][data-code="existing"]').click();
    await page.locator('a[data-designer-section="final-view"]').click();
    const rows = page.locator('#cmdp-view-column-rows [data-view-column-row]');
    const picker = rows.last().locator('[data-catalog-field-picker]');
    const selectedPicker = (value) => rows.filter({ has: page.locator(`[data-catalog-field-picker-value][value="${value}"]`) });
    await selectedPicker('Partner_OwnerCode').getByRole('button', { name: 'Owner reference -> Person number', exact: true }).waitFor();
    await selectedPicker('Partner_BlockedCode').getByRole('button', { name: 'Unavailable: Partner_BlockedCode', exact: true }).waitFor();
    await picker.locator('[data-action="catalog-field-picker-toggle"]').click();
    const search = picker.getByRole('searchbox');
    const options = picker.getByRole('option');
    const values = () => options.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-catalog-field-picker-value')));
    await search.fill('rightCards');
    await options.filter({ hasText: 'Service number' }).waitFor();
    const right = await values();
    assert.ok(right.includes('Partner_Code') && right.includes('Partner_OwnerCode'));
    assert.ok(right.every((name) => name.startsWith('Partner_')));
    for (const value of ['Partner_BlockedCode', 'Partner_InvalidCode', 'Partner_DomainCode', 'Partner_Owner.Code']) {
      assert.ok(!right.includes(value), value);
    }
    await search.fill('leftCards.Code');
    await options.filter({ hasText: 'Inventory number' }).waitFor();
    assert.deepEqual(await values(), ['Code']);
    assert.deepEqual(writes, []);
  });
});

for (const scenario of ['left', 'aliased right', 'mixed sides', 'overwritten class', 'reprojected class']) {
  test(`Designer searches and restores a composed card enrichment only with a copied identity: ${scenario}`, async () => {
    const aliased = scenario === 'aliased right';
    const available = scenario === 'left' || aliased;
    const reprojected = scenario === 'reprojected class';
    const cardClass = aliased ? 'Warehouse' : 'Inventory';
    const classColumn = aliased ? 'RecordKind' : 'Class';
    const idColumn = aliased ? 'RecordKey' : '_id';
    const selector = { kind: 'result', source: 'enriched', idField: 'Site', labelField: 'Site', matchField: 'Site' };
    const spec = {
      version: 1,
      steps: [
        { type: 'selectCards', as: 'leftCards', className: 'Inventory', ...(reprojected ? {
          columns: [{ path: 'Code', as: 'Class' }, { path: 'Class', as: 'CopiedClass' }]
        } : {}) },
        { type: 'selectCards', as: 'rightCards', className: cardClass },
        { type: 'composeRows', as: 'composed', from: 'leftCards', right: 'rightCards', leftKey: 'Code', rightKey: 'Code', columns: [
          'Code', { as: classColumn, from: aliased ? 'right' : 'left', field: reprojected ? 'CopiedClass' : 'Class' },
          { name: idColumn, source: aliased || scenario === 'mixed sides' ? 'right' : 'left', column: '_id' },
          ...(scenario === 'overwritten class' ? [{ name: classColumn, value: 'Inventory' }] : [])
        ] },
        { type: 'enrichRows', as: 'enriched', from: 'composed', ...(aliased ? { classColumn, idColumn } : {}),
          columns: [{ path: 'Region', as: 'Site' }] },
        { type: 'enrichRows', as: 'enrichedView', from: 'enriched', purpose: 'viewComposer', columns: ['Code', 'Site'] }
      ],
      result: { tables: [{ name: 'enrichedView', columns: ['Code'], presentation: { largeTable: { mode: 'key', selector } } }] }
    };
    await withFullDesigner({ locale: 'en', section: 'templates', runtimeConfig: defaultRuntimeConfig(), spec,
      attributes: name => ({ json: { data: name === cardClass ? [{ name: 'Region', description: 'Deployment region', type: 'string' }] : [] } })
    }, async (page, writes) => {
      const field = await openRelationFilter(page);
      if (available) {
        const site = field.locator('option[value="Site"]');
        await site.waitFor({ state: 'attached' });
        assert.equal(await site.textContent(), 'Deployment region (Site)');
        assert.equal(await field.inputValue(), 'Site');
        assert.equal(await field.getAttribute('aria-invalid'), null);
      } else {
        await page.locator('[data-view-large-field-status]').filter({ hasText: 'Site is not available' }).waitFor();
        assert.equal(await field.getAttribute('aria-invalid'), 'true');
        assert.equal(await field.getAttribute('data-view-large-saved-field'), 'Site');
        assert.equal(await field.locator('option[value="Site"]').count(), 0);
      }

      const picker = page.locator('#cmdp-view-column-rows [data-view-column-row]').last().locator('[data-catalog-field-picker]');
      await picker.locator('[data-action="catalog-field-picker-toggle"]').click();
      await picker.getByRole('searchbox').fill('Site');
      const option = picker.getByRole('option').filter({ hasText: 'Deployment region' });
      if (!available) {
        await picker.getByText('No matching fields.', { exact: true }).waitFor();
        assert.equal(await picker.getByRole('option').count(), 0);
        assert.deepEqual(writes, []);
        return;
      }
      await option.waitFor();
      assert.ok((await option.boundingBox()).height > 0);
      assert.equal(await option.getAttribute('data-catalog-field-picker-value'), 'Site');

      await saveRelationFilter(page);
      const saved = writes[0].body.spec;
      const table = saved.result.tables[0];
      assert.deepEqual(validateTemplateSpecForStorage(saved), []);
      assert.deepEqual(table.columns, ['Code']);
      assert.deepEqual(table.presentation.largeTable.selector, selector);

      const enrich = saved.steps.find(step => step.as === selector.source);
      const view = saved.steps.find(step => step.as === table.name);
      const regions = { 1: 'North', 2: 'South', 3: 'North' };
      const composedRows = ['A', 'B', 'C'].map((Code, index) => ({ Code, [classColumn]: cardClass, [idColumn]: index + 1 }));
      const request = async (path) => {
        const id = path.match(new RegExp('/classes/' + cardClass + '/cards/(\\d+)$'))?.[1];
        assert.ok(Object.hasOwn(regions, id), path);
        return { ok: true, statusCode: 200, json: { data: { _id: Number(id), Region: regions[id] } } };
      };
      const limits = { maxRows: 10 };
      const result = await executeEnrichRows(request, enrich, {}, { composed: { rows: composedRows } }, limits);
      const output = await executeEnrichRows(request, view, {}, { enriched: result }, limits);
      const index = buildLargeTableIndex({ ...table, rows: output.rows.map(({ Code }) => ({ Code })) }, result.rows, {
        matchValues: output.rows.map(row => row[selector.matchField])
      });
      const { items } = queryLargeTablePage(index, { op: 'options' });
      assert.deepEqual(items.map(({ label }) => label), ['North', 'South']);
      assert.deepEqual(queryLargeTablePage(index, { op: 'rows', key: items[0].key }).table.rows, [{ Code: 'A' }, { Code: 'C' }]);
    });
  });
}

test('Designer simple large-table selection produces distinct non-empty options and filters matching rows', async () => {
  await withPage(async (page) => {
    const { field } = await openSimpleLargeTable(page);
    await field.selectOption('Region', { timeout: 5000 });
    const spec = await page.evaluate(() => readEditorPayload().spec);
    const table = spec.result.tables[0];
    const sources = {
      items: [
        { Code: 'A', Region: 'North' }, { Code: 'B', Region: 'South' }, { Code: 'C', Region: 'North' },
        { Code: 'D', Region: '' }, { Code: 'E', Region: null }
      ]
    };
    const { selector } = table.presentation.largeTable;
    const tableSource = spec.steps.find((step) => step.as === table.name).from;
    const sourceRows = sources[tableSource];
    const index = buildLargeTableIndex({ ...table, rows: sourceRows.map(({ Code }) => ({ Code })) }, sources[selector.source], {
      matchValues: sourceRows.map((row) => row[selector.matchField])
    });
    const options = queryLargeTablePage(index, { op: 'options' });
    assert.equal(options.total, 2);
    assert.deepEqual(options.items.map(({ label }) => label), ['North', 'South']);
    const north = queryLargeTablePage(index, { op: 'rows', key: options.items[0].key });
    assert.deepEqual(north.table.rows, [{ Code: 'A' }, { Code: 'C' }]);
  });
});

async function simpleFieldHelp(page) {
  const { mode, field } = await openSimpleLargeTable(page);
  const help = page.locator('.field-help-button').and(page.getByRole('button', {
    name: ru.fieldHelpAria.replace('{label}', ru.viewLargeSimpleField),
    exact: true
  }));
  assert.equal(await help.isVisible(), true);
  const tooltipId = await help.getAttribute('aria-describedby');
  assert.ok(tooltipId);
  const tooltip = page.locator(`[id="${tooltipId}"][role="tooltip"]`);
  assert.equal((await tooltip.textContent()).trim(), ru.viewLargeSimpleFieldHelp);
  await help.evaluate((button) => button.scrollIntoView({ block: 'center' }));
  return { mode, field, help, tooltip };
}

async function assertHelpInViewport(page, help, tooltip) {
  await tooltip.waitFor({ state: 'visible', timeout: 5000 });
  const [anchor, box] = await Promise.all([help.boundingBox(), tooltip.boundingBox()]);
  const viewport = page.viewportSize();
  assert.ok(box && box.width > 0 && box.height > 0 &&
    box.x >= 0 && box.y >= 0 && box.x + box.width <= viewport.width && box.y + box.height <= viewport.height,
    JSON.stringify({ box, viewport }));
  assert.ok(anchor && box.x < anchor.x + anchor.width && box.x + box.width > anchor.x &&
    (Math.abs(box.y - anchor.y - anchor.height) <= 8 || Math.abs(box.y + box.height - anchor.y) <= 8),
    JSON.stringify({ box, anchor }));
}

async function assertHelpHidesOffscreen(page, help, tooltip) {
  await help.evaluate((button) => {
    button.closest('section').style.marginTop = '120vh';
    window.scrollTo(0, 0);
  });
  await page.waitForFunction((id) => document.getElementById(id).previousElementSibling.getBoundingClientRect().top >= innerHeight,
    await tooltip.getAttribute('id'));
  await tooltip.waitFor({ state: 'hidden', timeout: 5000 });
  assert.equal(await help.evaluate((button) => document.activeElement === button), true);
}

test('Designer field help supports desktop hover and Escape without moving controls or losing focus', async () => {
  await withPage(async (page) => {
    const { field, help, tooltip } = await simpleFieldHelp(page);
    const before = await field.boundingBox();
    assert.ok(before && before.width > 0 && before.height > 0);
    assert.equal(await tooltip.isVisible(), false);
    await help.hover();
    await assertHelpInViewport(page, help, tooltip);
    assert.deepEqual(await field.boundingBox(), before);
    await page.mouse.move(0, 0);
    await tooltip.waitFor({ state: 'hidden', timeout: 5000 });
    await help.focus();
    await assertHelpInViewport(page, help, tooltip);
    await help.press('Escape');
    await tooltip.waitFor({ state: 'hidden', timeout: 5000 });
    assert.equal(await help.evaluate((button) => document.activeElement === button), true);
    assert.deepEqual(await field.boundingBox(), before);
    await help.click();
    await assertHelpInViewport(page, help, tooltip);
    await assertHelpHidesOffscreen(page, help, tooltip);
  });
});

test('Designer field help is tappable on mobile without overflow or a layout shift', async () => {
  await withPage(async (page) => {
    const { mode, field, help, tooltip } = await simpleFieldHelp(page);
    assert.equal(await page.evaluate(() => matchMedia('(hover: none)').matches), true);
    assert.equal(await tooltip.isVisible(), false);
    const [modeBox, fieldBox, helpBox] = await Promise.all([mode.boundingBox(), field.boundingBox(), help.boundingBox()]);
    for (const box of [modeBox, fieldBox, helpBox]) {
      assert.ok(box && box.x >= 0 && box.x + box.width <= 390 && box.height >= 44, JSON.stringify(box));
    }
    assert.ok(helpBox.width >= 44);
    assert.ok(modeBox.y + modeBox.height <= fieldBox.y);
    await help.tap();
    await assertHelpInViewport(page, help, tooltip);
    assert.deepEqual(await field.boundingBox(), fieldBox);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await help.tap();
    await tooltip.waitFor({ state: 'hidden', timeout: 5000 });
    await help.tap();
    await assertHelpInViewport(page, help, tooltip);
    await assertHelpHidesOffscreen(page, help, tooltip);
  }, { width: 390, height: 844 }, { hasTouch: true, isMobile: true });
});

test('Designer saves, previews and transfers large-table settings on the result table only', async () => {
  await withPage(async (page) => {
    await selectOriginal(page);
    await page.evaluate(() => {
      window.lang = 'ru';
      state.selectedTemplate.spec = {
        version: 1, params: { parentId: { type: 'integer' } },
        steps: [{ type: 'selectCards', as: 'items', className: 'Item' }, { type: 'selectCards', as: 'parents', className: 'Parent' }],
        result: { tables: [{ name: 'items', columns: ['Source', 'Parent', 'Protocol', 'Port', 'Owner', 'Count'] }] }
      };
      state.designerSection = 'view';
      renderDesigner();
    });
    const large = page.locator('#cmdp-view-large-table');
    const mode = large.getByRole('combobox', { name: 'Просмотр строк' });
    const field = (name) => large.locator(`[data-view-large-field="${name}"]`);
    const reduction = (column) => large.locator(`[data-view-large-reduction="${column}"]`);
    const pickerToggle = (name) => field(name).locator('..').locator('[data-action="catalog-field-picker-toggle"]');
    async function pick(name, value) {
      const picker = field(name).locator('..');
      await pickerToggle(name).click();
      const classPicker = await picker.getAttribute('data-catalog-class-picker') !== null;
      if (!classPicker) assert.equal(await picker.getByRole('option').count(), 0);
      await picker.getByRole(classPicker ? 'combobox' : 'searchbox').fill(value);
      await picker.locator(`[role="option"][data-catalog-field-picker-value="${value}"]`).click();
      assert.equal(await field(name).inputValue(), value);
    }
    assert.equal(await mode.inputValue(), '');
    assert.equal(await large.locator('[data-view-large-details]').isVisible(), false);
    await mode.selectOption('all');
    assert.equal(await field('kind').count(), 0);
    await large.getByRole('button', { name: /Колонки ключа группировки/ }).click();
    await large.getByRole('checkbox', { name: 'Source' }).check();
    await large.getByRole('checkbox', { name: 'Parent' }).check();
    await large.getByRole('button', { name: /Колонки ключа группировки/ }).click();
    await reduction('Count').locator('[data-view-large-reduction-kind]').selectOption('count');
    await reduction('Owner').locator('[data-view-large-reduction-kind]').selectOption('unique');
    await reduction('Owner').locator('[data-view-large-separator]').fill(' | ');
    await reduction('Protocol').locator('[data-view-large-reduction-kind]').selectOption('tuples');
    assert.equal(await reduction('Source').count(), 0);
    const tuple = reduction('Protocol').locator('[data-view-large-tuple-field]');
    await tuple.nth(0).selectOption('Protocol');
    const all = await page.evaluate(() => readEditorPayload().spec.result.tables[0].presentation.largeTable);
    assert.equal(all.mode, 'all');
    assert.equal(all.selector, undefined);
    assert.deepEqual(all.reductions.find((rule) => rule.kind === 'tuples').fields, ['Protocol']);
    await tuple.nth(1).selectOption('Port');
    await reduction('Protocol').locator('[data-view-large-separator]').fill('; ');

    await mode.selectOption('key');
    const selectorMode = large.locator('#cmdp-view-large-selector-mode');
    await selectorMode.selectOption('advanced', { timeout: 5000 });
    await field('kind').selectOption('class');
    assert.equal(await field('kind').inputValue(), 'class');
    assert.equal(await pickerToggle('idField').isDisabled(), true);
    await assert.rejects(page.evaluate(() => readEditorPayload()), /Источник вариантов/);
    await pick('source', 'Parent');
    await pick('idField', '_id');
    await field('kind').selectOption('result');
    assert.equal(await field('idField').inputValue(), '');
    await field('source').selectOption('parents');
    await pick('matchField', 'HiddenParentId');
    await field('parameter').selectOption('parentId');
    await pick('idField', '_id');
    await pick('labelField', 'Description');
    assert.ok((await mode.boundingBox()).height >= 44);
    const matchBox = await pickerToggle('matchField').boundingBox();
    assert.ok(matchBox && matchBox.x + matchBox.width <= 390);
    const expected = { mode: 'key', selector: { kind: 'result', source: 'parents', idField: '_id', labelField: 'Description', matchField: 'HiddenParentId', parameter: 'parentId' },
      groupKeys: ['Source', 'Parent'], reductions: [{ column: 'Protocol', kind: 'tuples', fields: ['Protocol', 'Port'], separator: '; ' },
        { column: 'Owner', kind: 'unique', separator: ' | ' }, { column: 'Count', kind: 'count' }] };
    await page.locator('[data-action="draft-preview"]').click();
    await page.waitForFunction(() => state.designerSection === 'run');
    await button(page, 'export').click();
    await page.waitForFunction(() => evidence.downloads.length === 1);
    await page.locator('[data-action="save-template"]').click();
    await page.waitForFunction(() => evidence.requests.length === 3 && !state.savingTemplate);
    for (const spec of await page.evaluate(() => [evidence.requests[0].body.template.spec, evidence.downloads[0].template.spec, evidence.requests[2].body.spec])) {
      assert.deepEqual(spec.result.tables[0].presentation.largeTable, expected);
      assert.equal(spec.result.presentation?.tables?.[0]?.largeTable, undefined);
      assert.equal(spec.visualModels[0].output.largeTable, undefined);
      assert.ok(spec.steps.at(-1).columns.some((column) => column.path === 'HiddenParentId'));
      assert.equal(spec.result.tables[0].columns.includes('HiddenParentId'), false);
    }
    await page.evaluate(() => { hydrateDesignerStateFromTemplate(); state.designerSection = 'view'; renderDesigner(); });
    assert.equal(await mode.inputValue(), 'key');
    assert.equal(await selectorMode.inputValue(), 'advanced');
    assert.equal(await tuple.nth(1).inputValue(), 'Port');
    for (const [name, value] of Object.entries(expected.selector)) {
      assert.equal(await field(name).inputValue(), value, name);
    }
    await large.locator('.view-large-advanced > summary').click();
    assert.equal(await pickerToggle('matchField').isVisible(), false);
    assert.deepEqual(await page.evaluate(() => readEditorPayload().spec.result.tables[0].presentation.largeTable), expected);
    await mode.selectOption('');
    await page.locator('[data-action="save-template"]').click();
    await page.waitForFunction(() => evidence.requests.length === 4 && !state.savingTemplate);
    assert.equal(await page.evaluate(() => evidence.requests[3].body.spec.result.tables[0].presentation?.largeTable), undefined);
  }, { width: 390, height: 844 });
});

test('Designer separates Publication and Run actions and switches static mode in the draft without saving', async () => {
  const spec = { version: 1, publish: { mode: 'dynamicUser' } };
  await withFullDesigner({ locale: 'ru', section: 'templates', runtimeConfig: defaultRuntimeConfig(), spec }, async (page, writes) => {
    const actionbar = page.locator('.designer-actionbar');
    const action = (name) => actionbar.locator(`[data-action="${name}"]`);
    const open = (section) => page.locator(`a[data-designer-section="${section}"]`).click();
    const publish = action('publish-snapshot');
    const mode = page.locator('#cmdp-publish-mode');
    const dynamicHint = page.locator('#cmdp-publication-dynamic-hint');
    const launch = actionbar.locator('#cmdp-run-launch-url');
    const assertActions = async (expected) => {
      assert.deepEqual(await actionbar.locator('button[data-action]:visible').evaluateAll(
        (buttons) => buttons.map((button) => button.dataset.action)), expected);
    };

    await page.locator('[data-action="select-template"][data-code="existing"]').click();
    await open('cache');
    await assertActions(['save-template']);
    await open('publication');
    await page.locator('#cmdp-publication-editor').getByRole('heading', { name: 'Публикация', exact: true }).waitFor();
    assert.equal(await mode.inputValue(), 'dynamicUser');
    assert.equal(await dynamicHint.isVisible(), true);
    assert.equal(await publish.isVisible(), false, 'publish action must be hidden in the initial dynamic mode');
    await assertActions(['save-template', 'clear-template-cache']);
    assert.equal(await action('save-template').innerText(), 'Сохранить шаблон');
    assert.equal(await launch.count(), 0);

    await mode.selectOption('staticSnapshot');
    assert.equal(await dynamicHint.isVisible(), false);
    assert.equal(await publish.isVisible(), true);
    const button = publish.and(actionbar.getByRole('button', { name: 'Опубликовать статический снимок', exact: true }));
    assert.equal(await button.isVisible(), true);
    const bounds = await button.boundingBox();
    assert.ok(bounds?.width > 0 && bounds?.height > 0);
    await assertActions(['save-template', 'publish-snapshot', 'clear-template-cache']);

    await mode.selectOption('dynamicUser');
    assert.equal(await dynamicHint.isVisible(), true);
    assert.equal(await publish.isVisible(), false, 'publish action must be hidden again after switching to dynamic mode');
    await assertActions(['save-template', 'clear-template-cache']);

    await open('run');
    await assertActions(['draft-validate', 'visualize-editor', 'force-refresh-editor']);
    assert.equal(await action('draft-validate').innerText(), 'Проверить черновик');
    assert.equal(await action('visualize-editor').innerText(), 'Прогнать черновик');
    assert.equal(await action('force-refresh-editor').innerText(), 'Обновить кэш сохранённого отчёта');
    assert.equal(new URL(await launch.getAttribute('href'), page.url()).pathname, '/cmdbuild/dynamicpages/ui/run/existing');
    await open('publication');
    assert.equal(await mode.inputValue(), 'dynamicUser', 'the last local mode survives navigation');
    assert.deepEqual(writes, []);
  });
});

for (const mode of ['dynamicUser', 'staticSnapshot']) {
  test(`Designer clears only the saved template cache using Publication parameters (${mode})`, async () => {
    const expectedSpecHash = 'a'.repeat(64);
    const spec = { version: 1, params: { site: { type: 'integer', default: 42 } },
      publish: { mode, warningAccepted: true } };
    const templateList = [{ ...original, canUpdate: true, specHash: expectedSpecHash, spec }];
    await withFullDesigner({ locale: 'ru', section: 'templates', root: 'Root_A', runtimeConfig: defaultRuntimeConfig(), templateList }, async (page, writes) => {
      const mutations = [];
      page.on('request', (request) => {
        if (['POST', 'PUT', 'DELETE'].includes(request.method())) mutations.push(request);
      });
      const endpoint = '**/templates/existing/cache/clear?*';
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      await page.route(endpoint, async (route) => {
        await gate;
        await route.fulfill({ json: { success: true, action: 'clear-template-cache', mode, message: 'Server response' } });
      });
      try {
        await page.locator('[data-action="select-template"][data-code="existing"]').click();
        await page.locator('a[data-designer-section="publication"]').click();
        const clear = page.getByRole('button', { name: 'Очистить кэш для шаблона', exact: true });
        const save = page.locator('[data-action="save-template"]');
        assert.equal(await clear.isEnabled(), true);
        await page.locator('[data-run-param-field="site"]').fill('27');
        if (mode === 'staticSnapshot') {
          const cancelled = page.waitForEvent('dialog').then(async (dialog) => {
            assert.match(dialog.message(), /для всех читателей/u);
            await dialog.dismiss();
          });
          await Promise.all([cancelled, clear.click()]);
          assert.deepEqual(mutations, []);
        }
        if (mode === 'staticSnapshot') page.once('dialog', (dialog) => dialog.accept());
        const posted = page.waitForRequest((request) => new URL(request.url()).pathname.endsWith('/cache/clear'));
        await clear.click();
        const request = await posted;
        assert.equal(request.method(), 'POST');
        assert.equal(new URL(request.url()).searchParams.get('root'), 'Root_A');
        assert.equal(request.headers()['x-cmdbdynamicpages-csrf'], 'test-csrf');
        assert.deepEqual(request.postDataJSON(), { expectedSpecHash, params: { site: 27 } });
        assert.equal(await clear.isDisabled(), true);
        assert.equal(await save.isDisabled(), true, 'do not race an explicit save with cache maintenance');
        release();
        await page.getByText(mode === 'staticSnapshot' ? 'Статический снимок пересобран для всех читателей.' : 'Кэш шаблона очищен.',
          { exact: true }).waitFor();
        assert.equal(await clear.isEnabled(), true);
        assert.deepEqual(mutations.map((entry) => new URL(entry.url()).pathname), ['/cmdbuild/custom-api/templates/existing/cache/clear']);
        assert.deepEqual(writes, []);

        await page.locator('#cmdp-publish-params-mode').selectOption('ignore');
        await clear.and(page.locator(':disabled')).waitFor();
        assert.match(await page.locator('#cmdp-publication-cache-clear-blocked').innerText(), /Сохраните шаблон/u);
        assert.equal(mutations.length, 1, 'dirty publication settings must not trigger another request');
      } finally {
        release();
      }
    });
  });
}

for (const failure of ['commit-unconfirmed', 'connection-lost']) {
  test(`Designer checks the current snapshot before repeating an unconfirmed cache clear (${failure})`, async () => {
    const spec = { version: 1, params: { site: { type: 'integer', default: 42 } },
      publish: { mode: 'staticSnapshot', paramsMode: 'exact', warningAccepted: true } };
    const specHash = 'a'.repeat(64);
    const templateList = [{ ...original, canUpdate: true, specHash, spec }];
    await withFullDesigner({ locale: 'en', section: 'templates', root: 'Root_A', runtimeConfig: defaultRuntimeConfig(), templateList }, async (page, writes) => {
      let posts = 0;
      let checks = 0;
      let readUrl;
      await page.route('**/templates/existing/cache/clear?*', (route) => {
        posts++;
        if (failure === 'connection-lost') return route.abort();
        return route.fulfill({ status: 503, json: { success: false, action: 'publish', code: 'snapshot_commit_outcome_unknown' } });
      });
      await page.route('**/public-snapshots/existing/run?*', (route) => {
        readUrl = new URL(route.request().url());
        if (++checks === 1) return route.fulfill({ status: 503, json: { success: false } });
        return route.fulfill({ json: { success: true, action: 'run', snapshotFound: true, template: { code: 'existing' },
          params: { site: 27 }, result: { tables: [] }, cache: { enabled: true, scope: 'staticSnapshot', status: 'snapshot-hit',
            sharedAcrossUsers: true, backend: 'memory', key: 'a'.repeat(16), specHash, paramsHash: 'b'.repeat(64),
            publishedAt: '2026-01-01T00:00:00Z', snapshotRevision: 'd'.repeat(64) } } });
      });
      await page.locator('[data-action="select-template"][data-code="existing"]').click();
      await page.locator('a[data-designer-section="publication"]').click();
      await page.locator('[data-run-param-field="site"]').fill('27');
      const clear = page.getByRole('button', { name: 'Clear template cache', exact: true });
      const publish = page.locator('[data-action="publish-snapshot"]');
      const check = page.locator('[data-action="check-current-snapshot"]');
      page.once('dialog', (dialog) => dialog.accept());
      await clear.click();
      await check.waitFor();
      assert.equal(await clear.isDisabled(), true);
      assert.equal(await publish.isDisabled(), true);
      await page.locator('[data-run-param-field="site"]').fill('99');
      const failed = page.waitForResponse((response) => response.status() === 503 && response.url().includes('/public-snapshots/'));
      await check.click();
      await failed;
      await check.and(page.locator('[aria-disabled="false"]')).waitFor();
      assert.equal(await clear.isDisabled(), true);
      await check.click();
      await check.waitFor({ state: 'detached' });
      assert.equal(await clear.isEnabled(), true);
      assert.equal(readUrl.searchParams.get('root'), 'Root_A');
      assert.match(readUrl.searchParams.get('snapshotParams'), /27/);
      assert.equal(posts, 1, 'checking does not replay the mutation');
      assert.deepEqual(writes, []);
    });
  });
}

test('Designer requires confirmed template update permission to clear its cache', async () => {
  const spec = { version: 1 };
  const templateList = [{ ...original, canUpdate: false, specHash: 'a'.repeat(64), spec }];
  await withFullDesigner({ locale: 'en', section: 'templates', runtimeConfig: defaultRuntimeConfig(), templateList }, async (page) => {
    await page.locator('[data-action="select-template"][data-code="existing"]').click();
    await page.locator('a[data-designer-section="publication"]').click();
    const clear = page.getByRole('button', { name: 'Clear template cache', exact: true });
    assert.equal(await clear.isDisabled(), true);
    assert.match(await page.locator('#cmdp-publication-cache-clear-blocked').innerText(), /permission to update this template/);
  });
});

test('Designer publication defaults to personal and publishes without extra consent', async () => {
  await withPage(async (page) => {
    await selectOriginal(page);
    await page.evaluate(() => {
      state.selectedTemplate.spec.publish = { mode: 'staticSnapshot', warningAccepted: true };
      state.designerSection = 'publication';
      renderDesigner();
    });
    const mode = page.getByRole('combobox', { name: 'Refresh from the report' });
    assert.equal(await mode.inputValue(), 'personal');
    assert.equal(await page.locator('#cmdp-publish-shared-refresh-warning').isVisible(), false);
    await page.locator('[data-action="publish-snapshot"]').click();
    await page.waitForFunction(() => evidence.requests.length === 4 && !state.savingTemplate &&
      templatePublicationNotice()?.snapshotRead?.status === 'snapshotReadAvailable');
    const { requests: [save, baseline, publish, read], errors } = await page.evaluate(() => evidence);
    assert.deepEqual(errors, []);
    assert.equal(save.body.spec.publish.refreshMode, 'personal');
    assert.equal(Object.hasOwn(save.body.spec.publish, 'sharedRefreshAccepted'), false);
    assert.equal(baseline.path, '/api/templates/existing/publish?root=Root_A');
    assert.equal(baseline.method ?? 'GET', 'GET');
    assert.equal(baseline.body, undefined);
    assert.equal(publish.path, '/api/templates/existing/publish?root=Root_A');
    assert.equal(publish.timeoutMs, 70000);
    assert.deepEqual(publish.body, { params: {}, savedSpecHash: 'a'.repeat(64), publishBaseline: 'c'.repeat(64) });
    assert.equal(read.path, '/api/public-snapshots/existing/run?root=Root_A&cmdpTableShell=1');
    assert.equal(read.method ?? 'GET', 'GET');
  });
});

test('Designer blocks publication during draft deactivation and until a saved inactive template is reactivated', async () => {
  const spec = { version: 1, publish: { mode: 'staticSnapshot', warningAccepted: true } };
  await withFullDesigner({ locale: 'en', section: 'templates', runtimeConfig: defaultRuntimeConfig(), spec }, async (page, writes) => {
    const open = (name) => page.locator(`a[data-designer-section="${name}"]`).click();
    const active = page.locator('#cmdp-active');
    const publish = page.locator('[data-action="publish-snapshot"]');
    const notice = page.locator('#cmdp-publication-inactive');
    const save = async () => {
      const done = page.waitForResponse((response) => response.request().method() === 'PUT');
      await page.locator('[data-action="save-template"]').click();
      await done;
      await page.waitForFunction(() => !document.querySelector('[data-action="save-template"]')?.disabled);
    };
    await page.locator('[data-action="select-template"][data-code="existing"]').click();
    await open('publication');
    assert.equal(await publish.isEnabled(), true);
    await open('template');
    await active.uncheck();
    await open('publication');
    assert.equal(await publish.isDisabled(), true);
    assert.equal(await notice.isVisible(), true);
    assert.match(await notice.innerText(), /turned off in the draft/);
    assert.equal(await publish.getAttribute('title'), await notice.innerText());
    assert.equal(writes.length, 0);

    await open('template');
    await save();
    assert.equal(await active.isVisible(), true, 'PUT stays on the Template page');
    assert.equal(writes[0].body.active, false);
    await active.check();
    await open('publication');
    assert.equal(await publish.isDisabled(), true);
    assert.match(await notice.innerText(), /template is inactive.*save/);
    await open('template');
    await save();
    assert.equal(await active.isVisible(), true);
    assert.equal(writes[1].body.active, true);
    await open('publication');
    assert.equal(await publish.isEnabled(), true);
    assert.equal(await notice.isVisible(), false);
  });
});

test('Designer publication gates shared refresh and clears consent when switched away', async () => {
  await withPage(async (page) => {
    await selectOriginal(page);
    await page.evaluate(() => {
      window.lang = 'ru';
      state.designerSection = 'publication';
      renderDesigner();
    });
    const runtimeMode = page.locator('#cmdp-publish-mode');
    const refreshMode = page.getByRole('combobox', { name: 'Обновление из отчёта' });
    const warning = page.locator('#cmdp-publish-shared-refresh-warning');
    const consent = page.getByRole('checkbox', { name: 'Разрешаю пользователям с правом публикации заменять общий снимок из отчёта' });
    const save = page.locator('[data-action="save-template"]');
    const apply = page.locator('[data-action="apply-publication"]');
    const publish = page.locator('[data-action="publish-snapshot"]');

    assert.equal(await refreshMode.isVisible(), false);
    await runtimeMode.selectOption('staticSnapshot');
    await page.locator('#cmdp-publish-warning-accepted').check();
    await refreshMode.selectOption({ label: 'Общий снимок' });
    assert.match(await warning.textContent(), /CMDBuild.*анонимных читателей/);
    for (const target of [refreshMode, warning, consent.locator('..')]) {
      const box = await target.boundingBox();
      assert.ok(box && box.x >= 0 && box.x + box.width <= 390 && box.height > 0);
    }
    assert.ok((await refreshMode.boundingBox()).height >= 44);
    assert.ok((await consent.locator('..').boundingBox()).height >= 44);
    assert.equal(await consent.getAttribute('aria-describedby'), 'cmdp-publish-shared-refresh-warning');
    assert.equal(await consent.isChecked(), false);
    for (const action of [apply, save, publish]) assert.equal(await action.isDisabled(), true);
    await page.evaluate(() => saveTemplate());
    assert.equal(await page.evaluate(() => evidence.requests.length), 0);
    assert.match(await page.evaluate(() => evidence.errors.at(-1)), /Подтвердите обновление общего снимка/);

    await consent.focus();
    await consent.press('Space');
    for (const action of [apply, save, publish]) assert.equal(await action.isEnabled(), true);
    await apply.click();
    assert.equal(await consent.isChecked(), true);
    assert.equal(await page.evaluate(() => evidence.requests.length), 0);
    await save.click();
    await page.waitForFunction(() => evidence.requests.length === 1 && !state.savingTemplate);
    assert.deepEqual(await page.evaluate(() => evidence.requests[0].body.spec.publish), {
      mode: 'staticSnapshot', paramsMode: 'exact', warningAccepted: true, publicD2Source: false,
      refreshMode: 'shared', sharedRefreshAccepted: true
    });
    await page.evaluate(() => renderDesigner());
    assert.equal(await consent.isChecked(), true);

    await refreshMode.selectOption('personal');
    assert.equal(await warning.isVisible(), false);
    assert.equal(await page.locator('#cmdp-publish-shared-refresh-accepted').isChecked(), false);
    await refreshMode.selectOption('shared');
    assert.equal(await consent.isChecked(), false);
    assert.equal(await save.isDisabled(), true);
    await consent.check();
    await runtimeMode.selectOption('dynamicUser');
    assert.equal(await refreshMode.isVisible(), false);
    await runtimeMode.selectOption('staticSnapshot');
    assert.equal(await refreshMode.inputValue(), 'personal');
    assert.equal(await publish.isEnabled(), true);
    await save.click();
    await page.waitForFunction(() => evidence.requests.length === 2 && !state.savingTemplate);
    const config = await page.evaluate(() => evidence.requests[1].body.spec.publish);
    assert.equal(config.refreshMode, 'personal');
    assert.equal(Object.hasOwn(config, 'sharedRefreshAccepted'), false);
  }, { width: 390, height: 844 });
});

test('export captures unsaved definition, schemas, diagram and assistant prompts through Save snapshot without DB writes', async () => {
  await withPage(async (page) => {
    await selectOriginal(page);
    await page.evaluate(() => { state.designerSection='diagram'; });
    await page.locator('#cmdp-description').fill('Unsaved description');
    await page.locator('#cmdp-spec').fill('{"version":1,"unsaved":"current"}');
    await page.locator('#cmdp-params-schema').fill('{"params":"unsaved"}');
    await page.locator('#cmdp-result-schema').fill('{"result":"unsaved"}');
    await page.locator('#diagram-edit').fill('Unsaved diagram');
    await page.locator('#assistant-prompt').fill('Unsaved prompt');
    await button(page, 'export').click();
    await page.waitForFunction(() => evidence.downloads.length === 1);
    const evidence = await page.evaluate(() => window.evidence);
    assert.equal(evidence.requests.length, 1);
    const request = evidence.requests[0];
    assert.equal(request.path, '/api/template-transfer/export?root=Root_A');
    assert.equal(request.method, 'POST');
    assert.equal(request.body.template.description, 'Unsaved description');
    assert.equal(request.body.template.spec.unsaved, 'current');
    assert.equal(request.body.template.spec.result.diagrams[0].label, 'Unsaved diagram');
    assert.equal(request.body.template.spec.authoring.assistant.diagramIntentPrompt, 'Unsaved prompt');
    assert.deepEqual(request.body.template.paramsSchema, {params:'unsaved'});
    assert.deepEqual(request.body.template.resultSchema, {result:'unsaved'});
    assert.equal(request.body.templateRef.baseSpecHash, 'base-hash');
    assert.deepEqual(evidence.downloads[0].template, request.body.template);
    assert.equal(await page.locator('#cmdp-description').inputValue(), 'Unsaved description');
  });
});

test('ready new import defaults to active on staging, respects opt-out and writes only on Save', async () => {
  for (const viewport of [{width:1280,height:1000},{width:390,height:844}]) {
    await withPage(async (page) => {
      assert.ok(await page.locator('#cmdp-template-transfer').isVisible());
      const box = await button(page, 'export').boundingBox();
      assert.ok(box && box.width > 60 && box.height >= 32 && box.x >= 0 && box.x + box.width <= viewport.width);
      await importFile(page);
      await page.locator('#cmdp-transfer-code').fill('custom-code');
      await page.locator('#cmdp-transfer-description').fill('Custom description');
      await prepare(page);
      assert.equal(await page.evaluate(() => state.selectedTemplate), null);
      assert.equal(await page.evaluate(() => evidence.requests.length), 1);
      const body = await page.evaluate(() => evidence.requests[0].body);
      assert.equal(body.mode, 'new');assert.equal(body.targetCode,'custom-code');assert.equal(body.description,'Custom description');
      page.once('dialog', (dialog) => dialog.dismiss());
      await button(page, 'stage').click();
      assert.equal(await page.evaluate(() => state.selectedTemplate), null);
      page.once('dialog', (dialog) => dialog.accept());
      await button(page, 'stage').click();
      const staged = await page.evaluate(() => state.selectedTemplate);
      assert.equal(staged.active, true);assert.equal(staged.id, undefined);assert.equal(staged.owner, undefined);assert.equal(staged.specHash, undefined);
      const active = page.getByRole('checkbox', { name: 'Active', exact: true });
      assert.equal(await active.isChecked(), true);
      assert.deepEqual(staged.spec, template.spec);
      assert.match(await page.locator('#cmdp-template-transfer').innerText(), /Imported, not saved/);
      assert.equal(await page.evaluate(() => evidence.requests.length), 1);
      const optOut = viewport.width < 500;
      if (optOut) await active.uncheck();
      await page.locator('[data-action="save-template"]').click();
      await page.waitForFunction(() => evidence.requests.length === 2);
      const saved = await page.evaluate(() => evidence.requests[1]);
      assert.equal(saved.method,'POST');assert.equal(saved.path,'/api/templates?root=Root_A');assert.equal(saved.body.active,!optOut);
      assert.equal(saved.body.transferCreate, true);
      await page.screenshot({path:'/tmp/cmdp-template-transfer-' + viewport.width + '.png',fullPage:true});
    }, viewport);
  }
});

test('replace retains target identity, history, activity and baseline; cancel leaves unsaved editor untouched', async () => {
  await withPage(async (page) => {
    await selectOriginal(page);
    await page.route('**/template-transfer/prepare?**', (route) => route.fulfill({json:replacementReady}));
    await page.locator('#cmdp-description').fill('Unsaved existing description');
    await importFile(page);
    await page.locator('#cmdp-transfer-mode').selectOption('replace');
    await prepare(page);
    assert.equal(await page.locator('#cmdp-description').inputValue(),'Unsaved existing description');
    await button(page, 'cancel').click();
    assert.equal(await page.locator('#cmdp-description').inputValue(),'Unsaved existing description');
    assert.equal(await page.evaluate(() => state.templateTransfer.prepared),null);
    await importFile(page);
    await page.locator('#cmdp-transfer-mode').selectOption('replace');
    await prepare(page);
    const body=await page.evaluate(() => evidence.requests.at(-1).body);
    assert.equal(body.baseSpecHash,'base-hash');assert.equal(body.targetCode,'existing');
    page.once('dialog', dialog => dialog.accept());
    await button(page, 'stage').click();
    const staged=await page.evaluate(() => state.selectedTemplate);
    for (const key of ['id','code','active','specHash','owner','updatedAt','version']) assert.deepEqual(staged[key],original[key],key);
    assert.equal(await page.locator('#cmdp-active').isDisabled(), true);
    assert.deepEqual(await page.evaluate(() => state.templateVersions),[]);
    assert.equal(staged.description,template.description);
    assert.equal(await page.evaluate(() => evidence.requests.length),2);
    await page.locator('[data-action="save-template"]').click();
    await page.waitForFunction(() => evidence.requests.length === 3);
    const save=await page.evaluate(() => evidence.requests.at(-1));
    assert.equal(save.method,'PUT');
    assert.deepEqual(save.body.transferReplace,{targetId:original.id,revision:targetRevision});
    assert.equal(Object.hasOwn(save.body,'expectedSpecHash'),false);
    assert.equal(Object.hasOwn(save.body,'active'),false);
  });
});

test('ready replacement does not activate an inactive target', async () => {
  await withPage(async (page) => {
    await selectOriginal(page, { ...original, active: false });
    await page.route('**/template-transfer/prepare?**', route => route.fulfill({ json: replacementReady }));
    await importFile(page);
    await page.locator('#cmdp-transfer-mode').selectOption('replace');
    await prepare(page);
    page.once('dialog', dialog => dialog.accept());
    await button(page, 'stage').click();
    const active = page.getByRole('checkbox', { name: 'Active', exact: true });
    assert.equal(await active.isDisabled(), true);
    assert.equal(await active.isChecked(), false);
    await page.locator('[data-action="save-template"]').click();
    await page.waitForFunction(() => evidence.requests.length === 2);
    const save = await page.evaluate(() => evidence.requests.at(-1));
    assert.equal(save.method, 'PUT');
    assert.deepEqual(save.body.transferReplace, { targetId: original.id, revision: targetRevision });
    assert.equal(Object.hasOwn(save.body, 'active'), false);
    assert.equal(Object.hasOwn(save.body, 'transferCreate'), false);
  });
});

test('activation rejection keeps staged new import available for inactive Save', async () => {
  await withPage(async (page) => {
    let rejectInactive = true;
    await page.route('**/templates?**', route => {
      if (route.request().postDataJSON().active) {
        return route.fulfill({ status: 422, json: { success: false, code: 'template_activation_incomplete',
          errors: [{ path: '$.spec.steps[0]', message: 'Class missing at save' }] } });
      }
      if (rejectInactive) return route.fulfill({ status: 503, json: { success: false, code: 'temporarily_unavailable' } });
      return route.fallback();
    });
    await importFile(page);
    await prepare(page);
    page.once('dialog', dialog => dialog.accept());
    await button(page, 'stage').click();
    await page.locator('#cmdp-description').fill('Keep this import');
    const save = page.locator('[data-action="save-template"]');
    await save.click();
    await page.locator('#cmdp-transfer-save-issues').getByText(/Class missing at save/).waitFor();
    assert.match(await page.locator('#cmdp-transfer-message').innerText(), /not ready for activation/);
    assert.equal(await page.locator('#cmdp-description').inputValue(), 'Keep this import');
    assert.equal(await page.locator('#cmdp-active').isChecked(), true);
    assert.equal(await page.evaluate(() => state.selectedTemplate.id), undefined);
    await page.locator('#cmdp-active').uncheck();
    await page.locator('#cmdp-transfer-save-issues').getByText(/Class missing at save/).waitFor();
    const failedRetry = page.waitForResponse(response => response.status() === 503);
    await save.click();
    await failedRetry;
    await page.locator('#cmdp-transfer-save-issues').getByText(/Class missing at save/).waitFor();
    assert.match(await page.locator('#cmdp-transfer-message').innerText(), /not ready for activation/);
    rejectInactive = false;
    await save.click();
    await page.waitForFunction(() => state.selectedTemplate.id === 7);
    assert.deepEqual(await page.evaluate(() => state.templateTransfer.saveIssues), []);
    assert.equal(await page.evaluate(() => state.templateTransfer.message), '');
    const retry = await page.evaluate(() => evidence.requests.at(-1).body);
    assert.equal(retry.transferCreate, true);
    assert.equal(retry.active, false);
    assert.equal(retry.description, 'Keep this import');
  });
});

test('needsAttention shows issues, requires explicit reference acknowledgement, allows incomplete staging and explicit JSON overrides', async () => {
  await withPage(async (page) => {
    const attention={...ready,checks:{status:'needsAttention',executionReady:false,issues:[{path:'$.spec.steps[0]',code:'catalog_missing',message:'Missing class',blocking:false,severity:'error'}],environmentReferences:[{path:'$.spec.params.card.default',value:42,kind:'typedId',requiresConfirmation:true,parameterName:'card',effective:true},{path:'$.spec.url',value:'https://example.test/a',kind:'url',requiresConfirmation:true},{path:'$.spec.params.card.defaultValue',value:12,kind:'typedId',requiresConfirmation:false,parameterName:'card',effective:false,shadowedBy:'$.spec.params.card.default'}]}};
    await page.route('**/template-transfer/prepare?**', route=>route.fulfill({json:attention}));
    await importFile(page);await prepare(page);
    assert.match(await page.locator('#cmdp-template-transfer').innerText(),/Missing class/);
    assert.match(await page.locator('#cmdp-template-transfer').innerText(),/Execution is not ready/);
    assert.match(await page.locator('[data-transfer-reference="0"]').innerText(),/Parameter: card[\s\S]*Effective value/);
    assert.match(await page.locator('[data-transfer-reference="2"]').innerText(),/Shadowed by \$\.spec\.params\.card\.default/);
    assert.equal(await page.locator('[data-transfer-ack]').count(),2,'only required references need acknowledgement');
    await button(page,'stage').click();
    assert.equal(await page.evaluate(()=>state.selectedTemplate),null);
    await page.locator('[data-transfer-review-value="0"]').fill('84');
    assert.equal(await button(page,'stage').isDisabled(),true);
    await prepare(page);
    assert.deepEqual(await page.evaluate(()=>evidence.requests.at(-1).body.overrides),[{path:'$.spec.params.card.default',value:84}]);
    await page.locator('[data-transfer-ack="0"]').check();await page.locator('[data-transfer-ack="1"]').check();
    page.once('dialog',dialog=>dialog.accept());
    await button(page,'stage').click();
    assert.equal(await page.evaluate(()=>state.selectedTemplate.active),false);
    assert.equal(await page.evaluate(()=>evidence.requests.length),2);
    assert.equal(await page.locator('#cmdp-active').isChecked(), false);
    assert.match(await page.locator('#cmdp-active-description').innerText(), /not ready to run/);
    assert.match(await page.locator('#cmdp-transfer-save-issues').innerText(), /Missing class/);
    await page.locator('[data-action="save-template"]').click();
    await page.waitForFunction(() => evidence.requests.length === 3);
    const save = await page.evaluate(() => evidence.requests.at(-1));
    assert.equal(save.method, 'POST');
    assert.equal(save.body.active, false);
    assert.equal(save.body.transferCreate, true);
  });
});

test('incomplete replacement can be staged; final 422 and 409 keep the edited draft and never fall back to ordinary Save', async () => {
  await withPage(async (page) => {
    await selectOriginal(page);
    await page.route('**/template-transfer/prepare?**', (route) => route.fulfill({ json: {
      ...replacementReady, checks: { ...ready.checks, executionReady: false,
        issues: [{ path: '$.spec', message: 'Incomplete on prepare', blocking: false }] }
    } }));
    await importFile(page);
    await page.locator('#cmdp-transfer-mode').selectOption('replace');
    await prepare(page);
    assert.equal(await button(page, 'stage').isEnabled(), true);
    assert.match(await page.locator('#cmdp-template-transfer').innerText(), /Stage the draft to fix/);
    await page.evaluate(() => { state.result = { old: true }; state.extractionOperation = { old: true }; state.extractionSource = 'old'; });
    page.once('dialog', (dialog) => dialog.accept());
    await button(page, 'stage').click();
    assert.deepEqual(await page.evaluate(() => [state.result, state.extractionOperation, state.extractionSource]), [null, null, '']);
    assert.match(await page.locator('#cmdp-template-transfer').innerText(), /Incomplete on prepare/);
    const save = page.locator('[data-action="save-template"]');
    await page.locator('#cmdp-description').fill('Still my unsaved edit');
    await page.locator('#cmdp-spec').fill('{"version":1,"edited":true}');
    let status = 422;
    await page.route('**/templates/existing?**', (route) => route.fulfill({ status, json: {
      success: false, code: status === 422 ? 'template_transfer_incomplete' : 'template_transfer_revision_conflict',
      issues: status === 422 ? [{ path: '$.spec.steps[0].filters[0].values[1]', message: 'Missing target card' }] : []
    } }));
    await save.click();
    const panel = page.locator('#cmdp-template-transfer');
    await panel.getByText('Missing target card', { exact: false }).waitFor({ state: 'visible' });
    assert.ok((await panel.getByText('Missing target card', { exact: false }).boundingBox()).height > 0);
    status = 409;
    await save.click();
    await panel.getByText(/The target changed/).waitFor({ state: 'visible' });
    assert.equal(await page.locator('#cmdp-description').inputValue(), 'Still my unsaved edit');
    assert.equal(JSON.parse(await page.locator('#cmdp-spec').inputValue()).edited, true);
    assert.equal(await button(page, 'prepare').isEnabled(), true);
    const writes = await page.evaluate(() => evidence.requests.filter((entry) => entry.method === 'PUT'));
    assert.equal(writes.length, 2);
    assert.ok(writes.every((entry) => entry.body.transferReplace.revision === 'sha256:' + 'a'.repeat(64)));
  });
});

test('history ignores late responses and stale Load buttons across roots, card IDs and generations', async () => {
  await withPage(async (page) => {
    await selectOriginal(page);
    const pending = [];
    await page.route('**/versions?**', (route) => { pending.push(route); });
    const versions = () => page.evaluate(() => {
      (window.versionRequests ||= []).push(fetchVersions(state.selectedTemplate.code).then(renderDesigner));
    });
    const history = page.locator('[data-action="load-version"]');
    const respond = (route, value) => route.fulfill({ json: { data: [{ id: 4, templateCode: 'existing', spec: { version: 1, loaded: value } }] } });
    await versions();
    await page.waitForFunction(() => evidence.requests[0]?.path.endsWith('root=Root_A'));
    await page.evaluate(() => { state.root = 'Root_B'; state.selectedTemplate.id = 88; state.templateEditorInstance++; renderDesigner(); });
    await versions();
    const waitForRequest = async (n) => {
      await page.waitForFunction((count) => evidence.requests.length === count, n);
      while (pending.length < n) await new Promise((resolve) => setTimeout(resolve, 5));
    };
    await waitForRequest(2);
    assert.match(pending[1].request().url(), /root=Root_B$/);
    await respond(pending[1], 'current');
    await history.waitFor({ state: 'visible' });
    assert.ok((await history.boundingBox()).height > 0);
    const staleGeneration = await history.getAttribute('data-version-generation');
    await respond(pending[0], 'old-root');
    await page.evaluate(() => window.versionRequests[0]);
    assert.equal(await page.evaluate(() => state.templateVersions[0].spec.loaded), 'current');
    await page.evaluate(() => { state.selectedTemplate.id = 89; renderDesigner(); });
    assert.equal(await history.count(), 0, 'the same Code on another card cannot load the last card history');
    await versions();
    await waitForRequest(3);
    await respond(pending[2], 'latest');
    await page.evaluate(() => window.versionRequests[2]);
    await page.evaluate((generation) => loadVersion(4, generation), staleGeneration);
    assert.equal(await page.evaluate(() => state.selectedTemplate.spec.loaded), undefined);
    await history.click();
    assert.deepEqual(await page.evaluate(() => [state.root, state.selectedTemplate.id, state.selectedTemplate.spec.loaded]), ['Root_B', 89, 'latest']);
  });
});

test('late prepare responses cannot reach another root, session, template or editor instance', async () => {
  await withPage(async (page) => {
    for (const change of ['root','session','template','editor','cancel']) {
      await page.evaluate(()=>{state.root='Root_A';state.session='session-A';state.sessionInstance++;state.selectedTemplate=null;state.templateEditorInstance++;renderDesigner();});
      let pending;
      await page.route('**/template-transfer/prepare?**',async route=>{pending=route;});
      await importFile(page);await button(page,'prepare').click();
      while (!pending) await new Promise(resolve=>setTimeout(resolve,10));
      await page.evaluate(change=>{
        if(change==='root'){state.rootSelectionGeneration=(state.rootSelectionGeneration||0)+2;}
        if(change==='session'){state.sessionInstance++;}
        if(change==='template'){state.selectedTemplate={id:8,code:'other',spec:{}};}
        if(change==='editor'){state.templateEditorInstance++;}
        if(change==='cancel'){state.templateTransfer=null;}
        refreshTemplateTransfer();
      },change);
      await pending.fulfill({json:ready});
      await page.waitForTimeout(80);
      assert.equal(await page.evaluate(()=>state.templateTransfer.prepared),null,change);
      assert.equal(await button(page,'stage').isDisabled(),true,change);
      await page.unroute('**/template-transfer/prepare?**');
    }
  });
});

test('RU controls, invalid files, prepare HTTP errors and reference text are safe and visible', async () => {
  await withPage(async page=>{
    await page.evaluate(()=>{window.lang='ru';renderDesigner();});
    assert.match(await page.locator('#cmdp-template-transfer').innerText(),/Экспорт \/ импорт шаблона/);
    await page.locator('#cmdp-transfer-file').setInputFiles({...file,name:'bad.json'});
    assert.match(await page.locator('#cmdp-template-transfer').innerText(),/Выберите файл/);
    await page.route('**/template-transfer/prepare?**',route=>route.fulfill({status:409,json:{success:false,message:'Revision conflict'}}));
    await importFile(page);await button(page,'prepare').click();
    await page.waitForFunction(()=>state.templateTransfer.message==='Revision conflict');
    assert.equal(await page.evaluate(()=>state.selectedTemplate),null);
    assert.equal(await button(page,'stage').isDisabled(),true);
  },{width:390,height:844});
});

test('late export and file-read completions are discarded after ownership changes', async () => {
  await withPage(async page => {
    await selectOriginal(page);
    let pending;
    await page.route('**/template-transfer/export?**', async route => { pending = route; });
    await button(page,'export').click();
    while (!pending) await new Promise(resolve => setTimeout(resolve,10));
    await page.evaluate(() => { state.sessionInstance++;refreshTemplateTransfer(); });
    await pending.fulfill({json:{success:true,package:{template},fileName:'stale.cmdp-template.json'}});
    await page.waitForTimeout(80);
    assert.equal(await page.evaluate(() => evidence.downloads.length),0);
    await page.evaluate(() => {
      window.pendingFile = readTemplateTransferFile({name:'delayed.cmdp-template.json',text:() => new Promise(resolve => { window.finishFile=resolve; })});
      state.templateEditorInstance++;
      refreshTemplateTransfer();
      window.finishFile('{"template":{}}');
    });
    await page.evaluate(() => window.pendingFile);
    assert.equal(await page.evaluate(() => state.templateTransfer.package),null);
  });
});

test('oversized transfer files are rejected before reading their body or sending a request', async () => {
  await withPage(async (page) => {
    await page.evaluate(async () => {
      window.fileWasRead = false;
      await readTemplateTransferFile({ name: 'huge.cmdp-template.json', size: boot.templateTransferMaxBytes + 1,
        text: () => { window.fileWasRead = true; throw new Error('Must not read oversized file'); } });
    });
    assert.equal(await page.evaluate(() => window.fileWasRead), false);
    assert.match(await page.locator('#cmdp-template-transfer').innerText(), /exceeds the configured limit/);
    assert.equal(await page.evaluate(() => evidence.requests.length), 0);
    assert.equal(await button(page, 'stage').isDisabled(), true);
  });
});
