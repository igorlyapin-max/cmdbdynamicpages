import { createHash } from 'node:crypto';
import { resolveTemplateParameters } from './template-parameters.mjs';
import { normalizeLargeTablePresentation } from './report-table-pages.mjs';
import { validateEdgeAggregation } from './diagram-edge-aggregation.mjs';
import { validReportFunctionOutput } from './report-functions.mjs';
import { isCommonUnionOutputAvailable } from './assistant-object-flow.mjs';

const REST = '/cmdbuild/services/rest/v3';
const FIELD = /^[\p{L}_][\p{L}\p{N}_]*$/u;
const NAME = /^[A-Za-z][A-Za-z0-9_]*$/;
const CARD_FIELDS = new Set(['Class', '_id', 'Id']);
const RELATION_FIELDS = new Set(['SourceClass', 'SourceId', 'Domain',
  'RelationId', 'RelationDirection', 'RelationSourceSide', 'RelatedClass', 'RelatedId', 'RelatedReadStatus']);
const FILTER_KEYS = ['path', 'column', 'attribute', 'field', 'op', 'operator', 'value', 'values', 'valueParam',
  'valuesParam', 'valueExpression', 'regexExpression', 'regex', 'skipIfParamMissing', 'scope', 'caseSensitive', 'compareById', 'compareAs', 'negate'];
const OPERATORS = new Set(['equals', 'notEquals', 'in', 'notIn', 'contains', 'notContains', 'startsWith', 'endsWith',
  'gt', 'gte', 'lt', 'lte', 'exists', 'notExists', 'isIpv4', 'isIpv4Network', 'ipv4InNetwork', 'matches']);
const MATCH_OPERATORS = new Set(['equals', 'notEquals', 'contains', 'regexMatch', 'ipv4InCidr', 'ipv4InRange',
  'ipv4CidrOverlaps', 'ipv4CidrContains']);
const MATCH_KEYS = ['with', 'rules', 'where', 'caseSensitive'];
// Self-matches can double the number of output columns at every step.
const MAX_PROOF_COLUMNS = 10000;
const BASIC_STEP = ['type', 'as', 'label', 'purpose', 'managedBy', 'limit'];
const SELECT_STEP = [...BASIC_STEP, 'className', 'classNameParam', 'filters', 'where', 'filterJoin', 'columns',
  'cardColumns', 'outputColumns', 'scanLimit', 'deduplicateCards', 'dedupeCards'];
const PREVIOUS_FIELD_KEYS = ['valueColumn', 'sourceColumn', 'fromColumn'];
const ANCHOR_FIELD_TYPES = new Set(['id', 'reference', 'string', 'text', 'integer', 'number', 'boolean']);
const PREVIOUS_FIELD_EXPRESSION = /^\$\{previous\.([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)\}$/;
const EXPAND_STEP = [...BASIC_STEP, 'from', 'domain', 'domainParam', 'targetClass', 'targetClassParam',
  'direction', 'includeSource', 'sourcePrefix', 'distinct', 'skipMissingSource', 'columns', 'relatedColumns', 'fetchRelated'];
const LOOKS = ['title', 'titleAlign', 'density', 'fontSize', 'zebra', 'sortable', 'filters', 'sortDirection'];
const TABLE = [...LOOKS, 'name', 'columns', 'columnLabels', 'published', 'label', 'emptyText', 'titleParam', 'mode', 'view', 'presentation',
  'sortColumn', 'groupBy', 'rowGroups'];
const TABLE_PRESENTATION = [...LOOKS, 'mode', 'hideTitle', 'hideGroupColumn', 'sortColumn', 'groupBy', 'rowGroups',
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

function fail(reason = 'unsupported_plan', denied = false) {
  throw Object.assign(new Error(reason), { classProof: { ok: false, reason, denied } });
}

function only(value, keys, reason) {
  if (!record(value) || Object.keys(value).some((key) => !keys.includes(key))) fail(reason);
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

function list(value, check) {
  const items = Array.isArray(value) ? value : [value];
  if (!items.length || items.some((item) => !check(item)) || new Set(items).size !== items.length) fail();
  return items;
}

function oneOf(object, keys) {
  const present = keys.filter((key) => Object.hasOwn(object, key));
  if (present.length > 1) fail();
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
  if (!Array.isArray(rules) || !rules.length || ![undefined, 'all', 'any'].includes(step.ruleJoin)) fail();
  return rules.map((rule) => {
    only(rule, ['action', 'scope', 'negate', 'not', 'operator', 'op', 'left', 'right',
      'leftColumn', 'leftField', 'leftRegex', 'rightColumn', 'rightField', 'rightRegex']);
    const operator = oneOf(rule, ['operator', 'op']);
    if (operator && !MATCH_OPERATORS.has(rule[operator])) fail();
    const side = (key) => {
      const binding = oneOf(rule, [key, key + 'Column', key + 'Field']);
      let name = rule[binding];
      if (binding === key) {
        only(name, ['column', 'field', 'path', 'regex']);
        name = name[oneOf(name, ['column', 'field', 'path'])];
      }
      if (typeof name !== 'string' || !name || name !== name.trim()) fail();
      return name;
    };
    return { left: side('left'), right: side('right') };
  });
}

function setPairs(on) {
  const keys = Array.isArray(on) ? on : [on];
  if (!keys.length) fail();
  return keys.map((item) => {
    if (typeof item === 'string') item = { left: item, right: item };
    only(item, ['left', 'right', 'output']);
    if (![item.left, item.right].every((key) => typeof key === 'string' && key && key === key.trim())) fail();
    return item;
  });
}

/**
 * Attests a bounded subset of report specs using the current session's
 * schema only. The caller owns opt-in to the class-level permission model.
 * `request(path)` must return the CMDBuild request envelope for a GET.
 */
export async function prepareReportClassAccess({ spec, params = {}, request, mode, verifiedD2 = false, allowReportCalls = false,
  maxClasses = 50000, maxDomains = 50000, assertDeadline, diagnostics, requireExplicitFieldRead = false } = {}) {
  let deniedProjection = false;
  const classes = new Map();
  const domains = new Map();
  const usedFields = new Map();
  const inheritedFields = new Set();
  let accessIssue;
  try {
    if (!['permissionOnly', 'visibilityHash'].includes(mode)) fail('unsupported_mode');
    const diagramSpecs = spec?.result?.diagrams ?? [];
    const tableSpecs = spec?.result?.tables ?? [];
    if (typeof request !== 'function' || spec?.version !== 1 || !Array.isArray(spec.steps) || !spec.steps.length ||
        !Array.isArray(tableSpecs) || !Array.isArray(diagramSpecs) || !tableSpecs.length && !diagramSpecs.length ||
        spec.result.specialRenderer || spec.specialRenderer || spec.kind === 'cmdbBuildView') fail();
    only(spec.result, ['tables', 'diagrams', 'presentation', 'emptyText', 'permissionDeniedText', 'title']);
    // Unknown presentation settings must not trigger session-only execution of the original projection.
    if (spec.result.presentation) only(spec.result.presentation,
      [...LOOKS, 'outputMode', 'tables', 'emptyText', 'permissionDeniedText', 'csvExport', 'reportPageSize'],
      'display_fields_unconfirmed');
    if (diagramSpecs.length && verifiedD2 !== true) fail('diagram_access_unconfirmed');
    if (!diagramSpecs.length && spec.result.presentation?.outputMode === 'diagrams') fail();
    const values = resolveTemplateParameters(spec, params).values;
    const executionSpec = structuredClone(spec);
    const aliases = new Map();
    const hidden = new Map();
    const evidence = [];
    let partial = false;
    let removedProjection = false;
    let catalog;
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
      if (issue) accessIssue ??= { kind, issue, ...(kind === 'domain' ? { domain: name } : { className: name }) };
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
      if (!technicalName(name)) fail();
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
    const branch = async (name, possibleConcreteRoot = false) => {
      await readCatalog();
      await classInfo(name);
      const root = catalog.get(name);
      if (!root || root.active !== true || deniedMetadata(root)) fail('metadata_unconfirmed');
      const descendants = [...catalog.values()].filter((item) => item.name !== name && item.active === true && inherits(item.name, name));
      if (descendants.some(deniedMetadata)) fail('access_denied', true);
      const children = descendants.filter((item) => item.prototype !== true).map(({ name }) => name);
      const selected = children.length ? sorted(children) : root.prototype === true ? [] : [name];
      // Run may use a permission-filtered or shortened class catalog; never
      // assume that it could not also open the requested concrete class.
      if (possibleConcreteRoot && children.length && root.prototype !== true) selected.push(name);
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
      if (!technicalName(name)) fail();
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
      const side = async (key, disabledKey) => {
        const root = data[key];
        if (!technicalName(root) || !catalog.has(root)) failDomain('domain_root_missing', context, key, root);
        // CMDBuild can list descendants outside this session's catalog. A list
        // entry never grants access: prove the actual path to the root below.
        const endpoints = data[`${key}s`] ?? [];
        const disabled = data[disabledKey] ?? [];
        if (![endpoints, disabled].every((items) => Array.isArray(items) && items.every(technicalName))) {
          failDomain('domain_metadata_invalid', context, key, root);
        }
        await classInfo(root);
        return { root, used: new Set(), disabled: new Set(disabled.map((item) => item.toLowerCase())) };
      };
      const source = await side('source', 'disabledSourceDescendants');
      const destination = await side('destination', 'disabledDestinationDescendants');
      const entry = { source, destination };
      domains.set(name, entry);
      return entry;
    };
    const endpoints = async (domain, drivers, targets, direction, allDrivers) => {
      const context = { domain, direction, sourceClass: drivers[0], targetClass: [...targets][0] };
      const sides = await domainInfo(context);
      const orientations = direction === 'both' ? ['source', 'destination'] : [direction];
      const resolved = new Set();
      let mismatch;
      for (const driver of drivers) {
        let matched = false;
        if (allDrivers) mismatch = undefined;
        for (const from of orientations) {
          const to = from === 'source' ? 'destination' : 'source';
          if (!inherits(driver, sides[from].root)) {
            const reversed = direction !== 'both' && inherits(driver, sides[to].root);
            mismatch ??= [reversed ? 'domain_direction_mismatch' : 'domain_inheritance_unconfirmed',
              { ...context, sourceClass: driver }, from, driver];
            continue;
          }
          for (const target of targets) {
            if (!catalog.has(target)) failDomain('domain_target_missing', { ...context, targetClass: target }, to, target);
            if (!inherits(target, sides[to].root)) {
              mismatch ??= ['domain_inheritance_unconfirmed', { ...context, sourceClass: driver, targetClass: target }, to, target];
              continue;
            }
            const blocked = sides[from].disabled.has(driver.toLowerCase()) ? from :
              sides[to].disabled.has(target.toLowerCase()) ? to : null;
            if (blocked) {
              mismatch = ['domain_endpoint_disabled', { ...context, sourceClass: driver, targetClass: target },
                blocked, blocked === from ? driver : target];
              continue;
            }
            sides[from].used.add(driver);
            sides[to].used.add(target);
            matched = true;
            resolved.add(target);
          }
        }
        if (!matched && allDrivers) failDomain(...mismatch);
      }
      if (!resolved.size) failDomain(...mismatch);
      return sorted(resolved);
    };
    const pathProof = async (names, path, structural, depth = 0) => {
      if (typeof path !== 'string' || depth > 4) fail();
      const domain = /^\{([A-Za-z][A-Za-z0-9_]*):([A-Za-z][A-Za-z0-9_]*)\}(?:\.(.+))?$/.exec(path);
      if (domain) {
        await endpoints(domain[1], names, [domain[2]], 'both', true);
        return pathProof([domain[2]], domain[3] || 'Code', structural, depth + 1);
      }
      const dot = path.indexOf('.');
      const head = dot < 0 ? path : path.slice(0, dot);
      if (!fieldName(head)) fail();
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
      if (!fieldName(name)) fail();
      return Object.hasOwn(values, name) ? values[name] : undefined;
    };
    const operand = (step, key, paramKey) => {
      const binding = oneOf(step, [key, paramKey]);
      return binding === paramKey ? parameter(step[binding]) : step[binding];
    };
    const resolveColumn = async (source, field, structural) => {
      if (typeof field !== 'string' || !field) fail();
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
      if (source.projections.has(field)) return pathProof(source.names, source.projections.get(field), structural);
      if (source.relation && ['SourceCode', 'SourceDescription'].includes(field)) {
        return resolveColumn(source.driver, field.slice('Source'.length), structural);
      }
      if (source.relation && RELATION_FIELDS.has(field)) return true;
      if (source.origin && typeof field === 'string' && field.startsWith(source.prefix)) {
        // Target card fields can overwrite prefixed input fields. Do not guess provenance.
        if (source.names.some((name) => classes.get(name).has(field))) fail('field_path_unconfirmed');
        return resolveColumn(source.origin, field.slice(source.prefix.length), structural);
      }
      if (source.relation && (!fieldName(field) || !source.fetchRelated && !['Class', '_id', 'Code', 'Description'].includes(field))) fail();
      return pathProof(source.names, field, structural);
    };
    const proveFilters = async (step, source, anchor) => {
      const key = oneOf(step, ['where', 'filters']);
      if (!key) return;
      if (!Array.isArray(step[key]) || step.filterJoin !== undefined && !['all', 'any'].includes(step.filterJoin)) fail();
      for (const filter of step[key]) {
        only(filter, anchor ? [...FILTER_KEYS, ...PREVIOUS_FIELD_KEYS] : FILTER_KEYS);
        const kind = oneOf(filter, ['op', 'operator']);
        const op = kind ? filter[kind] : 'equals';
        if (!OPERATORS.has(op)) fail();
        const field = filter[oneOf(filter, ['path', 'column', 'attribute', 'field'])];
        if (typeof field !== 'string' || !field) fail();
        let name;
        const input = oneOf(filter, ['value', 'values', 'valueParam', 'valuesParam', 'valueExpression', 'regexExpression', 'regex', ...PREVIOUS_FIELD_KEYS]);
        if (op === 'matches' || ['regexExpression', 'regex'].includes(input)) {
          if (step.type !== 'selectCards' || op !== 'matches' || !['regexExpression', 'regex'].includes(input) ||
              typeof filter[input] !== 'string' || filter.skipIfParamMissing ||
              filter[input].replace(/\$\{param\.[A-Za-z_][A-Za-z0-9_]*\}/g, '').includes('${')) fail();
          await pathProof(source.names, field, true);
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
            if (!fieldName(previous[0])) fail();
            await resolveColumn(anchor, previous[0], true);
          }
          await pathProof(source.names, field, true);
          continue;
        }
        if (input === 'valueExpression') {
          if (step.type !== 'selectCards' || typeof filter[input] !== 'string') fail();
          name = /^\$\{param\.([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(filter[input])?.[1];
          if (!name && filter[input].includes('${')) fail();
        } else if (input === 'valueParam' || input === 'valuesParam') name = filter[input];
        const value = name !== undefined ? parameter(name) : filter[input];
        const missing = value === undefined || value === null || value === '';
        const unary = ['exists', 'notExists', 'isIpv4', 'isIpv4Network'].includes(op);
        if (filter.skipIfParamMissing === true) {
          if (step.type !== 'selectCards' || unary || !name || !Object.hasOwn(spec.params || {}, name) ||
              !record(spec.params[name]) || spec.params[name].required) fail();
          if (missing) continue;
        }
        if (!unary && (missing || (Array.isArray(value) ? !value.length || value.some((v) => !scalar(v)) : !scalar(value)))) fail();
        if (step.type === 'filterRows') {
          if ((!source.reportFields && !source.inputs && !fieldName(field)) || !Object.hasOwn(filter, 'column') && !Object.hasOwn(filter, 'field')) fail();
          await resolveColumn(source, field, true);
        } else await pathProof(source.names, field, true);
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
        (value) => typeof value === 'string' || record(value));
      const keep = [];
      for (const value of projections) {
        if (record(value)) only(value, ['path', 'as', 'multiMode', 'separator', 'emptyRow']);
        const path = typeof value === 'string' ? value : value.path;
        const field = record(value) && Object.hasOwn(value, 'as') ? value.as : path;
        if (typeof path !== 'string' || !path || typeof field !== 'string' || !field ||
            (field !== path && !fieldName(field)) || source.projections.has(field) ||
            (record(value) && value.multiMode !== undefined && value.multiMode !== 'join') ||
            (source.relation && typeof value !== 'string')) fail();
        if (field !== path && (CARD_FIELDS.has(field) || source.names.some((name) => classes.get(name).has(field)))) fail('field_path_unconfirmed');
        source.projections.set(field, path);
        if (await pathProof(source.names, path, false)) keep.push(value);
        else { partial = true; removedProjection = true; }
      }
      if (keep.length) output[key] = structuredClone(keep);
      else delete output[key];
    };

    const rowColumns = (source) => {
      if (source.inputs) return new Set(source.inputs.keys());
      if (source.reportFields) return new Set(source.reportFields.keys());
      const columns = new Set([...CARD_FIELDS, 'Code', 'Description', ...source.projections.keys()]);
      if (!source.relation || source.fetchRelated) {
        for (const name of source.names) for (const key of classes.get(name).keys()) columns.add(key);
      }
      if (source.relation) {
        for (const key of [...RELATION_FIELDS, 'SourceCode', 'SourceDescription']) columns.add(key);
        if (source.origin) for (const key of rowColumns(source.origin)) {
          if (!['Class', '_id', 'Code', 'Description'].includes(key)) columns.add(source.prefix + key);
        }
      }
      return columns;
    };
    const provePairs = async (left, right, pairs) => {
      if (!left || !right) fail();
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
      if (!union && (typeof prefix !== 'string' || !prefix.trim() || prefix.startsWith('__'))) fail();
      const inputs = new Map();
      const sparse = new Set();
      const add = (output, source, key) => {
        const entries = inputs.get(output) || [];
        for (const [origin, field] of source.inputs?.get(key) || [[source, key]]) {
          if (!entries.some(([item, name]) => item === origin && name === field)) entries.push([origin, field]);
        }
        inputs.set(output, entries);
        if (inputs.size > MAX_PROOF_COLUMNS) fail();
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
              !rightColumns.has(pair.right) || RELATION_FIELDS.has(pair.output) || /Class$/.test(pair.output)) {
            fail('field_path_unconfirmed');
          }
          used.add(pair.output);
          add(pair.output, left, pair.left);
          add(pair.output, right, pair.right);
        }
      }
      return { names: sorted(new Set([...left.names, ...right.names])), inputs, sparse };
    };

    for (const [index, step] of spec.steps.entries()) {
      const output = executionSpec.steps[index];
      if (!record(step) || !fieldName(step.as) || aliases.has(step.as)) fail();
      stepAlias = step.as;
      let source;
      if (step.type === 'callReport' && allowReportCalls) {
        only(step, [...BASIC_STEP, 'id', 'reportCode', 'exportName', 'bindings', 'output']);
        if (!technicalName(step.reportCode) || !fieldName(step.exportName) || !record(step.bindings) ||
            !validReportFunctionOutput(step.output)) fail();
        source = { names: step.output.className ? [step.output.className] : [], projections: new Map(),
          reportFields: new Map(step.output.fields.map(({ name, type }) => [name, type])) };
        evidence.push(['report_call', step]);
      } else if (step.type === 'selectCards') {
        only(step, [...SELECT_STEP, 'from']);
        const anchor = step.from === undefined ? undefined : aliases.get(step.from);
        if (step.from !== undefined && !anchor) fail('field_path_unconfirmed');
        source = { names: await branch(operand(step, 'className', 'classNameParam')), projections: new Map() };
        await proveFilters(step, source, anchor);
        await addProjections(step, output, source, ['columns', 'cardColumns', 'outputColumns']);
      } else if (step.type === 'filterRows') {
        only(step, [...BASIC_STEP, 'from', 'filters', 'where', 'filterJoin']);
        source = aliases.get(step.from);
        if (!source) fail();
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
        if (step.type !== 'unionRows' && pairs.some((pair) => pair.output !== undefined)) fail();
        await provePairs(left, right, pairs);
        source = step.type === 'unionRows' ? mergedRows(step, left, right, pairs) : left;
        evidence.push([step.type, step.from, step.with, pairs]);
      } else if (step.type === 'enrichRows' && step.purpose === 'viewComposer') {
        only(step, [...BASIC_STEP, 'from', 'columns']);
        source = aliases.get(step.from);
        if (!source || source.reportFields || !Array.isArray(step.columns)) fail();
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
          // Row expansion or omission changes the population and is not display-only.
          if (await resolveColumn(source, path, multiMode === 'rows' || emptyRow === false)) kept.push(column);
          else { partial = true; removedProjection = true; }
        }
        output.columns = kept;
      } else if (step.type === 'expandRelations' || step.type === 'existsRelatedRows') {
        const exists = step.type === 'existsRelatedRows';
        only(step, exists ? [...EXPAND_STEP, ...MATCH_KEYS] : EXPAND_STEP);
        const origin = aliases.get(step.from);
        if (!origin || origin.relation || origin.reportFields || origin.inputs) fail();
        const direction = { direct: 'source', inverse: 'destination' }[step.direction] || step.direction || 'both';
        if (!['source', 'destination', 'both'].includes(direction)) fail();
        const selected = list(operand(step, 'domain', 'domainParam'), technicalName);
        const targetNames = list(operand(step, 'targetClass', 'targetClassParam'), technicalName);
        const targets = new Set();
        const publicCatalog = await readList('/classes?limit=1000&detailed=true', 'classes');
        const topology = (items) => sorted(items.keys()).map((name) => {
          const item = items.get(name);
          return [name, item.parent || '', item.active === true, item.prototype === true, deniedMetadata(item)];
        });
        if (JSON.stringify(topology(catalog)) !== JSON.stringify(topology(publicCatalog))) fail('metadata_unconfirmed');
        for (const name of targetNames) {
          if (!catalog.has(name)) failDomain('domain_target_missing', {
            domain: selected[0], direction, sourceClass: origin.names[0], targetClass: name
          }, direction === 'both' ? undefined : direction === 'source' ? 'destination' : 'source', name);
          for (const candidate of await branch(name, true)) targets.add(candidate);
        }
        const names = new Set();
        for (const domain of selected) for (const name of await endpoints(domain, origin.names, targets, direction, false)) names.add(name);
        const prefix = step.sourcePrefix ?? 'Source_';
        if (!fieldName(prefix)) fail();
        if (step.includeSource !== false) {
          // The row builder copies driver fields after constructing the relation
          // identity, and copies their raw values again after target attributes.
          const reserved = new Set([...RELATION_FIELDS, ...CARD_FIELDS, 'Code', 'Description', 'SourceCode', 'SourceDescription']);
          const written = new Set([...origin.projections.keys(), ...origin.names.flatMap((name) => [...classes.get(name).keys()])]);
          for (const field of written) {
            if (field.startsWith('__') || ['Class', '_id', 'Code', 'Description'].includes(field)) continue;
            const copied = `${prefix}${field}`;
            if (reserved.has(copied) || [...names].some((name) => classes.get(name).has(copied))) fail('field_path_unconfirmed');
          }
        }
        source = { names: sorted(names), projections: new Map(), relation: true, driver: origin, prefix,
          fetchRelated: step.fetchRelated !== false, ...(step.includeSource !== false ? { origin } : {}) };
        if (!source.fetchRelated && oneOf(step, ['columns', 'relatedColumns'])) fail();
        if (exists) {
          if (step.relatedColumns !== undefined || source.fetchRelated === false ||
              step.columns !== undefined && !Array.isArray(step.columns)) fail();
          const pairs = matchingPairs(step);
          for (const field of ['Class', '_id']) await resolveColumn(origin, field, true);
          for (const field of new Set([...(step.columns || []), ...pairs.map((pair) => pair.right)])) {
            if (RELATION_FIELDS.has(field) || ['SourceCode', 'SourceDescription'].includes(field) ||
                source.origin && field.startsWith(prefix)) fail('field_path_unconfirmed');
            source.projections.set(field, field);
            await pathProof(source.names, field, true);
          }
          guardCardRowMetadata(source);
          await provePairs(aliases.get(step.with), source, pairs);
          evidence.push([step.type, step.from, step.with, source.names, pairs]);
          source = origin;
        } else await addProjections(step, output, source, ['columns', 'relatedColumns']);
      } else fail();
      if (step.type !== 'filterRows' && !source.reportFields && !source.inputs) guardCardRowMetadata(source);
      aliases.set(step.as, source);
      evidence.push([step.as, step.type, source.names]);
    }
    stepAlias = undefined;

    const provePresentation = async (settings, source) => {
      for (const key of ['sortColumn', 'groupBy']) if (settings[key]) await resolveColumn(source, settings[key], true);
      if (settings.rowGroupBy !== undefined) {
        const columns = typeof settings.rowGroupBy === 'string' ? settings.rowGroupBy.split(',') : settings.rowGroupBy;
        if (!Array.isArray(columns)) fail();
        for (const column of columns) {
          if (typeof column !== 'string') fail();
          if (column.trim()) await resolveColumn(source, column.trim(), true);
        }
      }
      if (settings.columnLinks !== undefined) {
        if (!record(settings.columnLinks)) fail();
        for (const [column, link] of Object.entries(settings.columnLinks)) {
          only(link, ['mode', 'target', 'urlTemplate', 'textTemplate']);
          if (!['auto', 'text', 'link'].includes(link.mode) || ![undefined, 'blank', 'self'].includes(link.target)) fail();
          await resolveColumn(source, column, true);
          for (const template of [link.urlTemplate, link.textTemplate]) {
            if (template === undefined) continue;
            if (typeof template !== 'string' || template.replace(/\$\{[^{}]+\}/g, '').includes('${')) fail();
            for (const [, token] of template.matchAll(/\$\{([^{}]+)\}/g)) {
              const key = token.trim();
              if (key.startsWith('row.')) await resolveColumn(source, key.slice(4), true);
              else if (!/^(?:mysource|params?)\.[\p{L}_][\p{L}\p{N}_]*$/u.test(key)) fail();
            }
          }
        }
      }
      if (settings.rowGroups !== undefined) {
        if (!Array.isArray(settings.rowGroups)) fail();
        for (const group of settings.rowGroups) {
          only(group, ['column', 'field', 'name']);
          const key = oneOf(group, ['column', 'field', 'name']);
          if (!key) fail();
          await resolveColumn(source, group[key], true);
        }
      }
    };
    const knownColumn = (source, field) => fieldName(field) || source.inputs?.has(field) ||
      source.projections?.has(field) || source.reportFields?.has(field);
    const presentationTables = spec.result.presentation?.tables ?? [];
    if (!Array.isArray(presentationTables)) fail();
    const visibleColumns = new Map();
    for (const [index, table] of tableSpecs.entries()) {
      only(table, TABLE);
      const source = aliases.get(table.name);
      if (!source || visibleColumns.has(table.name)) fail();
      if (!Array.isArray(table.columns)) fail();
      await provePresentation(table, source);
      if (table.presentation) {
        only(table.presentation, [...TABLE_PRESENTATION, 'largeTable'], 'display_fields_unconfirmed');
        if (Object.hasOwn(table.presentation, 'largeTable')) {
          const paged = table.presentation.largeTable;
          only(paged, ['mode', 'groupKeys', 'reductions', 'selector']);
          const config = normalizeLargeTablePresentation(paged);
          if (!config) fail();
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
            if (selector.parameter !== undefined && (!fieldName(selector.parameter) || !record(spec.params?.[selector.parameter]))) fail();
            const options = selector.kind === 'class' ? { names: await branch(selector.source), projections: new Map() }
              : selector.kind === 'result' && aliases.get(selector.source);
            if (!options || !knownColumn(options, selector.idField) || !knownColumn(options, selector.labelField) ||
                !knownColumn(source, selector.matchField)) fail();
            await resolveColumn(options, selector.idField, true);
            await resolveColumn(options, selector.labelField, true);
            await resolveColumn(source, selector.matchField, true);
          } else if (paged.selector !== undefined) fail();
        }
        await provePresentation(table.presentation, source);
      }
      const omitted = [];
      const kept = [];
      for (const column of list([...new Set(table.columns)], (value) => typeof value === 'string' && value !== '')) {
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
        if (!record(table.columnLabels)) fail();
        projected.columnLabels = projectColumnMap(table.columnLabels, kept);
      }
    }
    const presented = new Set();
    for (const [index, settings] of presentationTables.entries()) {
      only(settings, ['name', ...TABLE_PRESENTATION]);
      if (!visibleColumns.has(settings.name) || presented.has(settings.name)) fail();
      presented.add(settings.name);
      await provePresentation(settings, aliases.get(settings.name));
      projectLookupDisplay(settings, executionSpec.result.presentation.tables[index], visibleColumns.get(settings.name));
    }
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
    if (accessIssue) fail(partial ? 'display_fields_unconfirmed' : 'metadata_permission_unconfirmed', deniedProjection);
    const dependencies = { classes: sorted(classes.keys()), domains: sorted(domains.keys()) };
    const hiddenColumnsByTable = Object.fromEntries(hidden);
    const domainShape = dependencies.domains.map((name) => [name, ...['source', 'destination'].map((key) => {
      const { root, used } = domains.get(name)[key];
      return [root, sorted(used)];
    })]);
    // Execution traces include source-column counts even when a table projects fewer fields.
    const classShape = dependencies.classes.map((name) => {
      const fields = classes.get(name);
      return [name, sorted(fields.keys()).map((field) =>
        [field, ...attributeShape(fields.get(field), inheritedFields.has(JSON.stringify([name, field])))])];
    });
    const fields = sorted(usedFields.keys()).map((key) => usedFields.get(key));
    const shapeHash = createHash('sha256').update(JSON.stringify([3, dependencies, evidence, classShape, domainShape,
      fields, [...hidden]])).digest('hex');
    assertDeadline?.();
    return { ok: true, shapeHash, dependencies, fields, fieldCount: fields.length, hiddenColumnsByTable, executionSpec, partial,
      sourceAccess: { classShape, domainShape } };
  } catch (error) {
    if (error?.reportLimits || ['report_execution_limit', 'table_result_incomplete', 'draft_preview_timeout',
      'execution_cancelled'].includes(error?.code)) throw error;
    const failure = error?.classProof || { ok: false, reason: 'metadata_unconfirmed', denied: false };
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
