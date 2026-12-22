# @polymarket/account-reconciliation

Authoritative-сверка торгового аккаунта: получает состояние аккаунта от
внешнего authoritative-источника, сравнивает его с локальным `AccountHotState`
и при расхождении корректирует локальное состояние — через **ту же**
canonical-шину и **того же** единственного писателя.

```text
AccountReconciliationCoordinator    single-flight, слияние scope, CAS-повторы,
        ↓                           проверочные проходы, health
AccountReconciler                   один проход целевой сверки
        ↓ captureAccountSnapshot    до первого await
        ↓ IAccountVenueStateSource.getAccountState(scope)
        ↓ matchAccountState         → ordersToLookUp
        ↓ getOrderState             только по ordersToLookUp
        ↓ planAccountCorrection     NO_OP / CORRECTION / DEFERRED
TRADING_ACCOUNT_RECONCILED          plan.correction, через publishConfirmed()
        ↓
AccountStateProjector               единственный писатель: CAS + одна мутация;
        ↓                           исход коррекции по messageId
AccountHotState
```

Источник целевой сверки — `IAccountVenueStateSource`: authoritative ТЕКУЩЕЕ
состояние площадки в пределах scope, а не наша бухгалтерия. Что из него
следует для локального аккаунта, выводят matcher и план коррекции — сверка
сама ничего не пересчитывает. См.
[Целевая модель](#целевая-модель-текущее-состояние-площадки-побеждает-историю-событий)
и [Один проход](#один-проход-accountreconciler).

Старый путь сохранён как **transitional**: `TransitionalAccountReconciler`
поверх `IAccountReconciliationSource` (источник отдаёт готовый локальный
`Portfolio`). Он работает без изменений и удаляется после миграции; один
координатор обслуживает ровно один reconciler, так что аккаунт никогда не
сверяется обоими путями сразу и runtime-fallback со старого на новый нет.

```mermaid
flowchart TD
    RT[runtime: STARTUP / PERIODIC / RECONNECT / MANUAL / INCONSISTENCY] -->|request + scope| C[AccountReconciliationCoordinator]
    C -->|single-flight per account| R[AccountReconciler]
    R -->|captureAccountSnapshot| V[AccountHotStateView]
    R -->|getAccountState / getOrderState| S[IAccountVenueStateSource]
    R -->|matchAccountState + planAccountCorrection| PL[plan]
    R -->|publishConfirmed| B[IEventBus]
    B -->|critical| P[AccountStateProjector]
    P --> H[AccountHotState]
    R -->|correctionResult messageId| P
    C --> HV[health view]
```

## Что сверка исправляет

Живой контур (`TRADING_ACCOUNT_ORDER_COMMITTED`, `_FILL_APPLIED`, …) описывает
операции, которые рантайм выполнил сам. Он может пропустить факт: разрыв
приватного потока, рестарт, ошибка процессора. Тогда локальное состояние
расходится с площадкой — молча. Сверка берёт authoritative-снимок и
исправляет:

- **портфель** — деньги, позиции, токенные балансы;
- **заявки** — неизвестные вставляются, изменившиеся заменяются настоящим
  состоянием;
- **исполнения** — пропущенные появляются, применённые подтверждаются.

## Чем сверка НЕ является

Это не live-обработка и не её замена. Сам reconciler не повторяет FSM заявки
и не считает резервации, комиссии и FIFO: что безопасно применить, решает
план коррекции доменными операциями (`Portfolio`, `Order`), а transitional-
путь принимает готовый снимок источника. Живые события остаются основным
путём; коррекция — ещё один canonical-путь рядом с ними.

## Почему нет прямой мутации

У `AccountHotState` ровно один писатель — `AccountStateProjector`. Reconciler
получает только read-only `AccountHotStateView` и публикует canonical-событие
в ту же `IEventBus`:

```text
никаких прямых мутаций AccountHotState
никакой третьей шины и отдельного reconciliation bus
только canonical ApplicationEvent
```

Второй писатель вернул бы гонку, ради устранения которой проектор и заведён:
порядок эффектов двух писателей не определялся бы ничем.

## Почему CAS обязателен

Снимок строится несколькими запросами к источнику, пока живой контур
продолжает менять аккаунт:

```text
reconciler прочитал аккаунт      version = 100 → expectedAccountVersion
идут запросы к источнику
  живое событие                  version = 101
TRADING_ACCOUNT_RECONCILED(100)  → AccountReconciliationVersionConflictError
```

Снимок, основанный на версии 100, не видел изменения, создавшего версию 101.
Наложить его значило бы откатить это изменение — например, вернуть в
`available` деньги, уже зарезервированные под новую заявку. Поэтому
`AccountHotState` перед ЛЮБОЙ мутацией коррекции проверяет
`account.version === expectedAccountVersion` и при расхождении отвергает её
целиком: ни мутации, ни приращения версий, ни изменения `lastMutationAt`.

Конфликт — **нормальная гонка**, а не дефект. Координатор не ставит
`UNHEALTHY`, не публикует тот же снимок повторно (он устарел) и делает свежий
проход: заново читает и версию, и источник. Распознаётся конфликт по классу
(`instanceof AccountReconciliationVersionConflictError`), а не по тексту.

## Почему отсутствие open order требует `getOrder`

```text
локально:        order-123 OPEN
getOpenOrders:   order-123 нет
```

Из «её нет среди открытых» нельзя вывести, что с ней стало: отменена,
исполнена, отвергнута, истекла — или источник временно её не вернул. Поэтому
для каждой локально открытой заявки (`OPEN_ORDER_STATUSES` из
`@polymarket/order`), отсутствующей среди открытых, reconciler спрашивает
`getOrder(orderId)`:

```text
найдена     → её настоящее состояние идёт в снимок
undefined   → статус НЕ угадывается: события нет, health UNHEALTHY
```

Fail closed: угаданный статус освободил бы или оставил резервацию наугад.

`PENDING` входит в открытые сознательно: под неё уже зарезервированы деньги.
Следствие — заявка, ещё не дошедшая до площадки, делает сверку `UNHEALTHY`,
пока площадка её не узнает: по одному снимку «ещё летит» от «потеряна» не
отличить.

## Почему authoritative Fill сразу `CONFIRMED`

У исполнения две оси:

```text
TradeStatus        MATCHED / MINED / RETRYING / CONFIRMED / FAILED   что говорит площадка
AccountFillStatus  APPLIED / CONFIRMED / REVERTED                    что сделал рантайм
```

Сверка работает со второй. Присутствие исполнения в `getFills()` означает, что
сделка на площадке существует, — на оси рантайма это подтверждение:

```text
нет локально   → { status: CONFIRMED, appliedAt = confirmedAt = время коррекции }
APPLIED        → CONFIRMED, исходный appliedAt сохранён
CONFIRMED      → no-op
REVERTED       → Err: противоречие нашего отката и площадки, не «воскрешаем»
другой факт    → Err (findFillFactDifference)
```

Искусственного `APPLIED → CONFIRMED` у нового исполнения нет: его экономика
уже внутри authoritative-портфеля, и симулировать для неё живой жизненный цикл
незачем. Venue-ось (`venueStatus`, `venueStatusAt`) коррекция не стирает и не
придумывает.

Это правило transitional-контракта: его источник отдаёт исполнения, уже
подтверждённые вместе с готовым портфелем. Для настоящей площадки оно
неверно — сделка в ответе REST может быть `MATCHED`, `MINED` или `FAILED`.
Поэтому target-граница несёт обязательный `tradeStatus` (см. [Целевая модель](#целевая-модель-текущее-состояние-площадки-побеждает-историю-событий)).

## Почему Portfolio принимается целиком

Authoritative-портфель — экономическая истина аккаунта. `AccountStateProjector`
**не** пересчитывает его из заявок и исполнений: вторая реализация экономики
рядом с первой неизбежно разошлась бы с ней. Все инварианты `Portfolio`
(владение, `Position.quantity == available + reserved` токенов) выполнены его
конструктором ещё на границе источника.

No-op определяется canonical-равенством домена — `samePortfolioState` из
`@polymarket/portfolio` (поверх `samePositionState` из `@polymarket/position`),
`sameOrderState`, `findFillFactDifference`, — а не `JSON.stringify`,
сравнением ссылок или числовым приведением.

### Требование к будущему источнику: настоящая lot provenance

`Position` лотовая: количество, средняя цена и FIFO-закрытие выводятся из
лотов. Будущий Polymarket-адаптер **не имеет права** собирать позицию из пары
`quantity + averagePrice` из REST: позиция выглядела бы валидной, но её лоты
были бы выдуманы, и первое же FIFO-закрытие дало бы неверный realized PnL.
Для materialization authoritative-портфеля адаптеру нужна достаточная история
исполнений, из которой строятся настоящие лоты. В этом MR адаптера нет —
fake-источник отдаёт заранее собранный валидный `Portfolio`.

Поэтому настоящий Polymarket-адаптер реализует не этот порт, а target-границу
`IAccountVenueStateSource`: площадка сообщает текущий инвентарь, лоты остаются
локальными, а неполная provenance не уменьшает инвентарь (см. [Целевая модель](#целевая-модель-текущее-состояние-площадки-побеждает-историю-событий)).

## Целевая модель: текущее состояние площадки побеждает историю событий

Два пути строят одно и то же состояние аккаунта:

```text
EVENT PATH

Private WS
↓
ApplicationEvents
↓
AccountHotState
↓
fast provisional state
```

```text
RECONCILIATION PATH

Venue REST/current state
↓
authoritative facts
↓
state convergence
```

```text
live/private события             быстрый realtime-путь → provisional состояние
authoritative состояние venue    источник истины о ТЕКУЩЕМ состоянии аккаунта
AccountHotState                  наше лучшее текущее представление аккаунта
```

Состояние, выведенное из событий, **обязано сойтись** к authoritative
состоянию площадки. События — не окончательная истина, а REST — не только
способ найти пропущенное событие: если площадка сообщает, что аккаунт сейчас
держит, открыл или исполнил другое, побеждает площадка.

```text
CURRENT VENUE STATE > EVENT HISTORY
```

История событий помогает provenance, но не может перекрыть противоречащие
ей authoritative текущие балансы, заявки и статусы.

### Transitional и target

| контракт | роль |
| --- | --- |
| `IAccountReconciliationSource` | **transitional**-контракт текущей сверки: источник отдаёт готовый локальный `Portfolio` |
| `IAccountVenueStateSource` | **target** production-граница площадки: источник отдаёт факты площадки в пределах текущего торгового контура |

Production-реализация порта — `PolymarketAccountVenueStateSource` в
`@polymarket/polymarket-v2/account` (см. `docs/account-venue-state-source.md`
пакета `polymarket-v2`).
Порт вызывает `AccountReconciler` (целевой проход). Runtime его ещё не
подключает: wiring STARTUP / PERIODIC / RECONNECT — следующий этап.

```text
сделано       граница authoritative-состояния площадки
сделано       PolymarketAccountVenueStateSource на официальном @polymarket/client
сделано       один факт исполнения REST ↔ приватный WS: FillId, время
              (match_time → legacy matchtime), ставка комиссии TAKER
              (общий резолвер)
сделано       canonical collateral Polymarket — pUSD, отдельная валюта
сделано       семантика балансов CLOB: balance — полное владение (с тем,
              что под открытыми заявками); заявки привязаны к кошельку
сделано       state matcher: matchAccountState — диагностика без коррекции
сделано       atomic correction plan: planAccountCorrection — коррекция
              доменными операциями поверх локального снимка, одна мутация
              под CAS
сделано       Account Reconciliation Integration: AccountReconciler —
              проход на IAccountVenueStateSource + matcher + plan в
              AccountReconciliationCoordinator; исход коррекции — по
              AccountStateProjector, а не по шине; health READY / DEGRADED /
              UNHEALTHY; старый путь — TransitionalAccountReconciler
сделано       устойчивые расхождения: подтверждение несколькими
              независимыми проходами, инвентарь неизвестного происхождения,
              граница принятых величин
затем         runtime wiring
              STARTUP / PERIODIC / RECONNECT; источник приватных событий
              (ACC-05: старый OPEN после CANCELED); удаление transitional
              TransitionalAccountReconciler / IAccountReconciliationSource
```

Перед matcher-ом, который мутирует `Portfolio`, остаются открытыми:

```text
CLOSED  ✓ REST/WS FillId
        ✓ REST/WS execution timestamp
        ✓ REST/WS taker fee source policy
        ✓ pUSD vs canonical collateral representation (pUSD — своя валюта)
        ✓ CLOB balance semantics: total, не available; без двойного учёта
DECIDED   CLOB API — authoritative-источник; on-chain проверки нет
CLOSED  ✓ окно «сделок в полёте» (MATCHED → MINED) — IN_FLIGHT в matcher-е
OPEN    - live vendor status/API verification
        - правило округления резерва BUY площадкой (matcher: UNDETERMINED)
```

Решение «CLOB API — первичный источник» снимает прежний пункт «CLOB refreshed
balance vs physical/on-chain truth»: независимого on-chain reader-а не будет,
а семантика ответа CLOB проверена — `docs/guides/polymarket-clob-balance-semantics.md`.

`AuthoritativeAccountState.collateralBalance` — `Money` в валюте collateral
площадки, как её отдал источник (у Polymarket — `pUSD`). Контракт валюту не
нормализует: matcher сравнивает её с балансом `Portfolio` той же валюты, а
расхождение валют — отказ (`MoneyService`/`BalanceService`), не курс.

### Только то, что нужно текущему торговому контуру

```text
Мы НЕ синхронизируем полную историю аккаунта Polymarket.
Мы синхронизируем только состояние, необходимое текущему trading runtime.
```

Рантайм обычно торгует на 1–4 рынках, чаще на одном, и совершает на каждом
десятки операций, а не тысячи. Поэтому источник отвечает в пределах **scope**,
который задаёт вызывающий:

```text
                 CURRENT TRADING SCOPE
                 market A / B / C
                 relevant assets
                         ↓
              IAccountVenueStateSource
                         ↓
        ┌────────────────────────────────┐
        │ collateralBalance   account-wide
        │ assetBalances[]     scoped
        │ openOrders[]        current
        │ recentFills[]       bounded evidence
        └────────────────────────────────┘
                         ↓
                 future matcher
                         ↓
                  AccountHotState
```

```text
CURRENT STATE TRUTH       collateral + asset balances + open orders
RECOVERY / PROVENANCE     recent fills
```

```typescript
export interface AccountVenueStateScope {
  readonly marketIds: readonly MarketId[];
  readonly assets: readonly AuthoritativeOutcomeAssetId[];
  readonly assetMarkets?: readonly ScopeAssetMarket[]; // { asset, marketId }
}

export interface IAccountVenueStateSource {
  getAccountState(venueId, accountId, scope: AccountVenueStateScope):
    Promise<Result<AuthoritativeAccountState, AccountReconciliationSourceError>>;
  getOrderState(venueId, accountId, orderId):
    Promise<Result<AuthoritativeOrderState | undefined, AccountReconciliationSourceError>>;
}
```

Нет сканирования позиций за всю жизнь аккаунта, нет сканирования всех
исполнений и нет зависимости от полноты Data API `listPositions()`: текущий
баланс каждого известного токена спрашивается адресно, поэтому отдельный
метод «баланс одного актива» не нужен — это и есть `assetBalances`.

`assetBalances` и `collateralBalance` — **полное** владение по данным
площадки, вместе с тем, что стоит под открытыми заявками, а не «что можно
продать или потратить сейчас». Сравниваются они с `available + reserved`
локального учёта; резервацию выводит matcher из `openOrders` и к балансу её
не прибавляет:

```text
collateralBalance 100 pUSD; открыты BUY A (30 pUSD) и BUY B (20 pUSD)
→ reserved 50, available 50, total 100   (не available 100 + reserved 50)
```

Authoritative-источник — API площадки (архитектурное решение; независимой
on-chain проверки нет). Для Polymarket это баланс CLOB, принудительно
обновлённый из блокчейна перед чтением, а не необновлённый кэш (известен
случай с токенами завершившегося MINT, которых такой кэш не показывал).
Адаптер, который не может получить надёжное значение, возвращает `Err`, а не
ноль. Подробно, с доказательствами и окном «сделок в полёте», —
`docs/guides/polymarket-clob-balance-semantics.md`.

**Scope задаёт вызывающий**, а не источник: какие рынки сейчас важны
стратегии, источник не решает. Для Polymarket `MarketId` — это `conditionId`,
canonical-идентичность рынка в маршрутизации. Пример — runtime ведёт четыре
бинарных рынка:

```text
marketIds   A, B, C, D
assets      A.UP, A.DOWN, B.UP, B.DOWN, C.UP, C.DOWN, D.UP, D.DOWN
```

`assetMarkets` называет рынок каждого актива. Из `AssetId` он не выводится, а
без него «сделок нет» не отличить от «сделки не запрошены». Поле необязательно:
без связи сверка работает, но необъяснённую разницу не подтверждает
(`ASSET_MARKET_NOT_QUERIED`). Связь актива не из scope и две связи одного актива
— `INVALID_SCOPE`.

Источник обязан вернуть баланс **каждого** актива scope — даже нулевой:

```text
set(assetBalances.asset) == set(scope.assets)
без дубликатов, без лишних активов, ноль — явной записью
```

```text
scope.assets   = [YES, NO]
assetBalances  = [{ YES, 5 }, { NO, 0 }]
```

Отсутствие строки **не** означает ноль: детерминированному matcher-у нужна
полная и однозначная картина.

**Жизненный цикл рынка и scope.** Рынок в scope, пока он нужен текущему
торговому или учётному состоянию; когда перестаёт быть релевантным, его
активы можно убрать из scope — решает будущий runtime wiring, а не источник.

Settlement (резолюция рынка) сам collateral **не** начисляет: до redeem
выигрышные токены остаются балансом outcome-актива этого рынка, и в
`collateralBalance` попадает только выплата по redeem:

```text
резолюция      токены всё ещё в assetBalances, collateralBalance не изменился
redeem         токены → 0, выплата появляется в account-wide collateralBalance
```

Поэтому активы рынка, которые аккаунт ещё держит, остаются в scope, пока эти
балансы важны (обычно до redeem); убирать их стоит, когда балансы нулевые
(redeem, merge, продажа) или учётно не нужны. После redeem выплата видна в
`collateralBalance`, и читать историю старого рынка ради неё не нужно —
исторические позиции не тянутся бесконечно.

### Неизвестный инициатор — не ошибка

Аккаунт мог изменить наш рантайм, человек через UI площадки, другой процесс,
claim/redeem, merge, внешний перевод, коррекция площадки, упавшая сделка,
reorg. Сверке не нужно знать, кто и почему:

```text
UNKNOWN INITIATOR IS VALID

Заявка или исполнение, принадлежащие аккаунту на площадке,
принадлежат AccountHotState, даже если наш рантайм их не инициировал.
```

- открытая заявка, которой локально никогда не было, — заявка аккаунта: она
  резервирует его деньги или токены;
- `CONFIRMED`-исполнение, которого локальное состояние не знает, — реальная
  активность аккаунта; требовать для него локально созданную заявку нельзя.

`AccountHotState` моделирует **аккаунт**, а не только нашего бота. Оси
происхождения (`MANUAL`/`BOT`/`EXTERNAL`) нет и не будет: площадка не даёт
её доказательства. Если позже понадобится provenance локального намерения —
это отдельная ось metadata, а не выдуманный origin authoritative-активности.

### DTO состояния площадки

`AuthoritativeAccountState` — **один проход** сверки, а **не** снимок
транзакции базы данных. Адаптер соберёт collateral, балансы, заявки и сделки
разными запросами, но обязан получить каждый набор один раз, не возвращать
частично успешное состояние и fail closed при schema drift, оборванной
пагинации и ошибке маппинга.

| поле / DTO | охват | факт площадки | чего в нём нет и почему |
| --- | --- | --- | --- |
| `collateralBalance: Money` | весь аккаунт | фактическое текущее collateral-владение | `available`/`reserved` — наша форма представления |
| `assetBalances: AuthoritativeAssetBalance[]` | scope | `asset + quantity` — текущий баланс каждого актива scope | `lots[]` — площадка их не знает |
| `openOrders: AuthoritativeOpenOrderState[]` | весь аккаунт | живые заявки, `status` — только `OPEN`/`PARTIALLY_FILLED` | терминальные статусы — не компилируются |
| `recentFills: AuthoritativeFillState[]` | рынки scope | свежий хвост сделок: canonical `Fill` + **обязательный** `metadata.tradeStatus` | полной истории, origin, локального владения заявкой |
| `AuthoritativeOrderState` | — | ответ `getOrderState`: те же поля заявки в любом authoritative статусе; `createdAt` — момент приёма площадкой | `strategyId`, `decisionId`, `intentId`, локальное время создания, `reason`, metadata |

**`collateralBalance` — на весь аккаунт.** Депозит, вывод, claim/redeem,
продажа вне нашего рантайма — следующий проход видит новое значение.
Необъяснённую разницу matcher называет `NEEDS_FRESH_PASS`; план принимает её,
только когда её подтвердили несколько независимых проходов (см. [Устойчивые
расхождения](#устойчивые-расхождения)).

**`openOrders` — текущее состояние, не история заявок.** Небольшой набор
живых заявок всего аккаунта: collateral общий, и любая живая BUY резервирует
его часть. Локальная заявка, которая была `OPEN`, но исчезла из `openOrders`,
разрешается адресным `getOrderState(orderId)`.

**Политика заявок вне scope.** `openOrders` — на весь аккаунт, а
`assetBalances` — только по scope, поэтому живая заявка может стоять на
активе, баланса которого в состоянии нет (например, SELL, выставленная
вручную на другом рынке):

```text
BUY  вне scope   резервирует account-wide collateral: (size − filledSize) × price
                 — учитывается полностью, баланс актива не нужен
SELL вне scope   резервирует токены актива без баланса в этом состоянии
                 → токенный учёт этого актива по проходу НЕ корректируется
```

Токенный учёт (`Position`, `TokenBalance`, его `reserved`) корректируется
только для активов scope — там известны и баланс, и все SELL-резервации, и
инвариант `Position.quantity == TokenBalance.available + TokenBalance.reserved`
сохраняется. Чтобы учесть SELL вне scope, вызывающий расширяет scope этим
активом и повторяет проход; источник scope сам не расширяет, и
`set(assetBalances.asset) == set(scope.assets)` остаётся точным.

`AuthoritativeOutcomeAssetId = Exclude<AssetId, { type: 'CURRENCY' }>` —
актив scope, баланса и заявки. Collateral живёт только в
`collateralBalance: Money`, поэтому `CURRENCY` там запрещён на этапе
компиляции; canonical `AssetId` не меняется.

`AuthoritativeOrderStatus = Exclude<OrderStatus, 'PENDING'>`: `PENDING` —
локальный жизненный цикл до приёма площадкой. Для списка живых заявок —
`AuthoritativeOpenOrderStatus = Extract<…, 'OPEN' | 'PARTIALLY_FILLED'>`.
Vendor-статус, который нельзя **однозначно** привести к `OPEN`/
`PARTIALLY_FILLED`/`FILLED`/`CANCELED`/`REJECTED`/`EXPIRED`, — `Err`
источника; legacy-правило «неизвестный → `OPEN`» не переносится. Canonical
`Order` здесь не используется: его идентичность включает `strategyId`, и
`undefined` от площадки дал бы ложный конфликт на каждой заявке стратегии.

### `recentFills` — свидетельство, а не правда об инвентаре

`recentFills`:

- **не** полная история аккаунта и **не** ledger от genesis;
- **не** доказательство того, что какого-то старого исполнения никогда не
  было;
- это ограниченная свежая активность аккаунта на рынках scope, нужная, чтобы
  восстановить пропущенное WS-исполнение, сохранить настоящую provenance,
  обновить `tradeStatus` и понять недавнее изменение позиции.

Глубина хвоста — деталь адаптера: числа исполнений в контракте нет и не
будет.

**Текущий баланс сильнее `recentFills`:**

```text
asset balance  = authoritative current truth
recentFills    = supporting provenance / recovery information
```

```text
local Position = 10
venue asset balance = 7
recentFills не содержит SELL −3

НЕЛЬЗЯ:  «исполнение не найдено → оставить Position = 10»
ВЕРНО:   текущий инвентарь в итоге → 7; provenance этих −3 просто неизвестна
```

### Факт площадки ↔ локальный факт

| факт площадки | | локальный факт |
| --- | --- | --- |
| `collateralBalance` | ↔ | `Balance.available + Balance.reserved` |
| `assetBalance.quantity` | ↔ | `Position.quantity` |
| | ↔ | `TokenBalance.available + TokenBalance.reserved` |
| открытые BUY | → | reserved cash |
| открытые SELL | → | reserved tokens |
| recent fill + venue status | ↔ | `AccountFillRecord` |

Что **не** является authoritative-заменой:

```text
Polymarket position.avgPrice      ≠  источник локальных FIFO-лотов
Polymarket collateral balance     ≠  локальный Balance.available
Polymarket token balance          ≠  локальный TokenBalance.available
Polymarket order                  ≠  canonical локальная идентичность Order
```

### Резервации — наша бухгалтерия (выводит `matchAccountState`)

Площадка не источник наших `available`/`reserved` — это локальная форма
представления. Разделение выводится из authoritative открытых заявок:

```text
BUY   remaining = order.size - order.filledSize
      reserved cash   = remaining × order.price

SELL  reserved tokens = order.size - order.filledSize
```

```text
venue total collateral + venue open orders  →  local available/reserved split
```

```text
venue collateral = 1000, open BUY reservations = 250
→ Balance:      available = 750, reserved = 250

venue asset balance = 10, open SELL remaining = 4
→ TokenBalance: available = 6,   reserved = 4
```

### Текущий инвентарь vs accounting provenance

```text
CURRENT INVENTORY TRUTH     сколько актива аккаунт держит СЕЙЧАС — решает площадка
ACCOUNTING PROVENANCE       какие исполнения образовали позицию — FIFO-лоты, наше знание
```

FIFO-лоты — не состояние площадки. Запрещены **оба** искажения:

```text
venue balance + avgPrice  → синтетический единственный PositionLot   выдуманная provenance
не можем восстановить лоты → оставить неверное количество            выдуманный инвентарь
```

Правда о текущем инвентаре важнее provenance:

```text
venue asset balance = 10
известные локальные FIFO-лоты объясняют только 8
→ текущий инвентарь всё равно 10
```

Provenance двух единиц хранится отдельно: `Position.quantity` складывается из
лотов и `UnattributedInventory` — количества без цены и источника. Требование,
которое эта форма выполняет:

```text
lack of complete FIFO provenance
must not force runtime to pretend
venue inventory is smaller than reality
```

### Жизненный цикл сделки на площадке

```text
MATCHED    матчинг наблюдался → годится для быстрого восстановления → НЕ финальность
MINED      продвижение в сети → НЕ финальность
CONFIRMED  authoritative финальное подтверждение
RETRYING   не разрешено
FAILED     площадка говорит: исполнение не выжило
```

Это отдельная ось от рантаймовой — смешивать их нельзя:

```text
TradeStatus        MATCHED / MINED / RETRYING / CONFIRMED / FAILED   что говорит площадка
AccountFillStatus  APPLIED / CONFIRMED / REVERTED                    что сделал рантайм
```

Правило «REST-сделка существует → `AccountFillStatus.CONFIRMED`» неверно —
поэтому `tradeStatus` в `AuthoritativeFillState` обязателен.

**`FAILED` обязан уметь победить event-derived состояние.**

```text
WS: MATCHED → локальный fill APPLIED → Position увеличена
позже authoritative REST: сделка FAILED
```

Оставить позицию увеличенной навсегда и просто стать `UNHEALTHY` нельзя.
Задача сверки — вернуть `AccountHotState` к текущему состоянию площадки
(откат, перестроение или коррекция — решит state matcher); текущее состояние
площадки побеждает provisional историю событий.

**Тот же факт `Fill`.** Приватная WS-сделка и свежая REST-сделка
аккаунта, если это одно исполнение площадки, обязаны дать **один и тот же**
canonical `Fill`: тот же `FillId` и `findFillFactDifference(wsFill, restFill)
=== undefined`. Правило идентичности уже есть (`FillMapper`: taker/maker,
`maker_orders`, `owner`/`makerAddress`, cross-outcome, составной `FillId` при
нескольких наших maker-заявках) — отдельный упрощённый PnL-style маппер с
другой политикой идентичности недопустим. Факт тоже общий:

```text
Fill.timestamp  = venue execution time: match_time → legacy matchtime;
                  приватный WS без обоих — отказ (timestamp сообщения —
                  не время исполнения); generic FillMapper без обоих —
                  timestamp (обратная совместимость)
Fill.fee TAKER  = ставка рынка от PolymarketTakerFeeRateResolver
                  (@polymarket/fill) — один контракт для WS и REST
receivedAt      = время НАШЕЙ обработки (FILL_RECEIVED), не время исполнения
```

Подробности для Polymarket-адаптера — в `docs/guides/account-venue-state.md`.

### `getOrderState` — адресный запрос

`openOrders` содержит только живые заявки. Из «локально `OPEN`, а среди
живых её нет» состояние не выводится, поэтому:

```text
getOrderState(A)
  FILLED / CANCELED / EXPIRED / REJECTED   authoritative терминальное состояние
  undefined                                источник не может доказать — неразрешённый случай,
                                           терминальный статус НЕ угадывается
```

### Сверка — state-based (реализовано: `AccountReconciler`)

Главный вопрос reconciler-а — не «какие события мы пропустили?», а:

```text
Какое состояние аккаунта должно существовать СЕЙЧАС
согласно authoritative фактам площадки?
```

Пропущенные события и исполнения — удобный способ сохранить provenance, но
не единственный источник коррекции. Порядок:

Шаги 2 и 5 выполняет `matchAccountState` (см. «Сравнение» ниже), шаги 3, 4,
6 и 7 — `planAccountCorrection`, а проход целиком — `AccountReconciler`.

```text
1. получить authoritative состояние площадки в пределах scope
2. сравнить: collateral, балансы активов scope, открытые заявки,
   известные состояния заявок, свежие исполнения + статусы площадки
3. использовать настоящие исполнения и заявки там, где они улучшают provenance
4. построить желаемое текущее состояние аккаунта
5. вывести резервации из authoritative открытых заявок
6. выровнять: total collateral, количества токенов, состояния заявок, статусы исполнений
7. применить ОДНУ атомарную коррекцию
8. состояние аккаунта представляет текущую правду площадки
```

### `READY` и полнота учёта — разные понятия

`READY` означает (см. [Health](#health)):

```text
local current account state  matches  authoritative venue state
```

а **не** «мы объяснили историческую причину каждого изменения». История
provenance может быть частичной — текущее состояние всё равно обязано быть
правильным. Поэтому две оси нельзя смешивать в один `UNHEALTHY`:

```text
venue synchronization            совпадает ли текущее состояние с площадкой
accounting provenance            полна ли FIFO-история (cost basis / PnL)
completeness
```

```text
venue asset balance = 10, локальный инвентарь скорректирован до 10,
FIFO-provenance известна для 8
→ venue sync может быть READY, а cost basis/PnL provenance — PARTIAL
```

Полноту учёта потребитель читает из самой позиции и портфеля, а не из health:
`Position.costBasisStatus` (`COMPLETE` / `PARTIAL` / `UNKNOWN`),
`Position.realizedPnLComplete`, `Portfolio.isRealizedPnLComplete(instrumentId)`.

### Примеры

**A. Заявка, созданная вне рантайма.**

```text
local:   заявки нет
venue:   SELL 5 YES OPEN
будущая сверка: заявка появляется в состоянии аккаунта, 5 YES reserved
```

Неизвестный инициатор — не ошибка.

**B. Исполнение, увиденное вне рантайма.**

```text
local:   Position = 0
venue:   BUY fill 10 @ 0.42 CONFIRMED в recentFills, asset balance = 10
будущая сверка: текущий инвентарь аккаунта → 10
```

**C. Событие, позже опровергнутое площадкой.**

```text
WS:              MATCHED BUY 10 → local Position → 10
позже venue:     сделка FAILED, asset balance = 0
будущая сверка:  побеждает authoritative текущее состояние → local → 0
```

Оставить 10 только потому, что событие когда-то существовало, нельзя.

**D. Баланс расходится, а исполнения в свежем хвосте нет.**

```text
local:   Position = 10
venue:   asset balance = 7, recentFills без SELL −3
сверка:  после двух независимых проходов инвентарь → 7; какие 3 токена ушли,
         неизвестно → себестоимость остатка UNKNOWN
```

## Сравнение: `matchAccountState`

Чистая синхронная функция: локальный снимок + один проход площадки →
`AccountStateComparison`. Ничего не исправляет, не публикует и не
запрашивает. Полное описание, правила и примеры —
`docs/guides/account-state-matcher.md`.

```typescript
const local = captureAccountSnapshot(account);           // синхронно, ДО запросов
const venue = await source.getAccountState(venueId, accountId, scope);
if (!venue.ok) return venue;
const comparison = matchAccountState({ local, venue: venue.value, scope, collateralDecimals: 6 });
```

| класс | что из него следует |
| --- | --- |
| `CONFIRMED` | факт площадки авторитетен — кандидат для `planAccountCorrection` |
| `IN_FLIGHT` | разницу точно дают нефинальные исполнения — не исправлять |
| `NEEDS_ORDER_LOOKUP` | локально живой заявки нет среди открытых — нужен `getOrderState` |
| `NEEDS_FRESH_PASS` | разница не объяснена, неатомарный проход мог её создать |
| `CONFLICT` | неизменяемые факты расходятся (идентичность заявки, факт исполнения, финальность) |
| `UNDETERMINED` | правило сравнения неизвестно (округление резерва BUY) |

`matches: true` значит «выполненные проверки расхождений не нашли», а не
«всё совпадает»: активы вне scope (и `unverifiedAssets`) не сравниваются.
Резерв подтверждается только наблюдениями самого прохода: ответы
`getOrderState` объясняют заявку, но в резерв не входят
(`lookedUpOrders` → `NEEDS_FRESH_PASS`), а резерв больше полного баланса или
со спорной заявкой (`contestedOrders`) не подтверждается и при совпадении.
Равные числа — не согласие: если локальный резерв сложен из заявки A, а резерв
прохода — из заявки B, расхождение резерва есть (BUY и SELL одинаково).

`captureAccountSnapshot` (`@polymarket/account-state`, реэкспорт здесь)
фиксирует версию, портфель, заявки и исполнения одним синхронным участком:
живой `AccountRuntimeStateView` меняется, пока проход ждёт площадку.

Matcher вызывает `AccountReconciler` (через план коррекции); transitional-
путь (`TransitionalAccountReconciler`) работает без него.

## План коррекции: `planAccountCorrection`

Чистая синхронная функция с тем же входом, что у matcher-а: вызывает
`matchAccountState` и решает, что из найденного безопасно применить одной
мутацией. Результат — `NO_OP`, `DEFERRED` (только причины) или `CORRECTION`,
где `correction` — готовый payload `TRADING_ACCOUNT_RECONCILED`. Полное
описание — `docs/guides/account-correction-plan.md`.

```typescript
const plan = planAccountCorrection({ local, venue: venue.value, scope, collateralDecimals: 6 });
if (plan.ok && plan.value.kind === 'CORRECTION') {
  await bus.publishConfirmed({ type: 'TRADING_ACCOUNT_RECONCILED', payload: plan.value.correction, metadata: meta.nextRoot() });
}
```

```text
записи без денег       APPLIED → CONFIRMED; PENDING → OPEN; живая → CANCELED / EXPIRED
экономика исполнений   импорт подтверждённых, откат FAILED, заполнение заявок —
                       всё или ничего; кандидат обязан совпасть с площадкой
                       (total, количество актива, заполнение заявки)
резервы                подтверждённая сторона — из openOrders; иначе локальный
                       резерв минус потреблённое исполнениями заявок
```

- Экономика — только доменными операциями (`Portfolio.applyFill`,
  `Portfolio.revertFill`, резервации, `Order.applyFill` / `accept` /
  `cancel` / `expire` / `rehydrate`). Разница баланса сама не применяется,
  поэтому эффект исполнения не применяется дважды.
- Откат `FAILED` возвращает позицию в состояние до исполнения
  (`AccountFillRecord.positionBefore`) и доказывает это повтором. Если
  позицию после исполнения меняли, откат отказывает: по записям (по тому же
  активу позже применялось живое исполнение, которое пакет не откатывает —
  повтор этого не видит, когда позицию закрыли, открыли и снова закрыли) и
  повтором (изменение без записи, пока позиция открыта). Несколько откатов идут
  в обратном порядке применения (`AccountFillRecord.appliedVersion`), а не
  по индексу в массиве снимка.
- Пропущенное исполнение импортируется только в конец истории инструмента.
  Если после него по тому же инструменту уже применялись операции (записи
  или `Position.updatedAt` позже; для покупки — и продажа того же момента),
  экономика откладывается `FIFO_NOT_PROVABLE`: лоты и realized PnL без
  повтора истории не доказать.
- Порядок сделок одной секунды (`match_time`) не выбирается по `FillId`,
  если от него зависит учёт: покупки момента по разной цене или комиссии
  (когда среди них есть пропущенная, а позиция после момента остаётся), либо
  порядок, в котором позиция закрывается и открывается заново внутри
  момента, — тоже `FIFO_NOT_PROVABLE`; так же — больше 4096 различных сумм
  одной стороны момента. Деньги и количество от такого порядка не зависят,
  поэтому проверка кандидата его бы не поймала.
- Исполнение заявки, которую matcher назвал `CONFLICT` (`IDENTITY_CONFLICT`),
  не применяется (`ORDER_CONFLICT`): конфликтующая заявка автоматически не
  меняется.
- Внешняя заявка импортируется фактами площадки (`createdAt`). Её
  `strategyId`, `reason`, средняя цена и `fillIds` не выдумываются.
- Заявки пакета экономики (живые заявки импорта, заявки с откатываемым
  исполнением в `fillIds`, заявки, прогресс которых площадка сняла) получают
  `filledSize` площадки, если разницу объясняют их известные исполнения
  (`orderProgress.ts`): подтверждённые — новые или уже внутри прогресса без
  записи, в полёте — только внутри, `FAILED` — сняты или оставлены. Заявка
  собирается заново повтором исполнений, резерв меняется на разницу
  прогресса. Так деньги, заявка и резерв откатываются одной коррекцией, а
  прогресс внешней заявки не считается дважды. Не объяснено — откладывается
  вся коррекция. Прогресс SELL-заявки на активе вне scope не меняется
  (`ASSET_OUT_OF_SCOPE`): её токенный резерв этим проходом не проверить; BUY
  вне scope приводится — резерв collateral общий для аккаунта.
- Каждое расхождение попадает в план ровно один раз: исправлено или отложено
  с причиной (`AccountCorrectionDeferralReason`).

## Один проход: `AccountReconciler`

```text
1. getAccount → нет аккаунта: ACCOUNT_NOT_INITIALIZED, к площадке не ходим
2. captureAccountSnapshot          версия, портфель, заявки, исполнения —
                                   одним синхронным участком, ДО первого await
3. getAccountState(scope)          scope замораживается на проход
4. matchAccountState               → ordersToLookUp
5. getOrderState                   только по ordersToLookUp, без повторов;
                                   ответ обязан нести тот же OrderId;
                                   undefined → заявка остаётся неразрешённой
                                   (никакой автоматической отмены)
6. planAccountCorrection           resolvedOrders = ответы шага 5;
                                   collateralDecimals — из зависимостей
7. CORRECTION → publishConfirmed(TRADING_ACCOUNT_RECONCILED = plan.correction)
               → исход AccountStateProjector по messageId
   NO_OP / DEFERRED → версия аккаунта всё ещё версия снимка?
```

Ответы `getOrderState` идут только в `resolvedOrders` плана — в `openOrders`
площадки их не добавляют: это ответ другого момента, и резерв по нему план
не подтверждает (резерв подтвердит свежий проход).

| исход `Ok` | что значит | `verified` |
| --- | --- | --- |
| `NO_OP` | проверенное совпало с площадкой на актуальной версии | да, если покрытие полное: нет `unverifiedAssets`, позиций вне scope (`uncoveredPositions`) и неразрешённых заявок |
| `CORRECTION_APPLIED` | проектор ЗАПИСАЛ коррекцию; согласованность не подтверждена | нет — нужен свежий проход |
| `PARTIALLY_CORRECTED` | то же, но часть расхождений отложена (`plan.deferred`) | нет |
| `DEFERRED` | расхождения есть, безопасно применить нечего | нет |

Тип исхода — discriminated union по `outcome`: `verified: true` компилируется
только у `NO_OP` (и transitional `SNAPSHOT_APPLIED`), `event` — только у
прохода, который опубликовал коррекцию. Каждый исход несёт `accountVersion`
— версию, к которой он относится (для `NO_OP` / `DEFERRED` — версия снимка,
для коррекции — версия, которую записал проектор).

Устаревший `NO_OP` / `DEFERRED` (живой контур изменил аккаунт, пока проход
ждал площадку) успехом не считается: `AccountReconciliationVersionConflictError`,
как и CAS-конфликт коррекции.

### Ограниченный scope — не проверка всего аккаунта

Площадка отвечает балансами только по активам scope. Локальная позиция,
инструмент которой scope не покрывает, этим проходом не сравнивалась:

| | local | venue |
| --- | --- | --- |
| collateral | 100 | 100 |
| open orders | 0 | 0 |
| UP tokens | 20 | не запрошено (UP вне scope) |

Такой `NO_OP` — не подтверждение аккаунта: UP попадает в
`uncoveredPositions`, проход не `verified`, health — `DEGRADED`
(`INCOMPLETE_SCOPE`). Scope автоматически не расширяется: что сверять,
решает вызывающий (динамический scope — отдельный будущий шаг). Пустой scope
подтверждает только аккаунт без позиций и без живых SELL.

Никогда не бросает: адаптер, нарушивший контракт порта исключением, даёт
`AccountReconciliationSourceError` с исходным исключением. Отказ matcher-а
или плана — `AccountReconciliationValidationError`
(`AUTHORITATIVE_STATE_REJECTED`) с исходной `AccountStateMatchError` в
`originalError`.

### Transitional: `TransitionalAccountReconciler`

Прежний проход над `IAccountReconciliationSource` — без изменений, только
переименован и помечен `DELETE AFTER MIGRATION`:

```text
1. прочитать локальный аккаунт: version → expectedAccountVersion,
                                локально открытые заявки (одним синхронным участком)
2. getPortfolio + getOpenOrders + getFills   параллельно; любой отказ → Err, события нет
3. getOrder для каждой локально открытой, отсутствующей среди открытых
4. собрать снимок, опубликовать TRADING_ACCOUNT_RECONCILED
5. исход шины → исход прохода (SNAPSHOT_APPLIED, verified)
```

`verified` здесь — legacy-подтверждение УРОВНЯ ШИНЫ, а не исход проектора:
если проектор остановлен или не подписан, `publishConfirmed()` тоже вернёт
`Ok`, и transitional-проход сочтёт снимок принятым. Целевой путь решает по
исходу проектора (см. «Применена ли коррекция — решает проектор»);
transitional сохраняет старую семантику без изменений до удаления.
`accountVersion` его исхода — версия аккаунта сразу после подтверждения шины.

Проверки согласованности снимка (владелец, инструмент, идентичность,
переходы) живут в `AccountHotState` — reconciler проверяет только то, без
чего снимок не собрать.

### Граница подтверждения доставки: `publishConfirmed()`

Обычный `IEventBus.publish()` при уже активном drain только ставит событие в
очередь, и его `Ok` означает «принято в очередь», а не «обработано». Для
reentrant-доставки это правильно; для сверки — нет: успешный проход обязан
значить, что ИМЕННО её `TRADING_ACCOUNT_RECONCILED` прошёл critical-проектор.
Поэтому коррекция публикуется через `IEventBus.publishConfirmed()`:

```text
активен drain / в очереди backlog → дождаться (MessageBus.drain())
    backlog упал                  → Err, коррекция в очередь НЕ ставится вовсе
очередь пуста и drain нет         → коррекция первая в новом drain → её исход
    отказ ПОЗЖЕ в том же drain    → исход коррекции всё равно Ok
```

Отказ признаётся «своим» только по `CriticalHandlerError.context.messageId`,
совпавшему с `metadata.messageId` опубликованной коррекции, — не по типу
события. Координатор сверяет аккаунты параллельно, и `publishConfirmed()`
возвращает отказ уже стоявшего backlog — например, коррекции другого
аккаунта. Чужой отказ означает, что наша коррекция не публиковалась:
`PUBLISH_FAILED`, а не диагноз нашего снимка. Применить её позже он не может —
в очереди её нет.

```text
Ok                    шина обработала именно это событие: critical-обработчики
                      отработали без отказа. Записал ли его проектор — НЕ
                      отсюда: проектор остановлен — тоже Ok
Err(VersionConflict)  critical-обработчик этого события бросил CAS-конфликт
Err(Validation)       critical-обработчик этого события отверг снимок
Err(Publish)          событие не обработано (и не применится)
```

Так ответ шины переводит в исход прохода только transitional-путь (legacy).
Целевой путь берёт из ответа шины лишь «обработано ли событие», а применена
ли коррекция — по исходу проектора (следующий раздел).

### Применена ли коррекция — решает проектор, а не шина

`publishConfirmed()` подтверждает, что ШИНА обработала событие, а не что
состояние его записало. Два случая, где эти ответы расходятся:

```text
проектор остановлен до отправки     шина Ok — а версия не изменилась
проектор записал, упал ДРУГОЙ       шина Err — а запись уже сделана
critical-обработчик того же события
```

Поэтому целевой проход решает по исходу самого `AccountStateProjector`
(`AccountCorrectionResultView.correctionResult(messageId)` из
`@polymarket/account-state`):

| исход проектора | ответ шины | исход прохода |
| --- | --- | --- |
| `APPLIED` / `UNCHANGED` | `Ok` | `CORRECTION_APPLIED` / `PARTIALLY_CORRECTED` |
| `APPLIED` / `UNCHANGED` | `Err` | то же + `handlerFailure`: при `APPLIED` запись — факт, при `UNCHANGED` мутации не было; в обоих случаях коррекция повторно НЕ применяется, отказ — в health отдельно (`lastHandlerFailureAt` / `lastHandlerFailureReason`) |
| `REJECTED` (конфликт версий) | `Err` | `AccountReconciliationVersionConflictError` — свежий проход |
| `REJECTED` (иное) | `Err` | `CORRECTION_REJECTED` |
| нет исхода | `Ok` | `AccountReconciliationCorrectionNotAppliedError` (`CORRECTION_NOT_APPLIED`) — `UNHEALTHY`, не `READY` |
| нет исхода | `Err` | `PUBLISH_FAILED` — событие не обработано (чужой backlog, переполнение) |

`READY` и после этого ставит только свежий проход с тем же scope.
Transitional-путь сохраняет прежнюю семантику «исход шины».

Исход первой обработки события окончательный: повторная доставка того же
`messageId` проектором не применяется и исход не перезаписывает. Иначе повтор
уже записанной коррекции упёрся бы в CAS (версия ушла вперёд) и заменил
`APPLIED` на `REJECTED`.

`reconcile()` и `request()` — внешняя request/response-граница: вызывать их с
`await` из handler'а шины нельзя — `publishConfirmed()` ждал бы drain, который
держит сам этот handler.

| исход | ошибка | `failureCode` | событие |
| --- | --- | --- | --- |
| аккаунт не принят состоянием | `AccountReconciliationValidationError` (`ACCOUNT_NOT_INITIALIZED`) | `VALIDATION_FAILED` | нет |
| отказ обязательного чтения | `AccountReconciliationSourceError` | `SOURCE_FAILED` | нет |
| matcher / план отвергли вход (целевой путь) | `AccountReconciliationValidationError` (`AUTHORITATIVE_STATE_REJECTED`) | `VALIDATION_FAILED` | нет |
| `getOrderState` → `undefined` (целевой путь) | — (`Ok(DEFERRED)`, заявка в `unresolvedOrders`) | — | нет |
| `getOrder` → `undefined` (transitional) | `AccountReconciliationUnresolvedOrderError` | `UNRESOLVED_ORDER` | нет |
| `getOrder(X)` / `getOrderState(X)` вернул `Y` | `AccountReconciliationValidationError` (`ORDER_ID_MISMATCH`) | `VALIDATION_FAILED` | нет |
| шина подтвердила, проектор исхода не записал (целевой путь) | `AccountReconciliationCorrectionNotAppliedError` | `CORRECTION_NOT_APPLIED` | обработано шиной, не применено |
| состояние отвергло снимок | `AccountReconciliationValidationError` (`CORRECTION_REJECTED`) | `VALIDATION_FAILED` | опубликовано, не применено |
| шина не приняла коррекцию либо упал уже стоявший backlog (чужой `messageId`) | `AccountReconciliationPublishError` | `PUBLISH_FAILED` | не поставлено в очередь, не применится |
| снимок устарел | `AccountReconciliationVersionConflictError` | — (не отказ) | опубликовано, не применено |
| reconciler бросил исключение вместо `Err` (дефект) | исключение как есть — promise `request()` отвергнут | `RECONCILER_DEFECT` (пишет координатор) | — |

## Планирование: `AccountReconciliationCoordinator`

Per-account single-flight с dirty-флагом `requestedAgain`:

```text
request(A) ──► проход A#1
request(A) ─┐
   … ×10    ├► requestedAgain = true — параллельных проходов нет
request(A) ─┘
               A#1 завершён ──► ОДИН свежий проход A#2
                                (запросы во время A#2 → A#3, …)
request(B) ──► B#1 идёт параллельно с A — аккаунты независимы
```

Запрос, пришедший во время прохода, этим проходом обслужен быть не может — тот
уже начал читать источник раньше него. Поэтому `request()` отдаёт исход
ПЕРВОГО прохода, начавшегося после запроса. Ключ аккаунта — `VenueId` +
canonical `accountIdToString` на вложенных `Map`, как в `AccountHotState`.

При конфликте версий ожидающие переходят к свежему проходу — полностью
новому: новый снимок, новый запрос к площадке, новый план. Серия конфликтов
подряд ограничена `maxConsecutiveVersionConflicts` (по умолчанию
`DEFAULT_MAX_CONSECUTIVE_VERSION_CONFLICTS = 3`): аккаунт, который живой контур
меняет быстрее, чем источник отвечает, иначе держал бы координатор в
бесконечной петле запросов. По исчерпании ожидающие получают конфликт;
`READY` аккаунт становится `DEGRADED` (`VERSION_CONFLICTS_EXHAUSTED`), иные
статусы не меняются. Это предохранитель, а не каденция.

### Scope запроса

`request(venueId, accountId, trigger, scope?)` принимает
`AccountVenueStateScope` (по умолчанию `EMPTY_RECONCILIATION_SCOPE` — только
account-wide факты: collateral и `openOrders`). Проход обслуживает всех
ожидающих сразу, поэтому его scope — объединение scope всех ожидающих (без
повторов, по `String(marketId)` / `assetIdToString`). Объединение
пересчитывается для каждого прохода цепочки — CAS-повтора и проверочного —
так что запрос, присоединившийся во время прохода, свой scope не теряет.

Scope запроса копируется и замораживается в момент `request()`, а не когда
очередь до него дойдёт: массивы принадлежат вызывающему, и если он поменяет
их, пока запрос ждёт, проход всё равно проверит то, что было запрошено.

### Один координатор на аккаунт

Single-flight и coalescing работают ВНУТРИ экземпляра координатора. Два
координатора одного аккаунта сверяли бы его параллельно, и health у каждого
был бы свой. Поэтому composition root обязан держать ОДИН координатор на
аккаунт (и один reconciler на координатор: целевой либо transitional,
fallback между ними нет). Глобального реестра пакет не заводит: это
гарантия сборки рантайма, а не runtime-проверка.

### Проверочный проход после коррекции

Коррекция ещё ничего не подтвердила. После `CORRECTION_APPLIED` /
`PARTIALLY_CORRECTED` координатор делает свежий проверочный проход для тех
же ожидающих — существующим механизмом `requestedAgain`, без таймеров.
Например, отмена пропавшей заявки: проход 1 отменяет её (резерв по позднему
ответу не подтверждён), проход 2 снимает резерв по `openOrders`, проход 3 —
`NO_OP` → `READY`.

`READY` коррекция снимает СРАЗУ, а не после исчерпания проверок: прежнее
подтверждение относится к версии, которой больше нет, а проверочный проход
может секундами ждать площадку. Всё это время health — `DEGRADED`
(`VERIFICATION_PENDING`):

```text
READY → расхождение → коррекция записана → DEGRADED (VERIFICATION_PENDING)
      → проверочный проход ждёт REST    → DEGRADED (VERIFICATION_PENDING)
      → verified NO_OP на текущей версии → READY
```

Число таких проходов подряд ограничено `maxVerificationPasses` (по умолчанию
`DEFAULT_MAX_VERIFICATION_PASSES = 3`). Исчерпан — ожидающие получают исход
последнего прохода, health остаётся `DEGRADED` (`VERIFICATION_PENDING`). `DEFERRED`
повторного прохода НЕ запускает: устойчивое расхождение ждёт следующего
триггера, без busy loop.

### Устойчивые расхождения

Необъяснённую разницу полного collateral или количества актива `AccountReconciler`
подтверждает накоплением между независимыми запросами: та же разница при тех
же условиях, не меньше `minObservations` раз (по умолчанию 2) и не чаще
`minIntervalMs` (по умолчанию 60 секунд). Это отдельный механизм: ни
проверочный проход, ни повтор после конфликта версий наблюдением не
становятся.

```text
запрос 1 (t = 0)      100 против 150 → DEFERRED, AWAITING_CONFIRMATION → DEGRADED
запрос 2 (t = 2 мин)  то же самое    → коррекция → проверочный проход → READY
```

Правила, причины сброса, модель инвентаря и защита от опоздавших сделок —
`docs/guides/account-persistent-discrepancies.md`.

Итог `request()` — исход ПОСЛЕДНЕГО прохода цепочки; `appliedCorrections` —
все коррекции, записанные за цепочку, `handlerFailures` — отказы соседних
обработчиков после записи. Отказ цепочки (`ok: false`,
`AccountReconciliationRequestFailure`) несёт `appliedCorrections` ВСЕГДА:
если коррекция записана, а проверочный проход не прочитал площадку или серия
конфликтов исчерпана, состояние уже изменилось, и вызывающий обязан это
знать. Пустой список — ни одна коррекция не записана.

### Актуальность подтверждённой версии

Reconciler проверяет версию перед возвратом `NO_OP`, но между возвратом и
записью health — асинхронная граница:

```text
снимок v10 → площадка подтверждает v10 → reconciler: версия 10, NO_OP
                                       → живая мутация → v11
                                       → координатор пишет health
```

Поэтому координатор сверяет `pass.accountVersion` с текущей версией
(`accountState` в его опциях) ОДНИМ синхронным участком с записью `READY`.
Не совпала — это конфликт версий: ожидающие переходят к свежему проходу (в
счёт `maxConsecutiveVersionConflicts`). `READY` записывает, ЧТО подтверждено:
`verifiedAccountVersion` и `verifiedScope`.

Таймеров нет. Причина запроса — `AccountReconciliationTrigger`
(`STARTUP` | `PERIODIC` | `RECONNECT` | `MANUAL` | `INCONSISTENCY`) — только
запоминается в health; когда какую запрашивать, решает будущий runtime.

## Health

Отдельное состояние пакета — не в `AccountHotState` и не в `Portfolio`:
проекция строится только из событий, а health — результат наших попыток эти
события подтвердить.

```text
INITIALIZING  подтверждающей сверки ещё не было (так же — для незнакомого аккаунта)
READY         последняя завершённая сверка ПОДТВЕРДИЛА согласованность на
              версии verifiedAccountVersion с покрытием verifiedScope:
              verified NO_OP (transitional: принятый шиной снимок старого
              источника), и эта версия была текущей в момент записи
DEGRADED      согласованность не подтверждена (в т.ч. коррекция записана и
              ждёт проверочного прохода)
UNHEALTHY     последняя завершённая сверка технически отказала, или
              reconciler бросил исключение
```

Успешно вычисленный план — не восстановленный аккаунт. Коррекция, даже
полная, `READY` не ставит — его ставит только свежий проход, который сам
подтвердил согласованность. Health аккаунтов независим.

`READY` привязан к версии, но последующие живые мутации его не снимают:
запрещать ли торговлю после каждой WS-мутации — отдельная политика будущего
RiskGuard, который сравнит текущую версию аккаунта с `verifiedAccountVersion`.
`lastSuccessAt`, `verifiedAccountVersion` и `verifiedScope` обновляются только
вместе и вне `READY` остаются историей последней подтверждающей сверки.

| событие | status | поля |
| --- | --- | --- |
| начат проход | не меняется | `lastAttemptAt`, `lastTrigger` |
| verified `NO_OP`, версия всё ещё текущая | `READY` | `lastSuccessAt`, `verifiedAccountVersion`, `verifiedScope`; поля отказа и неполноты сняты |
| verified `NO_OP`, версия уже ушла | **не меняется** | как конфликт версий — свежий проход |
| `DEFERRED` | `DEGRADED` | `lastIncompleteAt`, `incompleteReason: DEFERRED`, `deferralReasons`; `lastSuccessAt` не меняется |
| любой успешный проход | — | `unresolvedFills` — исполнения, с которыми локальный учёт не согласован; список заменяется целиком, отказ его не трогает |
| `NO_OP`, локальные позиции вне scope | `DEGRADED` | `incompleteReason: INCOMPLETE_SCOPE` |
| `NO_OP`, активы живых SELL вне scope | `DEGRADED` | `incompleteReason: UNVERIFIED_ASSETS` |
| коррекция записана (сразу, до проверочного прохода) | `DEGRADED` | `incompleteReason: VERIFICATION_PENDING`, `deferralReasons` |
| серия конфликтов исчерпана у `READY` | `DEGRADED` | `incompleteReason: VERSION_CONFLICTS_EXHAUSTED` |
| отказ | `UNHEALTHY` | `lastFailureAt`, `failureCode`, `failureReason` |
| reconciler бросил исключение | `UNHEALTHY` | `failureCode: RECONCILER_DEFECT`; ожидающие получают отвергнутый promise |
| конфликт версий | **не меняется** | только `lastAttemptAt` (свежий проход) |
| отказ соседнего обработчика после записи коррекции | **не меняется** | `lastHandlerFailureAt`, `lastHandlerFailureReason` (история, успех их не снимает) |

Время — только от инъецированного `IClock`; `Date.now()` и `new Date()` в коде
пакета нет (это проверяет `boundary.test.ts`). Health — текущее состояние, а
не история попыток; персистентности нет.

## Пример

```typescript
import {
  AccountReconciler,
  AccountReconciliationCoordinator,
} from '@polymarket/account-reconciliation';

const reconciler = AccountReconciler.create({
  source,                          // IAccountVenueStateSource
  eventBus,                        // та же IEventBus, что у живого контура
  accountState: projector.state(), // AccountHotStateView — только чтение
  corrections: projector,          // исходы коррекций самого проектора
  metadata,                        // MessageMetadataGenerator рантайма
  clock,                           // интервал между наблюдениями и момент границы
  collateralDecimals: 6,           // pUSD: on-chain decimals() = 6
  // persistence: { minObservations: 2, minIntervalMs: 60_000, maxClockSkewMs: 5_000 } — по умолчанию
});
// Один координатор на аккаунт — гарантия composition root.
const coordinator = AccountReconciliationCoordinator.create({
  reconciler,
  accountState: projector.state(), // актуальность версии перед READY
  clock,
});

const result = await coordinator.request(venueId, accountId, 'STARTUP', {
  marketIds: [marketId],
  assets: [upAsset, downAsset],
  assetMarkets: [
    { asset: upAsset, marketId },
    { asset: downAsset, marketId },
  ],
});
if (result.ok && result.value.verified) {
  // состояние подтверждено площадкой на result.value.accountVersion
} else if (!result.ok && result.appliedCorrections.length > 0) {
  // проверка не удалась, но коррекции уже записаны в состояние
}
coordinator.health().get(venueId, accountId).status; // 'READY' | 'DEGRADED' | 'UNHEALTHY' | 'INITIALIZING'
```

## Известные ограничения

- **Не всякое устойчивое расхождение подтверждается.** Рядом с заявкой без
  ответа площадки, сделкой в полёте, конфликтом фактов или неподтверждённым
  резервом повторение ничего не доказывает, и разница остаётся `DEFERRED`
  сколько угодно проходов.
- **Опоздавшая сделка, эффект которой мог уже войти в принятую величину, не
  применяется.** Если всё остальное совпало с площадкой, аккаунт `READY`, а
  сделка видна в `health.unresolvedFills` — и тогда, когда площадка её больше не
  показывает. Перезапуск процесса список не переживает.
- **ACC-05 (старый `OPEN` после `CANCELED`)** — на этапе подключения
  источника приватных событий.
- **Защитная проверка `unresolvedOrders` в `verified`.** План при
  неразрешённой заявке всегда откладывает её (`DEFERRED`), поэтому через
  настоящий план эта проверка не наблюдаема; она держит инвариант, если план
  изменится.

- **Чужой упавший backlog делает проход `UNHEALTHY`.** Если перед коррекцией
  в очереди упало чужое событие (например, коррекция другого аккаунта с
  конфликтом версий), коррекция не публикуется и проход получает
  `PUBLISH_FAILED`. Это fail closed: состояние не подтверждено; следующий
  запрос сверки делает свежий проход.
- **Живой контур по-прежнему на `publish()`.** Как он реагирует на отказ
  приватной публикации — открытый вопрос контура (см. `AccountStateProjector`),
  он обязан быть решён fail-closed до включения Strategy/Execution.
- **Локальный `APPLIED`, которого нет в `getFills()`,** не интерпретируется:
  ни откат, ни отказ. Порт не даёт «спросить исполнение по id», а список
  исполнений источника может быть окном, а не полной историей.
- **Согласованность снимка между вызовами** (портфель прочитан до исполнения,
  список исполнений — после) порт не гарантирует — это свойство адаптера.

## Что реализовано и что нет

| реализовано | не реализовано |
| --- | --- |
| узкий canonical-порт `IAccountReconciliationSource` + `TransitionalAccountReconciler` (transitional) | Polymarket REST-адаптер, SDK, DTO в этом пакете |
| target-граница `IAccountVenueStateSource` + `AccountVenueStateScope` + `Authoritative*State` | построение scope в runtime, модель неатрибутированного инвентаря, accounting health |
| state matcher `matchAccountState` + `captureAccountSnapshot` | multi-pass confirmation устойчивых расхождений, правило округления резерва BUY |
| план коррекции `planAccountCorrection`: импорт исполнений и внешних заявок, откат `FAILED`, резервы, отложенные причины | откат при последующих исполнениях инструмента (сейчас — отказ), раздельные пакеты по активам |
| `AccountReconciler` — целевой проход: снимок → площадка → matcher → адресные запросы → план → коррекция; исход по проектору | таймеры, cron, production-каденция |
| координатор: слияние scope (копия при постановке в очередь), проверочные проходы, `DEGRADED` сразу после коррекции, проверка версии перед `READY`, `appliedCorrections` и в отказе | удаление transitional-пути, реестр «один координатор на аккаунт» (гарантия composition root) |
| событие `TRADING_ACCOUNT_RECONCILED` с CAS | startup/runtime wiring, CLI |
| атомарная коррекция в `AccountStateProjector` / `AccountHotState` | private WebSocket reconciliation |
| семантика заявок и исполнений | персистентный health / снимок |
| health: `INITIALIZING` / `READY` / `DEGRADED` / `UNHEALTHY`, `verifiedAccountVersion` / `verifiedScope`, `INCOMPLETE_SCOPE`, отказы соседних обработчиков, `RECONCILER_DEFECT` | metrics exporter, dashboard, политика RiskGuard «READY устарел после WS-мутации» |
| per-account single-flight координатор | Strategy, TradingContext, Risk, Execution |
| `FakeAccountReconciliationSource`, `FakeAccountVenueStateSource` (test-only) и тесты | |

## Тесты

| файл | что покрывает |
| --- | --- |
| `authoritativePass.test.ts` | целевой проход на настоящих шине/проекторе/состоянии/matcher/плане (fake только площадка): снимок до первого `await`, scope источнику, `NO_OP` без события, отказ и исключение источника, отказ matcher-а с исходной ошибкой, `getOrderState` только по `ordersToLookUp` (и для терминальной с `FAILED`), `undefined` → без отмены, чужой `OrderId`, отказ запроса, поздний ответ не в `openOrders`; коррекция → одна мутация, версия +1; CAS; устаревшие `NO_OP`/`DEFERRED`; повтор без мутации; отложенные не теряются; INT-01: проектор остановлен → `AccountReconciliationCorrectionNotAppliedError`, упал соседний обработчик → запись сохранена, `handlerFailure` |
| `authoritativeCoordinator.test.ts` | сквозные сценарии (пропущенный fill → `READY`; пропавшая заявка → `CANCELED` → резерв → `READY`; гонка снимка с живой мутацией; устойчивый `DEFERRED` без busy loop); health 25–34 (`READY` только после verified, `DEGRADED`-причины, `lastSuccessAt`, независимость); INT-01 на уровне health; параллельность (с исходами обоих аккаунтов), слияние scope (в т.ч. при CAS-повторе), пределы проверочных проходов и конфликтов, дефект reconciler-а; подтверждённая доставка на целевом пути |
| `readiness.test.ts` | готовность по health (ревью MR #124): коррекция снимает `READY` сразу — `DEGRADED` (`VERIFICATION_PENDING`), пока проверочный проход ждёт площадку; дефект reconciler-а → `UNHEALTHY` (`RECONCILER_DEFECT`); `READY` пишет `verifiedAccountVersion`/`verifiedScope`; живая мутация между возвратом прохода и записью health → свежий проход, а не `READY` по старой версии; позиция вне scope → `INCOMPLETE_SCOPE`; scope копируется при постановке в очередь; отказ цепочки после записанной коррекции несёт `appliedCorrections` |
| `reconciliationPass.types.test.ts` | compile-time: коррекция и `DEFERRED` не бывают `verified`, `NO_OP` без `event`, коррекция без `event` и исход без `accountVersion` не компилируются; отказ запроса координатора без `appliedCorrections` не собирается |
| `reconciler.test.ts` | (transitional) ровно одно событие на успех; отказ каждого обязательного чтения → события нет; исключение адаптера; `getOrder` для отсутствующих открытых; `undefined` → `UnresolvedOrder`; `PENDING` как открытая; `ORDER_ID_MISMATCH`; `CORRECTION_REJECTED` |
| `coordinator.test.ts` | single-flight (10 запросов → один свежий проход), цепочка проходов, независимость аккаунтов, CAS-гонка v10 → v11 со свежим проходом, предел конфликтов, дефект reconciler'а |
| `health.test.ts` | все переходы статуса, времена из `PaperClock`, no-op → `READY`, конфликт ≠ `UNHEALTHY`, независимость аккаунтов |
| `publish.test.ts` | классификация исходов `publishConfirmed()` на stub-шине (обычный `publish()` в ней бросает) для ОБОИХ путей. Transitional: переполнение, исключение, critical-ошибка чужого события (другого типа и чужой `TRADING_ACCOUNT_RECONCILED` по `messageId`), конфликт по классу. Целевой (исход проектора задаёт stub-представление): переполнение и исключение шины, отказ сборки metadata, чужая critical-ошибка → `PUBLISH_FAILED`; шина `Ok` без исхода проектора → `CORRECTION_NOT_APPLIED`; `REJECTED` конфликтом — по классу, иначе — `CORRECTION_REJECTED`; `APPLIED` + отказ соседа → коррекция записана, отказ в `handlerFailures` |
| `confirmedDelivery.test.ts` | настоящая шина: A держит drain — B не резолвится и не `READY` до обработки своей коррекции; конфликт A не достаётся B; упавший чужой backlog — коррекция B не встаёт в очередь и не применяется позже; отказ другого события после B в том же drain — исход B успешен |
| `venueState.types.test.ts` | compile-time контракт target-границы: состояние — ровно `collateralBalance`/`assetBalances`/`openOrders`/`recentFills` (`positions`, `fills`, `available` не компилируются), `Portfolio` — не состояние площадки; scope — ровно `marketIds`/`assets`, лимита исполнений нет, `CURRENCY` запрещён, `getAccountState` принимает scope; fake-источник: `scope [YES, NO]` → `[{ YES, 5 }, { NO, 0 }]` — ноль явно, актив вне scope не возвращается, collateral и `openOrders` от scope не зависят, `recentFills` только на рынках scope; SELL вне scope видна в `openOrders` без баланса своего актива, пока вызывающий не расширит scope; баланс — ровно `asset`/`quantity`, без `lots`; outcome-актив — `OUTCOME_TOKEN`/`POLYMARKET_CTF_TOKEN` (состав закреплён); в `openOrders` только `OPEN`/`PARTIALLY_FILLED`, а `getOrderState` отдаёт полный статус; фикстура заявки согласована с инвариантами; `PENDING` не authoritative; заявка валидна без локальных полей; без `tradeStatus`, голый `Fill` и `Fill[]` не компилируются; нет оси происхождения, заявка и исполнение неизвестного инициатора валидны; у порта ровно `getAccountState`/`getOrderState`, операции ошибки = методы порта |
| `matchAccountState.test.ts` | правила сравнения collateral, резервов, активов, заявок и исполнений; сделки в полёте (объяснимые и нет, с комиссией); `provenance: UNKNOWN`; округление → `UNDETERMINED`; отказы входа; детерминизм при повторе и перестановке; вход не мутируется — см. `docs/guides/account-state-matcher.md` |
| `planAccountCorrection.test.ts` | что безопасно применить: no-op, пропущенные BUY/SELL, исполнение без заявки, подтверждение без повторной экономики, откат BUY с комиссией и SELL по FIFO, отказ при последующих исполнениях, полёт, конфликты, внешние заявки, отмена в два прохода, частичное исполнение, scope, округление, равные резервы, неизвестный провенанс, двойной эффект, зависимости, детерминизм — см. `docs/guides/account-correction-plan.md` |
| `persistentDiscrepancy.test.ts` | подтверждение разницы: накопление и интервал, идентичность и перестановка входа, сбросы, случаи, где повторение ничего не доказывает |
| `matchBaseline.test.ts` | matcher и исполнения раньше принятой величины |
| `unresolvedFills.test.ts` | список неразобранных исполнений: наблюдение площадки отдельно, вывод «разобрано» отдельно |
| `adoptionPlan.test.ts` | план принятия величин: деньги, активы, резервы, остаток рядом с известными сделками, опоздавшие сделки и откаты |
| `persistentReconciliation.test.ts` | сквозной путь двух проходов через настоящие шину и проектор: `DEGRADED` → коррекция → проверка → `READY`; сбросы, CAS, повторная доставка, живые сделки после коррекции |
| `correctionIntegration.test.ts` | сквозной путь через настоящие шину и проектор: пропущенный `FILL_APPLIED` → план → коррекция → повторный matcher чист; откат SELL после живого `FILL_APPLIED`; атомарность, CAS, одна версия, повтор, изоляция аккаунтов |
| `boundary.test.ts` | нет зависимостей на infrastructure; закрытый список импортов; контракт состояния площадки зависит только от ids/value-objects/timestamp/order/fill/result; нет `@polymarket/client`/`@polymarket/bindings`/`@polymarket/clob-client`/`@polymarket/order-utils`, HTTP-библиотек, путей `infrastructure`/`apps/pnl`/`legacy-bot`; нет часов, таймеров, `JSON.stringify`, HTTP |

`FakeAccountVenueStateSource` (`__tests__/helpers/`) — fake площадки для
целевого пути: мир аккаунта (collateral, балансы, `openOrders`, исполнения,
ответы `getOrderState`), отдаёт балансы ровно по активам scope (ноль явно) и
исполнения по рынкам scope, считает вызовы, scope и пик параллельности,
умеет отказ (`Err` или исключение) и удержание следующего вызова.
`venueRuntime.ts` собирает вокруг него целевой reconciler и координатор, а
`runtime.ts` — transitional-рантайм вокруг `FakeAccountReconciliationSource`.
Общее у них — часы, шина, запущенный проектор, metadata, наблюдатель
коррекций и публикация живых событий — собирает один каркас
`runtimeScaffold.ts`, чтобы проводка менялась в одном месте.

`FakeAccountReconciliationSource` (`__tests__/helpers/`) задаёт данные по
аккаунтам, отказы (`Err` или исключение), удержание следующего вызова до
`release()` с сигналом `entered` и считает вызовы и пик одновременных вызовов
по методу.
