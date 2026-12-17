import { createHash } from 'node:crypto';
import { domainBranches, domainCatalog, domainClass, domainDirection, domainRule } from './report-domain.mjs';
import { resolveTemplateParameters } from './template-parameters.mjs';
import { normalizeLargeTablePresentation } from './report-table-pages.mjs';
import { validateEdgeAggregation } from './diagram-edge-aggregation.mjs';
import { validReportFunctionOutput } from './report-functions.mjs';
import { isCommonUnionOutputAvailable } from './assistant-object-flow.mjs';

const REST = '/cmdbuild/services/rest/v3';
const FIELD = /^[\p{L}_][\p{L}\p{N}_]*$/u;
const NAME = /^[A-Za-z][A-Za-z0-9_]*$/;
const CARD_FIELDS = new Set(['Class', '_id', 'Id']);
const CARD_ROW = new Set(['Class', '_id', 'Code', 'Description']);
const RELATION_FIELDS = new Set(['SourceClass', 'SourceId', 'Domain',
  'RelationId', 'RelationDirection', 'RelationSourceSide', 'RelatedClass', 'RelatedId', 'RelatedReadStatus']);
const RELATION_ROW = new Set([...RELATION_FIELDS, 'SourceCode', 'SourceDescription']);
const FILTER_KEYS = ['path', 'column', 'attribute', 'field', 'op', 'value', 'values', 'valueParam',
  'valuesParam', 'valueExpression', 'regexExpression', 'regex', 'skipIfParamMissing', 'scope', 'caseSensitive', 'compareById', 'compareAs', 'negate'];
const ROW_FILTER_KEYS = ['column', 'field', 'op', 'operator', 'value', 'values', 'valueParam', 'valuesParam', 'caseSensitive'];
const IPV4_COMPARISONS = ['ipv4InCidr', 'ipv4InRange', 'ipv4CidrOverlaps', 'ipv4CidrContains'];
const ROW_OPERATORS = new Set(['equals', 'notEquals', 'in', 'contains', 'startsWith', 'endsWith',
  'exists', 'notExists', 'isIpv4', 'isIpv4Network', ...IPV4_COMPARISONS]);
const SELECT_OPERATORS = new Set([...ROW_OPERATORS, 'matches']);
const MATCH_FILTER_OPERATORS = new Set(['equals', 'contains', 'regexMatch', ...IPV4_COMPARISONS]);
const MATCH_OPERATORS = new Set([...MATCH_FILTER_OPERATORS, 'notEquals']);
const MATCH_KEYS = ['with', 'rules', 'where', 'caseSensitive'];
// Self-matches can double the number of output columns at every step.
const MAX_PROOF_COLUMNS = 10000;
const BASIC_STEP = ['type', 'as', 'label', 'purpose', 'managedBy', 'limit'];
const SELECT_STEP = [...BASIC_STEP, 'className', 'classNameParam', 'filters', 'where', 'filterJoin', 'columns',
  'cardColumns', 'outputColumns', 'scanLimit', 'searchLimit', 'fetchLimit', 'deduplicateCards', 'dedupeCards',
  'includeSource', 'sourcePrefix'];
const PREVIOUS_FIELD_KEYS = ['valueColumn', 'sourceColumn', 'fromColumn'];
const ANCHOR_FIELD_TYPES = new Set(['id', 'reference', 'string', 'text', 'integer', 'number', 'boolean']);
const PREVIOUS_FIELD_EXPRESSION = /^\$\{previous\.([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)\}$/;
const EXPAND_STEP = [...BASIC_STEP, 'from', 'domain', 'domainParam', 'targetClass', 'targetClassParam',
  'sourceClass', 'sourceClassColumn', 'sourceIdColumn', 'classColumn', 'idColumn', 'perCardLimit',
  'direction', 'includeSource', 'sourcePrefix', 'distinct', 'skipMissingSource', 'columns', 'relatedColumns', 'fetchRelated'];
const LOOKS = ['title', 'titleAlign', 'density', 'fontSize', 'zebra', 'sortable', 'filters', 'sortDirection'];
const TABLE = [...LOOKS, 'name', 'columns', 'columnLabels', 'published', 'label', 'emptyText', 'titleParam', 'mode', 'view', 'presentation',
  'sortColumn', 'groupBy', 'rowGroups'];
const TABLE_PRESENTATION = [...LOOKS, 'mode', 'titleParam', 'hideTitle', 'hideGroupColumn', 'sortColumn', 'groupBy', 'rowGroups',
  'splitSubtables', 'groupTitleColumnLabel', 'groupTitleTemplate', 'rowGroupBy', 'columnLinks', 'lookupDisplay'];
const DIAGRAM_FIELDS = {
  nodeMappings: ['id', 'label', 'code', 'group', 'parent', 'href'],
  groupMappings: ['id', 'label', 'code', 'parent'],
  edgeMappings: ['source', 'target', 'label']
};
const DIAGRAM_IMPLICIT_FIELDS = ['Class', '_id', 'Id', 'Code', 'Description', 'Name', 'Label', 'className',
  'sourceClass', 'targetClass', 'Domain', 'Direction', 'RelationId', 'RelationDirection', 'RelatedClass',
  'RelatedId', 'SourceId', 'TargetId'];
const DIAGRAM_FALLBACK_FIELDS = {
  nodeMappings: ['Group', 'Type', 'Kind', 'Href', 'Url', 'sourceURL', 'Parent', 'ParentId'],
  groupMappings: ['Group', 'Parent'],
  edgeMappings: ['Source', 'Target', 'From', 'To', 'Type', 'Kind', 'Relation', 'TargetId']
};
const SCALAR_DIAGRAM_TYPE = /^(?:string|text|char|boolean|integer|long|decimal|double|float|date|datetime|time|ipaddress|inet|url)$/i;

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function normalizeFilterRowsOperator(filter) {
  if (!record(filter)) return;
  const hasOp = Object.hasOwn(filter, 'op');
  const hasOperator = Object.hasOwn(filter, 'operator');
  if (hasOp && hasOperator && filter.op !== filter.operator) return;
  const op = hasOp ? filter.op : hasOperator ? filter.operator : 'equals';
  const allowed = filter.matchCondition === true ? MATCH_FILTER_OPERATORS : ROW_OPERATORS;
  return allowed.has(op) ? op : undefined;
}

function fail(reason, denied = false, planIssue) {
  throw Object.assign(new Error(reason), { classProof: { ok: false, reason, denied }, planIssue });
}

function diagnosticName(value) {
  return fieldName(value) && value.length <= 128;
}

function unsupported(issue, setting) {
  // Never include a setting value, parameter, template, path or expression.
  fail('unsupported_plan', false, { issue, ...(diagnosticName(setting) ? { setting } : {}) });
}

function only(value, keys, reason) {
  if (!record(value)) {
    if (reason) fail(reason);
    unsupported('invalid_object');
  }
  const unknown = Object.keys(value).find((key) => !keys.includes(key));
  if (unknown === undefined) return;
  if (reason) fail(reason);
  unsupported('unknown_setting', unknown);
}

function safeColumnPart(value) {
  return !value.startsWith('__') && !Object.hasOwn(Object.prototype, value) && value !== 'prototype';
}

function fieldName(value) {
  return typeof value === 'string' && FIELD.test(value) && safeColumnPart(value);
}

export function validLookupDisplay(value) {
  // Output keys can include reference paths and user-defined match prefixes.
  return record(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    Object.entries(value).every(([key, mode]) => (mode === 'fullPath' || mode === 'leaf') &&
      !/\p{Cc}/u.test(key) && key.split('.').every((part) => part && part.trim() === part && safeColumnPart(part)));
}

function projectColumnMap(mapping, columns) {
  return Object.fromEntries(columns.filter((key) => Object.hasOwn(mapping, key)).map((key) => [key, mapping[key]]));
}

function projectLookupDisplay(settings, projected, columns) {
  const display = settings?.lookupDisplay;
  if (display === undefined) return;
  if (!validLookupDisplay(display)) fail('display_fields_unconfirmed');
  projected.lookupDisplay = projectColumnMap(display, columns);
}

function technicalName(value) {
  return typeof value === 'string' && NAME.test(value);
}

function list(value, check, setting, issue = 'invalid_list') {
  const items = Array.isArray(value) ? value : [value];
  if (!items.length || items.some((item) => !check(item)) || new Set(items).size !== items.length) {
    unsupported(issue, setting);
  }
  return items;
}

function oneOf(object, keys) {
  const present = keys.filter((key) => Object.hasOwn(object, key));
  if (present.length > 1) unsupported('conflicting_settings', present[1]);
  return present[0];
}

function deniedMetadata(value) {
  return value?._can_read === false || value?.permissions?._can_read === false ||
    value?.canRead === false || value?.permissions?.canRead === false;
}

function metadataIssue(value, requireRead = true) {
  if (value.active === undefined) return 'missing_active';
  if (typeof value.active !== 'boolean') return 'invalid_active';
  if (value.permissions !== undefined && !record(value.permissions)) return 'invalid_permissions';
  const flags = [value._can_read, value.permissions?._can_read];
  if ([...flags, value.canRead, value.permissions?.canRead].some((flag) =>
    flag !== undefined && typeof flag !== 'boolean')) return 'invalid_read';
  if (requireRead && value.active && !flags.includes(true)) return 'missing_read';
}

function attributeShape(attribute, inherited) {
  return [attribute.active === true, !deniedMetadata(attribute) && (inherited || !metadataIssue(attribute)), attribute?.type ?? null,
    attribute?.targetClass ?? attribute?.targetType ?? null, attribute?.lookupType ?? null,
    attribute?.multiple === true || attribute?.multiValued === true];
}

function compare(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function sorted(values) {
  return [...values].sort(compare);
}

function pageNumber(value) {
  if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value);
  if (!Number.isSafeInteger(value) || value < 0) fail('metadata_unconfirmed');
  return value;
}

function matchingPairs(step) {
  const rules = step[oneOf(step, ['rules', 'where'])];
  if (!Array.isArray(rules) || !rules.length) unsupported('invalid_match', 'rules');
  if (![undefined, 'all', 'any'].includes(step.ruleJoin)) unsupported('invalid_match', 'ruleJoin');
  return rules.map((rule) => {
    only(rule, ['action', 'scope', 'negate', 'not', 'operator', 'op', 'left', 'right',
      'leftColumn', 'leftField', 'leftRegex', 'rightColumn', 'rightField', 'rightRegex']);
    const operator = oneOf(rule, ['operator', 'op']);
    if (operator && !MATCH_OPERATORS.has(rule[operator])) unsupported('invalid_match', operator);
    const side = (key) => {
      const binding = oneOf(rule, [key, key + 'Column', key + 'Field']);
      let name = rule[binding];
      if (binding === key) {
        only(name, ['column', 'field', 'path', 'regex']);
        name = name[oneOf(name, ['column', 'field', 'path'])];
      }
      if (typeof name !== 'string' || !name || name !== name.trim()) unsupported('invalid_match', key);
      return name;
    };
    return { left: side('left'), right: side('right') };
  });
}

function setPairs(on) {
  const keys = Array.isArray(on) ? on : [on];
  if (!keys.length) unsupported('invalid_set_key', 'on');
  return keys.map((item) => {
    if (typeof item === 'string') item = { left: item, right: item };
    only(item, ['left', 'right', 'output']);
    if (![item.left, item.right].every((key) => typeof key === 'string' && key && key === key.trim())) unsupported('invalid_set_key', 'on');
    return item;
  });
}

/**
 * Attests a bounded subset of report specs using the current session's schema.
 * Only permissionOnly may supplement a missing domain grant with a live relation read.
 * `request(path)` must return the CMDBuild request envelope for a GET.
 */
export async function prepareReportClassAccess({ spec, params = {}, request, mode, verifiedD2 = false, allowReportCalls = false,
  maxClasses = 50000, maxDomains = 50000, assertDeadline, diagnostics, requireExplicitFieldRead = false, confirmDomainRead } = {}) {
  let deniedProjection = false;
  const classes = new Map();
  const domains = new Map();
  const domainsNeedingRead = new Set();
  const usedFields = new Map();
  const inheritedFields = new Set();
  let accessIssue;
  let stepIndex;
  let pendingAmbiguity = false;
  if (diagnostics) delete diagnostics.planIssue;
  try {
    if (!['permissionOnly', 'visibilityHash'].includes(mode)) fail('unsupported_mode');
    const diagramSpecs = spec?.result?.diagrams ?? [];
    const tableSpecs = spec?.result?.tables ?? [];
    if (typeof request !== 'function' || spec?.version !== 1 || !Array.isArray(spec.steps) || !spec.steps.length ||
        !Array.isArray(tableSpecs) || !Array.isArray(diagramSpecs) || !tableSpecs.length && !diagramSpecs.length ||
        spec.result.specialRenderer || spec.specialRenderer || spec.kind === 'cmdbBuildView') unsupported('invalid_report');
    only(spec.result, ['tables', 'diagrams', 'presentation', 'emptyText', 'permissionDeniedText', 'title']);
    // Unknown presentation settings must not trigger session-only execution of the original projection.
    if (spec.result.presentation) only(spec.result.presentation,
      [...LOOKS, 'outputMode', 'tables', 'emptyText', 'permissionDeniedText', 'csvExport', 'reportPageSize'],
      'display_fields_unconfirmed');
    if (diagramSpecs.length && verifiedD2 !== true) fail('diagram_access_unconfirmed');
    if (!diagramSpecs.length && spec.result.presentation?.outputMode === 'diagrams') unsupported('invalid_report', 'outputMode');
    const values = resolveTemplateParameters(spec, params).values;
    const executionSpec = structuredClone(spec);
    const aliases = new Map();
    const stepIndexes = new Map();
    const hidden = new Map();
    const evidence = [];
    // Session-only execution uses the original plan. Check its field reads
    // before reporting settings that prevent caching but leave them traceable.
    let deferredIssue;
    const deferUnsupported = (issue, setting) => {
      deferredIssue ??= { issue, setting, stepIndex };
    };
    let partial = false;
    let removedProjection = false;
    let catalog;
    let classIndex;
    const read = async (path) => {
      assertDeadline?.();
      const response = await request(REST + path);
      assertDeadline?.();
      if ([401, 403].includes(response?.statusCode)) fail('access_denied', true);
      if (!response?.ok || response.json?.success === false) fail('metadata_unconfirmed');
      return response.json || {};
    };
    const detail = async (path, name, kind) => {
      const { data } = await read(path);
      if (deniedMetadata(data) || data?.active === false) fail('access_denied', true);
      if (!record(data) || data.name !== name) fail('metadata_unconfirmed');
      const issue = metadataIssue(data);
      if (kind === 'domain' && issue === 'missing_read' && mode === 'permissionOnly' && !requireExplicitFieldRead && confirmDomainRead) {
        domainsNeedingRead.add(name);
      } else if (issue) accessIssue ??= { kind, issue, ...(kind === 'domain' ? { domain: name } : { className: name }) };
      return data;
    };
    const readList = async (path, kind) => {
      const attributes = kind === 'attributes';
      const check = attributes ? fieldName : technicalName;
      const items = new Map();
      const folded = new Set();
      let total;
      do {
        // CMDBuild may cap pages below the requested limit. Advance by actual rows.
        const start = items.size;
        const { data, meta } = await read(start ? path + '&start=' + start : path);
        const reported = pageNumber(meta?.total);
        if (!Array.isArray(data) || data.length > 1000 || start + data.length > reported ||
            !attributes && reported > maxClasses ||
            meta.count !== undefined && pageNumber(meta.count) > reported ||
            total !== undefined && reported !== total || !data.length && reported > start ||
            meta.start !== undefined && pageNumber(meta.start) !== start) fail('metadata_unconfirmed');
        total = reported;
        for (const item of data) {
          if (!record(item) || !check(item.name) || folded.has(item.name.toLowerCase())) fail('metadata_unconfirmed');
          folded.add(item.name.toLowerCase());
          items.set(item.name, item);
          // Catalogs establish topology. Check attribute permissions at their use sites.
          if (!attributes && !deniedMetadata(item) && typeof item.active !== 'boolean') {
            // The full catalog may contain unrelated classes. Do not expose their names.
            accessIssue ??= { kind: 'class', issue: metadataIssue(item) };
            fail('metadata_permission_unconfirmed');
          }
          if (!attributes && item.prototype !== undefined && typeof item.prototype !== 'boolean') fail('metadata_unconfirmed');
        }
      } while (items.size < total);
      return items;
    };
    const readCatalog = async () => {
      if (!catalog) catalog = await readList('/classes?scope=service&detailed=true&limit=1000', 'classes');
      return catalog;
    };
    const classInfo = async (name) => {
      if (!technicalName(name)) unsupported('invalid_class', 'className');
      if (classes.has(name)) return classes.get(name);
      if (classes.size >= maxClasses) fail('metadata_unconfirmed');
      const entry = catalog?.get(name);
      if (deniedMetadata(entry) || entry?.active === false) fail('access_denied', true);
      const issue = entry && metadataIssue(entry, false);
      if (issue) accessIssue ??= { kind: 'class', className: name, issue };
      await detail(`/classes/${encodeURIComponent(name)}?scope=service`, name, 'class');
      const fields = await readList(`/classes/${encodeURIComponent(name)}/attributes?scope=service&limit=1000`, 'attributes');
      classes.set(name, fields);
      return fields;
    };
    const inherits = (name, ancestor) => {
      const seen = new Set();
      for (let current = name; current; current = catalog.get(current)?.parent) {
        if (seen.has(current) || !catalog.has(current)) fail('metadata_unconfirmed');
        if (current === ancestor) return true;
        seen.add(current);
      }
      return false;
    };
    const branch = async (name) => {
      await readCatalog();
      await classInfo(name);
      const root = catalog.get(name);
      if (!root || root.active !== true || deniedMetadata(root)) fail('metadata_unconfirmed');
      const descendants = [...catalog.values()].filter((item) => item.name !== name && item.active === true && inherits(item.name, name));
      if (descendants.some(deniedMetadata)) fail('access_denied', true);
      const children = descendants.filter((item) => item.prototype !== true).map(({ name }) => name);
      const selected = children.length ? sorted(children) : root.prototype === true ? [] : [name];
      if (!selected.length) fail('metadata_unconfirmed');
      for (const child of selected) await classInfo(child);
      return selected;
    };
    const direct = async (name, field, structural) => {
      const fields = await classInfo(name);
      const attribute = fields.get(field);
      const denied = deniedMetadata(attribute) || attribute?.active === false;
      // Continue tracing unknown reads so a later explicit denial always wins.
      const allowed = !denied && (Boolean(attribute) || CARD_FIELDS.has(field));
      const key = JSON.stringify([name, field]);
      const issue = attribute && !denied && metadataIssue(attribute);
      // Only fields visited by the proof can inherit an explicit class grant.
      // An unconfirmed class or domain still prevents the entire proof from succeeding.
      if (issue === 'missing_read' && mode === 'permissionOnly' && !requireExplicitFieldRead) inheritedFields.add(key);
      else if (issue) accessIssue ??= { kind: 'attribute', className: name, field, issue };
      usedFields.set(key, [name, field, allowed, structural || usedFields.get(key)?.[3] === true]);
      if (!allowed && (structural || mode === 'permissionOnly')) {
        fail(structural ? 'structural_field_unconfirmed' : 'display_fields_unconfirmed', denied);
      }
      deniedProjection ||= denied;
      return { allowed, attribute };
    };
    let stepAlias;
    const failDomain = (issue, context, side, className) => {
      accessIssue = { kind: 'domain', issue, stepAlias, ...context, side, className };
      fail('domain_endpoints_unconfirmed');
    };
    const domainInfo = async (context) => {
      const name = context.domain;
      if (!technicalName(name)) unsupported('invalid_domain', 'domain');
      if (domains.has(name)) return domains.get(name);
      if (domains.size >= maxDomains) fail('metadata_unconfirmed');
      let data;
      try {
        data = await detail(`/domains/${encodeURIComponent(name)}`, name, 'domain');
      } catch (error) {
        if (error?.classProof?.denied) accessIssue = { kind: 'domain', issue: 'domain_access_denied' };
        throw error;
      }
      await readCatalog();
      classIndex ??= domainCatalog(catalog.values());
      const rule = domainRule(data, classIndex, (issue, side, root) => failDomain(issue, context, side, root));
      await classInfo(rule.source.root);
      await classInfo(rule.destination.root);
      const entry = { rule, used: { source: new Set(), destination: new Set() } };
      domains.set(name, entry);
      return entry;
    };
    const endpoints = async (domain, drivers, targets, direction) => {
      const context = { domain, direction, sourceClass: drivers[0], targetClass: [...targets][0] };
      const { rule, used } = await domainInfo(context);
      const selected = [...targets].map((name) => {
        const target = domainClass(rule.catalog, name);
        if (!target) failDomain('domain_target_missing', { ...context, targetClass: name }, undefined, name);
        return target;
      });
      const result = domainBranches(rule, drivers, selected, direction, ({ issue, side, className, ...pair }) =>
        failDomain(issue, { ...context, ...pair }, side, className));
      for (const key of ['source', 'destination']) {
        for (const name of result.used[key]) used[key].add(name);
      }
      return sorted(result.resolved);
    };
    const pathProof = async (names, path, structural, depth = 0) => {
      if (typeof path !== 'string' || depth > 4) unsupported('invalid_path');
      const domain = /^\{([A-Za-z][A-Za-z0-9_]*):([A-Za-z][A-Za-z0-9_]*)\}(?:\.(.+))?$/.exec(path);
      if (domain) {
        const targets = await endpoints(domain[1], names, [domain[2]], 'both');
        return pathProof(targets, domain[3] || 'Code', structural, depth + 1);
      }
      const dot = path.indexOf('.');
      const head = dot < 0 ? path : path.slice(0, dot);
      if (!fieldName(head)) unsupported('invalid_path');
      let allowed = true;
      for (const name of names) {
        const result = await direct(name, head, structural);
        if (!result.allowed) { allowed = false; continue; }
        const target = result.attribute?.targetClass || result.attribute?.targetType;
        if (dot >= 0) {
          if (!technicalName(target)) fail('field_path_unconfirmed');
          if (!await pathProof([target], path.slice(dot + 1), structural, depth + 1)) allowed = false;
        } else if (target || /^(reference|foreignkey|card)$/i.test(result.attribute?.type || '')) {
          if (!technicalName(target)) fail('field_path_unconfirmed');
          // Raw reference cells may carry both a translated description and a code.
          for (const label of ['Description', 'Code']) if (!(await direct(target, label, structural)).allowed) allowed = false;
        }
      }
      return allowed;
    };
    const parameter = (name) => {
      if (!fieldName(name)) unsupported('invalid_parameter');
      return Object.hasOwn(values, name) ? values[name] : undefined;
    };
    const operand = (step, key, paramKey) => {
      const binding = oneOf(step, [key, paramKey]);
      return binding === paramKey ? parameter(step[binding]) : step[binding];
    };
    const hasTargetField = (source, field) => source.names.some((name) => classes.get(name).has(field));
    const proveTargetPath = (source, path, structural) => {
      if (source.copied && !CARD_ROW.has(path) && !CARD_FIELDS.has(path) && path.startsWith(source.prefix)) {
        // A target reference starts at its first attribute. Driver paths, in
        // contrast, are materialized as complete keys and cannot be traversed.
        const head = path.split('.', 1)[0];
        if (source.copied.has(path) || source.copied.has(head) || !hasTargetField(source, head)) {
          fail('field_path_unconfirmed');
        }
      }
      return pathProof(source.names, path, structural);
    };
    const resolveColumn = async (source, field, structural) => {
      if (typeof field !== 'string' || !field) unsupported('invalid_path');
      if (source.inputs) {
        const origins = source.inputs.get(field);
        if (!origins || structural && source.sparse.has(field)) fail('field_path_unconfirmed');
        let allowed = true;
        for (const [input, key] of origins) {
          if (!await resolveColumn(input, key, structural)) allowed = false;
        }
        return allowed;
      }
      if (source.reportFields) {
        if (!source.reportFields.has(field)) fail('field_path_unconfirmed');
        return true;
      }
      if (source.copied?.has(field)) {
        if (source.ambiguous.has(field)) fail('field_path_unconfirmed');
        return resolveColumn(source.driver, source.copied.get(field), structural);
      }
      if (source.projections.has(field)) return proveTargetPath(source, source.projections.get(field), structural);
      if (source.relation && ['SourceCode', 'SourceDescription'].includes(field)) {
        return resolveColumn(source.driver, field.slice('Source'.length), structural);
      }
      if (source.relation && (field === 'RelatedClass' || field === 'RelatedId')) {
        return pathProof(source.names, field === 'RelatedClass' ? 'Class' : '_id', structural);
      }
      if (source.relation && RELATION_FIELDS.has(field)) return true;
      if (source.relation && (!fieldName(field) || !source.fetchRelated && !CARD_ROW.has(field))) {
        // A missing copy must not fall back to execution without a proof.
        if (source.copied && field.startsWith(source.prefix)) fail('field_path_unconfirmed');
        unsupported('unavailable_relation_column', 'columns');
      }
      return proveTargetPath(source, field, structural);
    };
    const knownColumn = (source, field) => fieldName(field) || source.inputs?.has(field) || source.copied?.has(field) ||
      source.projections?.has(field) || source.reportFields?.has(field);
    const proveFilters = async (step, source, anchor) => {
      const key = oneOf(step, ['where', 'filters']);
      const rows = step.type === 'filterRows';
      if (!key && !rows) return;
      if (!key || !Array.isArray(step[key]) || rows && !step[key].length) unsupported('invalid_filter', key || 'filters');
      const joins = rows ? ['all'] : ['all', 'any'];
      if (step.filterJoin !== undefined && !joins.includes(step.filterJoin)) unsupported('invalid_filter', 'filterJoin');
      const keys = rows ? ROW_FILTER_KEYS : anchor ? [...FILTER_KEYS, ...PREVIOUS_FIELD_KEYS] : FILTER_KEYS;
      for (const filter of step[key]) {
        if (rows && filter?.matchCondition === true) {
          deferUnsupported('unknown_setting', 'matchCondition');
          await resolveColumn(source, filter.column || filter.field, true);
          continue;
        }
        only(filter, keys);
        const op = rows ? normalizeFilterRowsOperator(filter) : filter.op === undefined ? 'equals' : filter.op;
        if (rows ? !op : !SELECT_OPERATORS.has(op)) {
          unsupported('invalid_filter', Object.hasOwn(filter, 'operator') ? 'operator' : 'op');
        }
        const field = filter[oneOf(filter, ['path', 'column', 'attribute', 'field'])];
        if (typeof field !== 'string' || !field) unsupported('invalid_filter', 'path');
        let name;
        const input = oneOf(filter, ['value', 'values', 'valueParam', 'valuesParam', 'valueExpression', 'regexExpression', 'regex', ...PREVIOUS_FIELD_KEYS]);
        if (op === 'matches' || ['regexExpression', 'regex'].includes(input)) {
          if (step.type !== 'selectCards' || op !== 'matches' || !['regexExpression', 'regex'].includes(input) ||
              typeof filter[input] !== 'string' || filter.skipIfParamMissing ||
              filter[input].replace(/\$\{param\.[A-Za-z_][A-Za-z0-9_]*\}/g, '').includes('${')) unsupported('invalid_filter', 'regexExpression');
          await proveTargetPath(source, field, true);
          continue;
        }
        const previous = PREVIOUS_FIELD_KEYS.includes(input) ? [filter[input]]
          : input === 'valueExpression' && typeof filter[input] === 'string'
            ? PREVIOUS_FIELD_EXPRESSION.exec(filter[input])?.slice(1) : undefined;
        if (previous) {
          const type = anchor?.reportFields?.get(previous[0]);
          const comparesId = filter.compareAs === 'id' || CARD_FIELDS.has(field) && field !== 'Class';
          if (!anchor || !['equals', 'in'].includes(op) || ![undefined, false].includes(filter.negate) ||
              ![undefined, 'include'].includes(filter.scope) || filter.skipIfParamMissing || !fieldName(field)) fail('field_path_unconfirmed');
          if (anchor.reportFields) {
            if (!ANCHOR_FIELD_TYPES.has(type) || type === 'reference' && !comparesId) fail('field_path_unconfirmed');
          } else {
            if (!fieldName(previous[0])) unsupported('invalid_filter', input);
            await resolveColumn(anchor, previous[0], true);
          }
          await proveTargetPath(source, field, true);
          continue;
        }
        if (input === 'valueExpression') {
          if (step.type !== 'selectCards' || typeof filter[input] !== 'string') unsupported('invalid_filter', input);
          name = /^\$\{param\.([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(filter[input])?.[1];
          if (!name && filter[input].includes('${')) unsupported('invalid_filter', input);
        } else if (input === 'valueParam' || input === 'valuesParam') name = filter[input];
        const value = name !== undefined ? parameter(name) : filter[input];
        const missing = value === undefined || value === null || value === '';
        const unary = ['exists', 'notExists', 'isIpv4', 'isIpv4Network'].includes(op);
        if (filter.skipIfParamMissing === true) {
          if (step.type !== 'selectCards' || unary || !name || !Object.hasOwn(spec.params || {}, name) ||
              !record(spec.params[name]) || spec.params[name].required) unsupported('invalid_filter', 'skipIfParamMissing');
          if (missing) continue;
        }
        if (!unary && (missing || (Array.isArray(value) ? !value.length || value.some((v) => !scalar(v)) : !scalar(value)))) {
          unsupported('invalid_filter', input || 'value');
        }
        if (rows) {
          if (!knownColumn(source, field)) unsupported('invalid_filter', 'column');
          await resolveColumn(source, field, true);
        } else await proveTargetPath(source, field, true);
      }
    };
    const scalar = (value) => typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value);
    const guardCardRowMetadata = (source) => {
      // Cell metadata reads raw identity fields even for an explicit table projection.
      const reserved = ['SourceClass', 'SourceId', 'RelatedClass', 'RelatedId', 'Domain'];
      if (source.relation) reserved.push('SourceCode', 'SourceDescription', ...RELATION_FIELDS);
      for (const name of source.names) {
        const keys = new Set([...classes.get(name).keys(), ...source.projections.keys()]);
        if ([...keys].some((key) => reserved.includes(key) || /(?:[._])(?:Class|class)$/.test(key))) fail('field_path_unconfirmed');
        for (const key of keys) {
          if (key === 'Class' || !key.endsWith('Class')) continue;
          const prefix = key.slice(0, -'Class'.length);
          if (['Id', '_Id', '_id', '__id', '_SourceId', '_RelatedId', 'SourceId', 'RelatedId'].some((id) => keys.has(prefix + id))) {
            fail('field_path_unconfirmed');
          }
        }
      }
    };
    const addProjections = async (step, output, source, keys) => {
      const key = oneOf(step, keys);
      if (!key) return;
      if (Array.isArray(step[key]) && !step[key].length) return;
      const projections = list(Array.isArray(step[key]) ? [...new Set(step[key])] : step[key],
        (value) => typeof value === 'string' || record(value), key);
      const keep = [];
      for (const value of projections) {
        if (record(value)) only(value, ['path', 'as', 'multiMode', 'separator', 'emptyRow']);
        const path = typeof value === 'string' ? value : value.path;
        const field = record(value) && Object.hasOwn(value, 'as') ? value.as : path;
        if (typeof path !== 'string' || !path || path !== path.trim() || typeof field !== 'string' || !field ||
            (field !== path && !fieldName(field)) || source.projections.has(field) ||
            (record(value) && value.multiMode !== undefined && value.multiMode !== 'join') ||
            (source.relation && (field !== path || value.emptyRow !== undefined && value.emptyRow !== true ||
              value.separator !== undefined && typeof value.separator !== 'string'))) {
          unsupported('invalid_projection', key);
        }
        const existing = source.copied?.has(field) || source.relation && RELATION_ROW.has(field);
        if (field !== path && (existing || CARD_FIELDS.has(field) || hasTargetField(source, field))) fail('field_path_unconfirmed');
        // buildRelationResultRow only adds derived paths from string entries;
        // direct attributes already exist, and Designer objects still require proof.
        if (!existing && (!source.relation || typeof value === 'string' && (path.includes('.') || path.includes('{')))) {
          source.projections.set(field, path);
        }
        if (await (existing ? resolveColumn(source, field, false) : proveTargetPath(source, path, false))) keep.push(value);
        else { partial = true; removedProjection = true; }
      }
      if (keep.length) output[key] = structuredClone(keep);
      else delete output[key];
    };

    const rowColumns = (source) => {
      if (source.inputs) return new Set(source.inputs.keys());
      if (source.reportFields) return new Set(source.reportFields.keys());
      const columns = new Set([...CARD_ROW, ...source.projections.keys()]);
      if (!source.relation || source.fetchRelated) {
        for (const name of source.names) for (const key of classes.get(name).keys()) {
          if (!key.startsWith('_')) columns.add(key);
        }
      }
      if (source.relation) for (const key of RELATION_ROW) columns.add(key);
      if (source.copied) for (const key of source.copied.keys()) columns.add(key);
      return columns;
    };
    // Track pairs, never independent class/id columns: a match can contain many
    // cards and an export can declare fields named Class and _id without proving either.
    const cardSource = (names) => ({
      names, projections: new Map(), identities: new Map([['Class', { id: '_id', names }]])
    });
    const copyDriverColumns = (source, driver, step) => {
      const prefix = step.sourcePrefix === undefined ? 'Source_' : step.sourcePrefix;
      if (!fieldName(prefix)) {
        deferUnsupported('invalid_prefix', 'sourcePrefix');
        // A literal prefix such as "Source." still identifies exact copies.
        if (typeof prefix !== 'string' || !prefix) return;
      }
      if (!driver || step.includeSource === false) return;
      const copied = new Map();
      const ambiguous = new Set();
      for (const key of rowColumns(driver)) {
        if (key.startsWith('__') || source.relation && CARD_ROW.has(key)) continue;
        const column = prefix + key;
        if (CARD_FIELDS.has(column) || CARD_ROW.has(column) || RELATION_ROW.has(column)) fail('field_path_unconfirmed');
        if (hasTargetField(source, column.split('.', 1)[0])) {
          // prefixedRowKeys reads identity keys even outside the projection.
          if (/(?:Class|Id|[._](?:class|id|Type|_type))$/.test(column)) fail('field_path_unconfirmed');
          ambiguous.add(column);
          pendingAmbiguity = true;
        }
        copied.set(column, key);
        if (copied.size > MAX_PROOF_COLUMNS) unsupported('column_limit', 'sourcePrefix');
      }
      for (const [key, { id, names }] of driver.identities || []) {
        if (copied.has(prefix + key) && copied.has(prefix + id)) {
          source.identities.set(prefix + key, { id: prefix + id, names });
        }
      }
      Object.assign(source, { driver, prefix, copied, ambiguous });
      evidence.push(['copy', step.from, prefix]);
    };
    const provePairs = async (left, right, pairs) => {
      if (!left || !right) unsupported('missing_source', !left ? 'from' : 'with');
      for (const pair of pairs) {
        await resolveColumn(left, pair.left, true);
        await resolveColumn(right, pair.right, true);
      }
    };
    // Keep provenance per output, including both origins of common union keys.
    // Flatten earlier operations so shared subtrees are not traversed exponentially.
    const mergedRows = (step, left, right, pairs) => {
      const union = step.type === 'unionRows';
      const prefix = union ? '' : step.rightPrefix ?? step.with + '_';
      if (!union && (typeof prefix !== 'string' || !prefix.trim() || prefix.startsWith('__'))) unsupported('invalid_prefix', 'rightPrefix');
      const inputs = new Map();
      const sparse = new Set();
      const add = (output, source, key) => {
        const entries = inputs.get(output) || [];
        for (const [origin, field] of source.inputs?.get(key) || [[source, key]]) {
          if (!entries.some(([item, name]) => item === origin && name === field)) entries.push([origin, field]);
        }
        inputs.set(output, entries);
        if (inputs.size > MAX_PROOF_COLUMNS) unsupported('column_limit');
        if (source.sparse?.has(key)) sparse.add(output);
      };
      const leftColumns = rowColumns(left);
      const rightColumns = rowColumns(right);
      for (const key of leftColumns) {
        // Runtime collision suffixes depend on the actual row shape.
        if (!union && key.startsWith(prefix)) fail('field_path_unconfirmed');
        add(key, left, key);
      }
      for (const key of rightColumns) add(prefix + key, right, key);
      if (union) {
        const used = new Set(inputs.keys());
        for (const key of used) if (!leftColumns.has(key) || !rightColumns.has(key)) sparse.add(key);
        for (const pair of pairs) if (pair.output !== undefined) {
          if (!isCommonUnionOutputAvailable(pair, true, used) || !leftColumns.has(pair.left) ||
              !rightColumns.has(pair.right) || CARD_FIELDS.has(pair.output) || RELATION_FIELDS.has(pair.output) || /Class$/.test(pair.output)) {
            fail('field_path_unconfirmed');
          }
          used.add(pair.output);
          add(pair.output, left, pair.left);
          add(pair.output, right, pair.right);
        }
      }
      const identities = new Map(left.identities);
      if (union) {
        for (const [key, pair] of identities) {
          const other = right.identities?.get(key);
          if (other?.id !== pair.id || !sameNames(pair.names, other.names)) identities.delete(key);
        }
      } else {
        for (const [key, { id, names }] of right.identities || []) {
          identities.set(prefix + key, { id: prefix + id, names });
        }
      }
      return { names: sorted(new Set([...left.names, ...right.names])), inputs, sparse, identities };
    };
    const sameNames = (left, right) => left.length === right.length && left.every((name, i) => name === right[i]);
    const proveDriver = async (step, origin) => {
      if (!origin) unsupported('missing_source', 'from');
      const classKey = oneOf(step, ['sourceClassColumn', 'classColumn']);
      const idKey = oneOf(step, ['sourceIdColumn', 'idColumn']);
      const classColumn = classKey ? step[classKey] : 'Class';
      const idColumn = idKey ? step[idKey] : '_id';
      const identity = origin.identities?.get(classColumn);
      if (!identity) unsupported('unproven_identity', classKey || 'from');
      if (identity.id !== idColumn) unsupported('unproven_identity', idKey || 'sourceIdColumn');
      // executeExistsRelatedRows correlates its output on the unprefixed pair.
      if (step.type === 'existsRelatedRows' && classColumn !== 'Class') unsupported('unproven_identity', classKey);
      await resolveColumn(origin, classColumn, true);
      await resolveColumn(origin, idColumn, true);
      if (step.sourceClass !== undefined && (identity.names.length !== 1 || identity.names[0] !== step.sourceClass)) {
        unsupported('unproven_identity', 'sourceClass');
      }
      evidence.push(['driver', step.from, classColumn, idColumn, identity.names]);
      return identity.names;
    };

    for (const [index, step] of spec.steps.entries()) {
      stepIndex = index;
      const output = executionSpec.steps[index];
      if (!record(step) || !fieldName(step.as) || aliases.has(step.as)) unsupported('invalid_alias', 'as');
      stepAlias = step.as;
      let source;
      if (step.type === 'callReport' && allowReportCalls) {
        only(step, [...BASIC_STEP, 'id', 'reportCode', 'exportName', 'bindings', 'output']);
        if (!technicalName(step.reportCode) || !fieldName(step.exportName) || !record(step.bindings) ||
            !validReportFunctionOutput(step.output)) unsupported('invalid_report_call');
        source = { names: step.output.className ? [step.output.className] : [], projections: new Map(),
          reportFields: new Map(step.output.fields.map(({ name, type }) => [name, type])) };
        evidence.push(['report_call', step]);
      } else if (step.type === 'selectCards') {
        only(step, [...SELECT_STEP, 'from']);
        const anchor = step.from === undefined ? undefined : aliases.get(step.from);
        if (step.from !== undefined && !anchor) fail('field_path_unconfirmed');
        source = cardSource(await branch(operand(step, 'className', 'classNameParam')));
        copyDriverColumns(source, anchor, step);
        await proveFilters(step, source, anchor);
        await addProjections(step, output, source, ['columns', 'cardColumns', 'outputColumns']);
      } else if (step.type === 'filterRows') {
        only(step, [...BASIC_STEP, 'from', 'filters', 'where', 'filterJoin', 'ruleJoin']);
        if (Object.hasOwn(step, 'ruleJoin')) deferUnsupported('unknown_setting', 'ruleJoin');
        source = aliases.get(step.from);
        if (!source) unsupported('missing_source', 'from');
        await proveFilters(step, source);
      } else if (step.type === 'matchRows' || step.type === 'semiJoinRows') {
        only(step, [...BASIC_STEP, 'from', ...MATCH_KEYS, step.type === 'matchRows' ? 'rightPrefix' : 'ruleJoin']);
        const left = aliases.get(step.from);
        const right = aliases.get(step.with);
        const pairs = matchingPairs(step);
        await provePairs(left, right, pairs);
        source = step.type === 'matchRows' ? mergedRows(step, left, right, pairs) : left;
        evidence.push([step.type, step.from, step.with, pairs, step.rightPrefix]);
      } else if (['unionRows', 'differenceRows', 'intersectRows'].includes(step.type)) {
        only(step, [...BASIC_STEP, 'from', 'with', 'on', 'caseSensitive', 'distinct']);
        const left = aliases.get(step.from);
        const right = aliases.get(step.with);
        const pairs = setPairs(step.on);
        if (step.type !== 'unionRows' && pairs.some((pair) => pair.output !== undefined)) unsupported('invalid_set_key', 'output');
        await provePairs(left, right, pairs);
        source = step.type === 'unionRows' ? mergedRows(step, left, right, pairs) : left;
        evidence.push([step.type, step.from, step.with, pairs]);
      } else if (step.type === 'enrichRows' && step.purpose === 'viewComposer') {
        only(step, [...BASIC_STEP, 'from', 'columns']);
        source = aliases.get(step.from);
        if (!source || source.reportFields) unsupported('invalid_projection', 'from');
        if (!Array.isArray(step.columns)) unsupported('invalid_projection', 'columns');
        // Materialized paths are copied by later steps, but are not present
        // on the original alias or on other branches derived from it.
        if (source.projections) source = { ...source, projections: new Map(source.projections) };
        const kept = [];
        const seen = new Set();
        for (const column of step.columns) {
          only(column, ['path', 'as', 'multiMode', 'separator', 'emptyRow']);
          const { path, as, multiMode, emptyRow, separator } = column;
          if (path !== as || typeof path !== 'string' || seen.has(path) ||
              (multiMode !== undefined && !['join', 'rows'].includes(multiMode)) ||
              (separator !== undefined && typeof separator !== 'string') ||
              (emptyRow !== undefined && typeof emptyRow !== 'boolean') ||
              (source.projections?.has(path) && source.projections.get(path) !== path)) fail('field_path_unconfirmed');
          seen.add(path);
          // Only exact driver copies are already materialized on this row.
          if (source.projections && (!source.relation || source.fetchRelated) && !source.copied?.has(path) &&
              (path.includes('.') || path.includes('{'))) {
            source.projections.set(path, path);
          }
          // Row expansion or omission changes the population and is not display-only.
          if (await resolveColumn(source, path, multiMode === 'rows' || emptyRow === false)) kept.push(column);
          else { partial = true; removedProjection = true; }
        }
        output.columns = kept;
      } else if (step.type === 'expandRelations' || step.type === 'existsRelatedRows') {
        const exists = step.type === 'existsRelatedRows';
        only(step, exists ? [...EXPAND_STEP, ...MATCH_KEYS] : EXPAND_STEP);
        const origin = aliases.get(step.from);
        const drivers = await proveDriver(step, origin);
        const direction = domainDirection(step.direction);
        if (!['source', 'destination', 'both'].includes(direction)) unsupported('invalid_direction', 'direction');
        const selected = list(operand(step, 'domain', 'domainParam'), technicalName, 'domain', 'invalid_domain');
        const targetNames = list(operand(step, 'targetClass', 'targetClassParam'), technicalName, 'targetClass', 'invalid_class');
        const targets = new Set();
        const publicCatalog = await readList('/classes?limit=1000&detailed=true', 'classes');
        const topology = (items) => sorted(items.keys()).map((name) => {
          const item = items.get(name);
          return [name, item.parent || '', item.active === true, item.prototype === true, deniedMetadata(item)];
        });
        if (JSON.stringify(topology(catalog)) !== JSON.stringify(topology(publicCatalog))) fail('metadata_unconfirmed');
        classIndex ??= domainCatalog(catalog.values());
        for (const requested of targetNames) {
          const name = domainClass(classIndex, requested);
          if (!name) failDomain('domain_target_missing', {
            domain: selected[0], direction, sourceClass: drivers[0], targetClass: requested
          }, direction === 'both' ? undefined : direction === 'source' ? 'destination' : 'source', requested);
          for (const candidate of await branch(name)) targets.add(candidate);
        }
        const names = new Set();
        for (const domain of selected) for (const name of await endpoints(domain, drivers, targets, direction)) names.add(name);
        source = { ...cardSource(sorted(names)), relation: true, driver: origin, fetchRelated: step.fetchRelated !== false };
        source.identities.set('RelatedClass', { id: 'RelatedId', names: source.names });
        source.identities.set('SourceClass', { id: 'SourceId', names: drivers });
        copyDriverColumns(source, origin, step);
        const columnKey = oneOf(step, ['columns', 'relatedColumns']);
        if (!source.fetchRelated && columnKey && !(Array.isArray(step[columnKey]) && !step[columnKey].length)) {
          unsupported('unavailable_relation_column', columnKey);
        }
        if (exists) {
          if (step.relatedColumns !== undefined || !source.fetchRelated ||
              step.columns !== undefined && !Array.isArray(step.columns)) unsupported('invalid_projection', 'columns');
          const pairs = matchingPairs(step);
          for (const field of new Set([...(step.columns || []), ...pairs.map((pair) => pair.right)])) {
            if (typeof field !== 'string' || RELATION_ROW.has(field) ||
                source.copied && field.startsWith(source.prefix)) fail('field_path_unconfirmed');
            source.projections.set(field, field);
            await pathProof(source.names, field, true);
          }
          guardCardRowMetadata(source);
          await provePairs(aliases.get(step.with), source, pairs);
          evidence.push([step.type, step.from, step.with, source.names, pairs]);
          source = origin;
        } else await addProjections(step, output, source, ['columns', 'relatedColumns']);
      } else unsupported('unsupported_step', 'type');
      if (step.type !== 'filterRows' && !source.reportFields && !source.inputs) guardCardRowMetadata(source);
      aliases.set(step.as, source);
      stepIndexes.set(step.as, index);
      evidence.push([step.as, step.type, source.names]);
    }
    stepAlias = undefined;
    stepIndex = undefined;

    const provePresentation = async (settings, source) => {
      for (const key of ['sortColumn', 'groupBy']) if (settings[key]) await resolveColumn(source, settings[key], true);
      if (settings.rowGroupBy !== undefined) {
        const columns = typeof settings.rowGroupBy === 'string' ? settings.rowGroupBy.split(',') : settings.rowGroupBy;
        if (!Array.isArray(columns)) unsupported('invalid_presentation', 'rowGroupBy');
        for (const column of columns) {
          if (typeof column !== 'string') unsupported('invalid_presentation', 'rowGroupBy');
          if (column.trim()) await resolveColumn(source, column.trim(), true);
        }
      }
      if (settings.columnLinks !== undefined) {
        if (!record(settings.columnLinks)) unsupported('invalid_presentation', 'columnLinks');
        for (const [column, link] of Object.entries(settings.columnLinks)) {
          only(link, ['mode', 'target', 'urlTemplate', 'textTemplate']);
          if (!['auto', 'text', 'link'].includes(link.mode) || ![undefined, 'blank', 'self'].includes(link.target)) {
            unsupported('invalid_presentation', 'columnLinks');
          }
          await resolveColumn(source, column, true);
          for (const template of [link.urlTemplate, link.textTemplate]) {
            if (template === undefined) continue;
            if (typeof template !== 'string' || template.replace(/\$\{[^{}]+\}/g, '').includes('${')) {
              unsupported('invalid_link_template', 'columnLinks');
            }
            for (const [, token] of template.matchAll(/\$\{([^{}]+)\}/g)) {
              const key = token.trim();
              if (key.startsWith('row.')) await resolveColumn(source, key.slice(4), true);
              else if (!/^(?:mysource|params?)\.[\p{L}_][\p{L}\p{N}_]*$/u.test(key)) unsupported('invalid_link_template', 'columnLinks');
            }
          }
        }
      }
      if (settings.rowGroups !== undefined) {
        if (!Array.isArray(settings.rowGroups)) unsupported('invalid_presentation', 'rowGroups');
        for (const group of settings.rowGroups) {
          only(group, ['column', 'field', 'name']);
          const key = oneOf(group, ['column', 'field', 'name']);
          if (!key) unsupported('invalid_presentation', 'rowGroups');
          await resolveColumn(source, group[key], true);
        }
      }
    };
    const presentationTables = spec.result.presentation?.tables ?? [];
    if (!Array.isArray(presentationTables)) unsupported('invalid_presentation', 'tables');
    const visibleColumns = new Map();
    for (const [index, table] of tableSpecs.entries()) {
      stepIndex = stepIndexes.get(table?.name);
      only(table, TABLE);
      const source = aliases.get(table.name);
      if (!source || visibleColumns.has(table.name)) unsupported('invalid_table', 'name');
      if (!Array.isArray(table.columns) || !table.columns.length) unsupported('implicit_columns', 'columns');
      // A missing display grant must not mask an ambiguous output later in the table.
      if (table.columns.some((column) => source.ambiguous?.has(column))) fail('field_path_unconfirmed');
      await provePresentation(table, source);
      if (table.presentation) {
        only(table.presentation, [...TABLE_PRESENTATION, 'largeTable'], 'display_fields_unconfirmed');
        if (Object.hasOwn(table.presentation, 'largeTable')) {
          const paged = table.presentation.largeTable;
          only(paged, ['mode', 'groupKeys', 'reductions', 'selector']);
          const config = normalizeLargeTablePresentation(paged);
          if (!config) unsupported('invalid_presentation', 'largeTable');
          for (const reduction of paged.reductions || []) only(reduction, ['column', 'kind', 'fields', 'separator']);
          const aggregateFields = new Set([...config.groupKeys, ...config.reductions.flatMap(({ column, fields }) => [column, ...(fields || [])])]);
          for (const field of aggregateFields) {
            if (!knownColumn(source, field) || !table.columns.includes(field)) fail('aggregate_fields_unconfirmed');
            await resolveColumn(source, field, true);
          }
          if (aggregateFields.size) evidence.push(['table_aggregate', table.name, config.groupKeys,
            config.reductions.map(({ kind, column, fields }) => [kind, column, fields || []])]);
          if (paged.mode === 'key') {
            only(paged.selector, ['kind', 'source', 'idField', 'labelField', 'matchField', 'parameter']);
            const selector = config.selector;
            if (selector.parameter !== undefined && (!fieldName(selector.parameter) || !record(spec.params?.[selector.parameter]))) {
              unsupported('invalid_selector', 'parameter');
            }
            const options = selector.kind === 'class' ? { names: await branch(selector.source), projections: new Map() }
              : selector.kind === 'result' && aliases.get(selector.source);
            if (!options || !knownColumn(options, selector.idField) || !knownColumn(options, selector.labelField) ||
                !knownColumn(source, selector.matchField)) unsupported('invalid_selector', 'selector');
            await resolveColumn(options, selector.idField, true);
            await resolveColumn(options, selector.labelField, true);
            await resolveColumn(source, selector.matchField, true);
          } else if (paged.selector !== undefined) unsupported('invalid_selector', 'selector');
        }
        await provePresentation(table.presentation, source);
      }
      const omitted = [];
      const kept = [];
      for (const column of list([...new Set(table.columns)], (value) => typeof value === 'string' && value !== '', 'columns')) {
        (await resolveColumn(source, column, false) ? kept : omitted).push(column);
      }
      if (!kept.length) fail('display_fields_unconfirmed');
      if (omitted.length) {
        partial = true;
        hidden.set(table.name, omitted);
      }
      const projected = executionSpec.result.tables[index];
      projected.columns = kept;
      visibleColumns.set(table.name, kept);
      projectLookupDisplay(table.presentation, projected.presentation, kept);
      if (table.columnLabels !== undefined) {
        if (!record(table.columnLabels)) unsupported('invalid_table', 'columnLabels');
        projected.columnLabels = projectColumnMap(table.columnLabels, kept);
      }
    }
    const presented = new Set();
    for (const [index, settings] of presentationTables.entries()) {
      stepIndex = stepIndexes.get(settings?.name);
      only(settings, ['name', ...TABLE_PRESENTATION]);
      if (!visibleColumns.has(settings.name) || presented.has(settings.name)) unsupported('invalid_presentation', 'name');
      presented.add(settings.name);
      await provePresentation(settings, aliases.get(settings.name));
      projectLookupDisplay(settings, executionSpec.result.presentation.tables[index], visibleColumns.get(settings.name));
    }
    stepIndex = undefined;
    const diagramField = async (source, field) => {
      if (source.reportFields) {
        const type = source.reportFields.get(field);
        if (!type || !SCALAR_DIAGRAM_TYPE.test(type) && !['id', 'number'].includes(type)) fail('diagram_access_unconfirmed');
        return;
      }
      if (!fieldName(field)) fail('diagram_access_unconfirmed');
      await resolveColumn(source, field, true);
      // D2 metadata embeds raw values, not only their rendered label. Do not
      // attest object-valued fields or ambiguous projection paths.
      if (source.relation && [...RELATION_FIELDS, 'SourceCode', 'SourceDescription'].includes(field)) return;
      const underlying = source.projections.get(field) || field;
      if (!fieldName(underlying)) fail('diagram_access_unconfirmed');
      for (const name of source.names) {
        const attribute = classes.get(name).get(underlying);
        if (CARD_FIELDS.has(underlying) && !attribute) continue;
        if (!attribute || !SCALAR_DIAGRAM_TYPE.test(attribute.type || '') || attribute.targetClass || attribute.targetType ||
            attribute.multiple === true || attribute.multiValued === true) fail('diagram_access_unconfirmed');
      }
    };
    const emptyList = (value) => value === undefined || Array.isArray(value) && value.length === 0;
    const templateFields = (template, acceptsField = fieldName) => {
      if (template === undefined) return [];
      if (typeof template !== 'string') fail('diagram_access_unconfirmed');
      const fields = [];
      const remainder = template.replace(/\$\{([^{}]+)\}/g, (_, token) => {
        const trimmed = token.trim();
        const parameter = /^(?:param|params)\.(.+)$/.exec(trimmed);
        if (parameter) {
          if (!fieldName(parameter[1])) fail('diagram_access_unconfirmed');
        } else {
          const name = trimmed.startsWith('row.') ? trimmed.slice(4) : trimmed;
          if (!acceptsField(name)) fail('diagram_access_unconfirmed');
          fields.push(name);
        }
        return '';
      });
      if (remainder.includes('${')) fail('diagram_access_unconfirmed');
      return fields;
    };
    const diagramIds = new Set();
    // Do not rewrite a signed diagram's execution inputs. Independently scoped
    // tables may still use a reduced projection.
    if (diagramSpecs.length && removedProjection) fail('diagram_access_unconfirmed');
    for (const diagram of diagramSpecs) {
      only(diagram, ['id', 'name', 'title', 'type', 'format', 'metadata', 'layout', 'maxNodes', 'maxEdges', 'maxGroups',
        'nodeMappings', 'groupMappings', 'edgeMappings', 'hierarchyMappings', 'classRelationRules',
        'authoring', 'templateGrammar', 'structureTree']);
      if (typeof diagram.name !== 'string' || !diagram.name.trim() || typeof diagram.id !== 'string' ||
          !diagram.id.trim() || diagramIds.has(diagram.id) || (diagram.type ?? 'topology') !== 'topology' ||
          !emptyList(diagram.classRelationRules) || !emptyList(diagram.hierarchyMappings)) fail('diagram_access_unconfirmed');
      diagramIds.add(diagram.id);
      const imported = diagram.authoring?.d2Import;
      const tree = diagram.structureTree?.version === 5 ? diagram.structureTree : imported?.structureTree;
      if (imported?.version !== 3 || imported.diagramId !== diagram.id || !/^[a-f0-9]{64}$/.test(imported.sourceHash || '') ||
          diagram.templateGrammar?.version !== 3 ||
          tree?.version !== 5 || !Array.isArray(tree.items) || !Array.isArray(diagram.templateGrammar.roles) ||
          !Array.isArray(diagram.templateGrammar.elements) ||
          (diagram.templateGrammar.edges !== undefined && !Array.isArray(diagram.templateGrammar.edges))) fail('diagram_access_unconfirmed');
      const placements = new Map(tree.items.map((item) => [item.id, item]));
      if (placements.size !== tree.items.length) fail('diagram_access_unconfirmed');
      const blueprints = new Map(diagram.templateGrammar.elements.map((item) => [item.key, item]));
      const edgeBlueprints = new Set((diagram.templateGrammar.edges || []).map((item) => item.key));
      const parents = new Set((tree?.items || []).map(({ parentId }) => parentId).filter(Boolean));
      const containerRoles = new Set(diagram.templateGrammar.roles.filter((role) => role.visualKind === 'container' ||
        role.groupElementKeys?.length).map(({ roleId }) => roleId));
      const groupItems = new Set(Array.isArray(diagram.groupMappings) ? diagram.groupMappings.map((mapping) =>
        mapping?.importRole?.structureItemId) : []);
      // Container labels have a second renderer using the saved tree, including child tokens.
      for (const item of tree.items) if (containerRoles.has(item.roleId) || groupItems.has(item.id)) {
        const tokens = templateFields(item.mapping?.primary?.labelTemplate);
        const structural = item.mapping?.materialization?.kind === 'structural' &&
          !diagram.groupMappings?.some((mapping) => mapping.from && mapping.importRole?.structureItemId === item.id);
        if (tokens.some((token) => !structural || token !== 'Description')) fail('diagram_access_unconfirmed');
      }
      const bindings = [];
      for (const [family, fields] of Object.entries(DIAGRAM_FIELDS)) {
        const mappings = diagram[family] ?? [];
        if (!Array.isArray(mappings)) fail('diagram_access_unconfirmed');
        for (const mapping of mappings) {
          only(mapping, ['id', 'from', 'fields', 'label', 'labelTemplate', 'labelFields', 'labelFallbackDisabled', 'dataProfile',
            'staticRows', 'importRole', 'disableImplicitGroup', 'singleton', 'relatedBindings', 'endpointFields', 'endpointProfiles',
            ...(family === 'edgeMappings' ? ['type', 'kind', 'direction', 'aggregation'] : [])]);
          only(mapping.fields, fields);
          if (!emptyList(mapping.relatedBindings) || !emptyList(mapping.endpointFields) || !emptyList(mapping.endpointProfiles) ||
              !emptyList(mapping.importRole?.parentCorrelations) || mapping.importRole?.materialization === 'parentCard' ||
              (mapping.type && !['generic', 'computed', 'domain'].includes(mapping.type))) fail('diagram_access_unconfirmed');
          const role = mapping.importRole;
          if (!record(role)) fail('diagram_access_unconfirmed');
          if (family === 'edgeMappings') {
            if (!edgeBlueprints.has(role.elementKey)) fail('diagram_access_unconfirmed');
          } else {
            const item = placements.get(role.structureItemId);
            const blueprint = blueprints.get(role.elementKey);
            if (!item || item.templateElementKey !== role.elementKey ||
                blueprint?.kind !== (family === 'groupMappings' ? 'group' : 'node') ||
                blueprint?.roleKey !== role.key) fail('diagram_access_unconfirmed');
          }
          if (mapping.dataProfile) only(mapping.dataProfile, ['name', 'className', 'includeSourceRef', 'fields']);
          const source = mapping.from ? aliases.get(mapping.from) : null;
          if (source?.inputs) fail('diagram_access_unconfirmed');
          const acceptsField = source?.reportFields ? (field) => source.reportFields.has(field) : fieldName;
          const required = family === 'edgeMappings' ? ['source', 'target'] : ['id'];
          if (required.some((key) => !acceptsField(mapping.fields[key]))) fail('diagram_access_unconfirmed');
          const aggregation = mapping.aggregation;
          if (validateEdgeAggregation(aggregation).length) fail('diagram_access_unconfirmed');
          const dataFields = mapping.dataProfile?.fields ?? [];
          const labelFields = mapping.labelFields ?? [];
          if (![dataFields, labelFields].every((value) => Array.isArray(value) && value.every(acceptsField))) fail('diagram_access_unconfirmed');
          const used = new Set([...Object.values(mapping.fields), ...dataFields, ...labelFields, ...templateFields(mapping.labelTemplate, acceptsField),
            ...(aggregation?.enabled ? aggregation.groupBy || [] : [])]);
          if (!mapping.from) {
            if ((family === 'edgeMappings' && (role.templateStatic !== true || aggregation?.enabled)) ||
                !Array.isArray(mapping.staticRows) || !mapping.staticRows.every((row) =>
              record(row) && Object.entries(row).every(([key, val]) => fieldName(key) && (val === null || scalar(val))))) fail('diagram_access_unconfirmed');
            continue;
          }
          if (!source || !emptyList(mapping.staticRows) || parents.has(mapping.importRole?.structureItemId)) fail('diagram_access_unconfirmed');
          for (const className of [mapping.importRole?.primaryCardSourceClassName, mapping.dataProfile?.className]) {
            if (className && (source.names.length !== 1 || source.names[0] !== className)) fail('diagram_access_unconfirmed');
          }
          if (mapping.importRole?.sourceAlias && !aliases.has(mapping.importRole.sourceAlias)) fail('diagram_access_unconfirmed');
          // These fields are exposed implicitly as structured data/source references.
          for (const field of ['Code', 'Description']) if (!source.reportFields || source.reportFields.has(field)) used.add(field);
          const fallback = new Set([...DIAGRAM_IMPLICIT_FIELDS, ...DIAGRAM_FALLBACK_FIELDS[family]].map((name) => name.toLowerCase()));
          // The renderer falls back case-insensitively and serializes implicit
          // fields even when they are not in the explicit data profile.
          const available = source.reportFields ? source.reportFields.keys()
            : [...source.projections.keys(), ...source.names.flatMap((name) => [...classes.get(name).keys()])];
          for (const field of available) {
            if (fallback.has(field.toLowerCase())) used.add(field);
          }
          for (const field of used) await diagramField(source, field);
          bindings.push([family, mapping.from, sorted(used)]);
        }
      }
      if (!bindings.length) fail('diagram_access_unconfirmed');
      evidence.push(['diagram', diagram.id, imported.sourceHash, bindings]);
    }
    pendingAmbiguity = false;
    if (deferredIssue) {
      stepIndex = deferredIssue.stepIndex;
      unsupported(deferredIssue.issue, deferredIssue.setting);
    }
    // Defer probes until the plan has proved all other grants and endpoint branches.
    if (!accessIssue) {
      for (const domain of domainsNeedingRead) {
        assertDeadline?.();
        const status = await confirmDomainRead(domain, domains.get(domain).used);
        if (status === 'denied') {
          accessIssue = { kind: 'domain', issue: 'domain_access_denied' };
          fail('access_denied', true);
        }
        if (status !== 'allowed') accessIssue ??= { kind: 'domain', domain,
          issue: status === 'missing' ? 'domain_sample_missing' : 'domain_sample_unconfirmed' };
      }
    }
    if (accessIssue) fail(partial ? 'display_fields_unconfirmed' : 'metadata_permission_unconfirmed', deniedProjection);
    const dependencies = { classes: sorted(classes.keys()), domains: sorted(domains.keys()) };
    const hiddenColumnsByTable = Object.fromEntries(hidden);
    const domainShape = dependencies.domains.map((name) => [name, ...['source', 'destination'].map((key) => {
      const { rule, used } = domains.get(name);
      return [rule[key].root, sorted(used[key])];
    })]);
    // Execution traces include source-column counts even when a table projects fewer fields.
    const classShape = dependencies.classes.map((name) => {
      const fields = classes.get(name);
      return [name, sorted(fields.keys()).map((field) =>
        [field, ...attributeShape(fields.get(field), inheritedFields.has(JSON.stringify([name, field])))])];
    });
    const fields = sorted(usedFields.keys()).map((key) => usedFields.get(key));
    const shapeHash = createHash('sha256').update(JSON.stringify([4, dependencies, evidence, classShape, domainShape,
      fields, [...hidden]])).digest('hex');
    assertDeadline?.();
    return { ok: true, shapeHash, dependencies, fields, fieldCount: fields.length, hiddenColumnsByTable, executionSpec, partial,
      sourceAccess: { classShape, domainShape, domainRules: new Map([...domains].map(([name, entry]) => [name, entry.rule])) } };
  } catch (error) {
    if (error?.reportLimits || ['report_execution_limit', 'table_result_incomplete', 'draft_preview_timeout',
      'execution_cancelled'].includes(error?.code)) throw error;
    const failure = error?.classProof || { ok: false, reason: 'metadata_unconfirmed', denied: false };
    // An interrupted proof cannot establish that a collision is unused.
    if (pendingAmbiguity && !deniedProjection && failure.reason === 'unsupported_plan') {
      return { ok: false, reason: 'field_path_unconfirmed', denied: false };
    }
    if (diagnostics && failure.reason === 'unsupported_plan') {
      const step = spec?.steps?.[stepIndex];
      diagnostics.planIssue = {
        ...(error.planIssue || { issue: 'invalid_report' }),
        ...(stepIndex !== undefined ? { stepIndex } : {}),
        ...(diagnosticName(step?.as) ? { stepAlias: step.as } : {}),
        ...(diagnosticName(step?.type) ? { stepType: step.type } : {})
      };
    }
    // Session-only execution uses the original spec, not the reduced projection.
    if (deniedProjection && ['unsupported_plan', 'metadata_unconfirmed'].includes(failure.reason)) {
      return { ...failure, denied: true };
    }
    return failure;
  } finally {
    if (diagnostics) {
      diagnostics.dependencies = { classes: classes.size, domains: domains.size, fields: usedFields.size };
      if (accessIssue) diagnostics.accessIssue = { mode, ...accessIssue };
    }
  }
}
