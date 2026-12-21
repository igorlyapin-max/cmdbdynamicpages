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

1. В текущей сессии проверьте `rolePrivileges.admin_classes_modify=true` и явное `data._can_read=true` в ответе `GET /cmdbuild/services/rest/v3/classes/Cst_QueryToolConfig` (подставьте класс конфигурации своего корня). Чтения карточки недостаточно. Для сохранения политики нужны также права на создание новой или изменение существующей карточки конфигурации.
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

### Открытие отчёта по URL

Для динамического отчёта в подсказке «Обновить» найдите **ID открытия отчёта**.
Включите захват на нужном корне **до открытия** ссылки. В Designer в разделе
«Диагностика» найдите записи по этому ID. Для подтверждённой сессии сопоставьте
`report-open.shell` (страница Viewer), `report-open.run` (запуск) и, если нужны,
`report-open.options`, `report-open.dependents`, `report-open.rows` (выбор и данные).
Этапы привязываются к открытию до 10 минут в рамках одного захвата и сессии.
В журнале backend ищите `reportOpenId` и событие `report.open`. Ручное обновление
получает отдельный ID. Ответ HTTP 200 для страницы Viewer не означает, что строки загружены.

#### Возврат к выгруженной вкладке

Обычное переключение вкладок не запускает отчёт. Если браузер выгрузил документ
из памяти и при возврате сообщил `document.wasDiscarded === true`, Viewer показывает
«Восстановление отчёта…». При новом открытии ссылки и F5 используется исходный вид.
В iframe важен признак самого документа отчёта, а не родительской страницы.

Viewer заново открывает отчёт с теми же параметрами и проверкой доступа.
Используется обычный кэш с учётом `noCache=1`. При промахе кэша расчёт может
повториться. Для статической публикации читается текущий снимок. Ручное обновление,
публикация и выгрузка CSV не повторяются.

В `sessionStorage` вкладки сохраняются настройки просмотра: текст поиска, фильтры
и их значения, сортировка, выбранный ключ, режим «Сводка / Строки», позиция на
странице, прокрутка и масштаб диаграмм. Для CMDB model view также сохраняются
режим наследования, раскрытие классов и группировка доменов. Строки результата,
SVG и идентификаторы сессии не сохраняются. Если объект больше недоступен,
выберите его заново. При изменении параметров или контекста доступа, блокировке
хранилища или отсутствии сохранённого состояния откроется исходный вид.

При открытии страницы Viewer сразу убирает предыдущее состояние из хранилища.
Даже если F5 завершится ошибкой, старые фильтры не вернутся при следующей
выгрузке. Для проверки контекста сервер передаёт в ответе на запрос Viewer
`/run` заголовок `X-CMDP-Viewer-Context` с отпечатком параметров и контекста
доступа. Это позволяет восстанавливать вид и там, где недоступен Web Crypto.

При ошибке чтения страницы, выбора объекта или зависимых данных Viewer
показывает ошибку в соответствующих блоках. Независимые блоки остаются
доступны. Вместо автоматической загрузки всех строк нажмите «Повторить»:
отчёт откроется с сохранёнными фильтрами и текущими настройками остальных
блоков. Чтобы сбросить настройки, нажмите F5. При отказе в доступе или
изменении прав во время чтения Viewer убирает весь результат.

В режиме захвата для подтверждённой сессии ищите `openReason=discard` в
`report-open.run` и результат в `report-open.browser` с тем же ID открытия.
`restored` означает восстановление, `partial` — часть настроек пропущена,
`skipped` — открылся исходный вид, `failed` — ошибка открытия.
Например, `selection` означает сброс выбора, `page` — переход на доступную
страницу, `storage` — недоступность хранилища. Подтверждение браузера не
содержит введённые значения. Для публичного снимка подтверждение не отправляется.

«Вид восстановлен частично» не означает, что запись диагностики обрезана.
В деталях указаны число восстановленных блоков и причины пропуска.
У каждой автоматической попытки `/run` при возврате к выгруженной вкладке
свой `X-CMDP-Report-Request-ID`, даже при одинаковом `X-Request-ID`.
Подтверждение браузера относится к последней попытке. По ID открытия можно
найти все попытки.

Если прокси передал нестандартный `X-Request-ID`, сервер сохраняет его в ответе
и журнале как `requestId`. Для поиска в захвате используйте отдельный UUID из
заголовка ответа `X-CMDP-Report-Request-ID` (поле `reportRequestId` того же
события HTTP). Если такого заголовка нет, используйте `X-Request-ID`.

- `route=session`: сервер получил cookie и проверяет сессию. Для динамического отчёта
  статическая публикация не требуется. Пустая выборка не означает отсутствия снимка.
- `route=snapshot`: найден публичный снимок. Явная ссылка на текущий снимок
  (`#cmdp-current-snapshot`) не переключается на динамическое выполнение.
- `route=anonymous`: cookie не дошла до HTML-запроса. При отсутствии снимка Viewer
  проверяет сессию через API. Если сессия доступна только API, ищите отдельные
  сбои по ID запроса и журнал по `reportOpenId`: у такого открытия нет подтверждённого
  этапа `shell`. Если сессии нет, откройте CMDBuild по тому же адресу и проверьте
  область действия cookie для обоих путей. Не передавайте значения cookie в диагностику.

Для сравнения без кэша добавьте `noCache=1` к динамическому URL. Это действует
на запуск и чтение страниц, не очищает сохранённые записи и не меняет права.
Если в шаблоне разрешено ручное обновление, кнопка **Обновить** остаётся
доступной, а подсказка указывает на `noCache=1`. Кнопка перечитывает данные только для текущего
просмотра (`status=refresh`, `resultStatus=bypass`). Для обновления общего
кэша откройте ссылку без `noCache=1` и нажмите **Обновить**.
При `unsupported_plan` проверьте `classAccess.accessIssue`: например,
`unproven_identity` означает, что для перехода по связи не подтверждено происхождение
класса и ID из одной карточки. Проверьте выборку-источник и пару колонок в указанном
шаге. Очистка кэша не меняет структуру выборки. При `hit` источники могут не читаться.

При `policy_changed` настройки кэша изменились во время расчёта. Запустите отчёт
повторно с актуальными настройками. В статистике за час такие отказы записи
учитываются отдельно.

### Захват обновления отчёта и ошибок больших таблиц

Включите «Основная» или «Подробная» на техническом корне отчёта и повторите
обновление динамического отчёта либо пересчёт личного или общего снимка.
В «Диагностике» введите **ID обновления** из отчёта и нажмите «Найти записи».
«Обновить статус» проверяет режим захвата, но не запускает поиск. Этапы
сервера и подтверждение браузера отображаются отдельно: успешный ответ
сервера не означает, что данные на экране заменены. Если подтверждение браузера
не дошло, результат отображения неизвестен. Если запрос не дошёл до backend,
записи может не быть: проверьте журнал шлюза по ID.

Если во время обновления общего снимка изменились поиск, фильтры или сортировка,
сервер уже мог записать новую ревизию. При подтверждённой записи и сохранении
прежней выдачи браузер передаёт `display_preserved` с причиной `snapshot_view_changed`.
Нажмите **Перечитать снимок**. Это загрузит актуальную версию без повторной
публикации. До успешного чтения повторный пересчёт недоступен.

В обоих режимах записываются этап, статус HTTP и нормализованный исход.
«Подробная» дополнительно сохраняет безопасные признаки лимитов и хранилища.
Строки отчёта, параметры и тела HTTP не сохраняются. У каждого HTTP-этапа
есть собственный Request ID для сверки с backend. Открытие отчёта, чтение
текущего снимка и публикация из Designer не начинают захват обновления.

При ошибке страницы вне обновления сначала ищите **ID открытия отчёта**.
Для отдельных запросов без привязки к открытию ищите **ID запроса**
из сообщения таблицы. В активном захвате для подтверждённой сессии сохраняются
сбои и неполные ответы `report-page.rows`, `report-page.options`, `report-page.details`.
Если проверка прав не позволила использовать кэш, запись появляется даже при HTTP 200:
`report-cache.access` для запуска отчёта или `report-page.*` для отдельной страницы.
Ищите по ID запроса. В `classAccess` видны режим, причина и число проверенных классов,
доменов и полей. В `resultCache` или `pageCache` статусы результата и источников указаны
отдельно. В «Подробной» также фиксируются успешные проверки и доступные технические
имена из `accessIssue`. Анонимные запросы не записываются.
Для публичной страницы с cookie проверка сессии для записи сбоя идёт отдельно
и не влияет на доступность снимка.

У динамической таблицы Viewer ждёт лимит выполнения из `tableView.executionTimeoutMs`
плюс клиентский запас (обычно 5 секунд). Время ожидания передаётся в
`X-CMDP-Page-Timeout-Ms` только для диагностики. `response_not_sent` означает
закрытие соединения до завершения ответа, а не доказанный таймаут. При ручном
обновлении сравните `httpRequestId` с квитанцией браузера: `request_timeout`
указывает на истечение клиентского лимита, `network_error` на потерю ответа.
В «Подробной» проверьте `execution.restCallsByOperation` и `execution.timings`:
время REST-вызовов (в том числе `relationsMs`) может входить в общее время
выборки `sourceExecutionMs`. Эти значения не суммируются.

В подсказке «Обновить» различаются расчёт и запись таблицы (`built`),
чтение кэшированного результата (`hit`) и переход по уже подготовленной
таблице (`view`). Последний не подтверждает чтение Redis. `tableCache`
показывает срок кэша таблицы, не время жизни текущего `viewId`.

**Помощник по-прежнему прерывает запрос через 60 секунд.** Проверьте в диагностике
этап и действующее значение `assistant.mcp.timeoutMs`. Сохранённые 60 секунд в
разделе «Настройки помощника» и явно заданный в окружении backend предел
`CMDP_ASSISTANT_MCP_TIMEOUT_MS_ABSOLUTE=60000` независимы. Обновление не меняет
ни одно из этих значений. При внешнем `504` проверьте таймаут внешнего прокси
на весь POST и LiteLLM на один вызов. См. [Время ожидания помощника](deployment-guide.ru.md#время-ожидания-помощника).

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
docker container inspect --format '{{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.service"}} {{index .Config.Labels "com.docker.compose.project.config_files"}}' cmdbdynamicpages-nginx
```

`npm run nginx:dev` создаёт отсутствующий контейнер или пересоздаёт свой через
`compose up -d --force-recreate --no-deps nginx`. Для повторного запуска имя
`cmdbdynamicpages-nginx` и пара «текущий проект Compose, сервис `nginx`» должны
указывать на один контейнер, а `project.config_files` должен содержать только
абсолютный путь к `docker-compose.nginx.yml` этой рабочей копии. При конфликте
или отсутствии меток команда останавливается без удаления. Уточните проект
и согласуйте освобождение имени с владельцем контейнера.

Шаблон `/etc/nginx/templates/default.conf.template` требует `CMDP_NGINX_PUBLIC_HOST`, `CMDP_NGINX_PUBLIC_PROTO`, `CMDP_NGINX_CUSTOM_API_READ_TIMEOUT` и `CMDP_NGINX_ASSISTANT_READ_TIMEOUT`. Если в логах есть `unknown "cmdp_nginx_public_host" variable`, nginx был создан не через штатный Compose или без полного environment. Восстанавливать только Nginx командой `npm run nginx:dev`; она пересоздаёт этот контейнер с тем же `network_mode: host` и портом `8088`, не затрагивая backend, Redis или CMDBuild. Затем проверить `GET http://localhost:8088/health/live`, `GET http://localhost:8088/health/ready` и `GET http://localhost:8088/cmdbuild/ui/`.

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

Проверьте same-origin через nginx/ingress и `?root=<technicalRoot>` в ссылке. Добавьте `json=true`: выбор данных тот же, что для HTML и D2. Совпавший опубликованный снимок выдаётся без вызова CMDBuild даже при отсутствующей или истёкшей cookie.

- Нет снимка и нет cookie сессии: HTTP 200 с `snapshotFound=false` и `cache.status=snapshot-miss`. Для динамического запуска войдите в CMDBuild через тот же адрес.
- Нет снимка, но cookie передана: `401 cmdbuild_session_invalid` означает, что нужно войти заново. При `403 technical_schema_access_denied` проверьте чтение технической схемы выбранного корня, при `403 data_access_denied` проверьте чтение бизнес-данных и, при строгой проверке настроек, конфигурации корня. После защищённого `403` снимок повторно не ищется. Для поиска события в структурированных логах используйте заголовок ответа `X-Request-ID`.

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

В «Итоговых данных» выберите «Автоматически», «Всегда постранично» или «По выбранному объекту». **По выбранному объекту → Фильтровать по колонке** строит список из уникальных непустых значений однозначного поля источника, даже если оно не отображается в отчёте. Для прямой выборки карточек Designer читает атрибуты класса, доступные текущему пользователю. Для сопоставления или выборки с явно заданным набором полей доступны только поля самого результата. Откройте «Расширенные настройки», если нужны отдельный источник, другая подпись, сопоставление с другим полем или передача ключа в существующий параметр динамической выборки. Колонки с ключами группировки сохраняют значения, остальные поддерживают уникальные значения, счётчик и связанные поля. Исходные записи открываются отдельно и постранично.

В опубликованном снимке первые 10 вариантов видны сразу при открытии фильтра. Поиск идёт по всему индексу снимка, выдаёт по 10 вариантов и не обращается к CMDBuild. Строки отчёта загружаются после выбора.

В большой таблице с группировкой **Сводка / Строки** переключает группы и исходные видимые строки того же результата. Выбранный объект, строка поиска, сортировка и размер страницы сохраняются; открывается первая страница. Переключение читает существующий индекс, не пересчитывает отчёт, не меняет снимок и не раскрывает скрытые колонки. В динамическом отчёте переключатель доступен после загрузки выбранной таблицы. Если срок действия результата истёк, откройте таблицу заново вручную.

В **Визуализации → Строк на странице** задайте размер страницы шаблона (1–100, по умолчанию 50). Если он не задан, учитывается прежняя настройка корня. Снимок использует размер страницы на момент публикации или общего обновления. На границе бюджета полнота выборки требует подтверждённого конца.

Ссылки из режима **Визуализация → Ссылка** в большой таблице вычисляются при формировании результата. Если старый статический снимок не сохранил данные исходной карточки для подстановки `${mysource.sourceId}` или `${mysource.sourceClass}`, заново опубликуйте его либо выполните разрешённое обновление общего снимка. Настройки шаблона менять не нужно. Перечитывание страницы не пересчитывает ссылки.

#### Иерархия справочника

В **Визуализации** откройте нужную итоговую таблицу. В блоке **Отображение справочника** укажите для каждой колонки lookup **Только значение** (по умолчанию, например `HP 4000`) или **Полная иерархия** (`fullPath`, например `Оргтехника \ Принтер \ HP 4000`). Если вы изменили отображение, сохраните шаблон. Чтобы новое отображение появилось в статическом отчёте, заново опубликуйте снимок.

Настройка независима от оформления ссылки. В прогоне, опубликованном отчёте и CSV выводится выбранная подпись; поиск и сортировка таблицы учитывают путь. Условия выборки, сопоставления, ключи группировки, выбор объекта и диаграммы D2 не меняются. Для одноуровневого справочника показывается само значение.

Для общей выходной колонки «Объединения» настройка доступна, если обе ветки возвращают справочник. Путь каждой строки строится по справочнику её ветки. Если для самого значения в справочнике нет перевода, используется перевод из карточки. В списке значений недоступная позиция не скрывает пути остальных.

**Общий кэш результата.** При `CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE=1` в режимах `permissionOnly` и `visibilityHash` настройка `fullPath` сама по себе не переводит динамический результат в персональный кэш. Используйте общий кэш, только если внутри каждого справочника нет ограничений на отдельные значения. Это касается и родительских справочников.

Перед повторной выдачей общего результата BFF с правами текущего пользователя выполняет один контрольный `GET /cmdbuild/services/rest/v3/lookup_types/{type}/values/{id}` для каждого фактически использованного типа справочника, включая родительские. Проверяется конкретный элемент, а не весь список. В рамках одного HTTP-запроса тип проверяется один раз. Например, если во всех 100 строках используются только типы «Модель» и «Категория» (родитель), для выдачи результата нужны два успешных контрольных запроса.

Если доступ хотя бы к одному типу не подтверждён, BFF не выдаёт общий результат и пересчитывает отчёт с правами текущего пользователя. При недоступном родителе или цикле видна доступная часть пути. BFF пишет `report.lookup_path_incomplete` и не кэширует динамический результат с неполными путями. Чтобы перечитать изменения до истечения срока кэша, обновите отчёт.

Если контрольное значение удалено (`404`), BFF один раз перечитывает затронутую цепочку справочников в пределах бюджета запроса. Результаты, зависящие от заменённых версий, пересчитываются при следующем обращении. Отказ в доступе (`403`) не сбрасывает кэш других пользователей. Если карточка уже содержит готовый `fullPath` без подтверждённой цепочки родителей, путь отображается без пересборки, а результат не кэшируется (`lookup_supplied_unverified`).

Режим `privateUser` и явно заданное в `spec.cache` значение `"shareMode": "user"` сохраняют персональную изоляцию результата. При `CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE=0` результат с `fullPath` остаётся персональным. Если права различаются по отдельным значениям справочника, выберите `privateUser` или `disabled`.

**После обновления BFF.** Заново откройте постраничные отчёты с полной иерархией, чтобы получить новые `viewId`. Менять шаблоны, очищать Redis или перепубликовывать статические снимки не нужно.

Если доступ изменился при просмотре, повторно выберите объект при `table_key_unavailable`. При `table_view_expired` для автоматически разбитой на страницы таблицы нажмите «Открыть таблицу заново»: сохранятся исходные параметры отчёта. Перед скачиванием CSV дождитесь загрузки новой таблицы. При повторной проверке страниц и CSV действуют лимиты выполнения, с которыми была подготовлена таблица.

В подсказке «Обновить» различаются зависимости результата и проверки текущего запроса. В диагностике `dependencies.lookups` считает уникальные типы справочников в строках и списке вариантов вместе. В `cacheDecisions` поля `lookupChecks`, `lookupConfirmed` и `lookupCheckMs` показывают число контрольных запросов, число успешных проверок и суммарное время в миллисекундах. При первой загрузке справочников отдельных контрольных запросов может не быть.

**Проверка старых снимков.** В шаблонах с несколькими таблицами и `showOnly: false` проверьте выбор опубликованной таблицы: явная отметка публикации имеет приоритет, иначе используется проекция «Итоговых данных». Если в старом снимке оказались лишние данные, снимите его с публикации, проверьте колонки в прогоне и опубликуйте заново.

#### Фильтры в опубликованной таблице

Общий поиск и фильтры колонок работают по всем страницам текущей таблицы, в том числе в статическом отчёте. Они не меняют шаблон и не запускают выборки заново. При выключенных фильтрах в настройках представления эти элементы скрыты.

1. Откройте фильтр в заголовке колонки. В **Содержит** укажите часть текста без учёта регистра. Для точного отбора снимите **Выбрать все** и отметьте одно или несколько значений, включая **(Пустые)**. Можно также оставить все значения, кроме снятых.
2. **Поиск по значениям** сужает только список вариантов. В нём до 50 вариантов на странице. Число рядом с каждым показывает количество строк с учётом общего поиска и других колонок, без условий этой колонки.
3. Нажмите **Применить**. Достаточно совпадения с одним из отмеченных значений. Условие **Содержит**, общий поиск и условия других колонок должны выполняться одновременно.
4. **Фильтры** показывает действующие условия и позволяет снять отдельное. **Сбросить все** очищает также общий поиск. При обновлении остаются фильтры доступных колонок, при смене объекта или режима **Сводка / Строки** фильтры колонок сбрасываются.

#### Скачивание CSV

В Designer откройте **Визуализация → Поведение при выполнении → Разрешить скачивание CSV**. Сохраните шаблон. Для статического отчёта опубликуйте новый снимок. По умолчанию скачивание выключено. Включение добавляет кнопку **Скачать CSV** рядом с обновлением для всех читателей отчёта, включая посетителей публичного снимка. У отчёта только с диаграммами кнопки нет.

CSV содержит видимые колонки итоговой таблицы с заголовками. Сохраняются параметры, сортировка и режим **Сводка / Строки**. В режиме **По выбранному объекту** сначала выберите объект: в файл попадут только его строки.

Без поиска и фильтров скачивание начинается сразу. При активном поиске или фильтрах выберите **По фильтрам и поиску** или **Все строки**. Рядом указан размер каждого набора. Например, если из 327 строк выбранного объекта найдено три, первый вариант выгрузит три строки, второй — все 327. Оба варианта учитывают все страницы. При отсутствии совпадений первый вариант недоступен.

Скачивание не запускает выборку заново. При истечении просмотра откройте результат заново, при смене снимка перечитайте его. Неполный результат скачать нельзя. Формат: UTF-8 с BOM, разделитель `;`, значения в двойных кавычках. Перед текстом, похожим на формулу, добавляется апостроф.

В файл попадает последний успешно показанный порядок строк. Ввод поискового запроса не прерывает скачивание. Если выгрузку отключили после открытия отчёта, `403 csv_export_disabled` относится только к скачиванию. При `422 table_result_incomplete` проверьте блок и лимит в `diagnostics.limits`: проверяется вся цепочка источников итоговой таблицы, включая выборки до сопоставления.

Если CMDBuild вернул страницу с неверным смещением или противоречивым количеством записей, выгрузка и публикация останавливаются. Проверьте `start`, `limit` и общее количество записей в ответах CMDBuild. Повышение лимита выборки не исправит противоречивые ответы.

#### Какой лимит менять

В **Настройках выполнения** для каждого корня есть три поля. Они действуют и для сохранённых отчётов при следующем расчёте. Готовый статический снимок изменится только после публикации или общего обновления.

| Поле | Ключ API | По умолчанию | Что означает |
| --- | --- | ---: | --- |
| Переход на постраничный вывод | `maxRowsMax` | 2 000 | В автоматическом режиме 2 000 строк показываются целиком, с 2 001-й результат разбивается на страницы. Порог не обрезает данные. |
| Максимум карточек на выборку | `maxSelectionScanRowsDefault` | 10 000 | Сколько карточек можно прочитать до локальной фильтрации в одной выборке. Не больше 100 000. |
| Время выполнения | `executionTimeoutMs` | 60 с | 1–300 секунд, через API в миллисекундах. |

В Viewer порог применяется только к публикуемому результату. Промежуточная выборка не создаёт дополнительных страниц. Сортировка действует на весь результат до разбиения на страницы (например, A2, A3, A10). После обновления прежние страницы могут вернуть `409` даже без общего кэша: откройте отчёт заново. Сохранённые шаблоны и статические снимки не нужно удалять.

В «Извлечении» неполная страница CMDBuild дочитывается по тем же ID. При `422 extraction_cards_incomplete` проверьте доступность запрошенных карточек и полноту ответов CMDBuild. Частичная таблица не выдаётся. При параллельных обновлениях каталога более старый запрос не заменяет результат успешного нового обновления.

**Пример:** выборка читает 4 257 карточек, а после фильтрации осталось 120 строк. С настройками по умолчанию все 120 видны сразу. Если остаются все 4 257, при размере страницы 50 будет 86 страниц, на последней 7 строк. **По выбранному объекту** по-прежнему требует выбора объекта. Явный **Лимит** в группе объектов сохраняется: очистите его, если нужен общий бюджет. Увеличение размера страницы не увеличивает объём данных.

Чтобы прочитать 15 000 карточек, задайте максимум карточек на выборку 15 000. Через API администратор с правом `admin_classes_modify` отправляет `PUT /cmdbuild/custom-api/config?root=<root>&scope=execution` с CSRF-токеном и телом `{"runtimeConfig":{"executionLimits":{"maxSelectionScanRowsDefault":15000}}}`. Проверьте `GET /cmdbuild/custom-api/config?root=<root>`. Не отправляйте обратно вычисленные поля ответа. При `422 runtime_config_invalid` исправьте поля из `errors`. Порог страниц не должен превышать объём результата или 10 000.

Строки результата и связи одной карточки ограничены числом карточек на выборку, но не выше 50 000. Бюджет REST равен этому числу в диапазоне 1 000–10 000. Эти пределы могут быть снижены при [развёртывании](deployment-guide.ru.md#лимиты-строк-отчёта). При `maxRestCalls` посмотрите `restCallsByOperation`: частые обращения за отдельными карточками или связями требуют сузить выборку или убрать ненужное обогащение. Для проверки включите режим захвата в диагностике и повторите «Извлечение» или «Прогон». В обоих случаях сохраняются счётчики без содержимого карточек и значений параметров.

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

**Кэш динамического отчёта.** По умолчанию `CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE=1`. При обновлении проверьте явное значение переменной в окружении. Эта политика применима, только если чтение класса открывает все его карточки, а чтение домена и обоих классов открывает все связи.

**Если права на карточки или связи различаются:**

1. До запуска на всех экземплярах задайте `CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE=0` и оставьте `CMDBDYNAMIC_SHARED_REPORT_SOURCE_CLASSES` пустым. Это не выключает кэш готовых результатов: в режиме `permissionOnly` проверка выборочных карточек не подтверждает одинаковую видимость всех строк. В режиме `visibilityHash` для поддерживаемых выборок сравниваются видимые данные, но это не проверка доступности всех связей.
2. До открытия доступа в каждом затронутом шаблоне, включая вызываемые, выберите в Designer **Кэширование → Режим доступа → Персонально на пользователя** (`privateUser`) или **Отключено** (`disabled`). Примените настройки кэша и сохраните шаблон. Проверьте `spec.cache.scopeMode`. Не публикуйте такие данные в общем снимке.
3. Запустите динамический отчёт без снимка сначала под читателем с более широкими правами, затем под читателем с ограниченными правами. Повторите с теми же параметрами и проверьте, что каждый видит только свои карточки и связи.

**При включённой проверке по классам** (`CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE=1`) сервер проверяет зависимости общего результата по метаданным CMDBuild. Учитываются контур, корень, арендатор, язык, классы, домены и поля. Отказ в обязательном доступе останавливает выдачу; неподдерживаемый план не получает общий результат.

- **Только проверка прав** (`permissionOnly`). Если у используемого атрибута есть `active: true`, но нет ни `_can_read`, ни `permissions._can_read`, он наследует подтверждённое право чтения класса. Например, `Asset.Code` без флага можно сохранить в кэше источников и в готовом отчёте. Неиспользуемые поля без подтверждения в кэш источников не попадают. Выбирайте режим, только если отсутствие флага действительно означает доступ по классу.
- **Проверка видимости полей** (`visibilityHash`). Требуется явное подтверждение. Недоступные необязательные колонки могут скрываться, а без полей фильтров, сопоставлений и группировок выполнение невозможно. Проверка полей не заменяет изоляцию карточек.
- **Персонально на пользователя** (`privateUser`). Результат изолирован по пользователю, поля не наследуют права класса.
- **Отключено** (`disabled`). Кэш шаблона выключен.

Явный запрет, неактивное поле и ошибочный тип флага не считаются отсутствующим признаком. Для классов и доменов всегда требуется подтверждение чтения. В подсказке кнопки «Обновить» указано, что не удалось проверить. При `metadata_permission_unconfirmed` проверьте `active` и `_can_read` в метаданных указанного объекта от имени читателя. Увеличивать TTL или очищать Redis для исправления прав не нужно.

Если у активного домена нет признака чтения, в режиме **Только проверка прав** BFF проверяет реальную связь. На первом проходе без контрольной связи экземпляр BFF выполняет запрос от имени пользователя без общего кэша и запоминает пример из выбранной ветки. На следующем запуске BFF читает эту связь от имени текущего пользователя и сверяет домен и обе стороны. После подтверждения кэш можно заполнить или использовать. Запоминается пример, а не разрешение. При пустой выборке, удалённой или неподтверждённой связи общий кэш не используется. Явный запрет не обходится. В `visibilityHash` это правило не применяется.

**Связанные объекты.** Для каждого перехода сервер проверяет домен, его корневые классы, направление и наследование фактических классов. Две выборки по одному домену могут вести в разные подклассы: обе проверяются независимо. Упоминание постороннего подкласса в списках домена не требует его наличия в каталоге. При явном выборе доменов BFF передаёт фильтр по `_type` в CMDBuild. Лимит связей на карточку применяется к полученным строкам до локального отбора по направлению и классу. Только после подтверждения полноты ответа сервер может сохранить в L1 связи выбранных доменов и классов, в том числе пустую выборку. Чтение других связей не подменяется этой выборкой.

**Как читать подсказку «Обновить».** «Из подготовленной таблицы» означает, что для этой страницы использовалась уже сформированная таблица текущего просмотра (`viewId`). Это не подтверждение записи в кэш для следующего открытия. Отдельно показаны решение о сохранении результата (L2) и использование источников (L1: карточки и связи). При переходе между страницами `sourceStatus=not_read`: сведения об источниках относятся к моменту подготовки. Если тело источника не поместилось в квоту L1, но его версия и срок действия подтверждены, результат L2 всё ещё можно использовать.

**Дочитывание данных обязательно.** Если CMDBuild вернул меньше строк, чем указал в `total`, BFF запрашивает продолжение. Без `total` короткая страница не доказывает конец списка: сервер проверяет первую ещё не полученную позицию. Это правило одинаково с кэшем и без него. В смещение входят все полученные связи, даже если только часть из них соответствует домену и направлению. Связь явно другого домена не требует загрузки своей карточки. При исчерпании бюджета обязательных запросов проверьте `maxRestCalls` и `restCallsByOperation`. Неполный результат нельзя использовать для подготовки страниц, CSV или замены статического снимка.

**Проверка перед повторным использованием.** Если записи пришли на нескольких страницах, BFF повторно сверяет их перед записью в кэш. При `source_changed` изменились сами строки или сведения о страницах, даже если их общее число осталось прежним. Повторите запуск после завершения изменений в CMDBuild. При `verification_budget` все страницы прочитаны, но на повторную проверку нужно `requiredCalls` запросов, а осталось `remainingCalls`. Результат можно смотреть, но он не сохранён для следующего открытия. Сузьте выборку или уменьшите число переходов по связям. Не увеличивайте размер страницы Viewer: он не меняет размер ответа CMDBuild.

При `incomplete_source` смотрите `sourceDetail` в подсказке и в **Диагностика → Режим захвата** по ID запроса. Повтор ID или противоречие страниц (`duplicate_id`, `page_conflict`) требует проверки пагинации CMDBuild. При `invalid_relation` проверьте домен, идентификатор и обе стороны связи; при `invalid_card` проверьте ответ на чтение карточки. Для `probe_failed` проверьте доступность CMDBuild, для `limit_exceeded` уточните фактический лимит в диагностике. Очистка Redis не подтверждает полноту данных. В Basic сохраняются причина и счётчики, в Verbose также безопасные названия шага, класса, домена и направление. Содержимое карточек не записывается.

После обновления правил проверки динамические результаты и источники пересчитываются при первом обращении. Старые ключи истекают по TTL. Очищать Redis или перепубликовывать статические снимки для перехода на новые ключи не требуется.

При выборе суперкласса в результат попадают только разрешённые доменом подклассы. Если выбранный подкласс исключён явно, проверьте настройку домена. Отказ в чтении отдельной связи вне выбранного направления, домена или класса не блокирует нужные строки. Отказ в чтении самой выбранной связи возвращает HTTP 403.

**При обновлении с `00.00.00.46`** меняются версии ключей динамического результата и источника связей. При первом обращении данные пересчитаются, старые ключи истекут по TTL. Не очищайте Redis и не меняйте общий префикс.

Статические снимки не пересчитываются. Сверьте ранее опубликованные данные, особенно состав связей и пути в иерархических справочниках, с корректным расчётом для тех же параметров. Если снимок содержит закрытые данные, сразу снимите его с публикации. После проверки данных перепубликуйте ошибочные снимки и проверьте публичные ссылки. Для `callReport` используйте только динамический режим.

При HTTP 422 `report_class_access_unconfirmed` с причиной `domain_endpoints_unconfirmed` смотрите `diagnostics.classAccess.accessIssue` или найдите ID запроса в захвате. В «Основной» виден код, в «Подробной» также доступны технические имена, сторона домена и шаг. Проверьте под тем же пользователем:

- `domain_root_missing` / `domain_target_missing`: наличие корневого или выбранного класса в каталоге CMDBuild.
- `domain_inheritance_unconfirmed` / `domain_direction_mismatch`: цепочку родительских классов и направление в «Связанных объектах».
- `domain_direction_ambiguous`: оба направления подходят по классам. Проверьте, возвращает ли CMDBuild для связи этой карточки признак `_direction` или `_is_direct`. Без него отчёт останавливается с HTTP 422, а не сохраняет пустой результат.
- `domain_endpoint_disabled` / `domain_metadata_invalid`: исключения подклассов и формат списков в настройках домена.

При явном отказе CMDBuild в чтении домена возвращается HTTP 403. В захвате и событии `runtime.class_access_unconfirmed` код `domain_access_denied` не содержит имён объектов.

Размер страницы и разрешение CSV не отключают проверку. Для сопоставлений, операций множеств, групп и ссылок учитываются исходные поля. При неизвестной настройке оформления, а также при неподдерживаемой операции в режиме `visibilityHash`, сервер не выдаёт исходный набор колонок без проверки. Если просто отсутствует признак права и нет запрета, возможен запуск от имени текущего пользователя без общего кэша. При исчерпании REST-бюджета проверки см. `diagnostics.limits`, этап `access`, счётчик `maxRestCalls`.

При обновлении перезапустите все экземпляры backend с одной версией. Новые ключи проверенных источников, результатов и индексов заполняются при первом запросе. Перепубликовывать все снимки из-за смены ключей не нужно. Для ранее опубликованных отчётов с индивидуальным размером страницы и ограниченными полями отдельно проверьте состав колонок, при необходимости отзовите снимок и опубликуйте заново.

1. **Источники (L1, Redis 7.4+).** Совместимые запросы разных шаблонов могут использовать полные наборы карточек, ссылки и связи. Важны REST-фильтр или привязка к карточкам, проекция и доступ. Локальный параметр, не меняющий чтение, не требует нового списка. Строгая политика `requireSourceRestriction` действует до чтения кэша. Для большого списка сверяются два прохода, оба входят в бюджет. Это не транзакционный снимок CMDBuild. При расхождении или неполном чтении набор не сохраняется.
2. **Результат (L2).** Отдельно сохраняются обычный результат, каркас, варианты селектора, индекс большой таблицы с агрегацией и исходными строками, проверяемые результаты D2. Номер страницы, поиск и сортировка не меняют индекс. Для составного отчёта проверяются дочерние экспорты; общий родительский результат не сохраняется. Одновременные запросы одного ключа ожидают общую сборку. Публикуется только полный результат: записи от 32 МиБ делятся на части по 1 МиБ, свыше установленной квоты результата не сохраняются.
3. **Просмотр (L3).** Локальный `viewId` принадлежит сессии и действует до двух минут без продления. При подтверждённом истечении Viewer один раз открывает просмотр заново с проверкой прав; действительный индекс L2 не требует нового чтения списков. Отказ в доступе и несовпадение владельца не разрешают автоматический повтор.

Designer показывает TTL в часах, по умолчанию и не более **600 часов (25 суток)**. Spec хранит секунды в `cache.ttlSeconds`; сохранённые значения не пересчитываются. `CMDBDYNAMIC_TEMPLATE_CACHE_TTL_HOURS` задаёт значение для шаблонов без TTL. Срок пригодности источника считается от чтения с учётом TTL потребителя, а не от последнего обращения. Хранение в Redis до 600 часов не делает старые данные свежими. Результат не живёт дольше самого раннего срока его источников. TTL не определяет срок публикации статического снимка.

Черновики не прогревают runtime-кэш, публичное чтение использует снимок. Для публикации снимков и режима с отключённой политикой классов отдельное разрешение общих источников задаёт `CMDBDYNAMIC_SHARED_REPORT_SOURCE_CLASSES` (по умолчанию пусто, точные имена через запятую без wildcard). Включайте только при одинаковой видимости строк и полей в группе и арендаторе. Для этого механизма `CMDBDYNAMIC_SHARED_REPORT_SOURCE_FRESHNESS_SEC` задаёт свежесть (3600), `CMDBDYNAMIC_SHARED_REPORT_SOURCE_RETENTION_SEC` задаёт хранение (86400). Они не управляют L1 проверяемых динамических отчётов.

Вызов сохранённого отчёта: в исходном шаблоне объявите именованный результат с полями и ключами, затем добавьте операцию «Вызвать отчёт» в шаблон диаграммы. Вызов берёт текущую сохранённую версию в том же корне, передаёт параметры и не использует опубликованный снимок. Версия с несовместимым контрактом требует пересохранить привязку. Вложенные вызовы и использование результата вызова в постраничной таблице не поддерживаются.

У вызываемого отчёта и локальных операций диаграммы раздельные лимиты REST. В `reportCall` видны запросы за данными (`restCalls` / `restLimit`) и отдельно запросы проверки прав (`accessRestCalls` / `accessRestLimit`). Для каждой проверки прав действует одинаковый потолок: до чтения, после чтения и перед выдачей родительского результата. Проверяются также версия дочернего шаблона, срок действия и версии источников. Повтор одинакового вызова внутри одного исполнения использует те же данные даже без постоянного кэша. При включённой политике проверки классов и полей неподтверждённый доступ останавливает вызов, в том числе без кэша. Предпросмотр черновика не читает и не прогревает кэш экспорта.

**Обновление и диагностика.** Версии источников и результатов динамических отчётов меняются автоматически; старые ключи истекут сами. Не меняйте общий префикс Redis, не очищайте базу и не удаляйте счётчик `<prefix>:verified-v2:order` отдельно от кэша. Redis должен разрешать `INCR`, в том числе из Lua. Статические снимки не затрагиваются. Старое содержимое L1 может быть вытеснено независимо от версии источника. При повторном чтении источника создаётся новая версия. Зависимый L2 с устаревшей или потерянной версией пересчитывается. `cache.status=refresh` и `resultStatus=bypass` означают успешное выполнение без сохранения готового результата. Для постраничного отчёта подтверждение обновления каркаса не подтверждает загрузку строк: проверяйте также `pageCache` запроса данных.

В диагностике обновления Basic и Verbose по ID доступны счётчики `cacheDecisions` (проверки прав, смена поколения и отзыв источников) и состояние кэша. При 503 проверяйте `diagnostics.runtimeStorage.phase` и `cause`: `source_cache` относится к источникам, `result_cache` к результату. Не считайте обновление подтверждённым при сбое проверки версии.

Команда «Обновить» перечитывает данные вызванных отчётов. «Обновить для меня» не читает и не перезаписывает общий кэш дочерних экспортов. Полный пустой экспорт остаётся пустым набором. При несовместимом изменении схемы используйте «Перепривязать экспорт» и проверьте параметры перед сохранением. При переносе между контурами сначала импортируйте и активируйте дочерний отчёт под тем же кодом, затем импортируйте родительский.

Для отчёта с вызовом другого отчёта используйте динамическую публикацию. Сервер отклоняет создание публичного снимка, общее обновление и пересборку через очистку кэша с кодом `snapshot_report_call_unsupported`. Перед обновлением инсталляции найдите уже опубликованные шаблоны с шагом `callReport` и адресно отзовите их снимки: деактивируйте шаблон или сохраните его в динамическом режиме. Затем проверьте, что старые публичные URL отчёта, страниц и D2 не отдают снимок, а независимые снимки остались доступны. Без подтверждённого списка таких шаблонов и результата отзыва обновление этого контура не завершайте. Общий Redis-префикс менять не нужно.

Если сессия сообщает доступных арендаторов, но не подтверждает активного, готовые результаты не переиспользуются между пользователями. Обычный API сообщает `cache.reason=active_tenant_unconfirmed`; запрос читает данные под текущей сессией.

Открытая большая таблица переиспользует проверку доступа в рамках привязанного к сессии `viewId` до двух минут без продления. Листание, поиск и детали группы не перепроверяют права на данные и не читают карточки заново. Отзыв прав применяется при следующем открытии результата; изменённая версия шаблона или очищенное поколение кэша прекращают действие старого просмотра.

В **Публикации** команда **Очистить кэш для шаблона** меняет поколение динамического отчёта для всех параметров и пользователей; другие шаблоны не затрагиваются. Для статического отчёта команда пересобирает существующий снимок напрямую из CMDBuild. При точных параметрах заменяется только выбранный снимок, а при игнорировании параметров заменяется общий. Прежняя версия остаётся доступна до успешной записи. Прогон черновика не изменяет данные по ссылке.

При включённом Redis очистка и финальная запись шаблона используют общий межпроцессный барьер. При `409 template_cache_mutation_busy` дождитесь завершения конкурирующего действия и перечитайте шаблон. Если барьер недоступен, сервер не начинает запись. При неподтверждённом исходе пересборки не повторяйте её, пока Designer не проверит ревизию опубликованного снимка.

Обновление меняет поколение текущего набора входных параметров и перечитывает источники. Зависимые результаты проверяют версии этих источников. При `refresh-wait` дождитесь `nextRefreshAllowedAt`; обычное чтение не запускает отсчёт. При `503 runtime_cache_unavailable` смена поколения не подтверждена. Viewer заменяет данные только после загрузки нового каркаса и первых страниц. При отказе в доступе защищённые строки убираются.

При диагностике сопоставляйте `X-Request-ID`, `cache.status`, `pageCache.status` и `sourceStatus`: `not_read` при попадании в L2 или L3 означает, что L1 не понадобился. `bypass` смотрите вместе с причиной. Промах не разрешает чтение без исходных фильтров или привязок. Не записывайте данные карточек и ключи Redis в логи.

Перед выкладкой проверьте, нет ли в сохранённых динамических шаблонах двух селекторов больших таблиц с привязкой к одному параметру. Оставьте привязку только у одного селектора и сохраните шаблон в Designer. Выведите старые экземпляры BFF из обслуживания до переключения трафика на новую версию. Очищать Redis не нужно. Если BFF не смог достоверно прочитать настройки, сохранение «Лимитов выполнения» не меняет карточку настроек.

Перед сменой политики доступа выведите старые экземпляры из обслуживания или отключите на них проверку по классу и выполните шаги для разных прав на карточки и связи. Ранее выданные динамические `viewId` нужно открыть заново. При откате сохраните эти ограничения. Перепроверьте и адресно пересоберите снимки отчётов, затронутых ошибками объединений или сопоставления полей; если конкретный снимок содержит закрытые данные, снимите с публикации только его до пересборки.

### Общие квоты динамического кэша

Обычные и постраничные таблицы, диаграммы, выгрузка CSV и вызовы вложенных
отчётов используют общую политику квот. Если во время расчёта настройки
изменились, результат можно просмотреть, но Redis отклонит запись по старой
ревизии (`policy_changed`). Повторите запуск с новыми настройками.
При обновлении версии ПО готовые динамические результаты будут созданы
заново при обращении. Очистка Redis и повторная публикация снимков не требуются.

В Designer откройте **Настройки выполнения → Кэширование**. Для чтения и записи нужен `rolePrivileges.admin_classes_modify=true`, а также доступ к конфигурации основного корня. Измените значения и нажмите **Сохранить настройки кэширования**. При конфликте ревизии перечитайте настройки. Это общая настройка для всех корней и шаблонов, не часть экспортируемого отчёта.

| Параметр | По умолчанию | Диапазон |
|---|---:|---:|
| Данные источников L1, МиБ | 256 | 16–4096 |
| Записи источников L1 | 50 000 | 100–500 000 |
| Одна запись L1, МиБ | 16 | 1–256, не больше общей квоты |
| Зависимости одного результата | 10 000 | 100–100 000 |
| Одна запись результата L2, МиБ | 64 | 1–512 |

Квоты применяются к проверяемому динамическому кэшу Redis 7.4+, не к статическим снимкам и не к бюджету выполнения. Источник может быть списком, карточкой, связями или справочником. Лимит в 20 000 карточек на кэшируемый список и отдельные ограничения рабочего просмотра не меняются. Уменьшение размера страницы не уменьшает готовый индекс. Размер L1 учитывает сериализованные данные, не всю память процесса Redis.

В **Диагностика → Redis / Кэш** видны заполнение (предупреждения от 80% и 95%), попадания, промахи, вытеснения и отказы записи. При заполнении L1 в первую очередь вытесняются записи, которые дольше всего не использовались. Реестр версий вмещает вдвое больше записей, чем L1. Снижение квот может вызвать вытеснения и повторные чтения. Срок годности самого отчёта и режим доступа задаются в шаблоне.

Сначала пакетами удаляются просроченные и слишком большие записи. Вытеснение тела источника не удаляет его версию: текущий расчёт может повторно использовать данные, а готовый результат остаётся доступным. У реестра версий отдельная очередь вытеснения. Проверка зависимостей обновляет приоритет версий без продления срока годности. При потере версии готовый результат пересобирается. Очищать Redis при обновлении не нужно.

Все разделы настроек сохраняют изменения общей карточки по очереди. При конфликте загрузите текущие настройки перед повторным сохранением. Если CMDBuild сохранил квоты, а Redis не подтвердил синхронизацию (`cache_policy_sync_pending`), проверьте доступность Redis и нажмите **Загрузить лимиты заново**. Для других корней копия квот действительна 5 минут и только при совпадении ревизии.

При HTTP 200 смотрите отдельно `pageCache` или `resultCache` в захвате. Например, `sourceReason=entry_too_large` при `status=built` означает, что источник не поместился, но результат сохранён. При `version_capacity` проверьте количество версий и максимум записей, при `source_reference_limit` число зависимостей, при `result_too_large` размер L2. В `sourceLimit` и `resultLimit` указаны фактическое значение, предел и единицы. `redis_unavailable` требует проверки Redis, не увеличения квоты. Счётчики `sourcesEvicted` и `sourceWriteFailures` различают вытеснение и отказ. `domainChecks` и `domainConfirmed` показывают проверки связей без ID карточек.

**Последние 60 минут** в разделе **Диагностика → Redis / Кэш** охватывают текущую минуту и 59 предыдущих по времени Redis. Сбор не требует включения захвата. Статистика общая для экземпляров backend с одним префиксом Redis. Она накапливается с момента обновления. Пропуски возможны при недоступности Redis, это не журнал аудита.

- Доля попаданий = попадания / (попадания + промахи). Прочерк означает отсутствие обращений для расчёта. Для источников считаются чтения тел из Redis, а не проверки версий. Для результатов учитывается окончательное решение после ожидания параллельной сборки. Принудительная сборка входит в пересборки, но не в промахи.
- Вытеснения LRU при заполнении квоты источников, истечение TTL и прочие удаления при снижении квот показаны отдельно. Приоритет очистки у просроченных данных. Индексы учёта могут жить ещё до часа для подсчёта истечений, но не продлевают хранение самих данных. Для готовых результатов действуют срок годности и ограничение размера записи, отдельного общего LRU нет.
- Топ-20 выбирается по суммарному объёму сформированных результатов, включая не поместившиеся в кэш. Это не текущее потребление памяти. Сортировка по отказам меняет порядок внутри этой двадцатки. Обращения считаются по частям результата: отчёт, каркас, варианты, индекс строк, диаграмма или вызванный экспорт. Чтение следующей страницы уже открытого представления не является новой сборкой. Отказов может быть несколько на одно обращение: для источников и для результата.
- Статистика проверяемого кэша содержит только корень, код шаблона и счётчики. Для чтения истории нужен `HSCAN` по хешу статистики. Если история не загружается, проверяйте событие `cache.stats_unavailable`, доступность Redis и разрешения команд. Очищать Redis или перепубликовывать отчёты для включения статистики не нужно.

### Cache не обновляется

Проверить template cache settings, `RuntimeConfigJson.runtimeCache.refreshCooldownSec`, runtime response `cache.refreshAllowedAt`, а также тип запроса: read-only `GET run` или CSRF-protected `POST run` с `forceRefresh=true`.

Успешный `cache.status=bypass` с `cache.reason=access_probe_unconfirmed` означает, что проверка не подтвердила возможность использовать кэш. Результат прочитан под текущей сессией с теми же лимитами, без чтения и записи кэша результатов. Принудительное обновление не отменяет это решение.

Для отчётов со связями проверьте доступ к домену и обоим классам. При включённой политике классов наличие связей само по себе не требует персонального кэша.

При отключённой политике классов проверьте `spec.cache.scopeMode`: для разных прав на карточки или связи нужен `privateUser` или `disabled`. Принудительное обновление не снимает проверок прав.

### Designer не сохраняет templates

Проверить CMDBuild CRUD grants на technical classes, same-origin headers, `X-CMDBDynamicPages-CSRF` и `Content-Type: application/json`.

Если ответ содержит `State-changing custom API calls require a same-origin Origin or Referer header.`, проверить в browser Network, что `Origin` и `Referer` имеют `CMDP_PUBLIC_ORIGIN`, а не internal upstream hostname. Если same-origin проверка проходит, следующей ожидаемой проверкой будет валидный `X-CMDBDynamicPages-CSRF`.
