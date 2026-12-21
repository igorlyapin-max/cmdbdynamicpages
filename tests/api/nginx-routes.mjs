import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const config = fs.readFileSync('nginx/cmdbdynamicpages.conf', 'utf8').replace(/^\s*#.*$/gm, '');
const nginxCompose = fs.readFileSync('docker-compose.nginx.yml', 'utf8').replace(/^\s*#.*$/gm, '');
const nginxDevScript = fs.readFileSync('scripts/nginx-dev.sh', 'utf8');

test('nginx config exposes only cmdbdynamicpages routes on the same origin', () => {
  assert.match(config, /listen\s+8088;/);
  assert.match(config, /limit_req_zone\s+\$binary_remote_addr\s+zone=cmdp_api:/);
  assert.match(config, /limit_req_status\s+429;/);
  assert.match(config, /location\s+\/cmdbuild\/custom-api\/\s*\{/);
  assert.match(config, /limit_req\s+zone=cmdp_api\s+burst=30\s+nodelay;/);
  assert.match(config, /location\s+\/cmdbuild\/dynamicpages\/\s*\{/);
  assert.match(config, /limit_req\s+zone=cmdp_dynamicpages\s+burst=60\s+nodelay;/);
  assert.match(config, /location\s+\/cmdbuild\/\s*\{/);
  assert.match(config, /limit_req\s+zone=cmdp_cmdbuild\s+burst=120\s+nodelay;/);
  assert.match(config, /proxy_pass\s+http:\/\/127\.0\.0\.1:8093\/cmdbuild\/;/);
  assert.match(config, /location\s+\/health\/\s*\{/);
  assert.match(config, /proxy_pass\s+http:\/\/127\.0\.0\.1:8093\/health\/;/);
  assert.match(config, /location\s+\/\s*\{/);
  assert.match(config, /return\s+404;/);
  assert.equal((config.match(/proxy_set_header Host \$\{CMDP_NGINX_PUBLIC_HOST\};/g) || []).length, 6);
  assert.equal((config.match(/proxy_set_header X-Forwarded-Host \$\{CMDP_NGINX_PUBLIC_HOST\};/g) || []).length, 6);
  assert.equal((config.match(/proxy_set_header X-Forwarded-Proto \$\{CMDP_NGINX_PUBLIC_PROTO\};/g) || []).length, 6);
  assert.doesNotMatch(config, /\$http_host/);
  assert.doesNotMatch(config, /proxy_set_header X-Forwarded-Proto \$scheme;/);
  assert.doesNotMatch(config, /3000|13000|13001|18080/);
});

function projectLocation(path) {
  const block = config.split('location ' + path + ' {')[1]?.split('\n  }')[0];
  assert.ok(block, path);
  return block;
}

test('nginx project HTTP routes suppress Upgrade and nested routes inherit all forwarding headers', () => {
  for (const path of ['/cmdbuild/custom-api/', '/cmdbuild/dynamicpages/']) {
    const [parent, ...children] = projectLocation(path).split(/^\s*location\s+/m);
    assert.ok(parent.includes('proxy_pass http://127.0.0.1:8093' + path + ';'));
    for (const [name, value] of [
      ['Host', '${CMDP_NGINX_PUBLIC_HOST}'], ['X-Forwarded-Host', '${CMDP_NGINX_PUBLIC_HOST}'],
      ['X-Forwarded-Proto', '${CMDP_NGINX_PUBLIC_PROTO}'], ['Upgrade', '""'], ['Connection', 'close']
    ]) {
      const entries = [...parent.matchAll(new RegExp('proxy_set_header\\s+' + name + '\\s+([^;]+);', 'gi'))];
      assert.deepEqual(entries.map((entry) => entry[1]), [value], path + ' ' + name);
    }
    // A single proxy_set_header in a child would replace the entire inherited header set.
    for (const child of children) assert.doesNotMatch(child, /\bproxy_set_header\b/i);
  }
});

test('only Assistant subpaths and the exact MCP endpoint extend the inherited API read timeout', () => {
  const api = projectLocation('/cmdbuild/custom-api/');
  const standard = api.split('    location ')[0];
  assert.match(standard, /limit_req zone=cmdp_api burst=30 nodelay;/);
  assert.match(standard, /proxy_read_timeout \$\{CMDP_NGINX_CUSTOM_API_READ_TIMEOUT\};/);
  assert.match(standard, /proxy_send_timeout \$\{CMDP_NGINX_CUSTOM_API_READ_TIMEOUT\};/);
  const longRead = 'proxy_read_timeout ${CMDP_NGINX_ASSISTANT_READ_TIMEOUT};';
  assert.equal(config.split('${CMDP_NGINX_ASSISTANT_READ_TIMEOUT}').length - 1, 2);
  assert.equal((api.match(/^\s*location\s+/gm) || []).length, 3);
  for (const [match, path, extended] of [['', 'assistant/', true], ['= ', 'mcp', true], ['= ', 'assistant', false]]) {
    const uri = '/cmdbuild/custom-api/' + path;
    const child = api.split('    location ' + match + uri + ' {')[1]?.split('\n    }')[0];
    assert.ok(child, uri);
    assert.ok(child.includes('proxy_pass http://127.0.0.1:8093' + uri + ';'));
    assert.deepEqual(child.match(/proxy_read_timeout\s+[^;]+;/g) || [], extended ? [longRead] : [], uri);
    assert.doesNotMatch(child, /limit_req|proxy_send_timeout|proxy_buffering|client_max_body_size/);
  }
});

test('nginx compose pins public forwarding defaults and probes only nginx itself', () => {
  assert.match(nginxCompose, /CMDP_NGINX_CUSTOM_API_READ_TIMEOUT: "\$\{CMDP_NGINX_CUSTOM_API_READ_TIMEOUT:-70s\}"/);
  assert.match(nginxCompose, /CMDP_NGINX_ASSISTANT_READ_TIMEOUT: "\$\{CMDP_NGINX_ASSISTANT_READ_TIMEOUT:-660s\}"/);
  assert.match(nginxCompose, /CMDP_NGINX_PUBLIC_HOST: "\$\{CMDP_NGINX_PUBLIC_HOST:-localhost:8088\}"/);
  assert.match(nginxCompose, /CMDP_NGINX_PUBLIC_PROTO: "\$\{CMDP_NGINX_PUBLIC_PROTO:-http\}"/);
  assert.match(nginxCompose, /nginx -t && test -s \/var\/run\/nginx\.pid && kill -0 \$\$\(cat \/var\/run\/nginx\.pid\)/);
  assert.doesNotMatch(nginxCompose, /\bwget\b/);
  assert.doesNotMatch(nginxCompose, /\/health\/live/);
});

test('nginx dev launcher uses Compose and preserves the fixed local port contract', () => {
  assert.match(nginxDevScript, /docker compose -f docker-compose\.nginx\.yml config --quiet/);
  assert.match(nginxDevScript, /docker container inspect/);
  for (const label of ['project', 'service', 'project.config_files']) {
    assert.ok(nginxDevScript.includes('"com.docker.compose.' + label + '"'), label);
  }
  assert.match(nginxDevScript, /docker compose -f docker-compose\.nginx\.yml up -d --force-recreate --no-deps nginx/);
  assert.doesNotMatch(nginxDevScript, /docker (?:container )?(?:run|rm|stop|kill)\b|--remove-orphans/);
});
