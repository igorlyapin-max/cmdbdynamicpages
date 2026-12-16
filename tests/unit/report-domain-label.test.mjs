import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import test from 'node:test';

// The backend reads these switches once at import. Keep this test entirely in memory.
const settings = {
  CMDBDYNAMIC_REDIS_ENABLED: 'false',
  CMDBDYNAMIC_REDIS_REQUIRED: 'false',
  CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE: '1'
};
const previous = Object.keys(settings).map((key) => [key, process.env[key]]);
Object.assign(process.env, settings);
const { executeTemplateRunWithCache, reportRefreshServerEvidence } = await import('../../scripts/dev-proxy-server.mjs')
  .finally(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

const alias = 'linkedAssets';
const asset = { name: 'Asset', active: true, _can_read: true, prototype: false };

function domainFixture(t, blocked) {
  const data = {
    classes: [asset],
    'classes/Asset': asset,
    'classes/Asset/attributes': [{ name: 'Code', type: 'string', active: true, _can_read: true }],
    'classes/Asset/cards': [{ _id: 501, _type: 'Asset', Code: 'source' }],
    'classes/Asset/cards/501/relations': [{ _id: 41, _sourceType: 'Asset', _sourceId: 501, _domain: 'Links',
      _destinationType: 'Asset', _destinationId: 502, _destinationCode: 'second' }],
    'domains/Links': { name: 'Links', active: true, _can_read: true, source: 'Asset', destination: 'Asset',
      disabledDestinationDescendants: blocked ? ['Asset'] : [] }
  };
  for (const transport of [http, https]) t.mock.method(transport, 'request', (options, callback) => {
    const path = new URL(options.path, 'http://mock.invalid').pathname.split('/rest/v3/')[1];
    assert.ok(Object.hasOwn(data, path), path);
    const body = data[path];
    return Object.assign(new EventEmitter(), {
      setTimeout() {},
      end() {
        const response = Object.assign(new EventEmitter(), { statusCode: 200 });
        callback(response);
        response.emit('data', Buffer.from(JSON.stringify({ data: body, meta: { total: body.length } })));
        response.emit('end');
      }
    });
  });
  return async (label) => {
    const spec = {
      version: 1, cache: { enabled: blocked },
      steps: [{ type: 'selectCards', className: 'Asset', as: 'assets', columns: ['Code'] },
        { type: 'expandRelations', as: alias, from: 'assets', domain: 'Links', targetClass: 'Asset',
          direction: blocked ? 'direct' : 'both', fetchRelated: false }],
      visualModels: [{ mode: 'objectMatching', outputs: [{ alias, label, assistantManaged: true, assistantBlockId: 'block-1' }] }],
      result: { tables: [{ name: alias, columns: ['RelatedClass', 'Code'] }] }
    };
    let issue;
    await assert.rejects(executeTemplateRunWithCache('fixture-value', 'Root', { id: 1, code: 'Links', spec }, {},
      { username: 'reader', tenant: 'test' }, { maxRows: 10 }), (error) => {
      assert.equal(error.reason, 'report_class_access_unconfirmed');
      issue = error.reportClassAccess.accessIssue;
      assert.equal(issue.issue, blocked ? 'domain_endpoint_disabled' : 'domain_direction_ambiguous');
      assert.equal(issue.stepAlias, alias);
      return true;
    });
    return issue;
  };
}

for (const blocked of [true, false]) {
  test('domain step label uses the saved Assistant output at ' + (blocked ? 'access check' : 'execution'), async (t) => {
    const fail = domainFixture(t, blocked);
    assert.equal((await fail('Related assets')).stepLabel, 'Related assets');
    assert.equal((await fail(alias)).stepLabel, undefined);
    assert.equal((await fail(undefined)).stepLabel, undefined);
    const accessIssue = await fail('Related fixture-value https://example.invalid/private');
    assert.equal(accessIssue.stepLabel, 'Related [REDACTED] [REDACTED]');
    for (const mode of ['Basic', 'Verbose']) {
      const evidence = reportRefreshServerEvidence({ phase: 'run', status: { mode },
        cacheDecisions: { classAccess: { reason: 'domain_endpoints_unconfirmed', accessIssue } } }, 422, {});
      assert.deepEqual(evidence.classAccess.accessIssue, mode === 'Basic'
        ? { kind: 'domain', issue: accessIssue.issue } : accessIssue);
      assert.doesNotMatch(JSON.stringify(evidence), /fixture-value|example\.invalid/);
    }
  });
}
