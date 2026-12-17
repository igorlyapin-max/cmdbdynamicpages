# CMDB Dynamic Pages: container deployment handoff

Статус: admin-facing deployment guide для image-only release delivery.

## Что поставляется

- Backend image `cmdbdynamicpages`, tag должен совпадать с release tag формата `vXX.YY.ZZ.NN`.
- Verified release image содержит root `VERSION`, Git revision, `RUNTIME_SOURCE_MANIFEST.json` и OCI labels. Manifest детерминированно покрывает `src/**`, `scripts/**`, `cmd/cmdp-d2-import/**`, `go.mod`, `go.sum`, `package.json` и `VERSION`; его `runtimeManifestSha256` записан в `BUILD_INFO.json` и label `io.gkm.cmdbdynamicpages.runtime-source-manifest-sha256`.
- `/health/live` возвращает ту же build identity, manifest digest и SHA-256 фактически исполняемого Designer.
- Image-only compose template: `docker-compose.runtime.yml`; optional direct syslog overlay: `docker-compose.syslog.yml`.
- Safe env template: `.env.example`.
- Custom page zip artifact: `dist/cmdbdynamicpages-custompage.zip`, собирается в CI/release через `npm run build:zip`.

Runtime host не должен выполнять `npm install`, `npm run build` или локальную сборку приложения. Администратор запускает уже опубликованный image из approved registry.

## Предварительные условия контура

- Доступ к approved private registry и registry login для service account.
- Если registry использует внутренний CA, установить CA/cert в trust store Docker host до pull image. Это отдельное требование от CA bundle внутри backend container.
- DNS/proxy/firewall должны разрешать:
  - pull image из private registry;
  - browser access только к public `CMDP_PUBLIC_ORIGIN` через TLS reverse proxy;
  - доступ backend к `CMDBUILD_ORIGIN`;
  - доступ backend к Redis;
  - optional доступ backend к LiteLLM endpoint, если включен Designer assistant;
  - platform collector, agent или sidecar, который забирает stdout/stderr контейнера;
  - доступ backend к syslog collector только при выборе optional direct syslog overlay.
- Backend по умолчанию слушает только `127.0.0.1:8093`. Не открывать `PROXY_PORT` во внешнем firewall и не использовать его как public URL: browser входит через `CMDP_PUBLIC_ORIGIN`.
- Redis должен быть production-grade и password-protected, если static snapshot или runtime cache входят в service contract.
- Kafka для этого сервиса не требуется.
- Секреты должны приходить из PAM, platform injection, Docker secrets, mounted secret file или другого approved secret source.
- Production logging по умолчанию использует `CMDP_LOG_TARGET=stdout`: приложение пишет structured logs в `stdout`/`stderr`, а platform collector отвечает за их доставку. Базовый Compose не задаёт Docker logging driver, collector или syslog topology. Прямая доставка приложения в syslog включается только через `docker-compose.syslog.yml`.

## Подготовка env

```bash
cp .env.example .env
```

Заменить placeholders:

- `CMDBDYNAMIC_IMAGE` - approved registry image, например `registry.example.local/gkm/cmdbdynamicpages:vXX.YY.ZZ.NN`;
- `PROXY_HOST` - bind address backend; production default `127.0.0.1`, а внешний TLS reverse proxy публикует только `CMDP_PUBLIC_ORIGIN`;
- `CMDP_PUBLIC_ORIGIN` - canonical public `http(s)` origin для browser, CMDBuild UI, custom page и custom API; не содержит path, query, fragment или credentials;
- `CMDP_NGINX_PUBLIC_HOST` - canonical `host[:port]` из `CMDP_PUBLIC_ORIGIN`, который bundled nginx передает как `Host` и `X-Forwarded-Host`;
- `CMDP_NGINX_PUBLIC_PROTO` - `http` или `https` из `CMDP_PUBLIC_ORIGIN`, который bundled nginx передает как `X-Forwarded-Proto`;
- `CMDBUILD_ORIGIN` - URL CMDBuild upstream, доступный с backend host;
- `CMDBDYNAMIC_REDIS_URL` - production Redis endpoint без plaintext password в URL, предпочтительно `rediss://redis.example.local:6380/0`;
- `CMDP_TLS_CA_FILE_HOST` и `CMDP_TLS_CA_FILE` - optional private-CA PEM bundle для CMDBuild, Redis и LiteLLM. Первый указывает существующий readable host file, второй - его фиксированный путь внутри container `/run/certs/cmdbdynamicpages-ca.pem`. Задать оба значения или оставить оба пустыми, если system trust достаточен;
- `CMDBDYNAMIC_REDIS_PASSWORD_FILE_HOST` - host path к secret file от PAM/platform;
- `CMDBDYNAMICPAGES_CSRF_SECRET` - stable external secret из approved secret source;
- `CMDP_ASSISTANT_MCP_TIMEOUT_MS_ABSOLUTE=300000` - верхний предел backend в миллисекундах для каждого этапа MCP и каждого вызова LLM, а не значение для всех корней;
- `CMDP_NGINX_ASSISTANT_READ_TIMEOUT=660s` - время ожидания ответа в комплектном Nginx только для префикса `/cmdbuild/custom-api/assistant/` и точного пути `/cmdbuild/custom-api/mcp`;
- `CMDP_NGINX_CUSTOM_API_READ_TIMEOUT=70s` - прежний таймаут для остальных маршрутов `/cmdbuild/custom-api/`;
- `CMDP_EXECUTION_MAX_ROWS_ABSOLUTE` (2000) и `CMDP_LARGE_TABLE_MAX_ROWS` (10000) задают начальные значения порога перехода на страницы и числа карточек в выборке. Для изменения достаточно сохранить настройки в Designer;
- технические пределы `CMDP_REPORT_SCAN_CAP`, `CMDP_REPORT_RESULT_CAP`, `CMDP_REPORT_REST_CAP`, `CMDP_REPORT_RELATIONS_CAP`, `CMDP_REPORT_CATALOG_CAP`, `CMDP_REPORT_TRAVERSAL_CAP` описаны в [инструкции развёртывания](deployment-guide.ru.md#лимиты-строк-отчёта). После изменения окружения пересоздайте backend;
- `CMDP_DRAFT_PREVIEW_TIMEOUT_MS` - общий deadline draft preview в Designer; default `60000` ms, допустимый диапазон `1000-300000` ms. Он включает CSRF/browser request и весь server-side deterministic execution. При поздней ошибке diagram-only preview возвращает безопасный partial preview успешно завершившихся этапов и trace, но не считается успешным preview;
- `CMDP_ASSISTANT_ENABLED` - deprecated/no-op compatibility variable; фактическое включение Designer draft assistant хранится в `Cst_QueryToolConfig.RuntimeConfigJson.assistant.llm.enabled`;
- `LITELLM_BASE_URL`, `LITELLM_MODEL`, `LITELLM_API_KEY_FILE_HOST` - optional LiteLLM assistant endpoint/model/API-key secret file. Leave `LITELLM_API_KEY_FILE_HOST` empty when Assistant is unused: compose mounts `/dev/null`. When Assistant is enabled, the host path must already be a readable regular file; do not create a directory at the secret path;
- `CMDP_LITELLM_ALLOWED_BASE_URLS` - server-side allowlist для LiteLLM-compatible endpoints; RuntimeConfig baseUrl не должен выводить API key за этот список;
- `CMDP_ASSISTANT_LLM_MAX_REQUEST_BYTES_ABSOLUTE` и `CMDP_ASSISTANT_LLM_MAX_RESPONSE_BYTES_ABSOLUTE` - deployment ceilings для LiteLLM request/response, defaults `2097152` и `4194304` bytes. Настройки `Cst_QueryToolConfig.RuntimeConfigJson.assistant.llm.maxRequestBytes` (default `524288`) и `assistant.llm.maxResponseBytes` (default `1048576`) могут быть ниже, но server-side clamp не позволяет превысить absolute caps;
- `CMDP_REPORT_CATALOG_CAP=50000` задаёт общий технический предел чтения классов и отдельно доменов для отчётов, Designer и Assistant;
- `CMDP_CATALOG_CACHE_TTL_SEC=900` задаёт TTL полного каталога метаданных в Redis в секундах. `0` отключает кэш. Запись привязана к корню и текущей пользовательской сессии CMDBuild; между сессиями не передаётся;
- `CMDP_ASSISTANT_MCP_MAX_CLASSES_ABSOLUTE` и `CMDP_ASSISTANT_MCP_MAX_DOMAINS_ABSOLUTE` (по умолчанию по `5000`) ограничивают только выдачу внешнего MCP JSON-RPC по аргументам `maxClasses` и `maxDomains`, не чтение каталога;
- `Cst_QueryToolConfig.RuntimeConfigJson.assistant.mcp` содержит `enabled`, `allowedTools`, `maxContextBytes` (по умолчанию `12000`) и `timeoutMs` (по умолчанию `10000`). Устаревшие счётчики не действуют и удаляются при сохранении настроек Assistant. Секреты здесь не хранить;
- `CMDP_D2_RENDER_ENABLED`, `CMDP_D2_BINARY`, `CMDP_D2_TIMEOUT_MS`, `CMDP_D2_MAX_INPUT_BYTES`, `CMDP_D2_MAX_OUTPUT_BYTES`, `CMDP_D2_MAX_DIAGRAMS`, `CMDP_D2_CONCURRENCY`, `CMDP_D2_LAYOUT`, `CMDP_D2_LAYOUT_ALLOWLIST` - обязательный по умолчанию server-side D2 SVG render. В штатном image binary уже лежит в `/usr/local/bin/d2`; при `CMDP_D2_RENDER_ENABLED=true` `/health/ready` требует рабочий binary;
- `CMDP_D2_IMPORT_BINARY`, `CMDP_D2_IMPORT_TIMEOUT_MS`, `CMDP_D2_IMPORT_MAX_INPUT_BYTES`, `CMDP_D2_IMPORT_MAX_OUTPUT_BYTES`, `CMDP_D2_IMPORT_MAX_ELEMENTS`, `CMDP_D2_IMPORT_PROPOSAL_TTL_MS`, `CMDP_D2_IMPORT_ASSISTANT_MAX_SPEC_BYTES`, `CMDP_D2_IMPORT_ASSISTANT_CHECKPOINT_MAX_BYTES`, `CMDP_TEMPLATE_REQUEST_MAX_BYTES` - bounded import self-contained `.d2` в Designer. Штатный image содержит `/usr/local/bin/cmdp-d2-import`; readiness проверяет parser helper отдельно. Proposal подписан, привязан к CMDBuild session/template version и по умолчанию действует 30 минут. Перед LiteLLM raw D2 source/structural IR и composite template удаляются, размер sanitized spec ограничен. `CMDP_D2_IMPORT_ASSISTANT_CHECKPOINT_MAX_BYTES` ограничивает и authoring checkpoint, и server-side resumable mapping checkpoint; превышение очищает mapping checkpoint и возвращает `413 assistant_diagram_mapping_checkpoint_too_large`. После reload checkpoints переаттестуются без LLM и не содержат runtime payload. Общий body limit Preview/Create/Update должен вмещать разрешённые source и normalized IR. Raw D2 source и CMDBuild payload не должны попадать в operational logs;
- `CMDP_LOG_TARGET` - по умолчанию `stdout`; structured logs всегда остаются в stdout/stderr;
- `CMDP_SYSLOG_HOST`, `CMDP_SYSLOG_PORT`, `CMDP_SYSLOG_PROTOCOL`, `CMDP_SYSLOG_FACILITY` - параметры optional direct syslog overlay `docker-compose.syslog.yml`.

`replace-me`, `registry.example.local`, `cmdbuild.example.local`, `redis.example.local`, `litellm.example.local` и `syslog.example.local` не являются рабочими значениями. Real `.env` файлы не коммитить.

`redis://` для local и уже существующих deployment остается поддержанным. В production backend запускается, но пишет runtime warning `redis_plaintext_transport`; для нового production deployment использовать `rediss://`. Если CMDBuild, Redis или LiteLLM использует private PKI, передать единый PEM bundle через read-only mount:

```text
CMDP_TLS_CA_FILE_HOST=/etc/cmdbdynamicpages/customer-ca-bundle.pem
CMDP_TLS_CA_FILE=/run/certs/cmdbdynamicpages-ca.pem
```

Host file должен быть обычным файлом, читаемым Docker daemon и пользователем `node` в container, например mode `0444`. Compose передает его как `NODE_EXTRA_CA_CERTS` для HTTPS CMDBuild/LiteLLM и тем же bundle проверяет Redis TLS. При ротации заменить host file, проверить fingerprint, затем recreate backend container; restart старого container не перечитывает mount contract.

Проверить private PKI до запуска, не используя `--insecure`:

```bash
CMDP_TLS_SMOKE_URL=https://cmdbuild.internal.example/cmdbuild/ \
CMDP_TLS_CA_FILE_HOST=/etc/cmdbdynamicpages/customer-ca-bundle.pem \
bash scripts/tls-ca-smoke.sh
```

В LiteLLM могут передаваться authoring literals, введённые в Assistant prompts, filters, D2 Notes, templates и mapping rules. Runtime rows, resolved parameter values, CMDBuild cards и raw D2 source автоматически не отправляются; они попадут в запрос только если пользователь явно включит их в authoring text.

Перед запуском с включенным Assistant проверить secret mount без вывода ключа:

```bash
test -f "$LITELLM_API_KEY_FILE_HOST" && test -r "$LITELLM_API_KEY_FILE_HOST"
docker compose -f docker-compose.runtime.yml exec cmdbdynamicpages sh -c 'test -f /run/secrets/cmdbdynamicpages_litellm_api_key && test -r /run/secrets/cmdbdynamicpages_litellm_api_key'
test -z "$CMDP_TLS_CA_FILE" || { test "$CMDP_TLS_CA_FILE" = /run/certs/cmdbdynamicpages-ca.pem && test -f "$CMDP_TLS_CA_FILE_HOST" && test -r "$CMDP_TLS_CA_FILE_HOST"; }
```

`CMDP_PUBLIC_ORIGIN` и `CMDBUILD_ORIGIN` имеют разные роли. Например, browser работает с `https://custom.example.local`, а backend обращается к internal CMDBuild `https://vr2.internal.example`. Для этого public origin задать `CMDP_NGINX_PUBLIC_HOST=custom.example.local` и `CMDP_NGINX_PUBLIC_PROTO=https`; delivery validation требует совпадения с host/port и protocol `CMDP_PUBLIC_ORIGIN`. Internal upstream не должен быть доступен пользователям, попадать в browser URLs, redirect `Location`, `Origin`, `Referer` или CMDBuild cookie domain. Bundled nginx намеренно не передает в backend client-supplied `Host`, `X-Forwarded-Host` или `X-Forwarded-Proto`.

Для опубликованных static snapshots raw `.d2` source не отдается публичному endpoint по умолчанию. Если заказчик разрешает скачивание `.d2`, включайте `publish.publicD2Source=true` в шаблоне осознанно: source может содержать structured diagram metadata и бизнес-данные, уже зафиксированные в snapshot.

<a id="llm-connection-setup"></a>

## Цепочка настроек BFF -> LiteLLM -> провайдер модели

LiteLLM и серверы моделей являются внешними сервисами:
`docker-compose.runtime.yml` этого проекта их не разворачивает. При работе
Assistant наш backend/BFF обращается к LiteLLM; провайдер выбирается шлюзом.

```text
Backend/BFF -- ключ шлюза --> LiteLLM -- ключ upstream, если нужен --> vLLM
                                      |---------------------------> OpenAI
                                      |---------------------------> OpenAI-compatible API
                                      `---------------------------> Ollama
```

OpenAI - провайдер моделей. OpenAI-compatible API - сервер с совместимым
контрактом запросов. OpenAPI - формат описания API, а не отдельный провайдер.

| Где настраивать | Что задать | Для чего |
| --- | --- | --- |
| Сервер модели / кабинет провайдера | Доступную модель, endpoint, правила доступа и upstream key, если он нужен. | Провайдер должен обслуживать выбранную модель до настройки маршрута в LiteLLM. |
| `config.yaml` и secret/env процесса LiteLLM | `model_name`, `litellm_params.model`, `api_base`, upstream `api_key`, настройки авторизации шлюза. | LiteLLM выбирает адаптер, адрес и учетные данные провайдера. |
| Deployment `.env` и secret mount нашего backend | `LITELLM_BASE_URL`, `CMDP_LITELLM_ALLOWED_BASE_URLS`, `LITELLM_MODEL`, `LITELLM_API_KEY_FILE_HOST`. | BFF знает адрес шлюза, имя его маршрута и ключ доступа к шлюзу, а не к провайдеру. |
| Designer -> «Runtime-настройки» для технического корня | `assistant.llm.enabled`, `assistant.llm.baseUrl`, `assistant.llm.model`. | Включает Assistant и выбирает фактический URL/модель для этого корня; сохраненные значения могут отличаться от deployment defaults. |

Ключ шлюза проверяется LiteLLM, upstream key - провайдером или proxy перед ним.
Это разные учетные данные; они не являются CMDBuild session token или CSRF
secret. Не передавайте ключ провайдера в secret file BFF вместо ключа LiteLLM.

### 1. Подготовить провайдер и выбрать один маршрут LiteLLM

Ниже четыре **альтернативных полных примера** `config.yaml`. Выберите один и
замените все `REPLACE_*` и условные адреса. Не объединяйте эти блоки с одинаковым
`model_name` в один config: несколько deployments под одним именем могут стать
пулом маршрутизации, а не выбором одного провайдера. Для намеренного использования
нескольких моделей задайте разные `model_name` и выберите нужное имя в BFF.

Во всех примерах `assistant-model` - стабильное имя маршрута шлюза. Префиксы
`hosted_vllm/`, `openai/` и `ollama_chat/` выбирают адаптер LiteLLM; реальное имя
модели находится после префикса и задается только в LiteLLM.

#### Вариант A. Внутренняя vLLM

Сначала запустите vLLM с нужной моделью и chat template, проверьте served model
name и доступ LiteLLM к серверу. Пример без авторизации upstream:

```yaml
model_list:
  - model_name: assistant-model
    litellm_params:
      model: hosted_vllm/REPLACE_WITH_VLLM_SERVED_MODEL_NAME
      api_base: http://vllm.internal.example:8000

general_settings:
  master_key: os.environ/LITELLM_MASTER_KEY
```

- Суффикс после `hosted_vllm/` должен совпадать с именем, которое обслуживает
  vLLM, например заданным через `--served-model-name`. Это не обязательно имя
  каталога с весами модели.
- `api_base` должен быть доступен из процесса/контейнера LiteLLM. Пример использует
  корневой адрес сервера vLLM; не добавляйте к нему `/chat/completions`.

Если vLLM запущена с `--api-key` / `VLLM_API_KEY` или proxy требует Bearer token,
добавьте в `litellm_params`:

```yaml
api_key: os.environ/VLLM_API_KEY
```

Здесь `VLLM_API_KEY` - переменная окружения процесса LiteLLM с ключом его upstream.
Если upstream не проверяет ключ, поле `api_key` можно опустить. Пустая строка и
буквальная строка `EMPTY` не являются действительными ключами для защищенного
upstream.

#### Вариант B. Официальный OpenAI

Сначала выберите доступную вашей учетной записи chat-модель и получите API key
провайдера. Передайте его **процессу LiteLLM** через secret/env `OPENAI_API_KEY`:

```yaml
model_list:
  - model_name: assistant-model
    litellm_params:
      model: openai/REPLACE_WITH_OPENAI_MODEL_NAME
      api_base: https://api.openai.com/v1
      api_key: os.environ/OPENAI_API_KEY

general_settings:
  master_key: os.environ/LITELLM_MASTER_KEY
```

Адрес явно указывает официальный OpenAI API. Это не адрес LiteLLM и не значение
`LITELLM_BASE_URL` нашего backend. Использование внешнего провайдера должно быть
разрешено политикой контура: authoring text, описанный выше, может уйти за его
пределы. Наличие подписки на пользовательский чат не заменяет доступ к API.

#### Вариант C. Произвольный OpenAI-совместимый API

Сначала получите у оператора сервера API base, идентификатор chat-модели и ключ.
Сервер должен поддерживать OpenAI-совместимый Chat Completions API, а не только
предоставлять OpenAPI/Swagger-описание произвольного REST API.

```yaml
model_list:
  - model_name: assistant-model
    litellm_params:
      model: openai/REPLACE_WITH_UPSTREAM_MODEL_NAME
      api_base: https://model-api.internal.example/v1
      api_key: os.environ/COMPATIBLE_API_KEY

general_settings:
  master_key: os.environ/LITELLM_MASTER_KEY
```

`COMPATIBLE_API_KEY` задается в окружении LiteLLM, не BFF. Префикс `openai/` в
этом варианте задает формат протокола, но не отправляет запрос в OpenAI: адрес
определяет `api_base`. В примере сервер использует `/v1`; если upstream имеет
другой API prefix, укажите его реальный base URL. Не добавляйте конечный путь
`/chat/completions`. Возможность работы без upstream key зависит от сервера и
версии адаптера; при отсутствии проверки ключа согласуйте это с оператором,
не подставляйте в этот параметр административный ключ LiteLLM.

#### Вариант D. Локальный сервер Ollama

Модель с нужным `name:tag` должна уже находиться на сервере Ollama и быть доступна
LiteLLM. Ее предварительная загрузка выполняется оператором Ollama в рамках
разрешенной политики загрузки моделей; наш backend модели не скачивает.

```yaml
model_list:
  - model_name: assistant-model
    litellm_params:
      model: ollama_chat/REPLACE_WITH_OLLAMA_MODEL_AND_TAG
      api_base: http://ollama.internal.example:11434

general_settings:
  master_key: os.environ/LITELLM_MASTER_KEY
```

Адаптер `ollama_chat/` обращается к native `/api/chat`, поэтому `api_base` здесь
содержит корень Ollama **без `/v1` и без `/api/chat`**. Локальный API Ollama обычно
не требует API key. Пример не относится к Ollama Cloud или защищающему сервер
proxy: для них требуется отдельно настроенная авторизация. Доступность модели
не гарантирует ее способность выполнять требуемые Assistant инструкции и
возвращать корректный структурированный результат.

#### Общие настройки шлюза и ключей

Передайте `LITELLM_MASTER_KEY` в окружение LiteLLM через approved secret mechanism.
Используйте случайный секрет с префиксом `sk-`, а не placeholder. В YAML выше
находится только ссылка на переменную окружения; реальные ключи не коммитить.
Ссылка `os.environ/NAME` читает env именно процесса LiteLLM: файл ключа нашего BFF
не становится автоматически переменной окружения шлюза.

Загрузите этот config в ваш экземпляр LiteLLM; при CLI-запуске он выбирается через
`litellm --config /etc/litellm/config.yaml`.

PostgreSQL не требуется для простого статического маршрута модели с master key.
Для управления virtual keys в LiteLLM нужны PostgreSQL (`DATABASE_URL`) и master
key. В этом режиме выдайте backend отдельный virtual key с доступом к
`assistant-model`; административный master key оставьте оператору шлюза. При
минимальной конфигурации без virtual keys клиентский ключ должен совпадать с
master key, но это предоставляет клиенту административный секрет шлюза.

Контракты провайдера и управления ключами описаны в официальной документации:
[vLLM provider](https://docs.litellm.ai/docs/providers/vllm),
[OpenAI provider](https://docs.litellm.ai/docs/providers/openai),
[OpenAI-compatible endpoints](https://docs.litellm.ai/docs/providers/openai_compatible),
[Ollama provider](https://docs.litellm.ai/docs/providers/ollama),
[Ollama authentication](https://docs.ollama.com/api/authentication),
[Virtual Keys](https://docs.litellm.ai/docs/proxy/virtual_keys),
[Proxy quickstart](https://docs.litellm.ai/docs/proxy/docker_quick_start).

### 2. Настроить backend DynamicPages

Пример значений в deployment `.env` нашего backend:

```dotenv
LITELLM_BASE_URL=https://litellm.internal.example/v1
CMDP_LITELLM_ALLOWED_BASE_URLS=https://litellm.internal.example/v1
LITELLM_MODEL=assistant-model
LITELLM_API_KEY_FILE=/run/secrets/cmdbdynamicpages_litellm_api_key
LITELLM_API_KEY_FILE_HOST=/etc/cmdbdynamicpages/secrets/litellm_api_key
```

Все адреса, имя модели и host path в примере условные. URL LiteLLM должен быть
доступен именно из backend, а endpoint выбранного провайдера - из LiteLLM.
`localhost` внутри разных контейнеров не означает один и тот же сервис.
Топология сети определяется развертыванием, а не этими примерами.

В существующем обычном файле `LITELLM_API_KEY_FILE_HOST` разместите только ключ
доступа backend к LiteLLM, без `Bearer`, кавычек и YAML. Он должен быть непустым и
читаемым пользователем `node` в контейнере. Compose монтирует его read-only в
фиксированный путь `/run/secrets/cmdbdynamicpages_litellm_api_key`; оставьте
`LITELLM_API_KEY_FILE` равным этому пути. Не создавайте каталог вместо файла.
Проверка mount без вывода ключа приведена выше в разделе подготовки env.

Текущий backend требует непустой ключ LiteLLM и передает его как
`Authorization: Bearer ...`. Отсутствие авторизации в vLLM или локальной Ollama
это требование не отменяет. Ключ задается через secret file или deployment env `LITELLM_API_KEY`,
не через `RuntimeConfigJson` или пользовательский prompt. Для штатного Compose
используйте показанный secret-file вариант.

`LITELLM_MODEL` должен совпадать с `model_list[].model_name`, то есть
`assistant-model`, а не с `hosted_vllm/...`, `openai/...` или `ollama_chat/...`.
`LITELLM_BASE_URL` содержит API prefix `/v1`; backend сам добавляет
`chat/completions`. Выбранный в Runtime-настройках
URL также должен входить в `CMDP_LITELLM_ALLOWED_BASE_URLS`; после изменения
deployment значений проверьте уже сохраненные значения URL и модели в интерфейсе.

Цепочка имен для любого варианта:

```text
BFF: LITELLM_MODEL / assistant.llm.model = assistant-model
  -> LiteLLM: model_list[].model_name = assistant-model
    -> LiteLLM: litellm_params.model = <адаптер>/<реальная-модель>
      -> провайдер обслуживает <реальную-модель>
```

Сохраненные непустые `assistant.llm.baseUrl` и `assistant.llm.model` выбираются
для текущего технического корня вместо deployment defaults. Изменение `.env` не
перезаписывает эти настройки. После пересоздания backend перезагрузите Designer
и явно проверьте/обновите оба поля. При сохранении пустого поля UI подставляет и
сохраняет текущий default; это не динамическая привязка к будущим изменениям env.
Даже при работе с Ollama BFF использует
`https://litellm.internal.example/v1`, а не native URL Ollama. При замене upstream
за неизменным alias в LiteLLM настройки BFF менять не требуется.

Для private CA используйте существующие `CMDP_TLS_CA_FILE_HOST` и
`CMDP_TLS_CA_FILE=/run/certs/cmdbdynamicpages-ca.pem`, описанные выше. Этот bundle
обеспечивает доверие нашего backend к LiteLLM, но не настраивает автоматически
доверие отдельного процесса LiteLLM к провайдеру. Для обоих переходов отдельно
проверьте доверие CA, имя в сертификате и сетевую доступность. Не отключайте TLS
verification. Для vLLM/Ollama без авторизации ограничьте доступ доверенными
клиентами; production-транспорт должен соответствовать политике контура.

После изменения env или файла ключа пересоздайте только backend:

```bash
docker compose --env-file .env -f docker-compose.runtime.yml up -d --no-deps --force-recreate cmdbdynamicpages
```

### 3. Включить Assistant в Designer

В Designer для нужного технического корня откройте «Настройки помощника»:

1. Включите «Включить генерацию черновиков LLM для этого технического корня»
   (`assistant.llm.enabled=true`).
2. Проверьте «Базовый URL LiteLLM» и «Модель LiteLLM» по примеру выше.
3. Сохраните настройки помощника. Для этих изменений перезапуск не нужен.

`CMDP_ASSISTANT_ENABLED` является deprecated/no-op: изменение этой env-переменной
не включает Assistant. По умолчанию LLM выключен. Таймауты и лимиты имеют
значения по умолчанию; для первоначального подключения менять их не требуется.

#### Время ожидания MCP и LLM

`assistant.mcp.timeoutMs` задаёт общий бюджет всех чтений одного этапа MCP и
отдельный бюджет той же длины на каждый вызов LiteLLM. По умолчанию это
**10 секунд** (`10000` мс). При исчерпании бюджета MCP новые чтения не запускаются,
о неполном контексте помощник предупреждает. `CMDP_ASSISTANT_TIMEOUT_MS` не поддерживается.

При обновлении проверьте два независимых ограничения:

1. В Compose верхний предел по умолчанию вырос с 60 до 300 секунд
   (`CMDP_ASSISTANT_MCP_TIMEOUT_MS_ABSOLUTE=300000`). Если в окружении явно
   задано `60000`, предел останется 60 секунд. Чтобы поднять его, измените
   это значение и пересоздайте backend.
2. Сохранённые значения не меняются. Чтобы увеличить сохранённые 60 секунд,
   в разделе «Настройки помощника» измените поле «Время ожидания MCP и LLM, с»
   на `120` или `180` и сохраните. Перезапуск для этого не нужен.

Один POST может включать до двух последовательных этапов. Браузер добавляет
5 секунд на весь POST: при 300 секундах на этап это до 605 секунд. Сверьте
таймауты внешнего прокси для всего POST и LiteLLM для одного вызова.
Не увеличивайте лимиты автоматически при ошибке. Для длинных цепочек D2
отдельно проверьте [срок действия предложения](deployment-guide.ru.md#время-ожидания-помощника):
увеличение таймаута не продлевает TTL.

#### Budget генерации и временный capture

В Runtime settings настройка `assistant.llm.responseFormat`: `json_object`
(по умолчанию, явный `response_format` в запросе) или `prompt` (только инструкция
вернуть JSON для провайдера без поддержки параметра). Переключение выполняет
оператор; скрытого fallback и автоматического повтора нет. JSON-режим не заменяет
проверку схемы и детерминированную валидацию. При ошибке формата не увеличивайте
`maxTokens` или timeout без доказательства достижения соответствующего лимита.
Проверка передачи задачи и контекста: [runbook](runbook.ru.md#формат-ответа-и-потеря-задачи-моделью).

`assistant.llm.maxTokens` выбранного root имеет default `16384`. Effective budget
передаётся как `max_tokens` во всех Assistant LiteLLM calls, с deployment ceiling
`CMDP_ASSISTANT_LLM_MAX_TOKENS_ABSOLUTE=131072` в `.env.example` и runtime Compose.
После изменения env пересоздать backend. `CMDP_ASSISTANT_MAX_TOKENS` не поддержан.
Context/output limits модели, byte budgets и timeout действуют независимо; больший
budget не гарантирует завершение и может увеличить стоимость.

`assistant.diagnostics` сохраняет policy, не активный режим: `captureDurationSec=900`
(max `3600`), `retentionSec=86400` (max `604800`), `maxBodyBytes=8388608`,
`maxTraceBytes=33554432`, `maxStoredBytes=268435456`. Deployment ceilings поставляются
через env и runtime Compose:

| Policy | Env ceiling | Default ceiling |
| --- | --- | --- |
| `captureDurationSec` | `CMDP_ASSISTANT_DIAGNOSTICS_CAPTURE_DURATION_SEC_ABSOLUTE` | `3600` |
| `retentionSec` | `CMDP_ASSISTANT_DIAGNOSTICS_RETENTION_SEC_ABSOLUTE` | `604800` |
| `maxBodyBytes` | `CMDP_ASSISTANT_DIAGNOSTICS_MAX_BODY_BYTES_ABSOLUTE` | `8388608` |
| `maxTraceBytes` | `CMDP_ASSISTANT_DIAGNOSTICS_MAX_TRACE_BYTES_ABSOLUTE` | `33554432` |
| `maxStoredBytes` | `CMDP_ASSISTANT_DIAGNOSTICS_MAX_STORED_BYTES_ABSOLUTE` | `268435456` |

Byte ceilings могут быть изменены deployment-конфигурацией; capture/retention
дополнительно имеют hard maxima `3600`/`604800` секунд. Effective policy нормализуется:
`maxBodyBytes <= maxTraceBytes <= maxStoredBytes`. Capture budgets не увеличивают
`assistant.llm.maxRequestBytes`/`maxResponseBytes` и не снимают upstream limits.

Config API (`GET`/`PUT`, существующие OAPI14/OAPI15) сохраняет запрошенные RAW
`assistant.llm.maxTokens` и числа `assistant.diagnostics`, не заменяя их caps.
Ответы содержат `diagnostics.limits` с `requested`, `effectiveLimit`, `clampedBy`,
массив `warnings` и effective policy в `effectiveAssistantDiagnostics`.
Выполнение ограничено effective caps, включая порядок byte quotas.
Некорректные значения (не positive safe integer JSON number) отклоняются HTTP
`422 runtime_config_invalid` до CMDBuild write; исправлять нужно входной запрос.

Capture `Off|Basic|Verbose`
default `Off` хранится отдельно в Redis per root и действует для всех его пользователей.
`Basic` сохраняет metadata, `Verbose` также bounded redacted тела, включая invalid JSON;
`finish_reason` и detailed token usage помогают диагностировать output budget.
Тела не идут в stdout; обычные structured logs и operational sink остаются обязательными.

Для diagnostics API и сохранения политики диагностики нужны `rolePrivileges.admin_classes_modify=true`
в текущей сессии и `data._can_read=true` в ответе `GET /cmdbuild/services/rest/v3/classes/Cst_QueryToolConfig`
(для другого root подставьте его класс конфигурации). Чтения карточки недостаточно.
Для сохранения нужны C на новую или U на существующую карточку конфигурации.
Изменяющие запросы требуют same-origin CSRF. Все ответы `no-store`; redaction
до Redis. Restart и сохранение policy не продлевают TTL capture/существующих traces.
Отказ Redis не должен ломать Assistant. Capture не включается через
`CMDP_DIAGNOSTIC_MODE`. API и очистка: [Assistant Capture](runbook.ru.md#assistant-capture),
контракт: [OpenAPI](../aa/openapi.yaml).

Control metadata обновляются background Redis poll каждые 1 s. При отсутствии,
отказе или давности control более 2 s tracing пропускается с warning без задержки
Assistant. В memory кешируется только control; trace data хранятся только в Redis,
payload fallback отсутствует. Асинхронная запись возвращает ссылку
`diagnostics.assistantTrace.storageStatus=pending|stored|discarded|unavailable`; UI читает её
лениво и повторяет известный `pending` максимум 5 s.
Begin/update атомарны: update через `XX` сохраняет исходный expiry и проверяет epoch,
не воскрешая expired/evicted/cleared traces. Clear (OAPI52) инвалидирует также
pending/in-flight записи; stop (OAPI50) разрешает завершить уже принятые Redis traces.

**Security rollout, обязательный порядок:** пользователь явно одобрил purge всей
существующей диагностической истории всех roots, только в diagnostics namespace
проекта. Redaction credentials теперь покрывает malformed JSON; старую историю
не переносить. Остановить все старые backend writers, выполнить reviewed offline
purge CLI и проверить удаление старых diagnostic keys, затем запустить новый backend.
Команды приведены ниже. Public purge endpoint не планируется; root clear API не заменяет
offline purge. `FLUSHDB`/`FLUSHALL` запрещены; прочие project keys, templates, prompts
и business data не менять. Front/backend остаются на `8088`/`8093`.
Legacy для старой диагностической истории не поддержана. Default `Off`, capture
15 минут и retention 24 часа не меняются. Документация не подтверждает выполнение purge.

#### Assistant Diagnostics Security Purge

Выполняет root при финальном rollout, не в рамках docs-задачи. Подставить новый
image с helper и runtime env этого стенда; Redis URL и key prefix должны указывать
на тот же project namespace, где работали старые writers. Все writers этого
namespace, включая другие replicas и локальные backend процессы, должны быть
остановлены до purge и оставаться остановленными до окончания проверки.
Флаги `confirmed`/`writersStopped` подтверждают действия оператора, а не останавливают writers.
При любой ошибке не переходить к следующему шагу и не запускать backend.

1. Задать image/env, остановить backend и выполнить offline purge новым image:

```bash
export CMDBDYNAMIC_IMAGE='<newimage>'
RUNTIME_ENV='<runtime.env>'
docker compose --env-file "$RUNTIME_ENV" -f docker-compose.runtime.yml stop cmdbdynamicpages
docker compose --env-file "$RUNTIME_ENV" -f docker-compose.runtime.yml run --rm --no-deps cmdbdynamicpages node --input-type=module -e 'import { purgeAssistantDiagnosticHistory } from "./scripts/dev-proxy-server.mjs"; console.log(JSON.stringify(await purgeAssistantDiagnosticHistory({confirmed:true,writersStopped:true})));'
```

2. Повторить ту же purge-команду при остановленных writers:

```bash
docker compose --env-file "$RUNTIME_ENV" -f docker-compose.runtime.yml run --rm --no-deps cmdbdynamicpages node --input-type=module -e 'import { purgeAssistantDiagnosticHistory } from "./scripts/dev-proxy-server.mjs"; console.log(JSON.stringify(await purgeAssistantDiagnosticHistory({confirmed:true,writersStopped:true})));'
```

Требовать успешное завершение и `deletedKeys: 0` во втором JSON-результате.
Сохранённые `:epoch` keys ожидаемы и не означают оставшуюся историю. Ненулевой
повторный результат требует диагностики writers/namespace; backend не запускать.

3. Только после успешной проверки пересоздать backend:

```bash
docker compose --env-file "$RUNTIME_ENV" -f docker-compose.runtime.yml up -d --no-deps --force-recreate cmdbdynamicpages
```

`purgeAssistantDiagnosticHistory` импортируется без запуска HTTP server. Helper
использует `SCAN` только по `sha256(keyPrefix).slice(0,16) + ':assistant-diagnostics:*'`,
пропускает `:epoch` и выполняет `UNLINK` порциями по 200 keys, без `FLUSH`.
Удаляются старые и новые diagnostic records всех roots проекта, включая orphan
keys и active capture control. Epoch сохраняются, чтобы старые записи не воскресали.
Новый публичный endpoint и legacy history migration не нужны. Bundled nginx не
перезапускается; fixed ports `8088`/`8093` сохраняются.

### 4. Проверить всю цепочку и диагностировать ошибки

Локальный `504` из-за deadline/abort backend и upstream `504`, полученный от
LiteLLM/провайдера, не равнозначны. По безопасной диагностике установите этап,
источник ошибки и effective timeout; один HTTP status не доказывает локальное
исчерпание бюджета. Для recoverable D2 mapping retry используйте тот же
session-bound TTL checkpoint: успешный `roles` сохраняется при повторе
`topology`. Истёкший/невалидный checkpoint требует нового mapping. Изменение
лимитов допускается только явным решением оператора после диагностики с
согласованием proxy timeout, а не как автоматическое восстановление.

Порядок действий оператора: подготовить доступную модель у выбранного провайдера,
загрузить один из конфигов в LiteLLM, подготовить env и secret mount BFF,
пересоздать backend при изменении deployment settings, затем включить и сохранить
LLM в разделе «Настройки помощника». Никакие примеры выше не включают LLM автоматически.

После настройки оператор может выполнить следующий запрос с синтетическим
текстом из backend container. Команда читает ключ из mounted file и выводит
только HTTP status и факт наличия ответа, без ключа и текста ответа. Она вызывает
модель, поэтому подчиняется лимитам и учету запросов шлюза. Проверяются deployment
URL и модель; отдельно проверьте их совпадение с сохранёнными настройками помощника.
Собственный таймаут команды (60 секунд) не зависит от настроек помощника.
Не включайте shell tracing (`set -x`), `curl -v` или вывод секретных файлов.

```bash
docker compose --env-file .env -f docker-compose.runtime.yml exec -T cmdbdynamicpages node --input-type=module <<'NODE'
import fs from 'node:fs';
const key = fs.readFileSync(process.env.LITELLM_API_KEY_FILE, 'utf8').trim();
if (!key) throw new Error('LiteLLM key file is empty');
const base = process.env.LITELLM_BASE_URL.replace(/\/+$/, '') + '/';
const response = await fetch(new URL('chat/completions', base), {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
  body: JSON.stringify({
    model: process.env.LITELLM_MODEL,
    messages: [{ role: 'user', content: 'Reply only OK.' }],
    max_tokens: 16,
    stream: false
  }),
  signal: AbortSignal.timeout(60000)
});
const result = await response.json().catch(() => null);
const replyPresent = Boolean(result?.choices?.[0]?.message?.content);
console.log(JSON.stringify({ status: response.status, replyPresent }));
if (!response.ok || !replyPresent) process.exitCode = 1;
NODE
```

HTTP 200 и `replyPresent=true` подтверждают базовый маршрут к модели, но не
качество генерации или готовность всех Assistant/MCP-настроек. Затем в Designer
выполните одно осознанное тестовое действие Assistant с несекретным описанием и
проверьте предложение; применять его к рабочему шаблону для проверки связи не нужно.

| Сообщение или симптом | Что проверить |
| --- | --- |
| `Template assistant is disabled` | `assistant.llm.enabled` для выбранного технического корня и сохранение runtime-настроек. |
| `LiteLLM API key is not configured.` | Непустой файл ключа, mount, права чтения и пересоздание backend после изменения секрета. |
| `LiteLLM API key secret file is invalid.` | На host и в контейнере находится обычный читаемый файл, а не каталог. |
| `LiteLLM base URL is not allowed by server configuration.` | Совпадение effective URL с server-side allowlist; не расширяйте список произвольными адресами. |
| HTTP 401/403 | На каком переходе отказ: ключ BFF и доступ к alias в LiteLLM либо upstream key и права у провайдера/proxy. Ключи двух переходов различаются. |
| Неизвестная модель, HTTP 400/404 | Effective модель BFF совпадает с `model_name`; суффикс после адаптера совпадает с реальной моделью провайдера; у OpenAI есть API-доступ, а нужный tag Ollama подготовлен. HTTP 404 может означать неверный URL/prefix, а не имя модели. |
| DNS error, connection refused, timeout/504 | Доступность endpoint из вызывающего контейнера, сеть/firewall, состояние модели и согласованные timeout. |
| TLS certificate error | CA bundle и имя в сертификате на соответствующем переходе; не отключайте проверку TLS и не используйте `--insecure`. |
| HTTP 200, но Assistant отклоняет ответ | Возможность модели возвращать требуемый JSON/структуру, контекст, лимит генерации и диагностику конкретного этапа; успешный транспорт не подтверждает корректность предложения. |
| Smoke-запрос получил HTTP 200, но `replyPresent=false` | Проверить формат ответа и бюджет генерации: `max_tokens: 16` в коротком smoke может не хватить reasoning-модели. Это не равнозначно сетевой ошибке; адаптировать тестовый бюджет под модель, не ослабляя проверку результата Assistant. |
| После изменения `.env` используется прежняя модель/URL | Проверить сохраненные `assistant.llm.model` / `assistant.llm.baseUrl` нужного технического корня и факт пересоздания backend после изменения env. |

Для сопоставления с логами используйте Request ID нашего backend и отдельные
логи LiteLLM/провайдера. Не публикуйте cookie CMDBuild, API keys, Authorization headers
или полные payload в заявках и operational logs.

## Проверка compose template

```bash
docker compose --env-file .env.example -f docker-compose.runtime.yml config
CMDP_SYSLOG_HOST=collector.example.local docker compose --env-file .env.example -f docker-compose.runtime.yml -f docker-compose.syslog.yml config
docker compose -f docker-compose.nginx.yml config
```

Bundled nginx использует штатную template processing entrypoint image `nginx:1.27-alpine`: конфигурация монтируется в `/etc/nginx/templates/default.conf.template`, а Compose передает `CMDP_NGINX_PUBLIC_HOST=localhost:8088`, `CMDP_NGINX_PUBLIC_PROTO=http`, `CMDP_NGINX_CUSTOM_API_READ_TIMEOUT=70s` и `CMDP_NGINX_ASSISTANT_READ_TIMEOUT=660s` по умолчанию. Эти local defaults совпадают с `CMDP_PUBLIC_ORIGIN=http://localhost:8088`. Не монтировать этот файл напрямую в `/etc/nginx/conf.d/default.conf`, иначе template variable не будет подставлена.

Перед production start проверить уже реальный `.env`:

```bash
docker compose --env-file .env -f docker-compose.runtime.yml config
docker compose --env-file .env -f docker-compose.nginx.yml config
```

Compose template не содержит `build:` и использует только prebuilt `image:`.

`docker compose build --no-cache` с этим template не собирает backend. `--no-cache` управляет только повторным использованием слоёв во время реального `docker build` и не обновляет существующий container.

### Ручная Docker-only сборка

Production deployment использует опубликованный CI image. Если заказчику требуется собрать исходники самостоятельно без Node.js на host, default Docker target формирует рабочий образ с provenance `unverified-local`:

```bash
docker build -t cmdbdynamicpages:manual .
docker run --rm --entrypoint node cmdbdynamicpages:manual scripts/build-identity.mjs verify-runtime --root /app --expect-provenance unverified-local
```

Manual target сам формирует `RUNTIME_SOURCE_MANIFEST.json`, вычисляет его digest и записывает фактические version/digest в `BUILD_INFO.json`. Git revision и dirty state внутри такого образа неизвестны; manual image не получает canonical version/revision/manifest OCI labels и не считается verified release.

Чтобы использовать этот tag с image-only Compose, задайте в deployment `.env`:

```dotenv
CMDBDYNAMIC_IMAGE=cmdbdynamicpages:manual
```

После запуска проверьте `/health/live`: `provenance` должен быть `unverified-local`, а `runtimeManifestSha256` — непустым lowercase SHA-256. Не присваивайте `BUILD_PROVENANCE=verified` вручную.

### Каноническая source-сборка

Канонический helper вычисляет manifest по полному runtime source contract, передает его digest в отдельный canonical Docker target и после сборки сравнивает весь embedded manifest с checkout.

Cross-platform build из checkout с Git metadata:

```bash
npm run container:build -- --tag cmdbdynamicpages:local --no-cache
npm run container:verify -- --image cmdbdynamicpages:local
```

Обычная local-сборка получает provenance `unverified-local` и фактический dirty state. Только canonical helper mode `--require-clean` и CI формируют `verified` image. Strict mode до build отклоняет dirty checkout, а verification после build требует одновременно clean checkout, provenance `verified` и image `dirty=false`:

```bash
npm run container:build -- --tag cmdbdynamicpages:verified-local --require-clean
npm run container:verify -- --image cmdbdynamicpages:verified-local --require-clean
```

Прямой `docker build .` является только manual `unverified-local` path. Customer release принимается из approved registry по image digest и собирается только canonical helper/CI. `--no-cache` не меняет provenance. Node, Go и GitLab Docker base images также закреплены immutable SHA-256 digest; их обновление выполняется отдельным проверяемым изменением CI/Dockerfile.

### Подготовленные GKM base images

Для закрытого registry, внутреннего CA или package mirror подготовьте два Alpine base image. Это отдельная операция заказчика, выполняемая до сборки приложения. Скрипт использует только `docker build`; на хосте не требуются `npm`, Node или Go.

```bash
scripts/build-gkm-base-images.sh \
  --node-tag registry.gkm.local/gkm/node:20-alpine-ca \
  --go-tag registry.gkm.local/gkm/golang:1.26.12-alpine-ca \
  --ca-dir /secure/customer-ca \
  --apk-repositories /secure/apk-repositories
docker push registry.gkm.local/gkm/node:20-alpine-ca
docker push registry.gkm.local/gkm/golang:1.26.12-alpine-ca
```

Без wrapper подготовка использует те же два `docker build`; context должен содержать только `customer-ca/` и `apk-repositories`, подготовленные из защищённых operator inputs:

```bash
GKM_CONTEXT="$(mktemp -d)"
trap 'rm -rf "$GKM_CONTEXT"' EXIT
mkdir -p "$GKM_CONTEXT/customer-ca"
cp /secure/customer-ca/*.crt "$GKM_CONTEXT/customer-ca/"
cp /secure/apk-repositories "$GKM_CONTEXT/apk-repositories"
docker build -f deploy/gkm-base-images/Dockerfile.node \
  --build-arg BASE_IMAGE=node:20-alpine@sha256:fb4cd12c85ee03686f6af5362a0b0d56d50c58a04632e6c0fb8363f609372293 \
  --build-arg CUSTOM_CA_REQUIRED=true --build-arg APK_REPOSITORIES_REQUIRED=true \
  --tag registry.gkm.local/gkm/node:20-alpine-ca "$GKM_CONTEXT"
docker build -f deploy/gkm-base-images/Dockerfile.go \
  --build-arg BASE_IMAGE=golang:1.26.12-alpine@sha256:d34389256c71ba781b9caf896befc399bc5327885fe91de8d3edf449a6c04b2c \
  --build-arg CUSTOM_CA_REQUIRED=true --build-arg APK_REPOSITORIES_REQUIRED=true \
  --tag registry.gkm.local/gkm/golang:1.26.12-alpine-ca "$GKM_CONTEXT"
```

`--ca-dir` необязателен, но при его указании должен содержать хотя бы один PEM-encoded `.crt` или `.pem`; один файл содержит ровно один certificate, а цепочка передаётся отдельными файлами. `--apk-repositories` необязателен и должен содержать Alpine repositories. Перед pull/push private registry Docker daemon хоста должен доверять CA registry: trust внутри base image не заменяет этот prerequisite.

После этого соберите сервис из checkout. Рекомендуемая явная команда:

```bash
docker build \
  --target gkm-runtime \
  --build-arg GKM_NODE_BASE_IMAGE=registry.gkm.local/gkm/node:20-alpine-ca \
  --build-arg GKM_GO_BASE_IMAGE=registry.gkm.local/gkm/golang:1.26.12-alpine-ca \
  --tag registry.gkm.local/gkm/cmdbdynamicpages:local \
  .
```

Эквивалентный удобный shell wrapper вызывает ту же команду Docker:

```bash
scripts/build-gkm-runtime.sh \
  --node-base-image registry.gkm.local/gkm/node:20-alpine-ca \
  --go-base-image registry.gkm.local/gkm/golang:1.26.12-alpine-ca \
  --tag registry.gkm.local/gkm/cmdbdynamicpages:local
```

Проверьте embedded identity без Node/npm на хосте:

```bash
docker run --rm --entrypoint cat registry.gkm.local/gkm/cmdbdynamicpages:local \
  /app/BUILD_INFO.json
```

В JSON должны быть `"provenance":"unverified-local"`, `"revision":"unknown"` и непустой `runtimeManifestSha256`. `gkm-runtime` не принимает release provenance arguments. Для проверяемого CI/release image используется отдельный target `gkm-runtime-canonical` через `scripts/container-image.mjs`; CI публикует его как `registry/.../cmdbdynamicpages:gkm-<release-tag>` наряду с обычным verified `:<release-tag>`. Это не процедура ручной сборки заказчика.

Prepared base images должны сохранять поддерживаемые OS family, CPU architecture, Node/Go ABI, пользователя `node` и CA trust store. Образ Go должен иметь доступ к разрешённому источнику Go-модулей и проверке их контрольных сумм. В обычной и GKM-сборке `scripts/build-d2-tools.sh` собирает D2 и импортёр из одного графа зависимостей, проверяет модули и версии в обоих бинарниках. Готовый архив D2 из GitHub больше не скачивается.

Build-time trust, registry daemon trust и runtime trust различны. Runtime mount `CMDP_TLS_CA_FILE` остаётся отдельным контрактом: entrypoint передаёт его в `NODE_EXTRA_CA_CERTS`. Если mount не задан, inherited `NODE_EXTRA_CA_CERTS` prepared Node base image не перезаписывается.

## Запуск и остановка

```bash
docker login <approved-registry>
docker compose --env-file .env -f docker-compose.runtime.yml pull
docker compose --env-file .env -f docker-compose.runtime.yml up -d --force-recreate
docker compose --env-file .env -f docker-compose.runtime.yml ps
```

Base startup emits structured logs to stdout/stderr; the platform collector, agent, or sidecar owns forwarding. `docker compose ... logs` proves only local container output, not the external route. Before production acceptance, send a unique probe and make the platform-owned collector query confirm that exact identifier:

```bash
bash scripts/verify-platform-log-route.sh \
  https://custom.example.local/health/live -- \
  sh -c 'platform-log-query --contains "$CMDP_LOG_PROBE_ID"'
```

The command after `--` is supplied by the customer platform and must exit `0` only when its collector, agent, or sidecar has received `CMDP_LOG_PROBE_ID`. The script does not store the command, credentials, or collector topology. For direct syslog, set `CMDP_SYSLOG_HOST` and add `-f docker-compose.syslog.yml` to every runtime Compose command. The overlay sets `CMDP_LOG_TARGET=stdout,syslog`; it is optional and does not configure a Docker logging driver.

Остановка:

```bash
docker compose --env-file .env -f docker-compose.runtime.yml down
```

Rollback:

1. Вернуть `CMDBDYNAMIC_IMAGE` в `.env` на предыдущий approved tag.
2. Выполнить `docker compose --env-file .env -f docker-compose.runtime.yml pull`.
3. Выполнить `docker compose --env-file .env -f docker-compose.runtime.yml up -d --force-recreate`.
4. Повторить health/metrics checks.

## Health, metrics и логи

```bash
curl -fsS http://127.0.0.1:8093/health/live
curl -fsS http://127.0.0.1:8093/health/ready
curl -fsS http://127.0.0.1:8093/health/redis
curl -fsS http://127.0.0.1:8093/metrics
docker logs --tail=100 cmdbdynamicpages-backend
```

После deploy сравнить выбранный image и реально запущенный container:

```bash
docker compose --env-file .env -f docker-compose.runtime.yml config --images
docker inspect cmdbdynamicpages-backend --format 'configured={{.Config.Image}} running={{.Image}} started={{.State.StartedAt}}'
npm run container:verify -- --image "$(docker compose --env-file .env -f docker-compose.runtime.yml config --images | head -n 1)" --container cmdbdynamicpages-backend
```

`container:verify` сравнивает не отдельный entrypoint, а полный canonical `RUNTIME_SOURCE_MANIFEST.json`, его digest в `BUILD_INFO.json`, OCI label и, при `--container`, файлы реально запущенного container. Поле `build.runtimeManifestSha256` в `/health/live` должно совпадать с image metadata; поля `build.version`, `build.revision`, `build.provenance` и `build.editorSha256` также должны совпадать с меню «О программе» и соответствующими HTTP headers `X-CMDP-*`. Если checkout, image и container имеют разные manifest/Designer SHA-256, проблема находится до reverse proxy. Если они совпадают, а public UI отличается, проверить routing внешнего proxy и открыть новую вкладку: Designer отвечает с `Cache-Control: no-store`, но уже открытая SPA продолжает исполнять ранее загруженный JavaScript.

Ожидания:

- `/health/live` - liveness: возвращает `200`, если Node process отвечает; не доказывает готовность зависимостей;
- `/health/ready` - readiness: возвращает `200`, только если Redis, CMDBuild upstream и обязательный D2 renderer доступны;
- `/health/redis` возвращает `200` при доступном Redis;
- `/metrics` возвращает Prometheus text без cookies, tokens, user names, runtime rows и raw CMDBuild payload;
- Backend Docker healthcheck использует только `/health/live`; rollout и traffic routing должны использовать `/health/ready`. Bundled nginx healthcheck выполняет `nginx -t` и проверяет master process по `/var/run/nginx.pid`; он не делает HTTP-запрос через backend.

## Diagnostic и logging baseline

Production default:

```text
CMDP_DIAGNOSTIC_MODE=off
CMDP_LOG_TARGET=stdout
CMDP_LOG_FORMAT=json
```

Для диагностики можно временно включить:

```text
CMDP_DIAGNOSTIC_MODE=Basic
CMDP_DIAGNOSTIC_MODE=Verbose
```

`Verbose` включать только на время incident. Cookie, authorization headers, CSRF token, Redis password, raw runtime rows и raw CMDBuild payload не должны попадать в логи. `stdout`/stderr остаются обязательным output, а platform collector должен подтвердить их доставку. Для direct syslog задать `CMDP_SYSLOG_HOST` и запускать с `docker-compose.syslog.yml`; только этот overlay требует syslog endpoint.

## CMDBuild schema и custom page

Сервис не требует SQL migration. CMDBuild technical schema создается через Designer bootstrap и является non-destructive: создаются только недостающие классы/атрибуты.

Для custom page release artifact:

```bash
npm run build:zip
unzip -t dist/cmdbdynamicpages-custompage.zip
```

Затем загрузить zip в CMDBuild custom pages:

```text
name: CmdbDynamicPages
componentId: view.custompages.CmdbDynamicPages.CmdbDynamicPages
active: true
```

Назначьте группам CMDBuild права по [схеме для читателя, редактора и администратора](deployment-guide.ru.md#6-права-cmdbuild) ([English](deployment-guide.md#6-cmdbuild-permissions)).

Если права различаются по карточкам или связям, до запуска на всех экземплярах задайте
`CMDBDYNAMIC_REPORT_CLASS_ACCESS_CACHE=0` и оставьте `CMDBDYNAMIC_SHARED_REPORT_SOURCE_CLASSES` пустым.
Отдельно задайте `spec.cache.scopeMode` = `privateUser` или `disabled` для каждого такого шаблона, включая вызываемые.
Отключение проверки по классу не отключает кэш результатов.

Проверки через same-origin front или backend proxy:

1. **Читатель без административной роли.** Откройте динамический отчёт без опубликованного снимка из меню и по прямой ссылке. Для меню укажите код шаблона, например `/cmdbuild/ui/?cmdpTemplate=AssetReport&root=Cst_QueryTool#custompages/CmdbDynamicPages`. Без кода откроется Designer. При разных правах повторите запрос с теми же параметрами под вторым читателем и сверьте доступные каждому карточки и связи.
2. **Редактор.** Для проверки публикации сохраните отдельный активный шаблон без `callReport` с публичными тестовыми данными, `publish.mode=staticSnapshot` и `publish.warningAccepted=true`. Проверьте историю, опубликуйте из Designer и откройте ссылку без сессии с теми же параметрами. Готовый снимок не проверяет права читателя на источники.
3. **Администратор.** Проверьте в текущей сессии `rolePrivileges.admin_classes_modify=true`, доступ к схеме, сохранение и повторное чтение лимитов в тестовом корне. Отдельно проверьте статус и сохранение политики диагностики помощника по условиям выше. Включать захват для этого не нужно.

## CI/CD требования

CI для release должен:

- запускать `npm run ci`;
- строить Docker image;
- проверять `docker compose --env-file .env.example -f docker-compose.runtime.yml config` и `CMDP_SYSLOG_HOST=collector.example.local docker compose --env-file .env.example -f docker-compose.runtime.yml -f docker-compose.syslog.yml config`;
- проверять `docker compose -f docker-compose.nginx.yml config`;
- запускать `bash scripts/nginx-test.sh` для проверки рендеринга nginx template;
- публиковать image в approved registry для branch/tag release;
- проверять platform collector probe для выбранного production contour либо selected direct-syslog profile;
- прикладывать `dist/cmdbdynamicpages-custompage.zip` как release artifact.

Если image push не выполнен, release нельзя считать готовым для GKM container handoff.
