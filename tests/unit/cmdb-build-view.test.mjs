import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CMDB_BUILD_VIEW_KIND,
  DEFAULT_CMDB_BUILD_VIEW_CODE,
  defaultCmdbBuildViewSpec,
  executeCmdbBuildViewSpec,
  isCmdbBuildViewSpec,
  validateCmdbBuildViewSpec
} from '../../src/special-renderers/cmdb-build-view.mjs';

test('cmdbBuildView default spec is a protected special template', () => {
  const spec = defaultCmdbBuildViewSpec();

  assert.equal(spec.kind, CMDB_BUILD_VIEW_KIND);
  assert.equal(spec.protected, true);
  assert.equal(spec.cache.ttlSeconds, 600);
  assert.equal(DEFAULT_CMDB_BUILD_VIEW_CODE, 'CmdbBuildView');
  assert.equal(isCmdbBuildViewSpec(spec), true);
  assert.deepEqual(validateCmdbBuildViewSpec(spec), []);
});

test('cmdbBuildView validation rejects unsupported sections and invalid root class', () => {
  const errors = validateCmdbBuildViewSpec({
    version: 1,
    kind: CMDB_BUILD_VIEW_KIND,
    cmdbBuildView: {
      sections: ['classes', 'bad'],
      rootClass: 'bad-root',
      lookupScope: 'everything'
    }
  });

  assert.equal(errors.length, 3);
  assert.ok(errors.some((item) => item.path === '$.cmdbBuildView.sections[1]'));
  assert.ok(errors.some((item) => item.path === '$.cmdbBuildView.rootClass'));
  assert.ok(errors.some((item) => item.path === '$.cmdbBuildView.lookupScope'));
});

test('cmdbBuildView renderer builds minimal html from CMDBuild metadata', async () => {
  const result = await renderModel();
  const { html } = result;

  assert.equal(result.kind, 'html');
  assert.equal(result.htmlTrusted, true);
  assert.match(html, /<section class="cmdp-build-view" data-cmdp-model-view>/);
  assert.match(html, /data-result-filter/);
  for (const section of ['Classes', 'Domains', 'Lookups']) {
    assert.match(html, new RegExp(`<a class="pill" href="#cmdp-build-${section.toLowerCase()}">${section}: [12]</a>`));
  }
  assert.doesNotMatch(html, /cmdp-build-nav/);
  assert.match(html, /<details id="cmdp-build-class-Asset"[^>]* data-cmdp-model-class [^>]*><summary data-cmdp-model-class-title><span class="pill">1<\/span>/);
  assert.match(html, /<div data-cmdp-model-children><details id="cmdp-build-class-Router"[^>]* data-cmdp-model-class [^>]*><summary data-cmdp-model-class-title><span class="pill">1\.1<\/span>[\s\S]*?<\/details><\/div><\/details>/);
  assert.match(html, /<input type="checkbox" data-cmdp-model-inherited-toggle>/);
  assert.match(html, /<tr data-result-row [^>]* data-cmdp-model-inherited hidden><td><code>InheritedCode<\/code>/);
  assert.match(html, /<div data-cmdp-model-help><template>&lt;\/template&gt;&lt;img src=x&gt; &amp; &quot;quoted&quot;<\/template><\/div>/);
  assert.doesNotMatch(html, /data-filter-text="[^"]*(?:quoted|src=x)/);
  assert.doesNotMatch(html, /<img\b|>Id</);
  assert.match(html, /<tr id="cmdp-build-domain-AssetRouter" data-result-row/);
  assert.doesNotMatch(html, /id="cmdp-build-domain-AssetRouter-attributes"/);
  assert.match(html, /reference <a href="#cmdp-build-class-Asset">Asset<\/a> <a href="#cmdp-build-domain-AssetRouter">AssetRouter<\/a>/);
  assert.match(html, /<a href="#cmdp-build-lookup-Criticality">Criticality<\/a>/);
  assert.equal(result.meta.classes, 2);
  assert.equal(result.meta.domains, 1);
  assert.equal(result.meta.lookups, 1);
  assert.equal(result.trace[0].truncated, false);
  assert.deepEqual(result.meta.catalogIssues, []);
  assertLocalLinksResolve(html);
});

test('cmdbBuildView leaves references unlinked when the target is not rendered', async () => {
  const classesOnly = await renderModel({ sections: ['classes'], rootClass: 'Router' });
  assert.match(classesOnly.html, />1\.1<\/span>/);
  assert.doesNotMatch(classesOnly.html, /data-cmdp-model-children|id="cmdp-build-class-Asset"/);
  assert.match(classesOnly.html, /<td>reference Asset AssetRouter<\/td>/);
  assert.match(classesOnly.html, /<td>Criticality<\/td>/);
  assertLocalLinksResolve(classesOnly.html);

  const withoutClasses = await renderModel({ sections: ['domains', 'lookups'] });
  assert.match(withoutClasses.html, /<span>Asset<\/span>/);
  assert.match(withoutClasses.html, /<span>Router\.Critical<\/span>/);
  assert.doesNotMatch(withoutClasses.html, /data-cmdp-model-inherited-toggle|href="#cmdp-build-class/);
  assertLocalLinksResolve(withoutClasses.html);
});

test('cmdbBuildView keeps the inherited toggle when classes have no inherited attributes', async () => {
  const { html } = await renderModel({ sections: ['classes'] }, {
    '/cmdbuild/services/rest/v3/classes/Router/attributes?scope=service&limit=1000': []
  });
  assert.match(html, /<input type="checkbox" data-cmdp-model-inherited-toggle>/);
  assert.doesNotMatch(html, /\bdata-cmdp-model-inherited hidden\b/);
});

test('cmdbBuildView keeps safe names stable and disambiguates collisions with slugs and domain details', async () => {
  const domainNames = ['Asset-Router', 'Asset Router', 'Asset-Router-2', 'Asset-Router-attributes'];
  const fixtures = Object.fromEntries(domainNames.flatMap((name) => [
    [`/cmdbuild/services/rest/v3/domains/${encodeURIComponent(name)}`, { name, source: 'Asset', destination: 'Router' }],
    [`/cmdbuild/services/rest/v3/domains/${encodeURIComponent(name)}/attributes?scope=service&limit=1000`,
      name === 'Asset-Router' ? [{ name: 'Note', inherited: true }] : []]
  ]));
  const result = await renderModel({}, {
    ...fixtures,
    '/cmdbuild/services/rest/v3/domains?limit=20': domainNames.map((name) => ({ name }))
  });
  const { html } = result;
  for (const id of ['Asset-Router', 'Asset-Router-2', 'Asset-Router-3', 'Asset-Router-attributes']) {
    assert.match(html, new RegExp(`<tr id="cmdp-build-domain-${id}"`));
  }
  assert.match(html, /<tr id="cmdp-build-domain-Asset-Router-3"[^>]*><td><code>Asset Router<\/code>/);
  assert.match(html, /<tr id="cmdp-build-domain-Asset-Router"[^>]*><td><a href="#cmdp-build-domain-Asset-Router-attributes-2"><code>Asset-Router<\/code>/);
  assert.match(html, /<details id="cmdp-build-domain-Asset-Router-attributes-2"/);
  assert.match(html, /<tr data-result-row data-filter-text="note note"><td><code>Note<\/code>/);
  assertLocalLinksResolve(html);
});

test('cmdbBuildView distinguishes a selected class subtree from a truncated class catalog', async () => {
  const path = '/cmdbuild/services/rest/v3/classes?limit=20&detailed=true';
  const data = [{ name: 'Asset' }, { name: 'Router', parent: 'Asset' }, { name: 'Unrelated' }];
  for (const [total, truncated] of [[3, false], [4, true]]) {
    const result = await renderModel({ sections: ['classes'] }, { [path]: { data, meta: { total } } });
    assert.equal(result.meta.classes, 2);
    assert.equal(result.trace[0].truncated, truncated);
    assert.doesNotMatch(result.html, /Unrelated/);
  }
});

test('cmdbBuildView composes evidence from every requested metadata list before view filtering', async () => {
  const base = '/cmdbuild/services/rest/v3';
  const page = (row, total) => ({ data: [row], meta: { total } });
  const result = await renderModel({}, {
    [base + '/domains?limit=20']: page({ name: 'AssetRouter' }, 21),
    [base + '/classes/Asset/attributes?scope=service&limit=1000']: page({ name: 'Id', mode: 'syshidden' }, 2),
    [base + '/domains/AssetRouter/attributes?scope=service&limit=1000']: page({ name: 'DomainFlag' }, 1001),
    [base + '/lookup_types?limit=1000']: page({ name: 'Criticality' }, '1002'),
    [base + '/lookup_types/Criticality/values?scope=service&limit=1000']: page({ code: 'known' }, 4)
  });

  assert.equal(result.trace[0].truncated, true);
  assert.deepEqual(result.meta.catalogIssues.map(({ catalog, limit, observed, total, reason }) => [catalog, limit, observed, total, reason]), [
    ['classAttributes', 1000, 1, 2, 'completeness_unconfirmed'],
    ['domains', 20, 1, 21, 'limit_exceeded'],
    ['domainAttributes', 1000, 1, 1001, 'limit_exceeded'],
    ['lookupTypes', 1000, 1, 1002, 'limit_exceeded'],
    ['lookupValues', 1000, 1, 4, 'completeness_unconfirmed']
  ]);
  assert.match(result.html, /CMDBuild model catalog is incomplete\./);
  assert.match(result.html, /1 of 21 returned \(limit: 20\)/);
  assert.match(result.html, /<code>DomainFlag<\/code>/);
  assert.doesNotMatch(result.html, /<code>Id<\/code>/);
});

test('cmdbBuildView requires evidence at the cap and rejects contradictory totals', async () => {
  const path = '/cmdbuild/services/rest/v3/classes?limit=20&detailed=true';
  const data = Array.from({ length: 20 }, (_, index) => ({ name: `Extra${index}` }));
  data[0] = { name: 'Asset' };
  for (const [meta, incomplete] of [[{}, true], [{ total: 20 }, false], [{ total: 19 }, true], [{ total: 'bad' }, true]]) {
    const result = await renderModel({ sections: ['classes'] }, { [path]: { data, meta } });
    assert.equal(result.meta.classes, 1);
    assert.equal(result.trace[0].truncated, incomplete, JSON.stringify(meta));
  }
});

test('cmdbBuildView tolerates unreadable metadata dynamically without leaking raw errors', async () => {
  const base = '/cmdbuild/services/rest/v3';
  const failure = { success: false, data: [], meta: {}, messages: [{ message: 'upstream-secret-text' }] };
  const result = await renderModel({}, {
    [base + '/classes/Asset/attributes?scope=service&limit=1000']: failure,
    [base + '/domains/AssetRouter']: [],
    [base + '/lookup_types/Criticality/values?scope=service&limit=1000']: { unexpected: true }
  });
  assert.equal(result.trace[0].truncated, true);
  assert.deepEqual(result.meta.catalogIssues, [
    { catalog: 'classAttributes', owner: 'Asset', reason: 'read_failed' },
    { catalog: 'domainDetail', owner: 'AssetRouter', reason: 'read_failed' },
    { catalog: 'lookupValues', owner: 'Criticality', reason: 'read_failed' }
  ]);
  assert.equal(result.meta.domains, 1, 'domain list metadata remains visible as fallback');
  assert.match(result.html, /Class attributes \(Asset\): could not be read\./);
  assert.match(result.html, /Attributes unavailable\./);
  assert.match(result.html, /Values unavailable\./);
  assert.doesNotMatch(result.html, /upstream-secret-text/);
});

test('cmdbBuildView falls back to original labels when translations return 403 but propagates 401', async () => {
  const path = '/cmdbuild/services/rest/v3/translations?scope=service&limit=100000';
  const deniedResponse = (statusCode) => ({ ok: false, statusCode });
  const deniedError = (cmdbuildStatus) => Object.assign(new Error('CMDBuild data request failed.'), { cmdbuildStatus });
  const config = { sections: ['classes'] };
  for (const denial of [deniedResponse(403), deniedError(403)]) {
    const result = await renderModel(config, {
      [path]: denial,
      '/cmdbuild/services/rest/v3/classes?limit=20&detailed=true': [
        { name: 'Asset', description: 'Original asset label' }
      ]
    });
    assert.match(result.html, />Original asset label<\//);
    assert.equal(result.meta.classes, 1);
    assert.deepEqual(result.meta.catalogIssues, []);
  }
  for (const denial of [deniedResponse(401), deniedError(401)]) {
    await assert.rejects(renderModel(config, { [path]: denial }), (error) =>
      (error.cmdbuildStatus ?? error.statusCode) === 401);
  }
  await assert.rejects(renderModel(config, {
    [path]: deniedResponse(403),
    '/cmdbuild/services/rest/v3/classes?limit=20&detailed=true': deniedResponse(403)
  }), { statusCode: 403 });
});

test('cmdbBuildView propagates 401 and 403 from core catalog endpoints without rendering a partial result', async () => {
  const paths = [
    '/classes?limit=20&detailed=true',
    '/classes/Asset/attributes?scope=service&limit=1000',
    '/domains?limit=20',
    '/domains/AssetRouter',
    '/domains/AssetRouter/attributes?scope=service&limit=1000',
    '/lookup_types?limit=1000',
    '/lookup_types/Criticality/values?scope=service&limit=1000'
  ];
  for (const path of paths) {
    for (const statusCode of [401, 403]) {
      const failure = { ok: false, statusCode, json: { messages: [{ message: 'upstream-secret-text' }] } };
      await assert.rejects(renderModel({}, { ['/cmdbuild/services/rest/v3' + path]: failure }), (error) => {
        assert.equal(error.statusCode, statusCode, path);
        assert.doesNotMatch(error.message, /upstream-secret-text/);
        return true;
      });
    }
  }
  const denied = Object.assign(new Error('CMDBuild data request failed.'), { cmdbuildStatus: 401 });
  await assert.rejects(renderModel({}, { '/cmdbuild/services/rest/v3/domains?limit=20': denied }),
    (error) => error === denied);
});

test('cmdbBuildView distinguishes empty sections from unavailable catalogs and dependencies', async () => {
  const base = '/cmdbuild/services/rest/v3';
  const failure = { ok: false, statusCode: 503 };
  const paths = ['/classes?limit=20&detailed=true', '/domains?limit=20', '/lookup_types?limit=1000'];
  const fixtures = (value) => Object.fromEntries(paths.map((path) => [base + path, value]));
  const empty = await renderModel({ lookupScope: 'all' }, fixtures([]));
  const failed = await renderModel({ lookupScope: 'all' }, fixtures(failure));

  for (const label of ['Classes', 'Domains', 'Lookups']) {
    assert.match(empty.html, new RegExp(`No ${label.toLowerCase()} found\\.`));
    assert.match(failed.html, new RegExp(`${label} unavailable\\.`));
    assert.match(failed.html, new RegExp(`${label}: Unavailable`));
  }
  assert.doesNotMatch(failed.html, /No (classes|domains|lookups) found/);
  assert.equal(empty.trace[0].truncated, false);
  assert.equal(failed.trace[0].truncated, true, 'an unavailable catalog must not replace a published snapshot');
  assertLocalLinksResolve(failed.html);

  const missingClasses = await renderModel({}, { [base + paths[0]]: failure });
  assert.match(missingClasses.html, /Domains unavailable\./);
  assert.match(missingClasses.html, /Lookups unavailable\./);

  const unconfirmed = await renderModel({}, {
    [base + '/classes/Asset/attributes?scope=service&limit=1000']: { data: [], meta: { total: 1 } }
  });
  assert.match(unconfirmed.html, /Attributes unavailable\./);
  assert.equal(unconfirmed.trace[0].truncated, true);
});

test('cmdbBuildView shows unavailable domain attributes at the domain details link', async () => {
  const { html } = await renderModel({}, {
    '/cmdbuild/services/rest/v3/domains/AssetRouter/attributes?scope=service&limit=1000': { ok: false, statusCode: 502 }
  });
  assert.match(html, /href="#cmdp-build-domain-AssetRouter-attributes"/);
  assert.match(html, /<details id="cmdp-build-domain-AssetRouter-attributes"[^>]*>[\s\S]*?Attributes unavailable\.<\/div><\/details>/);
  assertLocalLinksResolve(html);
});

function assertLocalLinksResolve(html) {
  const ids = [...html.matchAll(/<[^>]+\sid="([^"]+)"/g)].map((match) => match[1]);
  assert.equal(new Set(ids).size, ids.length, 'anchor targets must be unique');
  for (const [, href] of html.matchAll(/<a\b[^>]*\shref="#([^"]+)"/g)) {
    assert.ok(ids.includes(href), `missing target for #${href}`);
  }
}

async function renderModel(config = {}, fixtures = {}) {
  const spec = defaultCmdbBuildViewSpec();
  Object.assign(spec.cmdbBuildView, { rootClass: 'Asset' }, config);
  const request = mockCmdbuildRequest({
    '/cmdbuild/services/rest/v3/translations?scope=service&limit=100000': [],
    '/cmdbuild/services/rest/v3/classes?limit=20&detailed=true': [
      { name: 'Asset', description: 'Asset', prototype: true },
      { name: 'Router', description: 'Router', parent: 'Asset', prototype: false }
    ],
    '/cmdbuild/services/rest/v3/classes/Asset/attributes?scope=service&limit=1000': [
      { name: 'Code', type: 'string' },
      { name: 'Id', type: 'integer', mode: 'syshidden' }
    ],
    '/cmdbuild/services/rest/v3/classes/Router/attributes?scope=service&limit=1000': [
      { name: 'Critical', type: 'lookup', lookupType: 'Criticality', help: '</template><img src=x> & "quoted"' },
      { name: 'Owner', type: 'reference', targetType: 'Asset', domain: 'AssetRouter' },
      { name: 'InheritedCode', type: 'string', inherited: true }
    ],
    '/cmdbuild/services/rest/v3/domains?limit=20': [
      { name: 'AssetRouter', description: 'Asset Router', source: 'Asset', destination: 'Router', cardinality: '1:N' }
    ],
    '/cmdbuild/services/rest/v3/domains/AssetRouter': {
      name: 'AssetRouter',
      description: 'Asset Router',
      source: 'Asset',
      destination: 'Router',
      cardinality: '1:N'
    },
    '/cmdbuild/services/rest/v3/domains/AssetRouter/attributes?scope=service&limit=1000': [],
    '/cmdbuild/services/rest/v3/lookup_types?limit=1000': [
      { name: 'Criticality', description: 'Criticality' }
    ],
    '/cmdbuild/services/rest/v3/lookup_types/Criticality/values?scope=service&limit=1000': [
      { _id: 1, code: 'high', description: 'High', active: true }
    ],
    ...fixtures
  });

  return executeCmdbBuildViewSpec(request, spec, {}, {
    limits: { maxClasses: 20, maxDomains: 20, maxRestCalls: 50 }
  });
}

function mockCmdbuildRequest(fixtures) {
  let restCalls = 0;
  const request = async (path) => {
    restCalls += 1;
    if (!Object.prototype.hasOwnProperty.call(fixtures, path)) {
      return { ok: false, statusCode: 404, json: { success: false, messages: [{ message: `missing fixture: ${path}` }] } };
    }
    const value = fixtures[path];
    if (value instanceof Error) throw value;
    if (value?.statusCode) return value;
    return {
      ok: true,
      statusCode: 200,
      json: {
        success: true,
        ...(value?.meta ? value : { data: value })
      }
    };
  };
  request.getRestCalls = () => restCalls;
  return request;
}
