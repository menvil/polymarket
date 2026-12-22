# Account Hot State

Приватное состояние торгового аккаунта. Строится из canonical
`TRADING_ACCOUNT_*` событий и ничего не знает об источниках.

```text
canonical Portfolio / Order / Fill
    ↓
TRADING_ACCOUNT_*
    ↓
IEventBus → AccountStateProjector → AccountHotState
                                      └── AccountRuntimeState
                                            ├── portfolio  деньги + позиции + резервации
                                            ├── orders     наши заявки
                                            └── fills      наши исполнения
```

## Почему приватное состояние отдельно от рыночного

### Проблема

Соблазн один: «состояние торговли» — это же одно состояние. Один объект, в
котором лежит и стакан, и наш баланс, и наши заявки. Читать удобнее, писать
проще.

Проблема в том, что это **факты разной природы**, с разными источниками,
разными гарантиями и разной ценой ошибки.

| | рыночное состояние | приватное состояние |
| --- | --- | --- |
| источник | публичные фиды, доступные всем | приватный канал одного аккаунта |
| частота | десятки тысяч обновлений в минуту | единицы в минуту |
| незнакомый объект | норма — игнорируем | нарушение — отказ |
| цена молчания | стратегия видит устаревшую цену | заявка на несуществующие деньги |

Строка «незнакомый объект» — самая важная. Рыночный проектор **обязан** молча
игнорировать market-data по непринятому рынку: `IEventBus` общий, и на нём
живут данные коллектора и других владельцев. Приватный проектор обязан
поступать ровно **наоборот**: событие по неизвестному аккаунту означает
нарушение инварианта, потому что приватные события публикует сам рантайм.

Слить их в один объект — значит выбрать одно правило для двух
взаимоисключающих требований.

### Решение

Два независимых read-model на одной шине:

```text
IEventBus
├── TradingStateProjector  → TradingHotState   факты о РЫНКЕ
└── AccountStateProjector  → AccountHotState   факты о НАС
```

Это законно именно потому, что они обрабатывают **разные типы событий** и не
зависят от side-effect'ов друг друга. Обработчики одного события в `IEventBus`
выполняются параллельно, поэтому архитектура вида «обработчик B рассчитывает,
что обработчик A уже закончил» была бы гонкой. Ни один обработчик здесь такой
связи не имеет.

Согласованный снимок из обоих позже соберёт `TradingContextBuilder` — read-only
потребитель, а не третий писатель.

## Единственный писатель

```text
canonical account commit event
    ↓
ОДНА существующая IEventBus
    ↓
AccountStateProjector
    ↓
AccountHotState
```

Чего в пакете нет и не будет:

```text
Execution → state.orders.set(...)      ✗ публичных мутаций нет
Reconciler → state.portfolio = ...     ✗ писатель один
WS handler → state.fills.push(...)     ✗ третьей шины нет
```

Mutable-классы (`AccountHotState`, `AccountRuntimeState`) из пакета **не
экспортируются**. Иначе правило «один писатель» осталось бы комментарием: любой
потребитель мог бы вызвать `applyFill()` без единого приведения типов.

## Проектор не выполняет бизнес-логику исполнения

Это принципиально, а не стилистически.

Чего проектор **не делает**:

```text
не считает экономику исполнения      не резервирует баланс
не освобождает резервации            не применяет BUY/SELL-учёт
не гоняет FIFO                       не выводит лоты позиции
не решает переходы заявки            не решает коррекцию сверки
```

Всё это происходит **до** canonical commit-события:

```text
будущий Execution / приватный процессор
    ↓
domain operation                     ← здесь считается экономика
    ↓
post-commit Order / Portfolio / Fill  ← итог, immutable
    ↓
TRADING_ACCOUNT_*
    ↓
AccountStateProjector                ← только материализация
```

Причина простая: экономика уже реализована в домене. Вторая реализация рядом с
первой неизбежно с ней разойдётся, и разойдётся молча — состояние покажет один
баланс, домен посчитает другой.

## Portfolio — единственный источник истины

`AccountRuntimeState` **не** имеет параллельных полей:

```text
✗ balance            ✗ positions: Map
✗ availableBalance   ✗ tokenBalances: Map
✗ reservedBalance
```

Вместо этого:

```typescript
interface AccountRuntimeStateView {
  readonly portfolio: Portfolio;
  getPosition(instrumentId: InstrumentId): IPosition | undefined; // читает portfolio.positions
}
```

`Portfolio` уже содержит `balance`, `positions` и `tokenBalances`, и они
связаны его инвариантами. Скопировать их в состояние аккаунта значило бы взять
на себя обязанность держать копию синхронной — обязанность, которую невозможно
выполнить, если портфель приходит целиком в каждом событии.

`getPosition()` — удобный доступ, а не второй источник: он буквально
делегирует в `portfolio.getPosition()`, и тест проверяет **идентичность
экземпляра**, а не совпадение значений.

## Записи: canonical сущность + время рантайма

Ни `Order`, ни `Fill` не копируются в DTO. Обе сущности уже canonical,
immutable и провалидированы. Запись добавляет только то, чего у сущности быть
не может.

```typescript
interface AccountOrderRecord {
  readonly order: Order;
  readonly updatedAt: Timestamp;   // metadata.createdAt последнего commit'а
}

interface AccountFillRecord {
  readonly fill: Fill;             // canonical факт, immutable
  readonly status: 'APPLIED' | 'CONFIRMED' | 'REVERTED';   // ось: что сделали МЫ
  readonly venueStatus?: TradeStatus;                      // ось: что говорит ПЛОЩАДКА
  readonly appliedAt: Timestamp;
  readonly appliedVersion: number;      // версия мутации, впервые применившей экономику
  readonly confirmedAt?: Timestamp;
  readonly revertedAt?: Timestamp;
  readonly venueStatusAt?: Timestamp;
  readonly revertReason?: string;
  readonly positionBefore?: Position;   // FIFO-провенанс: позиция до FILL_APPLIED
}
```

`positionBefore` записывает само состояние при принятии
`TRADING_ACCOUNT_FILL_APPLIED` — позицию инструмента из текущего портфеля до
мутации. Это собственное состояние, а не расчёт: экономику проектор
по-прежнему не считает. Нужна она для точного отката: SELL закрыл FIFO-лоты,
и из позиции ПОСЛЕ продажи полностью закрытых лотов уже не видно.
`Portfolio.revertFill` принимает эту позицию и сам доказывает повтором, что
исполнение из неё получается. Исполнения, впервые принятые сверкой, сразу
финальны, и провенанс им не нужен.

`appliedVersion` — версия аккаунта, которую произвела мутация, впервые
внёсшая экономику исполнения в портфель. Это достоверный порядок локального
применения: каждая принятая мутация увеличивает версию ровно на единицу, а
живое `FILL_APPLIED` несёт одно исполнение, поэтому у записей `APPLIED`
версии различны. Порядок элементов `fills()` и снимка контрактом не
является — несколько откатов сверка упорядочивает по `appliedVersion`.
Ни `fill.timestamp` (время площадки), ни `appliedAt` (время события
producer-а) этот порядок не задают. Новые исполнения коррекции получают
версию этой коррекции. Переходы статуса значение не меняют.

Два вида времени различаются и не взаимозаменяемы:

```text
fill.timestamp                    КОГДА исполнение произошло на площадке
appliedAt/confirmedAt/revertedAt  КОГДА рантайм принял соответствующее событие
```

Времена переходов берутся **только** из `event.metadata.createdAt` — не из
часов, не из `order.timestamp`, не из `fill.timestamp`. Часов у состояния нет
вовсе: повтор той же ленты событий обязан давать то же состояние, иначе replay
перестал бы совпадать с торговлей.

### `Order` в состоянии immutable полностью

У `Order` нет скрытого изменяемого состояния: внутренний буфер драфтов
доменных событий (`pullEvents()`) удалён, все переходы возвращают новый
экземпляр. Producer кладёт заявку в `TRADING_ACCOUNT_ORDER_COMMITTED` как
есть, а заявку, полученную из проекции, можно отдавать дальше без копирования.

### `marketId` у заявки

Его нет. `Order` не содержит `marketId`, и добавлять поле без canonical
producer'а значило бы придумать источник истины. Рынок заявки определяется
позже, при сборке торгового контекста:

```text
venueId + assetIdToInstrumentId(order.asset) + владение инструментом в TradingHotState
```

У `Fill` `marketId` есть — он приходит из canonical факта исполнения.

## Две оси у исполнения

### Проблема

Соблазн — один статус на исполнение. Он не работает, потому что площадка и наш
рантайм утверждают РАЗНОЕ, и одно не выводится из другого.

```text
status       APPLIED → CONFIRMED | REVERTED   что сделали МЫ с деньгами
venueStatus  MATCHED → MINED → CONFIRMED      что говорит ПЛОЩАДКА
                    ↘ RETRYING ↘ FAILED       canonical TradeStatus
```

`MATCHED` — исполнение сматчил матчер Polymarket, off-chain. `MINED` —
расчётная транзакция включена в блок Polygon. **Это утверждения о разных
системах**, и разница между ними — реальная разница в риске отката, а не
оформление. Схлопнув их в «применено», мы теряем ровно тот сигнал, ради
которого площадка их и различает.

В обратную сторону симметрии тоже нет: `REVERTED` — наше действие, и венного
двойника у него может не быть вовсе. Сверка (#98) откатит исполнение, которого
на площадке не оказалось, и никакого `FAILED` за таким откатом не стоит.

### Отображение

```text
venue        →  наша ось          событие
MATCHED         APPLIED           FILL_APPLIED + VENUE_STATUS_OBSERVED
MINED           (не меняется)     VENUE_STATUS_OBSERVED
CONFIRMED       CONFIRMED         FILL_CONFIRMED + VENUE_STATUS_OBSERVED
RETRYING        (не меняется)     VENUE_STATUS_OBSERVED
FAILED          REVERTED          FILL_REVERTED + VENUE_STATUS_OBSERVED
FAILED          REVERTED          RECONCILED.revertedFills (откат по сверке)
```

`MINED` и `RETRYING` не меняют ни портфель, ни заявку — экономических
двойников у них нет. Без отдельного события они бы просто терялись; это и есть
причина, по которой `TRADING_ACCOUNT_FILL_VENUE_STATUS_OBSERVED` существует.

Экономические события venue-ось **не трогают**: смешав их, мы получили бы то
самое схлопывание, ради предотвращения которого оси разделены. Producer,
наблюдающий `MATCHED`, публикует два события — это два разных факта.

### Почему `TradeStatus`, а не свой enum

`TradeStatus` уже существует в `@polymarket/fill` как канонический контракт
on-chain статуса Polymarket, а `ExecutionMetadata.tradeStatus` — его штатный
носитель. Там же, в домене, живёт и политика наблюдений
(`classifyTradeStatusObservation`).

Завести рядом свой набор тех же пяти строк было бы дублированием: второй набор
уже есть — `VenueTradeStatus` в `@polymarket/ports`, и это расхождение
существует до нас.

Был и третий — `venueTradeStatusPolicy` с профилями `recovery`/`settlement` в
старом `@polymarket/use-cases`; он уехал вместе с контуром в
`legacy-bot/trading-contour-reference/`. Профили как идея могут вернуться, но
поверх доменной политики, а не рядом с ней.

### Порядок доставки ≠ порядок на площадке

Площадка назад не ходит. Но сообщения приходят не по порядку, и смешивать эти
две вещи нельзя:

```text
current == incoming              повтор                        no-op
терминальный → нетерминальный    запоздавшее старое сообщение  no-op
CONFIRMED ↔ FAILED               два исхода одной сделки       Err
нетерминальный → любой           принять
```

Само правило живёт **не здесь**, а в `@polymarket/fill`:

```typescript
classifyTradeStatusObservation(current, incoming);
// → 'ACCEPT' | 'DUPLICATE' | 'STALE' | 'CONFLICT'
```

Оно выводится целиком из контракта `TradeStatus` — какие статусы финальны и
куда площадка из них ходит — и не зависит ни от наблюдателя, ни от того, где
хранится результат. Держать его рядом с состоянием аккаунта значило бы
повторить в каждом следующем потребителе.

Здесь остаётся ровно то, чего домен знать не может: **чем обернуть** каждый
исход в этом состоянии — `Ok(undefined)`, `Err` или запись. Функция ничего не
решает за вызывающего: не бросает, не логирует и не знает, что `CONFLICT`
станет `AccountFillTerminalVenueStatusConflictError`.

Аргумент `current` НЕ принимает `undefined` намеренно. Отсутствие наблюдений —
не вопрос политики: первое наблюдение принимается всегда. Будь аргумент
необязательным, вызывающему пришлось бы приводить тип в ветке `CONFLICT` —
компилятор не проносит сужение через вызов, — а приведение типа в денежном
пути проверить нечем.

Реальный случай:

```text
площадка:   MATCHED → MINED → CONFIRMED
доставка:   MATCHED → CONFIRMED → MINED
                                  ↑ старое наблюдение доехало последним
```

`MINED` здесь не означает, что сделка перестала быть подтверждённой. Отвергать
его **нельзя**: подписки проектора `critical`, и одно запоздавшее сообщение
превращалось бы в аварийный отказ торгового контура из-за нормальной сетевой
перестановки.

Терминальные статусы поглощающие — записанный `CONFIRMED`/`FAILED` больше не
затирается. А вот два РАЗНЫХ терминальных исхода у одной сделки задержкой не
объясняются:

```text
CONFIRMED  «finality достигнута, транзакция успешна»
FAILED     «окончательно упала, повторов не будет»
```

Одна сделка не может быть и тем, и другим — это единственный настоящий
конфликт venue-оси.

Тот же контракт подтверждает и запрет `CONFIRMED → REVERTED` на нашей оси: он
вводился из общего принципа, а оказался подкреплён документацией площадки.

## Идентичность аккаунта

```text
Map<VenueId, Map<accountIdToString(AccountId), AccountRuntimeState>>
```

Два решения, оба существенные.

**Ключ — canonical строка, а не объект.** `AccountId` — обычный объект, а `Map`
ключуется по ссылке. Два эквивалентных `AccountId`, собранных в разных местах
(один разобран из снапшота, другой построен фабрикой), — разные JS-объекты, и
состояние увидело бы два аккаунта там, где есть один. Свой `JSON.stringify`
тоже не годится: ключ зависел бы от порядка полей.

**Вложенные `Map`, а не составная строка** `"POLYMARKET:wallet:0x…"`. Строка
теряет типы и делает совпадение идентификаторов неотличимым от опечатки. То же
решение принято в `TradingHotState` для пары `venueId + marketId`.

### Venue-bound AccountId

`AccountId` содержит площадку не всегда:

```text
VENUE       venue задан явно        → обязан совпасть с payload
SUBACCOUNT  venue = venue корня     → обязан совпасть, если корень VENUE
WALLET      venue не задан вовсе    → проверять нечего, это НЕ ошибка
```

Один и тот же кошелёк торгует на нескольких площадках, поэтому отсутствие
встроенной площадки у WALLET-аккаунта — норма. Venue namespace ему задаёт
payload.

### Валюта денег аккаунта (`balanceCurrency`)

У аккаунта один денежный collateral. Его валюту задаёт портфель
инициализации (`pUSD` у Polymarket CLOB V2, `USDC` у прежних путей), и
дальше она не меняется:

```text
событие с портфелем (заявка, исполнение, сверка)  balance.currency == валюта аккаунта
событие исполнения                                fill.settlementAssetId == CURRENCY:<валюта портфеля>
каждое исполнение сверки                          fill.settlementAssetId == CURRENCY:<валюта портфеля коррекции>
```

Иначе — `AccountPortfolioIdentityMismatchError` с полем `balanceCurrency`
(`expected` — чего требует аккаунт или исполнение, `actual` — валюта портфеля
события), до любой мутации. Почему здесь, а не только в `Portfolio`:

- состояние экономику не считает, но ХРАНИТ пару «исполнение + портфель»;
  пара USDC-исполнение + pUSD-портфель не может быть результатом
  `Portfolio.applyFill` (тот её отвергает) — значит, это дефект producer'а;
- курса pUSD ↔ USDC нет, поэтому портфель другой валюты — не обновление, а
  другой счёт. Сверка исправляет суммы, но не валюту: смена collateral
  аккаунта не проходит молча, скрытых миграций нет.
- сверка — второй вход в `CONFIRMED`, минуя `Portfolio.applyFill`. Поэтому
  `prepareReconciledFills` проверяет валюту каждого исполнения тем же
  `validateFillSettlementCurrency`, что и live-путь, и до различения
  «новое / известное»: иначе pUSD-портфель коррекции с USDC-исполнением
  прошёл бы проверку портфеля, а исполнение вошло бы как `CONFIRMED`.

```typescript
const error = await publishErr(bus, events.fillApplied({ fill: usdcFill, portfolio: pusdPortfolio }));
// AccountPortfolioIdentityMismatchError { field: 'balanceCurrency', expected: 'USDC', actual: 'pUSD' }
```

## Validation-first, mutation-second

Жёсткий инвариант каждого обработчика:

```text
1. resolve       найти аккаунт
2. validate      проверить ВСЁ
3. calculate     вычислить предполагаемые изменения
4. mutate        и только теперь записать
```

Отвергнутое событие не оставляет за собой ничего:

```text
portfolio unchanged     account version unchanged
orders unchanged        global version unchanged
fills unchanged         lastMutationAt unchanged
```

Реализовано через `PendingMutation`: между «проверить» и «записать» не остаётся
ни одной операции, способной отказать. Метод `AccountRuntimeState.commit()` —
единственное место мутации, и внутри него отказать нечему.

Этот класс дефекта уже ловился в проекте (отвергнутая сделка мутировала
рыночное состояние), поэтому тест атомарности снимает **полный** отпечаток
состояния — портфель, заявки, исполнения, ответы всех навигационных
представлений, обе версии и `lastMutationAt` — и сверяет его после каждого
невалидного события.

## Идемпотентность: три случая, а не два

```text
новый факт / законное обновление   apply, version += 1
точный дубликат                    Ok/no-op, версии не меняются
та же identity, другой факт        Err, версии не меняются
```

### Почему дубликат нельзя применять

Событие доставляется повторно — это нормально. Но повторно доставленное
событие несёт снимки **того момента, когда оно было создано**:

```text
t1  ORDER_COMMITTED   order OPEN,  portfolio available=9350 reserved=650  ← применено
t2  FILL_APPLIED      fill,        portfolio available=9350 reserved=390  ← применено
t3  ORDER_COMMITTED   order OPEN,  portfolio available=9350 reserved=650  ← ДУБЛИКАТ t1
```

Применить событие из `t3` — значит вернуть в `reserved` 650 вместо 390, то есть
откатить состояние на шаг назад по деньгам, которые уже частично исполнены.

Поэтому дубликат распознаётся **до** мутации и не трогает ни портфель, ни
заявку, ни версии, ни `lastMutationAt`.

### Как распознаётся дубликат

**Заявка.** У неё есть изменяемая часть, поэтому сравнений два:

```text
identity  id, accountId, asset, side, price, size, timestamp, strategyId
state     + status, filledSize, averagePrice, fillIds, reason
```

```text
identity различается             → Err (конфликт)
identity совпала, state — нет    → законное обновление, применить
совпало всё                      → дубликат, no-op
```

**Исполнение.** Изменяемой части нет — `Fill` целиком неизменяем:

```text
id, orderId, accountId, venueId, marketId, tokenId,
settlementAssetId, price, size, side, timestamp, fee
```

```text
всё совпало       → дубликат, no-op
что-то различно   → Err (конфликт)
```

Третьего случая быть не может: цена или размер исполнения не «уточняются».

### Почему не `JSON.stringify` и не сравнение по ссылке

`Order` и `Fill` пересобираются на каждом входе (из WS-наблюдения, из
REST-сверки, из архива), поэтому по ссылке равными два экземпляра одного факта
не бывают.

`JSON.stringify` даёт и ложные расхождения, и ложные совпадения: он зависит от
внутреннего представления `Decimal` внутри `OutcomePrice`/`Quantity`/`Fee` и от
порядка полей размеченного объединения `AssetId`.

Поэтому каждое поле сравнивается своим canonical-равенством:

| поле | сравнение |
| --- | --- |
| `accountId` | `accountIdEquals` (рекурсивно, с нормализацией адреса) |
| `asset` / `tokenId` | `AssetIdHelpers.equals` |
| `price` / `size` | `OutcomePrice.equals` / `Quantity.equals` (Decimal, не number) |
| `fee` | `Fee.equals` — и актив, и величина |
| `timestamp` | `Timestamp.equals` |
| `side` | `SideService.equals` |
| `fillIds` | по порядку: агрегат дописывает их в конец |

## Атомарность

**Commit заявки** — одна мутация:

```text
orders[order.id] = { order, updatedAt }
portfolio = post-commit portfolio
version += 1   (аккаунт и глобально)
```

**Применение исполнения** — тоже одна:

```text
fills[fill.id] = { fill, status: APPLIED, appliedAt,
                   appliedVersion = account.version + 1 (версия этой мутации), positionBefore }
portfolio = post-commit portfolio
если есть order:  orders[order.id] = { order, updatedAt }
version += 1   (аккаунт и глобально)
```

Версия растёт **ровно на единицу** за одну принятую canonical-мутацию, сколько
бы её частей — портфель, заявку, исполнение — она ни затронула: считается
принятое событие, а не число изменённых структур.

Атомарность здесь не абстракция. Разнести заявку и портфель на два события
значило бы допустить окно, в котором состояние видит новую заявку со старым
портфелем, — то есть неправильную свободную сумму ровно в тот момент, когда по
ней принимается следующее решение.

## Версии

```text
AccountHotState.version       принятые мутации по ВСЕМ аккаунтам
AccountRuntimeState.version   принятые мутации ЭТОГО аккаунта
```

```text
account A init    → global 1, A 1
account B init    → global 2, B 1
account A order   → global 3, A 2
account A fill    → global 4, A 3
```

Инициализация — уже первая мутация, поэтому у только что созданного аккаунта
версия равна 1, а не 0. Отвергнутое событие, дубликат и коррекция, ничего не
изменившая, версий не меняют.

Версия аккаунта — ещё и база optimistic concurrency для
`TRADING_ACCOUNT_RECONCILED` (см. ниже).

## Authoritative-коррекция

### Проблема

Живой контур может потерять событие: разрыв приватного потока, рестарт,
ошибка в процессоре. Тогда локальное состояние расходится с площадкой, и
расходится молча. Нужен путь, которым authoritative-снимок источника
исправляет состояние, — не нарушая правила «один писатель» и не откатывая
живые изменения, случившиеся, пока снимок собирался.

### Решение

Коррекция — ещё одно canonical-событие на той же шине:

```text
снимок + AuthoritativeAccountState
        ↓
matchAccountState → planAccountCorrection   (@polymarket/account-reconciliation)
        ↓
TRADING_ACCOUNT_RECONCILED { venueId, accountId, expectedAccountVersion,
                             portfolio, orders, fills, revertedFills }
        ↓
IEventBus → AccountStateProjector → AccountHotState.reconcileAccount()
```

Портфель коррекции план строит доменными операциями поверх локального
снимка — `docs/guides/account-correction-plan.md` в корне репозитория;
публикует его `AccountReconciler`. Переходный `TransitionalAccountReconciler`
публикует то же событие со снимком старого источника
(`IAccountReconciliationSource`).

```mermaid
sequenceDiagram
    participant R as AccountReconciler
    participant S as IAccountVenueStateSource
    participant B as IEventBus
    participant P as AccountStateProjector
    participant H as AccountHotState
    R->>H: captureAccountSnapshot: version = 100
    R->>S: getAccountState(scope)
    Note over H: живое событие → version 101
    S-->>R: состояние площадки
    Note over R: matcher + план → CORRECTION
    R->>B: publishConfirmed(TRADING_ACCOUNT_RECONCILED, expected = 100)
    B->>P: critical
    P->>H: reconcileAccount
    H-->>P: Err(VersionConflict), ноль мутаций
    Note over P: correctionResult(messageId) = REJECTED
    P-->>B: throw
    B-->>R: Err(CriticalHandlerError)
    R->>P: correctionResult(messageId)
    P-->>R: REJECTED(VersionConflict)
    Note over R: свежий проход, expected = 101
```

Применена ли коррекция, сверка решает по исходу проектора
(`AccountStateProjector.correctionResult(messageId)`: `APPLIED` /
`UNCHANGED` / `REJECTED` / нет исхода), а не по ответу шины: шина
подтверждает обработку, а не запись (см. README пакета). Исход первой
обработки окончательный: повторная доставка того же `messageId` не
применяется и исход не перезаписывает.

### Алгоритм `reconcileAccount`

```text
1. аккаунт существует                      иначе AccountNotInitializedError
2. CAS: version === expectedAccountVersion иначе AccountReconciliationVersionConflictError
3. портфель — этого аккаунта на этой площадке и в валюте аккаунта
4. каждая заявка:   владелец, инструмент, неизменяемая идентичность, без повторов
   и не теряет authoritative-границу текущего (AccountPortfolioBaselineMismatchError)
5. каждое исполнение: владелец, площадка, инструмент, валюта расчёта = валюта портфеля,
                      факт, переход, без повторов (подтверждённые → CONFIRMED,
                      revertedFills → REVERTED; один FillId — в одном списке)
        ↓   до этого места НИ ОДНОЙ записи в Map
6. ничего не изменилось → Ok, версии и lastMutationAt не трогаются
7. иначе ОДИН commit(PendingMutation) → account.version += 1, global += 1
```

CAS идёт **до** проверки содержимого: устаревший снимок описывает аккаунт,
которого уже нет, и расхождение в нём может быть просто следствием изменения,
которого он не видел. Конфликт — нормальная гонка (`severity: 'low'`), а не
дефект; ответ на него — свежий проход сверки, а не диагноз снимка.

`PendingMutation` несёт **списки** заявок и исполнений: live-событие кладёт в
них по одной записи, коррекция — сколько угодно. Путь записи один, и
`commit()` в цикле по заявкам коррекции вызвать нельзя по построению —
поэтому портфель, 4 заявки и 15 исполнений дают `version += 1`, а не `+20`.

### Семантика по сущностям

```text
Portfolio  принимается ЦЕЛИКОМ; тот же по samePortfolioState — не меняется
           (из заявок и исполнений НЕ пересчитывается)
Order      нет локально                         → вставить
           та же идентичность и состояние        → no-op   (sameOrderState)
           та же идентичность, другое состояние  → заменить (FSM не повторяется)
           другая неизменяемая идентичность      → Err     (findOrderIdentityDifference)
Fill       нет локально → { CONFIRMED, appliedAt = confirmedAt = event time,
                            appliedVersion = версия этой коррекции }
           APPLIED      → CONFIRMED, appliedAt и appliedVersion исходные
           CONFIRMED    → no-op
           REVERTED     → Err (AccountFillTransitionError REVERTED → CONFIRMED)
           другой факт  → Err (findFillFactDifference)
Revert     APPLIED      → REVERTED, revertedAt = event time, revertReason из коррекции
           REVERTED     → no-op (причина первого отката сохраняется)
           CONFIRMED    → Err (AccountFillTransitionError CONFIRMED → REVERTED)
           нет локально → Err (AccountFillNotFoundError)
```

Экономику отката, как и экономику исполнения, состояние не считает: она уже
внутри портфеля коррекции (`Portfolio.revertFill`).

Заявки и исполнения, которых нет в коррекции, остаются историей: это upsert,
а не replace-history.

Новое исполнение записывается сразу `CONFIRMED`, без искусственного
`APPLIED → CONFIRMED`: его экономика уже внутри authoritative-портфеля, и
симулировать для неё живой жизненный цикл незачем. А `REVERTED` не
«воскрешается»: наш откат уже вернул деньги, и молчаливое восстановление
посчитало бы их дважды.

Коррекция работает только с осью рантайма (`AccountFillStatus`). Venue-ось
(`venueStatus`, `venueStatusAt`) переносится как есть: `TRADING_ACCOUNT_*`
по-прежнему меняют её только наблюдением площадки.

### Граница принятых величин

Коррекция может принять у площадки величину, которую исполнениями не объяснить
(`Portfolio.baseline`: моменты, на которые приняты collateral и количество
инструментов). С этого момента живой контур защищён от двойного учёта:

| событие | правило | отказ |
| --- | --- | --- |
| `FILL_APPLIED` | исполнение позже границы своего инструмента и денег | `AccountFillPrecedesBaselineError` (`APPLY`) |
| `FILL_REVERTED` | то же | `AccountFillPrecedesBaselineError` (`REVERT`) |
| `ORDER_COMMITTED`, `FILL_*` | граница портфеля события та же, что у текущего | `AccountPortfolioBaselineMismatchError` |
| `RECONCILED` | границу можно двигать вперёд, но не назад и не терять | `AccountPortfolioBaselineMismatchError` |

Дубликат уже записанного исполнения остаётся no-op: он проверяется раньше.
Отвергнутое исполнение не записывается и обработанным не считается — его судьбу
решает следующая сверка.

Проверка здесь не повторяет портфель: producer мог посчитать новый портфель от
снимка, сделанного ДО коррекции, и сам портфель об этом не узнал бы.

### Почему не `JSON.stringify`

No-op определяется canonical-равенствами домена: `samePortfolioState`
(`@polymarket/portfolio`, поверх `samePositionState` из
`@polymarket/position`), `sameOrderState`, `findFillFactDifference`.
Бизнес-равенство живёт в домене, а не в проекции и не в пакете сверки.

## Навигация — производные представления

```text
orders / fills          единственный источник истины
     ↓ scan + filter
ordersForInstrument / fillsForInstrument / fillsForOrder
```

```typescript
ordersForInstrument(id)  orders().filter(r => assetIdToInstrumentId(r.order.asset) === id)
fillsForInstrument(id)   fills().filter(r => assetIdToInstrumentId(r.fill.tokenId) === id)
fillsForOrder(orderId)   fills().filter(r => r.fill.orderId === orderId)
```

Порядок — порядок принятия записей состоянием (`Map` сохраняет порядок
вставки). Отдельной сортировки не вводится. Контрактом этот порядок не
является: порядок применения исполнений несёт `appliedVersion` записи.

### Почему хранимых индексов нет

Хранимый индекс — это **mutable derived state**: вторая структура, обязанная
обновляться синхронно с канонической в каждой мутации, переживать откаты и
совпадать после replay. На ожидаемом сейчас масштабе заявок и исполнений — на
порядки меньшем, чем поток публичных обновлений стакана, — линейный проход по
`Map` этой обязанности не стоит.

Что даёт отказ от них:

- источник истины остаётся один — `orders`, `fills`, `portfolio`;
- `commit()` записывает ровно то, что пришло, и ничего не выводит;
- откат и replay не требуют отдельной сверки производных структур;
- исчезает целый класс дефектов «индекс разошёлся с коллекцией».

Конкретного порога производительности мы **не измеряли** и здесь не обещаем.
Решение принято по форме нагрузки, а не по замеру.

### Почему это обратимо

`AccountRuntimeStateView` описывает **результат** навигации, а не способ его
получить:

```typescript
ordersForInstrument(instrumentId: InstrumentId): readonly AccountOrderRecord[];
fillsForInstrument(instrumentId: InstrumentId): readonly AccountFillRecord[];
fillsForOrder(orderId: OrderId): readonly AccountFillRecord[];
```

Если профилирование позже покажет узкое место, внутренний индекс можно завести,
не изменив ни одной сигнатуры и ни одного потребителя.

## `openOrders()`

Живыми считаются:

```text
PENDING            заявка отправлена, резервация уже сделана
OPEN               площадка приняла
PARTIALLY_FILLED   исполнена частично
```

`PENDING` входит **сознательно**: для нашего рантайма это уже незавершённая
экспозиция — деньги или токены под неё зарезервированы, — даже если площадка
ещё не ответила. Терминальные (`FILLED`, `CANCELED`, `REJECTED`, `EXPIRED`)
исключены.

Список задан **явно**, а не выведен как дополнение `TERMINAL_STATUSES`. Сегодня
это в точности дополнение, и тест полноты за этим следит. Но новый
нетерминальный статус, добавленный в `@polymarket/order` завтра, при выводе
через отрицание молча стал бы «открытым»; здесь он сломает тест полноты и
потребует осознанного решения.

## Market-centric read model

### Проблема

Будущим `TradingContext`, `Strategy` и `Risk` нужно приватное состояние
аккаунта **по рынку**: позиция и токены каждого исхода, заявки и исполнения
по ним. Хранится же оно нормализованно — по инструменту и идентификатору:

```text
AccountHotState
└── AccountRuntimeState
    ├── Portfolio
    │   ├── Balance
    │   ├── Position[instrumentId]
    │   └── TokenBalance[instrumentId]
    ├── Orders[orderId]
    └── Fills[fillId]
```

Завести рядом хранение по `MarketId` (`ordersByMarket`, `fillsByMarket`,
`positionsByMarket`) значило бы вернуть ровно тот класс дефектов, от которого
отказалась навигация: вторую структуру, обязанную синхронно меняться в каждой
мутации, переживать откаты и совпадать после replay.

### Решение

Производное представление без хранения:

```text
Market
↓
outcomes[0].instrumentId, outcomes[1].instrumentId
↓
выбрать positions / token balances / orders / fills по инструменту
↓
MarketAccountView
```

`buildMarketAccountView(account, market)` — чистая синхронная функция в
`src/marketView.ts`. Связь рынка с состоянием задаёт сам `Market`: исход несёт
canonical `InstrumentId`, и состояние уже адресует им позиции, токены, заявки
(`assetIdToInstrumentId(order.asset)`) и исполнения
(`assetIdToInstrumentId(fill.tokenId)`). Это и есть ответ на «рынок заявки
определяется позже, при сборке торгового контекста» из раздела о `marketId`
у заявки.

### Шаги построения

1. `market.venueId !== account.venueId` → `Err(AccountIdentityMismatchError)`
   с `subject = 'MARKET_VENUE'`; частичного результата нет. Отдельного класса
   ошибки нет: это тот же случай «вторая копия идентичности разошлась с
   первой», что и остальные `subject`.
2. Для каждого исхода по `outcome.instrumentId`:

   ```text
   position         account.getPosition(instrumentId)
   availableTokens  account.portfolio.availableTokens(instrumentId)
   reservedTokens   account.portfolio.reservedTokens(instrumentId)
   realizedPnLComplete  account.portfolio.isRealizedPnLComplete(instrumentId)
   orders           account.ordersForInstrument(instrumentId)
   openOrders       orders ∩ OPEN_ORDER_STATUSES
   fills            account.fillsForInstrument(instrumentId)
   ```

3. Добавить account-wide `balance` (`account.portfolio.balance`), живые заявки
   всего аккаунта (`account.openOrders()`), `accountVersion` и
   `lastMutationAt`.

```mermaid
flowchart LR
    M[Market] -->|"outcomes[i].instrumentId"| B[buildMarketAccountView]
    A[AccountRuntimeStateView] --> B
    B --> V[MarketAccountView]
    A -.->|"portfolio.balance, openOrders()"| V
```

### Почему деньги не делятся по рынкам

Collateral общий: `balance.available` уже уменьшен резервациями под живые BUY
на всех рынках, включая выставленные вручную. Любое «деньги рынка A» было бы
произвольной атрибуцией, а не фактом. Поэтому представление отдаёт общий
`Balance` как есть и рядом — `accountOpenOrders`, чтобы потребитель видел
обязательства вне рынка. Аналитическая атрибуция, если понадобится, — отдельный
производный расчёт.

### Почему `openOrders` исхода — через `OPEN_ORDER_STATUSES`

Тот же canonical-список, что у `account.openOrders()`: `PENDING` входит, потому
что под неё уже зарезервированы деньги или токены (см. раздел `openOrders()`).
Второго списка статусов вручную нет. Терминальные заявки остаются в `orders` —
это история исхода.

### Почему `fills` не фильтруются

Это срез текущего состояния рантайма, а не свежий хвост площадки
(`recentFills` из `@polymarket/account-reconciliation` — другое понятие).
`AccountFillRecord` несёт обе оси — `AccountFillStatus` и `venueStatus`, — и
`REVERTED`/`FAILED` тоже факты, которые потребителю нужно видеть.

### Полнота истории — рядом с позицией

`position.costBasisStatus` говорит, известна ли себестоимость текущего
количества, `realizedPnLComplete` исхода — известен ли его итог целиком.
Второе не выводится из позиции: закрытой позиции уже нет, а неизвестный
результат остался.

### Снимок и версия

Построение синхронно: JavaScript не может выполнить обработчик события
посреди него, поэтому все части описывают одну версию аккаунта. Она записана
в `accountVersion` (вместе с `lastMutationAt`) — по ней будущий
`TradingContext` сохранит provenance и проверит согласованность.

### Пример

```typescript
import { buildMarketAccountView } from '@polymarket/account-state';

const account = projector.state().getAccount(venueId, accountId);
if (account !== undefined) {
  const view = buildMarketAccountView(account, market);
  if (view.ok) {
    const [first, second] = view.value.outcomes;
    first.availableTokens;            // свободные токены первого исхода
    second.openOrders;                // живые заявки второго исхода
    view.value.balance.available();   // общий collateral аккаунта
    view.value.accountVersion;        // версия, на которой построен снимок
  }
}
```

## Что не подключено намеренно

### Старые fill-события

```text
FILL_RECEIVED         исполнение получено и ЕЩЁ должно быть обработано
FILL_CONFIRMED        finality в терминах старого use-case flow
FILL_FAILED           откат считает подписчик
DIRECT_FILL_APPLIED   эффект применён вне обычного flow
```

Все они — **вход** старого контура обработки. Новое
`TRADING_ACCOUNT_FILL_APPLIED` означает противоположное: экономический эффект
**уже** применён, вот итоговый `Portfolio`. Это разные уровни семантики, и
объединять их нельзя. Старые события не удалены и не изменены — у них свои
потребители.

### `ORDER_UPDATE_RECEIVED`

Несёт сырой `VenueOrderUpdate`, `accountId` и `receivedAt` — и **не** несёт ни
итогового `Order`, ни `Portfolio`. Это вход старого flow, а не его итог.

### Переходы заявки отдельно не публикуются

`Order` — immutable-сущность без собственной системы событий, а по `IEventBus`
ходит только canonical `ApplicationEvent`. Изменение заявки попадает в
состояние только через `TRADING_ACCOUNT_ORDER_COMMITTED` — вместе с итоговым
портфелем; заявка без портфеля показала бы обязательство, под которое деньги
ещё не зарезервированы. Будущий command/domain-процессор публикует это событие
после успешного commit'а.

## Что означает `critical: true`

Ровно одно: отказ обработчика возвращается публикующей стороне как `Err` из
`IEventBus.publish()`, а не глотается шиной. Никакой автоматической остановки
торгового рантайма отсюда **не** следует.

Fail-closed живого контура обязан быть решён отдельно и **до** включения
Strategy/Execution. Для приватного состояния цена молчания выше, чем для
рыночного: разошедшийся ответ на вопрос «сколько у нас денег» приводит к
реальным заявкам на несуществующие средства.

## Хранение

На время жизни рантайма. Ни `RollingWindow`, ни `maxAge`, ни `maxCount`, ни
компакции, ни персистентности.

Это сознательное решение, а не недоделка: заявок и исполнений на порядки
меньше, чем публичных обновлений стакана, и политика хранения, угаданная под
несуществующую нагрузку, оказалась бы либо избыточной, либо неверной.
Долговременная история и компакция появятся вместе с персистентностью
исполнения и аккаунта.

## Чего в этом слое нет

```text
reconciliation      IAccountVenueStateSource, AccountReconciler, health —
                    отдельный пакет @polymarket/account-reconciliation; здесь
                    только приём коррекции (CAS + одна мутация)
strategy            TradingContext, DecisionScheduler, Strategy, indicators,
                    features, Decision, RiskModel, TradingRiskGuard, Intent;
                    MarketAccountView — лишь его будущий account-side блок
execution           ExecutionEngine, IOrderExecutionVenue, новый IExchangeClient
```

Каждое — отдельный этап поверх готового состояния.

## Тесты

Все — через **настоящий** `EventBus`, а не прямыми вызовами состояния:
проверяется весь путь `IEventBus → projector → state`, включая
critical-подписки. Фикстуры строятся настоящими domain-конструкторами
(`Order.create`, `Fill.create`, `Portfolio.create`, `Balance.of`,
`SimplePosition`): половина инвариантов опирается на `equals()` реальных value
objects, и структурная заглушка проверяла бы не тот код.

| файл | что покрывает |
| --- | --- |
| `initialization.test.ts` | создание аккаунта, запрет повтора, ключевание по canonical-строке, изоляция площадок, три места идентичности портфеля, venue-bound `AccountId` |
| `orderCommit.test.ts` | атомарный commit, владелец заявки, разрешение инструмента, конфликты идентичности (table-driven), дубликат со stale-портфелем, законная эволюция, навигация по инструменту |
| `fillLifecycle.test.ts` | apply с заявкой и без, связь заявки и исполнения, дубликаты, конфликты факта (table-driven), `CONFIRMED`, `REVERTED`, запрещённые переходы |
| `navigation.test.ts` | навигационные API, `getPosition` из портфеля, семантика и полнота `openOrders`, идемпотентность канонических коллекций |
| `marketView.test.ts` | `buildMarketAccountView`: пустой аккаунт, раскладка по исходам строго через `instrumentId`, терминальные заявки только в `orders`, заявки другого рынка — только в `accountOpenOrders`, полная `AccountFillRecord` (обе оси), `MARKET_VENUE`, метаданные и порядок исходов, только чтение (отпечаток состояния + прокси обращений) |
| `authoritativeBaseline.test.ts` | граница принятых величин: опоздавшие исполнения и откаты, дубликаты, портфель с потерянной или сдвинутой назад границей |
| `versionsAndTime.test.ts` | глобальная и локальная версии, `metadata.createdAt` как единственный источник времени |
| `atomicity.test.ts` | полный отпечаток состояния до и после 13 невалидных событий, `Err` из `publish()`, `stop()`/повторный `start()` |
| `replayDeterminism.test.ts` | одна лента на двух свежих рантаймах даёт эквивалентное состояние |
| `eventIsolation.test.ts` | старые application-события не проецируются; список проецируемых типов — ровно `TRADING_ACCOUNT_*` |
| `venueStatus.test.ts` | вторая ось: доставка `MINED`/`RETRYING`, независимость осей, порядок наблюдений, терминальность, валидация |
| `identityHelpers.test.ts` | `accountKey` — идентичность аккаунта |
| `reconciliationBatch.test.ts` | коррекция: CAS (применение/конфликт/CAS до содержимого), атомарность снимка, одна версия на коррекцию, no-op, неизвестный аккаунт, чужой портфель, повтор записи |
| `reconciliationOrders.test.ts` | коррекция заявок: вставка, no-op, замена состояния, конфликты идентичности (table-driven), чужой владелец, неразрешимый инструмент, история не удаляется |
| `reconciliationFills.test.ts` | коррекция исполнений: новое сразу `CONFIRMED`, `APPLIED → CONFIRMED` с исходным `appliedAt`, no-op, `REVERTED` → `Err`, конфликты факта, venue-ось сохраняется, чужой аккаунт/площадка |
| `collateralCurrency.test.ts` | pUSD-портфель принимается (инициализация, заявка, исполнение), прежний USDC-путь не изменился; `balanceCurrency`: USDC-исполнение у pUSD-портфеля, смена валюты портфеля в исполнении, заявке и сверке → отказ без мутаций; USDC-исполнение внутри pUSD-сверки → отказ, ноль мутаций; pUSD-исполнение сверки → `CONFIRMED` |

Сравнение заявок и исполнений живёт в своих доменных пакетах и там же
тестируется: `@polymarket/order` → `orderIdentity.test.ts`,
`@polymarket/fill` → `fillFactIdentity.test.ts`.

Туда же уехали три правила, которые какое-то время жили здесь:

| правило | теперь в | тест |
| --- | --- | --- |
| `classifyTradeStatusObservation`, `isTerminalTradeStatus` | `@polymarket/fill` | `tradeStatus.test.ts` |
| `OPEN_ORDER_STATUSES` | `@polymarket/order` | `navigation.test.ts` (потребитель) |
| `embeddedVenueId` | `@polymarket/ids` | `core.test.ts` |

Критерий переезда один: правило выводится из контракта самой сущности и не
зависит от того, кто спрашивает. Политика переходов по НАШЕЙ оси
(`classifyFillTransition`) этому критерию не отвечает и осталась здесь —
`AccountFillStatus` придуман этим пакетом, а не площадкой.
