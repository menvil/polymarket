# @polymarket/collect-data

## Обзор

Автономный сборщик сырых рыночных данных без торговой логики: подписывается на
Polymarket (market-события + RTDS-цены) и публичные потоки CEX, публикует их в общий
`ExternalMessageBus` и пишет на диск payload-строки для последующего реплея через
`@polymarket/backtesting`. Плюс набор CLI-инструментов анализа собранных
CEX/Chainlink-данных, используемых при калибровке crypto-сигналов стратегий.

| Файл                          | Назначение                                                        |
| ----------------------------- | ----------------------------------------------------------------- |
| `main.ts`                     | Тонкий bootstrap: конфиг → логгер → process-подготовка → рантайм    |
| `config.ts`                   | `CollectorConfig` — загрузка настроек из `.env`                     |
| `runtime/DataCollector.ts`    | Рантайм: control-тик (runOnce + reconcile), lifecycle, статус       |
| `runtime/createDataCollector.ts` | Composition root контура (bus, recorder, sources, control plane) |
| `runtime/DataCollectorConfig.ts` | Конфигурация рантайма + граница «внешний конфиг → V2»            |
| `runtime/processBootstrap.ts` | DNS-обход и единый охраняемый путь остановки                        |
| `analyzeChainlinkLeadLag.ts`  | CLI: корреляционный анализ lead-lag CEX microprice vs Chainlink      |
| `fitChainlinkLinearModels.ts` | CLI: Ridge-регрессия по тем же данным — веса бирж, горизонт          |
| `checkCexSnapshot.ts`         | CLI: валидация качества CEX JSONL.GZ снапшотов                       |
| `backfillPolymarketMeta.ts`   | CLI: перезапись meta-строки уже архивных снапшотов задним числом      |

```bash
# Dev (hot-reload):
npm run dev -w @polymarket/collect-data

# Production:
npm run build -w @polymarket/collect-data && npm start -w @polymarket/collect-data
```

## Контур сбора (после Collector-cutover)

Сборщик больше НЕ владеет источниками. Источники создаёт и закрывает общий
control-plane; сборщик — обычный владелец claim-ов (`collector:raw`) и обычный
подписчик шины.

```text
PolymarketControlRuntime → PolymarketSubscriptionController → PolymarketSource ─┐
CexSubscriptionController → CexSource generations ─────────────────────────────┤
                                                                               ▼
                                                              ОДИН ExternalMessageBus
                                                                ├── Collector (recorder + gate)
                                                                ├── PolymarketSemanticAdapter
                                                                └── CexSemanticAdapter
```

Два жёстких инварианта процесса: **один bus** и **один recorder**. На диск
попадает archive envelope `{type, ingress, payload}` с НЕИЗМЕНЁННЫМ
source-native `message.payload` внутри (Replayable Raw Format V2, см.
`docs/guides/replayable-raw-format-v2.md`). Collector — sibling consumer, а
не gate перед семантикой.

Управление сбором — прямые вызовы control-plane каждый control-тик:

```text
collector demand (collector:raw)     →  PolymarketControlRuntime.runOnce()
collector CEX demand (per exchange)  →  CexSubscriptionController.reconcile()
```

Допуск Polymarket-рынка к записи по первому наблюдению — `PolymarketCollectionGate`
(`@polymarket/collector`): canonical `MarketUniverse` + owner policy +
подтверждённый claim `collector:raw`. Передаётся recorder-у как
`sessionProvider`.

Жизненный цикл уже начатой записи ведёт `PolymarketCollectionLifecycle`
(`@polymarket/collector`), а итог рынка — `MarketFinalizer`:

```text
ACTIVE → expiresAt (таймер СЕССИИ) → FINALIZING → settlement grace → seal
      → release('collector:raw') → Gamma → final header → .jsonl.gz
```

`DataCollector` оркестрирует control-тик и лестницу остановки, но собственного
рыночного состояния не держит. Legacy-координатор сбора удалён из репозитория
после квалификации нового коллектора. Полный разбор —
`docs/guides/collector-market-lifecycle.md`.

### Время metadata в композиции

`createDataCollector` по умолчанию даёт генератору metadata
`LiveHighResolutionClock` — production-поведение. При наличии такого источника
генератор НЕ читает инъецированный `clock`, поэтому для replay и PaperClock
есть опция `highResolutionClock`: `null` — время metadata из `clock` (точность
до миллисекунды), свой источник — используется как есть. Без неё lifecycle жил
бы по инъецированным часам, а `createdAt` сообщений (и через ingress —
`firstObservedAtMs` и окна CEX) — по настоящим. Генератор возвращается в
`CreatedDataCollector.metadataGenerator`.

```typescript
const { collector, metadataGenerator } = createDataCollector({
  config,
  logger,
  clock: paperClock,
  highResolutionClock: null, // metadata по paperClock
});
```

## Lifecycle рантайма

### Старт

```text
startup cleanup → recorder.start() → control-loop (три независимых цикла)
```

### Control-тик: три независимых цикла

```text
polymarket     pmControlRuntime.runOnce → lifecycle.runOnce
cex            cexController.reconcile(свежие часы)   — только при CEX-спросе
finalization   finalizer.runOnce
```

У каждого цикла свой таймер: следующий проход планируется через
`COLLECTOR_CONTROL_TICK_MS` после завершения СВОЕГО прохода, и пока проход идёт,
новый не начинается (single-flight).

**Почему не одна цепочка.** Раньше шаги шли подряд, а следующий тик ждал конца
всей цепочки. Ошибки изолировал `catch`, но не зависание: PM-проход, повисший
на `subscribe()` SDK (у `connect()` нет таймаута), останавливал CEX-сверку,
финализатор и lifecycle молча, без строки в логе. Теперь повисший цикл стоит
один, а остальные работают. Застрявший проход виден в `status().controlLanes`
(`running`, `runningForMs`, `runs`), а через минуту в логе появляется
`Control lane pass is still running; other lanes continue`.

**Почему lifecycle в PM-цикле.** Снос сирот в `lifecycle.runOnce` опирается на
то, что PM-проход этого тика дождан. Граница датасета от этого не зависит:
истечение держит таймер сессии.

**Момент CEX-решения** — свежие показания часов прямо перед сверкой: CEX не
делит судьбу Gamma и SDK Polymarket.

**Что остаётся за повисшим PM-проходом.** Lifecycle живёт в PM-цикле, поэтому
пока проход висит, новые recording-сессии не принимаются под наблюдение
(таймер границы им не ставится). Корень — `subscribe()` SDK без таймаута на
пути приобретения; дедлайн приобретения в контроллере подписок — отдельная
задача. Повисший проход виден в `status().controlLanes` и в логе.

Recorder подписывается на bus ДО первого control-тика — иначе первое наблюдение
приобретённого рынка ушло бы в bus, не попав на диск. Отказ любого шага откатывает
уже поднятые ресурсы и отклоняет `start()`.

### Остановка

```text
control-loop
  → lifecycle.runOnce → lifecycle.awaitAllSettlementCaptures
  → finalizer.drain → finalizer.close
  → lifecycle.close
  → cexController.close → pmController.close → PM source.close
  → SDK client.closeSubscriptions → bus.drain → recorder.close → bus.close
```

Сначала доводятся до конца УЖЕ начатые записи: истёкшие сессии входят в
FINALIZING, их датасеты замораживаются и claim-ы снимаются, финализатор
дожидается официальных резолюций, оставшиеся ACTIVE-сессии закрываются как
SHUTDOWN. Иначе истёкший рынок остался бы без архива, а его незавершённый
`.jsonl` забрал бы startup cleanup.

`collector.drain()` доступен и отдельно — как wind-down финализаций БЕЗ
остановки контура.

Затем снимается спрос-владение: CEX-контроллер закрывает СВОИ источники,
PM-контроллер снимает claim-ы и RTDS-ссылки (общий PM source он НЕ закрывает).
Затем закрывается общий PM source и его shared realtime, и только потом очередь
bus дренируется В recorder. `close()` идемпотентен и best-effort. `process.exit()`
не используется.

Отдельный шаг — `closeSubscriptions()` официального SDK-клиента. Клиент общий для
source и discovery, и shared websocket-соединения принадлежат ему, а не подпискам.
Шаг идёт сразу ПОСЛЕ закрытия source — раньше это рвало бы соединение под работающим
итератором.

Идущие проходы control-циклов остановка ждёт не дольше трети бюджета, затем
проходит лестницу рядом с ними (`Control lane passes still running at shutdown`
в логе). Ждать повисший PM-проход весь бюджет значило бы не выполнить ни одного
шага: буферы recorder-а не сброшены, fallback-архивы не записаны, а закрытие
source — шаг, который мог бы освободить повисший вызов, — не начат.

Два шага лестницы — **отсоединяемые**: `pmController.close` и
`client.closeSubscriptions`. Оба ждут неотменяемых вызовов SDK без срока:

- контроллер дожидается идущих приобретений рынков, а приобретение ждёт
  `subscribeMarket()`, который на зависшем рукопожатии висит до ~301 с;
- `closeSubscriptions()` при соединении в состоянии CONNECTING дожидается исхода
  рукопожатия.

Ни закрытие source, ни `closeSubscriptions()` такое ожидание не прерывают. Раньше
этот шаг съедал весь бюджет, и `bus.drain` → `recorder.close` не выполнялись:
буферы не сброшены, CEX-окна не опубликованы. Теперь отсоединяемый шаг получает
четверть оставшегося бюджета, затем лестница идёт дальше без него
(`Shutdown step did not finish within its budget slice` в логе, список — в
`detachedSteps` строки `Data collector stopped`). Сам шаг не отменяется и доживает
в фоне: поздно пришедшую подписку отвергает уже закрытый source.

Почему четверть: при бюджете 30 с после трети на ожидание проходов два PM-шага
забирают в худшем случае ~5 + ~3.75 с, и на сброс данных остаётся больше 10 с.

Запуск и остановка сериализованы, а бюджет остановки отсчитывается от ЗАПРОСА
остановки. Сигнал, пришедший во время `start()`, ждёт запуск не дольше бюджета;
после startup cleanup запуск проверяет, не запросили ли остановку, и если да —
откатывается (закрывает шину), не поднимая recorder и тики. Поэтому поздно
завершившийся cleanup не оставит работающий контур после `stopped`. `main.ts`
ждёт запуск в гонке с остановкой: прерванный запуск не печатает «running» после
«Shutdown complete», а повисший startup cleanup не держит главный поток.

`SIGINT`, `SIGTERM` и фатальная ошибка сходятся в ОДИН охраняемый путь остановки:
повторный сигнал не запускает вторую параллельную остановку. Обработчики сигналов
держатся (`process.on`, не `once`) до конца остановки и снимаются после неё.
С `once` второй такой же сигнал (повторный `pm2 stop`, двойной Ctrl+C, сигнал
группе процессов под `npm start`) получал поведение Node по умолчанию и убивал
процесс посреди остановки — буферы не сброшены, fallback-архивы не записаны.
Режима «второй сигнал — принудительный выход» нет: остановку ограничивает бюджет
`COLLECTOR_SHUTDOWN_DEADLINE_MS` и `kill_timeout` супервизора. Обработчики
`uncaughtException`/`unhandledRejection` тоже снимаются после остановки: работа,
пережившая бюджет, иначе падала бы молча, а процесс жил.

## Наблюдаемость

`collector.status()` отдаёт снимок операционного состояния: состояние рантайма и
время работы, claim-ы/подписки PM-контроллера, пулы CEX-контроллера, счётчики
допуска рынков (`gate`: admitted / ignoredUnknownMarket / ignoredByPolicy /
ignoredNotHeldByCollector), жизненный цикл записей (`collection`) и резолюцию
(`finalization`), статистику recorder/CEX-окон/bus и здоровье общего PM-source.
Все значения — существующие `getStats()` компонентов; собственных метрик рантайм
не заводит. `main.ts` печатает этот снимок раз в минуту вместе с потреблением
памяти.

```text
collection:    activeSessions, finalizingSessions, attachedTotal, sealedTotal,
               claimsReleased, completedTotal, shutdownSessions,
               finalizationFailures, sessionsWithoutClaim,
               orphanSessionsDiscarded
finalization:  pendingFinalizations, archivedTotal, archiveFailures,
               officialFinalizations, fallbackFinalizations,
               fallbackByTimeout, fallbackByShutdown, discardedUnresolvable
```

`collector.onMarketLifecycle(listener)` отдаёт переходы сбора
(`STARTED`/`FINALIZING`/`SEALED`/`COMPLETED`/`DROPPED`) там, где они реально
происходят: переход, уместившийся между двумя control-тиками, не теряется.

## Раскладка датасетов

```text
{DATA_COLLECTION_OUTPUT_DIR}/
  {YYYY-MM-DD}/
    polymarket/polymarket_{question}___{marketId}.jsonl[.gz]
    {exchangeId}/{exchange}_{symbol}_{marketType}_{stream}_{dateET}_{startET}-{endET}_ET[±HHMM].jsonl[.gz]
```

Пишущийся файл — `.jsonl.part`; готовый датасет — `.jsonl.gz` (gzip, по умолчанию)
либо `.jsonl` (`DATA_COLLECTION_COMPRESSION=none`). Незавершённые `.part` прошлого
запуска удаляются при старте: восстановлению они не подлежат. Готовые файлы
(включая `.jsonl` режима без сжатия) cleanup не трогает. Суффикс `.jsonl.part`
зарезервирован за staging: PM-cleanup удаляет любой такой файл в своём каталоге
источника, CEX-cleanup — только свои `{exchange}_…_ET[±HHMM].jsonl.part`. Смещение
`±HHMM` есть только у CEX-окон ночи осеннего перевода часов, чьё начало в ET
повторяется (иначе два окна получали одно имя). Подробно —
`docs/architecture/data-collection.md`.

Polymarket-архивы пишутся с `formatVersion: 2` — строки 2+ содержат
`RecordedExternalObservationV2` (`{type, ingress, payload}`), где source-native
событие официального SDK лежит внутри поля `payload`. Первая строка (meta-header)
определяет, каким парсером читать остальные.

## Конфигурация

Настройки берутся из `.env` (см. файл в корне приложения). Ключевые:

| Переменная                       | Назначение                                        |
| -------------------------------- | ------------------------------------------------- |
| `DATA_COLLECTION_OUTPUT_DIR`     | Корень датасетов (общий для обеих политик)         |
| `DATA_COLLECTION_MAX_MARKETS`    | `acquireLimit`: сколько кандидатов плана приобретать за тик |
| `DATA_COLLECTION_COMPRESSION`    | `gzip` (по умолчанию) \| `none`                     |
| `COLLECTOR_POLICY_ASSETS`        | Активы owner policy (`btc,eth`; пусто — любой)      |
| `COLLECTOR_POLICY_DURATIONS`     | Номиналы серий owner policy (`5m,15m`; пусто — любой) |
| `MARKET_DISCOVERY_*_KEYWORDS`    | Keyword-селекторы → `PolymarketPolicy.title`        |
| `MARKET_DISCOVERY_MIN_SPREAD` / `_MIN_LIQUIDITY` | Пороги → `minSpread`/`minLiquidity` policy |
| `DISCOVERY_WINDOW_HOURS`         | Окно обзора каталога; не задано — canonical дефолт discovery (6ч) |
| `COLLECTOR_CONTROL_TICK_MS`      | Пауза между проходами каждого control-цикла, целое мс `1..2147483647` (по умолчанию 5000) |
| `DATA_COLLECTION_FLUSH_INTERVAL_MS` / `CEX_FLUSH_INTERVAL_MS` | Период сброса буферов, целое мс `1..2147483647` (по умолчанию 10000 / 5000) |
| `COLLECTOR_SETTLEMENT_GRACE_MS`  | Boundary grace settlement-потока, мс `>= 0` (по умолчанию 5000) |
| `COLLECTOR_ENRICHMENT_RETRY_MS`  | Пауза между Gamma-попытками рынка, мс `> 0` (по умолчанию 30000) |
| `COLLECTOR_ENRICHMENT_MAX_WAIT_MS` | Бюджет ожидания официальной резолюции, мс `> 0` (по умолчанию 3600000) |
| `CEX_CONFIG_FILE` / `CEX_CONFIG` | Конфигурация бирж; не задана — CEX выключен         |
| `CEX_WINDOW_MINUTES`             | Размер окна партиции (по умолчанию — 5)             |
| `DNS_OVERRIDE_ENABLED`           | Обход подменённого DNS провайдера                   |

Задержки таймеров проверяются на старте: целое число миллисекунд в
`1..2147483647`. Значения больше предела, `Infinity` и задержки меньше 1 мс таймер
Node молча превращает в 1 мс — `COLLECTOR_CONTROL_TICK_MS=Infinity` раньше давал
PM-проход каждую миллисекунду. Дробные значения вроде `2.5` Node усекает, а не
превращает в 1 мс, но здесь они тоже запрещены. Строка из одних пробелов — отказ:
`Number()` прочитал бы её как 0.

Программная конфигурация проверяется так же и не подменяет невалидное значение
дефолтом, но объём проверки у двух точек входа разный:

- конструктор `DataCollector` проверяет только свои тайминги — тик и бюджет
  остановки;
- `toDataCollectorConfig` проверяет всё, что переносит в рантайм: тик, бюджет
  остановки, периоды сброса буферов, длительности lifecycle и финализатора
  (`settlementGraceMs` в `0..2147483647`, `enrichmentRetryMs` и
  `enrichmentMaxWaitMs` в `1..2147483647`) и окно CEX-партиции.

Вызывающий, который собирает `DataCollectorConfig` сам, минуя
`toDataCollectorConfig`, этих проверок не получает. Окно CEX-партиции
(`CEX_WINDOW_MINUTES`) обязано быть конечным, давать окно не короче 1 мс и не
длиннее суток: `0` дал бы окно в 1 мс (recorder молча поднимает ноль), а
`Infinity` — цикл таймера границы с шагом 1 мс.

`MARKET_DISCOVERY_MIN_TIME_TO_EXPIRY_HOURS`, `WS_RECONNECT_DELAY_MS` и
`MARKET_SCAN_PAUSE_MS` удалены: с переезда на V2-рантайм они читались, но ни на
что не влияли (время до истечения решает планировщик подписок — строгий
pre-open и lead-time; переподключение ведут SDK и надзор за потоками;
обход каталога идёт по control-тику). Заданная удалённая переменная — отказ
старта с подсказкой, а не молчаливое игнорирование.

Отбор рынков теперь — owner policy (`family CRYPTO_UP_DOWN` + активы/номиналы/
keyword-селекторы), а не keyword-фильтр discovery. Формат `cex-config.json`
сохранён (ключ = `exchangeId`), но каждая биржа превращается в отдельную
`CexPolicy` — точный список её символов не размывается декартовым произведением.
Транспортные поля записи (`obMethod`, `restartIntervalMs`, `obDepth`,
`exchangeId`) сохраняются, как и раньше: они не входят в `CexPolicy`, но
доезжают до нужного `CexSource` через фабрику. Адрес — та же тройка, которой
контроллер ключует физический пул: `exchangeId + marketType + stream`. Поэтому
стакан и сделки одной биржи можно держать в разных записях со своими
`restartIntervalMs`, а `obMethod` относится только к стакану и в поток сделок
не переносится. Конфликтом считается лишь случай, когда два профиля просят ОДИН
И ТОТ ЖЕ поток с разными параметрами. Неверные
значения (`orderbook: "true"`, строковый `obDepth`, неизвестный `obMethod`)
роняют старт, а не превращаются молча в валидные. Так же ведут себя
lifecycle-тайминги: отрицательное, нефинитное либо нулевое (там, где ноль
запрещён) значение — отказ старта, потому что `COLLECTOR_ENRICHMENT_RETRY_MS=-1`
превратил бы cadence в сплошной Gamma-опрос, а `Infinity` в бюджете ожидания
означал бы, что рынок не архивируется никогда. Невалидная
policy-конфигурация не даёт процессу стартовать (fail-fast).

## CLI-инструменты калибровки crypto-сигналов

`analyzeChainlinkLeadLag.ts`/`fitChainlinkLinearModels.ts` — оффлайн-анализ записанных
CEX+Chainlink снапшотов для калибровки сигнала `cex_chainlink_lead_lag` в
`CryptoSignalRegistry` (`@polymarket/market-state`): первый оценивает предсказательную
силу microprice отдельных бирж корреляцией, второй строит Ridge-регрессионные модели
поверх тех же входных окон. Результат калибровки переносится в конфигурацию стратегии
вручную.

`checkCexSnapshot.ts` — предварительная диагностика перед прогоном анализа:
невалидный JSON, crossed orderbook, нарушение сортировки уровней, non-monotonic
timestamp, покрытие символа сделками.

## Ссылки

- Collector-cutover (этот этап): `docs/guides/collector-cutover.md`
- Политика допуска: `packages/infrastructure/collector/docs/collector.md`
- Предыдущий V2-cutover: `docs/guides/data-collector-v2-cutover.md`
- CHECKPOINT #1: `docs/guides/checkpoint-1-raw-live.md`
- TWAP settlement и резолюция архивов: `docs/guides/twap-settlement-and-resolution.md`
- `@polymarket/data-collection`: `docs/architecture/data-collection.md`
- `@polymarket/market-discovery`: `docs/guides/multi-market.md`
- ADR: `docs/architecture/boundary-contract.md`
