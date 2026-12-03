# Account Correction Plan: безопасная коррекция аккаунта по факту площадки

`planAccountCorrection` (`@polymarket/account-reconciliation`) берёт
результат `matchAccountState` и строит коррекцию, которую можно применить
одной мутацией. Коррекция — готовый payload `TRADING_ACCOUNT_RECONCILED`.
Применяет её существующий `AccountStateProjector` под CAS версии аккаунта.

```mermaid
flowchart TD
    S["AccountStateSnapshot<br/>(до запросов к площадке)"] --> M
    A["AuthoritativeAccountState"] --> M["matchAccountState<br/>что расходится и насколько подтверждено"]
    M --> P["planAccountCorrection<br/>что безопасно применить и как"]
    P -->|"NO_OP"| N["публиковать нечего"]
    P -->|"DEFERRED"| D["только причины: ждать следующего прохода"]
    P -->|"CORRECTION"| E["TRADING_ACCOUNT_RECONCILED<br/>(payload = correction)"]
    E --> PR["AccountStateProjector<br/>CAS + один commit"]
    PR --> H["AccountHotState"]
```

## Почему это сделано так

- **Matcher классифицирует, planner решает, projector применяет.** Matcher
  говорит, ЧТО расходится и насколько это подтверждено. Planner решает, что
  из этого безопасно применить и КАК — доменными операциями. Projector
  остаётся единственным писателем. Классификацию planner не пересматривает:
  всё, что matcher назвал не `CONFIRMED`, откладывается как
  `NOT_CONFIRMED`.
- **Чистая синхронная функция.** Ни сети, ни часов, ни ссылок на живое
  состояние: вход — тот же `AccountStateMatchInput`, что у matcher-а.
  Результат детерминирован и не зависит от порядка массивов во входе.
- **Без нового DSL.** Коррекция — тот самый тип payload, который принимает
  проектор. Новой шины, нового хранилища и второго проектора нет.
- **Экономика только доменными операциями.** Разница баланса сама никогда
  не «применяется». Применяются исполнения (`Portfolio.applyFill`,
  `Portfolio.revertFill`), а кандидат после них обязан совпасть с площадкой.
  Поэтому эффект исполнения не применяется дважды.

## Что применяется и как

| группа | что входит | когда применяется |
| --- | --- | --- |
| записи без денег | `APPLIED → CONFIRMED`; заявка `PENDING → OPEN`; живая заявка → `CANCELED` / `EXPIRED` | расхождение `CONFIRMED`; резерв заявки не трогается |
| экономика исполнений | импорт подтверждённого исполнения, откат `FAILED`, заполнение заявок этими исполнениями | всё или ничего, после проверки кандидата (ниже) |
| резервы и внешние заявки | резерв collateral, резерв токенов актива scope, импорт живой заявки площадки | резерв стороны подтверждён matcher-ом, и живые заявки кандидата совпали с `openOrders` |

### Алгоритм шагами

1. `matchAccountState(input)`. Расхождений нет — `NO_OP`.
2. Расхождение не `CONFIRMED` — отложено `NOT_CONFIRMED`.
3. Экономика исполнений:
   1. допуск: полный collateral без расхождения или `CONFIRMED`; актив
      каждого исполнения в scope, его количество без расхождения или
      `CONFIRMED`; у исполнения локальной живой заявки известно состояние
      заявки на площадке (`openOrders` или ответ `getOrderState`);
   2. резервы портфеля сняты (деньги и токены целиком свободны);
   3. откаты `FAILED` — от последнего применённого к первому,
      `Portfolio.revertFill(fill, record.positionBefore)`;
   4. импорт подтверждённых исполнений по времени, затем по `FillId`:
      резерв ровно под исполнение + `Portfolio.applyFill`; локальная живая
      заявка — `accept()` (если `PENDING`) + `Order.applyFill`, её резерв
      потреблён (`BUY size × цена заявки`, `SELL size`);
   5. проверка кандидата против площадки — см. ниже. Любое несовпадение —
      пакет откладывается целиком.
4. Заявки без денег: импорт внешних (`Order.rehydrate` с фактами площадки)
   и переходы статуса (`accept` / `cancel` / `expire`).
5. Резервы: подтверждённая сторона — резерв из `openOrders`; иначе —
   локальный резерв минус потреблённое исполнениями заявок.
6. `APPLIED → CONFIRMED` для `VENUE_CONFIRMED`.
7. Ничего не изменилось — `DEFERRED`, иначе `CORRECTION`.

Если итоговый резерв не помещается в деньги кандидата, план строится
заново без экономики и без изменения резервов. Изменения без денег
безопасны всегда.

## Как исключается двойное применение экономики

```text
кандидат после исполнений:
  total                      == collateralBalance площадки
  количество актива пакета   == assetBalances площадки
  заполнение заявки пакета   == filledSize площадки (статус тот же или
                                достижим cancel / expire)
  резерв стороны             ≥ потреблённого исполнениями её заявок
иначе — экономика откладывается целиком
```

Пример: эффект исполнения уже отражён локально, а записи о нём нет.

```text
локально   available 88, UP 20 (деньги и лот уже есть), записи f1 нет
площадка   collateral 88, UP 20, f1 CONFIRMED
matcher    FILL f1 DISCOVERED CONFIRMED; баланс и актив совпадают
импорт f1  total 88 − 12 = 76 ≠ 88
план       DEFERRED: FILL f1 CANDIDATE_DIVERGES
           «collateral after fills is 76, venue reports 88»
```

Пропущенное исполнение применяется один раз:

```text
локально   available 88, reserved 12 под o1 (BUY 20 @ 0.6), f1 не дошёл
площадка   collateral 88, UP 20, f1 CONFIRMED, getOrderState(o1) = FILLED
matcher    COLLATERAL_TOTAL CONFIRMED [f1], ASSET_QUANTITY UP CONFIRMED [f1],
           ORDER o1 STATE_DIFFERS CONFIRMED, FILL f1 DISCOVERED CONFIRMED,
           COLLATERAL_RESERVED NEEDS_FRESH_PASS (поздний getOrderState)
план       f1 импортирован; total 100 − 12 = 88 == площадке; UP 20;
           o1 FILLED; резерв 12 − 12 (потреблён f1) = 0
           отложено: COLLATERAL_RESERVED NOT_CONFIRMED
следующий  matchAccountState → matches: true → NO_OP
```

## Откат `FAILED`: настоящий FIFO-провенанс, а не встречная сделка

Откат SELL встречной покупкой создал бы новый лот по цене продажи и оставил
бы реализованный PnL. Настоящее состояние — это лоты, которые FIFO тогда
закрыл, с ценами входа и комиссиями. Их знает только позиция ДО
исполнения.

- `AccountHotState` при `TRADING_ACCOUNT_FILL_APPLIED` записывает в
  `AccountFillRecord.positionBefore` позицию инструмента из текущего
  портфеля. Это собственное состояние аккаунта, а не расчёт.
- `Portfolio.revertFill(fill, positionBefore)` применяет исполнение к этой
  позиции ТЕМ ЖЕ шагом, что `applyFill`. Результат обязан совпасть с текущей
  позицией (`samePositionState`). Тогда позиция становится
  `positionBefore`, деньги — минус нетто-поток исполнения.

```text
лоты 10 @ 0.40 (комиссия 0.1) + 10 @ 0.60; SELL 15 @ 0.70, комиссия 0.2
после SELL      лоты 5 @ 0.60, реализованный PnL 3.5, available 100.2
площадка        SELL FAILED, collateral 89.9, UP 20
после отката    лоты 10 @ 0.40 (0.1) + 10 @ 0.60, PnL 0, available 89.9
```

После исполнения позицию меняли (следующее исполнение того же
инструмента) — повтор не совпадает, откат отказывает
(`REVERT_NOT_PROVABLE`). Историю он не выдумывает:

```text
b1 BUY 10 @ 0.4 APPLIED, b2 BUY 5 @ 0.6 CONFIRMED; площадка: b1 FAILED
план  DEFERRED: COLLATERAL_TOTAL, ASSET_QUANTITY UP, FILL b1 — REVERT_NOT_PROVABLE
```

`CONFIRMED` не откатывается никогда: такое расхождение у matcher-а —
`FINALITY_CONFLICT`. `MATCHED` / `MINED` / `RETRYING` не откатываются и не
подтверждаются.

## Заявки

| что | как |
| --- | --- |
| внешняя живая заявка (`DISCOVERED`) | `Order.rehydrate`: факты площадки, `timestamp = createdAt` площадки, `accountId` аккаунта; `strategyId`, `reason` — нет; средняя цена и `fillIds` прошлых исполнений неизвестны и не выдумываются |
| `PENDING`, которую площадка знает | `accept()` |
| отменена / истекла на площадке | `cancel()` без причины / `expire()`; резерв остаётся до подтверждённого резерва |
| `REJECTED` | не применяется: `reject()` требует причины, которой площадка не сообщает |
| нет среди открытых, ответа нет (`NEEDS_ORDER_LOOKUP`) | ничего: отсутствие — не отмена |
| исполнено на площадке больше | только через подтверждённые исполнения этой заявки; иначе `ORDER_PROGRESS_UNEXPLAINED` |

Отмена по ответу `getOrderState` сходится за два прохода. Резерв, сложенный
из позднего ответа, matcher не подтверждает, поэтому его снимает только
следующий проход:

```text
проход 1  o1 OPEN, reserved 12; getOrderState(o1) = CANCELED
          → o1 CANCELED; резерв 12 остаётся (available занижен, не завышен)
проход 2  o1 CANCELED локально; резерв площадки 0 против 12 — CONFIRMED
          → резерв снят, available +12
```

## Резервы

```text
сторона подтверждена  matcher: расхождения резерва нет или CONFIRMED,
                      и живые заявки кандидата этой стороны == openOrders
                      (id, цена, объём, исполнено); для актива ещё и
                      количество кандидата == площадке
  → резерв = выведенный из openOrders; импорт заявок этой стороны принят
иначе
  → резерв = локальный − потреблённый исполнениями заявок;
    импорт заявок этой стороны отложен RESERVE_NOT_CONFIRMED
```

```text
o1 BUY 50 @ 0.6, reserved 30; пропущено f1 BUY 20; площадка: o1 исполнено 20
→ o1 PARTIALLY_FILLED; total 88; резерв (50 − 20) × 0.6 = 18; available 70
```

Внешняя заявка без резерва не импортируется: заявка, под которую локально
не отложены деньги или токены, завысила бы `available`. SELL на активе вне
scope не импортируется вовсе (`ASSET_OUT_OF_SCOPE`): его токенный учёт этим
проходом не проверен.

## Почему расхождение отложено

| причина | смысл |
| --- | --- |
| `NOT_CONFIRMED` | класс matcher-а не `CONFIRMED` (`IN_FLIGHT`, `NEEDS_*`, `CONFLICT`, `UNDETERMINED`) |
| `COLLATERAL_NOT_CONFIRMED` | исполнениям нужен подтверждённый полный collateral |
| `ASSET_NOT_CONFIRMED` | актив исполнения вне scope или его количество не подтверждено |
| `ORDER_STATE_UNKNOWN` | исполнение локальной живой заявки, состояние которой площадка не сообщила |
| `REVERT_NOT_PROVABLE` | позицию меняли после исполнения — откат не доказать |
| `DOMAIN_REJECTED` | доменная операция отказала (нехватка лотов, время раньше открытия позиции, пыль) |
| `CANDIDATE_DIVERGES` | кандидат не совпал с площадкой; резерв не поместился в деньги |
| `ORDER_PROGRESS_UNEXPLAINED` | заполнение заявки на площадке не объясняется подтверждёнными исполнениями |
| `RESERVE_NOT_CONFIRMED` | живой заявке нужен резерв, а резерв её стороны не подтверждён |
| `ASSET_OUT_OF_SCOPE` | SELL на активе вне scope |
| `ORDER_TRANSITION_UNSUPPORTED` | переход потребовал бы неизвестного локального атрибута |
| `DEPENDS_ON_DEFERRED` | исправление зависит от отложенного изменения |

Каждое расхождение сравнения попадает в план ровно один раз: оно либо
исправлено коррекцией, либо отложено с причиной.

## Атомарность

```text
expectedAccountVersion == account.version   (CAS — проверяется ДО содержимого)
+ портфель, заявки, подтверждения и откаты проверены целиком
        ↓
ОДИН commit → account.version += 1, глобальная версия += 1
```

При любой ошибке нет ни частичной мутации, ни приращения версии, ни
изменения `lastMutationAt`. Состояние изменилось между снимком и
применением — `AccountReconciliationVersionConflictError`, коррекция
отвергается целиком. Ответ на это — свежий проход, а не повтор того же
плана. Повторная сверка согласованного состояния — `NO_OP`.

Для откатов `TRADING_ACCOUNT_RECONCILED` получил поле `revertedFills`:

```text
APPLIED → REVERTED (revertedAt = время коррекции, revertReason из коррекции)
REVERTED → no-op;  CONFIRMED → Err;  нет локально → Err;
тот же FillId в fills и revertedFills → Err
```

## Неизвестный провенанс инвентаря

```text
площадка UP 10, известные лоты 8, исполнений, объясняющих +2, нет
→ ASSET_QUANTITY NEEDS_FRESH_PASS, provenance UNKNOWN → отложено NOT_CONFIRMED
```

Planner не создаёт исполнений и лотов, не придумывает цену входа, не
считает себестоимость нулевой и не уменьшает владение. Независимые
изменения (например, импорт внешней BUY) применяются, позиция UP остаётся
прежней. Продажа сверх известных лотов тоже не применяется — ни
отрицательных, ни нулевых лотов, ни ложного PnL.

Модель неатрибутированного инвентаря в `Position` сознательно НЕ добавлена:
здесь необъяснённая разница всегда `NEEDS_FRESH_PASS`, и применять её
нечего. Модель понадобится вместе с политикой подтверждения устойчивого
расхождения несколькими проходами — это следующий этап.

## Изменения модели и почему они минимальны

| изменение | зачем |
| --- | --- |
| `Portfolio.revertFill(fill, positionBefore)`; общий шаг `_positionAfterFill` с `applyFill` | точный откат, доказанный повтором того же шага; второй FIFO-учёт не нужен |
| `AccountFillRecord.positionBefore` (пишет `AccountHotState` при `FILL_APPLIED`) | FIFO-провенанс: без него откат SELL невозможен |
| `TRADING_ACCOUNT_RECONCILED.revertedFills`; `reconcileAccount` переводит `APPLIED → REVERTED` | откат — часть той же атомарной коррекции |
| `AuthoritativeOrderState.createdAt` (CLOB `created_at`) | время создания импортированной заявки — факт площадки, а не выдумка |
| `Order.cancel()` без причины оставляет её пустой | было `'User cancelled'` — выдуманная причина для отмены, о которой сообщила площадка |
| VWAP заявки: неизвестная средняя остаётся неизвестной | импортированная заявка без средней иначе получила бы VWAP последнего исполнения |

## Пример кода

```typescript
import { captureAccountSnapshot } from '@polymarket/account-state';
import { planAccountCorrection } from '@polymarket/account-reconciliation';

const local = captureAccountSnapshot(view.getAccount(venueId, accountId)!);
const venue = await source.getAccountState(venueId, accountId, scope);
if (!venue.ok) return venue;

const plan = planAccountCorrection({ local, venue: venue.value, scope, collateralDecimals: 6 });
if (!plan.ok) return plan;
switch (plan.value.kind) {
  case 'NO_OP':
    break; // состояние согласовано
  case 'DEFERRED':
    log.info('correction deferred', { reasons: plan.value.deferred.map((d) => d.reason) });
    break;
  case 'CORRECTION':
    await bus.publishConfirmed({
      type: 'TRADING_ACCOUNT_RECONCILED',
      payload: plan.value.correction,
      metadata: metadata.nextRoot(),
    });
}
```

## Ограничения

- **Зависимости консервативны.** Все исполнения меняют общий collateral,
  поэтому экономика исполнений — один пакет: необъяснённый депозит или
  сделка в полёте откладывают импорт всех подтверждённых исполнений до
  следующего прохода.
- **Откат при последующих исполнениях инструмента отказывает**, а не
  переигрывает их.
- **Заявка откаченного исполнения не меняется**, пока площадка не сообщила
  её состояние. Если площадка уменьшит `size_matched` после `FAILED`,
  matcher назовёт заявку `NEEDS_FRESH_PASS` (площадка «позади»), и она
  останется спорной: правило площадки не документировано.
- **Импорт исполнения раньше открытия позиции отказывает**
  (`DOMAIN_REJECTED`): `Position.addLots` требует время не раньше
  `openedAt`. Себестоимость FIFO для пропущенной продажи считается по лотам
  на момент сверки.
- **Неатрибутированный инвентарь не исправляется** — до политики нескольких
  проходов.
- **Идентификатор позиции**, которую открыло импортированное исполнение, —
  `position:<FillId>`: локальный суррогатный ключ, выведенный из факта.

## Старый путь сверки

| компонент | категория | почему |
| --- | --- | --- |
| `AccountHotState.reconcileAccount`, `AccountStateProjector`, `TRADING_ACCOUNT_RECONCILED` | KEEP / изменён | тот же CAS и один commit; добавлены откаты |
| `matchAccountState`, `IAccountVenueStateSource`, `Authoritative*State` | KEEP / изменён | вход planner-а; добавлен `createdAt` |
| `AccountReconciliationCoordinator`, health, trigger | KEEP | single-flight, coalescing и конфликты версий переиспользуются следующей миграцией |
| `AccountReconciler`, `IAccountReconciliationSource`, `AccountReconciliationUnresolvedOrderError`, `FakeAccountReconciliationSource` | DELETE AFTER MIGRATION | единственный потребитель — координатор; удаляются, когда он переедет на `IAccountVenueStateSource` + matcher + planner |
| замена портфеля целиком снимком источника | DELETE AFTER MIGRATION | живёт только в `AccountReconciler`; planner строит портфель доменными операциями |

DELETE NOW: потребителей без замены не нашлось. Старый путь — единственный
потребитель старого источника, а сам он нужен координатору, пока тот не
переехал.

## Тесты

| файл | что проверяет |
| --- | --- |
| `account-reconciliation/__tests__/planAccountCorrection.test.ts` | сценарии 1–26, 31–32: no-op, пропущенные BUY/SELL, исполнение без заявки, `APPLIED → CONFIRMED` без повторной экономики, откат BUY с комиссией и SELL по FIFO, отказ при последующих исполнениях, полёт, конфликты, импорт внешних заявок, отмена в два прохода, частичное исполнение, BUY/SELL вне scope, округление, `NEEDS_ORDER_LOOKUP`, `NEEDS_FRESH_PASS`, равные резервы, неизвестный провенанс, двойной эффект, зависимости, валидность кандидата, детерминизм, неизменность входа |
| `account-reconciliation/__tests__/correctionIntegration.test.ts` | сквозной путь «пропущенный FILL_APPLIED → план → проектор → повторный matcher чист», откат SELL после живого `FILL_APPLIED`, атомарность, CAS, одна версия, повтор, изоляция аккаунтов |
| `account-state/__tests__/fillProvenance.test.ts`, `reconciliationFills.test.ts` | запись `positionBefore`; откаты в коррекции и их отказы |
| `portfolio/__tests__/unit/Portfolio.revertFill.test.ts` | точный откат BUY/SELL, отказ без доказательства, fail-closed |

Мутации, пойманные тестами: без проверки total кандидата; без допуска по
collateral и по активу; без потребления резерва BUY и SELL; резерв без учёта
класса matcher-а и без сверки живых заявок; откат от первого применённого;
без подтверждений `APPLIED → CONFIRMED`; запасной план без заморозки
резервов; без проверки состояния заявки; откат без провенанса; без проверки
заполнения заявки; токенный резерв без проверки количества; SELL вне scope
импортирован; без проверки «резерв ≥ потреблённого».
