# Инструкция развертывания

Русская ветка. English branch: [deployment-guide.md](deployment-guide.md).

## 1. Предварительные условия

- CMDBuild доступен, локально по умолчанию `http://127.0.0.1:8090/cmdbuild`.
- `cmdbdynamicpages` backend/proxy запускается на `http://127.0.0.1:8093`.
- Redis доступен на `redis://127.0.0.1:6379/0`; в production пароль обязателен.
- Project-only nginx front доступен по `http://localhost:8088` и обслуживает только `/cmdbuild/*` и `/health/*`.
- Для первого создания схемы нужен CMDBuild role с `admin_classes_modify` и доступом к metadata/classes API.
- Для запуска динамических отчётов не нужны права администратора. Назначьте права по [схеме для читателя, редактора и администратора](#6-права-cmdbuild).

## 2. Backend/proxy

Локальный запуск:

```bash
npm run proxy:dev
```

Порт не менять: проект и инструкции ожидают `8093`.

Production env минимум:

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

По умолчанию список `CMDBDYNAMIC_SHARED_REPORT_SOURCE_CLASSES` пуст. Он управляет общими источниками при публикации снимков и при отключённой проверке по классам, но не отключает кэш проверенных динамических отчётов. До запуска проверьте [условия видимости источников](runbook.ru.md#чтение-источников-отчёта).

В репозитории есть backend `Dockerfile` для container deployment. Образ запускается от пользователя `node`, слушает `8093` и использует `/health/live` только как liveness container healthcheck. Structured logs всегда поступают в stdout/stderr; дальнейшую доставку выполняет platform collector, agent или sidecar. `docker compose ... logs` подтверждает только local output; внешний маршрут проверяется `scripts/verify-platform-log-route.sh` и platform-owned запросом к collector. Базовый Compose не задаёт Docker logging driver или topology syslog.

Для прямой доставки приложением в syslog задать `CMDP_SYSLOG_HOST` и запустить явный overlay:

```bash
docker compose --env-file .env -f docker-compose.runtime.yml -f docker-compose.syslog.yml up -d
```

Overlay устанавливает `CMDP_LOG_TARGET=stdout,syslog` и требует `CMDP_SYSLOG_HOST`; порт, protocol и facility настраиваются через `CMDP_SYSLOG_PORT`, `CMDP_SYSLOG_PROTOCOL` и `CMDP_SYSLOG_FACILITY`.
Production startup fail-closed, если не задан `CMDBDYNAMICPAGES_CSRF_SECRET` или `CMDP_PUBLIC_ORIGIN`. `CMDP_PUBLIC_ORIGIN` - публичный browser origin; `CMDBUILD_ORIGIN` - внутренний backend upstream и они могут различаться. `CMDP_NGINX_PUBLIC_HOST` и `CMDP_NGINX_PUBLIC_PROTO` должны совпадать с host[:port] и protocol `CMDP_PUBLIC_ORIGIN`; bundled nginx использует эти configured values, а не forwarding headers из запроса. `CMDP_DIAGNOSTIC_MODE=Verbose` включать только временно для incident diagnostics.
Admin-facing container handoff описан отдельно: [CONTAINER_DEPLOYMENT_ADMIN_GUIDE.md](CONTAINER_DEPLOYMENT_ADMIN_GUIDE.md).

Если платформа передает Redis secret только строкой, поддерживаются варианты:

```text
CMDBDYNAMIC_REDIS_PASSWORD=<secret>
CMDBDYNAMIC_REDIS_URL=redis://:password@redis-host:6379/0
```

Любой из этих вариантов должен приходить из deployment secret/env уровня контура, а не из git. Приоритет у `CMDBDYNAMIC_REDIS_PASSWORD_FILE`, затем `CMDBDYNAMIC_REDIS_PASSWORD`, затем пароль внутри `CMDBDYNAMIC_REDIS_URL`.

### Лимиты строк отчёта

В **Настройках выполнения** администратор задаёт для корня порог перехода на страницы (2 000 строк), максимум карточек на одну выборку (10 000) и время выполнения (60 секунд). Сохранённые значения действуют без перезапуска, в том числе для существующих шаблонов. Порог сравнивается с числом строк результата, а не прочитанных карточек. Размер страницы задаётся в **Визуализации** шаблона (1–100, по умолчанию 50). Подробнее: [какой лимит менять](runbook.ru.md#какой-лимит-менять).

Начальные значения задают `CMDP_EXECUTION_MAX_ROWS_ABSOLUTE`, `CMDP_LARGE_TABLE_MAX_ROWS`, `CMDP_DRAFT_PREVIEW_TIMEOUT_MS` (в миллисекундах). Порог не должен превышать доступный объём результата. Равенство допустимо.

| Технический предел | Переменная | По умолчанию и максимум |
| --- | --- | ---: |
| Просмотр карточек одной выборки | `CMDP_REPORT_SCAN_CAP` | 100 000 |
| Строк результата | `CMDP_REPORT_RESULT_CAP` | 50 000 |
| REST-чтений | `CMDP_REPORT_REST_CAP` | 10 000 |
| Связей карточки | `CMDP_REPORT_RELATIONS_CAP` | 50 000 |
| Классов или доменов в каталоге | `CMDP_REPORT_CATALOG_CAP` | 50 000 |
| Глубина обхода | `CMDP_REPORT_TRAVERSAL_CAP` | 5 |

Эти положительные целые значения позволяют снизить нагрузку на контур. Изменение переменных требует пересоздания backend. Без `CMDP_REPORT_SCAN_CAP` учитывается ранее заданный `CMDP_EXECUTION_MAX_SELECTION_SCAN_ROWS_ABSOLUTE`. Размер контекста помощника, визуальные ограничения D2, таймауты прокси и предел сопоставления (5 000 000 проверок правил) независимы.

### Каталог модели

`CMDP_REPORT_CATALOG_CAP` задаёт общий технический предел постраничного чтения каталога для отчётов, Designer и Assistant. Он применяется отдельно к классам и доменам. Таймауты при этом не меняются.

При `CMDP_CATALOG_CACHE_TTL_SEC=900` Redis хранит полные метаданные классов и доменов 15 минут. Значение `0` отключает этот кэш. Designer и Assistant могут использовать одну запись только в пределах одного корня и текущей сессии CMDBuild. Даже у одного пользователя разные сессии не делят кэш. Без Redis backend читает CMDBuild напрямую. Этот TTL не влияет на кэш результатов отчётов и контрольные точки Assistant.

В `assistant.mcp` остаются `enabled`, `allowedTools`, `maxContextBytes` (по умолчанию `12000`) и `timeoutMs` (по умолчанию `10000`). Старые карточки читаются без миграции. Backend игнорирует `maxClasses`, `maxDomains`, `maxRelationDomains` и `maxCandidateClasses` и удаляет их при полной записи настроек или сохранении с `scope=assistant`. Остальные секции сохраняются без перезаписи MCP.

Во внешнем MCP JSON-RPC у `cmdbuild_model_summary` по-прежнему есть аргументы `maxClasses` и `maxDomains`, у `cmdbuild_relation_hints` есть `maxDomains`. Они ограничивают только выдачу. Их пределы (`CMDP_ASSISTANT_MCP_MAX_CLASSES_ABSOLUTE` и `CMDP_ASSISTANT_MCP_MAX_DOMAINS_ABSOLUTE`, по умолчанию по `5000`) не сокращают исходный каталог или кэш.

## 3. Redis

Для dev:

```bash
docker compose -f docker-compose.nginx.yml up -d redis
```

Production Redis должен быть защищен паролем и использовать `rediss://`. `CMDP_TLS_CA_FILE_HOST` и `CMDP_TLS_CA_FILE=/run/certs/cmdbdynamicpages-ca.pem` задают один read-only private-CA PEM bundle для Redis, CMDBuild и LiteLLM; задавать оба только когда system trust не покрывает internal PKI. Предпочтительно передавать пароль через `CMDBDYNAMIC_REDIS_PASSWORD_FILE`; если используется строковая передача секрета, задавать `CMDBDYNAMIC_REDIS_PASSWORD` или password в `CMDBDYNAMIC_REDIS_URL` только через secret/env платформы. Plaintext `redis://` остается поддержанным для local и существующих deployment, но в production backend пишет runtime warning `redis_plaintext_transport`. Не хранить secrets или CA material в git или compose-файле репозитория.

LiteLLM Assistant опционален. Оставляйте `LITELLM_API_KEY_FILE_HOST` пустым, если Assistant не используется: compose смонтирует `/dev/null`. При включенном Assistant путь обязан существовать до `docker compose up` и быть читаемым обычным файлом, иначе Docker может создать каталог вместо secret file. Проверка без вывода ключа:

```bash
test -f "$LITELLM_API_KEY_FILE_HOST" && test -r "$LITELLM_API_KEY_FILE_HOST"
docker compose -f docker-compose.runtime.yml exec cmdbdynamicpages sh -c 'test -f /run/secrets/cmdbdynamicpages_litellm_api_key && test -r /run/secrets/cmdbdynamicpages_litellm_api_key'
```

## 4. Регистрация custom page

Собрать zip:

```bash
npm run build:zip
```

Загрузить `dist/cmdbdynamicpages-custompage.zip` в CMDBuild custom pages с параметрами:

```text
name: CmdbDynamicPages
description: CMDB Dynamic Pages
alias: widget.cmdb-dynamic-pages
componentId: view.custompages.CmdbDynamicPages.CmdbDynamicPages
active: true
```

Проверочный launcher URL:

```text
http://127.0.0.1:8093/cmdbuild/ui/?cmdpMode=designer#custompages/CmdbDynamicPages
```

Прямой Designer URL:

```text
http://127.0.0.1:8093/cmdbuild/dynamicpages/ui/designer
```

## 5. Создание технической схемы

1. Войти в CMDBuild через proxy `8093` под административной ролью с `admin_classes_modify`.
2. Открыть Designer.
3. Перейти в меню `Управление схемой и настройками` -> `Схема`.
4. Указать:
   - технический root, например `Cst_QueryTool`;
   - описание root;
   - родительский суперкласс, под которым будет создан root.
5. Нажать `Проверить схему`.
6. Убедиться, что нет конфликтов.
7. Поставить подтверждение non-destructive bootstrap.
8. Нажать `Создать недостающее`.

Bootstrap создает только недостающие классы и атрибуты. Он не удаляет, не переносит и не меняет типы существующих объектов CMDBuild.

Администратор bootstrap должен иметь права CMDBuild на изменение модели классов: создание классов под выбранным parent superclass, создание атрибутов, чтение metadata classes/attributes и проверку существующей схемы. После bootstrap эту роль не нужно выдавать обычным редакторам шаблонов.

### Assistant Token Budget And Capture Policy

Per-root budget: `Cst_QueryToolConfig.RuntimeConfigJson.assistant.llm.maxTokens`
(default `16384`). Каждый Assistant LiteLLM request передаёт effective значение как
`max_tokens`, ограниченное deployment env `CMDP_ASSISTANT_LLM_MAX_TOKENS_ABSOLUTE`
(default `131072`), поставляемым в runtime Compose. Изменение env требует пересоздания
backend. Provider context/output limits, byte budgets и timeout действуют независимо.
Старый `CMDP_ASSISTANT_MAX_TOKENS` не поддержан.

`assistant.diagnostics` хранит только policy: `captureDurationSec=900` (max `3600`),
`retentionSec=86400` (max `604800`), `maxBodyBytes=8388608`, `maxTraceBytes=33554432`,
`maxStoredBytes=268435456`. Фактический capture `Off|Basic|Verbose` default `Off`,
временно включается admin API в Redis per root для всех его пользователей.
Сохранение policy и restart не включают и не продлевают capture. Защитить Redis и
exports; redaction до записи, тела не идут в stdout. Это не замена обязательного
operational log sink. См. [Assistant capture](runbook.ru.md#assistant-capture).

## 6. Права CMDBuild

**Для просмотра динамического отчёта по ссылке** дайте пользователю чтение шаблона, конфигурации и данных отчёта. Запись, история версий и доступ к Custom Page для этого не нужны. **Для просмотра уже опубликованного статического снимка** BFF не требует входа в CMDBuild. Учитывайте это при выборе данных для публикации.

### Что назначить группе

У BFF нет отдельных учётных записей администраторов. Сервис проверяет права текущей сессии CMDBuild. `Report_Viewer`, `Report_Designer` и `Report_Admin` ниже обозначают рекомендуемые группы CMDBuild. Их имена ничего не разрешают сами по себе.

Пример для корня `Cst_QueryTool`. Для другого корня возьмите фактические имена из технической схемы. **R** означает чтение, **C** создание, **U** изменение, **D** удаление. Это операции, а не обязательно четыре отдельных переключателя в CMDBuild.

| Объект или привилегия | Читатель (`Report_Viewer`) | Редактор (`Report_Designer`) | Администратор (`Report_Admin`) |
|---|---|---|---|
| `Cst_QueryTool` (суперкласс) | Отдельно не требуется | R | Полные права на схему |
| `Cst_QueryTemplate` | R | R, C, U | R, C, U, D |
| `Cst_QueryTemplateVersion` | Не требуется | R, C | R, C, U, D |
| `Cst_QueryToolConfig` | R | R | R, C, U |
| Custom Page `CmdbDynamicPages` | R только для запуска из меню | R | R |
| Предметные классы отчёта и используемые поля | R | R | R |
| Классы по ссылкам и связям, включая нужные подклассы | R | R | R |
| Используемые домены и связи | R | R | R |
| Используемые справочники | R | R | R |
| `admin_classes_modify` | Нет | Нет | Да |

Административный столбец рассчитан на обслуживание схемы. Для обычной записи истории не нужны U и D. Не выдавайте запись на весь суперкласс редакторам: проверьте итоговые права на каждом подклассе с учётом наследования.

1. В модуле администрирования откройте [Groups and Permissions](https://docs.cmdbuild.org/docs/4.2/administrator/security-and-administration/groups-and-permissions), выберите или создайте группу и в **Permissions → Classes** настройте доступ по матрице. Если интерфейс объединяет операции в `Write`, проверьте фактические права на создание, изменение и удаление. Скрытая кнопка не заменяет запрет операции.
2. Проверьте видимость нужных карточек и полей. Для шаблона важны `Code`, `Active` и `SpecJson`, для конфигурации корня нужны `Code`/`RootCode`, `Active` и `RuntimeConfigJson`. Если активной конфигурации нет, действуют значения по умолчанию. Обычный запуск может использовать их и при отказе в чтении. Отдельно проверьте `GET /cmdbuild/custom-api/config?root=Cst_QueryTool`: при открытии страниц большой таблицы, публикации и чтении вызываемого отчёта (`callReport`) отказ блокирует расчёт.
3. По выборкам, фильтрам, сопоставлениям, группировкам и диаграммам составьте список зависимостей. Проверьте чтение данных и метаданных от имени группы: оба конца домена, направление, разрешённые подклассы, ссылки и справочники, включая родителей иерархического справочника. Строки про домены и справочники означают доступность через CMDBuild, а не отдельные вкладки прав.
4. Для входа через меню назначьте **Custom pages → CmdbDynamicPages → Read**. В ссылке меню группы укажите код сохранённого шаблона, например `/cmdbuild/ui/?cmdpTemplate=AssetReport&root=Cst_QueryTool#custompages/CmdbDynamicPages`. Без кода открывается Designer. Для прямой ссылки на отчёт право на Custom Page не требуется. Назначьте группу пользователю и проверьте результат в новой сессии с этой группой.

### Как открывается отчёт

Прямая ссылка: `/cmdbuild/dynamicpages/ui/run/<TemplateCode>?root=Cst_QueryTool`. Схема показывает проверки BFF. Внешний reverse proxy может отдельно требовать вход.

```mermaid
flowchart TD
    URL["Открыть ссылку отчёта"] --> SNAP["Найти снимок в Redis"]
    SNAP -->|Найден| PUBLIC["Показать снимок без входа"]
    SNAP -->|Ошибка| STORE["503: проверить хранилище"]
    SNAP -->|Не найден| TOKEN{"Есть cookie сессии?"}
    TOKEN -->|Нет| MISS["Публичная страница: снимок отсутствует"]
    TOKEN -->|Да| SESSION{"Сессия активна?"}
    SESSION -->|Нет| LOGIN["401: войти в CMDBuild"]
    SESSION -->|Да| TECH["Прочитать шаблон и настройки"]
    TECH -->|Ошибка| CHECK["Найти причину по ID запроса"]
    TECH -->|Успех| CACHE{"Кэш включён?"}
    CACHE -->|Нет| RUN["Рассчитать с правами пользователя"]
    CACHE -->|Да| ACCESS["Проверить доступ к зависимостям"]
    ACCESS -->|Обязательная проверка не пройдена| CHECK
    ACCESS -->|Можно без кэша| RUN
    ACCESS -->|Доступ подтверждён| HIT{"Результат актуален?"}
    HIT -->|Да| SHOW["Показать отчёт"]
    HIT -->|Нет| RUN
    RUN -->|Успех| SHOW
    RUN -->|Ошибка| CHECK
```

- **Статический снимок.** При совпадении параметров BFF отдаёт сохранённые данные без проверки прав читателя на исходные классы. Отсутствующий снимок не создаётся анонимным запросом. «Перечитать снимок» не пересчитывает данные. Вошедший читатель с правами на запуск может пересчитать отчёт для себя. «Обновить общий снимок» требует явного разрешения в настройках публикации и права публикации текущего пользователя, а не совпадения с автором.
- **Динамический отчёт.** Обычная таблица, страницы большой таблицы и диаграммы D2 используют права на свои источники. При `callReport` проверьте также чтение каждого вызываемого шаблона и доступ к данным его экспорта. Создание и общее обновление статического снимка с `callReport` не поддерживаются (`snapshot_report_call_unsupported`).

### Кэш и права на карточки

По умолчанию `CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE=1`. Оставьте эту политику, только если чтение класса открывает все его карточки, а чтение домена и обоих классов открывает все связи. При этой политике режим `spec.cache.scopeMode` определяет проверку полей и использование результата:

- `permissionOnly`: используемый активный атрибут наследует подтверждённое право чтения класса, только если отсутствуют оба признака `_can_read` и `permissions._can_read`. Явный запрет сохраняется.
- `visibilityHash`: чтение поля нужно подтвердить явно. Необязательная колонка может скрываться, обязательное поле фильтра или ключ сопоставления пропустить нельзя. Это проверка полей, а не изоляция карточек.
- `privateUser`: результат хранится отдельно для пользователя, право класса на поля не переносится.
- `disabled`: кэш шаблона отключён.

**Полная иерархия (`fullPath`).** При включённой проверке по классам режимы `permissionOnly` и `visibilityHash` допускают общий результат и для полных путей. Убедитесь, что права не различаются по отдельным значениям внутри каждого справочника, включая родительские. BFF [проверяет один элемент каждого использованного типа](runbook.ru.md#иерархия-справочника), поэтому при ограничениях на отдельные значения выберите `privateUser` или `disabled`. Явный `"shareMode": "user"` сохраняет персональный результат. При `CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE=0` результаты с `fullPath` по-прежнему изолированы по пользователю.

**Если пользователям доступны разные карточки или связи**, до допуска пользователей выполните оба шага:

1. На всех экземплярах до запуска задайте `CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE=0` и оставьте `CMDBDYNAMIC_SHARED_REPORT_SOURCE_CLASSES` пустым. Отключение проверки по классу само по себе не отключает кэш готовых результатов.
2. В каждом затронутом шаблоне, включая вызываемые, в Designer выберите **Кэширование → Режим доступа → Персонально на пользователя** (`privateUser`) или **Отключено** (`disabled`). Примените настройки кэша, сохраните шаблон и проверьте `spec.cache.scopeMode`. Не публикуйте данные с разной видимостью в общем снимке.

### Кто может изменять отчёт

- **Designer.** Для открытия интерфейса `/cmdbuild/dynamicpages/ui/designer` нужна сессия. Чтение шаблонов позволяет видеть их описание и спецификацию, но не даёт права сохранять изменения. Скрытие Custom Page не отзывает права на технические классы.
- **Сохранение и публикация.** Для создания нужна C на классе шаблонов. При обычном создании право проверяет CMDBuild при записи. При изменении и публикации BFF проверяет `_can_update` карточки шаблона, при удалении проверяет `_can_delete`. Только при отсутствии логического значения флага карточки используется флаг класса. Защищённые шаблоны удалять нельзя. Отдельного права «публиковать» нет. История пишется после сохранения: при ошибке проверьте `versionLog.success`, сам шаблон уже мог сохраниться.
- **Администрирование.** Для создания схемы, изменения лимитов выполнения и управления диагностикой проверьте `rolePrivileges.admin_classes_modify=true` в текущей сессии. Для API диагностики помощника и сохранения её политики дополнительно нужен `data._can_read=true` в ответе `GET /cmdbuild/services/rest/v3/classes/Cst_QueryToolConfig`. Чтения карточки недостаточно.
- **Настройки.** Для записи конфигурации нужны C для новой карточки или U для существующей. Не выдавайте их только ради редактирования шаблона: обычные настройки и настройки помощника не требуют отдельной привилегии `admin_classes_modify`.

### Проверка после назначения прав

1. **Читатель.** В новой сессии без административной роли откройте **динамический** отчёт без опубликованного снимка из меню и по прямой ссылке. Проверьте известные данные и вторую страницу или диаграмму. При разных правах выполните тот же запрос сначала под читателем с более широким доступом, затем с ограниченным. Повторите с теми же параметрами. У каждого должны быть только разрешённые карточки и связи.
2. **Редактор.** Для проверки публикации проверьте доступность Redis и возьмите отдельный активный шаблон без `callReport` с данными, разрешёнными для публичного показа. Выберите `publish.mode=staticSnapshot`, подтвердите предупреждение (`publish.warningAccepted=true`), сохраните шаблон и проверьте историю. Опубликуйте из Designer и откройте ссылку с теми же параметрами без сессии. Это не проверка прав на динамический отчёт.
3. **Отказ в записи.** Под читателем проверьте запрет изменения и публикации этого же подготовленного шаблона (`403 template_update_forbidden`). Ошибка `400 publication_settings_not_saved` указывает на настройки шаблона, а не на права.
4. **Администратор.** Проверьте схему, сохраните лимиты выполнения в тестовом корне и перечитайте их. Проверьте статус диагностики помощника и отдельно сохранение её политики. Сохранение политики не включает захват.

При ошибке сопоставьте ID запроса (`X-Request-ID`) с журналом backend или с записью в «Диагностике», если захват был включён до запроса. Подробнее в [руководстве по эксплуатации](runbook.ru.md).

| Признак | Что проверить |
|---|---|
| «Страница отсутствует для загрузки» без сессии (`snapshot-miss`) | Для этих параметров нет снимка. Для динамического запуска сначала войдите в CMDBuild через тот же адрес. |
| HTTP 401 / `cmdbuild_session_invalid` | Действительность переданной сессии CMDBuild. |
| `technical_schema_access_denied` | Корень в ссылке, чтение технического класса и карточки шаблона или конфигурации. |
| `report_runtime_config_unavailable` | При расчёте проверьте ответ CMDBuild и формат `RuntimeConfigJson`. |
| `runtime_config_unavailable` | При сохранении лимитов и политики диагностики проверьте `RuntimeConfigJson`, полноту списка (`meta.total` равно числу карточек) и отсутствие дублей конфигурации корня. |
| `data_access_denied` | Чтение исходных и связанных данных, а также `Cst_QueryToolConfig` при строгой проверке настроек. |
| HTTP 403 `report_execution_limits_forbidden` / `Assistant diagnostics access denied.` | Привилегия текущей сессии, для диагностики также явное право чтения класса конфигурации. |
| `metadata_permission_unconfirmed` | Доступность метаданных, `active` и `_can_read`. Это может быть причиной пропуска кэша при успешном отчёте. |
| HTTP 422 `report_class_access_unconfirmed` с `domain_endpoints_unconfirmed` | В `diagnostics.classAccess.accessIssue` проверьте название шага (`stepLabel`, если задано), сторону домена, направление и наследование. При выборе суперкласса исключённые подклассы пропускаются до запроса связей. Явный переход через исключённый класс недопустим. |
| Справочники есть в зависимостях, но нет контрольных запросов | При первом расчёте BFF может читать сами справочники. При повторной выдаче проверьте `cacheDecisions.lookupChecks` и `lookupConfirmed`. При `lookup_supplied_unverified` путь получен готовым, кэш результата не применяется. |
| HTTP 403 `template_update_forbidden` | `_can_update` конкретной карточки шаблона, затем класса, если флага карточки нет. |

### Настройка помощника в Designer

Опциональный LiteLLM assistant не участвует в runtime rendering. Включайте его только для генерации черновиков в Designer через `Cst_QueryToolConfig.RuntimeConfigJson.assistant.llm.enabled`, `LITELLM_BASE_URL`, `CMDP_LITELLM_ALLOWED_BASE_URLS`, `LITELLM_MODEL` и `LITELLM_API_KEY_FILE` или `LITELLM_API_KEY`. API key не хранится в git и должен подаваться через механизм секретов контура. RuntimeConfig baseUrl вне server-side allowlist отклоняется до использования API key. `CMDP_ASSISTANT_ENABLED` deprecated и больше не блокирует assistant calls. `CMDP_ASSISTANT_TIMEOUT_MS` не поддерживается. `POST /cmdbuild/custom-api/mcp` доступен только для чтения в рамках действующей сессии CMDBuild с правами текущего пользователя.

#### Время ожидания помощника

`Cst_QueryToolConfig.RuntimeConfigJson.assistant.mcp.timeoutMs` задаёт одно значение в миллисекундах. Все обращения к инструментам в пределах одного этапа сбора MCP-контекста делят это время между собой. Каждый вызов LiteLLM получает столько же времени отдельно. Минимум составляет 1 секунду (`1000` мс), значение по умолчанию осталось прежним: **10 секунд** (`10000` мс). Стандартный верхний предел повышен с 60 до **300 секунд**.

При `PUT /cmdbuild/custom-api/config?scope=assistant` поле `timeoutMs` необязательно.
Если оно передано, backend принимает только целые числа от `1000` до действующего
`CMDP_ASSISTANT_MCP_TIMEOUT_MS_ABSOLUTE` включительно. При чтении и полной записи
без `scope` сохраняется контракт RAW (`minimum: 1`); рабочие пределы применяются
при выполнении. При увеличении потолка отдельно проверьте запас времени Nginx.

При обновлении:

1. Проверьте окружение backend. По умолчанию Compose передаёт `CMDP_ASSISTANT_MCP_TIMEOUT_MS_ABSOLUTE=300000`. Если в конфигурации развёртывания явно осталось `60000`, действующий предел по-прежнему равен 60 секундам. Измените это значение и пересоздайте backend, чтобы применить новое окружение.
2. Обновление не меняет сохранённые настройки. Если для нужного корня сохранено 60 секунд, откройте в Designer **«Настройки помощника»**. Измените поле **«Время ожидания MCP и LLM, с»**, например на `120` или `180` (`120000` или `180000` мс в JSON), и сохраните. Для изменения этого поля перезапуск не нужен.
3. Проверьте собственные таймауты внешнего прокси для всего POST и LiteLLM/провайдера для каждого вызова модели. Локальный `assistant_timeout` и HTTP `504` от вышестоящего сервиса различаются: смотрите этап и действующий лимит в диагностике.

Один POST может включать два последовательных этапа: сбор MCP-контекста и вызов LLM либо две попытки интерпретации D2. Браузер отводит на POST до **2 × действующий таймаут + 5 секунд** (605 секунд при 300 секундах на этап). В комплектном Nginx `CMDP_NGINX_ASSISTANT_READ_TIMEOUT=660s` задаёт `proxy_read_timeout` только для префикса `/cmdbuild/custom-api/assistant/` и точного пути `/cmdbuild/custom-api/mcp`. Для остальных маршрутов custom API сохраняется `CMDP_NGINX_CUSTOM_API_READ_TIMEOUT=70s`.

Когда время сбора контекста истекает, backend прекращает новые чтения MCP и предупреждает о неполном контексте. Сопоставление D2 выполняет не более одного вызова LLM за POST. При временной ошибке браузер может один раз повторить этап отдельным POST с той же контрольной точкой сессии. При повторе `topology` используется уже подтверждённый результат `roles`. Отмена запроса D2 прерывает активный вызов LLM и освобождает слот выполнения. Повтор не увеличивает лимиты.

Изменение таймаута не продлевает TTL. Для длинных цепочек D2 проверьте, хватает ли `CMDP_D2_IMPORT_PROPOSAL_TTL_MS` (по умолчанию `1800000`, 30 минут) на анализ, проверку, повторы и применение. При необходимости увеличьте его отдельно. Если срок предложения истёк, повторите анализ. Если контрольная точка истекла или недействительна, начните сопоставление заново.

#### Диагностика и контекст модели

При ошибке Designer раскройте «Техническая диагностика» под сообщением: HTTP status и Request ID видны в заголовке даже у свернутого блока. Кнопка копирования передаёт безопасный отчёт с этапом, длительностью, относительным API-путём без query, клиентским и серверным Request ID, форматом ответа, доступными лимитами и подтверждённым checkpoint. Ответ `502` с HTML не определяет виновный upstream: сопоставляйте Request ID с журналами reverse proxy и backend. Отсутствие ответа, клиентский timeout и отмена обозначаются отдельно; deadline охватывает также чтение тела ответа. Фрагмент ответа ограничен 4 KiB, весь отчёт — 16 KiB; данные аутентификации, тела запросов, промты и Spec не включаются. Отчёт не сохраняется и не переносится на другой шаблон или операцию. Если браузер запрещает clipboard, выделите текст отчёта вручную.

После успешной генерации и проверки цепочка автоматически меняет только черновик. Запрос по старому черновику не отправляется, пока обновление цепочки не завершилось. Чтобы проверить карточки до сохранения, откройте «Извлечение», выберите именованный результат и нажмите «Извлечь по шаблону». Интерфейс различает незапущенную выборку, ноль строк, отсутствие источника, ограниченный результат и ошибку. Для реального нуля проверьте класс, фильтры и видимость карточек под той же ролью CMDBuild.

При захвате `Basic` администратору доступны безопасные метаданные операций. Для Apply `Verbose` добавляет счётчики, но в обоих режимах трасса не содержит Spec, промтов, фильтров, параметров и сырых ошибок. Для «Извлечения» и «Прогона» `Verbose` сохраняет структуру выполнения и лимиты без карточек и значений параметров. Если до обновления использовался `Verbose` для Apply, администратор может остановить захват и нажать «Очистить» в настройках диагностики Assistant: это удалит **все** сохранённые трассы выбранного корня, не меняя шаблоны. Уже скачанные файлы это действие не удаляет.

Распознавание класса использует техническое metadata `name`, а не `Code` карточки; точное исходное `description` или переведённое `_description_translation` имеет приоритет над частичным описанием. Отсутствие в bounded catalog не означает отсутствия в CMDBuild: явный технический identifier требует адресной проверки metadata в тех же правах, allowlist и оставшихся бюджетах. Неполный контекст или отказ доступа нужно сообщать явно, не подменяя класс молча. См. [метаданные Assistant](cmdbuild-assistant-metadata-guide.ru.md).

Раздел [Настройка LiteLLM и провайдера](CONTAINER_DEPLOYMENT_ADMIN_GUIDE.md#llm-connection-setup) описывает настройку с vLLM, OpenAI, OpenAI-compatible API или Ollama, различия между API-ключами, включение ассистента в Runtime-настройках и устранение неполадок.

Задайте `CMDP_ASSISTANT_LLM_MAX_REQUEST_BYTES_ABSOLUTE=2097152` и `CMDP_ASSISTANT_LLM_MAX_RESPONSE_BYTES_ABSOLUTE=4194304` как deployment ceilings. Настройки `Cst_QueryToolConfig.RuntimeConfigJson.assistant.llm.maxRequestBytes` (default `524288`) и `assistant.llm.maxResponseBytes` (default `1048576`) могут задавать меньшие лимиты, но server-side clamp не позволяет превысить absolute caps. В LiteLLM могут передаваться authoring literals из Assistant prompts, filters, D2 Notes, templates и mapping rules. Runtime rows, resolved parameter values, CMDBuild cards и raw D2 source автоматически не отправляются; они включаются только если пользователь явно помещает их в authoring text.

## 7. Nginx same-origin front

Локальный запуск:

```bash
npm run nginx:dev
```

Повторный запуск пересоздаёт только сервис `nginx` текущего проекта из этой
рабочей копии. При конфликте имени или меток см. [проверку владельца](runbook.ru.md).

Ключевые маршруты:

```text
http://localhost:8088/cmdbuild/ -> http://127.0.0.1:8093/cmdbuild/
http://localhost:8088/health/  -> http://127.0.0.1:8093/health/
http://localhost:8088/         -> 404
```

Этот nginx обслуживает только маршруты `cmdbdynamicpages`. Внешние порталы разворачиваются и проксируются отдельно.

В production с external TLS reverse proxy browser всегда открывает CMDBuild UI, custom page и `/cmdbuild/custom-api/*` через один `CMDP_PUBLIC_ORIGIN`, например `https://custom.example.local`. Задать `CMDP_NGINX_PUBLIC_HOST=custom.example.local` и `CMDP_NGINX_PUBLIC_PROTO=https`; bundled nginx передает только эти configured values и не доверяет client-supplied `Host` или forwarding headers. Internal `CMDBUILD_ORIGIN`, например `https://vr2.internal.example`, не публикуется пользователям. Проверить, что `/cmdbuild/ui/config.js`, redirects и CMDBuild session cookie используют public hostname, а не internal upstream.

Если контур разворачивается совместно с WikiAI, используйте дополнительные
договоренности из [wikiai-integration.ru.md](wikiai-integration.ru.md):
WikiAI индексирует только anonymous `staticSnapshot`, а `dynamicUser` runtime
остается live-контекстом текущего пользователя и не пишется в общий индекс.

## 8. Проверки после развертывания

```bash
npm run ci
npm run container:check
npm test
npm run test:api
npm run test:nginx
```

С валидной CMDBuild cookie:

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

`/health/live` - только liveness: он подтверждает, что Node process отвечает на HTTP, и используется Docker healthcheck. `/health/ready` - readiness: в production он должен видеть Redis и CMDBuild upstream до rollout или traffic routing. `/metrics` отдает агрегированные Prometheus counters/gauges и не должен использоваться как readiness gate.

## 9. Production notes

### Приёмка переноса шаблонов

- Backend и встроенный редактор должны обслуживаться одной обновлённой сборкой. Используются существующие same-origin JSON/CSRF pipeline и CMDBuild session; отдельные сервис, порт, LLM key и миграция БД не нужны.
- Export/prepare используют общий с Save лимит тела `TEMPLATE_REQUEST_MAX_BYTES`, настраиваемый через `CMDP_TEMPLATE_REQUEST_MAX_BYTES`, и существующие structural collection limits. Согласуйте лимит reverse proxy; превышение возвращает HTTP 413.
- Структурные бюджеты HTTP: `CMDP_INPUT_MAX_COLLECTION_ITEMS` (default 5000, absolute 50000) и `CMDP_INPUT_MAX_TOTAL_ITEMS` (default 50000, absolute 500000). Это не глобальные caps pure transfer module. Проверки каталога используют `executionLimits` назначения: для каталогов и REST применяются вычисленные сервером пределы. Проверьте фактические `checks.summary.limits` и проблемы достижения бюджета: backend не расширяет поиск автоматически и не вызывает LLM.
- Окружения должны иметь одинаковую модель CMDBuild и права на шаблоны: чтение источника для экспорта, создание для нового, чтение/изменение назначения для замены. Различия модели показываются как проблемы проверки, автоматической миграции схемы нет.
- Проверьте экспорт несохранённых описания, схем, правок Diagram, D2 source и запросов Assistant. Скачивание не должно создавать/обновлять шаблон или версию.
- Отдельно проверьте Diagram → список → экспорт, приоритет всех четырёх источников defaults и замену затенённого ID: неподтверждённая активная зависимость не должна получить `executionReady:true`. Для DSL без visual models проверьте конечное поле вложенного reference/domain path. Изменение prompt во время запроса Assistant не должно оставлять кнопку подготовки заблокированной после завершения запроса.
- Импортируйте файл в режимах new/replace, проверьте проблемы и явные ID/URL overrides, подтвердите обязательные ссылки, сначала отмените применение, затем подтвердите staging. До обычного Save CMDBuild не меняется. Готовый новый шаблон по умолчанию активен, неготовый сохраняется неактивным; замена сохраняет identity/активность/историю назначения и отклоняет устаревший baseline hash.
- Пакет `needsAttention` с неполным/неподписанным сопоставлением остаётся доступен для редактирования и сохранения незавершённым. Готовность выполнения не должна подразумеваться; перенос не вызывает LLM и не публикует.
- Браузерная регрессия: `node tests/ui/template-transfer.test.mjs` (Playwright и системный Chrome либо `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`). API в тесте замокирован; для поставленного контура отдельно выполните описанный выше сценарий с реальной авторизацией. Порядок действий и API: [README](../README.ru.md#экспорт--импорт), [OpenAPI](../aa/openapi.yaml).

- Не включать generic REST proxy.
- Не логировать `cookie`, `authorization`, `CMDBuild-Authorization`, CSRF tokens и Redis password.
- Держать `CMDP_DIAGNOSTIC_MODE=off` по умолчанию; `Basic` или временный `Verbose` включать только через deployment configuration.
- State-changing API должны проходить same-origin + CSRF и передавать `Content-Type: application/json`, если тело запроса JSON.
- Оставлять `CMDP_PROXY_ALLOWLIST_STRICT=true`, если только контролируемое развертывание явно не требует проксировать дополнительные CMDBuild paths.
- Применять reverse-proxy rate limiting, эквивалентный bundled nginx `limit_req` rules для `/cmdbuild/custom-api/`, `/cmdbuild/dynamicpages/` и общего `/cmdbuild/` traffic.
- Задавать `CMDBDYNAMICPAGES_CSRF_SECRET` из стабильного внешнего secret; random fallback предназначен только для local/dev.
- Включать `CMDBDYNAMIC_REDIS_REQUIRED=true` для production scale-out или когда static snapshots входят в service contract.
- Redis RDB snapshot нужен для static snapshot страниц.
- Если без сессии отображается `Страница отсутствует для загрузки`, сверьте корень, код и параметры. Для динамического запуска войдите в CMDBuild. Если нужен отсутствующий публичный снимок, его должен опубликовать пользователь с правом изменения шаблона и чтения источников.
