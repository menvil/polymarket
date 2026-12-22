# Portfolio Entity

## Обзор

Portfolio — immutable aggregate root, управляющий балансом и открытыми позициями трейдера в системе Polymarket.

## Почему так сделано?

### 1. Balance VO вместо `cash + reservedCash`

**Проблема**: Прежний Portfolio хранил `cash: Money` и `reservedCash: Money` отдельно. Это дублировало логику инвариантов (available >= 0, reserved >= 0, одинаковая валюта) и требовало ручной синхронизации двух полей.

**Решение**: Единое `balance: Balance` инкапсулирует оба значения и предоставляет атомарные операции через `BalanceService`:

```typescript
// Вместо:
public readonly cash: Money;
public readonly reservedCash: Money;

// Стало:
public readonly balance: Balance;
// balance.available() — свободные средства
// balance.reserved() — зарезервированные средства
// balance.total()    — сумма (derived)
```

### 2. `ReadonlyMap<InstrumentId, Position>` вместо строковых ключей

**Проблема**: `positions: Record<string, Position>` допускал передачу любой строки как ключа. Ошибки (например, перепутать `orderId` с `instrumentId`) не ловились компилятором.

**Решение**: Typed ключ `InstrumentId` — branded type. Компилятор различает его от других строк.

### 3. Позиция меняется только исполнением

**Проблема**: сначала было три метода — `addPosition` / `updatePosition` /
`removePosition`, — требовавших знать текущее состояние позиции перед вызовом.
Их свели к одному `upsertPosition(position)`.

Этого оказалось мало. Публичный `upsertPosition()` позволял менять позицию, не
трогая токены и деньги, — то есть выводить агрегат из согласованного состояния
одним законным вызовом.

**Решение**: публичного пути к позиции нет вовсе. `upsertPosition()` приватен и
возвращает КАРТУ, а не портфель: собрать портфель можно только вместе с
деньгами и токенными балансами.

Позиция появляется, растёт и закрывается исполнением —
`applyFill(fill, { positionId, reservedNotional })` — и возвращается назад
только его точным откатом — `revertFill(fill, positionBefore)`. Единственное
исключение — принятие величины площадки (см. [Принятие
величин](#принятие-величин-площадки)), и оно меняет позицию вместе с токенами. Нормализация
сохранена: закрытая позиция удаляется из карты, а не остаётся с нулём.

**Откат — не встречная сделка.** Откат SELL встречной покупкой создал бы
новый лот по цене продажи и оставил бы реализованный PnL. `revertFill`
возвращает позицию ДО исполнения (её хранит запись исполнения в приватном
состоянии аккаунта). Принять её на веру нельзя, поэтому агрегат применяет к
ней исполнение тем же шагом, что `applyFill` (`_positionAfterFill`), и
требует совпадения с текущей позицией по `samePositionState`:

```text
лоты 10 @ 0.40 (комиссия 0.1) + 10 @ 0.60
SELL 15 @ 0.70, комиссия 0.2   → 5 @ 0.60, PnL 3.5, available +10.3
revertFill(sell, позиция до)   → 10 @ 0.40 (0.1) + 10 @ 0.60, PnL 0, available −10.3
позицию меняли после продажи   → Err: состояние до исполнения не доказать
```

Деньги отката — минус нетто-поток исполнения (BUY: +номинал +комиссия; SELL:
−(номинал − комиссия), fail-closed). Резервы `revertFill` не трогает.

### 4. Валюация вынесена в отдельные функции

**Проблема**: Расчёт стоимости требует текущих котировок — внешних данных, которых нет в доменном состоянии Portfolio.

**Решение**: `getTotalValue` и `getTotalUnrealizedPnL` — standalone-функции, принимающие итерируемые позиции + провайдер цен:

```typescript
// В Portfolio (НЕТ):
getTotalValue(prices: Map<InstrumentId, OutcomePrice>): Money

// Функции из @polymarket/portfolio (ЕСТЬ):
getTotalValue(portfolio.getPositions(), getPrice, 'USDC')
```

### 5. `tokenBalances` — токены по инструментам, доступные и зарезервированные

**Проблема**: При размещении SELL ордера outcome-токены не резервировались. Это приводило к:

- `BalancePolicy` видел полную позицию без учёта открытых SELL ордеров → **двойная продажа**
- При отмене SELL ничего не освобождалось
- При fill SELL резервация не снималась

**Решение**: `tokenBalances: ReadonlyMap<InstrumentId, TokenBalance>` — симметрично
`balance.available`/`balance.reserved` для USDC.

```typescript
// Баланс USDC (BUY):
balance.available()  // USDC доступно
balance.reserved()   // USDC под открытые BUY ордера

// Токены (SELL):
availableTokens(id)  // токены доступно
reservedTokens(id)   // токены под открытые SELL ордера
```

**Хранятся ОБЕ части, а не одна.** Прежний `availableTokenQuantity(id)`
вычислял доступное как `position.quantity − reserved` и при отрицательном
результате молча зажимал в ноль — то есть нарушенный инвариант не просто не
ловился, а маскировался.

### Инварианты агрегата

Проверяются в единственной точке — и в мутаторах, и в `Portfolio.create()`.
Второе существенно: иначе оставался бы публичный вход, через который агрегат
собирается сразу несогласованным, а первая же мутация отвергала бы состояние,
которое сама не создавала.

**Количество:**

```text
Position.quantity == TokenBalance.available + TokenBalance.reserved
```

**Структура:** ключ карты обязан совпадать с идентичностью самой записи.
Разойдись он с ней, поиск по инструменту вернул бы чужой объект.

**Владение:** позиция, токенный баланс и денежный баланс принадлежат тому же
аккаунту, что и портфель; токенный баланс — той же площадке, что и денежный.

**Присутствие:** инструмент существует ⟺ существуют ОБЕ половины, обе
ненулевые. Односторонняя запись — расхождение даже при нулевом количестве:
мутаторы нормализуют ноль в отсутствие, и принимать состояние, которого они не
производят, значит впустить набор, из которого сами не выйдем.

Резервация — перекладывание, а не расход: количество позиции при ней не
меняется.

**Этап 3 плана миграции**: внутреннее хранилище переведено с голого `Decimal` на `Quantity`
VO — по ADR (`docs/architecture/boundary-contract.md`, Решение 1) `Decimal` легитимен
только внутри `value-objects`/`math`. `Quantity.of()` не имеет инварианта на минимальное
значение (только NaN/finite/non-negative — прежняя формулировка "требует >= 0.0001" была
неточной, путала с диапазоном `OutcomePrice`), поэтому оборачивание безопасно для любого
неотрицательного остатка резервации.

Прежняя оговорка про `Decimal` на публичных сигнатурах устарела вместе с теми
вызывающими: `reserveTokens()`/`releaseTokens()` принимают `Quantity`, а
`availableTokens()`/`reservedTokens()` его возвращают. Тех «30+ вызывающих в
`apps/bot/strategies` и `application/use-cases`» больше не существует — контур
уехал в `legacy-bot/trading-contour-reference/`.

### 6. Канонический `Position`, а не интерфейс

Здесь описывалась структурная типизация через интерфейс `IPosition`, чтобы
`Portfolio` не зависел от пакета позиции напрямую.

**Решение отменено.** У интерфейса была ровно одна реализация — `SimplePosition`,
плоская пара «количество + средняя цена» без лотов. Абстракция при единственной
реализации ничего не давала, зато позволяла тестам подставлять структурные
заглушки и проверять `Portfolio` против объекта, которого в проде не существует.

Теперь портфель хранит канонический `Position` — с лотами, FIFO-закрытием и
VWAP:

```typescript
readonly positions: ReadonlyMap<InstrumentId, Position>;
```

Экономику позиции считает сама позиция: закрытие лотов, `realizedPnL`,
`averageEntryPrice`. Портфель отвечает за согласованность денег, позиций и
токенов — и ни за что сверх этого.

Вернуть интерфейс стоит только если появится реальная граница подмены; принцип
«у сущности должен быть интерфейс» сам по себе такой границей не является.

### 7. `applyCredit()` вместо прямой манипуляции с балансом

**Проблема**: Внешний код мог напрямую вычислять новый available и создавать Balance, обходя инварианты.

**Решение**: `applyCredit(amount)` — единственный способ зачислить средства. Делегирует в `BalanceService.credit()`.

---

## Структура

```
packages/domain/entities/portfolio/
└── src/
    ├── Portfolio.ts                    # Aggregate root
    ├── portfolioBaseline.ts            # Моменты, на которые величины приняты у площадки
    ├── value-objects/
    │   ├── PortfolioId.ts              # Branded type
    │   └── index.ts
    ├── services/
    │   └── PortfolioValuationService.ts # getTotalValue, getTotalUnrealizedPnL
    └── index.ts
```

---

## Валюта портфеля: один денежный collateral

### Проблема

`Portfolio` знал только `USDC`, а collateral Polymarket CLOB V2 — `pUSD`
(Polymarket USD). Деньги аккаунта выражались в USDC как временный
компромисс, и в двух местах агрегат молча переписывал валюту:

- `applyDirectDebit` строил результат как `Money.of(…, 'USDC')`;
- `applyFill` переводил комиссию и нетто-поток `Fill` в `Money` валюты
  портфеля, не сверив `fill.settlementAssetId`, — USDC-исполнение прошло бы
  у pUSD-портфеля как pUSD.

### Решение

Один `Portfolio` — один денежный collateral. Валюта задаётся балансом, и
каждая денежная операция обязана быть в ней же:

```text
Portfolio
└── Balance
    ├── available: Money(pUSD)
    └── reserved:  Money(pUSD)      инвариант: available.currency == reserved.currency
```

| Операция | В валюте портфеля | В другой валюте |
|---|---|---|
| `reserveForOrder` / `releaseReservation` | Ok | `InvalidBalanceError` (`CURRENCY_MISMATCH`) |
| `applyDebit` / `applyCredit` | Ok | `InvalidBalanceError` |
| `applyDirectDebit` | Ok (best-effort по сумме) | `InvalidBalanceError` |
| `applyFill` (settlement `CURRENCY:<валюта>`) | Ok | `PortfolioOperationError` |

Шаги `applyFill`:

1. Владелец и площадка исполнения.
2. **Валюта расчёта**: `fill.settlementAssetId` — `CURRENCY` той же валюты,
   что и баланс. Иначе отказ — ДО любой арифметики.
3. Только после этого суммы `Fill` (комиссия, нетто-поток) переводятся в
   `Money` валюты портфеля. Ненулевая комиссия уже в валюте расчёта
   (инвариант `Fill`), `reservedNotional` проверяет `unfreezeReserved`.

```mermaid
flowchart TD
    F[applyFill] --> O{fill.accountId / venueId свои?}
    O -->|нет| E1[Err]
    O -->|да| C{settlement = CURRENCY:валюта портфеля?}
    C -->|нет| E2["Err: fill settles in CURRENCY:USDC, portfolio balance is in pUSD"]
    C -->|да| M[суммы Fill → Money валюты портфеля → баланс, позиция, токены]
```

Мультивалютного портфеля нет, курса тоже. Старые портфели не мигрируются:
USDC-портфель остаётся USDC и не принимает pUSD-исполнения Polymarket.

```typescript
import { POLYMARKET_COLLATERAL_CURRENCY } from '@polymarket/fill';

const balance = Balance.of(
  Money.of(new Decimal(100), POLYMARKET_COLLATERAL_CURRENCY),
  Money.ZERO.pUSD,
  accountId,
  venueId,
);
const created = Portfolio.create({ id, accountId, balance });
if (!created.ok) throw created.error;
const portfolio = created.value;

portfolio.reserveForOrder(Money.of(new Decimal(20), 'pUSD')); // Ok(Portfolio)
portfolio.reserveForOrder(Money.of(new Decimal(20), 'USDC')); // Err(CURRENCY_MISMATCH), portfolio не изменён
```

Подробно: `docs/guides/polymarket-collateral-currency.md`.

## Жизненный цикл баланса

### Деньги (BUY ордера) — в валюте баланса (USDC или pUSD)

```
reserveForOrder(amount)    →  available -= amount, reserved += amount
releaseReservation(amount) →  available += amount, reserved -= amount
applyDebit(amount)         →  reserved -= amount  (низкоуровневое списание резерва)
applyCredit(amount)        →  available += amount (зачисление при SELL fill)
```

`applyDebit` — низкоуровневая операция `Balance`. `Portfolio.applyFill` для BUY
её не использует: он освобождает резервацию заявки (`reservedNotional`) и
списывает из available собственный нетто-поток `Fill` — номинал по цене сделки
плюс комиссия (см. ниже).

| Метод | Сценарий использования |
|-------|----------------------|
| `reserveForOrder(amount)` | Размещение BUY ордера — заморозить деньги |
| `releaseReservation(amount)` | Отмена BUY ордера — вернуть деньги |
| `applyDebit(amount)` | Низкоуровневое списание из reserved (BUY fill идёт через `Portfolio.applyFill`) |
| `applyCredit(amount)` | SELL fill — зачислить выручку |

### Outcome-токены (SELL ордера)

```
reserveTokens(id, qty)  →  available -= qty, reserved += qty
releaseTokens(id, qty)  →  reserved -= qty, available += qty
availableTokens(id)     →  хранимая часть, НЕ вычисляемая
reservedTokens(id)      →  хранимая часть
```

| Метод | Сценарий использования |
|-------|----------------------|
| `reserveTokens(id, qty)` | Размещение SELL ордера — заморозить токены |
| `releaseTokens(id, qty)` | Отмена SELL — освободить токены |
| `applyFill(fill, params)` | Исполнение — деньги, позиция и токены разом |
| `revertFill(fill, positionBefore)` | Точный откат исполнения, доказанный повтором его шага |
| `adoptInstrumentQuantity(params)` | Подтверждённое площадкой количество, которое исполнениями не объяснить |
| `adoptCollateralTotal(total, observedAt)` | То же для полного collateral |
| `isRealizedPnLComplete(id)` | Известен ли итог инструмента целиком, в том числе после закрытия |
| `availableTokens(id)` / `reservedTokens(id)` | Чтение хранимых частей |

**Жизненный цикл SELL ордера (симметрия с BUY):**

```
BUY  order placed:    reserveForOrder(notional)  → деньги available → reserved
BUY  fill received:   applyFill(fill, { positionId, reservedNotional })
                                                 → reserved −reservedNotional → available,
                                                   available −(номинал по цене сделки + комиссия)
BUY  order cancelled: releaseReservation(remainingReservation) → остаток резерва → available
SELL order placed:    reserveTokens(id, qty)     → токены available → reserved
SELL fill received:   applyFill(fill, { positionId })
                                                 → reserved −size, available +(номинал−комиссия)
SELL order cancelled: releaseTokens(id, qty)     → reserved → available
```

При отмене BUY освобождается только **остаток** резервации заявки: часть уже
снята исполнениями (`reservedNotional` каждого `applyFill`). Освобождение полного
номинала после частичного исполнения превысило бы резерв
(`INSUFFICIENT_RESERVED`).

**BUY: снятие резервации и оплата — разные суммы.** Резервация держалась по
цене ЗАЯВКИ, а оплачивается поток самой сделки (`fill.getNetCashFlow()`):
тейкер с улучшением цены платит меньше, и разница остаётся в available.
Раньше списывалась сама резервация: BUY 10 по 0.50 из лимита 0.80 давал total
92 вместо 95, а откат по потоку сделки — 97 вместо 100. Теперь `applyFill` и
`revertFill` обратны по total; резервацию заявки откат не восстанавливает — ею
владеет вызывающий (сверка восстанавливает резерв по прогрессу заявки).

---

## Примеры использования

### Создание портфеля

```typescript
import { Portfolio, asPortfolioId } from '@polymarket/portfolio';
import { Balance } from '@polymarket/value-objects/balance';
import { Money } from '@polymarket/value-objects/money';
import Decimal from 'decimal.js';

const balance = Balance.withZeroReserved(
  Money.of(new Decimal(10000), 'USDC'),
  accountId,
  venueId
);

const result = Portfolio.create({
  id: asPortfolioId('portfolio-abc'),
  accountId,
  balance,
});

if (result.ok) {
  const portfolio = result.value;
  console.log(portfolio.balance.available().value()); // 10000
}
```

### Операции с балансом

```typescript
// Размещение ордера: зарезервировать 3000
const reserveResult = portfolio.reserveForOrder(Money.of(new Decimal(3000), 'USDC'));
if (reserveResult.ok) {
  const reserved = reserveResult.value;
  // available: 7000, reserved: 3000

  // Отмена ордера: вернуть средства
  const releaseResult = reserved.releaseReservation(Money.of(new Decimal(3000), 'USDC'));

  // Или исполнение: списать из reserved
  const debitResult = reserved.applyDebit(Money.of(new Decimal(3000), 'USDC'));
}

// Зачисление прибыли
const creditResult = portfolio.applyCredit(Money.of(new Decimal(500), 'USDC'));
```

### Управление позициями

```typescript
// Позиция появляется ТОЛЬКО из исполнения: публичного upsertPosition нет.
const bought = portfolio.applyFill(buyFill, {
  positionId,
  reservedNotional: Money.of(new Decimal(50), 'USDC'),
});
console.log(bought.value.hasPosition(instrumentId)); // true

// Полная продажа закрывает позицию — запись удаляется вместе с токенами.
const sold = reserved.value.applyFill(sellFill, { positionId });
console.log(sold.value.hasPosition(instrumentId)); // false

// Запросить позицию
const position = portfolio.getPosition(instrumentId);
if (position) {
  console.log(position.instrumentId);
}

// Все позиции (IterableIterator)
for (const pos of portfolio.getPositions()) {
  console.log(pos.instrumentId);
}
console.log(portfolio.getPositionCount()); // 3
```

### Токенные резервации (SELL ордера)

```typescript
// Позиция на 100 токенов появляется из исполнения. Под покупку заранее
// зарезервировано 50 USDC — ровно их и потребляет этот fill.
const bought = portfolio.applyFill(buyFill, {
  positionId,
  reservedNotional: Money.of(new Decimal(50), 'USDC'),
}); // quantity = 100, available = 100

// Размещение SELL ордера — зарезервировать 80 токенов
const reserved = bought.value.reserveTokens(instrumentId, Quantity.of(new Decimal(80)));
if (reserved.ok) {
  const p = reserved.value;
  p.availableTokens(instrumentId).value().toNumber(); // 20
  p.reservedTokens(instrumentId).value().toNumber();  // 80
  // Позиция не изменилась: резервация — перекладывание, а не расход.
  p.getPosition(instrumentId)?.quantity.value().toNumber(); // 100
}

// Отмена SELL ордера — освободить 80 токенов
const released = reserved.value.releaseTokens(instrumentId, Quantity.of(new Decimal(80)));
if (released.ok) {
  released.value.availableTokens(instrumentId).value().toNumber(); // 100
  released.value.reservedTokens(instrumentId).value().toNumber();  // 0
}
```

### Оценка стоимости

```typescript
import { getTotalValue, getTotalUnrealizedPnL } from '@polymarket/portfolio';

const prices = new Map<InstrumentId, OutcomePrice>([
  [instrumentId, currentPrice],
]);

const getPrice = (id: InstrumentId): OutcomePrice | undefined => prices.get(id);

// getPrice может вернуть undefined — getTotalValue и getTotalUnrealizedPnL
// пропускают позиции без котировки
const totalValue = getTotalValue(portfolio.getPositions(), getPrice, 'USDC');
const totalPnL   = getTotalUnrealizedPnL(portfolio.getPositions(), getPrice);
// totalPnL === undefined, если у котируемой позиции неизвестна себестоимость;
// getTotalAttributedUnrealizedPnL — сумма только по известным лотам
```

Рыночная стоимость от себестоимости не зависит и известна всегда.

---

## Принятие величин площадки

### Проблема

Депозит, перевод, redeem или merge меняют аккаунт без исполнения. `applyFill`
для них нечем вызвать, а выдуманное исполнение дало бы ложные лоты, цену и
прибыль.

### Решение

```text
adoptCollateralTotal(total, observedAt)
  available = total − reserved; резерв не меняется
  резерв больше total → Err, а не урезанный резерв
adoptInstrumentQuantity({ asset, quantity, observedAt, positionId })
  Position.adoptQuantity + токены: available = quantity − reserved
  ноль → позиция и токенный баланс удалены, без продажи и PnL
```

Обе операции записывают момент наблюдения в `portfolio.baseline`.

### Граница: `baseline`

Принятая величина уже содержит всё, что случилось до `observedAt`. Поэтому
`applyFill` и `revertFill` отвергают исполнение не позже границы
(`context.reason = 'FILL_PRECEDES_BASELINE'`):

```text
лоты 8 → принято 10 → опоздала покупка 2, исполненная до границы
без границы: 12       с границей: Err, остаётся 10
```

Вызывающий может снять запрет параметром `beyondBaseline: 'PROVEN_BY_VENUE'` —
только если разница с площадкой доказала, что эффекта в принятой величине нет.
Откат исполнения раньше границы КОЛИЧЕСТВА запрещён и с доказательством:
прежних лотов больше нет.

`isRealizedPnLComplete(id)` читает ту же границу: неизвестный результат
закрытой позиции помечается в ней и не забывается.

```typescript
const adopted = portfolio.adoptInstrumentQuantity({ asset, quantity: ten, observedAt, positionId });
if (adopted.ok) {
  adopted.value.getPosition(instrumentId)?.costBasisStatus; // 'PARTIAL'
}
```

### Почему это сделано так?

Граница живёт в портфеле, а не в пакете сверки: защищать от двойного учёта
обязан тот, кто применяет исполнение, каким бы путём оно ни пришло. Кто и когда
вправе принять величину, решает сверка —
[`docs/guides/account-persistent-discrepancies.md`](../../../../../docs/guides/account-persistent-discrepancies.md).

---

## Позиции в портфеле — только канонический `Position`

Здесь описывался структурный интерфейс `IPosition`, которому `Position` якобы
«уже удовлетворял», и рассуждение о том, что менять ничего не надо.

**Интерфейс удалён.** Единственной его реализацией был `SimplePosition` —
блендированная пара «количество + средняя цена». Проверка показала не то, что
`Position` совместим с интерфейсом, а то, что интерфейс не нужен: подставлять
под него оказалось нечего, кроме заглушек в тестах.

```typescript
readonly positions: ReadonlyMap<InstrumentId, Position>;
```

Лоты, FIFO-закрытие и `realizedPnL` принадлежат `Position` и наружу через
портфель не выставляются: портфель отвечает за согласованность денег, позиций и
токенов, а не за экономику каждой позиции.

## Lot-based учёт: где он живёт

Раздел описывал подключение лотов в `PortfolioService` через `instanceof
Position` — обход того, что `IPosition` не выставлял `lots[]`. Ни сервиса, ни
интерфейса больше нет: `PortfolioService` уехал в
`legacy-bot/trading-contour-reference/`, `IPosition` удалён.

Учёт лотов принадлежит `Position` и вызывается из `Portfolio.applyFill()` —
единственного публичного пути, которым позиция вообще меняется:

- **BUY** — новый `PositionLot` по цене филла, `Position.create(...)` для первой
  покупки или `position.addLots([lot], timestamp)` дальше. Количество лота
  ВАЛОВОЕ: комиссию площадка удерживает деньгами, а не шарами
  (`docs/guides/polymarket-fee-settlement.md`).
- **SELL** — `position.close(quantity, price, 'FIFO', timestamp)`. FIFO выбран
  единственным режимом как стандартная бухгалтерская конвенция; потребителя,
  требующего LIFO, не нашлось. Результат включает `realizedPnL`.

Портфель экономику не пересчитывает: деньги он берёт из `fill.getNetCashFlow()`,
количество — валовым, а лоты закрывает сама позиция. Разделение то же, что и в
инварианте: портфель отвечает за согласованность, позиция — за свою экономику.

### Почему `averageEntryPrice` может разойтись со старой моделью — не баг

Blended-pool модель (`SimplePosition`) хранит один пул с единой средней ценой; partial close
уменьшает `quantity`, но не трогает `averageEntryPrice`. Lot-based модель (FIFO) закрывает
конкретные лоты в порядке добавления — если закрытые и оставшиеся лоты куплены по разным
ценам, средняя цена оставшихся лотов после close математически отличается от средней цены
всех лотов до close. Полный числовой пример (лот 50@0.60 + лот 50@0.70, SELL 30 → blended
avg остаётся 0.65, FIFO avg становится ≈0.6714) и практические правила валидации —
в [`docs/architecture/position-accounting.md`](../../../../../docs/architecture/position-accounting.md).
