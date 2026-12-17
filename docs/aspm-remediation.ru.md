# Разбор замечаний ASPM: cmdbdynamicpages

Исходная выгрузка: 124 идентификатора (4 critical, 72 high, 48 medium).
Номера строк ниже относятся к ревизии `828cc614aa5cae818d92fb853d8057d556548c48`,
а не к текущим файлам. Выгрузка, содержимое срабатываний, адреса заказчика и
значения тестовых полей в поставку не включаются. Один ID может объединять несколько мест.
Это реестр изменений и предложений для согласования, а не подтверждение закрытия на платформе.

## Изменения и доказательства

| ID | Уровень | Исходное место | Действие | Чем проверить |
| --- | --- | --- | --- | --- |
| 94796 | medium | nginx/cmdbdynamicpages-dev.conf:51,67,93,114 | Удалён неиспользуемый шаблон. Штатные custom-api и dynamicpages не передают Upgrade; Connection установлен в close. | `npm run test:nginx`, tests/api/nginx-iframe.test.mjs |
| 94797 | medium | nginx/cmdbdynamicpages-dev.conf:38,54,70,84,96,117,140 | Шаблон удалён. В штатных маршрутах BFF имя узла берётся из CMDP_NGINX_PUBLIC_HOST. | `npm run container:check`, `npm run test:nginx` |
| 103124 | medium | nginx/cmdbdynamicpages-dev.conf:150 | Удалён вместе с шаблоном. Не переносить его правила в штатный nginx/cmdbdynamicpages.conf. | Состав репозитория, `npm run test:nginx` |
| 103778 | high | go.mod, x/image | Граф Go обновлён до v0.49.0. | `scripts/build-d2-tools.sh`: оба бинарника, повторный анализ состава образа |
| 103779 | critical | go.mod, x/net | Граф Go обновлён до v0.65.0. | Та же проверка обеих программ, повторный анализ состава образа |
| 128434 | critical | scripts/run-required-ui-smoke.mjs:280 | Фиксированное значение в изолированной тестовой конфигурации заменено случайным на запуск. | `npm run test:ui:required` |
| 128435 | critical | tests/unit/assistant-quality-lab.test.mjs:357 | Тест создаёт уникальную метку и по ней проверяет отсутствие утечки в результат. | `node --test tests/unit/assistant-quality-lab.test.mjs` |
| 128439 | critical | scripts/aa_workbooks.py:52 | **Исключение:** SHA-256 защищённых ячеек XLSX в PROTECTED_CELLS, не средство входа. Не удалять и не генерировать заново ради сканера. | `python3 -B scripts/aa_workbooks.py validate`: сравнение рассчитанного digest с эталоном |

В обычной и GKM-сборке D2 v0.7.1 и cmdp-d2-import собираются из общего go.mod/go.sum.
Сборщику нужен Go 1.26.12 и доступ к разрешённому источнику модулей.
При использовании собственных базовых образов обновить Go-образ перед сборкой приложения.
`go mod verify` проверяет загруженные модули; отдельная проверка `go version -m`
сверяет версии в конечных программах. Проверка функциональности: `go test ./cmd/cmdp-d2-import`
и `sh tests/fixtures/run-pinned-d2.sh`. Старые образы изменениями репозитория не обновляются.

## Анонимные операции

| ID | Уровень | Решение | Проверка |
| --- | --- | --- | --- |
| 128431 | high | **Точечные исключения:** 11 операций с явным security: []. Не снимать требование сессии с остальных операций. | PUBLIC_OPERATIONS в scripts/aa_contracts.py, `npm run test:aa` |

- GET /health/live, /health/ready, /health/redis и такие же GET под /cmdbuild/custom-api
  (шесть маршрутов): проверка состояния без браузерной сессии.
- GET /metrics и GET /cmdbuild/custom-api/cache/status: мониторинг и диагностика кэша.
  Внешнюю доступность согласует владелец контура; доступ к эксплуатационным маршрутам
  рекомендуется ограничивать на входном прокси сетью мониторинга и администраторов.
- GET /cmdbuild/custom-api/public-snapshots/{code}/run и GET, POST
  /cmdbuild/custom-api/public-snapshots/{code}/table-page: чтение опубликованного
  статического снимка. POST передаёт фильтры чтения, требует проверку Origin или Referer.
  Публикация и изменение шаблона в исключение не входят.

Отдельно: GET /cmdbuild/dynamicpages/ui/run/{code} описывает необязательную сессию
для публичного просмотра. Это не разрешение на анонимное выполнение динамических отчётов.
Значения security по умолчанию и точный список исключений контролируются тестами.
См. [OpenAPI 3.0.3, Operation Object](https://spec.openapis.org/oas/v3.0.3.html#operation-object).

## Контракты OpenAPI

Обозначения: **B** = [наш API](../aa/openapi.yaml),
**C** = [потребляемая часть CMDBuild](../aa/openapi/cmdbuild-consumed.openapi.yaml),
**L** = [потребляемая часть LiteLLM](../aa/openapi/litellm-consumed.openapi.yaml).
Проверка для каждой строки таблиц: `npm run test:static`. Валидатор
`scripts/aa_contracts.py` проверяет схемы, ссылки и ограничения офлайн.
Не заменяет проверку ответов внешних систем на целевой версии.

### Массивы

70 ID, 109 мест. Для 57 указано maxItems, для 52 требуется обоснование без
искусственной границы. В таблице «строка:число» означает maxItems, «строка:И»
означает предложение точечного исключения. Из 70 ID у 38 есть предел во всех
местах, у 4 решение смешанное и у 28 все места требуют согласования.
Конкретная причина указана рядом с каждым таким полем в `x-cmdp-unbounded-reason`.
Расширение не отключает правила сканера.

Не менять число возвращаемых записей ради OpenAPI. Входные коллекции редактора
проверяются сервером согласно [политике лимитов](input-collection-limits.ru.md).
Для columnFilters и вложенных values в Viewer действует лимит POST 1 048 576 байт,
отдельной квоты элементов нет. Для выходных данных размеры зависят от структуры
отчёта, проверок и конфигурации. В потребляемом API числа описывают конкретные
запросы клиента, а не общий предел стороннего продукта. Например, semantic-plan
формирует до восьми сообщений, а число choices определяет провайдер.

| ID | Уровень | API | Поле | Исходная строка:решение |
| --- | --- | --- | --- | --- |
| 102477 | high | B | warnings | 4241:7, 4632:И, 4788:И, 6106:И, 6193:И, 6289:И, 6322:И, 7262:И, 7575:И |
| 102478 | high | B | redactQuery | 5373:И |
| 102479 | high | B | redactHeaders | 5369:И |
| 102480 | high | B | tables | 3734:50000, 4490:50000 |
| 102481 | high | B | diagrams | 4538:50000 |
| 102482 | high | B | errors | 4268:И, 4792:И, 5507:И, 5667:1, 6140:И, 6197:0, 6293:0, 6326:0, 7522:И, 7571:И |
| 102484 | high | B | nodes | 4608:2000 |
| 102485 | high | B | columns | 4501:И, 6830:И |
| 102486 | high | B | targets | 5344:2 |
| 102487 | high | B | edges | 4621:4000 |
| 102488 | high | B | rows | 4510:50000 |
| 102489 | high | B | templates | 5573:1000 |
| 102490 | high | B | levels | 5357:2 |
| 113366 | high | B | data | 2249:100, 2300:100 |
| 113372 | high | B | selections | 3379:32 |
| 113375 | high | B | rules | 6842:50000 |
| 113377 | high | B | availableTenants | 5747:И |
| 113378 | high | B | availableRoles | 5750:И |
| 113379 | high | B | notes | 5804:3 |
| 113380 | high | B | roles | 5807:100, 7044:50000, 7148:50000 |
| 113381 | high | B | omissions | 6096:И |
| 113382 | high | B | repairs | 6101:И |
| 113383 | high | B | decisions | 6185:50000 |
| 113384 | high | B | relationRules | 6273:50000, 7594:50000 |
| 113385 | high | B | endpointProfiles | 6268:И |
| 113387 | high | B | items | 2975:100 |
| 113390 | high | B | structuredFields | 6870:И |
| 113392 | high | B | stages | 6792:150000 |
| 113393 | high | B | readableFields | 6834:И |
| 113394 | high | B | assistantBlockIds | 6846:50000 |
| 113395 | high | B | lineageAliases | 6850:150000 |
| 113396 | high | B | lineageLabels | 6854:150000 |
| 113397 | high | B | cardSources | 6888:И |
| 113398 | high | B | elementKeys | 7074:50000 |
| 113399 | high | B | allowedMaterialization | 7105:2 |
| 113400 | high | B | supportedModes | 7125:3 |
| 113401 | high | B | exampleLabels | 7130:И |
| 113402 | high | B | placements | 7048:50000, 7180:50000 |
| 113403 | high | B | connections | 7052:50000, 7184:50000 |
| 113404 | high | B | unresolved | 6092:И, 6378:И, 7404:100000, 7498:100000 |
| 113405 | high | B | missingMappings | 7502:50000 |
| 113406 | high | B | missingConnectionMappings | 7506:50000 |
| 113407 | high | B | mappings | 6264:50000, 7590:50000 |
| 113408 | high | B | connectionUnresolved | 6277:50000, 7598:50000 |
| 113409 | high | C | data | 93:И, 208:И, 263:100, 348:И, 437:И, 460:100000, 509:И, 609:1000, 622:И |
| 113410 | high | C | availableRoles | 660:И |
| 113411 | high | C | availableTenants | 661:И |
| 113412 | high | C | sources | 719:И |
| 113413 | high | C | destinations | 720:И |
| 113414 | high | L | choices | 135:И |
| 113415 | high | L | messages | 97:8 |
| 118838 | high | B | fieldCatalog | 6785:И |
| 118839 | high | B | typedFields | 6838:И |
| 118840 | high | B | hops | 6946:5 |
| 118841 | high | B | missingClasses | 6999:50000 |
| 118842 | high | B | requirements | 7258:И |
| 118843 | high | B | overriddenBy | 7299:И |
| 118844 | high | B | requirementIds | 7319:И |
| 118845 | high | B | entries | 7336:И |
| 118846 | high | B | evidenceRefs | 7351:1 |
| 120693 | high | B | limits | 4236:7 |
| 120694 | high | B | spans | 4353:И |
| 120871 | high | B | issues | 935:И, 4040:И |
| 120872 | high | B | environmentReferences | 4044:И |
| 121260 | high | B | groupIds | 3005:100 |
| 121299 | high | B | rowLimitCauses | 3833:2 |
| 128631 | high | B | sourceCache | 4544:16 |
| 131084 | high | B | blockingOperationIds | 5550:2 |
| 141011 | high | B | columnFilters | 3567:И |
| 141012 | high | B | values | 3578:И |

### Ответы

45 ID, 226 мест: **С** = 127 ответов с добавленным content/schema,
**R** = 98 ссылок на переиспользуемые ответы, **П** = один редирект без тела.
Для R проверять конечный объект после разрешения локального
[Reference Object](https://spec.openapis.org/oas/v3.0.3.html#reference-object),
не дублировать схемы и не исключать весь API. П относится только к GET
/cmdbuild/dynamicpages/ui, HTTP 302 с Location. Дополнительно описаны ответы
default и общее описание ошибок CMDBuild. Для внешнего DELETE тело может
отсутствовать: описана форма JSON только при его наличии.

| ID | Уровень | API | HTTP | Исходная строка:решение |
| --- | --- | --- | --- | --- |
| 128399 | medium | B | 409 | 593:С, 635:С, 680:С, 743:С, 1207:С, 2127:R, 2174:R, 2855:С |
| 128400 | medium | B | 400 | 1343:С |
| 128401 | medium | B | 404 | 1348:С, 1408:С |
| 128402 | medium | B | 409 | 1349:С |
| 128403 | medium | B | 400 | 1403:С |
| 128405 | medium | B | 429 | 1425:С |
| 128406 | medium | B | 400 | 1524:С, 1600:С |
| 128409 | medium | B | 429 | 1543:С, 1573:С |
| 128410 | medium | B | 504 | 1544:С, 1574:С |
| 128411 | medium | B | 404 | 1602:С, 1623:С |
| 128412 | medium | B | 409 | 1603:С, 1624:С |
| 128413 | medium | B | 415 | 2131:R, 2178:R, 2794:С, 2859:С |
| 128414 | medium | B | 429 | 645:С, 696:С, 2135:R, 2182:R |
| 128415 | medium | B | 401 | 241:С, 255:С, 589:С, 631:С, 676:С, 739:С, 1070:R, 1112:R, 1162:R, 1201:R, 1344:R, 1404:R, 1488:R, 1525:R, 1562:R, 2123:R, 2170:R, 2203:R, 2253:R, 2267:R, 2304:R, 2321:R, 2350:R, 2382:R, 2452:R, 2464:R, 2481:R, 2531:R, 2788:С, 2849:С |
| 128416 | medium | B | 500 | 210:С |
| 128417 | medium | B | 302 | 2447:П |
| 128418 | medium | B | 200 | 308:С, 322:С, 350:С, 358:С, 394:С, 402:С, 419:С, 438:С, 670:С, 975:С, 988:С, 1003:С, 1066:R, 1108:R, 1256:С, 1522:R, 1559:R, 1598:R, 1619:R, 1685:С, 2462:R, 2479:R, 2574:R, 2607:R, 2620:R, 2703:R, 2750:R |
| 128420 | medium | B | 413 | 595:R, 637:R, 745:R, 844:R, 920:R, 1687:R, 2076:R, 2129:R, 2176:R, 2792:R, 2857:R |
| 128421 | medium | B | 202 | 672:С |
| 128422 | medium | B | 422 | 747:С, 846:R, 1209:С, 1541:R, 1571:R, 2133:R, 2180:R |
| 128423 | medium | B | 404 | 312:С, 862:С, 1074:R, 1116:С, 1205:С, 1529:R, 1566:R, 1666:С, 2352:С, 2544:С, 2853:С |
| 128424 | medium | B | 403 | 310:С, 421:С, 440:С, 472:С, 591:С, 633:С, 678:С, 741:С, 809:С, 905:С, 961:С, 1072:R, 1114:R, 1203:R, 1272:R, 1346:R, 1406:R, 1490:R, 1527:R, 1564:R, 1664:С, 2125:R, 2172:R, 2255:С, 2306:С, 2790:С, 2851:С |
| 128425 | medium | B | 502 | 257:С, 603:С, 698:С, 939:R, 963:R, 1084:С, 1211:С, 1299:С, 1426:С, 2137:R, 2184:R, 2323:С, 2354:С, 2384:С, 2796:С, 2861:С |
| 128426 | medium | B | 503 | 647:С, 700:С, 941:R, 965:R, 1086:R, 1124:R, 1213:R, 1301:R, 1352:R, 1428:R, 1605:R, 1628:R, 1668:R |
| 128427 | medium | B | 400 | 587:С, 674:С, 1068:С, 1110:С, 1199:С, 1261:С, 1662:С, 2121:R, 2168:R, 2529:С, 2786:С, 2847:С |
| 128428 | medium | C | 404 | 133:С, 187:С |
| 128430 | medium | C | 2XX | 119:R, 131:R, 149:R, 169:R, 185:R, 243:R, 302:С, 318:С, 374:R, 387:R, 405:R, 415:С, 481:R |
| 130472 | medium | B | 502 | 1351:С |
| 131062 | medium | B | 409 | 1409:С |
| 131451 | medium | B | 201 | 842:С |
| 135717 | medium | B | 400 | 1161:С |
| 135718 | medium | B | 403 | 1164:С |
| 135719 | medium | B | 404 | 1165:С |
| 135720 | medium | B | 409 | 1166:С |
| 135722 | medium | B | 503 | 1168:С |
| 135723 | medium | B | 400 | 1487:С |
| 137411 | medium | B | 422 | 1167:С |
| 137412 | medium | B | 422 | 1350:С |
| 140613 | medium | B | 403 | 1601:С |
| 140614 | medium | B | 422 | 1604:С, 1627:С |
| 141013 | medium | B | 400 | 1561:С, 1621:С |
| 141014 | medium | B | 409 | 1568:С |
| 141015 | medium | B | 415 | 1570:С, 1626:С |
| 141016 | medium | B | 403 | 1622:С |
| 141017 | medium | B | 413 | 1569:С, 1625:С |

## Приёмка и пересмотр

1. Запустить `npm test`, `npm run secret:scan`, `npm run container:check`, проверки D2, Nginx и UI выше.
2. Пересобрать используемые образы. Повторно проверить исходники и поставляемые образы
   на ASPM заказчика, сопоставляя пути и операции, а не новые номера строк.
3. Если замечание осталось на R, приложить путь до конечного content/schema.
   Для П, И, 128431 и 128439 запросить решение ответственного за безопасность
   по конкретному полю, методу или константе. Фиксировать владельца, согласованный
   срок и основания в ASPM. Не отключать правила глобально. При изменении контракта,
   назначения маршрута или контрольной суммы пересмотреть решение.

### Контрольный список полей без maxItems

52 исходные позиции и 9 полей вновь описанных ответов. Причины хранятся в YAML
по указанным JSON Pointer. Тест сверяет точный список, поэтому новая причина не
добавляется незаметно. Это не список уже принятых заказчиком исключений.

| API | Основание | JSON Pointer |
| --- | --- | --- |
| B | Новая схема | `#/paths/~1cmdbuild~1custom-api~1model~1classes~1{className}~1attributes/get/responses/200/content/application~1json/schema/properties/data` |
| B | Новая схема | `#/paths/~1cmdbuild~1custom-api~1auth~1permission-scope/get/responses/200/content/application~1json/schema/properties/readableClasses` |
| B | Новая схема | `#/paths/~1cmdbuild~1custom-api~1auth~1permission-scope/get/responses/200/content/application~1json/schema/properties/domains` |
| B | Новая схема | `#/paths/~1cmdbuild~1custom-api~1auth~1permission-scope/get/responses/200/content/application~1json/schema/properties/warnings/properties/attributeErrors` |
| B | Новая схема | `#/paths/~1cmdbuild~1custom-api~1schema~1parents/get/responses/200/content/application~1json/schema/properties/parents` |
| B | 120871 | `#/paths/~1cmdbuild~1custom-api~1templates~1{code}/put/responses/422/content/application~1json/schema/oneOf/1/properties/issues` |
| B | 141011 | `#/components/requestBodies/RuntimeFilteredTable/content/application~1json/schema/properties/columnFilters` |
| B | 141012 | `#/components/requestBodies/RuntimeFilteredTable/content/application~1json/schema/properties/columnFilters/items/properties/values` |
| B | Новая схема | `#/components/schemas/OperationErrorResponse/properties/errors` |
| B | Новая схема | `#/components/schemas/OperationErrorResponse/properties/diagnostics/properties/limits` |
| B | Новая схема | `#/components/schemas/TechnicalSchemaEntries` |
| B | Новая схема | `#/components/schemas/SemanticPlanWarnings` |
| B | 120871 | `#/components/schemas/TemplateTransferPrepareResponse/properties/checks/properties/issues` |
| B | 120872 | `#/components/schemas/TemplateTransferPrepareResponse/properties/checks/properties/environmentReferences` |
| B | 102482 | `#/components/schemas/RuntimeConfigInvalidResponse/properties/errors` |
| B | 120694 | `#/components/schemas/AssistantDiagnosticTrace/allOf/1/properties/spans` |
| B | 102485 | `#/components/schemas/RuntimeJsonResult/properties/tables/items/properties/columns` |
| B | 102477 | `#/components/schemas/RuntimeDiagram/properties/warnings` |
| B | 102477 | `#/components/schemas/AssistantObjectFlowPlanResponse/properties/warnings` |
| B | 102482 | `#/components/schemas/AssistantObjectFlowPlanResponse/properties/errors` |
| B | 102479 | `#/components/schemas/LoggingStatus/properties/logging/properties/redactHeaders` |
| B | 102478 | `#/components/schemas/LoggingStatus/properties/logging/properties/redactQuery` |
| B | 102482 | `#/components/schemas/TemplateActivationBlocked/properties/errors` |
| B | 113377 | `#/components/schemas/SanitizedSession/properties/availableTenants` |
| B | 113378 | `#/components/schemas/SanitizedSession/properties/availableRoles` |
| B | 113404 | `#/components/schemas/DiagramImportApplyResponse/properties/unresolved` |
| B | 113381 | `#/components/schemas/DiagramImportApplyResponse/properties/omissions` |
| B | 113382 | `#/components/schemas/DiagramImportApplyResponse/properties/repairs` |
| B | 102477 | `#/components/schemas/DiagramImportApplyResponse/properties/warnings` |
| B | 102482 | `#/components/schemas/DiagramImportErrorResponse/properties/errors` |
| B | 102477 | `#/components/schemas/AssistantDiagramImportInterpretResponse/properties/warnings` |
| B | 113385 | `#/components/schemas/AssistantDiagramImportMapSelectionsResponse/properties/endpointProfiles` |
| B | 102477 | `#/components/schemas/AssistantDiagramImportMapSelectionsResponse/properties/warnings` |
| B | 102477 | `#/components/schemas/AssistantDiagramImportMapCheckpointResponse/properties/warnings` |
| B | 113404 | `#/components/schemas/DiagramImportProposalEnvelope/properties/unresolved` |
| B | 118838 | `#/components/schemas/AssistantDataSemanticModel/properties/fieldCatalog` |
| B | 102485 | `#/components/schemas/AssistantDataSemanticStage/properties/columns` |
| B | 113393 | `#/components/schemas/AssistantDataSemanticStage/properties/readableFields` |
| B | 118839 | `#/components/schemas/AssistantDataSemanticStage/properties/typedFields` |
| B | 113390 | `#/components/schemas/AssistantDataSemanticStage/properties/relationSource/properties/structuredFields` |
| B | 113397 | `#/components/schemas/AssistantDataSemanticStage/properties/cardSources` |
| B | 113401 | `#/components/schemas/AssistantD2StructuralConnection/properties/exampleLabels` |
| B | 118842 | `#/components/schemas/AssistantRequirementLedger/properties/requirements` |
| B | 102477 | `#/components/schemas/AssistantRequirementLedger/properties/warnings` |
| B | 118843 | `#/components/schemas/AssistantRequirement/properties/overriddenBy` |
| B | 118844 | `#/components/schemas/AssistantRequirementWarning/properties/requirementIds` |
| B | 118845 | `#/components/schemas/AssistantRequirementCoverage/properties/entries` |
| B | 102482 | `#/components/schemas/AssistantSemanticPlanErrorResponse/properties/errors` |
| B | 102482 | `#/components/schemas/AssistantDiagramErrorResponse/properties/errors` |
| B | 102477 | `#/components/schemas/AssistantDiagramErrorResponse/properties/warnings` |
| C | 113409 | `#/paths/~1classes/get/responses/2XX/content/application~1json/schema/properties/data` |
| C | 113409 | `#/paths/~1domains/get/responses/2XX/content/application~1json/schema/properties/data` |
| C | 113409 | `#/paths/~1classes~1{className}~1cards/get/responses/2XX/content/application~1json/schema/properties/data` |
| C | 113409 | `#/paths/~1classes~1{className}~1cards~1{cardId}~1relations/get/responses/2XX/content/application~1json/schema/properties/data` |
| C | 113409 | `#/paths/~1lookup_types~1{lookupName}~1values/get/responses/2XX/content/application~1json/schema/properties/data` |
| C | 113409 | `#/components/responses/LookupTypeList/content/application~1json/schema/properties/data` |
| C | 113410 | `#/components/schemas/Session/properties/availableRoles` |
| C | 113411 | `#/components/schemas/Session/properties/availableTenants` |
| C | 113412 | `#/components/schemas/Domain/properties/sources` |
| C | 113413 | `#/components/schemas/Domain/properties/destinations` |
| L | 113414 | `#/components/schemas/ChatCompletionResponse/properties/choices` |
