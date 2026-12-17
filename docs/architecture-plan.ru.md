# Архитектурный план cmdbdynamicpages

Русская ветка архитектурной документации. Английская версия: [architecture-plan.md](architecture-plan.md).

## Цель

`cmdbdynamicpages` предоставляет механизм динамических страниц CMDBuild:

- редактор шаблонов, в котором пользователь подготавливает сложную выборку и визуализацию;
- runtime, который запускает шаблон по URL и показывает итоговые таблицы;
- хранение шаблонов и настроек в технических классах CMDBuild;
- выполнение CMDBuild REST запросов под авторизацией текущего пользователя либо выдачу опубликованного static snapshot из Redis.

## Runtime-архитектура

Custom page внутри CMDBuild используется только как launcher. Он не содержит сложный UI и не обрабатывает бизнес-логику.

Поток:

```text
Browser -> CMDBuild UI custom page -> /cmdbuild/dynamicpages/ui/designer
Browser -> /cmdbuild/dynamicpages/ui/run/<templateCode>?root=<technicalRoot>&param=value
Runtime UI -> Backend -> Redis (сначала поиск опубликованного снимка)
Backend -> CMDBuild REST /cmdbuild/services/rest/v3/* (защищённый путь только при отсутствии снимка)
```

Порты локального контура:

```text
CMDBuild            127.0.0.1:8090
cmdbdynamicpages    127.0.0.1:8093
Nginx same-origin   localhost:8088
Redis               127.0.0.1:6379
```

## Reverse Proxy

Backend-owned UI:

```text
/cmdbuild/dynamicpages/ui/designer
/cmdbuild/dynamicpages/ui/designer/<section>
/cmdbuild/dynamicpages/ui/run/<templateCode>
```

Backend API:

```text
/cmdbuild/custom-api/*
```

Обычные `/cmdbuild/*` запросы проксируются в CMDBuild на `8090`. Маршруты dynamicpages обслуживаются проектным backend на `8093`.

Project-only nginx front на `8088` обслуживает только маршруты этого проекта:

```text
http://localhost:8088/cmdbuild/*       -> dynamicpages/CMDBuild chain on 8093
http://localhost:8088/health/*         -> dynamicpages health on 8093
http://localhost:8088/                 -> 404
```

## Безопасность сессии CMDBuild

Браузер не читает `CMDBuild-Authorization`, потому что cookie `HttpOnly`. Backend получает cookie автоматически на same-origin маршрутах под `/cmdbuild`, извлекает значение на сервере и вызывает CMDBuild REST с заголовком `CMDBuild-Authorization`.

Время жизни пользовательской сессии определяется CMDBuild/Tomcat. На текущем стенде обнаружен idle timeout 30 минут неактивности; `cmdbdynamicpages` этот TTL не увеличивает и не выполняет refresh/logout сессии. Примерный блок настройки Tomcat:

```xml
<session-config>
    <session-timeout>30</session-timeout>
</session-config>
```

Значение `session-timeout` задается в минутах. При изменении настройки требуется перезапуск CMDBuild/Tomcat. Если cookie еще присутствует в браузере, но `/sessions/current` уже возвращает отказ, backend считает сессию истекшей и показывает сценарий повторной авторизации.

Ограничения:

- cookie/token не логируются;
- generic REST proxy отсутствует;
- state-changing backend вызовы требуют same-origin `Origin`/`Referer` и `X-CMDBDynamicPages-CSRF`;
- runtime iframe использует read-only `GET run`, чтобы не требовать CSRF;
- static snapshot явно предупреждает редактора, что результат будет отдаваться без проверки прав зрителя на исходные объекты.

## Redis и кэш runtime

Redis используется как production storage для:

- runtime result cache;
- static snapshot страниц;
- координации in-flight runtime build.

Шаблон управляет cache behavior через `spec.cache`:

```json
{
  "enabled": true,
  "scopeMode": "permissionOnly",
  "probeMode": "usedFieldsOnly",
  "shareMode": "endpoint",
  "ttlSeconds": 600,
  "allowManualRefresh": true
}
```

TTL кэша результата хранится в `ttlSeconds`; Designer отображает и редактирует его в целых секундах. Значение по умолчанию для новых шаблонов и встроенной спецификации `CmdbBuildView` — `600` секунд. Уже сохранённые значения TTL не перезаписываются. Изменение не затрагивает опубликованные статические снимки и системный интервал ручного обновления кэша.

Режимы:

- `permissionOnly` - общий endpoint cache после проверки доступа к реально используемым классам/атрибутам;
- `visibilityHash` - добавляет hash видимых card id;
- `privateUser` - кэш изолирован по пользователю/сессии;
- `disabled` - runtime result cache отключен.

Системный cooldown ручного refresh хранится в `RuntimeConfigJson.runtimeCache.refreshCooldownSec`. Runtime UI остается компактным: в header таблицы название находится слева, а поиск и иконка `⟳` выровнены вправо на той же строке; статус кэша, время построения, истечение, countdown refresh, backend и scope показываются в tooltip по hover/focus.

Designer draft preview намеренно не использует runtime cache: `Визуализировать в редакторе` вызывает `/cmdbuild/custom-api/draft/preview` и выполняет текущий несохраненный черновик. Для проверки сохраненного endpoint в разделе `Прогон` есть forced refresh: `POST /cmdbuild/custom-api/templates/:code/run` с `forceRefresh=true`. Forced refresh игнорирует пользовательский cooldown, но принимается только на CSRF-защищенном POST; read-only Runtime iframe `GET run` сохраняет поведение с таймером.

## Удаленный BAA exchange

Прежний соседний `cmdbaa` verification exchange удален из runtime surface. Backend больше не публикует `POST /cmdbuild/custom-api/templates/<templateCode>/baa-verify`, Designer больше не содержит BAA endpoint editor, а `baaPlanObjects` отклоняется валидацией шаблона. Устаревшие сохраненные specs с `endpoint.kind=baaVerification` или `baaContract` очищаются при storage normalization и должны быть пересобраны как обычные CMDBuild-backed выборки объектов.

## Redis password

Production Redis должен требовать пароль. Backend поддерживает три способа передачи секрета:

```text
CMDBDYNAMIC_REDIS_PASSWORD_FILE=/run/secrets/cmdbdynamicpages_redis_password
CMDBDYNAMIC_REDIS_PASSWORD=<secret>
CMDBDYNAMIC_REDIS_URL=redis://:password@redis-host:6379/0
```

Предпочтительно использовать `CMDBDYNAMIC_REDIS_PASSWORD_FILE`. Секреты не хранятся в git. Health/status ответы возвращают Redis URL только в замаскированном виде.

## Production health checks

Endpoint'ы:

```text
/health/live
/health/ready
/health/redis
/cmdbuild/custom-api/health/live
/cmdbuild/custom-api/health/ready
/cmdbuild/custom-api/health/redis
```

Смысл:

- `/health/live` - процесс отвечает на HTTP;
- `/health/redis` - строгий Redis `PING`, `503` при недоступности;
- `/health/ready` - process + Redis + CMDBuild upstream, `503` при неготовности.

Настройки:

```text
CMDBDYNAMIC_HEALTH_TIMEOUT_MS=2000
CMDBDYNAMIC_HEALTH_REDIS_REQUIRED=true
```

`/cmdbuild/custom-api/cache/status` не является readiness: это диагностика Redis/memory fallback и она может возвращать `200` при fallback.

## Логирование и ELK

Runtime-логирование структурированное и не привязано к конкретному сборщику. По умолчанию backend пишет JSON-события в `stdout`, что является рекомендуемым режимом для Docker/Kubernetes. ELK подключается через платформенный collector:

```text
cmdbdynamicpages stdout -> Docker logging/Filebeat/Fluent Bit/Logstash -> Elasticsearch
```

Для VM/bare-metal или SIEM можно включить syslog явным overlay `docker-compose.syslog.yml`:

```text
CMDP_LOG_TARGET=stdout,syslog
CMDP_SYSLOG_HOST=<syslog-host>
CMDP_SYSLOG_PORT=514
CMDP_SYSLOG_PROTOCOL=udp|tcp
CMDP_SYSLOG_FACILITY=local0
```

Базовый runtime всегда пишет в stdout/stderr и передаёт доставку platform collector. Optional syslog overlay дублирует события в оба транспорта. Прямой output в Elasticsearch из приложения намеренно не реализуется, чтобы не связывать доступность runtime с observability backend. `/cmdbuild/custom-api/logging/status` показывает активную конфигурацию логирования без секретов и является диагностикой, а не readiness.

В логи пишутся завершение HTTP-запросов, доступность Redis, ошибки CMDBuild upstream, CSRF/same-origin отказы, runtime cache hit/miss/refresh, static snapshot publish/hit/miss и create/update/delete шаблонов. Headers и query-параметры из `CMDP_LOG_REDACT_HEADERS` и `CMDP_LOG_REDACT_QUERY` маскируются; cookie, authorization headers, CSRF token, строки runtime-таблиц и raw payload карточек CMDBuild не должны попадать в операционные логи.

## Технический root

Root по умолчанию:

```text
Cst_QueryTool
```

Классы:

```text
Cst_QueryToolConfig
Cst_QueryTemplate
Cst_QueryTemplateVersion
```

Root ограничивает только технические классы проекта. Бизнес-данные выбираются из обычных CMDBuild классов в рамках прав текущего пользователя.

## Хранение настроек

`Cst_QueryToolConfig.RuntimeConfigJson` хранит:

- executor limits;
- system manual refresh cooldown;
- настройки Assistant system prompt, MCP allowlist/context limits и отображаемый LiteLLM status;
- runtime defaults.

Raw JSON в UI не показывается: Designer редактирует настройки через описанные поля.

Текущая форма настроек включает:

```json
{
  "runtimeCache": {
    "refreshCooldownSec": 180
  },
  "assistant": {
    "llm": {
      "enabled": false,
      "baseUrl": "http://litellm.example.local:4000/v1",
      "model": "gpt-4.1-mini"
    },
    "prompt": {
      "system": "Дополнительный authoring-only system prompt для правил именования CMDBuild, lookup/reference/domain значений и обхода связей."
    },
    "mcp": {
      "enabled": true,
      "allowedTools": [
        "cmdbuild_model_summary",
        "cmdbuild_class_fields",
        "cmdbuild_relation_hints",
        "cmdbuild_template_context"
      ],
      "maxContextBytes": 12000,
      "timeoutMs": 10000
    }
  },
  "executionLimits": {
    "maxRowsDefault": 500,
    "maxRowsPreviewDefault": 25,
    "maxRowsMax": 2000
  }
}
```

`POST /cmdbuild/custom-api/mcp` - authoring-only read-only MCP JSON-RPC adapter для Assistant. Он работает под текущей CMDBuild-сессией, публикует только настроенный allowlist tools и ограничивает размер tool output. Runtime `GET run`, кэшированные результаты и static snapshots исполняют сохраненный `SpecJson` без LLM/MCP вызовов.
Если `assistant.mcp.allowedTools` отсутствует или пустой, backend использует все tools, объявленные в `MCP_TOOL_DEFINITIONS`.

`Cst_QueryTemplate.SpecJson` хранит DSL шаблона, включая:

- входные переменные;
- выборки `ВыборкаX`;
- сопоставление объектов;
- итоговые данные;
- визуализацию;
- cache policy;
- publication mode.

## Domain-aware пути и ссылки в runtime

Кэш каталога хранит не только имена классов/атрибутов, но и metadata путей: домен, описание домена, кардинальность, направление, исходный и целевой класс. Designer использует эти признаки в `Группе объектов`, чтобы фильтровать выпадающие списки атрибутов/путей по типу связи. Это не меняет права пользователя и не расширяет модель CMDBuild: фильтр только помогает выбрать правильный path из уже видимого каталога.

Runtime результат хранит для каждой ячейки итоговой таблицы lightweight `cellMeta`: источник (`ВыборкаX`), класс/идентификатор карточки, имя атрибута и путь домена, если он известен. Дополнительно backend формирует готовые внутренние URL на карточки, участвовавшие в строке результата: `${mysource.sourceURLВыборка1}`, `${mysource.sourceURLВыборка2}`, `${mysource.sourceURLSelection1}` и аналогичные переменные по обнаруженным префиксам выборок. Визуализация может использовать эти данные для построения ссылок через шаблоны `${mysource.value}`, `${mysource.source}`, `${mysource.sourceClass}`, `${mysource.sourceId}`, `${mysource.attribute}`, `${mysource.domainPath}`, `${row.<column>}` и `${param.<name>}`.

Backend и client блокируют небезопасные URL-схемы `javascript:`, `data:` и `vbscript:`. Если шаблон ссылки дает небезопасный или пустой URL, ячейка отображается как обычный текст.

## Специальный шаблон CMDBuild model view

Для переноса функциональности соседнего проекта `../cmdbuild` введен специальный вид шаблона:

```json
{
  "version": 1,
  "kind": "cmdbBuildView",
  "protected": true,
  "cmdbBuildView": {
    "language": "auto",
    "showSystemAttributes": false,
    "sections": ["classes", "domains", "lookups"],
    "rootClass": "",
    "lookupScope": "used"
  }
}
```

Он не использует обычную DSL-цепочку выборок/сопоставлений. Backend собирает модель CMDBuild через текущую серверную авторизацию пользователя: классы, атрибуты, домены, lookup-типы и значения lookup. Собственная авторизация `../cmdbuild` не переносится.

Режимы выполнения такие же, как у обычных шаблонов:

- `dynamicUser` - HTML строится под правами текущего пользователя CMDBuild;
- `staticSnapshot` - редактор публикует снимок в Redis, runtime отдает готовую страницу без повторной проверки прав на исходную модель.

Шаблон `CmdbBuildView` считается protected/system: Designer скрывает удаление, а backend блокирует `DELETE` для этого специального вида шаблона. Устаревший флаг `protected` у обычных DSL-шаблонов игнорируется и удаляется при сохранении. Настройки редактируются в Designer в разделе `CMDBuild model view`; внешний вид приводится к минималистичному runtime-представлению проекта, без отдельного login screen и без тяжелого UI соседнего проекта.

- В `Classes` изначально видны только корневые классы. Кнопки `1`, `2`, …, `Все` задают глубину раскрытия дерева. Стрелка раскрывает подклассы. Нажатие на имя класса открывает атрибуты и `Related domains`, не меняя состояние ветки.
- В `Domains` группы по `Source` изначально свёрнуты. Можно выбрать `Destination` или `Без группировки`, развернуть или свернуть все группы. Строки формируются при раскрытии из уже загруженных данных. Если домен встречается в нескольких группах, переход из `Related domains` открывает группу текущего класса, когда она есть. При сортировке атрибуты остаются под выбранной строкой.
- Общий поиск и фильтры колонок применяются вместе. Счётчики показывают число найденных классов, доменов и справочников относительно общего количества. Домен в нескольких группах учитывается один раз. Предки, показанные только для навигации, не считаются совпадениями.
- Текстовый поиск работает по загруженной модели. По умолчанию унаследованные атрибуты в подклассах скрыты. Включите `Show inherited attributes`, чтобы видеть их и учитывать в поиске без изменения шаблона. Счётчики разделов и ссылки из атрибутов раскрывают цель перехода без дополнительных запросов.
- В таблицах атрибутов классов, доменов, атрибутов доменов и значений справочников первое нажатие на заголовок колонки сортирует строки по возрастанию, второе по убыванию, третье возвращает исходный порядок. Фильтр колонки поддерживает поиск по вхождению, выбор значений из списка (включая пустые) и сброс.
- Help сохраняет форматирование и HTML-таблицы, но не исполняемый контент.

Чтобы появились новые элементы управления, один раз обновите или повторно опубликуйте существующий снимок `staticSnapshot`. Версия кэша `dynamicUser` обновится автоматически.

## Права редактора

Редактор определяется правами CMDBuild на технический класс `Cst_QueryTemplate`. Отдельная ACL внутри проекта не ведется.

Обычный runtime пользователь должен иметь:

- чтение custom page;
- чтение `Cst_QueryTool`, `Cst_QueryToolConfig`, `Cst_QueryTemplate`, `Cst_QueryTemplateVersion`;
- права на бизнес-объекты, которые он должен видеть.

Runtime-выполнение не хранится в CMDBuild технических классах. Preview, `POST run`, iframe `GET run`, cache hit/miss и ошибки пишутся только в стандартные backend-логи.

## Designer UI

Designer расположен по адресу:

```text
/cmdbuild/dynamicpages/ui/designer
```

Основные разделы:

- список шаблонов;
- создание/копирование шаблона;
- входные переменные;
- группа объектов;
- сопоставление с объектами;
- итоговые данные;
- визуализация;
- кэширование;
- публикация;
- настройки;
- прогон.

Новая сессия открывает список шаблонов без авто-выбора первого шаблона.

Действия уровня страницы вынесены в закрепленную контекстную кнопочную строку сверху каждого route. Состав кнопок меняется по разделу: список шаблонов, конструктор, визуализация, кэш, публикация, настройки и диагностика показывают только релевантные действия.

## DSL

Исполняемый DSL является declarative JSON, а не JavaScript/SQL/CQL. Backend поддерживает операции:

- `findClassesByAttributeType`;
- `extractVariables`;
- `selectCards`;
- `expandRelations`;
- `composeRows`;
- `filterRows`;
- `intersectRows`;
- `joinRows`;
- `matchRows`;
- model/domain operations.

`selectCards` используется для business-data выборок и не является generic REST proxy. Визуальная `Группа объектов` компилирует правила scope в фильтры с `scope: include|exclude`, `path`, `negate`, `op` и `regex`/`value`. Операторы `exists`, `isIpv4` и `isIpv4Network` не используют правую часть; regex/value могут ссылаться на `${param.name}`.

Executor ограничивает число строк, классов, доменов, REST-вызовов и глубину раскрытия связей.

## Backend API

Основные endpoint'ы:

```text
GET  /cmdbuild/custom-api/session
GET  /cmdbuild/custom-api/model/catalog
GET  /cmdbuild/custom-api/model/classes
GET  /cmdbuild/custom-api/model/classes/:className
GET  /cmdbuild/custom-api/model/classes/:className/attributes
GET  /cmdbuild/custom-api/model/domains
GET  /cmdbuild/custom-api/model/domains/:domainName
GET  /cmdbuild/custom-api/auth/capabilities
GET  /cmdbuild/custom-api/auth/permission-scope
GET  /cmdbuild/custom-api/csrf
GET  /cmdbuild/custom-api/schema
POST /cmdbuild/custom-api/schema/bootstrap
GET  /cmdbuild/custom-api/config
PUT  /cmdbuild/custom-api/config
GET  /cmdbuild/custom-api/templates
POST /cmdbuild/custom-api/templates
GET  /cmdbuild/custom-api/templates/:code
PUT  /cmdbuild/custom-api/templates/:code
DELETE /cmdbuild/custom-api/templates/:code
POST /cmdbuild/custom-api/templates/:code/validate
POST /cmdbuild/custom-api/templates/:code/preview
GET  /cmdbuild/custom-api/templates/:code/run
POST /cmdbuild/custom-api/templates/:code/run
GET  /cmdbuild/custom-api/templates/:code/publish
POST /cmdbuild/custom-api/templates/:code/publish
POST /cmdbuild/custom-api/draft/validate
POST /cmdbuild/custom-api/draft/preview
```

## Runtime flow

Пользователь открывает:

```text
/cmdbuild/dynamicpages/ui/run/<templateCode>?root=<technicalRoot>&param=value
```

Ссылка просмотра сначала ищет явно опубликованный снимок по техническому root, коду шаблона и бизнес-параметрам. При совпадении backend отдаёт сохранённый результат без вызова CMDBuild, независимо от наличия или действительности cookie. HTML, `json=true` и `d2=true` используют один порядок выбора. Для публичной выдачи D2 source в публикации нужен `publish.publicD2Source=true`. Флаги формата не входят в бизнес-параметры.

`root` выбирает техническую схему и исключается из бизнес-параметров и их хеша. Если `root` отсутствует, применяется `CMDBDYNAMICPAGES_ROOT` или `Cst_QueryTool`. Ключ снимка версии 3 использует технический класс и Code. При отзыве поколение меняется до записи в CMDB; чтение требует совпадающего поколения. Для `exact` типизированные параметры передаются в `snapshotParams`. Снимки со старым ключом нужно переопубликовать.

При отсутствии снимка запрос с cookie переходит на защищённый путь; после его `403` снимок повторно не ищется. Если cookie нет, шаблон не выполняется. Ошибка поиска возвращает HTTP `503` с `reason=snapshot_storage_unavailable` без защищённого запуска. Прямой `GET /cmdbuild/custom-api/templates/<templateCode>/run?root=<technicalRoot>&param=value` по-прежнему требует действительную сессию. Отдельный `/cmdbuild/custom-api/public-snapshots/<templateCode>/run` остаётся публичным и читает только сохранённые снимки.

На защищённом пути runtime JSON различает пустой разрешённый результат (`200`), недействительную сессию (`401 cmdbuild_session_invalid`), отказ в технической схеме (`403 technical_schema_access_denied`) и явный отказ чтения бизнес-данных (`403 data_access_denied`). При отказе чтения нет частичного результата. `X-Request-ID` связывает ответ со структурированными логами. Если CMDBuild маскирует отказ как `404`, возможна общая ошибка выполнения.

Если проверка не подтвердила возможность использовать кэш или завершилась не полностью, backend не читает и не записывает кэш результатов. Данные читаются под текущей сессией с теми же лимитами. При успехе возвращаются `cache.status=bypass` и `cache.reason=access_probe_unconfirmed`.

Backend на защищённом пути:

1. Проверяет сессию и загружает шаблон из технической схемы выбранного `root`.
2. Проверяет параметры.
3. Проверяет cache policy.
4. Делает permission/visibility probe при необходимости.
5. Возвращает cache hit только после успешной проверки; иначе выполняет DSL через CMDBuild REST под текущей сессией.
6. Форматирует таблицы для Runtime UI.

## Архитектурные артефакты

Формализованные артефакты ведутся в [../aa](../aa/README.md) относительно этого файла:

- бизнес-процессы;
- информационная модель;
- deployment;
- OpenAPI;
- healthcheck map;
- secrets map;
- event logging map;
- metrics map;
- async/Kafka applicability notes.
