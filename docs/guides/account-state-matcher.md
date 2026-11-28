# Account State Matcher: сравнение локального аккаунта с площадкой

`matchAccountState` (`@polymarket/account-reconciliation`) детерминированно
показывает, где локальный аккаунт (`AccountHotState`) отличается от
authoritative состояния площадки (`AuthoritativeAccountState`, CLOB API
Polymarket). Он **ничего не исправляет**: не мутирует `Portfolio`, `Order`
и `Position`, не публикует события и не ходит в сеть. Результат —
диагностика для будущего `CorrectionPlan` (#115).

## Проблема

Сверка должна привести локальный аккаунт к текущему состоянию площадки. Но
один проход источника — это несколько РАЗНЫХ запросов (баланс, заявки,
сделки), а не атомарный снимок, а локальное состояние продолжает меняться,
пока проход идёт. Если сравнивать «в лоб», получаются ложные коррекции:

```text
collateral 100; BUY 50 @ 0.60 (резерв 30); 20 шар MATCHED, ещё не MINED

CLOB:   collateral 100 (сделка не в блоке), остаток BUY 30 → резерв 18
локально после FILL_APPLIED: total 88

«в лоб»: поднять локальные 88 до 100      ← неверно: 12 pUSD — сделка в полёте
```

И обратная ошибка — списывать на «полёт» любую разницу — скрыла бы
настоящий депозит, вывод или пропущенную сделку.

## Решение

```mermaid
flowchart TD
    V["AccountRuntimeStateView<br/>(живое состояние)"] -->|"captureAccountSnapshot<br/>(синхронно, ДО запросов)"| S["AccountStateSnapshot<br/>version + Portfolio + заявки + исполнения"]
    SRC["IAccountVenueStateSource<br/>getAccountState(scope)"] --> A["AuthoritativeAccountState"]
    LOOK["getOrderState (вызывающий)"] -.->|"resolvedOrders"| M
    S --> M["matchAccountState<br/>(чистая функция)"]
    A --> M
    M --> R["AccountStateComparison"]
    R --> OK["matches: true — no-op"]
    R --> C["CONFIRMED — кандидат для CorrectionPlan (#115)"]
    R --> F["IN_FLIGHT — не исправлять"]
    R --> L["NEEDS_ORDER_LOOKUP — нужен getOrderState"]
    R --> P["NEEDS_FRESH_PASS — нужен свежий проход"]
    R --> X["CONFLICT / UNDETERMINED — не исправлять автоматически"]
```

### Почему это сделано так

- **Чистая синхронная функция.** Matcher не вызывает `getOrderState` и не
  ждёт: иначе он стал бы ещё одним сетевым reconciler-ом с собственной
  политикой повторов. Ответы `getOrderState` передаёт вызывающий
  (`resolvedOrders`), а без них заявка получает `NEEDS_ORDER_LOOKUP`.
- **Снимок, а не живое представление.** `AccountRuntimeStateView` меняется
  под ногами. `captureAccountSnapshot` фиксирует версию, портфель, заявки и
  исполнения одним синхронным участком. Глубоких копий не нужно: `Portfolio`,
  `Order`, `Fill` и записи состояния неизменяемы, копируются только массивы.
- **Классы вместо команд.** Результат говорит, ЧТО расходится и насколько
  этому можно доверять, но не КАК исправлять: откат, перестроение позиции и
  повторы — следующий PR.
- **Повторное использование.** Новых сущностей нет: `Portfolio`, `Balance`,
  `TokenBalance`, `Position`, `Order`, `Fill`, `findFillFactDifference`,
  `Fill.getNetCashFlow()`, `Fill.getSignedQuantity()`, `MoneyService`,
  `QuantityService`, `SignedQuantityService`.

## Контракт

```typescript
interface AccountStateMatchInput {
  local: AccountStateSnapshot;                       // captureAccountSnapshot(view)
  venue: AuthoritativeAccountState;                  // один проход источника
  scope: AccountVenueStateScope;                     // scope этого прохода
  resolvedOrders?: readonly AuthoritativeOrderState[]; // ответы getOrderState
  collateralDecimals: number;                        // знаков базовой единицы (pUSD: 6)
}

matchAccountState(input): Result<AccountStateComparison, AccountStateMatchError>
```

Отказ (`Err`) — это дефект входа, а не расхождение: валюта collateral не
совпадает с валютой портфеля (USDC против pUSD), у актива scope нет баланса
или он повторён, заявка или исполнение площадки повторены, исполнение чужого
аккаунта или рынка вне scope, `resolvedOrders` не для локально живой заявки.

### Результат

| поле | смысл |
| --- | --- |
| `matches` | `true` ⇔ расхождений нет |
| `expected.collateral` | `total` площадки, выведенный `reserved`, `available = total − reserved` |
| `expected.assets` | по активу scope: `quantity`, `reserved` под SELL, `available` |
| `unverifiedAssets` | активы живых SELL вне scope — их токенный учёт не подтверждён |
| `ordersToLookUp` | заявки, которым нужен `getOrderState` |
| `mismatches` | расхождения в каноническом порядке (collateral, резерв, активы, заявки, исполнения; внутри — по строке ключа) |

| класс | значит | что делать |
| --- | --- | --- |
| `CONFIRMED` | факт площадки авторитетен, одного прохода достаточно | кандидат для `CorrectionPlan` |
| `IN_FLIGHT` | разницу точно дают конкретные нефинальные исполнения | не исправлять |
| `NEEDS_ORDER_LOOKUP` | локально живой заявки нет среди открытых | `getOrderState`, затем снова matcher |
| `NEEDS_FRESH_PASS` | разница не объяснена, неатомарный проход мог её создать | свежий проход |
| `CONFLICT` | неизменяемые факты расходятся | не исправлять автоматически |
| `UNDETERMINED` | правило сравнения неизвестно (округление резерва) | не исправлять |

## Правила сравнения

### Collateral

| что | против | правило |
| --- | --- | --- |
| `collateralBalance` (полное владение) | `Balance.total()` = `available + reserved` | резерв к балансу НЕ прибавляется; разница объясняется исполнениями, иначе `NEEDS_FRESH_PASS` |
| `Σ (size − filledSize) × price` по ВСЕМ живым BUY площадки (и вне scope) | `Balance.reserved` | без комиссии; точное произведение без округления |

Классы резерва при расхождении (по приоритету): есть локально живая BUY без
ответа площадки → `NEEDS_ORDER_LOOKUP`; точный резерв какой-то BUY не
выражается в `collateralDecimals` знаках → `UNDETERMINED`; резерв больше
полного баланса → `NEEDS_FRESH_PASS`; иначе `CONFIRMED`.

```text
collateral 100; BUY A 50 @ 0.6 (30) + BUY B 40 @ 0.5 (20)
→ expected: total 100, reserved 50, available 50      (не 100 + 50)
```

### Округление резерва — неопределённость, а не угаданная точность

```text
BUY 10.1234567 @ 0.123 → точный резерв 1.2451851741 (10 знаков)
pUSD — 6 знаков: как площадка округлит makerAmount, не документировано

локальный резерв 1.2451851741 → совпадает
локальный резерв 1.245185     → COLLATERAL_RESERVED: UNDETERMINED, ambiguousOrders = [заявка]
```

### Outcome-активы scope

| что | против | правило |
| --- | --- | --- |
| `assetBalances[asset].quantity` | `Position.quantity` (ноль без позиции) | явный ноль — нулевое владение; отсутствие записи — отказ входа |
| `Σ (size − filledSize)` по живым SELL актива | `TokenBalance.reserved` | резерв больше количества — `NEEDS_FRESH_PASS` (гонка чтений) |

- SELL вне scope токенный учёт не трогает — актив только в `unverifiedAssets`.
- BUY вне scope резервирует общий collateral.
- `Position.quantity == TokenBalance.total` держит `Portfolio`, matcher его
  не нарушает: он ничего не меняет.

**Текущий инвентарь ≠ provenance.** Если площадка говорит 7, а локальная
позиция 10, это расхождение текущего инвентаря. Без исполнений, которые
объясняют −3, matcher ставит `provenance: UNKNOWN`: лоты, себестоимость и
реализованный PnL из одной разницы не восстанавливаются, и синтетический лот
он не придумывает.

```text
local UP 10, venue UP 7, recentFills пуст
→ ASSET_QUANTITY: NEEDS_FRESH_PASS, provenance UNKNOWN, expected 7, observed 10
```

### Заявки — по `OrderId`

| ситуация | вид | класс |
| --- | --- | --- |
| живая на площадке, локально нет | `DISCOVERED` | `CONFIRMED` (заявка аккаунта, не ошибка) |
| локально `OPEN`/`PARTIALLY_FILLED`, среди открытых нет, ответа нет | `NOT_LIVE_ON_VENUE` | `NEEDS_ORDER_LOOKUP` (НЕ отмена) |
| локально `PENDING`, площадка не подтвердила | `PENDING_NOT_ON_VENUE` | `NEEDS_ORDER_LOOKUP` (НЕ отмена) |
| `asset`/`side`/`price`/`size` расходятся | `IDENTITY_CONFLICT` | `CONFLICT` |
| площадка исполнила больше локального | `STATE_DIFFERS` | `CONFIRMED` |
| локально исполнено больше площадки | `STATE_DIFFERS` | `NEEDS_FRESH_PASS` |
| статус расходится (`PENDING` → `OPEN`, `OPEN` → `CANCELED` из ответа) | `STATE_DIFFERS` | `CONFIRMED` |

Локальные `strategyId`, `decisionId`, `intentId`, `timestamp`, `reason`
площадка не знает и не сравниваются.

### Исполнения — по `FillId`

Две оси не смешиваются: `TradeStatus` — что говорит площадка,
`AccountFillStatus` — что сделал рантайм. «Сделка есть в ответе» НЕ означает
`CONFIRMED` (ошибочное правило transitional-сверки не переносится).

| локально | площадка | вид | класс |
| --- | --- | --- | --- |
| нет | `CONFIRMED` | `DISCOVERED` | `CONFIRMED` |
| нет | `MATCHED`/`MINED`/`RETRYING` | `DISCOVERED` | `IN_FLIGHT` |
| нет | `FAILED` | — | эффекта нет нигде |
| любой | факты расходятся | `FACT_CONFLICT` | `CONFLICT` |
| `APPLIED` | `CONFIRMED` | `VENUE_CONFIRMED` | `CONFIRMED` |
| `APPLIED` | `FAILED` | `VENUE_FAILED` | `CONFIRMED` (нужен откат — в этом PR не выполняется) |
| `APPLIED` | `MATCHED`/`MINED`/`RETRYING` | — | ждёт финальности |
| `CONFIRMED` | не `CONFIRMED` | `FINALITY_CONFLICT` | `CONFLICT` |
| `REVERTED` | не `FAILED` | `FINALITY_CONFLICT` | `CONFLICT` |

Отсутствие исполнения в `recentFills` ничего не доказывает (хвост
ограничен), а локальная заявка для исполнения не требуется.

## Сделки в полёте

Разница полного collateral (и количества каждого актива) объясняется только
**конкретными** исполнениями и только если сумма их вкладов **точно** равна
наблюдаемой разнице.

Алгоритм шагами:

1. Объединить локальные записи и `recentFills` по `FillId` — эффект одного
   исполнения не учитывается дважды.
2. Эффект исполнения: для collateral — `Fill.getNetCashFlow()` (номинал и
   комиссия тейкера), для актива — `Fill.getSignedQuantity()`.
3. Учтено локально (`l`): запись `APPLIED` или `CONFIRMED`.
4. Отражено площадкой (`v`):

   ```text
   CONFIRMED                         да
   FAILED                            нет
   MATCHED / MINED / RETRYING        неизвестно (меняется ли баланс CLOB при
                                     MINED или CONFIRMED — не документировано)
   нет в хвосте, локально CONFIRMED  да
   нет в хвосте, локально APPLIED    неизвестно
   ```

5. Вклад исполнения: `v × эффект площадки − l × эффект локально`.
6. Неизвестные группы (`MATCHED`, `MINED`, `RETRYING`, «нет в хвосте»)
   перебираются как гипотезы «группа отражена / нет» — не больше 2⁴, от
   «ничего не отражено». Первая гипотеза, чья сумма вкладов равна разнице, —
   объяснение.
7. Класс: в объяснении есть противоречие → `CONFLICT`; есть финальный факт
   площадки (CONFIRMED нет локально, локальный APPLIED стал FAILED) →
   `CONFIRMED`; только временные эффекты → `IN_FLIGHT`. Объяснения нет →
   `NEEDS_FRESH_PASS`.

```mermaid
sequenceDiagram
    participant L as Локально
    participant V as CLOB
    Note over L,V: collateral 100, BUY 50 @ 0.60 (резерв 30)
    V->>V: матчинг 20 шар (MATCHED): size_matched = 20
    V-->>L: WS trade MATCHED
    L->>L: FILL_APPLIED: total 88, резерв 18, UP 20
    Note over V: баланс 100 — сделка ещё не в блоке
    Note over L,V: matcher: разница 100 − 88 = 12 = вклад f1 (MATCHED)<br/>→ COLLATERAL_TOTAL и ASSET_QUANTITY: IN_FLIGHT, explainedBy.inFlight = [f1]
```

Числовые примеры:

```text
total 88, venue 100, f1 MATCHED BUY 20 @ 0.6        → IN_FLIGHT [f1]
с комиссией 0.1: total 87.9, разница 12.1          → IN_FLIGHT [f1] (комиссия в эффекте, не в резерве)
total 88, venue 95                                  → NEEDS_FRESH_PASS (12 ≠ 7)
total 88, venue 100, f1 FAILED                      → CONFIRMED [f1] + FILL VENUE_FAILED (нужен откат)
total 100, venue 88, f-ext CONFIRMED, локально нет  → CONFIRMED [f-ext] + FILL DISCOVERED
```

Таймеров, повторных запросов и ожидания нет: matcher только классифицирует.

## Пример

```typescript
import {
  captureAccountSnapshot,
  matchAccountState,
} from '@polymarket/account-reconciliation';

const account = accountState.getAccount(venueId, accountId);
if (account === undefined) return;
const local = captureAccountSnapshot(account);          // ДО запросов

const venue = await source.getAccountState(venueId, accountId, scope);
if (!venue.ok) return venue;

const comparison = matchAccountState({ local, venue: venue.value, scope, collateralDecimals: 6 });
if (!comparison.ok) return comparison;                   // дефект входа

if (comparison.value.ordersToLookUp.length > 0) {
  // вызывающий спрашивает getOrderState и передаёт ответы в resolvedOrders
}
const actionable = comparison.value.mismatches.filter((m) => m.classification === 'CONFIRMED');
```

## Что сознательно оставлено следующему PR

- `CorrectionPlan` и применение исправлений: откат `FAILED`, импорт внешних
  заявок и исполнений, пересчёт резервов.
- Изменение `Portfolio` и FIFO-лотов; модель неатрибутированного инвентаря.
- Политика свежего прохода (сколько проходов подтверждают
  `NEEDS_FRESH_PASS`), вызов `getOrderState` координатором.
- Замена transitional `AccountReconciler`, публикация
  `TRADING_ACCOUNT_RECONCILED`, runtime wiring (startup/periodic/reconnect).
- Правило округления резерва BUY площадкой — пока `UNDETERMINED`.

## Тесты

| файл | что покрывает |
| --- | --- |
| `account-reconciliation/__tests__/matchAccountState.test.ts` | совпадение → no-op; 100 / BUY 30 + 20 → reserved 50, available 50; BUY вне scope; SELL в scope и вне scope; частичное исполнение → 18; разница total; USDC против pUSD → отказ; явный ноль; отсутствующий, повторённый, лишний актив → отказ; внешняя заявка; исчезнувшая и `PENDING` заявки → `NEEDS_ORDER_LOOKUP`; ответ `getOrderState`; конфликт идентичности; исполнено больше / меньше; новое исполнение без заявки; конфликт фактов `FillId`; все статусы сделки против `APPLIED`/`CONFIRMED`/`REVERTED`/отсутствия; объяснимый и необъяснимый «полёт», комиссия; позиция при неполном хвосте → `provenance: UNKNOWN`; округление → `UNDETERMINED`; повтор, перестановка входа, замороженный вход |
| `account-state/__tests__/snapshot.test.ts` | снимок остаётся версией, на которой зафиксирован, пока живой контур применяет исполнение; снимок и его массивы заморожены |

Мутации, пойманные тестами: `FAILED` как нефинальная сделка; отсутствие
заявки как отмена; без проверки округления; `MATCHED` как уже отражённая;
полный баланс против `available`; правило «есть в ответе → `CONFIRMED`»;
любая разница списывается на полёт; порядок заявок, исполнений и списков
объяснения как во входе.
