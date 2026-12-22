/**
 * Исход одного прохода сверки — общий для reconciler-ов и координатора.
 *
 * @remarks
 * Успешно ВЫЧИСЛЕННЫЙ план — ещё не восстановленный аккаунт. Поэтому `Ok`
 * прохода различает, что именно он сделал и что подтвердил:
 *
 * ```text
 * NO_OP                проверенные части состояния совпали с площадкой на
 *                      актуальной версии; verified — если покрытие полное
 *                      (нет unverifiedAssets, позиций вне scope и
 *                      неразрешённых заявок). Прошлое при этом может быть
 *                      неполным (unresolvedFills)
 * CORRECTION_APPLIED   проектор ЗАПИСАЛ коррекцию (его исход по messageId);
 *                      согласованность ещё НЕ подтверждена — нужен свежий проход
 * PARTIALLY_CORRECTED  коррекция записана, но часть расхождений отложена
 * DEFERRED             расхождения есть, безопасно применить нечего
 * SNAPSHOT_APPLIED     TRANSITIONAL: шина подтвердила обработку полного снимка
 *                      старого источника — legacy-подтверждение уровня шины,
 *                      а не исход проектора; семантика старой сверки, где
 *                      снимок и есть истина
 * ```
 *
 * Тип — discriminated union по `outcome`: `verified: true` допускают только
 * `NO_OP` и transitional `SNAPSHOT_APPLIED`, `event` есть только у прохода,
 * который опубликовал коррекцию. Состояния вроде «`CORRECTION_APPLIED` и
 * `verified: true`» не компилируются.
 *
 * Конфликт версий, отказ источника, входа, состояния или шины — `Err`
 * ({@link AccountReconciliationError}).
 */
import type { TradingAccountReconciledEvent } from '@polymarket/application-events';
import type { InstrumentId, OrderId } from '@polymarket/ids';
import type { Result } from '@polymarket/result';
import type { AccountCorrectionPlan } from './accountCorrectionPlan.js';
import type { AccountVenueStateScope } from './AuthoritativeAccountState.js';
import type { AccountReconciliationError } from './errors.js';
import type { UnresolvedFill } from './unresolvedFills.js';

/** Что сделал успешный проход (см. описание модуля). */
export type AccountReconciliationOutcome = AccountReconciliationPass['outcome'];

/**
 * Поля, общие для всех исходов прохода.
 *
 * @remarks
 * `accountVersion` — версия аккаунта, к которой относится исход:
 *
 * ```text
 * NO_OP / DEFERRED          версия снимка; reconciler проверил, что она всё
 *                           ещё текущая, после всех await
 * CORRECTION_APPLIED /      версия, которую проектор записал коррекцией
 * PARTIALLY_CORRECTED       (или оставил, если коррекция ничего не изменила)
 * SNAPSHOT_APPLIED          TRANSITIONAL: версия сразу после подтверждения шины
 * ```
 *
 * По ней координатор ещё раз проверяет актуальность непосредственно перед
 * тем, как поставить `READY`, и записывает её в health как
 * `verifiedAccountVersion`.
 *
 * `appliedCorrections` и `handlerFailures` заполняет координатор: коррекции
 * и отказы соседних обработчиков за всю цепочку проходов, обслуживших запрос
 * (коррекция → проверочный проход → …). Итоговый `outcome` — исход
 * ПОСЛЕДНЕГО прохода цепочки.
 */
interface AccountReconciliationPassBase {
  /** Версия аккаунта, к которой относится исход прохода */
  readonly accountVersion: number;
  /** План, на котором основан проход (целевой путь) */
  readonly plan?: AccountCorrectionPlan;
  /** Scope, с которым запрошена площадка (целевой путь) */
  readonly scope?: AccountVenueStateScope;
  /** Заявки, состояние которых площадка не доказала (`getOrderState` → `undefined`) */
  readonly unresolvedOrders?: readonly OrderId[];
  /**
   * Инструменты локальных позиций, которые scope не покрывает (целевой путь).
   *
   * @remarks
   * Баланс площадки по ним не запрашивался, поэтому их согласие проходом не
   * доказано. Непустой список не даёт проходу стать `verified`: проверка
   * ограниченного scope не выдаётся за проверку всего аккаунта.
   */
  readonly uncoveredPositions?: readonly InstrumentId[];
  /**
   * Исполнения площадки, с которыми локальный учёт после прохода не согласован
   * (целевой путь); нет поля — таких нет.
   *
   * @remarks
   * Не только из ответа этого прохода: сделка, которую площадка показала раньше,
   * остаётся здесь, пока её не разобрали, — см. {@link UnresolvedFill}. Они НЕ
   * применены и обработанными НЕ помечены: себестоимость и PnL из них не
   * восстановлены. Сами по себе `verified` они не снимают: это решают текущие
   * величины.
   */
  readonly unresolvedFills?: readonly UnresolvedFill[];
  /** Коррекции, применённые за цепочку проходов запроса (заполняет координатор) */
  readonly appliedCorrections?: readonly TradingAccountReconciledEvent[];
  /** Отказы соседних обработчиков за цепочку проходов запроса (заполняет координатор) */
  readonly handlerFailures?: readonly unknown[];
}

/**
 * Проход без расхождений в проверенных частях.
 *
 * @example
 * ```typescript
 * if (pass.outcome === 'NO_OP' && pass.verified) {
 *   // согласованность подтверждена на pass.accountVersion
 * }
 * ```
 */
export interface AccountReconciliationNoOpPass extends AccountReconciliationPassBase {
  readonly outcome: 'NO_OP';
  /** Подтверждена ли согласованность всего аккаунта на `accountVersion` */
  readonly verified: boolean;
  readonly event?: never;
  readonly handlerFailure?: never;
}

/**
 * Проход, который нашёл расхождения, но безопасно применить ему нечего.
 *
 * @example
 * ```typescript
 * if (pass.outcome === 'DEFERRED') pass.plan?.deferred; // → причины
 * ```
 */
export interface AccountReconciliationDeferredPass extends AccountReconciliationPassBase {
  readonly outcome: 'DEFERRED';
  readonly verified: false;
  readonly event?: never;
  readonly handlerFailure?: never;
}

/**
 * Проход, коррекцию которого записал `AccountStateProjector`.
 *
 * @remarks
 * Успех означает исход ПРОЕКТОРА по `messageId` события (`APPLIED` или
 * `UNCHANGED`), а не то, что все critical-обработчики события прошли:
 * отказ соседнего обработчика того же события лежит в `handlerFailure`.
 *
 * @example
 * ```typescript
 * if (pass.outcome === 'CORRECTION_APPLIED') pass.event.metadata.messageId;
 * ```
 */
export interface AccountReconciliationCorrectionPass extends AccountReconciliationPassBase {
  readonly outcome: 'CORRECTION_APPLIED' | 'PARTIALLY_CORRECTED';
  readonly verified: false;
  /** Опубликованное событие, которое проектор записал */
  readonly event: TradingAccountReconciledEvent;
  /**
   * Отказ ДРУГОГО critical-обработчика события коррекции этого прохода
   * (или шины) уже после того, как `AccountStateProjector` её записал.
   *
   * @remarks
   * Если проектор что-то изменил (`APPLIED`), запись — факт; если признал
   * коррекцию совпадающей (`UNCHANGED`), мутации не было. В обоих случаях
   * коррекция повторно не применяется, а отказ фиксируется отдельно
   * (health: `lastHandlerFailureAt` / `lastHandlerFailureReason`).
   */
  readonly handlerFailure?: unknown;
}

/**
 * TRANSITIONAL: проход старой сверки, полный снимок которой шина подтвердила.
 *
 * @remarks
 * Legacy-подтверждение уровня шины (`publishConfirmed()` → `Ok`), а не исход
 * проектора: если проектор остановлен, шина тоже вернёт `Ok`. Целевой путь
 * так не решает — см. `AccountReconciler`. Удаляется вместе с
 * `TransitionalAccountReconciler`.
 *
 * @example
 * ```typescript
 * if (pass.outcome === 'SNAPSHOT_APPLIED') pass.event;
 * ```
 */
export interface AccountReconciliationSnapshotPass extends AccountReconciliationPassBase {
  readonly outcome: 'SNAPSHOT_APPLIED';
  readonly verified: true;
  /** Опубликованный снимок */
  readonly event: TradingAccountReconciledEvent;
  readonly handlerFailure?: never;
}

/**
 * Успешный проход сверки.
 *
 * @remarks
 * `verified` — подтверждает ли проход согласованность аккаунта на
 * `accountVersion`. Только такой проход может перевести health в `READY`, и
 * только если `accountVersion` всё ещё текущая в момент записи health.
 *
 * @example
 * ```typescript
 * const result = await coordinator.request(venueId, accountId, 'RECONNECT', scope);
 * if (result.ok && result.value.verified) {
 *   // локальное состояние подтверждено площадкой на result.value.accountVersion
 * }
 * ```
 */
export type AccountReconciliationPass =
  | AccountReconciliationNoOpPass
  | AccountReconciliationDeferredPass
  | AccountReconciliationCorrectionPass
  | AccountReconciliationSnapshotPass;

/** Исход одного прохода сверки. */
export type AccountReconciliationPassResult = Result<
  AccountReconciliationPass,
  AccountReconciliationError
>;

/**
 * Отказ цепочки проходов, обслужившей запрос координатора.
 *
 * @remarks
 * Цепочка могла записать коррекцию и только потом отказать (проверочный
 * проход не прочитал площадку, серия конфликтов исчерпана). Состояние при
 * этом уже изменилось, и отказ обязан это сообщать: `appliedCorrections`
 * есть ВСЕГДА — пустой список значит «ни одна коррекция не записана».
 */
export interface AccountReconciliationRequestFailure {
  readonly ok: false;
  /** Отказ последнего прохода цепочки */
  readonly error: AccountReconciliationError;
  /** Коррекции, записанные цепочкой до отказа (пусто — ни одной) */
  readonly appliedCorrections: readonly TradingAccountReconciledEvent[];
  /** Отказы соседних обработчиков за цепочку, если были */
  readonly handlerFailures?: readonly unknown[];
}

/**
 * Исход запроса координатора — исход цепочки проходов.
 *
 * @remarks
 * Совместим с {@link AccountReconciliationPassResult} (`ok` / `value` /
 * `error`); отказ дополнительно несёт коррекции, записанные цепочкой.
 *
 * @example
 * ```typescript
 * const result = await coordinator.request(venueId, accountId, 'RECONNECT', scope);
 * if (!result.ok && result.appliedCorrections.length > 0) {
 *   // проверка не удалась, но состояние уже исправлено этими коррекциями
 * }
 * ```
 */
export type AccountReconciliationRequestResult =
  | { readonly ok: true; readonly value: AccountReconciliationPass }
  | AccountReconciliationRequestFailure;
