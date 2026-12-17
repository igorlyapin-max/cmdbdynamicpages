export const CMDB_BUILD_VIEW_KIND = 'cmdbBuildView';
export const DEFAULT_CMDB_BUILD_VIEW_CODE = 'CmdbBuildView';
export const CMDB_BUILD_VIEW_TRANSLATIONS_PATH = '/cmdbuild/services/rest/v3/translations?scope=service&limit=100000';

const SYSTEM_ATTRIBUTE_NAMES = new Set(['Id', 'IdClass', 'IdTenant']);
const ANCHOR_SAFE_RE = /[^A-Za-z0-9_-]+/g;
const ALLOWED_SECTIONS = new Set(['classes', 'domains', 'lookups']);
const CATALOG_LABELS = {
  classes: 'Classes', domains: 'Domains', classAttributes: 'Class attributes',
  domainDetail: 'Domain details', domainAttributes: 'Domain attributes',
  lookupTypes: 'Lookup types', lookupValues: 'Lookup values'
};

export function defaultCmdbBuildViewSpec() {
  return {
    version: 1,
    kind: CMDB_BUILD_VIEW_KIND,
    protected: true,
    params: {},
    publish: { mode: 'dynamicUser', paramsMode: 'ignore', warningAccepted: false },
    cache: {
      enabled: true,
      scopeMode: 'permissionOnly',
      probeMode: 'usedFieldsOnly',
      shareMode: 'endpoint',
      ttlSeconds: 600,
      allowManualRefresh: true
    },
    cmdbBuildView: {
      language: 'auto',
      showSystemAttributes: false,
      sections: ['classes', 'domains', 'lookups'],
      rootClass: '',
      lookupScope: 'used'
    }
  };
}

export function isCmdbBuildViewSpec(spec) {
  return Boolean(spec && spec.kind === CMDB_BUILD_VIEW_KIND);
}

export function normalizeCmdbBuildViewConfig(spec = {}, params = {}) {
  const source = spec.cmdbBuildView && typeof spec.cmdbBuildView === 'object' && !Array.isArray(spec.cmdbBuildView)
    ? spec.cmdbBuildView
    : {};
  const defaultConfig = defaultCmdbBuildViewSpec().cmdbBuildView;
  const sections = Array.isArray(source.sections)
    ? source.sections.filter((section, index, list) => ALLOWED_SECTIONS.has(section) && list.indexOf(section) === index)
    : defaultConfig.sections.slice();
  const language = String(params.lang || params.cmdpLang || source.language || defaultConfig.language || 'auto').trim() || 'auto';
  return {
    language,
    showSystemAttributes: Boolean(source.showSystemAttributes),
    sections: sections.length ? sections : defaultConfig.sections.slice(),
    rootClass: String(params.rootClass || source.rootClass || '').trim(),
    lookupScope: source.lookupScope === 'all' ? 'all' : 'used'
  };
}

export function validateCmdbBuildViewSpec(spec) {
  const errors = [];
  if (!isCmdbBuildViewSpec(spec)) return errors;
  const config = spec.cmdbBuildView;
  if (config !== undefined && (!config || typeof config !== 'object' || Array.isArray(config))) {
    errors.push({ path: '$.cmdbBuildView', message: 'cmdbBuildView settings must be an object.' });
    return errors;
  }
  const normalized = normalizeCmdbBuildViewConfig(spec, {});
  if (config && Array.isArray(config.sections)) {
    config.sections.forEach((section, index) => {
      if (!ALLOWED_SECTIONS.has(section)) {
        errors.push({ path: `$.cmdbBuildView.sections[${index}]`, message: 'Section must be classes, domains, or lookups.' });
      }
    });
  }
  if (normalized.rootClass && !/^[A-Za-z][A-Za-z0-9_]*$/.test(normalized.rootClass)) {
    errors.push({ path: '$.cmdbBuildView.rootClass', message: 'Root class must be a CMDBuild identifier.' });
  }
  if (config && config.lookupScope !== undefined && !['used', 'all'].includes(config.lookupScope)) {
    errors.push({ path: '$.cmdbBuildView.lookupScope', message: 'lookupScope must be used or all.' });
  }
  return errors;
}

export async function executeCmdbBuildViewSpec(cmdbuildExecRequest, spec, params = {}, options = {}) {
  const limits = options.limits || {};
  const config = normalizeCmdbBuildViewConfig(spec, params);
  const trace = [];
  const startedAt = Date.now();
  const restBefore = cmdbuildExecRequest.getRestCalls ? cmdbuildExecRequest.getRestCalls() : 0;
  const model = await loadCmdbBuildModel(cmdbuildExecRequest, config, limits);
  const html = renderCmdbBuildView(model, config);
  cmdbuildExecRequest.assertDeadline?.();
  trace.push({
    index: 0,
    type: CMDB_BUILD_VIEW_KIND,
    as: 'cmdbBuildView',
    status: 'ok',
    rows: model.classes.length + model.domains.length + model.lookupTables.length,
    columns: 0,
    truncated: model.issues.length > 0,
    elapsedMs: Date.now() - startedAt,
    restCalls: (cmdbuildExecRequest.getRestCalls ? cmdbuildExecRequest.getRestCalls() : 0) - restBefore
  });

  return {
    kind: 'html',
    htmlTrusted: true,
    html,
    emptyText: 'В результате вашего запроса объекты не найдены',
    permissionDeniedText: 'Вам не хватает прав увидеть данные или интерфейс дизайнера',
    meta: {
      renderer: CMDB_BUILD_VIEW_KIND,
      classes: model.classes.length,
      domains: model.domains.length,
      lookups: model.lookupTables.length,
      catalogIssues: model.issues,
      generatedAt: new Date().toISOString()
    },
    limits: {
      ...limits,
      restCalls: cmdbuildExecRequest.getRestCalls ? cmdbuildExecRequest.getRestCalls() : 0
    },
    tables: [],
    trace
  };
}

async function loadCmdbBuildModel(cmdbuildExecRequest, config, limits) {
  const translations = await loadTranslationMap(cmdbuildExecRequest);
  const issues = [];
  const readCatalog = async (path, limit, catalog, owner) => {
    let page;
    try {
      page = await readCmdbList(cmdbuildExecRequest, path);
    } catch (error) {
      propagateCatalogAccessError(error);
      issues.push({ catalog, owner, reason: 'read_failed' });
      return null;
    }
    const { rows, meta } = page;
    const observed = rows.length;
    const reportedTotal = catalogCount(meta?.total);
    const total = reportedTotal !== null && reportedTotal >= observed ? reportedTotal : null;
    const exceeded = observed > limit || total > limit;
    if (exceeded || total > observed || (total === null && (meta?.total != null || observed >= limit)) ||
        catalogCount(meta?.count) > observed) {
      issues.push({ catalog, owner, limit, observed, ...(total === null ? {} : { total }),
        reason: exceeded ? 'limit_exceeded' : 'completeness_unconfirmed' });
      if (!observed) return null;
    }
    return rows;
  };
  const rawClasses = await readModelCatalog(cmdbuildExecRequest, 'classes', limits.maxClasses, issues);
  const orderedClasses = sortClassesByInheritance(rawClasses);
  // A parent or a descendant may be on a later page.
  const includedNames = includedClassNames(orderedClasses, config.rootClass);
  const classAnchors = modelAnchors('cmdp-build-class', config.sections.includes('classes') ? includedNames : []);
  const classLabels = Object.create(null);
  const lookupIndex = Object.create(null);
  const classes = [];

  for (const rawClass of orderedClasses) {
    const className = rawClass.name || '';
    if (!className || !includedNames.has(className)) continue;
    const classItem = normalizeClass(rawClass, translations, classAnchors);
    classLabels[className] = classItem.displayName;
    if (config.sections.includes('classes') || config.sections.includes('lookups')) {
      classItem.attributes = await loadAttributes(readCatalog, 'classes', 'classAttributes', className, translations, config.showSystemAttributes);
      for (const attribute of classItem.attributes || []) registerLookupUsage(lookupIndex, classItem, attribute);
    }
    classes.push(classItem);
  }

  const domains = config.sections.includes('domains')
    ? await loadDomains(cmdbuildExecRequest, readCatalog, issues, includedNames, classAnchors, classLabels, translations, config.showSystemAttributes, limits)
    : [];
  attachDomainsToClasses(classes, domains);

  const lookupTables = config.sections.includes('lookups')
    ? await loadLookupTables(readCatalog, lookupIndex, translations, config.lookupScope)
    : [];

  return { classes, domains, lookupTables, issues };
}

async function readModelCatalog(request, catalog, configuredLimit, issues) {
  const limit = Math.min(positiveLimit(configuredLimit, 50000), 50000);
  const rows = [];
  const names = new Set();
  let total = null;
  const incomplete = (reason, observed, confirmedTotal = total) => {
    issues.push({ catalog, limit, observed, ...(confirmedTotal === null ? {} : { total: confirmedTotal }), reason });
    return rows;
  };
  while (true) {
    const start = rows.length;
    // Without a total, only an empty page proves the end, including at the ceiling.
    const size = Math.min(500, Math.max(1, limit - start));
    const path = `/cmdbuild/services/rest/v3/${catalog}?limit=${size}` +
      (catalog === 'classes' ? '&detailed=true' : '') + (start ? '&start=' + start : '');
    let page;
    try {
      page = await readCmdbList(request, path);
    } catch (error) {
      propagateCatalogAccessError(error);
      issues.push({ catalog, reason: 'read_failed' });
      return rows;
    }
    request.assertDeadline?.();
    const { rows: items, meta } = page;
    const observed = start + items.length;
    const reported = catalogCount(meta?.total);
    if (meta?.start !== undefined && catalogCount(meta.start) !== start ||
        total !== null && reported !== null && reported !== total) {
      return incomplete('completeness_unconfirmed', start, null);
    }
    total = reported ?? total;
    if (observed > limit) return incomplete('limit_exceeded', observed);
    if (items.length > size) return incomplete('completeness_unconfirmed', start);
    for (const item of items) {
      const id = catalog === 'domains' ? item?.name || item?._id : item?.name;
      const key = typeof id === 'string' || Number.isSafeInteger(id) ? String(id).trim().toLowerCase() : '';
      if (!key || names.has(key)) return incomplete('completeness_unconfirmed', start);
      names.add(key);
    }
    rows.push(...items);
    if (total > limit) return incomplete('limit_exceeded', observed);
    const count = catalogCount(meta?.count);
    if (meta?.total != null && reported === null || total !== null && total < observed ||
        meta?.count !== undefined && (count === null || count > (total ?? observed))) {
      return incomplete('completeness_unconfirmed', observed, null);
    }
    if (total === observed) return rows;
    if (!items.length) return total === null ? rows : incomplete('completeness_unconfirmed', observed);
  }
}

async function readCmdbData(cmdbuildExecRequest, path) {
  return (await readCmdbList(cmdbuildExecRequest, path)).rows;
}

async function readCmdbList(cmdbuildExecRequest, path) {
  const response = await cmdbuildExecRequest(path);
  if (isCatalogAccessDenied(response.statusCode) ||
      !response.ok || response.json?.success === false || !Array.isArray(response.json?.data)) {
    throw Object.assign(new Error('CMDBuild catalog list unavailable.'), { statusCode: response.statusCode });
  }
  return { rows: response.json.data, meta: response.json.meta };
}

async function readCmdbItem(cmdbuildExecRequest, path) {
  const response = await cmdbuildExecRequest(path);
  const item = response.json?.data;
  if (isCatalogAccessDenied(response.statusCode) ||
      !response.ok || response.json?.success === false || !item || typeof item !== 'object' || Array.isArray(item)) {
    throw Object.assign(new Error('CMDBuild catalog item unavailable.'), { statusCode: response.statusCode });
  }
  return item;
}

function isCatalogAccessDenied(status) {
  return Number(status) === 401 || Number(status) === 403;
}

function propagateCatalogAccessError(error) {
  if (isCatalogAccessDenied(error?.cmdbuildStatus) || isCatalogAccessDenied(error?.statusCode) ||
      error?.reportLimits || ['report_execution_limit', 'table_result_incomplete', 'draft_preview_timeout',
        'execution_cancelled'].includes(error?.code)) throw error;
}

async function loadTranslationMap(cmdbuildExecRequest) {
  const translations = {};
  let rows;
  try {
    rows = await readCmdbData(cmdbuildExecRequest, CMDB_BUILD_VIEW_TRANSLATIONS_PATH);
  } catch (error) {
    // Translations are optional, but an expired session must still stop the view.
    if ([error?.cmdbuildStatus, error?.statusCode].some((status) => Number(status) === 401)) throw error;
    return translations;
  }
  for (const item of rows) {
    if (item && item.code && item.value) translations[item.code] = item.value;
  }
  return translations;
}

async function loadAttributes(readCatalog, resource, catalog, owner, translations, showSystemAttributes) {
  const rows = await readCatalog(
    `/cmdbuild/services/rest/v3/${resource}/${encodeURIComponent(owner)}/attributes?scope=service&limit=1000`, 1000, catalog, owner);
  return rows
    ?.filter((attribute) => showSystemAttributes || !isSystemAttribute(attribute))
    .map((attribute) => normalizeAttribute(attribute, translations, owner)) ?? null;
}

async function loadDomains(cmdbuildExecRequest, readCatalog, issues, includedNames, classAnchors, classLabels, translations, showSystemAttributes, limits) {
  const rows = await readModelCatalog(cmdbuildExecRequest, 'domains', limits.maxDomains, issues);
  const domains = [];
  for (const row of rows) {
    const domainName = row.name || row._id;
    if (!domainName) continue;
    let detail = row;
    try {
      detail = await readCmdbItem(cmdbuildExecRequest, `/cmdbuild/services/rest/v3/domains/${encodeURIComponent(domainName)}`);
    } catch (error) {
      propagateCatalogAccessError(error);
      issues.push({ catalog: 'domainDetail', owner: domainName, reason: 'read_failed' });
    }
    const sourceNames = endpointNames(detail.sources, detail.source);
    const destinationNames = endpointNames(detail.destinations, detail.destination);
    if (![...sourceNames, ...destinationNames].some((name) => includedNames.has(name))) continue;
    const attributes = await loadAttributes(readCatalog, 'domains', 'domainAttributes', domainName, translations, showSystemAttributes);
    domains.push({
      name: domainName,
      displayName: translatedDescription(detail, translations, [`domain.${domainName}.description`], domainName),
      sourceNames,
      destinationNames,
      sourceLinks: classLinks(sourceNames, classAnchors, classLabels),
      destinationLinks: classLinks(destinationNames, classAnchors, classLabels),
      cardinality: detail.cardinality || '',
      direct: translatedValue(translations, `domain.${domainName}.descriptionDirect`, `domain.${domainName}.direct`) || detail.descriptionDirect || '',
      inverse: translatedValue(translations, `domain.${domainName}.descriptionInverse`, `domain.${domainName}.inverse`) || detail.descriptionInverse || '',
      active: detail.active,
      attributes
    });
  }
  const anchors = modelAnchors('cmdp-build-domain', domains.map((domain) => domain.name));
  const used = new Set(anchors.values());
  for (const domain of domains) {
    domain.anchor = anchors.get(domain.name);
    if (domain.attributes === null || domain.attributes.length) {
      domain.attributesAnchor = uniqueAnchor(`${domain.anchor}-attributes`, used);
    }
  }
  domains.sort((left, right) => sortLabel(left.displayName || left.name).localeCompare(sortLabel(right.displayName || right.name)));
  return domains;
}

async function loadLookupTables(readCatalog, lookupIndex, translations, lookupScope) {
  const typeRows = await readCatalog('/cmdbuild/services/rest/v3/lookup_types?limit=1000', 1000, 'lookupTypes') || [];
  if (lookupScope === 'all') {
    for (const row of typeRows) {
      const lookupName = row.name || row._id;
      if (!lookupName) continue;
      lookupIndex[lookupName] ||= { usages: [] };
    }
  }
  for (const row of typeRows) {
    const lookupName = row.name || row._id;
    if (!lookupName || !lookupIndex[lookupName]) continue;
    lookupIndex[lookupName].description = row.description || '';
    lookupIndex[lookupName].parent = row.parent || '';
    lookupIndex[lookupName].speciality = row.speciality || '';
  }
  const lookupTables = [];
  const anchors = modelAnchors('cmdp-build-lookup', Object.keys(lookupIndex));
  for (const lookupName of Object.keys(lookupIndex).sort((left, right) => sortLabel(left).localeCompare(sortLabel(right)))) {
    const lookup = lookupIndex[lookupName];
    const rows = await readCatalog(`/cmdbuild/services/rest/v3/lookup_types/${encodeURIComponent(lookupName)}/values?scope=service&limit=1000`, 1000, 'lookupValues', lookupName);
    const values = rows && buildLookupHierarchy(rows, lookupName, translations);
    lookupTables.push({
      name: lookupName,
      displayName: translatedValue(translations, `lookup.${lookupName}.description`) || lookup.description || lookupName,
      anchor: anchors.get(lookupName),
      parent: lookup.parent || '',
      speciality: lookup.speciality || '',
      usages: lookup.usages || [],
      values
    });
  }
  return lookupTables;
}

function renderCmdbBuildView(model, config) {
  const anchors = {
    classes: new Map(model.classes.filter((item) => item.anchor).map((item) => [item.name, item.anchor])),
    domains: new Map(model.domains.map((item) => [item.name, item.anchor])),
    lookups: new Map(model.lookupTables.map((item) => [item.name, item.anchor]))
  };
  const hasIssues = (...catalogs) => model.issues.some(({ catalog }) => catalogs.includes(catalog));
  const classesUnavailable = hasIssues('classes');
  const domainsUnavailable = classesUnavailable || hasIssues('domains', 'domainDetail');
  const lookupsUnavailable = hasIssues('lookupTypes') ||
    (config.lookupScope === 'used' && (classesUnavailable || hasIssues('classAttributes')));
  return [
    '<section class="cmdp-build-view" data-cmdp-model-view>',
    '<div class="cmdp-build-toolbar">',
    '<div class="cmdp-build-toolbar-main">',
    '<div class="cmdp-build-summary">',
    summaryPill('Classes', model.classes.length || (classesUnavailable ? 'Unavailable' : 0), config.sections.includes('classes') ? 'cmdp-build-classes' : ''),
    summaryPill('Domains', model.domains.length || (domainsUnavailable ? 'Unavailable' : 0), config.sections.includes('domains') ? 'cmdp-build-domains' : ''),
    summaryPill('Lookups', model.lookupTables.length || (lookupsUnavailable ? 'Unavailable' : 0), config.sections.includes('lookups') ? 'cmdp-build-lookups' : ''),
    config.rootClass ? `<span class="pill">Root ${htmlEscape(config.rootClass)}</span>` : '',
    '</div>',
    config.sections.includes('classes')
      ? '<label><input type="checkbox" data-cmdp-model-inherited-toggle> Show inherited attributes</label>' : '',
    '</div>',
    '<input class="result-table-filter cmdp-build-search" data-result-filter aria-label="Search in CMDBuild model" placeholder="Search in CMDBuild model">',
    '</div>',
    renderCatalogIssues(model.issues),
    '<div class="notice" data-cmdp-model-no-matches role="status" hidden>No matches in the model.</div>',
    config.sections.includes('classes') ? renderClasses(model.classes, anchors, classesUnavailable) : '',
    config.sections.includes('domains') ? renderDomains(model.domains, anchors, domainsUnavailable) : '',
    config.sections.includes('lookups') ? renderLookups(model.lookupTables, lookupsUnavailable) : '',
    '</section>'
  ].filter(Boolean).join('');
}

function renderCatalogIssues(issues) {
  if (!issues.length) return '';
  const visible = issues.slice(0, 20);
  return '<div class="notice" role="status"><strong>CMDBuild model catalog is incomplete.</strong><ul>' +
    visible.map(({ catalog, owner, reason, observed, limit, total }) => {
      const scope = CATALOG_LABELS[catalog] + (owner ? ` (${owner})` : '');
      const message = reason === 'read_failed' ? 'could not be read' :
        `${observed}${total === undefined ? '' : ` of ${total}`} returned (limit: ${limit}); ${
          reason === 'limit_exceeded' ? 'catalog limit exceeded' : 'completeness not confirmed'}`;
      return `<li>${htmlEscape(`${scope}: ${message}.`)}</li>`;
    }).join('') +
    (issues.length > visible.length ? `<li>Additional issues: ${issues.length - visible.length}.</li>` : '') +
    '</ul></div>';
}

function renderModelSection(id, title, content, unavailable) {
  const notice = unavailable ? `${title} unavailable.` : `No ${id} found.`;
  return `<section id="cmdp-build-${id}" class="cmdp-build-section" data-cmdp-model-section><div data-model-heading><h2>${title}</h2></div>` +
    (content || `<div class="notice">${notice}</div>`) + '</section>';
}

function renderClasses(classes, anchors, unavailable) {
  const roots = [];
  const ancestors = [];
  for (const item of classes) {
    while (ancestors.length && ancestors.at(-1).item.hierarchyLevel >= item.hierarchyLevel) ancestors.pop();
    const node = { item, depth: ancestors.length + 1, children: [] };
    (ancestors.at(-1)?.children || roots).push(node);
    ancestors.push(node);
  }
  const renderNode = (node) => renderClassPanel(node, anchors, node.children.map(renderNode).join(''));
  return renderModelSection('classes', 'Classes', roots.map(renderNode).join(''), unavailable);
}

function renderClassPanel({ item: classItem, children, depth }, anchors, childrenHtml) {
  const attributes = classItem.attributes || [];
  const related = classItem.relatedDomains || [];
  const filterText = [classItem.description, ...related.flatMap((domain) => [domain.displayName, domain.name])].join(' ');
  return [
    `<div data-model-branch="${depth}">`,
    childrenHtml ? `<button type="button" data-model-expand aria-expanded="false" aria-label="Subclasses: ${attr(classItem.displayName)}"></button>` : '',
    `<details id="${attr(classItem.anchor)}" class="cmdp-build-panel" data-cmdp-model-class data-result-row data-filter-text="${attr(filterTextValue(filterText))}">`,
    '<summary data-cmdp-model-class-title>',
    classItem.hierarchyPath ? `<span class="pill">${htmlEscape(classItem.hierarchyPath)}</span>` : '',
    `<span class="cmdp-build-title">${htmlEscape(classItem.displayName)}</span>`,
    classItem.name === classItem.displayName ? '' : `<code>${htmlEscape(classItem.name)}</code>`,
    classItem.prototype ? '<span class="pill">Superclass</span>' : '',
    '<span data-model-counts>',
    `<span data-model-attributes>${classItem.attributes === null ? '?' : attributes.filter((item) => !item.inherited).length}</span>`,
    `<span data-model-subclasses>${children.length}</span><span data-model-relations>${related.length}</span></span>`,
    '</summary>',
    attributes.length ? renderAttributeTable(attributes, anchors, true) :
      `<div class="muted">${classItem.attributes === null ? 'Attributes unavailable.' : 'No attributes.'}</div>`,
    related.length ? renderClassDomainList(related) : '',
    '</details>',
    childrenHtml ? `<div data-cmdp-model-children hidden>${childrenHtml}</div>` : '',
    '</div>'
  ].join('');
}

function renderAttributeTable(attributes, anchors, hideInherited = false) {
  const rows = attributes.map((attribute) => ({
    inherited: hideInherited && attribute.inherited,
    filterText: attributeFilterText(attribute),
    cells: [
      `<code>${htmlEscape(attribute.displayName || attribute.name)}</code>${attribute.inherited ? ' <span class="pill">inherited</span>' : ''}${attribute.system ? ' <span class="pill">system</span>' : ''}`,
      [
        htmlEscape(attribute.type),
        renderAnchor(attribute.targetClass, anchors.classes.get(attribute.targetClass)),
        renderAnchor(attribute.domain, anchors.domains.get(attribute.domain))
      ].filter(Boolean).join(' '),
      renderAnchor(attribute.lookupType, anchors.lookups.get(attribute.lookupType)),
      attribute.helpText ? `<div data-cmdp-model-help><template>${htmlEscape(attribute.helpText)}</template></div>` : ''
    ]
  }));
  return renderTable(['Name', 'Type', 'Lookup', 'Help'], rows);
}

function attributeFilterText(attribute) {
  return [attribute.displayName, attribute.name, attribute.type, attribute.targetClass, attribute.domain, attribute.lookupType].join(' ');
}

function renderClassDomainList(domains) {
  return '<div class="cmdp-build-related"><strong>Related domains</strong>' +
    domains.map((domain) => `<a href="#${attr(domain.anchor)}">${htmlEscape(domain.displayName || domain.name)}</a>`).join('') +
    '</div>';
}

function renderDomains(domains, anchors, unavailable) {
  if (!domains.length) return renderModelSection('domains', 'Domains', '', unavailable);
  const searchContext = (domain) => filterTextValue([
    domain.displayName, domain.name, domain.cardinality, domain.direct, domain.inverse,
    ...[...domain.sourceLinks, ...domain.destinationLinks].flatMap((item) => [item.name, item.displayName])
  ].join(' '));
  const rows = domains.map((domain) => {
    const label = `<code>${htmlEscape(domain.displayName)}</code>`;
    const title = domain.attributesAnchor ? `<a href="#${attr(domain.attributesAnchor)}">${label}</a>` : label;
    return {
      id: domain.anchor,
      filterText: [searchContext(domain), ...(domain.attributes || []).map(attributeFilterText)].join(' '),
      cells: [
        domain.displayName === domain.name ? title : `${title} <span class="muted">${htmlEscape(domain.name)}</span>`,
        renderClassLinks(domain.sourceLinks),
        renderClassLinks(domain.destinationLinks),
        htmlEscape(domain.cardinality || ''),
        htmlEscape(domain.direct || ''),
        htmlEscape(domain.inverse || '')
      ]
    };
  });
  const detailRows = domains.map((domain) => {
    if (!domain.attributesAnchor) return '';
    const content = domain.attributes === null ? '<div class="muted">Attributes unavailable.</div>' : renderAttributeTable(domain.attributes, anchors);
    return `<details id="${attr(domain.attributesAnchor)}" class="cmdp-build-panel" data-result-row data-filter-text="${attr(searchContext(domain))}"><summary><span class="cmdp-build-title">${htmlEscape(domain.displayName)}</span><span class="muted">domain attributes</span></summary>${content}</details>`;
  }).join('');
  return renderModelSection('domains', 'Domains',
    renderTable(['Domain', 'Source', 'Destination', 'Cardinality', 'Direct', 'Inverse'], rows) + detailRows, unavailable);
}

function renderLookups(lookupTables, unavailable) {
  const content = lookupTables.map((lookup) => {
    const usage = lookup.usages && lookup.usages.length
      ? `<div class="cmdp-build-related">${lookup.usages.map((item) => renderAnchor(`${item.classDisplayName}.${item.attributeDisplayName}`, item.classAnchor, 'span')).join('')}</div>`
      : '<div class="muted">No class usage in this view.</div>';
    const values = lookup.values === null
      ? '<div class="muted">Values unavailable.</div>'
      : lookup.values.length
        ? renderTable(['Value', 'Code', 'Active'], lookup.values.map((value) => ({ level: value.level, cells: [
          `<span style="padding-left:${value.level * 16}px">${htmlEscape(value.description)}</span>`,
          `<code>${htmlEscape(value.code || '')}</code>`,
          value.active === true ? 'Yes' : value.active === false ? 'No' : ''
        ] })))
        : '<div class="muted">No values.</div>';
    const filterText = [
      lookup.parent,
      lookup.speciality,
      (lookup.usages || []).flatMap((item) => [item.classDisplayName, item.className, item.attributeDisplayName, item.attributeName]).join(' ')
    ].join(' ');
    const code = lookup.displayName === lookup.name ? '' : `<code>${htmlEscape(lookup.name)}</code>`;
    return `<details id="${attr(lookup.anchor)}" class="cmdp-build-panel" data-result-row data-filter-text="${attr(filterTextValue(filterText))}"><summary><span class="cmdp-build-title">${htmlEscape(lookup.displayName)}</span>${code}</summary>${usage}${values}</details>`;
  }).join('');
  return renderModelSection('lookups', 'Lookups', content, unavailable);
}

function renderTable(headers, rows) {
  return '<div class="table-wrap"><table class="compact cmdp-build-table"><thead><tr>' +
    headers.map((header) => `<th>${htmlEscape(header)}</th>`).join('') +
    '</tr></thead><tbody>' +
    rows.map((row) => {
      const { cells, id, inherited, filterText, level } = row;
      const text = filterText === undefined ? filterTextValue(cells.join(' ')) : filterText.replace(/\s+/g, ' ').trim().toLowerCase();
      return `<tr${id ? ` id="${attr(id)}"` : ''} data-result-row data-filter-text="${attr(text)}"${level == null ? '' : ` data-model-level="${level}"`}${inherited ? ' data-cmdp-model-inherited hidden' : ''}>${cells.map((cell) => `<td>${cell}</td>`).join('')}</tr>`;
    }).join('') +
    '</tbody></table></div>';
}

function endpointNames(names, fallback) {
  const unique = Array.isArray(names) ? [...new Set(names.filter(Boolean))] : [];
  return unique.length || !fallback ? unique : [fallback];
}

function renderClassLinks(items) {
  return `<div class="cmdp-build-links" data-model-endpoints="${attr(JSON.stringify(items.map((item) => item.name)))}">${items.map((item) => item.anchor
    ? `<a href="#${attr(item.anchor)}">${htmlEscape(item.displayName)}</a>`
    : `<span>${htmlEscape(item.displayName || item.name)}</span>`).join('')}</div>`;
}

function renderAnchor(label, anchor, fallbackTag) {
  const text = htmlEscape(label);
  return anchor ? `<a href="#${attr(anchor)}">${text}</a>` : fallbackTag ? `<${fallbackTag}>${text}</${fallbackTag}>` : text;
}

function summaryPill(label, value, anchor) {
  const text = htmlEscape(`${label}: ${value}`);
  return anchor ? `<a class="pill" href="#${attr(anchor)}">${text}</a>` : `<span class="pill">${text}</span>`;
}

function normalizeClass(rawClass, translations, classAnchors) {
  const className = rawClass.name || '';
  return {
    name: className,
    displayName: translatedDescription(rawClass, translations, className ? [`class.${className}.description`] : [], className),
    description: rawClass.description || '',
    parent: rawClass.parent || '',
    parentDisplayName: rawClass.parent || '',
    prototype: Boolean(rawClass.prototype),
    active: rawClass.active,
    hierarchyLevel: rawClass.hierarchyLevel || 0,
    hierarchyPath: rawClass.hierarchyPath || '',
    anchor: classAnchors.get(className) || '',
    attributes: [],
    relatedDomains: []
  };
}

function normalizeAttribute(attribute, translations, ownerName = '') {
  const name = attribute.name || '';
  const lookupType = attribute.lookupType || '';
  const displayName = translatedDescription(attribute, translations, [
    `attribute.${ownerName}.${name}.description`,
    `class.${ownerName}.attribute.${name}.description`,
    `domain.${ownerName}.attribute.${name}.description`
  ], name);
  return {
    name,
    displayName,
    type: attribute.type || '',
    helpText: attribute.help || '',
    inherited: Boolean(attribute.inherited),
    system: isSystemAttribute(attribute),
    lookupType,
    targetClass: attribute.targetClass || attribute.targetType || '',
    domain: attribute.domain || ''
  };
}

function registerLookupUsage(lookupIndex, classItem, attribute) {
  const lookupType = attribute.lookupType;
  if (!lookupType || !classItem.name) return;
  lookupIndex[lookupType] ||= { usages: [] };
  lookupIndex[lookupType].usages.push({
    className: classItem.name,
    classDisplayName: classItem.displayName || classItem.name,
    classAnchor: classItem.anchor,
    attributeName: attribute.name,
    attributeDisplayName: attribute.displayName || attribute.name
  });
}

function attachDomainsToClasses(classes, domains) {
  const byName = Object.fromEntries(classes.map((classItem) => [classItem.name, classItem]));
  for (const domain of domains) {
    const related = new Set([...(domain.sourceNames || []), ...(domain.destinationNames || [])]);
    for (const className of related) {
      if (byName[className]) {
        byName[className].relatedDomains.push({
          name: domain.name,
          displayName: domain.displayName,
          anchor: domain.anchor
        });
      }
    }
  }
}

function includedClassNames(classes, rootClass) {
  const byName = Object.fromEntries(classes.filter((item) => item.name).map((item) => [item.name, item]));
  if (!rootClass || !byName[rootClass]) return new Set(classes.map((item) => item.name).filter(Boolean));
  return new Set(classes.filter((item) => {
    let current = item.name;
    const seen = new Set();
    while (current && byName[current] && !seen.has(current)) {
      if (current === rootClass) return true;
      seen.add(current);
      current = byName[current].parent;
    }
    return false;
  }).map((item) => item.name));
}

function sortClassesByInheritance(classes) {
  const byName = Object.fromEntries(classes.filter((item) => item.name).map((item) => [item.name, item]));
  const childrenByParent = {};
  for (const classItem of classes) {
    let parent = classItem.parent;
    if (!byName[parent]) parent = '';
    childrenByParent[parent] ||= [];
    childrenByParent[parent].push(classItem);
  }
  for (const children of Object.values(childrenByParent)) {
    children.sort((left, right) => sortLabel(left.description || left.name).localeCompare(sortLabel(right.description || right.name)));
  }
  const ordered = [];
  const visited = new Set();
  const visit = (classItem, level, path) => {
    if (!classItem || !classItem.name || visited.has(classItem.name)) return;
    visited.add(classItem.name);
    classItem.hierarchyLevel = level;
    classItem.hierarchyPath = path;
    ordered.push(classItem);
    (childrenByParent[classItem.name] || []).forEach((child, index) => {
      visit(child, level + 1, `${path}.${index + 1}`);
    });
  };
  (childrenByParent[''] || []).forEach((root, index) => visit(root, 0, String(index + 1)));
  for (const classItem of classes) {
    if (classItem.name && !visited.has(classItem.name)) visit(classItem, 0, String(ordered.length + 1));
  }
  return ordered;
}

function buildLookupHierarchy(rawValues, lookupName, translations) {
  const values = [];
  const byId = {};
  const childrenByParent = {};
  for (const rawValue of rawValues || []) {
    const id = lookupValueId(rawValue);
    const code = rawValue.code || '';
    const value = {
      id,
      code,
      description: translatedDescription(rawValue, translations, [`lookup.${lookupName}.${code}.description`], code || id),
      parentId: lookupParentId(rawValue),
      active: rawValue.active,
      level: 0
    };
    values.push(value);
    byId[id] = value;
  }
  for (const value of values) {
    const parentId = byId[value.parentId] ? value.parentId : '';
    childrenByParent[parentId] ||= [];
    childrenByParent[parentId].push(value);
  }
  for (const children of Object.values(childrenByParent)) {
    children.sort((left, right) => sortLabel(left.description || left.code).localeCompare(sortLabel(right.description || right.code)));
  }
  const ordered = [];
  const visited = new Set();
  const visit = (value, level) => {
    if (!value || visited.has(value.id)) return;
    visited.add(value.id);
    value.level = level;
    ordered.push(value);
    for (const child of childrenByParent[value.id] || []) visit(child, level + 1);
  };
  for (const root of childrenByParent[''] || []) visit(root, 0);
  for (const value of values) {
    if (!visited.has(value.id)) visit(value, 0);
  }
  return ordered;
}

function classLinks(names, anchors, labels) {
  return (names || []).filter(Boolean).map((name) => ({
    name,
    displayName: labels[name] || name,
    anchor: anchors.get(name) || ''
  }));
}

function translatedValue(translations, ...codes) {
  for (const code of codes) {
    if (code && translations[code]) return translations[code];
  }
  return '';
}

function translatedDescription(item, translations, codes, fallbackName = '') {
  return translatedValue(translations, ...codes)
    || item?._description_translation
    || item?.description
    || fallbackName;
}

function isSystemAttribute(attribute) {
  return SYSTEM_ATTRIBUTE_NAMES.has(attribute?.name) || attribute?.mode === 'syshidden' || attribute?.mode === 'sysreadonly';
}

function lookupValueId(value) {
  return String(value._id ?? value.id ?? value.code ?? '');
}

function lookupParentId(value) {
  let parent = value.parent;
  if (parent && typeof parent === 'object') parent = parent._id ?? parent.id;
  if (parent === undefined || parent === null) parent = value.parent_id;
  return parent === undefined || parent === null ? '' : String(parent);
}

function positiveLimit(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : fallback;
}

function makeAnchor(prefix, value) {
  const slug = String(value || '').trim().replace(ANCHOR_SAFE_RE, '-').replace(/^-+|-+$/g, '');
  return `${prefix}-${slug || 'item'}`;
}

function modelAnchors(prefix, names) {
  const sorted = [...new Set(names)].sort();
  const anchors = new Map();
  const used = new Set();
  // Reserve unchanged IDs before allocating slugs and suffixes.
  for (const name of sorted) {
    const anchor = makeAnchor(prefix, name);
    if (anchor === `${prefix}-${name}`) anchors.set(name, uniqueAnchor(anchor, used));
  }
  for (const name of sorted) {
    if (!anchors.has(name)) anchors.set(name, uniqueAnchor(makeAnchor(prefix, name), used));
  }
  return anchors;
}

function uniqueAnchor(base, used) {
  let anchor = base;
  for (let suffix = 2; used.has(anchor); suffix++) anchor = `${base}-${suffix}`;
  used.add(anchor);
  return anchor;
}

function sortLabel(value) {
  return String(value || '').toLowerCase();
}

function filterTextValue(value) {
  return stripHtml(value).replace(/\s+/g, ' ').trim().toLowerCase();
}

function stripHtml(value) {
  return String(value || '').replace(/<[^>]*>/g, ' ');
}

function catalogCount(value) {
  const count = /^\d+$/.test(String(value)) ? Number(value) : NaN;
  return Number.isSafeInteger(count) ? count : null;
}

function htmlEscape(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function attr(value) {
  return htmlEscape(value);
}
