# Authoritative-состояние аккаунта на площадке: граница и знания для Polymarket-адаптера

Target production-граница `IAccountVenueStateSource`, scope
`AccountVenueStateScope` и DTO `Authoritative*State` из
`@polymarket/account-reconciliation`. Сам контракт, таблица «факт площадки ↔
локальный факт», примеры и будущий порядок коррекции описаны в README пакета
(`packages/application/account-reconciliation/README.md`, раздел «Целевая
модель»). Здесь — **почему** граница устроена так и что из legacy-кода и
`apps/pnl` обязан знать будущий адаптер.

> Статус: граница объявлена; production-адаптер
> `PolymarketAccountVenueStateSource` реализован в `@polymarket/polymarket-v2/account`
> (`packages/infrastructure/polymarket-v2/docs/account-venue-state-source.md`);
> его вызывает `AccountReconciler` (целевой проход сверки); runtime сверку
> ещё не подключает.
>
> - сделано — authoritative venue state boundary;
> - сделано — `PolymarketAccountVenueStateSource`;
> - сделано — state matcher `matchAccountState` (диагностика без коррекции,
>   `docs/guides/account-state-matcher.md`);
> - сделано — план атомарной коррекции `planAccountCorrection`
>   (`docs/guides/account-correction-plan.md`);
> - сделано — проход сверки на этом источнике в координаторе
>   (`docs/guides/account-reconciliation-integration.md`);
> - затем — runtime wiring `STARTUP` / `PERIODIC` / `RECONNECT`.

## Главный принцип: сходимость к текущему состоянию площадки

```text
live/private события            быстрый realtime-путь → provisional состояние
authoritative состояние venue   источник истины о ТЕКУЩЕМ состоянии аккаунта
AccountHotState                 наше лучшее текущее представление аккаунта
```

Состояние, выведенное из событий, обязано сойтись к состоянию площадки.
Причина расхождения не важна: наш рантайм, UI площадки, другой процесс,
claim/redeem, merge, внешний перевод, коррекция площадки, упавшая сделка,
reorg. Сверка не доказывает происхождение — она приводит локальное состояние
к текущей правде площадки.

```mermaid
flowchart LR
    WS[Private WS] --> EV[ApplicationEvents] --> HS[AccountHotState]
    SC[текущий торговый scope] --> SRC
    REST[Venue REST / current state] --> SRC[venue adapter]
    SRC --> ST[AuthoritativeAccountState]
    ST -->|state matcher| PLAN[correction plan]
    PLAN -->|одна атомарная коррекция| HS
    HS --> PF[Portfolio]
```

Отсюда следствия, которые меняют прежнюю постановку «REST нужен, чтобы
найти пропущенное событие»:

1. **Неизвестный инициатор — не ошибка.** Заявка или исполнение аккаунта
   принадлежат `AccountHotState`, даже если рантайм их не создавал. Оси
   `MANUAL`/`BOT`/`EXTERNAL` нет: доказать её нечем.
2. **Текущий инвентарь важнее provenance.** Нельзя ни выдумать лот на
   разницу, ни оставить неверное количество, потому что лоты не
   восстанавливаются. Разницу, подтверждённую несколькими проходами, позиция
   хранит как инвентарь неизвестного происхождения
   (`account-persistent-discrepancies.md`).
3. **`FAILED` побеждает provisional-историю.** Если WS успел применить
   `MATCHED`, а площадка позже говорит `FAILED`, локальное состояние в итоге
   возвращается к текущему состоянию площадки, а не остаётся навсегда
   неверным с `UNHEALTHY`.
4. **Текущий баланс сильнее свежих исполнений.** `recentFills` — свидетельство
   для восстановления и provenance; текущий инвентарь задаёт баланс актива.

## Только то, что нужно текущему торговому контуру

```text
Мы НЕ синхронизируем полную историю аккаунта Polymarket.
Мы синхронизируем только состояние, необходимое текущему trading runtime.
```

Рантайм обычно торгует на 1–4 рынках, чаще на одном, и совершает на каждом
десятки операций, а не тысячи. Поэтому не нужны ни все позиции аккаунта за
всю жизнь, ни все его исполнения, ни полная историческая реконструкция
портфеля.

| набор | охват | роль |
| --- | --- | --- |
| `collateralBalance` | весь аккаунт | текущая правда |
| `assetBalances` | `scope.assets` — каждый, ноль явно | текущая правда |
| `openOrders` | весь аккаунт, только живые | текущая правда |
| `recentFills` | рынки `scope.marketIds`, ограниченный хвост | восстановление и provenance |

Scope задаёт вызывающий (будущий runtime), а не источник. Он же называет рынок
каждого актива — `scope.assetMarkets`: из `AssetId` рынок не выводится, а без
него не отличить «сделок не было» от «сделки не запросили». Поле необязательно;
без него необъяснённая разница не подтверждается (`ASSET_MARKET_NOT_QUERIED`).
Источнику связи не нужны. Для Polymarket `MarketId` — это `conditionId`. Рынок в scope, пока он нужен текущему
торговому или учётному состоянию; потом его активы убираются из scope.

Settlement (резолюция рынка) сам collateral **не** начисляет: до redeem
выигрышные токены остаются балансом outcome-актива, а в `collateralBalance`
попадает только выплата по redeem (legacy `scripts/test-redeem.ts` видит
дельту pUSD только после redeem-транзакции). Поэтому активы рынка, которые
аккаунт ещё держит, остаются в scope, пока эти балансы важны (обычно до
redeem). После redeem выплата видна в account-wide `collateralBalance`, и
читать историю старого рынка ради неё не нужно.

`openOrders` — на весь аккаунт, а `assetBalances` — по scope. SELL на активе
вне scope (например, выставленная вручную на другом рынке) видна, но
токенный учёт этого актива по ней не корректируется, пока вызывающий не
расширит scope этим активом; BUY вне scope учитывается полностью — она
резервирует account-wide collateral. Политика целиком — в README пакета.

## Почему не `getPortfolio(): Portfolio`

Transitional-порт текущей сверки `IAccountReconciliationSource` требует готовый
`Portfolio`. Для fake-источника в тестах это удобно, но настоящая площадка не
знает того, из чего `Portfolio` состоит:

| часть `Portfolio` | знает ли площадка | что пришлось бы сделать адаптеру |
| --- | --- | --- |
| `Balance.available` / `reserved` | нет — резервация наша | выдумать разделение |
| `Position.lots[]` (FIFO) | нет — это наша provenance | синтетический лот на `size × avgPrice` |
| `Order.strategyId`, `reason` | нет | `undefined` → ложный конфликт идентичности |
| `Order.timestamp` (создание рантаймом) | только момент приёма `created_at` — другой факт | подменить им локальное время |
| `TokenBalance.available` / `reserved` | нет | выдумать разделение |

Поэтому адаптер отдаёт **только факты**, а локальную бухгалтерию из них
строит `planAccountCorrection`: резервации — из authoritative открытых
заявок, инвентарь — из текущих балансов активов, provenance — из настоящих
исполнений, где они есть. Момент приёма заявки площадкой (`createdAt`) с
локальным временем создания не сравнивается; он становится
`Order.timestamp` только у заявки, которой локально нет.

## Шаги будущего прохода (Polymarket-адаптер)

Словарь — официальный `@polymarket/client` 0.6.0 (тот же, что в `apps/pnl`):

```text
1. collateral      updateBalanceAllowance({ assetType: COLLATERAL })            → Money, весь аккаунт
2. assetBalances   для КАЖДОГО scope.assets:
                   updateBalanceAllowance({ assetType: CONDITIONAL, tokenId })  → Quantity, ноль явно
                   (обновить кэш CLOB и прочитать — см. «CLOB-баланс — кэш»)
3. openOrders      listOpenOrders(...), каждая страница SDK до конца           → AuthoritativeOpenOrderState[]
4. recentFills     ограниченный свежий хвост listAccountTrades(...)            → правило FillMapper
                   → оставить fill.marketId ∈ scope.marketIds                  → Fill + tradeStatus
5. собрать AuthoritativeAccountState; отказ ЛЮБОГО шага → Err всего прохода
```

Каждый набор читается **один раз** за проход. Состояние не атомарно на
стороне площадки — это свойство источника, а не дефект; CAS в
`AccountHotState` защищает от гонки с живым контуром.

Порядок шагов 1–2 и 3 — часть контракта: балансы читаются не позже заявок. Прогресс
заявки, который ещё не вырос, тогда доказывает, что её исполнения нет и в балансе. В
обратном порядке исполнение между запросами попало бы в баланс мимо прогресса — и
сверка учла бы его дважды (`account-persistent-discrepancies.md`, «Опоздавшая
покупка»).

`getOrderState(orderId)` — адресный `fetchOrder({ orderId })` для локальной
заявки, исчезнувшей из `openOrders`.

### Балансы активов — адресно, а не листингом позиций

```text
8 активов в scope  →  ~8 маленьких адресных чтений баланса
```

а не сканирование всего листинга позиций аккаунта за его жизнь. Это
сознательный компромисс: активов в scope мало, и каждое чтение адресное.

`listPositions` (Data API) намеренно **не** используется как authoritative
примитив инвентаря: у account-wide листинга есть семантика фильтрации и
пагинации, ненужная scoped-рантайму. Он может оставаться аналитическим или
справочным источником, но не основой сверки инвентаря.

### CLOB-баланс: обновлять перед чтением; это полное владение

Архитектурное решение: первичный источник состояния аккаунта — CLOB API,
независимой on-chain проверки на этом этапе нет. Контракт требует от
`assetBalances` и `collateralBalance` **полное** текущее владение — вместе с
тем, что стоит под открытыми заявками, — а не «что сейчас можно продать».
Ответ `balance-allowance` именно таков (проверено по OpenAPI и Order
Lifecycle, см. `docs/guides/polymarket-clob-balance-semantics.md`), но
кэш CLOB без обновления может отставать:

- `fetchBalanceAllowance` — это `GET /balance-allowance`: CLOB отдаёт свой
  взгляд на баланс;
- `updateBalanceAllowance` — сначала `GET /balance-allowance/update`
  (обновить этот взгляд), затем то же чтение. Наличие отдельной операции
  обновления и есть признак того, что без неё значение может отставать;
- legacy «фантомная позиция» — ровно такое расхождение: MINT завершился,
  токены у аккаунта есть, а CLOB-баланс их не показывает (см. ниже).

Отсюда требования к адаптеру:

```text
обязательно      читать баланс через updateBalanceAllowance (refresh → read),
                 а не голый fetchBalanceAllowance
кросс-проверка   on-chain balanceOf на этом этапе не делается (решение: CLOB —
                 первичный источник)
отказ            обновление не удалось или ответ непонятен → Err прохода,
                 НЕ ноль и НЕ меньшее из значений
семантика        balance — полное владение; резервацию под открытые заявки к
                 нему не прибавляют и повторно не вычитают
```

Свести настоящие токены к нулю по необновлённому кэшу — ровно та ошибка,
которую сверка должна исключать. «Сколько CLOB позволит продать» —
отдельный вопрос исполнения (`sell-balance-protection.md`), а не
`assetBalances`; если он понадобится сверке, это будет отдельное поле, а не
подмена фактического владения.

### Пагинация открытых заявок — контракт SDK

`listOpenOrders` возвращает `Paginated<T>`: адаптер проходит его **целиком**
(`for await` по страницам, пока SDK сообщает, что следующей страницы нет).
Живых заявок мало, но список обязан быть полным: отсутствие локальной
заявки в нём ведёт к адресному `getOrderState`.

Legacy-клиент работал с сырым REST и сам проверял `"LTE="` как
терминальный курсор. SDK делает это сам (`END_CURSOR` из
`@polymarket/bindings`), поэтому production-адаптер опирается на контракт
пагинации SDK и этот sentinel **не дублирует**. Отказ на любой странице —
`Err` всего прохода, а не укороченный список.

### Свежие сделки — ограниченный хвост, а не вся история

Всю историю сделок аккаунта читать не нужно. Для нашего профиля нагрузки
хватает небольшого свежего хвоста — ориентир **500–1000 последних сделок
аккаунта**, с большим запасом относительно реального числа операций на
текущих рынках. Затем:

```text
оставить сделки рынков scope.marketIds
(при необходимости — и по orderId, если это нужно восстановлению)
```

Число 500–1000 — деталь адаптера, а **не** application-контракта: в
`AccountVenueStateScope` лимита нет и не будет. Контракт говорит только одно:
`recentFills` — ограниченное свежее свидетельство, и отсутствие исполнения в
нём ничего не доказывает.

Что известно о SDK 0.6.0 и что ещё надо проверить:

- `listAccountTrades({ market?, tokenId?, after?, before?, id?, makerAddress? })`
  → `Paginated<ClobTrade[]>`; `market` — одна строка (`conditionId`), а не
  список;
- параметра размера выборки нет, и ни SDK, ни его документация не обещают,
  что первая страница содержит самые свежие сделки. Эта граница такого
  порядка тоже **не** обещает — его фактически проверяет MR адаптера.

Желаемая реализация и запасной вариант:

```text
предпочтительно   один ограниченный свежий хвост аккаунта
                  → примерно последние 500–1000 → фильтр по scope.marketIds
запасной вариант  если безопасного newest-first хвоста API/SDK не гарантирует:
                  фильтр market (1–4 вызова на scope) и/или окно after/before
```

Это выбор реализации: семантика `recentFills` от него не меняется. Отказ
чтения любой страницы — `Err` прохода; остановка на границе хвоста — не
ошибка, а его определение.

**Выбрано в адаптере:** пока порядок account-wide выдачи не задокументирован,
сделки читаются самым надёжным способом — для КАЖДОГО рынка scope полный
запрос `listAccountTrades({ market })` со всеми страницами (1–4 маленьких
запроса), без фильтра `makerAddress`. Для коротких текущих рынков это все
сделки аккаунта на них — по-прежнему свидетельство текущего контура, а не
история аккаунта.

**Идентичность рынка — в написании scope.** Condition id Polymarket — bytes32
в hex, регистр в нём не значим, и принадлежность сделки к scope источник
проверяет без учёта регистра. Matcher же сравнивает идентичность строкой:
рынок scope в верхнем регистре и сделка REST в нижнем проходили источник, а
затем давали `FILL_OUTSIDE_SCOPE` и проваливали проход. Поэтому `conditionId`
сделки, запрошенной по рынку scope, приводится к написанию из scope прямо на
границе источника. Сделка чужого рынка не трогается и отсекается как раньше;
идентификаторы других площадок к регистру не приводятся.

**Объём не ограничен контрактом — и не должен ломать проход.** Исполнения
страниц копятся циклом, а не `push(...fills)`: spread даёт аргумент на каждое
исполнение, и с ~125 тыс. V8 бросал `Maximum call stack size exceeded` мимо
`Result`.

## Опыт `apps/pnl` — справочник, а не зависимость

`apps/pnl` уже ходит в официальный SDK, но его код **не импортируется** в
application- или infrastructure-слой сверки: это аналитика с другими
правилами.

### `apps/pnl/src/core/ActivityFetcher.ts`

Уже делает то, что подтверждает общий подход «читать ограниченные
релевантные данные, а не историю жизни»:

- ограниченное окно времени (`start`/`end`);
- итерация `Paginated` SDK без ручного курсора;
- выборка по кошельку и локальная фильтрация (`type === TRADE`, без combo).

Но публичный `listActivity()` **не** основной источник `recentFills`: в его
`TradeActivity` есть `transactionHash`, но нет статуса сделки площадки
(`TradeStatus`), роли MAKER/TAKER, id сделки CLOB и id заявки — то есть нет
данных для canonical `FillId`, общего с приватным WS.

### `apps/pnl/src/core/TradesFetcher.ts`

Уже использует `listAccountTrades({ makerAddress, after, before })`,
пагинацию SDK и знает про `makerOrders` (наша сторона суб-мейкера — в
`makerOrders[i]`, а не на верхнем уровне). Но для сверки его напрямую не
переиспользовать, потому что эта аналитика:

- отбрасывает `FAILED`/`RETRYING`, оставляя только «исполненные» статусы, и
  сохраняет сделки с пустым статусом;
- строит `NormalizedFill` для PnL, а не canonical `Fill`;
- при ненайденном адресе в `makerOrders` откатывается на поля верхнего
  уровня — то есть может записать сторону контрагента как свою;
- переводит числа через `Number()`.

Источник сверки обязан сохранять `MATCHED`, `MINED`, `CONFIRMED`, `RETRYING`
и `FAILED` и fail closed при неоднозначном владении или маппинге.

## Та же canonical-идентичность `Fill`

Приватная WS-сделка и свежая REST-сделка аккаунта, если это одно исполнение
площадки, **обязаны** дать один и тот же canonical `FillId`. Отдельный
упрощённый PnL-style маппер недопустим: правило уже есть в `FillMapper` и
учитывает TAKER, MAKER, `makerOrders`, cross-outcome, multi-maker и
`owner`/`makerAddress` (подробности — ниже, в разделе о сделках аккаунта).
Реализация — в следующем infrastructure MR.

## Что из legacy-кода сохранить — и что не переносить

Legacy-код лежит в `legacy-bot/live-account-reference/` и
`legacy-bot/trading-contour-reference/` **только как справочник**:
импортировать его нельзя, архитектуру не переносим. Ниже — знание, добытое им
в бою.

### Статусы заявок: никакого «неизвестный → OPEN»

`PolymarketOrderMapper.mapStatus`
(`legacy-bot/live-account-reference/packages/infrastructure/polymarket/rest/mappers/PolymarketOrderMapper.ts`)
на любой незнакомый vendor-статус возвращал `open` с предупреждением в лог.
Под это попадали `canceled` (американское написание), `unmatched`, `delayed`.
Угаданный `OPEN` держит резервацию под заявкой, которой на площадке, возможно,
нет. В новой границе — `Err`.

Встречавшиеся vendor-строки: `live`, `matched`, `canceled`/`cancelled`,
`delayed`, `unmatched` (и `pending`, `filled` в старых типах). Строка SDK
`OpenOrder` — `id`, `original_size`, `size_matched`, `created_at`, `status`
(статус — невалидируемая строка).

### Открытые заявки: пагинация и «отсутствие ≠ отмена»

- Сырой `/data/orders` пагинирован (`{count, data, limit, next_cursor}`), а
  legacy читал одну страницу и превращал не-массив в `[]` — то есть мог
  молча вернуть пустой список.
- Фильтр `signature_type` у proxy-кошелька скрывал наши же заявки: он
  фильтрует по адресу подписанта, а не мейкера.
- Legacy считал локальную заявку, которой нет среди открытых, **отменённой**.
  В новой границе отсутствие среди `openOrders` ничего не означает: reconciler
  спрашивает `getOrderState`, а `undefined` — «источник не может доказать», не
  `CANCELED`.
- Открытая заявка, которой нет локально, в новой модели — заявка аккаунта:
  она резервирует его деньги или токены, кто бы её ни создал.

### Сделки аккаунта: владение и идентичность

- **Одна непереводимая запись роняет весь вызов.** Эндпоинт возвращает только
  сделки аккаунта, поэтому ошибка маппинга — дефект маппинга или schema drift,
  а не «чужая сделка» (см. `polymarket-venue-lessons.md`). Пустой `Ok`
  однажды ошибочно освободил удержанную резервацию.
- **Фильтр `maker_address` — открытый вопрос.** Комментарий в
  `PolymarketExecutionAdapter.getFilledOrders` утверждает, что с ним API
  отдаёт только сделки, где мы maker, и taker-исполнения теряются; при этом
  `apps/pnl` его передаёт. До Polymarket-адаптера проверить на живом аккаунте.
- **Владение maker-заявкой** — по нашей записи в `maker_orders[]` (`owner` или
  `maker_address`, инжектированный из НАШИХ credentials, а не из ответа). В
  cross-outcome сделке поля верхнего уровня (`owner`, `asset_id`, `side`)
  принадлежат тейкеру; наш токен, сторона, цена и объём — из нашей записи.
- **Владение TAKER-сделкой** — по `maker_address` верхнего уровня, то есть
  кошельку заявки тейкера. «Сделки аккаунта» — это сделки владельца
  API-ключа, а под одним ключом могут торговать несколько funder-кошельков.
  `FillMapper` в TAKER-ветке адрес не смотрит, поэтому адаптер сверяет его с
  кошельком аккаунта сам: чужой — `Err`, а не исполнение аккаунта.
- **Тот же `Fill`, что у приватного WS.** Два P0 legacy
  (`mapUserFillsToVenueTrades.ts`): REST принимал чужие maker-заявки за свои
  и давал другой `FillId`, чем WS, — исполнение применялось дважды. Правило
  `FillId` (`FillMapper.allFromPolymarketTradeEvent`):

  ```text
  TAKER                          FillId = tradeId
  MAKER, одна наша заявка        FillId = tradeId
  MAKER, несколько наших заявок  FillId = `${tradeId}:${orderId}`
  ```

  `FillId` одной заявки зависит от того, **сколько наших** заявок в записи,
  поэтому REST и WS обязаны видеть один и тот же набор `maker_orders`.
  Self-match (мы и тейкер, и мейкер) этим правилом не представим.
- **`FillMapper` умеет только WS-форму** (snake_case). REST `ClobTrade`
  официального SDK — camelCase (`makerOrders`, `matchedAt` в ISO, статус с
  префиксом `TRADE_STATUS_`). Legacy подгонял REST под WS переименованием
  полей. Для Polymarket-адаптера правило `FillId` и владения нужно
  **переиспользовать**, а не писать второй независимый REST-маппер.

### Статус сделки: не терять и не угадывать

| путь legacy | применял | откладывал | `FAILED` |
| --- | --- | --- | --- |
| живой WS | `MATCHED` сразу; `CONFIRMED` — если `MATCHED` пропущен | `MINED`, `RETRYING` | откат через `reverseFill` |
| REST-восстановление | `MATCHED` + `CONFIRMED` | `MINED`, `RETRYING`, без статуса | отдельная ветка |
| settlement заявок | только `CONFIRMED` | всё остальное | отдельная ветка |

- Токены cross-outcome MINT-исполнения CLOB не даёт продать, пока сделка не
  `CONFIRMED` (`MINED` недостаточно).
- `FAILED` после локального применения legacy **не откатывал**
  автоматически: `VENUE_FILL_FAILED_AFTER_LOCAL_APPLIED` + issue
  рассинхрона. В новой модели текущее состояние площадки побеждает: откат,
  перестроение или коррекция — решение state matcher-а, а граница лишь несёт
  факт `FAILED` без потери.
- `FillMapper` превращает незнакомый или префиксный статус в `undefined`, а
  `apps/pnl` сохраняет сделки с пустым статусом. В новой границе статус
  **обязателен**: такая запись — `Err`.
- SDK знает статус `TRADE_STATUS_MATCHED_NOT_BROADCASTED`, которого нет в
  canonical `TradeStatus`. Пока он не решён явно — `Err` (fail closed).

### Балансы: базовые единицы, без `parseFloat`

- Collateral — `balance-allowance` с `asset_type = COLLATERAL`, токен —
  `asset_type = CONDITIONAL` + `token_id`. Оба в базовых единицах 1e6. Legacy
  делил через `parseFloat` и на `NaN` возвращал **ноль** с предупреждением —
  в новой границе `Err`, а перевод точный, без `number`.
- Официальный SDK `fetchBalanceAllowance({ assetType, tokenId? })` отдаёт
  `{ balance, allowances }` (карта по адресам), а не одиночный `allowance`,
  как ожидал legacy.
- Legacy-провайдер на невалидный `tokenId` возвращал нулевой баланс. Для
  `assetBalances` «площадка не знает актив» и «аккаунт держит 0» — разные
  ответы; первое — `Err`, второе — явная запись с нулём.

### Фактический баланс токена расходится с event-sourced портфелем

Именно поэтому текущее состояние площадки побеждает историю событий, а
`assetBalances` — текущая правда об инвентаре. Наблюдавшиеся случаи:

- CLOB: `balance: 9557200, order amount: 9560000` — портфель 9.56, on-chain
  9.5572 (округление MINT/MERGE, меньший частичный fill, зазор между WS и
  расчётом), см. `sell-balance-protection.md`;
- «фантомная позиция»: cross-outcome MINT-исполнение тейкера дошло до
  `MINED`, заявку отменили, MINT всё равно завершился — токены есть в
  портфеле, но не в CLOB-балансе, продать их нельзя. Поэтому необновлённый
  CLOB-баланс **не** годится как фактическое владение (см. «CLOB-баланс —
  кэш»);
- legacy `BalancePolicy` не учитывал открытые SELL — двойная продажа. Отсюда
  правило: venue holding = `available + reserved`, а не `available`.

Legacy-рантайм API позиций не использовал вовсе: единственным источником о
токене был адресный CLOB `CONDITIONAL`-баланс — тот самый, у которого
известен фантомный случай.

## Один факт исполнения: приватный WS ↔ REST

### Проблема

`FillId` у приватного WS и REST уже общий, но неизменяемый факт исполнения
(`findFillFactDifference`) включает ещё `timestamp` и `fee`. До этого шага
они расходились у одного и того же исполнения:

```text
           Fill.timestamp                 Fill.fee TAKER
WS   было  timestamp СООБЩЕНИЯ            fee_rate_bps > 0 → ставка 0.07
REST было  matchedAt (время исполнения)   ставка рынка от резолвера
```

WS-сообщение приходит позже исполнения (повторная доставка, смена статуса
`MATCHED → CONFIRMED`), а `fee_rate_bps` заполнен случайно (у REST
`feeRateBps` всегда `"0"`). Итог — один `FillId`, но разный факт: matcher
увидел бы конфликт неизменяемого факта там, где исполнение одно.

### Решение

Факт зависит от времени исполнения на площадке и политики комиссии рынка, а
не от времени доставки и не от случайно заполненного поля vendor-payload:

```text
           Fill.timestamp                     Fill.fee TAKER
WS + REST  время исполнения площадки:         ставка рынка от одного
           match_time → legacy matchtime      PolymarketTakerFeeRateResolver
           (приватный WS без обоих —          (@polymarket/fill)
            отказ, не timestamp)
```

Официальная схема user-channel Polymarket принимает ОБА vendor-поля времени
исполнения — `match_time` и legacy `matchtime`; SDK нормализует их как
`matchedAt = match_time ?? matchtime`. Реальное WS-событие может нести
`matchtime = T`, `timestamp = T + 30 с` и не нести `match_time` вовсе: если
разбор знает только `match_time`, он возьмёт время сообщения — тот же
`FillId`, что у REST (`matchedAt = T`), другой факт.

```mermaid
flowchart LR
    WS["private WS: match_time или matchtime T, timestamp T+30s, fee_rate_bps 0"] --> H[FillEventHandler._mapFills]
    REST["REST ClobTrade: matchedAt T, feeRateBps 0"] --> C["polymarketClobTradeToFillMapperInput: matchedAt → match_time"]
    H -->|"raw.market (TAKER)"| R[PolymarketTakerFeeRateResolver]
    C -->|"conditionId (TAKER)"| R
    R -->|takerFeeRate| FM[FillMapper.allFromPolymarketTradeEvent]
    H --> FM
    C --> FM
    FM --> F["один canonical Fill: timestamp = T, fee = size × rate × p × (1 − p)"]
```

### Шаги

1. **Время.** `FillMapper` (`parsePolymarketExecutionTime`) берёт
   `match_time`, если поле есть; иначе legacy `matchtime`; иначе — только в
   generic-маппере, ради обратной совместимости — `timestamp`. Первое
   присутствующее поле времени исполнения — authoritative попытка: его
   невалидное значение — отказ, без отката на следующее поле. Значение
   `< 1e12` — секунды, иначе миллисекунды, для всех полей одинаково; часов
   (`Date.now()`) нет.
2. **REST-форма.** `matchedAt` (ISO) уходит в `FillMapper` под именем
   `match_time` (мс) — смысл поля, а не маска под время сообщения;
   `timestamp` у REST-формы не выдумывается.
3. **Ставка.** Порт `PolymarketTakerFeeRateResolver` объявлен в
   `@polymarket/fill` (Application не импортирует Infrastructure);
   реализация `PolymarketStaticTakerFeeRateResolver` — в `polymarket-v2`,
   тип re-экспортирован из `@polymarket/polymarket-v2/account`.
4. **Приватный WS.** `FillEventHandler` получает резолвер ОБЯЗАТЕЛЬНОЙ
   зависимостью; MATCHED и CONFIRMED-fallback разбирают событие одним
   `_mapFills`. Сначала — время исполнения: нет ни `match_time`, ни
   `matchtime` — отказ ДО `FillMapper`, даже при валидном `timestamp`
   (время сообщения — не факт исполнения). TAKER: `raw.market` → `MarketId` →
   ставка → `FillMapper`; MAKER: резолвер не вызывается, комиссия 0. Отказ
   (нет или битое время исполнения, невалидный рынок, отказ резолвера,
   невалидная ставка) — ошибка в лог, `FILL_RECEIVED` не публикуется, в кеш
   ничего не попадает. Ни на `timestamp`, ни на `fee_rate_bps` не
   откатывается.
5. **REST.** `PolymarketAccountVenueStateSource` спрашивает ставку у того же
   порта по `conditionId`; поведение не менялось.
6. **`receivedAt`** у `FILL_RECEIVED` остаётся `clock.now()` — время НАШЕЙ
   обработки. С `Fill.timestamp` (временем исполнения) его не сводят.

Legacy-правило `FillMapper` без опции `takerFeeRate` (`fee_rate_bps > 0` →
`0.07`) не удалено — у него есть другие вызывающие, — но ни один
production-путь исполнения на нём больше не стоит.

### Пример (composition root)

```typescript
import {
  PolymarketAccountVenueStateSource,
  PolymarketStaticTakerFeeRateResolver,
} from '@polymarket/polymarket-v2/account';
import { POLYMARKET_CRYPTO_TAKER_FEE_RATE } from '@polymarket/fill';
import { FillEventHandler } from '@polymarket/handlers';

// ОДИН экземпляр — обоим путям исполнения.
const takerFeeRates = PolymarketStaticTakerFeeRateResolver.create([
  [conditionId, POLYMARKET_CRYPTO_TAKER_FEE_RATE],
]);
if (!takerFeeRates.ok) throw takerFeeRates.error;

const fillEvents = new FillEventHandler(eventBus, metadataGenerator, clock, logger, takerFeeRates.value);
const venueState = PolymarketAccountVenueStateSource.create(config, {
  client,
  balanceReader,
  takerFeeRates: takerFeeRates.value,
});
```

### Приёмочный инвариант

Одно TAKER-исполнение: WS `match_time = T` (или `match_time` нет, а legacy
`matchtime = T`), `timestamp = T + 30 с`, `fee_rate_bps = "0"`; REST
`matchedAt = T`, `feeRateBps = "0"`; общий резолвер `рынок → 0.07`. Тогда
`String(wsFill.id) === String(restFill.id)` и
`findFillFactDifference(wsFill, restFill) === undefined`. То же для MAKER с
`matchtime`. Проверяется двумя звеньями, не нарушая границ пакетов:

| звено | тест |
| --- | --- |
| REST-конвертер + `FillMapper` со ставкой общего настоящего резолвера ↔ WS-событие с той же политикой | `polymarket-v2/__tests__/polymarketAccountMapping.test.ts` (`ACCEPTANCE`) |
| `FillEventHandler` публикует ровно `FillMapper`-факт со ставкой резолвера; REST-форма той же сделки даёт тот же факт | `handlers/__tests__/FillEventHandler.test.ts` (`acceptance (WS-звено)`) |

## Открытые вопросы для Polymarket-адаптера

| вопрос | почему важен |
| --- | --- |
| порядок страниц `listAccountTrades`: есть ли безопасный newest-first хвост | пока выбраны полные запросы по рынкам scope |
| полнота `listAccountTrades({ market })` без `makerAddress` для TAKER и MAKER | неполный `recentFills` = невидимые исполнения |
| `updateBalanceAllowance(CONDITIONAL)` для токена, которого площадка не знает: ноль или ошибка | «не знает актив» обязано стать `Err`, а не нулём |
| закрывает ли `updateBalanceAllowance` фантомный MINT-случай, или нужна on-chain кросс-проверка `balanceOf` | иначе настоящие токены сведутся к нулю по кэшу |
| регистр и форма статусов заявки (`LIVE` vs `live` vs префикс), смысл `INVALID` | сейчас принимается только задокументированный верхний регистр, `INVALID` — `Err` |
| `MATCHED_NOT_BROADCASTED` → какой `TradeStatus` и нужен ли он | сейчас fail closed |
| присылает ли WS user-channel `match_time` или `matchtime` у каждого trade-события | без обоих `FillEventHandler` отвергает событие (fail closed), исполнение увидит только REST-сверка |
| свежесть после `updateBalanceAllowance`, момент изменения баланса (MINED или CONFIRMED), окно сделок в полёте | правило matcher-а; см. `docs/guides/polymarket-clob-balance-semantics.md` |

Блокеры перед matcher-ом, который мутирует `Portfolio`:

```text
CLOSED  ✓ REST/WS FillId
        ✓ REST/WS execution timestamp
        ✓ REST/WS taker fee source policy
        ✓ pUSD vs canonical collateral representation
        ✓ CLOB balance semantics: полное владение, без двойного учёта
DECIDED   CLOB API — первичный источник; on-chain проверки нет
OPEN    - live vendor status/API verification
        - окно сделок в полёте (MATCHED → MINED) — правило matcher-а
```

Закрыто при реализации адаптера:

- collateral Polymarket CLOB V2 — **pUSD**, отдельная canonical валюта
  (подтверждено SDK, официальной страницей контрактов и самим контрактом:
  `symbol() = "pUSD"`, `decimals() = 6`). Collateral-баланс, расчёт и
  комиссия исполнений — в pUSD из одного объявления
  `POLYMARKET_COLLATERAL_CURRENCY`/`POLYMARKET_COLLATERAL_ASSET_ID`
  (`@polymarket/fill`); курса pUSD ↔ USDC нет — см.
  `docs/guides/polymarket-collateral-currency.md`;

- «не найдено» у `fetchOrder` — задокументированный CLOB `404`
  (`{"error": "Order not found"}`), в SDK — `RequestRejectedError` со
  `status: 404` → `Ok(undefined)`; всё остальное — `Err`;
- статусы заявки CLOB задокументированы: `LIVE`, `MATCHED`, `CANCELED`,
  `CANCELED_MARKET_RESOLVED`, `INVALID`; размеры заявок — уже в shares;
- правило `FillMapper` для camelCase `ClobTrade` — переименование полей в
  WS-форму, тот же `FillMapper` (P0-тест REST ↔ WS);
- в SDK 0.6.0 поле токена — `tokenId` (а не `assetId`), а
  `updateBalanceAllowance` — action-функция `@polymarket/client/actions`, а не
  метод экземпляра клиента;
- комиссия исполнения: `feeRateBps` в REST приходит `"0"`, а `fee_rate_bps`
  WS заполнен случайно, поэтому приватный WS и REST получают ставку
  TAKER-исполнения через один контракт `PolymarketTakerFeeRateResolver`
  (`@polymarket/fill`) по рынку, а `FillMapper` принимает её опцией
  `takerFeeRate` (см. «Один факт исполнения»);
- время исполнения: canonical время приватного WS — `match_time` → legacy
  `matchtime` (официальная схема user-channel принимает оба); generic
  `FillMapper` без обоих откатывается на `timestamp`, production
  `FillEventHandler` — нет, событие отвергается; REST передаёт `matchedAt` как
  `match_time`;
- привязка адаптера к аккаунту проверяется при создании, по доверенной
  идентичности зависимостей: `client.account.wallet` (SDK
  `AccountIdentity.wallet`) = `balanceReader.boundWallet` = `makerAddress`,
  `accountId` = `wallet:<этот кошелёк>`. Иначе — отказ: исполнения получают
  настроенный `accountId` по построению, и позже расхождение не видно;
- `PolymarketClobRefreshedBalanceReader` — refreshed CLOB balance reader, а
  не проверенная on-chain истина; по решению «CLOB — первичный источник»
  этого достаточно. Порт reader-а позволяет позже обернуть его
  верификатором без изменений источника состояния;
- `balance` — полное владение адреса, включая то, что под открытыми
  заявками; `allowances` — разрешения, не владение; заявки `/data/orders`
  и сделки `/data/trades` ограничены API-ключом, поэтому каждая заявка
  проверяется на `maker_address` = кошелёк аккаунта, TAKER-сделка — на
  `maker_address` заявки тейкера, а MAKER-сделка — на нашу запись в
  `maker_orders[]` (см. `docs/guides/polymarket-clob-balance-semantics.md`).

## Связанное

- `packages/application/account-reconciliation/README.md` — граница, scope,
  примеры, будущий порядок коррекции, текущая сверка.
- `apps/pnl/src/core/ActivityFetcher.ts`, `apps/pnl/src/core/TradesFetcher.ts`
  — справочник по SDK, не зависимость.
- `docs/guides/polymarket-venue-lessons.md` — ошибка маппинга ≠ «чужая
  запись», семантика эндпоинтов.
- `docs/guides/sell-balance-protection.md` — расхождение баланса токена с
  портфелем.
- `docs/guides/polymarket-fee-settlement.md` — комиссия тейкера.
