# Account State Matcher: сравнение локального аккаунта с площадкой

`matchAccountState` (`@polymarket/account-reconciliation`) детерминированно
показывает, где локальный аккаунт (`AccountHotState`) отличается от
authoritative состояния площадки (`AuthoritativeAccountState`, CLOB API
Polymarket). Он **ничего не исправляет**: не мутирует `Portfolio`, `Order`
и `Position`, не публикует события и не ходит в сеть. Результат —
диагностика, из которой `planAccountCorrection` строит коррекцию (см.
`docs/guides/account-correction-plan.md`).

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
    R --> C["CONFIRMED — кандидат для planAccountCorrection"]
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
  Ответ получен ПОСЛЕ прохода, поэтому он объясняет судьбу заявки, но
  подтвердить резерв не может (см. «Резерв не подтверждается…»).
- **Снимок, а не живое представление.** `AccountRuntimeStateView` меняется
  под ногами. `captureAccountSnapshot` фиксирует версию, портфель, заявки и
  исполнения одним синхронным участком. Глубоких копий не нужно: `Portfolio`,
  `Order`, `Fill` и записи состояния неизменяемы, копируются только массивы.
- **Классы вместо команд.** Результат говорит, ЧТО расходится и насколько
  этому можно доверять, но не КАК исправлять: откат, перестроение позиции и
  зависимости изменений решает `planAccountCorrection`.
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
аккаунта или рынка вне scope, рынок назван активу не из scope или одному
активу дважды (`scope.assetMarkets`), `resolvedOrders` не для локально живой
заявки и не для терминальной, у которой есть исполнение `FAILED`.

### Результат

| поле | смысл |
| --- | --- |
| `matches` | `true` ⇔ выполненные проверки расхождений не нашли. Это не «всё состояние совпадает»: активы вне scope, включая `unverifiedAssets`, не сравнивались |
| `expected.collateral` | `total` площадки, выведенный `reserved`, `available = total − reserved` |
| `expected.assets` | по активу scope: `quantity`, `reserved` под SELL, `available` |
| `unverifiedAssets` | активы живых SELL вне scope — их токенный учёт не подтверждён |
| `ordersToLookUp` | заявки, которым нужен `getOrderState`: живые без ответа и терминальные, исполнение которых ждёт отката (запись `APPLIED`, площадка — `FAILED`) |
| `mismatches` | расхождения в каноническом порядке (collateral, резерв, активы, заявки, исполнения; внутри — по строке ключа) |

| класс | значит | что делать |
| --- | --- | --- |
| `CONFIRMED` | факт площадки авторитетен, одного прохода достаточно | кандидат для `planAccountCorrection` |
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
| `Σ (size − filledSize) × price` по ВСЕМ живым BUY из `openOrders` прохода (и вне scope) | `Balance.reserved` | без комиссии; точное произведение без округления; ответы `getOrderState` не входят |

```text
collateral 100; BUY A 50 @ 0.6 (30) + BUY B 40 @ 0.5 (20)
→ expected: total 100, reserved 50, available 50      (не 100 + 50)
```

### Резерв не подтверждается по одному проходу, если…

Расхождение резерва (collateral или актива) бывает не только при неравных
значениях. Равенство ничего не доказывает, если резерв больше полного
баланса площадки (проход внутренне несогласован), если у collateral
неоднозначное округление или если есть хоть одно свидетельство из таблицы
(`unresolvedOrders`, `lookedUpOrders`, `contestedOrders`): тогда сравнивались
разные наборы заявок из разных моментов времени. Поэтому свидетельства
собираются ДО решения «расхождения нет» — одинаково для BUY и SELL. Класс —
по приоритету:

| условие | класс | свидетельство |
| --- | --- | --- |
| локально живая заявка стороны без ответа площадки | `NEEDS_ORDER_LOOKUP` | `unresolvedOrders` |
| резерв какой-то BUY не выражается в `collateralDecimals` знаках | `UNDETERMINED` | `ambiguousOrders` (только collateral) |
| резерв больше полного баланса площадки | `NEEDS_FRESH_PASS` | `expected` > баланс; `available` не выводится |
| заявка, живая локально или по ответу, разрешена поздним `getOrderState` | `NEEDS_FRESH_PASS` | `lookedUpOrders` |
| собственное расхождение заявки — `NEEDS_FRESH_PASS` или `CONFLICT` | `NEEDS_FRESH_PASS` | `contestedOrders` |
| иначе | `CONFIRMED` | — |

Почему так:

- **Поздний ответ не смешивается с проходом.** `getOrderState` отвечает
  ПОСЛЕ чтения баланса и `openOrders`. Ответ «живая» означает, что список
  открытых заявок прохода неполон. Ответ `CANCELED` подтверждает статус
  самой заявки (`ORDER STATE_DIFFERS CONFIRMED`), но резерв, сложенный из
  наблюдений разных моментов, подтвердит только свежий проход. После того
  как план коррекции исправит заявку, следующий проход сойдётся без
  дополнительных запросов — цикла нет.
- **Резерв не надёжнее заявок, из которых он выведен.** Если заявка спорна
  (локально исполнено больше, конфликт идентичности, локально `CANCELED`
  против живой), подтвердить её резерв нельзя: иначе заявка была бы
  `NEEDS_FRESH_PASS`, а резерв из неё — `CONFIRMED`.

```text
collateral 20, BUY 50 @ 0.6 (резерв 30), локально reserved 30
→ COLLATERAL_RESERVED: NEEDS_FRESH_PASS (expected 30 = observed 30, но 30 > 20)

локальная BUY «gone» нет в openOrders, getOrderState → CANCELED
→ ORDER gone STATE_DIFFERS CONFIRMED; COLLATERAL_RESERVED NEEDS_FRESH_PASS, lookedUpOrders [gone]

локально reserved 20 из BUY A (40 @ 0.5); в openOrders только BUY B (40 @ 0.5) → тоже 20;
getOrderState(A) → OPEN
→ COLLATERAL_RESERVED: NEEDS_FRESH_PASS (expected 20 = observed 20), lookedUpOrders [A];
  ORDER B DISCOVERED CONFIRMED
  без ответа getOrderState — NEEDS_ORDER_LOOKUP, unresolvedOrders [A]

SELL A 10 UP @ 0.7 локально, на площадке та же заявка @ 0.6; reserved 10 = 10
→ ASSET_RESERVED UP: NEEDS_FRESH_PASS, contestedOrders [A] (цена не меняет резерв SELL,
  но заявка с конфликтом идентичности ничего не подтверждает)
```

### Округление резерва — неопределённость, а не угаданная точность

```text
BUY 10.1234567 @ 0.123 → точный резерв 1.2451851741 (10 знаков)
pUSD — 6 знаков: как площадка округлит makerAmount, не документировано

локальный резерв 1.245185     → COLLATERAL_RESERVED: UNDETERMINED, ambiguousOrders = [заявка]
локальный резерв 1.2451851741 → тоже UNDETERMINED: совпадение с точным произведением
                                 не говорит, как округлила площадка
```

### Outcome-активы scope

| что | против | правило |
| --- | --- | --- |
| `assetBalances[asset].quantity` | `Position.quantity` (ноль без позиции) | явный ноль — нулевое владение; отсутствие записи — отказ входа |
| `Σ (size − filledSize)` по живым SELL актива | `TokenBalance.reserved` | резерв больше количества — `NEEDS_FRESH_PASS` (гонка чтений), даже при совпавшем локальном резерве; остальные условия — в таблице выше |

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

Повторение классов matcher-а не меняет: он видит один проход. Подтверждает
такую разницу политика нескольких проходов
(`account-persistent-discrepancies.md`).

### Заявки — по `OrderId`

| ситуация | вид | класс |
| --- | --- | --- |
| живая на площадке, локально нет | `DISCOVERED` | `CONFIRMED` (заявка аккаунта, не ошибка) |
| локально `OPEN`/`PARTIALLY_FILLED`, среди открытых нет, ответа нет | `NOT_LIVE_ON_VENUE` | `NEEDS_ORDER_LOOKUP` (НЕ отмена) |
| локально `PENDING`, площадка не подтвердила | `PENDING_NOT_ON_VENUE` | `NEEDS_ORDER_LOOKUP` (НЕ отмена) |
| `asset`/`side`/`price`/`size` расходятся | `IDENTITY_CONFLICT` | `CONFLICT` |
| площадка исполнила больше локального | `STATE_DIFFERS` | `CONFIRMED` |
| локально исполнено больше площадки | `STATE_DIFFERS` | `NEEDS_FRESH_PASS` |
| локально исполнено больше, но разницу объясняют исполнения заявки (`FAILED` сняты, подтверждённые и в полёте учтены; `progressExplained`) | `STATE_DIFFERS` | `CONFIRMED` — это откат, а не противоречие; снова живой так может стать только `FILLED` |
| локально терминальна, площадка — другой статус (`CANCELED` против `OPEN`) | `STATE_DIFFERS` | `NEEDS_FRESH_PASS` (терминальная заявка не оживает) |
| статус расходится вперёд (`PENDING` → `OPEN`, `OPEN` → `CANCELED` из ответа) | `STATE_DIFFERS` | `CONFIRMED` |

Снимок зафиксирован до чтений, поэтому площадка может быть только «впереди».
«Локально впереди» — больше исполнено или уже терминальна — противоречие,
которое один проход не разрешает. Исключение — снижение, которое объясняют
известные исполнения заявки: несостоявшиеся сняты, подтверждённые и в полёте
учтены (правило — в гайде плана, «Прогресс заявок пакета — к площадке»).
Оживить так можно только `FILLED`. Терминальная заявка, которой площадка не
сообщает, обычно согласована; но если её исполнение ждёт отката, её
состояние нужно спросить (`ordersToLookUp`). Ответ по заявке, терминальной
и локально, и по ответу, резерва не касается и в `lookedUpOrders` не идёт.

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
   перебираются как гипотезы «группа отражена / нет» — не больше 2⁴, от «ничего
   не отражено». Исполнения раньше принятой величины участвуют, только если
   доказано, что в неё они не вошли (ниже). Первая гипотеза, чья сумма вкладов
   равна разнице, — объяснение.
7. Категория вклада: факты одного `FillId` расходятся или локальная
   финальность противоречит площадке (то же правило, что `FINALITY_CONFLICT`:
   локально `CONFIRMED` против не-`CONFIRMED`, `REVERTED` против не-`FAILED`)
   → `conflicting`; отражение неизвестно → `inFlight`; иначе → `confirmed`.
   Противоречие проверяется первым: локально `CONFIRMED` против `MATCHED` —
   конфликт, а не полёт. `APPLIED` против `MATCHED` остаётся полётом.
8. Класс по худшей категории: есть `conflicting` → `CONFLICT`; есть
   `inFlight` → `IN_FLIGHT`, даже рядом с `confirmed` (часть разницы
   временная, сумму подтверждать нельзя); только `confirmed` → `CONFIRMED`.
   Объяснения нет → `NEEDS_FRESH_PASS`. Все `FillId` остаются в
   `explainedBy`, а финальные исполнения подтверждаются своими
   расхождениями `FILL`.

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
total 88, venue 94: f-a CONFIRMED локально нет (−6),
  f-b APPLIED / MATCHED (−12 не отражено)           → IN_FLIGHT, confirmed [f-a], inFlight [f-b]
                                                       + FILL f-a DISCOVERED CONFIRMED
total 88, venue 100, f1 локально CONFIRMED, MATCHED → CONFLICT [f1] + FILL FINALITY_CONFLICT
```

Таймеров, повторных запросов и ожидания нет: matcher только классифицирует.

### Исполнение раньше принятой величины

Если величину портфеля приняли у площадки (`Portfolio.baseline`), эффект более
раннего исполнения может быть уже внутри неё. Класс факта от этого не
меняется, а расхождение `FILL` получает `precedesBaseline`:

| граница | что значит |
| --- | --- |
| `INSTRUMENT` | количество инструмента принято не раньше этой сделки |
| `COLLATERAL` | принят только collateral; количество и лоты — прежние |

Само по себе такое исполнение разниц не объясняет. Matcher решает его судьбу один
раз, по деньгам, токенам и прогрессу заявок сразу, и пишет ответ в
`baselineEffect` — план его только читает:

| `baselineEffect` | чего в принятой величине нет | когда |
| --- | --- | --- |
| `MISSING` | ни денег, ни токенов | разошлись и деньги, и токены ровно на неё; либо живая заявка у площадки впереди ровно на её размер |
| `MONEY_ABSORBED` | токенов | граница `COLLATERAL`, токены разошлись на неё, а деньги сошлись и без неё |
| нет поля | не доказано | сделка остаётся расхождением `FILL_PRECEDES_BASELINE` |

```text
локально 10 (принято у площадки), опоздала покупка 2 @ 0.5; у площадки 12
деньги −1       обе разницы объяснены сделкой    → MISSING, CONFIRMED [late]
деньги те же    совпадение чисел (перевод +2)    → ASSET_QUANTITY без объяснения
```

Если таких сделок несколько, гипотезы идут от самой скромной: ничего не пропущено,
пропущены все, все одного актива, ровно одна. Исполнение, учтённое локально ДО
принятия количества, вклада не даёт вовсе: принятая величина заменила его эффект.
Почему порядок такой — `account-persistent-discrepancies.md`, «Опоздавшая покупка».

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

## Что дальше

Применение исправлений — `planAccountCorrection`
(`docs/guides/account-correction-plan.md`): откат `FAILED`, импорт внешних
заявок и исполнений, резервы. Matcher при этом не изменился, кроме
`createdAt` у заявки площадки. Открыто:

- удаление `TransitionalAccountReconciler`, runtime wiring
  (startup/periodic/reconnect);
- правило округления резерва BUY площадкой — пока `UNDETERMINED`.

## Тесты

| файл | что покрывает |
| --- | --- |
| `account-reconciliation/__tests__/matchAccountState.test.ts` | совпадение → no-op; 100 / BUY 30 + 20 → reserved 50, available 50; BUY вне scope; SELL в scope и вне scope; частичное исполнение → 18; разница total; USDC против pUSD → отказ; явный ноль; отсутствующий, повторённый, лишний актив → отказ; внешняя заявка; исчезнувшая и `PENDING` заявки → `NEEDS_ORDER_LOOKUP`; ответ `getOrderState` (`CANCELED` и «живая») подтверждает заявку, но не резерв → `lookedUpOrders`; конфликт идентичности и исполнено меньше → резерв `contestedOrders`; локально `CANCELED` против живой → `NEEDS_FRESH_PASS`; исполнено больше / меньше; резерв больше баланса collateral и актива при совпавшем локальном → `NEEDS_FRESH_PASS`; равные резервы BUY и SELL из разных заявок (поздний ответ, нет ответа, спорная заявка) → не совпадение, приоритет `NEEDS_ORDER_LOOKUP` сохранён; новое исполнение без заявки; конфликт фактов `FillId`; все статусы сделки против `APPLIED`/`CONFIRMED`/`REVERTED`/отсутствия; объяснимый и необъяснимый «полёт», комиссия; прогресс площадки меньше, и разницу объясняют исполнения заявки → `CONFIRMED`; иначе, без `FAILED`, при конфликте фактов или финальности, при `FAILED` вне прогресса (без прогресса без записи, с неизвестным) → `NEEDS_FRESH_PASS`; отменённая заявка, которую площадка называет живой, не оживает; терминальная заявка с ожидающим откатом → `ordersToLookUp`; с `FAILED` вне `fillIds` — не запрашивается, но ответ по ней допустим и резерва не касается; по терминальной без `FAILED` — отказ входа; локально `CONFIRMED` против `MATCHED` в объяснении → `CONFLICT`; финальная + нефинальная сделка → `IN_FLIGHT`; позиция при неполном хвосте → `provenance: UNKNOWN`; округление → `UNDETERMINED`, в том числе при точном совпадении; повтор, перестановка входа, замороженный вход |
| `account-reconciliation/__tests__/matchBaseline.test.ts` | исполнение раньше принятой величины: отметка границы, что оно объясняет и чего нет |
| `account-state/__tests__/snapshot.test.ts` | снимок остаётся версией, на которой зафиксирован, пока живой контур применяет исполнение; снимок и его массивы заморожены |

Мутации, пойманные тестами: `FAILED` как нефинальная сделка; отсутствие
заявки как отмена; без проверки округления; `MATCHED` как уже отражённая;
полный баланс против `available`; правило «есть в ответе → `CONFIRMED`»;
любая разница списывается на полёт; порядок заявок, исполнений и списков
объяснения как во входе; равный резерв без проверки превышения баланса
(collateral и актив) и неоднозначного округления; равный резерв без
проверки свидетельств заявок (отдельно BUY и SELL); поздний ответ
`getOrderState` в резерве или как подтверждение; спорная заявка не мешает
резерву; откат локальной финальности заявки как `CONFIRMED`; локально
`CONFIRMED` против `MATCHED` как полёт; `confirmed` важнее `inFlight`;
снижение прогресса без объяснения или всегда необъяснённое; `FAILED` с
учётом `CONFIRMED` записей или конфликта фактов; снятое вне `fillIds` без
места в прогрессе без записи; оживление любой терминальной заявки или
запрет оживить `FILLED`; без запроса терминальной заявки с `FAILED`; ответ
по такой заявке отвергнут или принят по любой терминальной.
