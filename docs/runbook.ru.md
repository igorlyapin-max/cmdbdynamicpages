# Runbook cmdbdynamicpages

## Назначение

Runbook нужен для production checks, rollback, diagnostics и разбора типовых incidents. Не помещайте live cookies, Redis passwords, CMDBuild tokens и raw secret values в tickets, logs, docs или test fixtures.

## Проверки развертывания

Перед deploy:

```bash
npm run ci
```

Проверка runtime package:

```bash
npm run build:zip
unzip -t dist/cmdbdynamicpages-custompage.zip
```

Обязательная production configuration:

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

Проверки после deploy:

```text
GET /health/live
GET /health/redis
GET /health/ready
GET /metrics
GET /cmdbuild/custom-api/logging/status
```

Ожидаемый результат: `/health/live` отвечает `200`; `/health/ready` отвечает `200` только когда Redis и CMDBuild upstream доступны; `/metrics` возвращает Prometheus text без cookies, tokens, user names, runtime rows и raw CMDBuild payload.

`docker compose ... logs` подтверждает только local stdout. Проверить platform-managed маршрут нужно запросом к collector, который вернет `0` только после нахождения отправленного probe ID:

```bash
bash scripts/verify-platform-log-route.sh https://custom.example.local/health/live -- \
  sh -c 'platform-log-query --contains "$CMDP_LOG_PROBE_ID"'
```

Для прямого syslog задать `CMDP_SYSLOG_HOST` и запускать с `-f docker-compose.syslog.yml`; этот overlay устанавливает `CMDP_LOG_TARGET=stdout,syslog` и требует endpoint syslog.

## Public Origin За Reverse Proxy

`CMDP_PUBLIC_ORIGIN` - единственный browser-facing origin для CMDBuild UI, custom page и `/cmdbuild/custom-api/*`. Он должен быть задан в production как bare `http(s)` origin, например `https://custom.example.local`, без path, query, fragment или credentials.

`CMDBUILD_ORIGIN` - только внутренний upstream URL, доступный backend, например `https://vr2.internal.example`. Он может отличаться от `CMDP_PUBLIC_ORIGIN`, но не должен появляться в URL браузера, `Origin`, `Referer`, redirect `Location` или cookie domain.

Для production Redis использовать `rediss://`. При private PKI CMDBuild, Redis или LiteLLM задать вместе `CMDP_TLS_CA_FILE_HOST` и `CMDP_TLS_CA_FILE=/run/certs/cmdbdynamicpages-ca.pem`: compose смонтирует один PEM bundle read-only, а Node использует его для HTTPS trust. Plaintext `redis://` остается поддержанным для local и существующих deployment, но в production runtime сообщает `redis_plaintext_transport`.

Задать `CMDP_NGINX_PUBLIC_HOST` как `host[:port]` из `CMDP_PUBLIC_ORIGIN`, а `CMDP_NGINX_PUBLIC_PROTO` как его protocol. Bundled nginx передает только эти configured values, а не client-supplied `Host`, `X-Forwarded-Host` или `X-Forwarded-Proto`. Пользовательский ingress публикует только public hostname; прямой доступ пользователей к backend, bundled nginx и internal CMDBuild upstream закрывается firewall/ingress правилами. Browser JavaScript использует относительные `/cmdbuild/...` URLs и не обращается к `PROXY_PORT` или `CMDBUILD_ORIGIN` напрямую.

После deploy проверить через public hostname:

```text
GET https://custom.example.local/cmdbuild/ui/config.js
GET https://custom.example.local/cmdbuild/custom-api/logging/status
```

`config.js`, redirects и CMDBuild session cookie должны оставаться на `custom.example.local`; `vr2.internal.example` не должен быть виден в browser traffic.

## Rollback

Порядок rollback:

1. Вернуть предыдущий backend image или process bundle.
2. Вернуть предыдущий CMDBuild custom page ZIP, если менялся launcher.
3. Не очищать Redis, если incident не связан напрямую с corrupt static snapshots или cache entries.
4. Повторить `/health/live`, `/health/ready` и один известный runtime URL.

Обычные runtime releases не требуют destructive CMDBuild schema rollback. Schema bootstrap non-destructive и не должен удалять или переносить существующие CMDBuild classes.

## Diagnostics

Для безопасной диагностики используйте `CMDP_DIAGNOSTIC_MODE=Basic`. `Verbose` включайте только временно, когда нужны sanitized request/upstream details.

### Assistant Capture

Assistant capture независим от `CMDP_DIAGNOSTIC_MODE`: default `Off`, `Basic` для
metadata, `Verbose` также для bounded redacted request/response тел. Capture в Redis
действует **для всех пользователей выбранного технического root**. Даже после
redaction traces/exports считать чувствительными; не публиковать raw exports.

В Designer откройте **Диагностика → Захват диагностики**. Кнопка «Сохранить настройки
захвата» меняет только политику и не включает захват. Чтобы начать запись, выберите
«Подробная» и нажмите «Применить режим», подтвердите захват. После воспроизведения
раскройте «Запросы и ответы Assistant» под результатом либо найдите запись по Request ID
в разделе «Диагностика». Тела загружаются только при раскрытии этапа; доступны копирование и JSON export.
Каждый HTTP-этап имеет собственную трассировку: возобновляемая операция может отдельно
сохранить MCP-контекст и LLM-генерацию. Уже прочитанный фрагмент оборванного ответа
сохраняется с признаком неполноты; запись диагностики не меняет исходную ошибку.

Запись асинхронна: `diagnostics.assistantTrace.storageStatus` имеет значение `pending`, `stored`,
`discarded` (отказ lifecycle/quota) или `unavailable` (отказ storage/control).
Ссылка не подтверждает сохранение. При раскрытии UI повторяет чтение известной
`pending` ссылки максимум 5 секунд; произвольные отсутствующие traces не опрашиваются.

1. Использовать admin-сессию с `admin_classes_modify` и чтением конфигурации root.
2. Прочитать `GET /cmdbuild/custom-api/assistant/diagnostics/status?root=<Root>`.
   Включить `POST .../diagnostics/capture?root=<Root>` с JSON
   `{"mode":"Verbose","durationSec":900,"confirmed":true}` через обычный same-origin CSRF flow.
   Для metadata-only использовать `Basic`; `DELETE .../diagnostics/capture` выключает capture.
3. Воспроизвести одну целевую Assistant-операцию. Прочитать `GET .../diagnostics/traces`
   с `root` и опционально `requestId`, `templateCode`, `limit`. Trace:
   `GET .../diagnostics/traces/<id>` (metadata без тел); span: `GET .../diagnostics/traces/<id>/spans/<spanId>`;
   JSON export: `GET .../diagnostics/traces/<id>/export`. Передавать `root` во всех запросах.
4. Сопоставить effective `max_tokens`, `finish_reason`, detailed token usage и provider
   response. Verbose сохраняет текст invalid JSON после redaction; ошибка parsing
   не означает отсутствие текста. Сначала проверить markers truncation/omission.
5. Остановить capture. `DELETE .../diagnostics/traces?root=<Root>` удаляет retained
   traces и через storage epoch инвалидирует pending/in-flight записи.
   Все mutations требуют CSRF. Остановка не очищает traces, разрешает завершиться
   уже принятым Redis traces, но запрещает новый admission. Очистка не останавливает capture.

Все endpoints admin-only, ответы `Cache-Control: no-store`. Redaction выполняется
до записи Redis. Тела не идут в stdout/stderr или внешние log sinks; операционные
metadata идут в основной structured logging pipeline. Отказ Redis не должен менять
результат Assistant; in-memory storage fallback не предусмотрен.
Capture control опрашивается из Redis в фоне каждую 1 секунду; memory cache содержит
только control metadata, не fallback хранения payload. Отсутствующий/недоступный
control или control старше 2 секунд отключает tracing с warning без ожидания Redis
на пути Assistant. Begin/update атомарны; update использует `XX`, исходный expiry
и проверку epoch. Истёкшие, вытесненные и очищенные traces не восстанавливаются.
Redaction покрывает credentials и в malformed JSON; старую историю нельзя считать безопасной.

Сохранённая policy `assistant.diagnostics`: `captureDurationSec=900` (max `3600`),
`retentionSec=86400` (max `604800`), `maxBodyBytes=8388608`, `maxTraceBytes=33554432`,
`maxStoredBytes=268435456`. Byte quotas ограничивают тело, trace и общий объём retained
traces root. Старые traces могут вытесняться; oversized детали могут опускаться.
Capture истекает автоматически. Restart backend и сохранение policy не включают
capture и не продлевают deadline или retention существующих traces. RuntimeConfig не хранит активный режим.
Deployment ceilings перечислены в [admin guide](CONTAINER_DEPLOYMENT_ADMIN_GUIDE.md#budget-генерации-и-временный-capture).
Capture byte quotas не увеличивают LLM request/response byte limits.

### Захват обновления отчёта

Включите «Основная» или «Подробная» на техническом корне отчёта и повторите
обновление динамического отчёта либо пересчёт личного или общего снимка.
Найдите в «Диагностике» **ID обновления**, который показан в отчёте. Этапы
сервера и подтверждение браузера отображаются отдельно: успешный ответ
сервера не означает, что данные на экране заменены. Если подтверждение браузера
не дошло, результат отображения неизвестен. Если запрос не дошёл до backend,
записи может не быть: проверьте журнал шлюза по ID.

В обоих режимах записываются этап, статус HTTP и нормализованный исход.
«Подробная» дополнительно сохраняет безопасные признаки лимитов и хранилища.
Строки отчёта, параметры и тела HTTP не сохраняются. У каждого HTTP-этапа
есть собственный Request ID для сверки с backend. Открытие отчёта, чтение
текущего снимка и публикация из Designer не начинают захват обновления.

`assistant.llm.maxTokens` default `16384`; каждый Assistant LiteLLM request передаёт
effective значение как `max_tokens`, ограниченное deployment ceiling
`CMDP_ASSISTANT_LLM_MAX_TOKENS_ABSOLUTE=131072`. После изменения env пересоздать backend.

`GET`/`PUT /cmdbuild/custom-api/config` сохраняют запрошенные RAW значения
`assistant.llm.maxTokens` и числовой policy `assistant.diagnostics`; выполнение
использует effective caps. Ответ содержит `diagnostics.limits` (`requested`,
`effectiveLimit`, `clampedBy`), `warnings` и `effectiveAssistantDiagnostics`.
Некорректные числа, включая числовые строки, ноль, отрицательные, дробные и unsafe
integers, возвращают HTTP `422`, код `runtime_config_invalid`, до записи CMDBuild.
Исправьте запрос; не подменяйте сохранённый RAW effective ceiling ради скрытия warning.

#### Формат ответа и потеря задачи моделью

В Runtime settings параметр `assistant.llm.responseFormat` принимает `json_object`
(по умолчанию: передаётся `response_format: {"type":"json_object"}`) или `prompt`
(явная инструкция JSON без этого параметра). Режим `prompt` выбирает оператор,
если провайдер не поддерживает JSON-режим. Автоматического переключения нет.
Оба режима сохраняют детерминированную проверку предложения до применения.

- `assistant_invalid_json`: провайдер ответил, но вернул текст или неправильный JSON.
  Ручной повтор использует действующий MCP checkpoint; сам запрос не повторяется.
- `assistant_empty_response`: провайдер не вернул содержимое ответа.
- `assistant_output_truncated`: `finish_reason=length`; предложение не применяется.
- `assistant_response_format_unsupported`: явный отказ провайдера поддерживать
  формат; исправьте настройку или конфигурацию провайдера, не увеличивайте таймаут.

При HTTP 200 от LiteLLM и HTTP 502 от BFF сопоставьте статусы и `finish_reason`
в технической трассе. Если вместо задачи получен обзор каталога, проверьте в
LiteLLM и backend модели сохранность всех `system`-сообщений, последней задачи,
фактическое контекстное окно, chat template и политику усечения входа. Сравните
короткую задачу с полным запросом через один и тот же маршрут. Около 16K в
`prompt_tokens` само по себе не доказывает усечение. Трасса BFF доказывает только
то, что он отправил LiteLLM, а не окончательный вход модели. Не публикуйте
неотредактированные трассы; Verbose включайте только на время диагностики.

#### Security Rollout

Пользователь одобрил удаление **всей существующей диагностической истории** всех
roots, но только внутри diagnostics namespace этого проекта. Остановить все старые
backend writers, выполнить проверенный offline purge CLI от ответственного за
rollout, проверить отсутствие старых diagnostic keys, затем запустить новый backend.
До завершения purge backend не запускать. Новый публичный purge endpoint не
планируется; root-scoped clear API не заменяет rollout purge. Не использовать
`FLUSHDB`/`FLUSHALL` и не удалять посторонние project keys.
Порты front/backend остаются `8088`/`8093`; templates, prompts и business data не
меняются. Legacy для диагностической истории не поддержана. Точные offline команды:
[Security Purge](CONTAINER_DEPLOYMENT_ADMIN_GUIDE.md#assistant-diagnostics-security-purge).
Helper импортируется без запуска HTTP, сохраняет epoch keys и удаляет старую/новую
историю всех roots, включая orphan keys и active capture control. До запуска повторить
purge при остановленных writers и получить `deletedKeys: 0`.
Root выполнит это при финальном rollout; в рамках docs-задачи purge не выполнялся.
При `finish_reason=length` не поднимать лимиты автоматически: проверить model/provider
context/output limits, timeout, response byte budget и стоимость до решения оператора.

### Локальный nginx restart-loop

Порты стенда являются контрактом: не менять `8088`, `8093`, `8090` или `6379` для обхода ошибки. Сначала проверить вычисленную конфигурацию и environment контейнера:

```bash
docker compose -f docker-compose.nginx.yml config --quiet
docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' cmdbdynamicpages-nginx
```

Шаблон `/etc/nginx/templates/default.conf.template` требует `CMDP_NGINX_PUBLIC_HOST`, `CMDP_NGINX_PUBLIC_PROTO` и `CMDP_NGINX_CUSTOM_API_READ_TIMEOUT`. Если в логах есть `unknown "cmdp_nginx_public_host" variable`, nginx был создан не через штатный Compose или без полного environment. Восстанавливать только Nginx командой `npm run nginx:dev`; она пересоздаёт этот контейнер с тем же `network_mode: host` и портом `8088`, не затрагивая backend, Redis или CMDBuild. Затем проверить `GET http://localhost:8088/health/live`, `GET http://localhost:8088/health/ready` и `GET http://localhost:8088/cmdbuild/ui/`.

Полезные endpoints:

```text
GET /health/ready
GET /health/redis
GET /metrics
GET /cmdbuild/custom-api/cache/status
GET /cmdbuild/custom-api/logging/status
GET /cmdbuild/custom-api/auth/permission-scope
```

Интерпретация:

- Redis unavailable: `/health/redis` возвращает `503`, `/health/ready` возвращает `503` при required Redis, logs содержат `redis.unavailable`.
- CMDBuild unavailable: `/health/ready` возвращает `503` с `checks.cmdbuild.ok=false`, logs содержат `cmdbuild.request_error` или `cmdbuild.request_failed`.
- Template execution errors: смотреть `cmdp_template_run_errors_total`, `template.execution_failed`, `runtime.cache_result`.
- Cache behavior: сравнить `/cmdbuild/custom-api/cache/status`, runtime response `cache.status` и `cmdp_runtime_cache_*`.
- Same-origin rejection: сопоставить `x-request-id` браузерного ответа с `security.same_origin_rejected`. В событии смотреть `expectedOrigin`, `headerSource` и `reason`; cookie и CSRF token в логи не пишутся. При external TLS expected origin должен быть `https://...`, а не internal CMDBuild URL.

## SLI и alert inputs

Кандидаты SLI:

- readiness success rate из `/health/ready`;
- CMDBuild upstream latency/error rate из readiness и `cmdp_cmdbuild_rest_*`;
- Redis availability из `/health/redis` и `cmdp_redis_errors_total`;
- HTTP error rate из `cmdp_http_requests_total`;
- runtime cache hit/miss/build duration из `cmdp_runtime_cache_*`;
- template execution error rate из `cmdp_template_run_errors_total`;
- execution throttling из `cmdp_execution_throttled_total`.

Предлагаемые alerts:

- `/health/ready` остается non-ready два scrape intervals подряд.
- Redis required mode включен и `/health/redis` возвращает `503`.
- CMDBuild upstream readiness падает или latency резко растет.
- Template execution errors растут выше обычного baseline.
- Execution throttling держится продолжительное время.

## Типовые incidents

### Production startup падает с `app.config_invalid`

Проверить `NODE_ENV=production`, `CMDBDYNAMICPAGES_CSRF_SECRET` и `CMDP_PUBLIC_ORIGIN`. Production требует stable external CSRF secret и explicit public browser origin; internal `CMDBUILD_ORIGIN` его не заменяет.

### Runtime iframe показывает login или пустой результат

Проверить same-origin через nginx/ingress и `?root=<technicalRoot>` в ссылке. Добавить `json=true` в ссылку просмотра: выбор данных тот же, что для HTML и D2. Совпавший опубликованный снимок выдаётся без вызова CMDBuild даже при отсутствующей или истёкшей cookie. Только при отсутствии снимка включается защищённый путь: `401 cmdbuild_session_invalid` означает, что нужно войти заново; `403 technical_schema_access_denied` — проверить права чтения технической схемы выбранного root; `403 data_access_denied` — проверить права чтения бизнес-данных. После защищённого `403` снимок повторно не ищется. Для поиска события в структурированных логах использовать заголовок ответа `X-Request-ID`.

### Static snapshot отсутствует или недоступен

**«Перечитать снимок»** только загружает сохранённый результат и доступно без входа. Вошедший читатель, которому доступен запуск шаблона, может пересчитать отчёт для себя под своей сессией CMDBuild. **«Обновить общий снимок»** доступно только если явно разрешено в настройках публикации и у текущей сессии есть то же право CMDBuild, что и на публикацию из Designer. Не требуется быть автором прошлой публикации. Право повторно проверяется перед записью. Подтверждённая замена доступна остальным при открытии или перечитывании снимка. Результат зависит от прав инициатора на карточки; включайте общий режим только для данных, которые допустимо показать всем.

В обоих режимах используются параметры из открытого снимка, в том числе при `ignore`. При конфликте перечитайте снимок перед повтором. Отказ в доступе и неполный расчёт не должны менять публичный снимок. Сопоставляйте события `snapshot.refresh_*` по `X-Request-ID`. Если исход запроса неясен из-за ошибки транспорта или хранилища, сначала перечитайте снимок и только затем решайте, повторять ли общую запись.

Проверить публичный `GET /cmdbuild/custom-api/public-snapshots/<code>/run` с теми же `root`, кодом и параметрами, что в ссылке просмотра. Для `exact` дизайнер передаёт `snapshotParams`: URL-кодированный JSON-массив типизированных пар, например `[["enabled",false],["site",42]]`. Копируйте ссылку из дизайнера, не преобразуя значения в строки. При отсутствии снимка API возвращает `snapshotFound=false`.

Ключи версии 3 используют технический класс шаблона и Code; доступ проверяется по поколению отзыва. Старые снимки не мигрируют: нужные отчёты переопубликуйте явно. Используйте один пишущий экземпляр BFF на контур и Redis с гарантией сохранения подтверждённых записей (AOF с `appendfsync always` или эквивалент), без чтения с отстающей реплики. При восстановлении старой резервной копии Redis задайте новый `CMDBDYNAMIC_REDIS_KEY_PREFIX` до открытия публичных маршрутов. При откате не открывайте публичные маршруты, пока старые ключи не удалены из пространства имён.

`503 snapshot_revocation_unavailable` означает, что BFF не начал запись в CMDB. Если подтверждение `MSET` потерялось, маркеры могли сохраниться в Redis. `409 snapshot_revocation_pending` на Publish означает, что маркер блокирует публикацию. `snapshotRevocationPending: true` в ответе на изменение означает, что отзыв не подтверждён или не завершён; `200` при этом подтверждает запись в CMDB, а `502` может скрывать уже применённую запись. Не повторяйте запись с неизвестным результатом.

Скопируйте `diagnostics.snapshotRevocation` из Designer или ответа API. Поля `phase` и `templateOutcome` отличают сбой до записи в CMDB от сбоя завершения отзыва. `markerOutcome: not_sent` подтверждает, что команда записи маркера не отправлялась; `unknown` не подтверждает ни запись, ни её отсутствие. При `backoff` ищите первичный сбой по `rootFailure.incidentId`, иначе по `incidentId`, если он есть. События пишутся и при выключенном режиме захвата. В `app.started.redis.commandTimeoutMs` указан фактический таймаут; успешный `/health/live` не проверяет Redis. Если `X-Request-ID` не найден в логе backend, проверьте журнал шлюза и нужный экземпляр backend.

`markerOutcome: rejected` означает, что Redis явно отклонил `MSET`. Эта попытка не оставила маркеры отзыва.

1. Найдите `snapshot.revocation_attempted` по `X-Request-ID` исходного изменения и ID операции в `diagnostics.snapshotRevocation`. Если известен только `409` от Publish, ищите исходное изменение по затронутым root и коду. До `MSET` журнал записывает `requestId`, `operationId` и все `stateKeys`. `snapshot.revocation_started` появляется после подтверждения записи маркеров. По тем же ID найдите `snapshot.revocation_unavailable`, `snapshot.revocation_pending` или `snapshot.revocation_finished`. При `previous_revocation_pending` ищите предыдущие операции по `blockingOperationIds`. Отсутствие итогового события само по себе не доказывает, что запись не отправлялась.
2. Приостановите записи и публикации для всех затронутых кодов, дождитесь завершения незаконченных записей в CMDB. Под сессией редактора или администратора проверьте фактическую карточку и версию, при переименовании оба кода, при удалении отсутствие карточки. Если исход записи установить нельзя, не меняйте маркеры.
3. На настроенном Redis primary в нужной базе выполните `WATCH` для всех ключей из журнала, затем `GET` на том же соединении. Продолжайте, только если каждый ключ содержит ровно `pending:<operationId>`. Через `MULTI`/`EXEC` атомарно замените все значения на `ready:<operationId>`. При расхождении, отмене или потере подтверждения `EXEC` остановитесь и сверьте состояние и более новые операции. Не восстанавливайте прежнее поколение вручную и не копируйте кэшированные payload.
4. После сверки возобновите запись. При необходимости явно переопубликуйте только проверенную сохранённую версию и проверьте её через публичный API снимка.

При `409 template_version_conflict` сохранённая версия больше не совпадает с
базовой версией редактора. Черновик остаётся в редакторе; сохранение и публикация
не повторяются автоматически. Сопоставьте правки с актуальной версией перед
новым сохранением. Для диагностики используйте идентификатор запроса, этап
записи и оба хеша из технического блока. При конфликте публикации старый снимок
не записывается.

Если ссылка просмотра или публичный API снимков возвращает HTTP `503` с `reason=snapshot_storage_unavailable`, проверить `/health/redis` и структурированные логи по `X-Request-ID`. Ошибка поиска не означает отсутствие снимка и не запускает защищённый путь. Если снимок найден, но `d2=true` возвращает `403`, проверить, был ли он опубликован с `publish.publicD2Source=true`.

### Запись подтверждена, чтение не подтверждено

**«Снимок записан.»** подтверждает запись (`POST /templates/{code}/publish`), но не доступность отчёта. Designer проверяет ссылку отдельным `GET /cmdbuild/custom-api/public-snapshots/{code}/run?cmdpTableShell=1` с теми же `root` и типизированными параметрами публикации. **«Отчёт доступен по ссылке.»** означает, что `cache.snapshotRevision` в ответах `GET` и `POST` совпал. Если снимок отсутствует (`snapshotFound=false`) или вернулась другая ревизия, сверьте ссылку, ревизию и параллельные публикации перед новой записью.

При `503 snapshot_storage_unavailable` с `diagnostics.snapshotStorage.phase=snapshot_read` и `cause=timeout` Redis не ответил за указанные `timeoutMs`. Это сбой чтения, а не отказ записи. Нажмите **«Повторить проверку чтения»**: кнопка повторяет только `GET`. Не публикуйте повторно для устранения таймаута. При работе через API сначала повторите публичное чтение с исходным `root` и `snapshotParams`, затем сравните `cache.snapshotRevision` с подтверждением записи.

При `cause=backoff` сверяйте `diagnostics.snapshotStorage.rootFailure`: там указаны первичная категория, время сбоя и `incidentId`. Найдите `redis.unavailable` с этим ID на BFF: событие содержит тип операции и исходный `requestId`, если операция выполнялась в запросе. Сам `backoff` не отправляет команду в Redis.

При `phase=snapshot_commit` или `snapshot_source_check` найдите `snapshot.commit_failed` по `incidentId` или ID запроса. `snapshot_source_check` означает, что проверка общего источника завершилась ошибкой до записи снимка. Для `snapshot_commit` значение `operation=tls_ca` означает, что файл CA для TLS не удалось прочитать, `TIME` относится к подготовке записи, а `EVAL` к отправленной записи. При `snapshot_commit_outcome_unknown` перед повтором проверьте опубликованную ревизию.

Если таймаут повторяется, проверьте `/health/redis`, задержку Redis и путь от BFF до Redis. `CMDBDYNAMIC_REDIS_TIMEOUT_MS` задаёт таймаут команды Redis в миллисекундах (по умолчанию `2000`), а не дедлайн расчёта отчёта. Если измерения обосновывают изменение, задайте значение в env-файле deployment и пересоздайте только BFF с теми же Compose-файлами и overlays, которые использовались при развёртывании. Для базового Compose:

```bash
docker compose --env-file .env -f docker-compose.runtime.yml up -d --no-deps --force-recreate cmdbdynamicpages
```

`docker compose restart` не применяет изменённые переменные окружения. После пересоздания проверьте `/health/redis`, `/health/ready` и перечитайте исходную ссылку до решения о новой публикации.

### Большая таблица

В «Итоговых данных» включите постраничный просмотр для нужной таблицы. **По выбранному объекту → Фильтровать по колонке** строит список из уникальных непустых значений однозначного поля источника, даже если оно не отображается в отчёте. Для прямой выборки карточек Designer читает атрибуты класса, доступные текущему пользователю. Для сопоставления или выборки с явно заданным набором полей доступны только поля самого результата. Откройте «Расширенные настройки», если нужны отдельный источник, другая подпись, сопоставление с другим полем или передача ключа в существующий параметр динамической выборки. Колонки с ключами группировки сохраняют значения, остальные поддерживают уникальные значения, счётчик и связанные поля. Исходные записи открываются отдельно и постранично.

В опубликованном снимке первые 10 вариантов видны сразу при открытии фильтра. Поиск идёт по всему индексу снимка, выдаёт по 10 вариантов и не обращается к CMDBuild. Строки отчёта загружаются после выбора.

В большой таблице с группировкой **Сводка / Строки** переключает группы и исходные видимые строки того же результата. Выбранный объект, строка поиска, сортировка и размер страницы сохраняются; открывается первая страница. Переключение читает существующий индекс, не пересчитывает отчёт, не меняет снимок и не раскрывает скрытые колонки. В динамическом отчёте переключатель доступен после загрузки выбранной таблицы. Если срок действия результата истёк, откройте таблицу заново вручную.

В браузер отправляется по 50 записей, максимум 100 за запрос. Размер определяет настройка **Строк на странице**; для снимка применяется значение на момент последней публикации или общего пересчёта. Общий бюджет исходных строк на постраничную таблицу задаёт `executionLimits.maxPagedRows`. Если число строк равно бюджету, набор считается полным только при подтверждённом конце. Лимиты CMDBuild, связей и времени действуют независимо.

Ссылки из режима **Визуализация → Ссылка** в большой таблице вычисляются при формировании результата. Если старый статический снимок не сохранил данные исходной карточки для подстановки `${mysource.sourceId}` или `${mysource.sourceClass}`, заново опубликуйте его либо выполните разрешённое обновление общего снимка. Настройки шаблона менять не нужно. Перечитывание страницы не пересчитывает ссылки.

#### Какой лимит менять

Настройки выполнения сохраняются для выбранного корня CMDBuild. Изменение действует со следующего выполнения без перезапуска BFF и не меняет уже опубликованный снимок. В API администратор с правом `admin_classes_modify` сохраняет только нужные поля через `PUT /cmdbuild/custom-api/config?root=<root>&scope=execution` с CSRF-токеном; тело: `{"runtimeConfig":{"executionLimits":{"maxPagedRows":15000,"maxSelectionScanRowsDefault":15000}}}`. Проверьте значения через `GET /cmdbuild/custom-api/config?root=<root>`. При `422 runtime_config_invalid` настройки не записаны: исправьте поля из `errors`. Старые переменные окружения для лимитов задают начальные значения, а не потолки для сохранённых настроек.

| Что ограничено | Настройка | По умолчанию / защитный потолок |
| --- | --- | --- |
| Карточки, прочитанные при выборке до фильтрации | `maxSelectionScanRowsDefault`, `maxSelectionScanRowsMax` | 10 000 / 50 000; потолок 100 000 карточек |
| Отправленные REST-чтения CMDBuild, включая списки, отдельные карточки и связи | `maxRestCallsDefault`, `maxRestCallsMax` | 250 / 1 000; потолок 10 000 вызовов |
| Строки обычного отчёта | `maxRowsMax` | 2 000; потолок 10 000 строк |
| Общий набор строк постраничной таблицы | `maxPagedRows`, строго больше `maxRowsMax` | 10 000; потолок 50 000 строк |
| Строки в одном ответе браузеру | `reportPageSize` | 50; потолок 100 строк |
| Время выполнения в BFF | `executionTimeoutMs` | 60 000 мс; диапазон 1 000–300 000 мс |

Для 15 000 строк выберите постраничный режим и задайте `maxPagedRows` не ниже 15 000. Проверьте, что `maxSelectionScanRowsMax` позволяет прочитать весь нужный набор; фильтрация может потребовать прочитать больше карточек, чем попадёт в результат. Сохранённые лимиты шагов Object Flow не меняются. Не повышайте REST-бюджет вместе с бюджетом строк «на всякий случай»: проверьте `restCallsByOperation` в диагностике `maxRestCalls`. Рост `cards` или `relations` часто означает отдельное чтение на строку; сначала сузьте выборку или уберите ненужное обогащение. После публикации прочтите снимок с теми же `root` и параметрами, сравните ревизию и проверьте последнюю страницу.

`executionTimeoutMs` не меняет `CMDBDYNAMIC_REDIS_TIMEOUT_MS` (одна команда Redis), `CMDBUILD_REQUEST_TIMEOUT_MS` (один запрос к CMDBuild) или `CMDP_NGINX_CUSTOM_API_READ_TIMEOUT` (ожидание данных от BFF в комплектном nginx, по умолчанию `70s`). Браузер или внешний proxy также могут завершить ожидание раньше BFF. При таймауте сверьте `X-Request-ID` и источник ошибки: JSON BFF с `diagnostics.limits`, `snapshot_storage_unavailable` с диагностикой Redis или ошибка внешнего proxy. Если ответ на публикацию потерян, сначала перечитайте снимок; не повторяйте запись автоматически.

Публикация и оба режима пересчёта возвращают HTTP `422` с `reason=code=table_result_incomplete`, если расчёт неполный или превышен лимит, включая REST-бюджет. Это относится к обычным, смешанным и постраничным результатам. Ошибки индекса сохраняют код `large_table_*_limit` или `table_view_too_large`. Ответ `snapshot_refresh_incomplete` без диагностики лимитов означает, что шаблон или снимок-кандидат не готов: проверьте валидацию и настройки публикации, не повышая лимит.

В `diagnostics.limits` найдите итоговую таблицу (`table`), фазу (`phase`) и, если указаны, шаг Object Flow, имя лимита, источник настройки, ключ и фактический лимит. Фазы: `selector` (варианты выбора), `rows` (расчёт отчёта или строк постраничной таблицы), `index` (индекс таблицы), `commit` (ожидание блокировки, финальная проверка, проверка дедлайна в Redis или создание личного представления). По этим данным сузьте отчёт, проверьте настройку или пагинацию upstream. Список содержит не более 16 плоских записей; положительный `diagnostics.omittedCount` показывает, сколько записей не вошло. Чувствительные метки маскируются в API и структурированных логах. Сопоставляйте их по `X-Request-ID`.

Сопоставляйте счётчики только в указанной единице (`unit`). Например, при чтении 10 000 карточек и общем числе 10 001 по метаданным `maxSelectionScanRows` показывает `observed=10000` и `total=10001`: это не подтверждает 10 001-ю строку результата. Если при лимите 1 вернулась одна связь, а метаданные подтверждают две, возвращается `limit_exceeded`, `observed=1`, `total=2`. Без подтверждённого конца той же полной страницы возвращается `completeness_unconfirmed`, а неизвестный `total` опускается. `maxRestCalls` считает вызовы чтения движка, без сетевых повторов одного чтения и без вызова, отклонённого до отправки.

Истечение дедлайна имеет приоритет над превышением лимита, если запись не отправлялась или Redis подтвердил отказ по дедлайну. В этом случае возвращается HTTP `504`: `draft_preview_timeout` для публикации и `snapshot_refresh_timeout` для пересчёта. Перед изменением индекса или снимка Redis проверяет собственное время, поколение и, если применимо, ревизию. Запись `executionTimeoutMs` / `deadline_exceeded` с `source=runtime-settings` и `configKey=executionTimeoutMs` сохраняется даже при переполнении списка. Для таймаута на фазе `commit` поле `table` равно `""`, поля шага отсутствуют. При `422` и `504` публичный снимок не заменяется, личное представление не создаётся. Проверьте прежнюю ревизию и её данные через публичный API.

HTTP `503` с `reason=code=snapshot_commit_outcome_unknown` означает, что публикация или общий пересчёт отправили запись в Redis, но не получили однозначного ответа. Backend не повторяет запись и не включает общую паузу Redis из-за потери подтверждения. Нажмите **«Проверить текущий снимок»**: интерфейс перечитает публичный снимок с исходными root, шаблоном и параметрами. Сравните ревизию и данные. При ошибке чтения повтор останется заблокирован; подтверждённое чтение разрешает новое ручное действие без автоматической записи. Новая ревизия не доказывает, кто её записал. При работе через API выполните такое же чтение и сравните `cache.snapshotRevision` перед новым запросом записи. Если чтение тоже не удаётся, проверьте `/health/redis` и сопоставьте логи по `X-Request-ID`.

Перед публикацией Designer вызывает `GET /templates/{code}/publish`. Он отправляет полученный `publishBaseline` только если шаблон и черновик не изменились. Клиенты API также обязаны получить baseline для тех же root, шаблона и параметров. Если этот `GET` возвращает `503 snapshot_storage_unavailable` с `diagnostics.snapshotStorage.phase=publication_baseline`, запрос на публикацию не отправляется, хотя шаблон мог быть сохранён. При `cause=timeout` проверьте задержку Redis и указанный `timeoutMs`. Backend атомарно сверяет поколение и предыдущее состояние ключа, в том числе при первой публикации. При `409 snapshot_publish_conflict` перечитайте текущее состояние и решите, нужна ли новая публикация; не повторяйте старый запрос. Ошибка чтения CMDBuild до записи (`502 snapshot_refresh_data_unavailable`) и явный отказ Redis запустить команду `EVAL` по ACL (`503 snapshot_storage_unavailable`) означают, что запись не выполнялась. Ошибка уже запущенного скрипта `EVAL` может оставить исход неопределённым.

Если в Redis используется ограничительный ACL, учётной записи backend нужна команда `TIME` в дополнение к уже разрешённым командам снимков. Она используется перед отправкой записи и внутри атомарного `EVAL` для проверки дедлайна.

Публичный поиск, строки и детали доступны только для итоговой таблицы отчёта. В личном и общем режиме пересчёт не выдаёт результат по устаревшей ревизии снимка. При `409` перечитайте снимок или снова откройте таблицу. События `report.table_prepared` и `report.table_page_failed` сопоставляются по `X-Request-ID`.

Публикация и пересчёт используют один бюджет REST-чтений на обычный результат, варианты фильтра и постраничные строки. При сбое чтения Runtime settings публикация, пересчёт и подготовка новой динамической страницы или вариантов возвращают `502 report_runtime_config_unavailable` до чтения данных отчёта. При недоступной по правам карточке настроек динамический Viewer возвращает `403`. Готовые страницы не пересчитываются. Перед повтором проверьте класс настроек и ответ CMDBuild по `X-Request-ID`.

### Чтение источников отчёта

Задайте в шаблоне `"execution": { "requireSourceRestriction": true }`, чтобы широкая бизнес-выборка `selectCards` отклонялась до отправки запроса списка карточек без фильтра. Если настройка отсутствует или равна `false`, действуют обычные лимиты. Лимит строк или сканирования сам по себе не ограничивает источник. Отдельно объявленный компактный селектор класса по-прежнему может загружать варианты в пределах своих лимитов.

Используйте прямое типизированное условие, например `{ "path": "Site", "op": "equals", "compareAs": "id", "value": 41 }`. ID ссылки и её отображаемая подпись не взаимозаменяемы. CMDBuild может применить равенство по ID карточки (`_id`/`Id`), целому числу и логическому значению при совместимых метаданных. Если хотя бы одна ветка OR выполняется только локально, вся группа остаётся локальной; отдельное безопасное условие AND по-прежнему может сузить чтение. Не рассчитывайте, что сравнение текста сузит REST-выборку: должны сохраняться правила сравнения регистра и отображаемых значений. В таблице с выбором ключа ограничения по `Code` и `_id` сохраняются, если ключ можно связать напрямую с источником.

В «Группе объектов» условие «Равно» или «В списке» по прямому строковому полю (например, `Code`) может ограничивать чтение в CMDBuild, если включить «Учитывать регистр». Включайте флажок только для точного совпадения. Без него сохраняется прежнее сравнение без учёта регистра; «Содержит», регулярное выражение, отрицания и пути через связи сами по себе чтение не ограничивают. Подсказка в редакторе показывает возможность передачи, а фактическое решение зависит от значения при выполнении.

Для прямого поля типа `ipAddress` точное `equals` с IPv4 без маски в канонической записи передаётся как REST `equal`. Условия CIDR и диапазонов остаются локальными.

Если правое значение фильтра состоит из одного необязательного параметра, например `${param.is}`, можно включить **«Если параметр не задан — пропустить условие»**. Сначала применяется значение по умолчанию, если оно есть. Без значения пропускается только отмеченное условие, остальные фильтры сохраняются. Если пропущен единственный фильтр и включено **«Требовать ограничение источника»**, запрос карточек не отправляется без другого допустимого ограничения. В диагностике указываются имя параметра и номер условия, но не его значение.

Сравнение по ID с оператором `in` принимает массив или список через запятую. При `422 report_source_filter_invalid` исправьте значения на положительные целые ID без ведущих нулей. Для выборки из результатов другого шага BFF может объединить до 20 разных ключей равенства с общими условиями в один REST-фильтр и затем сопоставить строки каждому входу по исходным правилам. Ограничение длины запроса и постраничное чтение сохраняются.

При HTTP `422 report_source_restriction_required` раздел «Извлечение» показывает выборку, причину и, когда определено конкретное условие, его номер и поле. Эти сведения доступны и в `diagnostics.sourceRead`, без значений условий. Добавьте условие, которое можно передать в CMDBuild, или опору на конкретные карточки; повышение лимита не устраняет ошибку. При отказе CMDBuild применить фильтр backend не повторяет чтение без фильтра. В предпросмотре `result.trace[].sourceRead` показывает режим (`filtered`, `anchored`, `bounded` или `broad`), `upstreamCount` (прочитанные карточки или связи), `localCount` (оставшиеся строки) и причину (`reason`), если она указана. Даже при фильтрации на стороне CMDBuild могут действовать локальные условия и лимиты выполнения.

Успешные идентичные ограниченные REST-чтения могут переиспользоваться в памяти одного расчёта под текущей сессией, в том числе между фазами публикации или пересчёта. `maxRestCalls` учитывает фактически отправленные логические чтения, а не обращения к уже прочитанным данным. Проверка на локальном mock API:

```bash
node --test --test-name-pattern='source read' tests/api/report-publication-review.test.mjs
```

Динамический отчёт с включённым кэшем также может переиспользовать **подтверждённо полный** набор `selectCards` между запросами с тем же REST-фильтром, полями и сессией. Параметры только локального условия (например, CIDR) не разбивают кэш источника. Строгая политика `requireSourceRestriction` действует до обращения к этому кэшу. Черновики и публичное чтение снимков его не используют; публикация и обновление снимка могут использовать только явно разрешённый общий кэш источников.

Designer показывает TTL кэша в часах, по умолчанию и не более **600 часов (25 суток)**. В Spec срок сохраняется целыми секундами в `cache.ttlSeconds`; ранее заданные значения не меняются. `CMDBDYNAMIC_TEMPLATE_CACHE_TTL_HOURS` задаёт дефолт для шаблонов, в которых нет сохранённого TTL. При долгом TTL данные или результаты прежних прав могут сохраняться до обновления кэша либо его истечения. На срок хранения опубликованного статического снимка настройка не влияет.

Кэш источника требует Redis 7.4+. Личный кэш источника использует тот же `ttlSeconds`, что у отчёта. При попадании срок не продлевается; производный результат не живёт дольше источника. Полный многостраничный набор сохраняется только после двух независимых чтений с одинаковыми страницами, порядком строк и значениями. Это проверка совпадения, а не гарантия единой ревизии CMDBuild. Оба прохода учитываются общим бюджетом REST и временем выполнения. При `source_changed_during_scan` или `source_verification_unavailable` источник и производный результат не сохраняются. Явный отказ в доступе прерывает расчёт.

Принятое ручное обновление сменяет поколение источника для текущей сессии. Обычный и постраничный отчёты возвращают `503 runtime_cache_unavailable`, если Redis не подтвердил смену поколения. Лимиты: 20 000 карточек и 8 МиБ на запись, 64 МиБ на namespace BFF. При недоступности Redis или неподдерживаемом TTL обычное чтение работает без кэша источника. В JSON смотрите `sourceCache`: `hit`, `miss` или `bypass` с причиной и числом сэкономленных REST-запросов за один обычный проход. При попадании в кэш самого отчёта эта диагностика относится к расчёту, который его построил.

**Включение общего кэша источников.**

По умолчанию кэш источников личный. Для включения общего кэша задайте переменные в production env, который передаётся в `docker-compose.runtime.yml`:

| Переменная | По умолчанию | Назначение |
| --- | --- | --- |
| `CMDBDYNAMIC_SHARED_REPORT_SOURCE_CLASSES` | пусто | Технические имена классов CMDBuild через запятую. Пустой список отключает общий кэш источников классов. |
| `CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE` | `0` | `1` включает общий кэш динамических результатов для проверяемых зависимостей. Включайте только там, где право чтения класса открывает **все** его карточки, а право чтения домена и обоих конечных классов открывает **все** связи этого домена. Не включайте при ограничениях на отдельные строки или связи. Режим «Только проверка прав» требует все используемые поля; «Проверка видимости полей» разделяет кэш по доступным полям. Настройка не меняет доступ к статическим снимкам и не включает общий кэш источников. |
| `CMDBDYNAMIC_SHARED_REPORT_SOURCE_FRESHNESS_SEC` | `3600` | Максимальный возраст общего источника в секундах, при котором его можно переиспользовать как свежий. |
| `CMDBDYNAMIC_SHARED_REPORT_SOURCE_RETENTION_SEC` | `86400` | Срок хранения общей записи в Redis в секундах. Наличие записи не означает, что она свежая; попадание не обновляет её возраст. |

Для общего кэша **источников** указывайте только точные имена, без wildcard. Добавляя класс, эксплуатация подтверждает, что пользователи одной группы и одного арендатора CMDBuild видят одинаковые строки и поля. Сверьте видимость в представительных сессиях до включения и после изменения прав или схемы. Если одинаковую видимость подтвердить нельзя, оставьте источник личным. Без новой политики результат, построенный на общих источниках, кэшируется персонально (`privateUser`). Устаревший параметр `CMDBDYNAMIC_SHARED_REPORT_SOURCE_DOMAINS` можно удалить: backend его не использует.

Перед включением `CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE` проверьте обычные и постраничные отчёты под разными учётными записями. Кэшируются только результаты с подтверждёнными зависимостями. Группировка, агрегаты и D2 используют те же права на источники и дополнительные поля, от которых зависит их расчёт. Если происхождение полей или схема D2 не подтверждаются, блок не выдаётся из общего кэша; для неподдерживаемого шаблона выберите персональный режим.

Вызов сохранённого отчёта: в исходном шаблоне объявите именованный результат с полями и ключами, затем добавьте операцию «Вызвать отчёт» в шаблон диаграммы. Вызов берёт текущую сохранённую версию в том же корне, передаёт параметры и не использует опубликованный снимок. Версия с несовместимым контрактом требует пересохранить привязку. Вложенные вызовы и использование результата вызова в постраничной таблице не поддерживаются.

У вызываемого отчёта и локальных операций диаграммы раздельные лимиты REST. В `reportCall` видны запросы за данными (`restCalls` / `restLimit`) и отдельно запросы проверки прав (`accessRestCalls` / `accessRestLimit`). Проверка прав до и после чтения имеет одинаковый потолок на каждую проверку; обе входят в таймаут дочернего отчёта. При включённой политике проверки классов и полей неподтверждённый доступ останавливает вызов, в том числе без кэша. Предпросмотр черновика не читает и не прогревает кэш экспорта.

Команда «Обновить» перечитывает данные вызванных отчётов. «Обновить для меня» не читает и не перезаписывает общий кэш дочерних экспортов. Полный пустой экспорт остаётся пустым набором. При несовместимом изменении схемы используйте «Перепривязать экспорт» и проверьте параметры перед сохранением. При переносе между контурами сначала импортируйте и активируйте дочерний отчёт под тем же кодом, затем импортируйте родительский.

Для отчёта с вызовом другого отчёта используйте динамическую публикацию. Сервер отклоняет создание публичного снимка, общее обновление и пересборку через очистку кэша с кодом `snapshot_report_call_unsupported`. Перед обновлением инсталляции найдите уже опубликованные шаблоны с шагом `callReport` и адресно отзовите их снимки: деактивируйте шаблон или сохраните его в динамическом режиме. Затем проверьте, что старые публичные URL отчёта, страниц и D2 не отдают снимок, а независимые снимки остались доступны. Без подтверждённого списка таких шаблонов и результата отзыва обновление этого контура не завершайте. Общий Redis-префикс менять не нужно.

Если сессия сообщает доступных арендаторов, но не подтверждает активного, готовые результаты не переиспользуются между пользователями. Обычный API сообщает `cache.reason=active_tenant_unconfirmed`; запрос читает данные под текущей сессией.

Открытая большая таблица переиспользует проверку доступа в рамках привязанного к сессии `viewId` до двух минут без продления. Листание, поиск и детали группы не перепроверяют права на данные и не читают карточки заново. Отзыв прав применяется при следующем открытии результата; изменённая версия шаблона или очищенное поколение кэша прекращают действие старого просмотра.

В **Публикации** команда **Очистить кэш для шаблона** меняет поколение динамического отчёта для всех параметров и пользователей; другие шаблоны не затрагиваются. Для статического отчёта команда пересобирает существующий снимок напрямую из CMDBuild. При точных параметрах заменяется только выбранный снимок, а при игнорировании параметров заменяется общий. Прежняя версия остаётся доступна до успешной записи. Прогон черновика не изменяет данные по ссылке.

При включённом Redis очистка и финальная запись шаблона используют общий межпроцессный барьер. При `409 template_cache_mutation_busy` дождитесь завершения конкурирующего действия и перечитайте шаблон. Если барьер недоступен, сервер не начинает запись. При неподтверждённом исходе пересборки не повторяйте её, пока Designer не проверит ревизию опубликованного снимка.

Требование Redis 7.4+ и лимиты кэша источников выше сохраняются. Промах, обход кэша, устаревшая запись или ошибка Redis не разрешают повторить чтение без фильтра: запрос в CMDBuild сохраняет исходные фильтры или привязку к карточкам и выполняется под текущей сессией с действующими лимитами. Смотрите `sourceCache` (`status`, `reason` при наличии, `savedRestCalls`) отдельно от `cache.status` и `cache.scopeMode`. При попадании в кэш результата диагностика может относиться к расчёту, который его построил. Проверяйте переиспользование источника при промахе кэша результата, а ошибки сопоставляйте по `X-Request-ID`, не записывая в логи ключи Redis или данные источника.

При общем кэше источников персональный ключ результата не заменяет проверку прав на классы и поля. Отчёты, зависящие от связей, пересчитываются под текущей сессией вместо выдачи готового результата из кэша. Строго ограниченные источники не отправляют пробные запросы к карточкам без фильтра для проверки права на переиспользование.

При настроенном `visibilityHash` исходные строки не переиспользуются, даже если BFF использует приватный кэш результата. Для постраничного отчёта `cache.status=refresh-wait` с `nextRefreshAllowedAt` означает, что данные ещё не обновлены. `503 runtime_cache_unavailable` означает, что смена поколения не подтверждена. Viewer оставляет текущие строки; повтор запускается вручную. Обычное чтение не начинает интервал ожидания.

Принятое обновление обычного отчёта с кэшем заменяет поколение результата. Если проверка источника не позволяет сохранить новый результат, следующий запуск пересчитывает отчёт и не возвращает прежнее поколение. В постраничном Viewer отчёт заменяется только после загрузки нового каркаса и первых страниц активных таблиц. При отказе в доступе защищённые строки убираются.

Перед выкладкой проверьте, нет ли в сохранённых динамических шаблонах двух селекторов больших таблиц с привязкой к одному параметру. Оставьте привязку только у одного селектора и сохраните шаблон в Designer. Выведите старые экземпляры BFF из обслуживания до переключения трафика на новую версию. Очищать Redis не нужно. Если BFF не смог достоверно прочитать настройки, сохранение «Лимитов выполнения» не меняет карточку настроек.

Для обновления политики доступа сначала выключите `CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE` на старых экземплярах или выведите их из обслуживания. Новая версия ключей обслуживает динамические результаты и индексы; ранее выданные динамические `viewId` нужно открыть заново. Старые записи истекают по TTL, кэш источников и опубликованные снимки не очищаются. При откате оставьте общий кэш по классам выключенным. Перепроверьте и адресно пересоберите снимки отчётов, затронутых ошибками объединений или сопоставления полей; если конкретный снимок содержит закрытые данные, снимите с публикации только его до пересборки.

### Cache не обновляется

Проверить template cache settings, `RuntimeConfigJson.runtimeCache.refreshCooldownSec`, runtime response `cache.refreshAllowedAt`, а также тип запроса: read-only `GET run` или CSRF-protected `POST run` с `forceRefresh=true`.

Успешный `cache.status=bypass` с `cache.reason=access_probe_unconfirmed` означает, что проверка не подтвердила возможность использовать кэш. Результат прочитан под текущей сессией с теми же лимитами, без чтения и записи кэша результатов. Принудительное обновление не отменяет это решение.

Динамические отчёты с чтением связей используют `cache.scopeMode=privateUser`, даже если для шаблона включён общий кэш. Повторное чтение возможно только для того же пользователя и контекста доступа и не продлевает срок записи. Изменение прав на связи в CMDBuild может стать заметно только по истечении срока или после принудительного обновления. При повторном расчёте явный отказ CMDBuild в чтении данных завершает запрос ошибкой без выдачи прежнего результата.

Явный отказ также отзывает приватную запись: расчёт, начатый до отзыва, не может её восстановить. При настроенном `visibilityHash` первая страница карточек не считается доказательством общей видимости. Если проверка не покрывает весь набор, доступный расчёту, используется приватный кэш.

### Designer не сохраняет templates

Проверить CMDBuild CRUD grants на technical classes, same-origin headers, `X-CMDBDynamicPages-CSRF` и `Content-Type: application/json`.

Если ответ содержит `State-changing custom API calls require a same-origin Origin or Referer header.`, проверить в browser Network, что `Origin` и `Referer` имеют `CMDP_PUBLIC_ORIGIN`, а не internal upstream hostname. Если same-origin проверка проходит, следующей ожидаемой проверкой будет валидный `X-CMDBDynamicPages-CSRF`.
