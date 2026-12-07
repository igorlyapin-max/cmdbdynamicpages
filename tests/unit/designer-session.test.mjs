import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

test('Designer session identity is scoped to the authorized CMDBuild session and not cached or logged', async (t) => {
  const secret = 'designer-session-test-key';
  const firstToken = 'fixture-designer-first';
  const secondToken = 'fixture-designer-second';
  const upstream = http.createServer((req, res) => {
    assert.equal(req.url, '/cmdbuild/services/rest/v3/sessions/current');
    const token = req.headers['cmdbuild-authorization'];
    const valid = [firstToken, secondToken].includes(token);
    const rejectedInBody = token === 'fixture-rejected-in-body';
    res.writeHead(valid || rejectedInBody ? 200 : 401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: valid, data: valid || rejectedInBody ? { userId: 17, username: 'designer', role: 'Admin' } : null }));
  });
  const upstreamPort = await listen(upstream);
  t.after(() => { upstream.closeAllConnections(); return new Promise((resolve) => upstream.close(resolve)); });

  const reservation = http.createServer();
  const port = await listen(reservation);
  await new Promise((resolve) => reservation.close(resolve));
  const backend = spawn(process.execPath, ['scripts/dev-proxy-server.mjs'], { env: {
    ...process.env, NODE_ENV: 'test', PROXY_HOST: '127.0.0.1', PROXY_PORT: String(port),
    CMDBUILD_ORIGIN: 'http://127.0.0.1:' + upstreamPort,
    CMDBDYNAMIC_REDIS_ENABLED: 'false', CMDBDYNAMIC_REDIS_REQUIRED: 'false',
    CMDBDYNAMICPAGES_CSRF_SECRET: secret, CMDP_LOG_TARGET: 'stdout', CMDP_LOG_LEVEL: 'info'
  }, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  for (const stream of [backend.stdout, backend.stderr]) stream.on('data', (data) => { logs += data; });
  t.after(async () => {
    if (backend.exitCode !== null || backend.signalCode !== null) return;
    const exited = once(backend, 'exit');
    backend.kill('SIGTERM');
    await exited;
  });
  const origin = 'http://127.0.0.1:' + port;
  const deadline = Date.now() + 8000;
  for (;;) {
    const ready = await fetch(origin + '/health/live', { signal: AbortSignal.timeout(250) }).catch(() => null);
    if (ready?.ok) { await ready.arrayBuffer(); break; }
    assert.ok(Date.now() < deadline && backend.exitCode === null, logs);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }

  async function request(path, token) {
    const headers = token ? { Cookie: 'CMDBuild-Authorization=' + token } : {};
    const response = await fetch(origin + '/cmdbuild/custom-api/' + path, { headers, signal: AbortSignal.timeout(3000) });
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return { status: response.status, data: await response.json() };
  }
  const first = await request('session', firstToken);
  const second = await request('session', secondToken);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.deepEqual(first.data.session, second.data.session);
  assert.equal(first.data.sessionIdentity, createHmac('sha256', secret)
    .update('cmdp:designer-session-identity:v1\0').update(firstToken).digest('hex'));
  assert.equal((await request('session', firstToken)).data.sessionIdentity, first.data.sessionIdentity);
  assert.notEqual(second.data.sessionIdentity, first.data.sessionIdentity);
  assert.notEqual((await request('csrf', firstToken)).data.token, first.data.sessionIdentity);
  for (const [path, token, status] of [
    ['session', undefined, 401], ['session', 'fixture-expired', 502],
    ['session', 'fixture-rejected-in-body', 200], ['session-probe', firstToken, 200]
  ]) {
    const response = await request(path, token);
    assert.equal(response.status, status);
    assert.equal('sessionIdentity' in response.data, false);
  }
  for (const value of [firstToken, secondToken, first.data.sessionIdentity, second.data.sessionIdentity]) {
    assert.equal(logs.includes(value), false);
  }
});
