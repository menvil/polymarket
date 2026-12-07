/**
 * Исход одного прохода сверки — общий для reconciler-ов и координатора.
 *
 * @remarks
 * Успешно ВЫЧИСЛЕННЫЙ план — ещё не восстановленный аккаунт. Поэтому `Ok`
 * прохода различает, что именно он сделал и что подтвердил:
 *
 * ```text
 * NO_OP                проверенные части состояния совпали с площадкой на
 *                      актуальной версии; verified — если проверено всё
 *                      необходимое (нет unverifiedAssets и неразрешённых заявок)
 * CORRECTION_APPLIED   коррекция применена проектором (publishConfirmed);
 *                      согласованность ещё НЕ подтверждена — нужен свежий проход
 * PARTIALLY_CORRECTED  коррекция применена, но часть расхождений отложена
 * DEFERRED             расхождения есть, безопасно применить нечего
 * SNAPSHOT_APPLIED     TRANSITIONAL: полный снимок старого источника принят
 *                      проектором (применён или no-op) — семантика старой
 *                      сверки, где снимок и есть истина
 * ```
 *
 * Конфликт версий, отказ источника, входа, состояния или шины — `Err`
 * ({@link AccountReconciliationError}).
 */
import type { TradingAccountReconciledEvent } from '@polymarket/application-events';
import type { OrderId } from '@polymarket/ids';
import type { Result } from '@polymarket/result';
import type { AccountCorrectionPlan } from './accountCorrectionPlan.js';
import type { AccountVenueStateScope } from './AuthoritativeAccountState.js';
import type { AccountReconciliationError } from './errors.js';

/** Что сделал успешный проход (см. описание модуля). */
export type AccountReconciliationOutcome =
  | 'NO_OP'
  | 'CORRECTION_APPLIED'
  | 'PARTIALLY_CORRECTED'
  | 'DEFERRED'
  | 'SNAPSHOT_APPLIED';

/**
 * Успешный проход сверки.
 *
 * @remarks
 * `event` есть только у прохода, который опубликовал коррекцию
 * (`CORRECTION_APPLIED`, `PARTIALLY_CORRECTED`, transitional
 * `SNAPSHOT_APPLIED`): успех означает, что ИМЕННО это событие прошло
 * critical-обработчики (`IEventBus.publishConfirmed()`).
 *
 * `verified` — подтверждает ли проход согласованность аккаунта на версии, на
 * которой он выполнен. Только такой проход может перевести health в `READY`.
 *
 * `appliedCorrections` заполняет координатор: коррекции, применённые за всю
 * цепочку проходов, обслуживших запрос (коррекция → проверочный проход →
 * …). Итоговый `outcome` — исход ПОСЛЕДНЕГО прохода цепочки.
 *
 * @example
 * ```typescript
 * const result = await coordinator.request(venueId, accountId, 'RECONNECT', scope);
 * if (result.ok && result.value.verified) {
 *   // локальное состояние подтверждено площадкой на актуальной версии
 * }
 * ```
 */
export interface AccountReconciliationPass {
  /** Что сделал проход */
  readonly outcome: AccountReconciliationOutcome;
  /** Подтверждена ли согласованность на версии прохода */
  readonly verified: boolean;
  /** Опубликованное и обработанное событие коррекции, если проход её применил */
  readonly event?: TradingAccountReconciledEvent;
  /** План, на котором основан проход (целевой путь) */
  readonly plan?: AccountCorrectionPlan;
  /** Scope, с которым выполнен проход (целевой путь) */
  readonly scope?: AccountVenueStateScope;
  /** Заявки, состояние которых площадка не доказала (`getOrderState` → `undefined`) */
  readonly unresolvedOrders?: readonly OrderId[];
  /** Коррекции, применённые за цепочку проходов запроса (заполняет координатор) */
  readonly appliedCorrections?: readonly TradingAccountReconciledEvent[];
  /**
   * Отказ ДРУГОГО critical-обработчика события коррекции этого прохода
   * (или шины) уже после того, как `AccountStateProjector` её записал.
   *
   * @remarks
   * Запись — факт: коррекция повторно не применяется. Отказ фиксируется
   * отдельно (health: `lastHandlerFailureAt` / `lastHandlerFailureReason`).
   */
  readonly handlerFailure?: unknown;
  /** Такие отказы за цепочку проходов запроса (заполняет координатор) */
  readonly handlerFailures?: readonly unknown[];
}

/** Исход одного прохода сверки. */
export type AccountReconciliationPassResult = Result<
  AccountReconciliationPass,
  AccountReconciliationError
>;
