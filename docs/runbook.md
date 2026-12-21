# cmdbdynamicpages Runbook

## Purpose

Use this runbook for production deployment checks, rollback, diagnostics, and common incident triage. Do not place live cookies, Redis passwords, CMDBuild tokens, or raw secret values in tickets, logs, docs, or test fixtures.

## Deployment Checks

Before deploy:

```bash
npm run ci
```

Runtime package check:

```bash
npm run build:zip
unzip -t dist/cmdbdynamicpages-custompage.zip
```

Required production configuration:

```text
NODE_ENV=production
CMDP_PUBLIC_ORIGIN=https://custom.example.local
CMDP_NGINX_PUBLIC_HOST=custom.example.local
CMDP_NGINX_PUBLIC_PROTO=https
CMDBDYNAMIC_REDIS_URL=rediss://redis.example.local:6380/0
CMDP_TLS_CA_FILE=
CMDP_TLS_CA_FILE_HOST=
CMDBDYNAMICPAGES_CSRF_SECRET=<external stable secret>
CMDBDYNAMIC_REDIS_REQUIRED=true
CMDBDYNAMIC_REDIS_PASSWORD_FILE=/run/secrets/cmdbdynamicpages_redis_password
CMDP_LOG_TARGET=stdout
CMDP_DIAGNOSTIC_MODE=off
```

Post-deploy checks:

```text
GET /health/live
GET /health/redis
GET /health/ready
GET /metrics
GET /cmdbuild/custom-api/logging/status
```

Expected result: `/health/live` is `200`; `/health/ready` is `200` only when Redis and CMDBuild upstream are reachable; `/metrics` returns Prometheus text without cookies, tokens, user names, runtime rows, or raw CMDBuild payloads.

`docker compose ... logs` proves local stdout only. Verify the platform-managed route with a platform-owned collector query that exits `0` only when it finds the emitted probe ID:

```bash
bash scripts/verify-platform-log-route.sh https://custom.example.local/health/live -- \
  sh -c 'platform-log-query --contains "$CMDP_LOG_PROBE_ID"'
```

For direct syslog only, set `CMDP_SYSLOG_HOST` and start with `-f docker-compose.syslog.yml`; that overlay sets `CMDP_LOG_TARGET=stdout,syslog` and requires the syslog endpoint.

## Public Origin Behind Reverse Proxy

`CMDP_PUBLIC_ORIGIN` is the single browser-facing origin for CMDBuild UI, the custom page, and `/cmdbuild/custom-api/*`. Production requires a bare `http(s)` origin such as `https://custom.example.local`, with no path, query, fragment, or credentials.

`CMDBUILD_ORIGIN` is an internal upstream URL reachable only by the backend, for example `https://vr2.internal.example`. It may differ from `CMDP_PUBLIC_ORIGIN`, but it must not appear in browser URLs, `Origin`, `Referer`, redirect `Location`, or cookie domain values.

Use `rediss://` for production Redis. Set `CMDP_TLS_CA_FILE_HOST` together with `CMDP_TLS_CA_FILE=/run/certs/cmdbdynamicpages-ca.pem` when CMDBuild, Redis, or LiteLLM needs a private-CA PEM bundle; compose mounts it read-only and Node uses it for HTTPS trust. Plaintext `redis://` remains supported for local and existing deployments but reports `redis_plaintext_transport` at production runtime.

Set `CMDP_NGINX_PUBLIC_HOST` to the `host[:port]` of `CMDP_PUBLIC_ORIGIN` and `CMDP_NGINX_PUBLIC_PROTO` to its protocol. Bundled nginx forwards only those configured values, not client-supplied `Host`, `X-Forwarded-Host`, or `X-Forwarded-Proto`. Publish only the public hostname to users; firewall or ingress rules must close direct user access to the backend, bundled nginx, and internal CMDBuild upstream. Browser JavaScript uses relative `/cmdbuild/...` URLs and never calls `PROXY_PORT` or `CMDBUILD_ORIGIN` directly.

After deployment, verify through the public hostname:

```text
GET https://custom.example.local/cmdbuild/ui/config.js
GET https://custom.example.local/cmdbuild/custom-api/logging/status
```

`config.js`, redirects, and the CMDBuild session cookie must remain on `custom.example.local`; `vr2.internal.example` must not be visible in browser traffic.

## Rollback

Rollback order:

1. Restore the previous backend image or process bundle.
2. Restore the previous CMDBuild custom page ZIP if launcher behavior changed.
3. Keep Redis data unless the incident is specifically caused by corrupt static snapshots or cache entries.
4. Re-run `/health/live`, `/health/ready`, and one known runtime URL.

No destructive CMDBuild schema rollback is expected for ordinary runtime releases. Schema bootstrap is non-destructive and must not delete or move existing CMDBuild classes.

## Diagnostics

Use `CMDP_DIAGNOSTIC_MODE=Basic` for safe incident diagnostics. Use `Verbose` only temporarily and only when sanitized request/upstream details are needed.

### Assistant Capture

Assistant capture is independent of `CMDP_DIAGNOSTIC_MODE`: `Off` by default,
`Basic` for metadata, `Verbose` for bounded redacted request/response bodies too.
Deterministic Apply is metadata-only in both modes: Verbose adds counts, not
the draft, prompts, filter values, parameters or raw errors. If Apply was
captured under Verbose before this change, stop capture and clear retained
traces for the affected root to remove its stored copies. Clearing applies to
all traces for that root; handle any previously downloaded exports separately.
Redis-backed capture applies to **all users of the selected technical root**.
Treat traces/exports as sensitive even after redaction; do not publish raw exports.

In Designer, open **Diagnostics → Diagnostic capture**. Use **Save capture
settings** to save the policy without starting capture. To start capture, select Verbose,
apply the mode and confirm capture. After reproducing the issue, expand Assistant
requests and responses below the result, or search by Request ID in Diagnostics.
Bodies load only when a span opens; copy and JSON export are available. Each HTTP
stage has its own trace: resumable operations can record MCP context and LLM generation
separately. An interrupted response retains its already-read prefix with a partial
marker; diagnostic storage does not replace the original error.

### Opening a Report by URL

Enable capture on the correct root before opening the link. Search Diagnostics
for the **Report opening ID** in the dynamic report's Refresh tooltip. For a
verified session, correlate `report-open.shell` (Viewer HTML), `report-open.run`
and any `report-open.options`, `report-open.dependents` and `report-open.rows`
stages within 10 minutes of opening, in the same capture and session. Use
`reportOpenId` and `report.open` in backend logs. A successful HTML response
does not prove that rows loaded. Manual refresh has a separate ID.

#### Returning to a discarded tab

Switching tabs does not run a report. If the browser discarded the document and
reports `document.wasDiscarded === true` in the Viewer itself (including embeds),
Viewer reopens the report normally and restores its controls. F5 and new opens
start from the default view. Access checks, caching and `noCache=1` still apply;
a cache miss can rerun the report. Public reports read the current published
snapshot. Viewer never replays manual refresh, publication or CSV downloads.

Tab `sessionStorage` holds search and filter values, sort, selection key, Summary
or Rows mode, page position, scroll, diagram zoom and CMDB model view settings
(inheritance, class tree and domain groups), not rows, SVGs or session IDs.
Select an unavailable object again. Changed parameters or access context,
missing state or blocked storage start from the default view.

Viewer consumes the previous state at startup, so a failed F5 cannot leave old
filters for the next discard. The Viewer `/run` response includes an opaque
`X-CMDP-Viewer-Context` fingerprint of the inputs and access context. This also
works where Web Crypto is unavailable.

If a page, selection lookup or dependent request fails, affected blocks show an
error. Independent blocks remain usable. Viewer does not automatically load
all rows without the requested filters. **Retry** reopens the report with the
saved filters and current settings of the other blocks. Use F5 to reset them.
A denial or a change in access during loading clears the entire result.

With capture enabled for a verified session, look for `openReason=discard` in
`report-open.run` and a `report-open.browser` receipt under the same opening ID.
Outcomes are `restored`, `partial` (some controls skipped), `skipped` (default
view) or `failed` (open error). Reasons include `selection` (key unavailable),
`page` (position adjusted) and `storage` (storage unavailable). No entered values
are included in the receipt. Public snapshot views do not send receipts.

Partial restoration is distinct from a truncated diagnostic record. The
details show the number of restored blocks and the reasons for skipped state.
Each automatic `/run` attempt after discard has its own
`X-CMDP-Report-Request-ID`, even when `X-Request-ID` is reused. The browser
receipt refers to the final attempt. Search by opening ID to see all attempts.

- `route=session`: the server received the cookie and checks the session.
  Dynamic reports need no static publication. An empty selection is not a missing snapshot.
- `route=snapshot`: the public snapshot exists. An explicit current snapshot
  link (`#cmdp-current-snapshot`) never falls through to dynamic execution.
- `route=anonymous`: the HTML request lacked the cookie. On a snapshot miss Viewer
  checks the session via the API. With an API-only cookie there is no verified
  shell trace; use individual request IDs for failures and `reportOpenId` in logs.
  If no session exists, sign in at the same CMDBuild origin and check cookie
  scope for both paths. Never include cookie values in diagnostics.

When a proxy supplies a nonstandard `X-Request-ID`, the response and HTTP log
retain it as `requestId`. For capture lookup use the UUID from the response
header `X-CMDP-Report-Request-ID` (the `reportRequestId` field of the same HTTP
event). If that header is absent, use `X-Request-ID`.

Add `noCache=1` to a dynamic link to bypass caching on the run and page reads
without clearing stored results or changing permissions. **Refresh** on this link
reads fresh data only for the current view (`status=refresh`, `resultStatus=bypass`).
To refresh the shared cache, open the link without `noCache=1` and select **Refresh**.
For `unsupported_plan`,
inspect `classAccess.accessIssue`: `unproven_identity` means the relationship
step could not establish that the class and ID refer to one source card.
Check that step's input and column pair. Clearing the cache will not fix this.
On a result hit the original sources need not be read.

### Report Refresh Capture

Enable Basic or Verbose capture on the report's technical root, then reproduce a
dynamic, personal snapshot or shared snapshot refresh. Search for the **Refresh ID**
shown by the viewer in the same panel. The server stages and the browser's
confirmation are separate records. A successful server execution alone does not
mean new data was displayed. If the browser confirmation did not arrive, no
display outcome is assumed. If no request reached the application, use the
gateway logs; a trace cannot be guaranteed.

Report traces store HTTP status, stage and normalized outcomes in both modes;
Verbose adds allowlisted limit and storage evidence. They never store report rows,
parameter values or HTTP bodies. A stage's HTTP request ID correlates with the
backend log. Opening a report, reading the current snapshot and publishing from
Designer do not start a refresh trace.

Trace writes are asynchronous: `diagnostics.assistantTrace.storageStatus` is `pending`, `stored`,
`discarded` (lifecycle/quota rejection), or `unavailable` (storage/control failure).
A reference is not proof of persistence. On expansion, UI retries a known `pending`
reference for at most 5 seconds; it does not poll arbitrary missing traces.

1. Check `rolePrivileges.admin_classes_modify=true` in the current session and explicit `data._can_read=true` in the response to `GET /cmdbuild/services/rest/v3/classes/Cst_QueryToolConfig` (substitute your root's configuration class). Reading the card alone is insufficient. Saving the policy also requires permission to create a new configuration card or update the existing one.
2. Read `GET /cmdbuild/custom-api/assistant/diagnostics/status?root=<Root>`.
   Activate `POST .../diagnostics/capture?root=<Root>` with JSON
   `{"mode":"Verbose","durationSec":900,"confirmed":true}` and normal same-origin CSRF protection.
   Use `Basic` for metadata-only capture; `DELETE .../diagnostics/capture` stops capture.
3. Reproduce one intended Assistant operation. Read `GET .../diagnostics/traces`
   with `root` and optional `requestId`, `templateCode`, `limit`. Read a trace via
   `GET .../diagnostics/traces/<id>` (metadata only, no bodies), a span via
   `GET .../diagnostics/traces/<id>/spans/<spanId>`, or JSON via
   `GET .../diagnostics/traces/<id>/export`. Pass `root` on every request.
4. Compare effective `max_tokens`, `finish_reason`, detailed token usage and provider
   response. Verbose retains invalid JSON text after redaction; a parse failure
   does not mean no text was returned. Check truncation/omission markers first.
5. Stop capture explicitly; `DELETE .../diagnostics/traces?root=<Root>` clears retained
   traces and invalidates pending/in-flight trace writes through a storage epoch.
   All mutations require CSRF. Stop does not clear traces and permits already
   Redis-admitted traces to finish; it rejects new admission. Clear does not stop capture.

All endpoints are admin-only with `Cache-Control: no-store`. Redaction happens before
Redis writes. Bodies never go to stdout/stderr or external log sinks; operational
metadata uses the main structured logging pipeline. Redis failure must not change
the underlying Assistant result; no in-memory storage fallback is provided.
Capture control is polled from Redis in the background every 1 second; memory caches
control metadata only, not a payload storage fallback. Missing/unavailable control
or control older than 2 seconds skips tracing with a warning, without waiting for
Redis on the Assistant path. Trace begin/update are atomic; updates use `XX` with
the original expiry and epoch checks. Expired, evicted or cleared traces cannot be resurrected.
Redaction covers credentials in malformed JSON too; do not rely on old history being safe.

Saved `assistant.diagnostics` policy: `captureDurationSec=900` (max `3600`),
`retentionSec=86400` (max `604800`), `maxBodyBytes=8388608`, `maxTraceBytes=33554432`,
`maxStoredBytes=268435456`. Byte quotas bound each body, each trace and total retained
trace storage per root. Old traces may be evicted; oversized detail may be omitted.
Capture expires automatically. Backend restart and policy saves do not enable capture
or extend its deadline or existing trace retention. RuntimeConfig stores no active mode.
Diagnostics deployment ceilings are listed in the [admin guide](CONTAINER_DEPLOYMENT_ADMIN_GUIDE.md#budget-генерации-и-временный-capture).
Capture byte quotas do not increase the LLM request/response byte limits.

**Assistant still times out after 60 seconds.** Check the phase and effective
`assistant.mcp.timeoutMs` in diagnostics. A saved 60 seconds in **Assistant settings**
and an explicit `CMDP_ASSISTANT_MCP_TIMEOUT_MS_ABSOLUTE=60000` in the backend
environment are independent. The new default ceiling does not change either one.
For an upstream `504`, check the external proxy's timeout for the whole POST and
LiteLLM's timeout per call. See [Assistant timeouts](deployment-guide.md#assistant-timeouts).

`assistant.llm.maxTokens` defaults to `16384`; every Assistant LiteLLM request sends
its effective value as `max_tokens`, bounded by deployment ceiling
`CMDP_ASSISTANT_LLM_MAX_TOKENS_ABSOLUTE=131072`. Recreate the backend after env changes.

`GET`/`PUT /cmdbuild/custom-api/config` preserve requested RAW `assistant.llm.maxTokens`
and numeric `assistant.diagnostics` policy values; execution uses effective caps.
Responses expose `diagnostics.limits` (`requested`, `effectiveLimit`, `clampedBy`),
`warnings`, and `effectiveAssistantDiagnostics`. Invalid numbers (including numeric
strings, zero, negative, fractional or unsafe integers) return HTTP `422`, code
`runtime_config_invalid`, before any CMDBuild write. Correct the request; do not
replace the saved RAW value with an effective ceiling to hide a warning.

#### Response Format And Lost Task Instructions

Runtime setting `assistant.llm.responseFormat` accepts `json_object` (default,
sends `response_format: {"type":"json_object"}`) or `prompt` (JSON instructions
without that parameter). The operator selects `prompt` when the provider lacks
JSON mode. There is no automatic downgrade. Both modes retain deterministic
proposal validation before any explicit apply action.

- `assistant_invalid_json`: text or malformed JSON from the provider; a manual
  retry can reuse the valid MCP checkpoint, without an automatic provider retry.
- `assistant_empty_response`: no assistant content was returned.
- `assistant_output_truncated`: `finish_reason=length`; the proposal is rejected.
- `assistant_response_format_unsupported`: explicit provider rejection; fix the
  format setting or provider configuration instead of increasing timeouts.

Compare provider HTTP status, BFF status and `finish_reason` in the trace. If a
catalog summary replaces the task, inspect the LiteLLM-to-model request for all
system messages, the final task, the effective context window, chat template and
input truncation policy. Compare short and full tasks on the same route. A token
count near 16K alone does not prove truncation. The BFF trace proves what was sent
to LiteLLM, not what the model received. Keep Verbose temporary and redact traces
before sharing them.

#### Security Rollout

The user approved deleting **all existing diagnostic history**, across roots but
only inside this project's diagnostics namespace. Stop all old backend writers,
run the reviewed offline purge CLI supplied by the rollout owner, verify that old
diagnostic keys are gone, then start the new backend. Do not start it before purge
completes. No public purge endpoint is planned; the root-scoped clear API is not
a replacement. Never use `FLUSHDB`/`FLUSHALL` or delete unrelated project keys.
Keep front/backend ports `8088`/`8093`; templates, prompts and business data are
unchanged. Legacy diagnostic history is not supported. Use the exact offline
commands in [Security Purge](CONTAINER_DEPLOYMENT_ADMIN_GUIDE.md#assistant-diagnostics-security-purge).
The helper imports without starting HTTP, preserves epoch keys and covers old/new
history across all roots, including orphan keys and active capture control.
Before startup, repeat purge with writers still stopped and require `deletedKeys: 0`.
Root executes this during final rollout; purge has not been performed by this docs task.
Do not raise limits automatically on `finish_reason=length`: inspect model/provider
context/output limits, timeouts, response byte budget and cost before an operator change.

### Local nginx restart loop

The local ports are a contract: do not change `8088`, `8093`, `8090`, or `6379` to work around a failure. First inspect the rendered configuration and the container environment:

```bash
docker compose -f docker-compose.nginx.yml config --quiet
docker container inspect --format '{{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.service"}} {{index .Config.Labels "com.docker.compose.project.config_files"}}' cmdbdynamicpages-nginx
```

`npm run nginx:dev` creates a missing container or recreates its own with
`compose up -d --force-recreate --no-deps nginx`. The name `cmdbdynamicpages-nginx`
and the current Compose project's `nginx` service must identify the same single
container. The `project.config_files` label must contain only the absolute path
to this checkout's `docker-compose.nginx.yml`. Conflicting or missing labels
stop the launcher without deleting anything. Check the project and ask the
container owner to resolve any name conflict.

The `/etc/nginx/templates/default.conf.template` requires `CMDP_NGINX_PUBLIC_HOST`, `CMDP_NGINX_PUBLIC_PROTO`, `CMDP_NGINX_CUSTOM_API_READ_TIMEOUT`, and `CMDP_NGINX_ASSISTANT_READ_TIMEOUT`. `unknown "cmdp_nginx_public_host" variable` means nginx was not created through the supported Compose entrypoint or was created without its complete environment. Restore only nginx with `npm run nginx:dev`; it recreates that container with the same `network_mode: host` and port `8088`, without touching the backend, Redis, or CMDBuild. Then check `GET http://localhost:8088/health/live`, `GET http://localhost:8088/health/ready`, and `GET http://localhost:8088/cmdbuild/ui/`.

Useful endpoints:

```text
GET /health/ready
GET /health/redis
GET /metrics
GET /cmdbuild/custom-api/cache/status
GET /cmdbuild/custom-api/logging/status
GET /cmdbuild/custom-api/auth/permission-scope
```

Diagnostic interpretation:

- Redis unavailable: `/health/redis` returns `503`, `/health/ready` returns `503` when Redis is required, and logs include `redis.unavailable`.
- CMDBuild unavailable: `/health/ready` returns `503` with `checks.cmdbuild.ok=false`, and logs include `cmdbuild.request_error` or `cmdbuild.request_failed`.
- Template execution errors: check `cmdp_template_run_errors_total`, `template.execution_failed`, and `runtime.cache_result`.
- Cache behavior: compare `/cmdbuild/custom-api/cache/status`, runtime response `cache.status`, and `cmdp_runtime_cache_*` metrics.
- Same-origin rejection: correlate the browser response `x-request-id` with `security.same_origin_rejected`. Inspect `expectedOrigin`, `headerSource`, and `reason`; cookies and CSRF tokens are not logged. With external TLS, the expected origin must be `https://...`, never the internal CMDBuild URL.

## SLI And Alert Inputs

Candidate SLIs:

- readiness success rate from `/health/ready`;
- CMDBuild upstream latency and error rate from readiness and `cmdp_cmdbuild_rest_*`;
- Redis availability from `/health/redis` and `cmdp_redis_errors_total`;
- HTTP error rate from `cmdp_http_requests_total`;
- runtime cache hit/miss/build duration from `cmdp_runtime_cache_*`;
- template execution error rate from `cmdp_template_run_errors_total`;
- execution throttling from `cmdp_execution_throttled_total`.

Suggested alerts:

- `/health/ready` stays non-ready for two consecutive scrape intervals.
- Redis required mode is enabled and `/health/redis` returns `503`.
- CMDBuild upstream readiness fails or latency sharply increases.
- Template execution errors rise above the normal baseline.
- Execution throttling persists, indicating overloaded or looping runtime usage.

## Common Incidents

### Production startup fails with `app.config_invalid`

Check `NODE_ENV=production`, `CMDBDYNAMICPAGES_CSRF_SECRET`, and `CMDP_PUBLIC_ORIGIN`. Production requires a stable external CSRF secret and an explicit public browser origin; internal `CMDBUILD_ORIGIN` does not replace it.

### Runtime iframe shows login or no data

Check same-origin access through nginx/ingress and `?root=<technicalRoot>` in the viewer URL. Add `json=true` to inspect the result using the same selection as HTML and D2. A matching published snapshot is served without contacting CMDBuild even if the cookie is absent or expired.

- No snapshot and no session cookie: HTTP 200 with `snapshotFound=false` and `cache.status=snapshot-miss`. For a dynamic run, sign in to CMDBuild through the same origin.
- No snapshot but a cookie was sent: `401 cmdbuild_session_invalid` means re-authenticate. For `403 technical_schema_access_denied` check read grants on the selected technical schema. For `403 data_access_denied` check read grants on the business data and, for strict settings checks, the root configuration. A protected `403` does not trigger another snapshot lookup. Use the `X-Request-ID` response header to find the corresponding structured logs.

### Static snapshot is missing or unavailable

**Reload snapshot** is read-only and available without signing in. A signed-in reader who can run the template can recalculate for themselves under their own CMDBuild session. **Refresh shared snapshot** requires explicit template consent, viewer confirmation, and the same CMDBuild permission as publishing from Designer. The requester need not be the previous publisher. Permission is rechecked before the write. Other readers see the new revision when they open or reload the report. The published rows depend on the requester's data access; enable shared refresh only for data safe for public distribution.

Both modes use the parameters stored in the opened snapshot, including `ignore` mode. For a conflict, reload the snapshot before retrying. An explicit access denial or an incomplete run must leave the public snapshot unchanged. Use `X-Request-ID` to correlate `snapshot.refresh_*` structured events. A transport or storage failure may be ambiguous; reread the stored snapshot before retrying a shared update.

Check `GET /cmdbuild/custom-api/public-snapshots/<code>/run` with the same `root`, code, and parameter query as the viewer URL. Exact links use `snapshotParams`, a URL-encoded JSON array of typed name/value pairs, e.g. `[["enabled",false],["site",42]]`. Copy the URL from Designer; do not convert these values to strings. The public API returns `snapshotFound=false` when no published snapshot matches.

Version 3 keys use the resolved technical template class, Code, and a generation check. Old snapshots are not migrated: republish approved reports explicitly. Use one writing BFF per contour and configure Redis durability for acknowledged writes (AOF with `appendfsync always` or equivalent), without stale replica reads. After restoring an older Redis backup, set a fresh `CMDBDYNAMIC_REDIS_KEY_PREFIX` before reopening public routes and republish only the required reports. Keep public routes closed on rollback unless older snapshot keys have been removed from that deployment's namespace.

`503 snapshot_revocation_unavailable` means the BFF did not start the CMDB write. A lost Redis `MSET` acknowledgment can still leave pending markers. `409 snapshot_revocation_pending` on Publish means a marker is blocking publication. `snapshotRevocationPending: true` on a mutation response means revocation could not be confirmed or finalized; `200` still confirms the CMDB write, while `502` may hide a committed write. Do not retry a mutation with an unknown outcome.

Copy `diagnostics.snapshotRevocation` from Designer or the API: `phase` and `templateOutcome` distinguish failure before the CMDB write from failed finalization. `markerOutcome: not_sent` confirms the Redis marker command was not dispatched; `unknown` does not establish whether it was applied. For `backoff`, correlate `rootFailure.incidentId`; otherwise use `incidentId` when present. These events are logged with capture off. `app.started.redis.commandTimeoutMs` is the effective timeout; a successful `/health/live` does not verify Redis. If there is no matching `X-Request-ID` in the backend log, check the gateway access log and backend instance before attributing the failure to Redis.

`markerOutcome: rejected` means Redis explicitly refused the `MSET` command; this attempt did not leave pending markers.

1. Find `snapshot.revocation_attempted` by the original mutation's `X-Request-ID` and the operation ID in `diagnostics.snapshotRevocation`. If you only have a Publish `409`, search for the earlier mutation by affected root and code. The attempt records `requestId`, `operationId`, and all `stateKeys` before `MSET`. `snapshot.revocation_started` follows a confirmed write of the markers. Correlate `snapshot.revocation_unavailable`, `snapshot.revocation_pending`, or `snapshot.revocation_finished` by the same IDs. If the unavailable event shows `previous_revocation_pending`, trace the earlier `blockingOperationIds` instead. Missing outcome logs alone do not prove the write was never sent.
2. Pause writes and publishing for all affected codes and ensure in-flight CMDB writes have settled. Verify the actual saved card and version under an editor/admin session; check both codes for a rename and verify absence for a deletion. If the CMDB outcome cannot be established, leave the markers untouched.
3. On the configured Redis primary and database, `WATCH` all logged keys, then `GET` them on the same connection. Proceed only if every key holds exactly `pending:<operationId>`. In `MULTI`/`EXEC`, replace all of them with `ready:<operationId>` atomically. If a key differs or `EXEC` aborts or is unconfirmed, stop and inspect current state and newer operations. Never manually restore a previous generation or copy cached payloads.
4. Resume writes after reconciliation. Explicitly republish only the verified saved version, if still applicable, and verify it via the public snapshot API.

If the viewer URL or public snapshot API returns HTTP `503` with `reason=snapshot_storage_unavailable`, check `/health/redis` and structured logs using `X-Request-ID`. A lookup error is not a miss and does not invoke the protected path. If the snapshot is found but `d2=true` returns `403`, check whether the snapshot was published with `publish.publicD2Source=true`.

For `cause=backoff`, use `diagnostics.snapshotStorage.rootFailure.incidentId` to find the triggering `redis.unavailable` event. It records the failure category, time, operation, and the triggering request ID when available. The blocked request did not send a Redis command. `CMDBDYNAMIC_REDIS_TIMEOUT_MS` defaults to `2000` ms and controls Redis commands, not report execution. An explicit deployment value overrides it; recreate the backend after changing that value.

For `phase=snapshot_commit` or `snapshot_source_check`, look up `snapshot.commit_failed` by `incidentId` or the request ID. `snapshot_source_check` confirms the shared source check failed before any snapshot write. In `snapshot_commit`, `operation=tls_ca` means the TLS CA file could not be read; `TIME` denotes the write preflight; `EVAL` denotes the dispatched write. If the code is `snapshot_commit_outcome_unknown`, verify the published revision before retrying.

### Large table

In Result Data, use Automatic, Always paginate, or By selected object. **By selected object → Filter by column** lists distinct non-empty values from a single-valued source field even when it is hidden from the output. For direct card selections, Designer reads the source class's attributes visible to the current user. For matching or projection results, choose from the fields that the result actually exposes. Use Advanced settings for a separate option source, a different label or matching field, or to pass the key to an existing parameter in the dynamic selection. Grouping preserves key columns; other columns can show unique values, counts, or linked fields. Original records open as separate pages.

In a published snapshot, opening the filter shows its first 10 choices without typing. Search covers the whole snapshot index, returns choices 10 at a time, and does not query CMDBuild. Report rows are loaded after a choice is made.

<a id="lookup-display"></a>

**Lookup display.** In **Visualization**, open the final table and choose **Value only** (default, e.g. `HP 4000`) or **Full hierarchy** (`fullPath`, e.g. `Equipment \ Printer \ HP 4000`) for each lookup column under **Lookup display**. If you change the display setting, save the template. Republish a static snapshot to apply the new display setting to it.

This is independent of link formatting. Preview, published tables, row search, sorting and CSV use the selected label. Selection filters, matching, grouping keys, object selection and D2 diagrams are unchanged. Flat lookups show just the value.

A common Union output offers this setting when both inputs are lookups. Each row uses its own branch's dictionary. If the dictionary lacks a translated leaf, the card translation is used. In a list, one missing value does not hide the other paths.

**Shared result cache.** With `CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE=1` and either `permissionOnly` or `visibilityHash`, `fullPath` no longer forces a dynamic result into a private cache. Use shared results only if there are no restrictions on individual values within a lookup type. This applies to parent types too.

Before serving a shared result again, the BFF issues one `GET /cmdbuild/services/rest/v3/lookup_types/{type}/values/{id}` under the current user's permissions for each lookup type actually used, including parent types. It checks one specific item, not the entire list. Each type is checked once per HTTP request. For example, if all 100 rows use only the Model type and its parent Category, serving the result requires two successful checks.

If any check cannot confirm access, the BFF withholds the shared result and recalculates the report as the current user. If a parent is unavailable or a cycle is found, only the accessible part of the path is shown. The BFF logs `report.lookup_path_incomplete` and does not cache dynamic results with incomplete paths. Refresh the report to reread dictionary changes before cache expiry.

If a probe returns `404` for a retired value, the BFF reloads the affected lookup chain once within the request budget. Results that depend on replaced versions are rebuilt on their next use. A permission denial (`403`) does not evict other users' results. When a card supplies a ready-made `fullPath` without a verified chain of parents, the report keeps that path and bypasses result caching (`lookup_supplied_unverified`).

Both `privateUser` and an explicit `"shareMode": "user"` in `spec.cache` keep results private. With `CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE=0`, results using `fullPath` remain isolated by user. If access varies by individual lookup value, select `privateUser` or `disabled`.

**After the BFF upgrade.** Reopen existing paged reports with full lookup paths to obtain new `viewId` values. This change requires no template edits, Redis flush or republication of static snapshots.

If permissions change while viewing the report, select the object again on `table_key_unavailable`. On `table_view_expired` for an automatically paginated table, reopen the report with its original parameters. Wait for the new table before downloading CSV. Rechecks for pages and CSV use the effective execution limits of the prepared table.

The Refresh tooltip distinguishes result dependencies from checks made on the current request. In diagnostics, `dependencies.lookups` counts unique types across rows and selector options. Under `cacheDecisions`, `lookupChecks`, `lookupConfirmed` and `lookupCheckMs` give the probe count, successful checks and total duration in milliseconds. Loading dictionaries for the first time may require no separate probes.

**Checking old snapshots.** For multi-table templates with `showOnly: false`, check the published table: an explicit publication marker takes priority, otherwise the Result Data projection is used. If an older snapshot includes unintended data, unpublish that snapshot, check the preview columns and republish.

**Viewer filters.** Table search and column filters apply across all pages of the current table, including static reports. They do not change the template or rerun the report. Disabling presentation filters hides these controls.

1. Open the filter in a column header. Use **Contains** for a case-insensitive substring. For exact matches, clear **Select all** and check one or more values, including **(Empty)**. You can also keep all values except those you uncheck.
2. **Search values** narrows only the options list. It shows up to 50 values per page, with row counts taking table search and other columns into account but ignoring this column's filter.
3. Click **Apply**. Any selected value matches, but **Contains**, table search and the other columns' filters must all match.
4. Use **Filters** to inspect or remove individual conditions. **Clear all** also resets table search. Refresh retains filters for available columns. Switching objects or switching between **Summary / Rows** resets column filters.

**CSV download.** In Designer, enable **Visualization → Runtime behavior → Allow CSV download** and save the template. Republish static snapshots. This option is off by default. All readers of an enabled report, including public snapshot readers, see **Download CSV** next to refresh. Diagram-only reports have no download button for CSV.

The file includes the final table's visible columns and headers. Input parameters, sort order and **Summary / Rows** are preserved. In **By selected object** mode, select an object first. Only that object's rows are exported.

Without a search or filters, the download starts immediately. Otherwise, choose **Matching filters and search** or **All rows**. Each option shows its row count. For example, if three of the selected object's 327 rows match, the first option exports three rows and the second exports all 327. Both include every page. The first option is disabled when nothing matches.

Downloading does not rerun the report. Reopen expired views or reload changed snapshots. Incomplete results cannot be downloaded. CSV uses UTF-8 with BOM, semicolon delimiters and double-quoted fields. An apostrophe prefixes formula-like text.

Exports use the last successfully displayed sort order. Typing in the row search does not interrupt a download. If downloads are disabled while the report is open, `403 csv_export_disabled` applies only to the download. For `422 table_result_incomplete`, inspect the step and limit in `diagnostics.limits`: the check covers all dependencies of the output table, including selections before matching.

If CMDBuild returns an unexpected page offset or contradictory counts, export and publication stop. Check `start`, `limit` and totals in the CMDBuild responses. Raising a selection limit does not correct inconsistent responses.

Use **Summary / Rows** on a grouped large table to see group totals or the original visible rows of the same result. Switching keeps the object, search, sort and page size and opens the first page. It uses the existing index and does not recalculate the report, change the snapshot or expose hidden columns. In a dynamic report the switch is available after the selected table has loaded. If the view expires, reopen the table explicitly.

Links configured in **Visualization → Link** for a large table are resolved when the result is built. If an older static snapshot lacks the source card data for `${mysource.sourceId}` or `${mysource.sourceClass}`, republish it or run an authorized shared snapshot refresh. No template change is required. Reloading a page does not recalculate links.

**Runtime settings** has three controls per root: automatic pagination threshold (`maxRowsMax`, 2,000), cards per selection before local filtering (`maxSelectionScanRowsDefault`, 10,000) and execution time (`executionTimeoutMs`, 60 seconds in the UI, milliseconds in the API). At the threshold the table still fits on one screen; above it the complete result is paginated. Explicit selection limits, forced paging and object selection still apply. Set **Visualization → Rows per page** for the template (1–100, default 50, previous root setting if present). A published snapshot retains its settings until publication or shared refresh.

Viewer applies the threshold to the published result only. Intermediate selections do not add pages. Sorting applies to the full result before paging (e.g. A2, A3, A10). Reopen the report on `409` after refresh, even without shared caching. Do not delete saved templates or static snapshots.

Extraction follows short CMDBuild pages using the same ID filter. On `422 extraction_cards_incomplete`, check access to the requested cards and the completeness of CMDBuild responses. No partial table is returned. Concurrent catalog refreshes cannot overwrite a newer successful refresh with an older response.

For 15,000 cards set only the selection budget to 15,000; a 4,257-row automatic result with the defaults has 86 pages, the last with seven rows. Results and relations per card scale with the selection budget up to 50,000, REST reads between 1,000 and 10,000, subject to [deployment safeguards](deployment-guide.md#report-row-limits). When saving with `scope=execution`, send only editable keys, not the calculated budgets returned by GET. A result at the budget boundary is complete only with a confirmed end. Capture in Diagnostics includes draft runs and Extraction without row or parameter values.

Publish and both refresh modes return HTTP `422` with `reason=code=table_result_incomplete` when a report is incomplete or exceeds a limit, including the REST budget. This applies to ordinary, mixed, and paged results. Index errors keep their `large_table_*_limit` or `table_view_too_large` code. A `snapshot_refresh_incomplete` response without limit diagnostics means the template or candidate snapshot was not ready; check validation and publication settings rather than raising a limit.

Read `diagnostics.limits` for the output `table`, `phase`, and, when present, the Object Flow step, limit name, configuration source and key, and effective limit. The phases are `selector` (options), `rows` (report calculation or paged table rows), `index` (table index), and `commit` (lock wait, final recheck, Redis deadline check, or personal view creation). Use this evidence to narrow the report, review settings, or check upstream pagination. Up to 16 flat entries are returned; `diagnostics.omittedCount`, when positive, counts entries left out. Sensitive labels are masked in both the API and structured logs. Correlate them using `X-Request-ID`.

Compare counts only within the reported `unit`. For example, a 10,000-card scan with upstream total 10,001 reports `maxSelectionScanRows`, `observed=10000`, and `total=10001`; it does not prove a 10,001st output row. A relation read with one item returned and a confirmed total of two at limit one reports `limit_exceeded`, `observed=1`, and `total=2`. Without a confirmed end, the same full page instead reports `completeness_unconfirmed` and omits `total` when unknown. `maxRestCalls` counts logical reads issued by the executor, excluding both network retries of a read and a read rejected before dispatch.

An expired deadline takes precedence over limit evidence when no write was sent or Redis confirms it refused the write. This returns HTTP `504`: `draft_preview_timeout` for Publish and `snapshot_refresh_timeout` for Refresh. Redis checks its own clock and the applicable generation and revision before changing the index or snapshot. The `executionTimeoutMs` / `deadline_exceeded` entry is kept even when the diagnostic list fills up. A `commit` timeout has `table: ""` and no step fields. Neither `422` nor `504` replaces the public snapshot or creates a personal view. Verify the prior revision and its data through the public API.

HTTP `503` with `reason=code=snapshot_commit_outcome_unknown` means Publish or shared Refresh sent the Redis write but did not receive a conclusive reply. The backend neither retries the write nor starts the general Redis cooldown for an inconclusive write receipt. In the UI, select **Check current snapshot**: it reads the public snapshot for the original root, template and parameters. Compare the displayed revision and data. A failed check leaves retry disabled; a confirmed read enables a new manual action without writing anything automatically. A changed revision does not identify who wrote it. For API clients, perform the same read and compare `cache.snapshotRevision` before deciding whether to send another mutation. If the read also fails, check `/health/redis` and correlate logs using `X-Request-ID`.

Designer reads `GET /templates/{code}/publish` before sending a publication request. It sends the returned `publishBaseline` only if the template and draft are unchanged. API clients must also read this baseline for the same root, template, and parameters before posting. The backend compares the prior snapshot and its generation atomically, including on the first publication. On `409 snapshot_publish_conflict`, read the latest state and decide whether to publish again; do not repeat the old request. A CMDBuild data-read failure before the write (`502 snapshot_refresh_data_unavailable`) or an explicit Redis ACL rejection of the `EVAL` command (`503 snapshot_storage_unavailable`) is definitive. A script error after Redis starts executing `EVAL` may still leave the result unknown.

If Redis uses a restricted ACL, the backend account needs `TIME` in addition to its existing snapshot commands. Publication uses it both before dispatch and inside the atomic `EVAL` to enforce the write deadline.

Public options, rows and group details are available only for the report's visible result table. Neither refresh mode returns a calculation for a stale snapshot revision. On `409`, reload the snapshot or reopen the table. Correlate `report.table_prepared` and `report.table_page_failed` using `X-Request-ID`.

Publish and Refresh share one REST read budget across the ordinary result, filter options, and paged rows. The server derives this budget from the maximum cards per selection and the deployment cap. Saved limits apply to the next calculation without restarting the BFF; they do not change an existing snapshot. For `maxRestCalls`, use `restCallsByOperation` to see which operation consumed the budget. The deadline for the whole calculation does not change the independent Redis, CMDBuild HTTP, and proxy timeouts. A failed Runtime settings read returns `502 report_runtime_config_unavailable` before recalculation. Check the configuration class and the CMDBuild response using `X-Request-ID` before retrying.

### Report source reads

Set `"execution": { "requireSourceRestriction": true }` in the template spec to reject a broad business `selectCards` before sending its unfiltered card-list request. Omission or `false` leaves broad reads subject to the normal limits. A row or scan limit does not make a business read restricted. A separately declared compact class selector can still load options within its limits.

Use a direct typed predicate, for example `{ "path": "Site", "op": "equals", "compareAs": "id", "value": 41 }`. The reference ID is not its displayed label. Card IDs (`_id`/`Id`) and compatible integer and boolean equality can be applied upstream. An OR group with any local-only branch remains local as a group; a safe AND condition can still restrict that read. Do not assume text equality will narrow REST reads: local case and display semantics must be preserved. Keyed tables retain direct `Code` and `_id` source restrictions when the selected key can be traced to the source.

In Object Group, enable **Match case** for a literal case-sensitive match. On a direct string field such as `Code`, **equals** or **in** with this option can restrict the CMDBuild read. Existing conditions without the option keep their case-insensitive behavior. Contains, regular expressions, negation and reference paths do not restrict the read by themselves. The editor shows eligibility; the final decision depends on the value at execution.

A direct `ipAddress` field supports upstream `equals` for a canonical IPv4 address without a mask. CIDRs and ranges remain local.

On HTTP `422 report_source_restriction_required`, Extraction shows the affected selection, the reason, and the condition position and field when identified. These are also available in `diagnostics.sourceRead`, without filter values. Add an upstream-compatible predicate or an anchored source; raising a limit does not fix the restriction. If CMDBuild rejects a sent filter, the backend does not retry with an unfiltered list. In draft preview, inspect `result.trace[].sourceRead` for the read mode (`filtered`, `anchored`, `bounded`, or `broad`), `upstreamCount` (cards or relations read), `localCount` (rows retained), and `reason` when present. A filtered read can still have local predicates and hit execution limits.

Identical successful restricted REST reads can be reused in memory within one calculation under the current session, including across Publish/Refresh phases. `maxRestCalls` counts actual logical reads sent upstream, not reuse hits. To verify this contract with the local mock:

```bash
node --test --test-name-pattern='source read' tests/api/report-publication-review.test.mjs
```

**Dynamic report cache.** The default is `CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE=1`. Check explicitly pinned environment settings on upgrade. Use this policy only if class read grants access to every card and reading the domain and both endpoint classes grants access to every relation.

**If card or relation visibility differs by user:**

1. On all instances set `CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE=0` before startup and leave `CMDBDYNAMIC_SHARED_REPORT_SOURCE_CLASSES` empty. This does not disable result caching: in `permissionOnly` mode, checking a sample of cards does not establish equal visibility of all rows. With `visibilityHash`, supported selections compare visible data, but this does not establish visibility of all relations.
2. Before allowing access, open each affected template in Designer, including called reports. Under **Caching → Access mode**, select **Private per user** (`privateUser`) or **Disabled** (`disabled`). Apply cache settings and save the template. Check `spec.cache.scopeMode`. Do not publish this data in a shared snapshot.
3. Run a dynamic report without a snapshot first as a viewer with broader access and then as a restricted viewer. Repeat with identical parameters and check that each viewer sees only their permitted cards and relations.

**With class-based checks enabled** (`CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE=1`), the server checks CMDBuild metadata before serving a shared result. Scope includes endpoint, root, tenant, locale, classes, domains and fields. Mandatory access denial stops delivery; unsupported plans do not get shared results.

- **Permission checks only** (`permissionOnly`). A used attribute with `active: true` but neither `_can_read` nor `permissions._can_read` inherits a confirmed class read grant. For example, `Asset.Code` can be cached in both source and result caches. Unused fields without confirmed grants are excluded from cached sources. Use only where an omitted flag means class-level access.
- **Check field visibility** (`visibilityHash`) requires explicit confirmation. It can omit optional columns, but still requires filter, matching and grouping fields. Field checks do not provide card isolation.
- **Private per user** (`privateUser`) isolates results by user. Fields do not inherit class grants.
- **Disabled** (`disabled`) turns off template caching.

An explicit denial, inactive field or malformed flag is not an omitted flag. Classes and domains still need confirmed read access. For `metadata_permission_unconfirmed`, check the Refresh tooltip and inspect the indicated object's `active` and `_can_read` as the reader. Increasing the TTL or clearing Redis cannot resolve this.

Only in **Permission checks only**, when an active domain omits its read flag, each backend learns a sample from a real relation selected during an uncached execution. Before reuse, the current reader must be able to read the same relation with matching domain and endpoints. A missing or stale sample does not authorize shared cache access. No permission decision is shared. Explicit denials remain authoritative; visibilityHash still requires explicit permission.

**Related objects.** Each traversal verifies the domain, both roots, direction and actual endpoint ancestry. Two steps targeting different subclasses of the same domain are checked independently. Unrelated descendants listed by the domain need not be present in the catalog. The per-card relation limit applies before filtering. Only after confirming the complete response can L1 retain relations scoped to the requested domains and target classes, including an empty match. A scoped result cannot substitute for other relations.

A superclass selection includes only subclasses enabled on the domain. If an explicitly selected subclass is disabled, check the domain configuration. A denied relation outside the requested direction, domain or target class does not block the selected rows. A denied selected relation returns HTTP 403.

**When upgrading from `00.00.00.46`**, the dynamic result key and the relation source key change versions. The first request rebuilds the data and old keys expire according to their TTL. Do not flush Redis or change the shared prefix.

Static snapshots are not recalculated. Compare previously published data, especially relations and hierarchical lookup paths, with a correct run using the same parameters. Immediately revoke any snapshot containing restricted data. After checking the corrected data, republish the affected snapshots and verify their public links. Use dynamic mode only for `callReport`.

For HTTP 422 `report_class_access_unconfirmed` with reason `domain_endpoints_unconfirmed`, inspect `diagnostics.classAccess.accessIssue` or search capture by request ID. Basic records the issue code; Verbose also includes available technical names, domain side and step. Check as the same reader:

- `domain_root_missing` / `domain_target_missing`: check that the root or requested class exists in the CMDBuild catalog.
- `domain_inheritance_unconfirmed` / `domain_direction_mismatch`: check ancestry and direction in Related objects.
- `domain_direction_ambiguous`: both directions match the classes. Check whether CMDBuild returns `_direction` or `_is_direct` for the card's relation. Without a direction flag the report stops with HTTP 422 instead of caching an empty result.
- `domain_endpoint_disabled` / `domain_metadata_invalid`: check excluded subclasses and the format of the domain lists.

An explicit domain read denial returns HTTP 403. Capture and the `runtime.class_access_unconfirmed` event identify `domain_access_denied` without disclosing object names.

While capture is active, search by request ID for `report-cache.access` or `report-page.*` even on HTTP 200 when access prevented caching. See `classAccess` for mode, reason and dependency counts, and `resultCache` or `pageCache` for separate result and source statuses. Verbose also records successful checks and available technical names in `accessIssue`. Anonymous requests are excluded.

Page size and CSV settings never disable these checks. Unknown presentation settings and unsupported operations in `visibilityHash` mode cannot fall back to the original projection. Missing permission flags without a denial may allow session-only execution.

Upgrade all backend instances together. New verified source, result and index keys populate on first use. The key change does not require republishing every snapshot. Check previously published reports with custom page sizes and restricted columns individually; revoke and republish affected snapshots as needed.

1. **Sources (L1, Redis 7.4+).** Compatible templates can reuse complete card lists, references and relations with matching upstream filters or anchors, projection and access. Local predicates alone do not split sources. The `requireSourceRestriction` policy applies before lookup. Multi-page list verification compares two passes against the execution budget. It is not a transactional snapshot. Inconsistent or incomplete reads are not stored.
   Required reads follow raw offsets independently of cache settings. Without a total, check the first unread position even after a short page. Exhausting the REST budget here prevents a complete table, CSV or snapshot. A later `verification_budget` means that all pages were read but there were fewer requests left (`remainingCalls`) than needed for replay (`requiredCalls`). The result can be viewed without reuse. Check CMDBuild availability for `probe_failed`. A changed replay (`source_changed`) invalidates the result even if the total is unchanged. On a subsequent page the working view retains its original build or hit status; `sourceStatus=not_read` applies to this page only.
2. **Results (L2).** Ordinary results, shell, options, large-table index including aggregates and raw rows, and eligible D2 outputs are cached separately. Page number, search and sort do not split the index. Composed reports check child exports rather than caching the whole parent. Concurrent requests for a key wait for one build. Only complete results are published; entries above 32 MiB use 1 MiB parts up to the configured result limit.
3. **Views (L3).** A local session-bound `viewId` lasts at most two minutes without renewal. On recoverable expiry Viewer reopens it once with fresh access checks. A valid index avoids rereading lists. Denials and owner mismatches are not retryable.

Designer shows the TTL in hours. Default and maximum: **600 hours (25 days)**. Spec stores whole seconds in `cache.ttlSeconds`; saved values are not converted. `CMDBDYNAMIC_TEMPLATE_CACHE_TTL_HOURS` sets the default for templates without an explicit TTL. Source age starts at read time, bounded by the consuming report's TTL. Retention for up to 600 hours does not renew freshness. Results cannot outlive the earliest source expiry. Published snapshots do not expire with this TTL.

Drafts do not populate runtime caches. Public snapshot reads use the published snapshot. For snapshot publication and deployments with class policy off, the separate shared source setting is `CMDBDYNAMIC_SHARED_REPORT_SOURCE_CLASSES` (empty by default, exact names separated by commas, no wildcards). Only include classes with equal row and field visibility within a group and tenant. This mechanism uses `CMDBDYNAMIC_SHARED_REPORT_SOURCE_FRESHNESS_SEC` (3600) and `CMDBDYNAMIC_SHARED_REPORT_SOURCE_RETENTION_SEC` (86400); these do not govern verified dynamic L1.

Presentation defaults do not disable caching. Matching, set, grouping and link dependencies include their source fields. Unsupported plans or missing permission flags in ordinary and paged reports use strict current-session reads without shared reuse, never overriding an explicit denial. Catalog checks paginate; a 422 with phase `access` and `maxRestCalls` indicates an exhausted metadata request budget. Child exports are checked before and after reading and again before returning the parent, including revision, expiry and source versions. Identical calls in one execution reuse the same data even without persistent caching.

New dynamic source and result keys replace old ones without flushing Redis or changing the shared prefix. Keep the `<prefix>:verified-v2:order` counter with the cache and permit Redis `INCR` both directly and in Lua. Payload eviction does not remove the version. Missing or replaced versions force dependent results to be recalculated. Published snapshots are unaffected. `cache.status=refresh` with `resultStatus=bypass` means a fresh execution without a stored result. For paged reports also check the separate rows response. Basic and Verbose refresh traces include `cacheDecisions` counters. On 503 inspect `diagnostics.runtimeStorage.phase` and `cause` for source or result storage failures.

When a session reports available tenants but does not confirm the active tenant, report results are not shared. The ordinary run response reports `cache.reason=active_tenant_unconfirmed` and reads under the current session.

Paging, searching and opening group details use the authorization already recorded in the session-bound `viewId`, for at most two minutes with no extension. A new view checks access again. A changed template version or a cleared cache generation invalidates existing views.

In **Publication**, **Clear template cache** rotates the dynamic template's generation for all users and inputs without affecting other templates. For a static report it rebuilds the existing snapshot directly from CMDBuild and replaces it only after success. Exact-parameter mode replaces only the selected snapshot; ignore-parameter mode replaces the shared snapshot. Running a draft does not change data at the published URL.

When Redis is enabled, cache clear and the final template write use the same cross-process guard. On `409 template_cache_mutation_busy`, wait for the competing operation and reload the template. If the guard cannot be acquired, the write does not start. Do not retry a snapshot rebuild with an unknown outcome until Designer checks the published revision.

Refresh rotates the current parameter generation and rereads its sources. Dependent results check source versions. On `refresh-wait` wait until `nextRefreshAllowedAt`; a normal read does not start a cooldown. On `503 runtime_cache_unavailable` the generation change was not confirmed. Viewer replaces data only after the new shell and first pages load. An access denial removes protected rows.

Correlate `X-Request-ID`, `cache.status`, `pageCache.status` and `sourceStatus`. A source status of `not_read` on L2 or L3 hit means L1 was not needed. Check the reason on `bypass`. A miss does not authorize dropping the original filters or anchors. Never log Redis keys or source payloads.

Before rolling out this version, check saved dynamic templates for more than one large-table selector bound to the same input parameter. Keep the parameter binding on only one selector and save the template in Designer. Stop old BFF instances before routing requests to the new version; do not flush Redis. Invalid or incomplete reads of Runtime settings prevent a scoped execution-limits save from changing any settings.

Before changing access policy, remove old instances from traffic or turn off class-based checks on them and follow the steps for differing card and relation visibility. Reopen existing dynamic views (`viewId`). Keep those restrictions on rollback. Verify and rebuild snapshots affected by join or field mapping errors individually; revoke any snapshot containing restricted data before rebuilding it.

### Dynamic cache quotas

Ordinary and paged tables, diagrams, CSV export and nested report calls use the
same quota policy. If the policy changes during execution, Redis rejects writes
under the old revision (`policy_changed`). The result remains available to the
viewer. Run again to use the new policy. After upgrading, dynamic results
are rebuilt on demand. No Redis flush or snapshot republication is required.

Open **Runtime settings → Caching** in Designer. Reading and changing these settings requires `rolePrivileges.admin_classes_modify=true` and access to the default root configuration. Use **Save cache settings**. Reload after a revision conflict. These limits are global across roots, not part of exported templates.

| Setting | Default | Range |
|---|---:|---:|
| L1 source payloads, MiB | 256 | 16–4096 |
| L1 source entries | 50,000 | 100–500,000 |
| Single L1 entry, MiB | 16 | 1–256, at most the total size |
| Dependencies per result | 10,000 | 100–100,000 |
| Single L2 result, MiB | 64 | 1–512 |

These limits apply to the verified dynamic cache on Redis 7.4+. Snapshots, execution budgets, the 20,000-card list limit and working view limits are separate. Smaller pages do not shrink the index. L1 bytes count serialized payloads, not the entire Redis process.

**Diagnostics → Redis / Cache** shows utilization (warnings at 80% and 95%), hits, misses, evictions and write refusals. L1 evicts least recently used payloads first. The version registry holds twice the configured entry count. Lower quotas can force evictions and new reads. Access mode and freshness remain template settings.

Expired and oversized records are removed in batches before live LRU entries. Payload eviction preserves the version, so a running build can reuse its data and a cached result can still be served. Version checks update a separate LRU without extending freshness. Missing versions trigger a rebuild. No Redis flush is required on upgrade.

Settings writes share a lock on the configuration card. On conflict reload before saving again. If CMDBuild saved the quotas but Redis did not confirm synchronization (`cache_policy_sync_pending`), check Redis availability and select **Reload limits**. The mirror for other roots expires after five minutes and is accepted only for the current revision.

Even with HTTP 200, inspect `pageCache` or `resultCache`. For example, `sourceReason=entry_too_large` with `status=built` means L1 declined a source but the result is cached. Check the entry count for `version_capacity`, dependencies for `source_reference_limit`, and L2 size for `result_too_large`. Compare `observed` with `limit` and `unit` in `sourceLimit` or `resultLimit`. For `redis_unavailable`, check Redis itself. Counters `sourcesEvicted` and `sourceWriteFailures` distinguish evictions from write refusals. `domainChecks` and `domainConfirmed` report relation checks without card IDs.

**Last 60 minutes** in **Diagnostics → Redis / Cache** covers the current minute and the previous 59 according to Redis time. All backend workers using the same Redis prefix contribute, even when capture is off. History starts on upgrade. Metrics can have gaps during Redis outages and are not an audit log.

- Hit rate = hits / (hits + misses). A dash means there were no eligible requests. Source counts refer to payload reads, not version probes. For results, only the final decision after waiting for concurrent builds counts. Forced builds count as rebuilds, not misses.
- Expired sources are cleaned up before LRU eviction. TTL expiration, LRU eviction and other removals on quota reduction are reported separately. Accounting indexes can remain for up to another hour to track expiry, without extending payload retention. Finished results retain their existing TTL and per-entry limit, without a separate global LRU.
- The top 20 ranks templates by total size of generated results, including results too large to keep. This is not resident memory. Sorting by write refusals reorders those 20 rows. Requests count individual report parts: report, shell, options, row index, diagram or called export. Reading another page from an open view is not a rebuild. Several writes may fail per request, for both sources and results.
- Verified cache metrics store only the root, template code and counters. History requires `HSCAN` on the statistics hash. For missing history check `cache.stats_unavailable`, Redis availability and command permissions. No Redis flush or report republication is required for statistics.

### Cache does not refresh

Check template cache settings, `RuntimeConfigJson.runtimeCache.refreshCooldownSec`, runtime response `cache.refreshAllowedAt`, and whether the request used read-only `GET run` or CSRF-protected `POST run` with `forceRefresh=true`.

Successful `cache.status=bypass` with `cache.reason=access_probe_unconfirmed` means the access probe did not confirm cache eligibility. The result was read under the current session with the same limits, without reading or populating the result cache. Forced refresh does not override this decision.

For reports reading relations, verify domain and endpoint access. With class policy enabled, relations do not by themselves require a private cache.

When class policy is disabled, check `spec.cache.scopeMode`: use `privateUser` or `disabled` if card or relation visibility differs by user. Forced refresh never overrides access checks.

### Designer cannot save templates

On `409 template_version_conflict`, the stored revision no longer matches the
editor's base revision. Another tab, a prior save, or another editor may have
changed it. Designer keeps the draft and does not retry the write or publish
it. Compare with the latest saved template before saving again. Use the request
ID, write phase, and the two revision hashes from technical diagnostics to
correlate concurrent requests. A publish conflict never writes an older snapshot.

Check CMDBuild CRUD grants on the technical classes, same-origin headers, `X-CMDBDynamicPages-CSRF`, and `Content-Type: application/json`.

If the response is `State-changing custom API calls require a same-origin Origin or Referer header.`, inspect browser Network and confirm that `Origin` and `Referer` use `CMDP_PUBLIC_ORIGIN`, not the internal upstream hostname. Once same-origin passes, the next expected guard is a valid `X-CMDBDynamicPages-CSRF` token.
