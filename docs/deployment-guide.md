# Deployment Guide

English branch. Russian branch: [deployment-guide.ru.md](deployment-guide.ru.md).

## 1. Prerequisites

- CMDBuild is reachable, locally `http://127.0.0.1:8090/cmdbuild`.
- `cmdbdynamicpages` backend/proxy runs on `http://127.0.0.1:8093`.
- Redis is reachable at `redis://127.0.0.1:6379/0`; production Redis must require a password.
- The project-only nginx front is available at `http://localhost:8088`; it exposes only `/cmdbuild/*` and `/health/*`.
- First technical schema creation requires a CMDBuild role with `admin_classes_modify` and access to the metadata/classes API.
- Designer access is access to the project's technical schema: a user who can edit technical classes can create and change runtime endpoint templates.

## 2. Backend/proxy

Local run:

```bash
npm run proxy:dev
```

Do not change the port: project URLs and checks expect `8093`.

Minimum production env:

```text
PROXY_HOST=127.0.0.1
PROXY_PORT=8093
CMDP_PUBLIC_ORIGIN=https://cmdb.example.local
CMDP_NGINX_PUBLIC_HOST=cmdb.example.local
CMDP_NGINX_PUBLIC_PROTO=https
CMDBUILD_ORIGIN=http://127.0.0.1:8090
CMDBDYNAMIC_REDIS_URL=rediss://redis.example.local:6380/0
CMDP_TLS_CA_FILE=
CMDP_TLS_CA_FILE_HOST=
CMDBDYNAMIC_REDIS_PASSWORD_FILE=/run/secrets/cmdbdynamicpages_redis_password
CMDBDYNAMIC_REDIS_REQUIRED=true
CMDBDYNAMIC_HEALTH_REDIS_REQUIRED=true
CMDBDYNAMICPAGES_CSRF_SECRET=<stable external secret>
CMDP_LOG_TARGET=stdout
CMDP_LOG_FORMAT=json
CMDP_DIAGNOSTIC_MODE=off
```

Shared report source caching is optional and disabled by default. Use the `CMDBDYNAMIC_SHARED_REPORT_SOURCE_*` settings in `.env.example` only after verifying the [source visibility requirements](runbook.md#report-source-reads).

The repository includes a backend `Dockerfile` for container deployment. The image runs as the `node` user, listens on `8093`, and uses `/health/live` only as the container liveness healthcheck. Structured logs always go to stdout/stderr; the platform collector, agent, or sidecar owns their onward delivery. `docker compose ... logs` proves only local output; verify the external route with `scripts/verify-platform-log-route.sh` and a platform-owned collector query. The base Compose file does not configure a Docker logging driver or a syslog topology.

For direct application-to-syslog delivery, set `CMDP_SYSLOG_HOST` and run the explicit overlay:

```bash
docker compose --env-file .env -f docker-compose.runtime.yml -f docker-compose.syslog.yml up -d
```

The overlay sets `CMDP_LOG_TARGET=stdout,syslog` and requires `CMDP_SYSLOG_HOST`; port, protocol, and facility remain configurable through `CMDP_SYSLOG_PORT`, `CMDP_SYSLOG_PROTOCOL`, and `CMDP_SYSLOG_FACILITY`.
Production startup fails closed when `CMDBDYNAMICPAGES_CSRF_SECRET` or `CMDP_PUBLIC_ORIGIN` is missing. `CMDP_PUBLIC_ORIGIN` is the public browser origin; `CMDBUILD_ORIGIN` is the internal backend upstream and they may differ. `CMDP_NGINX_PUBLIC_HOST` and `CMDP_NGINX_PUBLIC_PROTO` must match the host[:port] and protocol of `CMDP_PUBLIC_ORIGIN`; bundled nginx uses these configured values instead of request-supplied forwarding headers. Enable `CMDP_DIAGNOSTIC_MODE=Verbose` only temporarily during incident diagnostics.
Admin-facing container handoff is documented in [CONTAINER_DEPLOYMENT_ADMIN_GUIDE.md](CONTAINER_DEPLOYMENT_ADMIN_GUIDE.md).

If the platform can pass the Redis secret only as a string, these variants are supported:

```text
CMDBDYNAMIC_REDIS_PASSWORD=<secret>
CMDBDYNAMIC_REDIS_URL=redis://:password@redis-host:6379/0
```

In every case the value must come from deployment secret/env, not from git. Precedence is `CMDBDYNAMIC_REDIS_PASSWORD_FILE`, then `CMDBDYNAMIC_REDIS_PASSWORD`, then the password embedded in `CMDBDYNAMIC_REDIS_URL`.

### Report row limits

In **Runtime settings** an administrator sets a pagination threshold (2,000 rows), maximum cards per selection (10,000) and execution time (60 seconds) for each root. They apply on the next run without restarting or editing templates. The threshold counts output rows, not scanned cards. Set page size in **Visualization** (1–100, default 50). See the [runbook](runbook.md#large-table).

`CMDP_EXECUTION_MAX_ROWS_ABSOLUTE`, `CMDP_LARGE_TABLE_MAX_ROWS` and `CMDP_DRAFT_PREVIEW_TIMEOUT_MS` (milliseconds) seed those settings. The threshold can equal but cannot exceed the effective result budget.

| Safeguard | Deployment variable | Default and maximum |
| --- | --- | ---: |
| Cards scanned per selection | `CMDP_REPORT_SCAN_CAP` | 100,000 |
| Result rows | `CMDP_REPORT_RESULT_CAP` | 50,000 |
| REST reads | `CMDP_REPORT_REST_CAP` | 10,000 |
| Relations per card | `CMDP_REPORT_RELATIONS_CAP` | 50,000 |
| Classes or domains per catalog | `CMDP_REPORT_CATALOG_CAP` | 50,000 |
| Traversal depth | `CMDP_REPORT_TRAVERSAL_CAP` | 5 |

Use positive integers to lower these safeguards. Recreate the backend after changing deployment variables. When `CMDP_REPORT_SCAN_CAP` is absent, the previous `CMDP_EXECUTION_MAX_SELECTION_SCAN_ROWS_ABSOLUTE` still applies if set. Assistant context bytes, D2 rendering limits, proxy timeouts and the 5,000,000 match-rule check budget are separate.

### Model catalog

`CMDP_REPORT_CATALOG_CAP` is the shared technical ceiling for paginated catalog reads by reports, Designer and Assistant. It applies separately to classes and domains. It does not change timeouts.

`CMDP_CATALOG_CACHE_TTL_SEC=900` caches complete class and domain metadata in Redis for 15 minutes. Set `0` to disable this cache. Designer and Assistant can reuse an entry only for the same root and current CMDBuild session, never across sessions, even for the same user. Without Redis the backend reads CMDBuild directly. This TTL is independent of report results and Assistant checkpoints.

`assistant.mcp` keeps `enabled`, `allowedTools`, `maxContextBytes` (default `12000`) and `timeoutMs` (default `10000`). Old cards remain readable. The backend ignores `maxClasses`, `maxDomains`, `maxRelationDomains` and `maxCandidateClasses` and removes them on a full or `scope=assistant` settings save. Other scopes do not rewrite MCP settings.

External MCP JSON-RPC callers can still pass `maxClasses` and `maxDomains` to `cmdbuild_model_summary`, and `maxDomains` to `cmdbuild_relation_hints`. These arguments limit output only. Their ceilings (`CMDP_ASSISTANT_MCP_MAX_CLASSES_ABSOLUTE` and `CMDP_ASSISTANT_MCP_MAX_DOMAINS_ABSOLUTE`, both `5000` by default) do not narrow the source catalog or the cache.

## 3. Redis

For dev:

```bash
docker compose -f docker-compose.nginx.yml up -d redis
```

Production Redis must be password-protected and should use `rediss://`. `CMDP_TLS_CA_FILE_HOST` and `CMDP_TLS_CA_FILE=/run/certs/cmdbdynamicpages-ca.pem` configure one read-only private-CA PEM bundle for Redis, CMDBuild, and LiteLLM; set both only when system trust does not cover the internal PKI. Prefer `CMDBDYNAMIC_REDIS_PASSWORD_FILE`; if string delivery is used, set `CMDBDYNAMIC_REDIS_PASSWORD` or a password inside `CMDBDYNAMIC_REDIS_URL` only through platform secret/env. Plaintext `redis://` remains supported for local and existing deployments, but production emits the `redis_plaintext_transport` runtime warning. Do not store secrets or CA material in git or in the repository compose file.

LiteLLM Assistant is optional. Leave `LITELLM_API_KEY_FILE_HOST` empty when Assistant is unused so compose mounts `/dev/null`. When enabled, the host path must exist before `docker compose up` and must be a readable regular file; otherwise Docker may create a directory in place of the secret file. Verify without printing the key:

```bash
test -f "$LITELLM_API_KEY_FILE_HOST" && test -r "$LITELLM_API_KEY_FILE_HOST"
docker compose -f docker-compose.runtime.yml exec cmdbdynamicpages sh -c 'test -f /run/secrets/cmdbdynamicpages_litellm_api_key && test -r /run/secrets/cmdbdynamicpages_litellm_api_key'
```

## 4. Register the custom page

Build the zip:

```bash
npm run build:zip
```

Upload `dist/cmdbdynamicpages-custompage.zip` to CMDBuild custom pages with:

```text
name: CmdbDynamicPages
description: CMDB Dynamic Pages
alias: widget.cmdb-dynamic-pages
componentId: view.custompages.CmdbDynamicPages.CmdbDynamicPages
active: true
```

Launcher check URL:

```text
http://127.0.0.1:8093/cmdbuild/ui/?cmdpMode=designer#custompages/CmdbDynamicPages
```

Direct Designer URL:

```text
http://127.0.0.1:8093/cmdbuild/dynamicpages/ui/designer
```

## 5. Create the technical schema

1. Log in to CMDBuild through proxy `8093` with an administrator role that has `admin_classes_modify`.
2. Open Designer.
3. Go to `Schema and settings` -> `Schema`.
4. Set:
   - technical root, for example `Cst_QueryTool`;
   - root description;
   - parent superclass under which the root class will be created.
5. Click `Check schema`.
6. Make sure there are no conflicts.
7. Confirm non-destructive bootstrap.
8. Click `Create missing schema`.

Bootstrap creates only missing classes and attributes. It does not delete, move, or change the type of existing CMDBuild objects.

The bootstrap administrator must be allowed to modify the CMDBuild class model: create classes under the selected parent superclass, create attributes, read metadata classes/attributes, and inspect the existing schema. After bootstrap, normal template editors do not need this administrative role.

## 5.1 Verify schema deployment

`npm run e2e` is a state-changing deployment gate for the configured technical schema. With an administrative CMDBuild session it calls `POST /cmdbuild/custom-api/schema/bootstrap`, then verifies the same schema with `GET /cmdbuild/custom-api/schema`.

Set the deployment schema explicitly when it does not use the default root and parent:

```bash
CMDBDYNAMIC_ROOT=Acme_QueryTool \
CMDBDYNAMIC_SCHEMA_PARENT=Acme_TechnicalRoot \
CMDBDYNAMIC_SCHEMA_DESCRIPTION='ACME dynamic pages' \
CMDBUILD_USERNAME='<admin-user>' \
CMDBUILD_PASSWORD='<admin-password>' \
npm run e2e
```

The check is non-destructive: it creates only missing classes and attributes. A failed bootstrap reports the first failed CMDBuild operation in the API response and structured backend log `schema.bootstrap_failed`.

For a deliberately read-only role use `CMDBDYNAMIC_EXPECT_READONLY=1`; this mode does not call bootstrap and checks the schema without modifying it.

### Assistant Token Budget And Capture Policy

Set `Cst_QueryToolConfig.RuntimeConfigJson.assistant.llm.maxTokens` per root
(default `16384`). Every Assistant LiteLLM request sends the effective value as
`max_tokens`, bounded by deployment env `CMDP_ASSISTANT_LLM_MAX_TOKENS_ABSOLUTE`
(default `131072`), passed through runtime Compose. Env changes require backend recreation.
Provider context/output limits, byte budgets and timeout still apply.
The old `CMDP_ASSISTANT_MAX_TOKENS` configuration is not supported.

`assistant.diagnostics` stores policy only: `captureDurationSec=900` (max `3600`),
`retentionSec=86400` (max `604800`), `maxBodyBytes=8388608`, `maxTraceBytes=33554432`,
`maxStoredBytes=268435456`. Actual `Off|Basic|Verbose` capture defaults to `Off` and
is activated temporarily through admin API in Redis per root for all its users.
Policy saves and restarts never enable or renew capture. Protect Redis and exports;
redaction precedes writes and bodies never go to stdout. This does not replace the
required operational log sink. See [Assistant capture](runbook.md#assistant-capture).

## 6. CMDBuild permissions

Template editors need read/create/update on the technical classes:

```text
<Root>QueryTemplate
<Root>QueryTemplateVersion
<Root>QueryToolConfig
```

This is the primary Designer access control. If a user can open Designer and write `QueryTemplate`/`QueryToolConfig`, that user can change runtime endpoint behavior. Grant editor access through the same CMDBuild permission process used for the technical classes.

Runtime users need:

```text
read on <Root>QueryTemplate
read on <Root>QueryTemplateVersion
read on custom page CmdbDynamicPages
```

Business data is always read using the current CMDBuild user's permissions.

The optional LiteLLM assistant does not participate in runtime page rendering. Enable it only for Designer draft generation with `Cst_QueryToolConfig.RuntimeConfigJson.assistant.llm.enabled`, `LITELLM_BASE_URL`, `CMDP_LITELLM_ALLOWED_BASE_URLS`, `LITELLM_MODEL`, and `LITELLM_API_KEY_FILE` or `LITELLM_API_KEY`. Keep the API key outside git and route it through the deployment secret mechanism. RuntimeConfig base URLs outside the server-side allowlist are rejected before the API key is used. `CMDP_ASSISTANT_ENABLED` is deprecated and no longer gates assistant calls. Assistant MCP settings are stored in `Cst_QueryToolConfig.RuntimeConfigJson.assistant.mcp`; `assistant.mcp.timeoutMs` (1000-60000 ms) bounds the complete MCP-context collection phase and one LiteLLM attempt. On a context deadline, the backend returns partial context with an explicit warning and stops starting new MCP reads. D2 interpretation allows up to two attempts. D2 mapping runs resumable `roles` and `topology` stages with one LiteLLM call per HTTP request; the browser automatically retries a recoverable stage once using the same session-bound TTL checkpoint. After `roles` succeeds, its validated output is reused by `topology`, so retrying connections does not query roles again. The browser timeout covers one LiteLLM attempt plus transport grace and stays below the default nginx custom API timeout. Browser cancellation aborts the active LiteLLM request and releases its execution slot. `CMDP_ASSISTANT_TIMEOUT_MS` is unsupported. `/cmdbuild/custom-api/mcp` is read-only, current-user scoped, and should stay unavailable to unauthenticated callers through the normal CMDBuild cookie boundary.

Despite its MCP name, `assistant.mcp.timeoutMs` also limits the LiteLLM request; it is not an MCP-only timeout. A local deadline/abort and an upstream HTTP `504` have different causes: identify the failed stage and timeout owner from safe diagnostics, not HTTP status alone. A recoverable D2 mapping retry reuses the same valid checkpoint and completed `roles` output; an expired/invalid checkpoint requires fresh mapping. Do not automatically increase timeout or catalog limits on retry.

Class recognition uses the class technical metadata `name`, not a card's `Code`, and exact original `description` or translated `_description_translation` before partial descriptions. Missing from a bounded catalog does not mean absent from CMDBuild: an explicit technical identifier requires an addressed metadata lookup under the same permissions, allowlist, and remaining budgets. Report incomplete context or denied access instead of silently choosing another class. See [Assistant metadata](cmdbuild-assistant-metadata-guide.ru.md).

See [LiteLLM/provider setup](CONTAINER_DEPLOYMENT_ADMIN_GUIDE.md#llm-connection-setup) for setup with vLLM, OpenAI, an OpenAI-compatible API, or Ollama, the different API keys, enabling the assistant in Runtime settings, and troubleshooting.

Set `CMDP_ASSISTANT_LLM_MAX_REQUEST_BYTES_ABSOLUTE=2097152` and `CMDP_ASSISTANT_LLM_MAX_RESPONSE_BYTES_ABSOLUTE=4194304` as the deployment ceilings. `Cst_QueryToolConfig.RuntimeConfigJson.assistant.llm.maxRequestBytes` (default `524288`) and `assistant.llm.maxResponseBytes` (default `1048576`) may select lower per-config limits but are clamped to those absolute caps. Authoring literals from Assistant prompts, filters, D2 Notes, templates, and mapping rules may be sent to LiteLLM. Runtime rows, resolved parameter values, CMDBuild cards, and raw D2 source are not sent automatically; they are included only when a user explicitly places them in authoring text.

## 7. Nginx same-origin front

Local run:

```bash
npm run nginx:dev
```

Key routes:

```text
http://localhost:8088/cmdbuild/ -> http://127.0.0.1:8093/cmdbuild/
http://localhost:8088/health/  -> http://127.0.0.1:8093/health/
http://localhost:8088/         -> 404
```

This nginx instance exposes only routes owned by `cmdbdynamicpages`. External portals are deployed and proxied independently.

With an external TLS reverse proxy, the browser must open CMDBuild UI, the custom page, and `/cmdbuild/custom-api/*` through one `CMDP_PUBLIC_ORIGIN`, for example `https://custom.example.local`. Set `CMDP_NGINX_PUBLIC_HOST=custom.example.local` and `CMDP_NGINX_PUBLIC_PROTO=https`; bundled nginx forwards those configured values and does not trust client-supplied `Host` or forwarding headers. An internal `CMDBUILD_ORIGIN`, for example `https://vr2.internal.example`, is never user-facing. Confirm that `/cmdbuild/ui/config.js`, redirects, and the CMDBuild session cookie use the public hostname rather than the internal upstream.

## 8. Post-deployment checks

```bash
npm run ci
npm run container:check
npm test
npm run test:api
npm run test:nginx
```

With a valid CMDBuild cookie:

```bash
npm run e2e
```

Health endpoints:

```text
http://127.0.0.1:8093/health/live
http://127.0.0.1:8093/health/ready
http://127.0.0.1:8093/health/redis
http://127.0.0.1:8093/metrics
```

`/health/live` is liveness only: it proves that the Node process answers HTTP and is used by the Docker healthcheck. `/health/ready` is readiness: in production it must see Redis and the CMDBuild upstream before rollout or traffic routing. `/metrics` returns aggregate Prometheus counters/gauges and must not be used as a readiness gate.

## 9. Production notes

### Template transfer acceptance

- Serve backend and embedded editor from the same updated build. Transfer uses the existing same-origin JSON/CSRF request pipeline and CMDBuild session; it needs no separate service, port, LLM key, or database migration.
- Export/prepare share Save's `TEMPLATE_REQUEST_MAX_BYTES` body budget, configured by `CMDP_TEMPLATE_REQUEST_MAX_BYTES`, and the existing structural collection limits. Preserve the corresponding reverse-proxy body limit; oversized inputs return HTTP 413.
- HTTP structural budgets are `CMDP_INPUT_MAX_COLLECTION_ITEMS` (default 5000, absolute 50000) and `CMDP_INPUT_MAX_TOTAL_ITEMS` (default 50000, absolute 500000), not global caps enforced by the pure transfer module. Target catalog checks use destination runtime `executionLimits`: catalog and REST allowances are calculated by the server. Review the effective `checks.summary.limits` and any budget-exhaustion issue; the backend does not expand those budgets or invoke LLM.
- Target environments must have the same CMDBuild model and appropriate template permissions: source read for export, create for new, and target update/read for replacement. Model differences are review findings, not automatic schema migration.
- Verify export of an unsaved description, schemas, Diagram edit, D2 source and Assistant prompt. Download must not create/update a template or version.
- Check Diagram -> list -> export, all four default sources, and an override of a shadowed ID: unconfirmed active dependencies must not get `executionReady:true`. For DSL without visual models, verify the terminal field of a nested reference/domain path. Editing an Assistant prompt during a request must not leave preparation disabled after the request finishes.
- Import the file with new/replace, review issues and explicit ID/URL overrides, acknowledge required references, cancel once, then confirm staging. CMDBuild must remain unchanged until ordinary Save. A ready new template defaults to active; an incomplete one stays inactive. Replace preserves target identity/activity/history and rejects a stale baseline hash.
- A `needsAttention` package with incomplete/unsigned mapping remains editable and saveable as incomplete. Verify that execution readiness is not implied and no LLM or publish request occurs during transfer.
- Focused browser regression: `node tests/ui/template-transfer.test.mjs` (Playwright and system Chrome, or `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`). This uses mocked API responses; a real deployment still needs the authenticated end-to-end checks above. User workflow and request examples: [README](../README.md#export--import); [OpenAPI](../aa/openapi.yaml).

- Do not enable a generic REST proxy.
- Do not log `cookie`, `authorization`, `CMDBuild-Authorization`, CSRF tokens, or Redis password.
- Keep `CMDP_DIAGNOSTIC_MODE=off` by default; use `Basic` or temporary `Verbose` diagnostics only through deployment configuration.
- State-changing API calls must pass same-origin + CSRF checks and send `Content-Type: application/json` when they carry a JSON body.
- Keep `CMDP_PROXY_ALLOWLIST_STRICT=true` unless a controlled deployment explicitly needs to proxy additional CMDBuild paths.
- Apply reverse-proxy rate limiting equivalent to the bundled nginx `limit_req` rules for `/cmdbuild/custom-api/`, `/cmdbuild/dynamicpages/`, and general `/cmdbuild/` traffic.
- Set `CMDBDYNAMICPAGES_CSRF_SECRET` from an external stable secret; the random fallback is for local/dev only.
- Set `CMDBDYNAMIC_REDIS_REQUIRED=true` for production scale-out or when static snapshots are part of the service contract.
- Redis RDB snapshot is required for static snapshot pages.
- If a static snapshot is absent in Redis, runtime returns `Страница отсутствует для загрузки`; an administrator must republish the snapshot.
