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
- планировщика, таймеров и vendor-типов в application/domain нет;
- подтверждение устойчивых расхождений — тот же проход и тот же координатор:
  свидетельства копит `AccountReconciler` между независимыми запросами
  (`account-persistent-discrepancies.md`).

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
`DELETE AFTER MIGRATION`; его источник, фикстуры и тесты на месте. Координатор
привязан к одному reconciler-у, runtime-fallback со старого пути на новый нет.
Single-flight координатора работает внутри экземпляра, поэтому composition
root обязан не создавать два координатора для одного аккаунта: иначе они
сверяли бы его параллельно, каждый со своим health.

### Готовность — это подтверждённая версия, а не вычисленный план

`READY` значит «площадка подтвердила состояние аккаунта на версии N с
покрытием S», и это должно быть правдой в момент, когда потребитель health
его читает. Отсюда три правила:

- коррекция снимает `READY` сразу — до проверочного прохода, который может
  секундами ждать площадку;
- координатор сверяет подтверждённую версию с текущей непосредственно перед
  записью `READY`: между возвратом прохода и записью health есть асинхронная
  граница, и живое событие может успеть поднять версию;
- проверка ограниченного scope не выдаётся за проверку всего аккаунта:
  локальная позиция вне scope не подтверждена.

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
    Note over R: забрать свидетельства аккаунта
    R->>S: getAccountState(scope)
    Note over R: matchAccountState → ordersToLookUp
    R->>S: getOrderState(o) — только ordersToLookUp
    Note over R: observeDiscrepancies → accumulateEvidence
    Note over R: planAccountCorrection(resolvedOrders, collateralDecimals, persistence)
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
   синхронным участком до первого `await`. Там же проход забирает накопленные
   свидетельства аккаунта: вернутся они только при `DEFERRED` на актуальной
   версии.
3. `getAccountState(scope)` — scope из запроса, заморожен на проход
   (координатор копирует его ещё при постановке запроса в очередь).
4. `matchAccountState` → `ordersToLookUp`. Отказ matcher-а —
   `AUTHORITATIVE_STATE_REJECTED` с исходной ошибкой в `originalError`.
5. `getOrderState` только по `ordersToLookUp`, без повторов. Ответ обязан
   нести тот же `OrderId` (`ORDER_ID_MISMATCH`). `undefined` оставляет заявку
   неразрешённой — никакой автоматической отмены. Отказ запроса — отказ
   прохода. Ответы идут только в `resolvedOrders` плана, не в `openOrders`.
6. Свидетельства обновляются этим проходом: `observeDiscrepancies` по
   сравнению с учётом ответов `getOrderState`, затем `accumulateEvidence` с
   моментами начала и конца чтения. Потом `planAccountCorrection({ local,
   venue, scope, resolvedOrders, collateralDecimals, persistence })` —
   `collateralDecimals`, политика и часы приходят из зависимостей.
7. Исход:
   - `CORRECTION` → `publishConfirmed()` → исход проектора; `accountVersion`
     — версия, которую он записал;
   - `NO_OP` / `DEFERRED` → проверка, что версия аккаунта всё ещё версия
     снимка, иначе `VersionConflict`; `accountVersion` — версия снимка.
8. Покрытие: инструменты локальных позиций, которых scope не адресует, —
   `uncoveredPositions`. `NO_OP` `verified`, только если нет ни их, ни
   `unverifiedAssets` (активы живых SELL вне scope), ни неразрешённых заявок.

Исход — discriminated union по `outcome`: `CORRECTION_APPLIED` с
`verified: true` или `NO_OP` с `event` не компилируются.

| исход проектора | ответ шины | исход прохода |
| --- | --- | --- |
| `APPLIED` / `UNCHANGED` | `Ok` | `CORRECTION_APPLIED` / `PARTIALLY_CORRECTED` |
| `APPLIED` / `UNCHANGED` | `Err` | то же + `handlerFailure` (`APPLIED`: запись — факт; `UNCHANGED`: мутации не было; повтора нет в обоих случаях) |
| `REJECTED` (конфликт версий) | `Err` | `VersionConflict` → свежий проход |
| `REJECTED` (иное) | `Err` | `CORRECTION_REJECTED` |
| нет исхода | `Ok` | `AccountReconciliationCorrectionNotAppliedError` (`CORRECTION_NOT_APPLIED`) → `UNHEALTHY` |
| нет исхода | `Err` | `PUBLISH_FAILED` |

Исход первой обработки события окончательный: повторная доставка того же
`messageId` коррекцию второй раз не применяет и `APPLIED` на `REJECTED` не
перезаписывает.

## Координатор

```text
request(A, scope1) ──► проход 1 (scope1)
request(A, scope2) ─┐
request(A, scope3) ─┴► проход 2 (scope2 ∪ scope3 ∪ scope перенесённых)

CORRECTION_APPLIED / PARTIALLY_CORRECTED
    → СРАЗУ DEGRADED (VERIFICATION_PENDING)
    → проверочный проход (≤ maxVerificationPasses, по умолчанию 3)
    → предел исчерпан: остаётся DEGRADED (VERIFICATION_PENDING)
verified NO_OP
    → версия всё ещё текущая? да → READY (verifiedAccountVersion, verifiedScope)
                               нет → как VersionConflict
VersionConflict
    → полностью свежий проход (≤ maxConsecutiveVersionConflicts, по умолчанию 3)
    → предел исчерпан: READY → DEGRADED (VERSION_CONFLICTS_EXHAUSTED)
DEFERRED
    → итог сразу, без немедленного повтора (нет busy loop)
reconciler бросил
    → UNHEALTHY (RECONCILER_DEFECT), promise ожидающих отвергнут
```

- Scope прохода — объединение scope всех ожидающих; оно пересчитывается для
  каждого прохода цепочки, поэтому присоединившийся запрос свой scope не
  теряет. Scope запроса копируется в момент `request()`.
- Итог `request()` — исход последнего прохода цепочки;
  `appliedCorrections` и `handlerFailures` — за всю цепочку. Отказ цепочки
  тоже несёт `appliedCorrections` (всегда, пусть пустой): коррекция могла
  быть записана до того, как проверочный проход не прочитал площадку.
- Один координатор на аккаунт — гарантия composition root.
- Координатор устойчивую разницу не подтверждает и сам не повторяет: её
  подтверждают независимые запросы, между которыми прошёл интервал политики.
  Проверочный проход и повтор после конфликта версий — другие механизмы.

## Health

| статус | когда |
| --- | --- |
| `INITIALIZING` | подтверждающей сверки ещё не было |
| `READY` | verified `NO_OP` на версии, текущей в момент записи: нет `unverifiedAssets`, позиций вне scope и неразрешённых заявок; пишет `verifiedAccountVersion` и `verifiedScope` |
| `DEGRADED` | `VERIFICATION_PENDING` (сразу после коррекции), `DEFERRED`, `INCOMPLETE_SCOPE`, `UNVERIFIED_ASSETS`, `VERSION_CONFLICTS_EXHAUSTED` (`incompleteReason`, `deferralReasons`) |
| `UNHEALTHY` | технический отказ: источник, вход, состояние, шина, `CORRECTION_NOT_APPLIED`; дефект reconciler-а — `RECONCILER_DEFECT` |

`lastSuccessAt`, `verifiedAccountVersion` и `verifiedScope` двигает только
`READY` (вне его это история последней подтверждающей сверки); неполная
сверка ставит `lastIncompleteAt`. Живые мутации после `READY` его не снимают:
сравнивать текущую версию с `verifiedAccountVersion` — политика будущего
RiskGuard. Отказ соседнего обработчика после записи коррекции
пишется отдельно (`lastHandlerFailureAt` / `lastHandlerFailureReason`) и
статус не меняет. Health аккаунтов независим.

### Неразобранные сделки и READY

Сделка раньше принятой величины, о которой независимого факта нет, остаётся
неразобранной (`FILL_PRECEDES_BASELINE`). Если это ЕДИНСТВЕННОЕ, что план отложил,
и активы таких сделок в scope, текущие величины совпали с площадкой целиком:
проход — `NO_OP`, проверяется как обычно и даёт `READY`.

Сами сделки перечисляет `unresolvedFills` — у любого успешного прохода и в health,
независимо от статуса. Список копится: сделка, которую площадка перестала
показывать, остаётся в нём с `reportedByLastPass: false`, пока локальный учёт с ней
не согласован. Почему так — `account-persistent-discrepancies.md`, «Готовность
аккаунта и полнота истории».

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
  clock,                           // интервал между наблюдениями и момент границы
  collateralDecimals: 6,           // pUSD: on-chain decimals() = 6
});
// ОДИН координатор на аккаунт.
const coordinator = AccountReconciliationCoordinator.create({
  reconciler,
  accountState: projector.state(), // проверка версии перед READY
  clock,
});

const result = await coordinator.request(venueId, accountId, 'RECONNECT', {
  marketIds: [marketId],
  assets: [upAsset, downAsset],
  // Чьи сделки запрошены. Без связи необъяснённая разница не подтверждается.
  assetMarkets: [
    { asset: upAsset, marketId },
    { asset: downAsset, marketId },
  ],
});
if (result.ok && result.value.verified) {
  // состояние подтверждено площадкой на result.value.accountVersion
} else if (!result.ok && result.appliedCorrections.length > 0) {
  // проверка не удалась, но коррекции уже записаны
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
необъяснённое расхождение    → DEFERRED, без мутации, без READY, без повторов
```

`__tests__/persistentReconciliation.test.ts` — устойчивое расхождение: два
независимых прохода → одна коррекция → проверка → `READY`; что сбрасывает
последовательность; живые сделки после коррекции.

`__tests__/readiness.test.ts` — готовность по health:

```text
READY → коррекция            → DEGRADED, пока проверочный проход ждёт REST → READY
verified v1, мутация → v2    → не READY по v1, свежий проход → READY (v2)
позиция вне scope            → NO_OP, но DEGRADED (INCOMPLETE_SCOPE)
коррекция, затем отказ       → Err с appliedCorrections, состояние изменено
```

## Ограничения

- Устойчивое расхождение остаётся `DEFERRED`, пока не набрано независимых
  наблюдений или рядом есть другая неразрешённая причина
  (`account-persistent-discrepancies.md`, «Ограничения»).
- ACC-05 (старый `OPEN` после `CANCELED`) — на этапе подключения источника
  приватных событий.
- Runtime сверку ещё не подключает (STARTUP / PERIODIC / RECONNECT).
- Проверка неразрешённых заявок в `verified` — защитная: план при
  неразрешённой заявке всегда `DEFERRED`.
- Scope не расширяется автоматически: позиции вне scope дают
  `INCOMPLETE_SCOPE`, а не авто-запрос (динамический scope — будущий шаг).
- «Один координатор на аккаунт» не проверяется в runtime: это гарантия
  composition root.
- Transitional-путь подтверждает снимок по ответу шины (legacy), а не по
  исходу проектора — до своего удаления.
