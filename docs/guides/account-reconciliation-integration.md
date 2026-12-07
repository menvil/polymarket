# Account Reconciliation Integration

Как готовые компоненты сверки аккаунта собраны в один authoritative-процесс:
координатор → `AccountReconciler` → площадка → matcher → адресные запросы
заявок → план коррекции → подтверждённая доставка → проектор → исход и
health.

Код: `packages/application/account-reconciliation` (`AccountReconciler.ts`,
`AccountReconciliationCoordinator.ts`, `correctionDelivery.ts`, `health.ts`)
и `packages/application/account-state` (`correctionResults.ts`,
`AccountStateProjector.ts`).

## Почему это сделано так?

### Ничего нового, кроме связки

К этому шагу всё уже было: граница площадки `IAccountVenueStateSource`,
диагностика `matchAccountState`, план `planAccountCorrection`, событие
`TRADING_ACCOUNT_RECONCILED` с CAS, проектор как единственный писатель,
координатор с single-flight и подтверждённая доставка
`publishConfirmed()`. Не хватало прохода, который их вызывает. Поэтому:

- второго координатора, третьей шины, нового проектора нет — переиспользован
  существующий координатор (single-flight, coalescing, `AccountScopedMap`,
  предел конфликтов);
- matcher, план и бухгалтерия `Portfolio` не переписаны — проход их только
  вызывает;
- `AccountHotState` напрямую не мутируется — только событием через проектор;
- планировщика, таймеров и vendor-типов в application/domain нет.

### Успешный план — не восстановленный аккаунт

План может быть вычислен безошибочно, а состояние после коррекции — всё
ещё не совпадать с площадкой: резерв по позднему ответу `getOrderState` не
подтверждён, часть расхождений отложена, живой контур успел изменить
аккаунт. Поэтому `READY` ставит только проход, который сам ПОДТВЕРДИЛ
согласованность на актуальной версии, — свежий проверочный, а не тот, что
применил коррекцию.

### Шина подтверждает обработку, а не запись (INT-01)

`publishConfirmed()` → `Ok` значит «critical-обработчики этого события
отработали без отказа». Если проектор остановлен, шина вернёт `Ok`, а
состояние не изменится. Если проектор записал коррекцию, а упал другой
critical-обработчик того же события, шина вернёт `Err`, хотя запись уже
сделана. Решать по шине значило бы в первом случае объявить аккаунт
исправленным, а во втором — исправить его повторно. Поэтому проектор
запоминает свой исход каждой коррекции по `messageId`, и проход решает по
нему.

### Старый путь не удаляется

Прежний reconciler переименован в `TransitionalAccountReconciler` и помечен
`DELETE AFTER MIGRATION`; его источник, фикстуры и тесты на месте. Один
координатор обслуживает ровно один reconciler, поэтому один аккаунт никогда
не сверяется обоими путями одновременно, а runtime-fallback со старого пути
на новый нет.

## Шаги прохода

```mermaid
sequenceDiagram
    participant C as Coordinator
    participant R as AccountReconciler
    participant V as AccountHotStateView
    participant S as IAccountVenueStateSource
    participant B as IEventBus
    participant P as AccountStateProjector
    C->>R: reconcile(venue, account, scope)
    R->>V: captureAccountSnapshot (до первого await)
    R->>S: getAccountState(scope)
    Note over R: matchAccountState → ordersToLookUp
    R->>S: getOrderState(o) — только ordersToLookUp
    Note over R: planAccountCorrection(resolvedOrders, collateralDecimals)
    alt CORRECTION
        R->>B: publishConfirmed(TRADING_ACCOUNT_RECONCILED)
        B->>P: critical: reconcileAccount (CAS + один commit)
        R->>P: correctionResult(messageId)
    else NO_OP / DEFERRED
        R->>V: версия всё ещё версия снимка?
    end
    R-->>C: исход прохода
    Note over C: health, проверочный проход, CAS-повтор
```

1. `getAccount`. Аккаунта нет — `ACCOUNT_NOT_INITIALIZED`, к площадке не
   ходим.
2. `captureAccountSnapshot` — версия, портфель, заявки и исполнения одним
   синхронным участком до первого `await`.
3. `getAccountState(scope)` — scope из запроса, заморожен на проход.
4. `matchAccountState` → `ordersToLookUp`. Отказ matcher-а —
   `AUTHORITATIVE_STATE_REJECTED` с исходной ошибкой в `originalError`.
5. `getOrderState` только по `ordersToLookUp`, без повторов. Ответ обязан
   нести тот же `OrderId` (`ORDER_ID_MISMATCH`). `undefined` оставляет заявку
   неразрешённой — никакой автоматической отмены. Отказ запроса — отказ
   прохода. Ответы идут только в `resolvedOrders` плана, не в `openOrders`.
6. `planAccountCorrection({ local, venue, scope, resolvedOrders,
   collateralDecimals })` — `collateralDecimals` приходит из зависимостей.
7. Исход:
   - `CORRECTION` → `publishConfirmed()` → исход проектора;
   - `NO_OP` / `DEFERRED` → проверка, что версия аккаунта всё ещё версия
     снимка, иначе `VersionConflict`.

| исход проектора | ответ шины | исход прохода |
| --- | --- | --- |
| `APPLIED` / `UNCHANGED` | `Ok` | `CORRECTION_APPLIED` / `PARTIALLY_CORRECTED` |
| `APPLIED` / `UNCHANGED` | `Err` | то же + `handlerFailure` (запись — факт, повтора нет) |
| `REJECTED` (конфликт версий) | `Err` | `VersionConflict` → свежий проход |
| `REJECTED` (иное) | `Err` | `CORRECTION_REJECTED` |
| нет исхода | `Ok` | `CORRECTION_NOT_APPLIED` → `UNHEALTHY` |
| нет исхода | `Err` | `PUBLISH_FAILED` |

## Координатор

```text
request(A, scope1) ──► проход 1 (scope1)
request(A, scope2) ─┐
request(A, scope3) ─┴► проход 2 (scope2 ∪ scope3 ∪ scope перенесённых)

CORRECTION_APPLIED / PARTIALLY_CORRECTED
    → проверочный проход (≤ maxVerificationPasses, по умолчанию 3)
    → предел исчерпан: DEGRADED (VERIFICATION_PENDING)
VersionConflict
    → полностью свежий проход (≤ maxConsecutiveVersionConflicts, по умолчанию 3)
    → предел исчерпан: READY → DEGRADED (VERSION_CONFLICTS_EXHAUSTED)
DEFERRED
    → итог сразу, без немедленного повтора (нет busy loop)
```

- Scope прохода — объединение scope всех ожидающих; оно пересчитывается для
  каждого прохода цепочки, поэтому присоединившийся запрос свой scope не
  теряет.
- Итог `request()` — исход последнего прохода цепочки;
  `appliedCorrections` и `handlerFailures` — за всю цепочку.
- Повтор того же неподтверждённого расхождения его не подтверждает:
  multi-pass confirmation — следующий этап.

## Health

| статус | когда |
| --- | --- |
| `INITIALIZING` | подтверждающей сверки ещё не было |
| `READY` | verified `NO_OP`: совпало на актуальной версии, нет `unverifiedAssets` и неразрешённых заявок |
| `DEGRADED` | `DEFERRED`, `UNVERIFIED_ASSETS`, `VERIFICATION_PENDING`, `VERSION_CONFLICTS_EXHAUSTED` (`incompleteReason`, `deferralReasons`) |
| `UNHEALTHY` | технический отказ: источник, вход, состояние, шина, `CORRECTION_NOT_APPLIED` |

`lastSuccessAt` двигает только `READY`; неполная сверка ставит
`lastIncompleteAt`. Отказ соседнего обработчика после записи коррекции
пишется отдельно (`lastHandlerFailureAt` / `lastHandlerFailureReason`) и
статус не меняет. Health аккаунтов независим.

## Пример кода

```typescript
// Composition root: тот же bus и тот же проектор, что у живого контура.
import { AccountStateProjector } from '@polymarket/account-state';
import {
  AccountReconciler,
  AccountReconciliationCoordinator,
} from '@polymarket/account-reconciliation';

const projector = AccountStateProjector.create(bus);
projector.start();

const reconciler = AccountReconciler.create({
  source,                          // IAccountVenueStateSource (PolymarketAccountVenueStateSource)
  eventBus: bus,
  accountState: projector.state(), // только чтение
  corrections: projector,          // AccountCorrectionResultView
  metadata,                        // MessageMetadataGenerator рантайма
  collateralDecimals: 6,           // pUSD: on-chain decimals() = 6
});
const coordinator = AccountReconciliationCoordinator.create({ reconciler, clock });

const result = await coordinator.request(venueId, accountId, 'RECONNECT', {
  marketIds: [marketId],
  assets: [upAsset, downAsset],
});
if (result.ok && result.value.verified) {
  // состояние подтверждено площадкой на актуальной версии
}
coordinator.health().get(venueId, accountId).status; // READY | DEGRADED | UNHEALTHY | INITIALIZING
```

## Сквозные сценарии (тесты)

`packages/application/account-reconciliation/__tests__/authoritativeCoordinator.test.ts`
— настоящие шина, проектор, `AccountHotState`, reconciler, координатор,
matcher, план; fake только площадка и часы.

```text
пропущенный приватный fill   → REST → план → коррекция → проверка → READY
                               (2 прохода, 1 коррекция)
живая заявка пропала         → getOrderState CANCELED → коррекция заявки
                               (резерв не подтверждён) → свежий проход →
                               резерв → проверка → READY (3 прохода)
снимок → живая мутация       → устаревшая коррекция отвергнута CAS → свежий
                               снимок → согласованный исход
устойчивое расхождение       → DEFERRED, без мутации, без READY, без повторов
```

## Ограничения

- Устойчивое неподтверждённое расхождение остаётся `DEFERRED` до
  multi-pass confirmation.
- ACC-05 (старый `OPEN` после `CANCELED`) — на этапе подключения источника
  приватных событий.
- Runtime сверку ещё не подключает (STARTUP / PERIODIC / RECONNECT).
- Проверка неразрешённых заявок в `verified` — защитная: план при
  неразрешённой заявке всегда `DEFERRED`.
