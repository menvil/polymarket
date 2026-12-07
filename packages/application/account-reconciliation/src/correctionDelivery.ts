/**
 * Общие шаги прохода сверки: защищённое чтение источника и доставка
 * коррекции.
 *
 * @remarks
 * Чтение источника у обоих reconciler-ов — целевого {@link AccountReconciler}
 * и transitional {@link TransitionalAccountReconciler} — общее. Доставка
 * коррекции у них РАЗНАЯ:
 *
 * ```text
 * guardSourceRead              оба пути: адаптер бросил вместо Err →
 *                              SourceError (fail closed)
 * deliverProjectedCorrection   целевой путь: publishConfirmed, затем исход
 *                              ПРОЕКТОРА по messageId решает, записана ли
 *                              коррекция; ответ шины — только про обработку
 * publishCorrection            TRANSITIONAL: publishConfirmed → исход шины
 *                              для ИМЕННО этого события (legacy-подтверждение
 *                              уровня шины; проектор не спрашивается)
 * ```
 */
import type { TradingAccountReconciledEvent } from '@polymarket/application-events';
import {
  AccountReconciliationVersionConflictError,
  type AccountCorrectionApplication,
  type AccountCorrectionResultView,
} from '@polymarket/account-state';
import { CriticalHandlerError } from '@polymarket/errors/event-bus';
import type { IEventBus } from '@polymarket/event-bus';
import type { AccountId, OrderId, VenueId } from '@polymarket/ids';
import type { MessageMetadataGenerator } from '@polymarket/messages';
import { Err, Ok, type Result } from '@polymarket/result';
import {
  AccountReconciliationCorrectionNotAppliedError,
  AccountReconciliationPublishError,
  AccountReconciliationSourceError,
  AccountReconciliationValidationError,
  type AccountReconciliationError,
  type AccountReconciliationSourceOperation,
  type AccountVenueStateSourceOperation,
} from './errors.js';

/**
 * Вызывает чтение источника, превращая нарушение контракта порта в `Err`.
 *
 * @param operation - Какое чтение выполняется (имя метода порта)
 * @param venueId - Площадка аккаунта
 * @param accountId - Аккаунт
 * @param read - Само чтение
 * @param orderId - Заявка для адресного чтения
 * @returns Результат чтения либо `Err`, если адаптер бросил исключение
 * @throws Не бросает
 *
 * @remarks
 * Порт обещает `Result`, но адаптер может нарушить обещание — бросить или
 * отвергнуть promise. Такое чтение считается неудавшимся (fail closed): снимок
 * без него неполон, а исключение, выпущенное наружу, сорвало бы координатору
 * его single-flight. Исходное исключение сохраняется в `originalError`.
 *
 * @example
 * ```typescript
 * const state = await guardSourceRead('getAccountState', venueId, accountId, () =>
 *   source.getAccountState(venueId, accountId, scope),
 * );
 * ```
 */
export async function guardSourceRead<T>(
  operation: AccountReconciliationSourceOperation | AccountVenueStateSourceOperation,
  venueId: VenueId,
  accountId: AccountId,
  read: () => Promise<Result<T, AccountReconciliationSourceError>>,
  orderId?: OrderId,
): Promise<Result<T, AccountReconciliationSourceError>> {
  try {
    return await read();
  } catch (error) {
    return Err(
      new AccountReconciliationSourceError(
        operation,
        venueId,
        accountId,
        `source threw instead of returning Err: ${error instanceof Error ? error.message : String(error)}`,
        { ...(orderId === undefined ? {} : { orderId }), originalError: error },
      ),
    );
  }
}

/** Зависимости подтверждённой публикации коррекции. */
export interface CorrectionDeliveryDependencies {
  /** Canonical-шина живого контура */
  readonly eventBus: IEventBus;
  /** Генератор canonical metadata рантайма */
  readonly metadata: MessageMetadataGenerator;
}

/**
 * Публикует коррекцию и переводит исход шины в исход прохода.
 *
 * @param deps - Шина и генератор metadata
 * @param payload - Payload `TRADING_ACCOUNT_RECONCILED` (снимок или `plan.correction`)
 * @returns Опубликованное и обработанное событие либо отказ
 * @throws Не бросает
 *
 * @remarks
 * Публикация — `IEventBus.publishConfirmed()`, а не `publish()`: обычный
 * `publish()` при уже активном drain подтверждает только постановку в
 * очередь, и успех прохода не означал бы, что коррекция применена.
 * `publishConfirmed()` дожидается существующего backlog, ставит событие
 * первым в новый drain и возвращает исход ИМЕННО его обработки.
 *
 * Подписка проектора critical, поэтому отказ состояния приходит сюда как
 * `CriticalHandlerError` с исходной ошибкой в `context.originalError`:
 *
 * ```text
 * НАШЕ событие, originalError — VersionConflict → вернуть его как есть (гонка)
 * НАШЕ событие, любая другая ошибка              → CORRECTION_REJECTED
 * critical-ошибка на ДРУГОМ событии drain'а      → PUBLISH_FAILED
 * QueueOverflowError / исключение               → PUBLISH_FAILED
 * ```
 *
 * «Наше» определяется по `context.messageId`, а не по типу события:
 * координатор сверяет разные аккаунты параллельно, и `publishConfirmed()`
 * возвращает отказ уже стоявшего backlog — например, коррекции другого
 * аккаунта. Чужой отказ означает, что наше событие не публиковалось, поэтому
 * он — `PUBLISH_FAILED`, а не диагноз нашего снимка. Конфликт распознаётся
 * по классу, а не по тексту.
 *
 * @example
 * ```typescript
 * const delivered = await publishCorrection({ eventBus, metadata }, plan.correction);
 * if (delivered.ok) delivered.value; // событие прошло проектор
 * ```
 */
export async function publishCorrection(
  deps: CorrectionDeliveryDependencies,
  payload: TradingAccountReconciledEvent['payload'],
): Promise<Result<TradingAccountReconciledEvent, AccountReconciliationError>> {
  const { venueId, accountId } = payload;

  let event: TradingAccountReconciledEvent;
  let published: Awaited<ReturnType<IEventBus['publishConfirmed']>>;
  try {
    event = {
      type: 'TRADING_ACCOUNT_RECONCILED',
      payload,
      metadata: deps.metadata.nextRoot(),
    };
    published = await deps.eventBus.publishConfirmed(event);
  } catch (error) {
    return Err(new AccountReconciliationPublishError(venueId, accountId, error));
  }

  if (published.ok) return Ok(event);

  const failure = published.error;
  if (
    failure instanceof CriticalHandlerError &&
    failure.context?.['eventType'] === event.type &&
    failure.context['messageId'] === event.metadata.messageId
  ) {
    const original = failure.context['originalError'];
    if (original instanceof AccountReconciliationVersionConflictError) return Err(original);
    return Err(
      new AccountReconciliationValidationError(
        'CORRECTION_REJECTED',
        venueId,
        accountId,
        original instanceof Error ? original.message : String(original),
        original,
      ),
    );
  }

  return Err(new AccountReconciliationPublishError(venueId, accountId, failure));
}

/** Зависимости доставки коррекции с проверкой записи проектором. */
export interface ProjectedCorrectionDeliveryDependencies extends CorrectionDeliveryDependencies {
  /** Исходы коррекций самого `AccountStateProjector` по `messageId` */
  readonly corrections: AccountCorrectionResultView;
}

/** Коррекция, которую проектор записал (или признал совпадающей). */
export interface ProjectedCorrection {
  /** Опубликованное событие */
  readonly event: TradingAccountReconciledEvent;
  /** Исход проектора: `APPLIED` или `UNCHANGED` */
  readonly application: Exclude<AccountCorrectionApplication, { readonly status: 'REJECTED' }>;
  /**
   * Отказ ДРУГОГО обработчика того же события (или шины) после записи.
   *
   * @remarks
   * Запись уже сделана и остаётся фактом; ошибка фиксируется отдельно, а
   * коррекция повторно не применяется.
   */
  readonly handlerFailure?: unknown;
}

/**
 * Публикует коррекцию и решает «применена ли она» по исходу ПРОЕКТОРА.
 *
 * @param deps - Шина, генератор metadata и исходы коррекций проектора
 * @param payload - `plan.correction`
 * @returns Записанная коррекция (возможно, с отказом соседнего обработчика)
 *   либо отказ
 * @throws Не бросает
 *
 * @remarks
 * `publishConfirmed()` подтверждает обработку ШИНОЙ, а не запись состояния.
 * Решает исход самого `AccountStateProjector` по `messageId` события:
 *
 * ```text
 * проектор: REJECTED (VersionConflict) → Err(конфликт)      — гонка, свежий проход
 * проектор: REJECTED (иное)            → Err(CORRECTION_REJECTED)
 * проектор: APPLIED / UNCHANGED        → Ok; отказ шины (другой critical-
 *                                        обработчик того же события) — в
 *                                        handlerFailure, запись остаётся
 * проектор: нет исхода, шина Ok        → Err(CorrectionNotApplied) —
 *                                        проектор остановлен или не подписан
 * проектор: нет исхода, шина Err       → Err(PUBLISH_FAILED) — событие не
 *                                        обработано (чужой backlog, overflow)
 * ```
 *
 * @example
 * ```typescript
 * const delivered = await deliverProjectedCorrection({ eventBus, metadata, corrections: projector }, plan.correction);
 * if (delivered.ok && delivered.value.application.status === 'APPLIED') {
 *   // коррекция записана; согласованность подтвердит свежий проход
 * }
 * ```
 */
export async function deliverProjectedCorrection(
  deps: ProjectedCorrectionDeliveryDependencies,
  payload: TradingAccountReconciledEvent['payload'],
): Promise<Result<ProjectedCorrection, AccountReconciliationError>> {
  const { venueId, accountId } = payload;

  let event: TradingAccountReconciledEvent;
  try {
    event = {
      type: 'TRADING_ACCOUNT_RECONCILED',
      payload,
      metadata: deps.metadata.nextRoot(),
    };
  } catch (error) {
    return Err(new AccountReconciliationPublishError(venueId, accountId, error));
  }

  let busFailure: unknown;
  let busFailed = false;
  try {
    const published = await deps.eventBus.publishConfirmed(event);
    if (!published.ok) {
      busFailed = true;
      busFailure = published.error;
    }
  } catch (error) {
    busFailed = true;
    busFailure = error;
  }

  const application = deps.corrections.correctionResult(event.metadata.messageId);
  if (application?.status === 'REJECTED') {
    const original = application.error;
    if (original instanceof AccountReconciliationVersionConflictError) return Err(original);
    return Err(
      new AccountReconciliationValidationError(
        'CORRECTION_REJECTED',
        venueId,
        accountId,
        original.message,
        original,
      ),
    );
  }
  if (application !== undefined) {
    return Ok({ event, application, ...(busFailed ? { handlerFailure: busFailure } : {}) });
  }
  if (!busFailed) {
    return Err(new AccountReconciliationCorrectionNotAppliedError(venueId, accountId, String(event.metadata.messageId)));
  }
  return Err(new AccountReconciliationPublishError(venueId, accountId, busFailure));
}
