import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const launcher = fileURLToPath(new URL('../../scripts/nginx-dev.sh', import.meta.url));
const composeFile = fileURLToPath(new URL('../../docker-compose.nginx.yml', import.meta.url));
const project = 'local-override';
const up = 'compose -f docker-compose.nginx.yml up -d --force-recreate --no-deps nginx';

test('nginx launcher starts only nginx if neither selector finds a container', (t) => {
  const { result, calls } = runLauncher(t, { namedId: '', serviceIds: '' });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(calls, /inspect/);
  assert.deepEqual(calls.split('\n').filter((call) => call.includes(' up ')), [up]);
});

test('nginx launcher recreates its own container through Compose without a manual removal', (t) => {
  const { result, calls } = runLauncher(t);
  assert.equal(result.status, 0, result.stderr);
  assert.match(calls, /container inspect .*com\.docker\.compose\.project\.config_files.* nginx-id/);
  assert.deepEqual(calls.split('\n').filter((call) => call.includes(' up ')), [up]);
});

for (const [reason, fixture] of [
  ['another Compose project', { owner: 'other-project', serviceIds: '' }],
  ['an unlabelled legacy container', { owner: '', service: '', files: '', serviceIds: '' }],
  ['another service', { service: 'other-service', serviceIds: '' }],
  ['the same project and service in another checkout', { files: '/elsewhere/docker-compose.nginx.yml' }],
  ['a Compose file list with an override', { files: composeFile + ',/override.yml' }],
  ['a missing config_files label', { files: '' }],
  ['a changed project on inspection', { owner: 'other-project' }],
  ['a changed service on inspection', { service: 'other-service' }],
  ['a renamed service container', { namedId: '' }],
  ['multiple service containers', { serviceIds: 'nginx-id\nother-id' }],
  ['a missing resolved project', { project: '' }],
  ['a failed container lookup', { fail: 'ls' }],
  ['a failed inspection', { fail: 'inspect' }]
]) {
  test('nginx launcher stops before Compose up: ' + reason, (t) => {
    const { result, calls } = runLauncher(t, fixture);
    assert.equal(result.status, 1, result.stderr);
    if (!fixture.fail) assert.match(result.stderr, /Compose project|nginx Compose file/);
    assert.doesNotMatch(calls, /\bup\b/);
  });
}

function runLauncher(t, {
  namedId = 'nginx-id', serviceIds = 'nginx-id', owner = project, service = 'nginx',
  files = composeFile, project: resolvedProject = project, fail = ''
} = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'cmdbdynamicpages-nginx-launcher-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const docker = join(directory, 'docker');
  const log = join(directory, 'docker.log');
  writeFileSync(docker, `#!/bin/sh
set -eu
printf '%s\\n' "$*" >> "$DOCKER_LOG"
case "$*" in
  'compose -f docker-compose.nginx.yml config --quiet') ;;
  'compose -f docker-compose.nginx.yml config --format json') printf '%s\\n' "$DOCKER_CONFIG" ;;
  'container ls --all --no-trunc --filter name=^/cmdbdynamicpages-nginx$ --format {{.ID}}')
    [ "$DOCKER_FAIL" != ls ] || exit 1
    printf '%s\\n' "$DOCKER_NAMED_ID" ;;
  'container ls --all --no-trunc --filter label=com.docker.compose.project=${project} --filter label=com.docker.compose.service=nginx --format {{.ID}}')
    printf '%s\\n' "$DOCKER_SERVICE_IDS" ;;
  'container inspect --format '*)
    [ "$DOCKER_FAIL" != inspect ] || exit 1
    printf '%s\\n' "$DOCKER_OWNER" ;;
  '${up}')
    [ "$COMPOSE_PROJECT_NAME" = '${project}' ] && [ "$COMPOSE_REMOVE_ORPHANS" = false ] ;;
  *) exit 64 ;;
esac
`);
  chmodSync(docker, 0o755);

  const result = spawnSync('bash', [launcher], {
    cwd: directory,
    encoding: 'utf8',
    env: {
      PATH: `${directory}:${process.env.PATH}`,
      COMPOSE_REMOVE_ORPHANS: 'true',
      DOCKER_LOG: log,
      DOCKER_CONFIG: JSON.stringify({ name: resolvedProject }),
      DOCKER_NAMED_ID: namedId,
      DOCKER_SERVICE_IDS: serviceIds,
      DOCKER_OWNER: [owner, service, files].join('|'),
      DOCKER_FAIL: fail
    }
  });
  const calls = readFileSync(log, 'utf8');
  assert.notEqual(result.status, 64, calls);
  assert.doesNotMatch(calls, /\b(?:rm|stop|down|kill|run)\b/);
  return { result, calls };
}
