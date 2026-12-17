# cmdbdynamicpages

Русская ветка документации. Английская ветка остается в [README.md](README.md), архитектурные артефакты лежат в [aa/](aa/README.md).

Проект решает две задачи:

- Designer UI для подготовки шаблонов динамических страниц и хранения их JSON-описаний в технических классах CMDBuild;
- Runtime UI для запуска шаблона по URL и вывода результата таблицами в рамках прав текущего пользователя CMDBuild либо как опубликованный статический снимок.

Пошаговая инструкция развертывания: [docs/deployment-guide.ru.md](docs/deployment-guide.ru.md).
Контейнерная поставка для администраторов: [docs/CONTAINER_DEPLOYMENT_ADMIN_GUIDE.md](docs/CONTAINER_DEPLOYMENT_ADMIN_GUIDE.md).
Отдельная интеграция с MediaWiki/WikiAI описана как внешний контракт:
[docs/wikiai-integration.ru.md](docs/wikiai-integration.ru.md).

## Текущая архитектура

CMDBuild custom page оставлен тонким launcher-компонентом. Он не содержит сложный UI, а перенаправляет браузер на backend-owned маршруты проекта:

```text
/cmdbuild/dynamicpages/ui/designer
/cmdbuild/dynamicpages/ui/designer/<section>
/cmdbuild/dynamicpages/ui/run/<templateCode>?root=<technicalRoot>&param=value
```

Все маршруты находятся под `/cmdbuild`, поэтому браузер автоматически отправляет `HttpOnly` cookie CMDBuild. JavaScript не читает и не пересылает `CMDBuild-Authorization`; backend получает cookie на same-origin маршруте и сам вызывает CMDBuild REST с серверным заголовком `CMDBuild-Authorization`.

В production `CMDP_PUBLIC_ORIGIN` задает единственный public browser origin, а `CMDBUILD_ORIGIN` остается internal backend upstream. Они могут различаться при TLS-terminated reverse proxy, но internal URL не должен попадать в browser traffic.

Bundled nginx передает `Host`, `X-Forwarded-Host` и `X-Forwarded-Proto` из явных `CMDP_NGINX_PUBLIC_HOST` и `CMDP_NGINX_PUBLIC_PROTO`, которые совпадают с `CMDP_PUBLIC_ORIGIN`; client-supplied forwarding headers не являются источником доверия. Local defaults используют `http://localhost:8088`.

Срок жизни пользовательской сессии задает CMDBuild/Tomcat, а не `cmdbdynamicpages`. На текущем стенде server-side idle timeout составляет 30 минут неактивности. Ориентировочный блок настройки находится в Tomcat `web.xml`:

```xml
<session-config>
    <session-timeout>30</session-timeout>
</session-config>
```

Значение указывается в минутах. Это не TTL runtime-кэша шаблона: cookie может оставаться в браузере, но для защищённых запросов backend проверяет `/sessions/current`, и после истечения CMDBuild-сессии пользователь должен авторизоваться заново.

Компоненты разработки:

```text
CMDBuild UI/REST          http://127.0.0.1:8090
cmdbdynamicpages proxy    http://127.0.0.1:8093
nginx same-origin front   http://localhost:8088
Redis                     redis://127.0.0.1:6379/0
```

Порты при пересборке не меняем.

## Custom Page

Файл custom page:

```text
src/CmdbDynamicPages.js
```

Прямой вход через CMDBuild launcher:

```text
http://127.0.0.1:8093/cmdbuild/ui/?cmdpMode=designer#custompages/CmdbDynamicPages
```

Если `cmdpTemplate` не задан, launcher открывает Designer. Если `cmdpTemplate` задан, launcher открывает Runtime:

```text
http://127.0.0.1:8093/cmdbuild/ui/?cmdpTemplate=testtemplate&city=city49#custompages/CmdbDynamicPages
```

Предпочтительные прямые URL:

```text
http://127.0.0.1:8093/cmdbuild/dynamicpages/ui/designer
http://127.0.0.1:8093/cmdbuild/dynamicpages/ui/run/testtemplate?city=city49
```

## Запуск разработки

Backend/proxy:

```bash
npm run proxy:dev
```

Redis:

```bash
docker compose -f docker-compose.nginx.yml up -d redis
```

Nginx для same-origin iframe:

```bash
npm run nginx:dev
```

Проверки:

```bash
npm test
npm run test:static
npm run test:unit
npm run test:api
npm run test:ui
npm run test:nginx
npm run check
npm run diag
npm run e2e
npm run e2e:write
npm run e2e:limited
npm run nginx:test
```

`npm test` выполняет syntax check, статическую проверку OpenAPI/ссылок `aa/` и unit-тесты. `test:unit` покрывает ключи runtime cache, cooldown refresh, defaults параметров, IPv4-сравнения, dependency map и маскирование логов. `test:api` является smoke-контрактом для уже запущенного proxy на `8093`; если proxy недоступен, тесты помечаются как skipped. `test:ui` запускает skip-safe Playwright smoke, только если Playwright установлен и есть валидная CMDBuild cookie. `test:nginx` проверяет project-only nginx config и маршруты `cmdbdynamicpages` через `localhost:8088`.

## Redis и секреты

Для production Redis должен быть защищен паролем и использовать `rediss://`. Пароль и CA material не хранятся в git и не должны попадать в compose-файлы репозитория. Предпочтительная настройка:

```text
CMDBDYNAMIC_REDIS_URL=rediss://redis.example.local:6380/0
CMDP_TLS_CA_FILE=
CMDP_TLS_CA_FILE_HOST=
CMDBDYNAMIC_REDIS_PASSWORD_FILE=/run/secrets/cmdbdynamicpages_redis_password
```

При private PKI CMDBuild, Redis или LiteLLM задать вместе `CMDP_TLS_CA_FILE_HOST` и `CMDP_TLS_CA_FILE=/run/certs/cmdbdynamicpages-ca.pem`. Compose смонтирует PEM bundle read-only, Node использует его для HTTPS trust, а Redis использует тот же файл. Plaintext `redis://` остается поддержанным для local и существующих deployment; в production он дает runtime warning `redis_plaintext_transport`.

Поддерживаются также:

```text
CMDBDYNAMIC_REDIS_PASSWORD=<secret>
CMDBDYNAMIC_REDIS_URL=redis://:password@redis-host:6379/0
```

`CMDBDYNAMIC_REDIS_PASSWORD_FILE` имеет приоритет как production-вариант. `CMDBDYNAMIC_REDIS_PASSWORD` и пароль внутри URL удобны для локальных проверок, но не являются предпочтительным способом хранения секрета. Health/status ответы маскируют Redis credentials и не возвращают пароль.

Redis используется для:

- runtime result cache;
- опубликованных static snapshot страниц;
- координации fallback-состояния backend cache.

Если Redis недоступен в dev, backend может использовать memory fallback. В production readiness считает Redis обязательным, если `CMDBDYNAMIC_HEALTH_REDIS_REQUIRED` не установлен в `false`.

## Health и readiness

Endpoint'ы без авторизации:

```text
GET /health/live
GET /health/ready
GET /health/redis
GET /metrics
GET /cmdbuild/custom-api/cache/status
GET /cmdbuild/custom-api/health/live
GET /cmdbuild/custom-api/health/ready
GET /cmdbuild/custom-api/health/redis
```

Смысл:

- `/health/live` возвращает `200`, если Node-процесс отвечает на HTTP.
- `/health/redis` делает строгий Redis `PING`; при недоступности Redis возвращает `503`.
- `/health/ready` проверяет процесс, Redis и CMDBuild upstream; при проблеме возвращает `503`.
- `/metrics` возвращает только агрегированные Prometheus counters и gauges.
- `/cmdbuild/custom-api/cache/status` остается публичной operational diagnostic и может возвращать `200` при fallback на memory; cookies, Redis credentials и CMDBuild rows не возвращаются.
- `/cmdbuild/custom-api/logging/status` требует CMDBuild session и показывает текущий log level, target и правила маскирования без секретов.

Настройки:

```text
CMDBDYNAMIC_HEALTH_TIMEOUT_MS=2000
CMDBDYNAMIC_HEALTH_REDIS_REQUIRED=true
```

## Логирование

Backend пишет структурированные операционные логи в `stdout`/`stderr`. Их доставку выполняет platform collector, agent или sidecar; базовый Compose не задаёт topology логирования. Прямой output в Elasticsearch из приложения не используется. `docker compose ... logs` не доказывает внешнюю доставку: для выбранного deployment contour использовать `scripts/verify-platform-log-route.sh <health-url> -- <platform collector query>`.

```text
CMDP_LOG_LEVEL=info
CMDP_LOG_FORMAT=json
CMDP_LOG_TARGET=stdout
CMDP_DIAGNOSTIC_MODE=off
CMDP_LOG_REDACT_HEADERS=cookie,authorization,cmdbuild-authorization,x-csrf-token,x-cmdbdynamicpages-csrf,set-cookie
CMDP_LOG_REDACT_QUERY=password,passwd,pwd,token,secret,authorization,auth,csrf,x-cmdbdynamicpages-csrf
```

`stdout` остается включенным всегда. Для прямой доставки в syslog задать `CMDP_SYSLOG_HOST` и запустить Compose с `-f docker-compose.syslog.yml`; overlay установит `CMDP_LOG_TARGET=stdout,syslog`. В логи попадают завершение HTTP-запросов, CSRF/same-origin отказы, изменение доступности Redis, ошибки CMDBuild upstream, runtime cache hit/miss/refresh, static snapshot publish/hit/miss и create/update/delete шаблонов. Cookie, authorization headers, CSRF token и secret-like query параметры маскируются. Runtime-строки результата и payload карточек CMDBuild в операционные логи не пишутся.

Diagnostic mode выключен по умолчанию и включается без изменения кода:

```text
CMDP_DIAGNOSTIC_MODE=Basic
CMDP_DIAGNOSTIC_MODE=Verbose
```

`Basic` пишет безопасные диагностические события через тот же structured logging pipeline. `Verbose` добавляет sanitized request и CMDBuild upstream diagnostics без request/response bodies, runtime rows, cookies, tokens, Redis password и raw CMDBuild payload. `Verbose` включать только временно на период диагностики. `/cmdbuild/custom-api/logging/status` показывает активный diagnostic mode и redaction policy без секретов.

## Designer

Чтобы убрать заголовок обычной или большой таблицы, очистите «Итоговые данные» → «Заголовок таблицы». То же поле доступно в «Визуализации». Название самого отчёта и заголовки подтаблиц при этом сохраняются.

В разделе «Визуализация» → «Подтаблицы» включите «Разбивать на подтаблицы», выберите колонку и отметьте «Скрывать колонку разбиения в подтаблицах». Значение останется в заголовке подтаблицы, поиске и выражениях ссылок. Скрыть единственную колонку нельзя. Постраничный режим и режим «ключ-значение» не поддерживают разбиение на подтаблицы. Чтобы изменения попали в статический снимок, опубликуйте его повторно.

«Прогон» и «Извлечение» используют одни и те же тестовые значения текущего шаблона. В «Извлечении» раскройте «Входные параметры». Введённое вручную значение сохраняется при переходах между разделами и имеет приоритет при изменении значения по умолчанию. «Восстановить значения по умолчанию» снимает ручной ввод и очищает поля без значения по умолчанию. Сохранение шаблона для проверки не требуется.

После извлечения раскройте «Диагностика условий выборки». Для `Code = ${param.is}` проверьте подставленное значение и его источник. «Прочитано из CMDBuild» относится ко всей выборке; «Проверено / совпало локально» относится к конкретному условию. Например, если CMDBuild не вернул ни одной карточки, локальная проверка покажет 0 / 0. При нескольких условиях проверка может остановиться после первого совпадения или отказа. Показаны первые 64 условия в порядке выполнения шагов.

В режиме захвата Basic сохраняются структура условий и счётчики, в Verbose также тип, длина и признаки пробельных символов для разрешённых строк. Сам текст параметров в захват не записывается.

D2 Notes и признак статического контейнера принимаются только в комментариях D2. Для существующих шаблонов измените исходник вручную, повторите **Analyze** в Assistant, проверьте и явно примените новое сопоставление, затем сохраните шаблон. Остальные метаданные `vars.data.cmdp` остаются структурированными переменными D2. См. [синтаксис и порядок миграции](docs/diagram-extension-plan.ru.md#комментарии-d2-и-статические-фрагменты).

Основной URL:

```text
http://127.0.0.1:8093/cmdbuild/dynamicpages/ui/designer
```

Разделы Designer являются отдельными route, а не якорями одной страницы:

```text
/cmdbuild/dynamicpages/ui/designer/templates
/cmdbuild/dynamicpages/ui/designer/template
/cmdbuild/dynamicpages/ui/designer/params
/cmdbuild/dynamicpages/ui/designer/object-group
/cmdbuild/dynamicpages/ui/designer/matching
/cmdbuild/dynamicpages/ui/designer/final-view
/cmdbuild/dynamicpages/ui/designer/visualization
/cmdbuild/dynamicpages/ui/designer/cache
/cmdbuild/dynamicpages/ui/designer/general-settings
/cmdbuild/dynamicpages/ui/designer/settings
/cmdbuild/dynamicpages/ui/designer/run
```

Новая сессия Designer открывается со списка шаблонов. Первый шаблон автоматически не выбирается.

Вверху каждого route есть закрепленная контекстная кнопочная строка. Кнопки уровня страницы, например применить, сохранить, прогнать, опубликовать, открыть диагностику или сохранить настройки, остаются сверху и не уезжают вниз длинной формы.

Designer умеет:

- создавать шаблон по коду и описанию;
- копировать новый шаблон из существующего;
- редактировать входные переменные;
- строить одну или несколько `ВыборкаX`;
- сопоставлять выборки между собой;
- задавать итоговые данные;
- настраивать визуализацию;
- задавать cache-политику конкретного шаблона;
- прогонять шаблон в редакторе и в отдельной runtime-странице.

В `Группе объектов` каждая выборка начинается с CMDBuild-класса. Правило scope содержит действие включить/исключить, атрибут/путь, отдельное отрицание `!`, оператор и параметр. Поддержаны проверки заполненности, regex, равно/содержит/начинается/заканчивается, `is IP`, `is IP net` и IPv4 CIDR/range сравнения. Для `exists`, `is IP` и `is IP net` правый параметр не используется; в остальных случаях можно ссылаться на `${param.name}`.

В `Группе объектов` список атрибутов/путей можно фильтровать по домену, кардинальности и направлению связи. Это помогает явно выбрать, через какой `reference`/`domain` пришел атрибут, если одинаковые имена полей доступны через разные связи. В разделе есть свернутая подсказка с примерами.

В `Визуализации` колонку итоговых данных можно превратить в ссылку. Шаблон URL и текста поддерживает `${mysource.value}`, `${mysource.source}`, `${mysource.sourceClass}`, `${mysource.sourceId}`, `${mysource.attribute}`, `${mysource.domainPath}`, `${row.<column>}` и `${param.<name>}`. Для внутренних ссылок на карточки, участвовавшие в результате, есть готовые переменные `${mysource.sourceURLВыборка1}`, `${mysource.sourceURLВыборка2}`, `${mysource.sourceURLSelection1}` и так далее. Например: `${mysource.sourceURLВыборка2}`, `/cmdbuild/ui/#classes/${mysource.sourceClass}/cards/${mysource.sourceId}` или `https://portal.example.local/${param.city}/${mysource.value}`.

## Шаблоны

Шаблон хранится в CMDBuild классе `Cst_QueryTemplate`.

### Экспорт / импорт

Панель **Экспорт / импорт шаблона** (`#cmdp-template-transfer`) доступна в разделе создания шаблона и под списком, даже без выбранного шаблона. Перенос предназначен для окружений с **одинаковой моделью CMDBuild**. Классы, домены, атрибуты, типы справочников, credentials, runtime settings, история и опубликованные снимки не переносятся.

1. **Экспорт текущего определения** скачивает `<code>.cmdp-template.json`. Снимок собирается как при Save: текущие несохранённые поля и схемы, правки Diagram, исходный код D2 и запросы Assistant. Записи и новой версии в CMDBuild нет.
2. Выберите файл и режим **Новый шаблон** или **Заменить существующее определение**. Для нового можно задать код назначения; описание необязательно. Для замены выберите существующий шаблон: его сохранённый `specHash` передаётся как `baseSpecHash`.
3. **Подготовить импорт** проверяет пакет и модель назначения без записи. Проверьте проблемы и ссылки на окружение: ID карточек, ID справочников и URL не переназначаются автоматически. Для явной замены задайте JSON path и JSON-значение либо массив `{path,value}`, затем повторите подготовку. После последней подготовки подтвердите каждую обязательную ссылку.
4. **Применить подготовленное определение** требует подтверждения замены всего определения, включая несохранённые правки. Отмена оставляет редактор без изменений. Только глобальное **Сохранить** записывает шаблон и версию. Готовый новый импорт по умолчанию активен и не наследует identity источника. Состояние можно изменить флажком **Активен** в разделе **Шаблон**. При замене Save отправляет `transferReplace`, а не обычное обновление. ID, код, активность, владелец и история назначения сохраняются.

`needsAttention` и `executionReady:false` не мешают открыть и редактировать структурно корректный черновик. Незавершённый импорт можно сохранить как новый неактивный шаблон и активировать после исправлений. При активном импорте и последующей активации сервер повторно проверяет готовность в контуре назначения; `422 template_activation_incomplete` оставляет черновик в редакторе. Save замены возвращает `422 template_transfer_incomplete` при незавершённом определении или `409 template_transfer_revision_conflict` при изменении назначения. Перенос не вызывает LLM, не сохраняет и не публикует автоматически.

Политика `execution.requireSourceRestriction` переносится вместе с шаблоном, а лимиты и конфигурация контура не переносятся. Заведомо заблокированные выборки или недоступные настройки назначения оставляют новый импорт неактивным. Для пакета с этим полем контур назначения должен поддерживать перенос политики чтения.

Проверка параметров использует тот же приоритет, что runtime: `defaults`, затем `paramDefaults`, затем `params.<name>.default` и `defaultValue`. Явный run-параметр имеет приоритет над значением по умолчанию по обычным правилам runtime. В `checks.environmentReferences` для параметров указаны `parameterName`, `effective` и `shadowedBy`: подтверждается действующая ссылка, затенённые значения показаны отдельно. Override изменяет только указанный физический путь; замена затенённого default возвращает `template_transfer_override_shadowed` и `executionReady:false`, а не переписывает соседние значения. Замените значение по указанному действующему пути и повторите подготовку.

Проверяются исполняемые DSL `steps` и без visual models. Каждый действующий ID карточки или справочника в списке `values` либо в списке из `valuesParam` проверяется отдельно. Для замены элемента массива используется путь с индексом, например `$.spec.steps[0].filters[0].values[1]`. Неподтверждённая активная зависимость возвращает `template_transfer_dependency_unverified` или адресную ошибку каталога. Несохранённые D2-правки входят в общий снимок Save/export и после перехода из Diagram в список шаблонов. Повторно экспортируйте старый пакет, если его манифест зависимостей больше не совпадает с текущим манифестом формата 1.

API требует CMDBuild session cookie, JSON, same-origin и CSRF:

```text
POST /cmdbuild/custom-api/template-transfer/export?root=<targetRoot>
  {template: <текущий editor payload>, templateRef?: {root, templateCode, baseSpecHash}}
  -> {success:true, package, fileName}
POST /cmdbuild/custom-api/template-transfer/prepare?root=<targetRoot>
  {package, mode:"new"|"replace", targetCode?, description?, baseSpecHash?, overrides:[{path,value}]}
  -> {success:true, template, checks:{status, issues, environmentReferences, summary, executionReady}, changes}
PUT /cmdbuild/custom-api/templates/<targetCode>?root=<targetRoot>
  {code, description, spec, paramsSchema, resultSchema,
   transferReplace:{targetId:changes.targetId, revision:changes.targetRevision}}
```

При Prepare замены обязательны существующий `targetCode` и актуальный `baseSpecHash`. Возвращённая ревизия учитывает root, ID и код назначения, Spec, схемы, описание, активность, владельца и время обновления. Backend повторно проверяет ревизию перед частичным PUT в CMDBuild, который передаёт только описание, определение, схемы и `UpdatedAt`. Это оптимистическая проверка, а не атомарный compare-and-swap в CMDBuild. Скачанный пакет не редактируйте: передавайте изменения отдельно через `overrides` по возвращённым путям от `$.spec`. Wire-контракт: [OpenAPI](aa/openapi.yaml).

Перенос использует общий с Save лимит тела (`CMDP_TEMPLATE_REQUEST_MAX_BYTES`) и структурные лимиты HTTP. Проверки назначения используют `executionLimits` целевого контура, включая общий предел каталога. Фактические значения находятся в `checks.summary.limits`. Это бюджеты запросов/проверок backend, не глобальные ограничения pure package module.

Основные поля:

```text
Code              код шаблона для runtime URL
Description       описание
SpecJson          исполняемый DSL
ParamsSchemaJson  дополнительная схема параметров
ResultSchemaJson  дополнительная схема результата
```

Входные переменные задаются в `spec.params`:

```json
{
  "params": {
    "city": {
      "type": "string",
      "required": true,
      "example": "city49",
      "description": "Код города"
    }
  }
}
```

Необязательная входная переменная обязана иметь default/defaultValue. Если пользователь не передал значение, Runtime использует default.

## Runtime

Runtime URL:

```text
http://127.0.0.1:8093/cmdbuild/dynamicpages/ui/run/<templateCode>?root=<technicalRoot>&param=value
```

Прямой read-only endpoint требует действительную CMDBuild-сессию, но не CSRF:

```text
GET /cmdbuild/custom-api/templates/<templateCode>/run?root=<technicalRoot>&param=value
```

`?root=<technicalRoot>` используется на `/cmdbuild/dynamicpages/ui/run/<code>`, `GET` и `POST /cmdbuild/custom-api/templates/<code>/run`, `POST /cmdbuild/custom-api/templates/<code>/publish` и `GET /cmdbuild/custom-api/public-snapshots/<code>/run`. Только если `root` отсутствует, применяется `CMDBDYNAMICPAGES_ROOT` или `Cst_QueryTool`, если переменная не задана. Пустое, недопустимое или повторное значение даёт `400`. `root` зарезервирован для маршрута: это не вход `spec.params` или JSON `params`, и в хеш бизнес-параметров он не входит.

См. [ссылки на отчёты из вики](docs/wiki-report-links.ru.md): как задать общий параметр для нескольких ссылок или передать его через HTML-форму без JavaScript.

Для HTML, JSON и D2 ссылка просмотра сначала ищет явно опубликованный снимок по техническому root, коду шаблона и бизнес-параметрам. При совпадении CMDBuild не вызывается, независимо от того, отсутствует cookie, действительна или истекла. При отсутствии снимка запрос с cookie переходит на защищённое выполнение с проверкой сессии и прав. При отсутствии и снимка, и cookie шаблон не выполняется. После защищённого `403` повторного поиска снимка нет. Ошибка поиска возвращает HTTP `503` с `reason=snapshot_storage_unavailable` без перехода на защищённый путь.

Отдельный `GET /cmdbuild/custom-api/public-snapshots/<code>/run` остаётся публичным: он читает только сохранённые снимки и не выполняет шаблон.

Сохранение `dynamicUser` не публикует данные. Выберите `staticSnapshot`, подтвердите предупреждение, сохраните и опубликуйте снимок, затем скопируйте ссылку из дизайнера. Ссылки `exact` сохраняют типы в `snapshotParams`. Ключ использует технический класс и код шаблона; старые снимки нужно переопубликовать. Отзыв должен быть подтверждён Redis до записи в CMDB. См. [восстановление снимков](docs/runbook.ru.md#static-snapshot-отсутствует-или-недоступен).

Чтобы получить те же итоговые таблицы как `application/json`, добавьте системный параметр `json=true`:

```text
http://127.0.0.1:8093/cmdbuild/dynamicpages/ui/run/<templateCode>?root=<technicalRoot>&param=value&json=true
```

`json` зарезервирован для режима вывода runtime и не объявляется во входных переменных шаблона. Права, кэш, static snapshot и cooldown refresh работают так же, как для HTML runtime view.
На защищённом пути пустой результат при разрешённом доступе возвращает HTTP `200`, `success: true`, пустые `tables[].rows` и настроенный `emptyText`. Runtime JSON возвращает `401` (`cmdbuild_session_invalid`) для недействительной или истёкшей сессии, `403` (`technical_schema_access_denied`) при отказе в доступе к технической схеме и `403` (`data_access_denied`) при явном отказе чтения бизнес-данных. Частичный результат не возвращается. Для поиска ошибки в структурированных логах используйте заголовок ответа `X-Request-ID`. Если CMDBuild маскирует отказ как `404`, возможна общая ошибка выполнения.

Runtime ссылки в ячейках строятся только из итоговых данных, metadata ячейки и входных параметров. Небезопасные URL-схемы `javascript:`, `data:` и `vbscript:` блокируются; в этом случае значение выводится обычным текстом.

## Диаграммы и assistant

Runtime может возвращать не только таблицы, но и статические диаграммы в `result.diagrams`. Первый поддержанный тип - `topology`: он берет узлы и связи из уже подготовленных DSL aliases и рендерит один и тот же результат как SVG в HTML runtime и как `diagrams[]` в JSON runtime. Права CMDBuild, runtime cache, static snapshot и JSON/HTML поведение остаются такими же, как у таблиц.

Параметры `d2=true&diagram=<name>` в ссылке просмотра скачивают D2 source выбранного результата как `text/vnd.d2`. Публичный снимок отдаёт исходник только при явном `publish.publicD2Source=true` на момент публикации. Прямое авторизованное скачивание через `/templates/<code>/run` не меняется.

В Designer раздел `Visualization` имеет переключатель вывода: `Tables`, `Diagrams` или `Both`. Блок таблиц остается прежним для table-only шаблонов; редактор диаграмм появляется только для diagram-capable вывода и сохраняет настройки в `result.diagrams[]`.

В первом меню Designer есть раздел `Assistant`. Он обращается к LiteLLM-compatible `/v1/chat/completions` и просит модель подготовить deterministic template draft; backend валидирует возвращенный DSL перед применением в редакторе. Assistant может добавить bounded read-only контекст модели CMDBuild через tools `POST /cmdbuild/custom-api/mcp`, управляемые настройками `Cst_QueryToolConfig.RuntimeConfigJson.assistant.mcp`. Authoring-only настройка `Cst_QueryToolConfig.RuntimeConfigJson.assistant.prompt.system` добавляется к backend system prompt для локальных правил именования CMDBuild и семантики связей. Runtime rendering, runtime cache и static snapshot serving не вызывают LLM или MCP. Assistant выключен по умолчанию и включается настройкой Designer runtime `Cst_QueryToolConfig.RuntimeConfigJson.assistant.llm.enabled`; LiteLLM API key подается только через env или secret file. `CMDP_ASSISTANT_ENABLED` сохранен как deprecated no-op для старых deployment templates.

`assistant.mcp.timeoutMs` задаёт время на весь этап сбора MCP-контекста и отдельно на каждый вызов LLM. По умолчанию это по-прежнему **10 секунд**. В Compose верхний предел по умолчанию вырос с 60 до **300 секунд** (`CMDP_ASSISTANT_MCP_TIMEOUT_MS_ABSOLUTE=300000`). Проверьте, не осталось ли в окружении явно заданное ограничение `60000`. Обновление не меняет сохранённые значения. Чтобы увеличить сохранённые 60 секунд, откройте в Designer **«Настройки помощника»**, измените поле **«Время ожидания MCP и LLM, с»** (например, на `120` или `180`) и сохраните настройки.

В одном POST возможны два последовательных этапа: MCP и LLM либо две попытки интерпретации D2. Браузер ждёт до двух таймаутов плюс 5 секунд на POST (605 секунд при стандартном пределе). В комплектном Nginx `CMDP_NGINX_ASSISTANT_READ_TIMEOUT=660s` действует только для `/cmdbuild/custom-api/assistant/` и точного пути `/cmdbuild/custom-api/mcp`. Для остальных маршрутов custom API остаётся `CMDP_NGINX_CUSTOM_API_READ_TIMEOUT=70s`. Отдельно проверьте ограничения внешнего прокси и LiteLLM. См. [Время ожидания помощника](docs/deployment-guide.ru.md#время-ожидания-помощника).

Для отчётов, Designer и Assistant действует общий предел каталога `CMDP_REPORT_CATALOG_CAP` (50 000 классов или доменов). Designer и Assistant кэшируют метаданные в Redis отдельно для каждого корня и сессии CMDBuild (`CMDP_CATALOG_CACHE_TTL_SEC=900`; `0` отключает этот кэш). Аргументы внешнего MCP `maxClasses` и `maxDomains` ограничивают только выдачу. См. [настройки каталога](docs/deployment-guide.ru.md#каталог-модели).

## Кэширование

Настройки кэша живут в шаблоне:

```json
{
  "cache": {
    "enabled": true,
    "scopeMode": "permissionOnly",
    "probeMode": "usedFieldsOnly",
    "shareMode": "endpoint",
    "ttlSeconds": 2160000,
    "allowManualRefresh": true
  }
}
```

Designer показывает часы (по умолчанию и максимум 600). Spec хранит секунды в `ttlSeconds`. Сохранённые значения TTL, опубликованные снимки и интервал ручного обновления не меняются.

Режимы:

- `permissionOnly` - общий кэш после проверки нужных классов, доменов и полей.
- `visibilityHash` - разделение по видимым полям, а не по ID карточек.
- `privateUser` - изоляция кэша по пользователю/сессии.
- `disabled` - кэш runtime результата выключен.

Наведите указатель на **Обновить** или перейдите на кнопку клавишей Tab. Подсказка показывает, использован ли сохранённый результат, его возраст и оставшийся срок, если они известны. Повторное построение после вытеснения старых данных штатно. Отказ сохранить отдельный источник не означает, что отчёт не сохранён.

Подсказка различает отказ сохранить исходные данные и отказ сохранить готовый результат. Автоматическое освобождение места не требует действий. При повторяющихся отказах передайте администратору название отчёта и значения из подсказки. [Статистика и квоты](docs/runbook.ru.md#общие-квоты-динамического-кэша) доступны в Designer.

По умолчанию права на класс и домен должны действовать для всех карточек и связей. При ограничениях отдельных записей задайте `CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE=0` до запуска и оставьте список общих источников пустым. См. [кэш источников, результатов и просмотра](docs/runbook.ru.md).

При `CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE=1` режимы `permissionOnly` и `visibilityHash` допускают общий результат с [полной иерархией справочника (`fullPath`)](docs/runbook.ru.md#иерархия-справочника). Условие: внутри каждого справочника, включая родительские, нет ограничений на отдельные значения. Иначе выберите `privateUser` или `disabled`.

Системный cooldown ручного refresh хранится в `Cst_QueryToolConfig.RuntimeConfigJson.runtimeCache.refreshCooldownSec`. В Runtime cache UI компактный: в header таблицы название остается слева, а поиск и иконка `⟳` прижаты справа на том же уровне; подробности кэша показываются в tooltip по hover/focus.

Preview в Designer отделён от кэша сохранённого runtime результата: `Визуализировать в редакторе` вызывает `/draft/preview` по текущему черновику и не читает кэш результатов. `Обновить кэш и показать` вызывает `POST run` сохранённого шаблона с `forceRefresh=true`: он запрашивает обновление без пользовательского cooldown, только если проверка подтвердила возможность использовать кэш. Запрос требует CSRF; iframe/read-only `GET run` не может обходить таймер.

## Техническая схема CMDBuild

Технический root по умолчанию:

```text
Cst_QueryTool
```

Технические классы:

```text
Cst_QueryToolConfig
Cst_QueryTemplate
Cst_QueryTemplateVersion
```

Root относится только к техническим классам проекта. Он не ограничивает business-data запросы: шаблоны выполняются в рамках прав текущего пользователя CMDBuild.

## Ограничения безопасности

- Нет generic REST proxy к CMDBuild.
- State-changing API сравнивает `Origin`/`Referer` с configured `CMDP_PUBLIC_ORIGIN` и требует `X-CMDBDynamicPages-CSRF`.
- Ссылка просмотра и прямой read-only `GET /templates/<code>/run` не требуют CSRF; для прямого `POST /templates/<code>/run` он обязателен.
- Cookie и CMDBuild token не логируются.
- Redis password хранится только как deployment secret.
- Static snapshot режим требует явного предупреждения, потому что публикует результат из-под автора снимка.

## Документация

- [English README](README.md)
- [Архитектурный план](docs/architecture-plan.ru.md)
- [Roadmap](docs/roadmap.ru.md)
- [Архитектурные артефакты](aa/README.md)
