/**
 * Результат применения коррекции проектором — привязанный к событию.
 *
 * @remarks
 * ### Зачем, если есть `publishConfirmed()`
 *
 * `IEventBus.publishConfirmed()` подтверждает, что ШИНА обработала событие:
 * critical-обработчики отработали без отказа. Записал ли коррекцию именно
 * `AccountStateProjector`, из этого не следует:
 *
 * ```text
 * проектор остановлен до публикации   шина: Ok   состояние: не тронуто
 * проектор записал, упал другой        шина: Err  состояние: УЖЕ записано
 * critical-обработчик того же события
 * ```
 *
 * В первом случае «Ok» выдал бы неприменённую коррекцию за применённую, во
 * втором «Err» скрыл бы уже сделанную запись и подтолкнул бы к повторному
 * применению. Поэтому сверка спрашивает у проектора его собственный исход по
 * `messageId` события.
 *
 * ### Только чтение, ограниченная память
 *
 * Порт read-only: писатель — сам проектор. Хранятся последние
 * {@link MAX_REMEMBERED_CORRECTION_RESULTS} исходов: сверка читает свой исход
 * сразу после `publishConfirmed()`, а коррекции редки, поэтому память не
 * растёт с жизнью процесса.
 */
import type { MessageId } from '@polymarket/ids';
import type { AccountStateError } from './errors.js';

/**
 * Сколько последних исходов коррекций помнит проектор.
 *
 * @remarks
 * Сверка читает исход сразу после подтверждённой публикации — с запасом на
 * параллельные сверки многих аккаунтов. Более старые вытесняются по порядку
 * записи.
 */
export const MAX_REMEMBERED_CORRECTION_RESULTS = 1_024;

/**
 * Исход `TRADING_ACCOUNT_RECONCILED` в проекторе.
 *
 * @remarks
 * ```text
 * APPLIED    коррекция записана одним commit; accountVersion — версия после
 * UNCHANGED  снимок совпал с состоянием, записи и новой версии нет
 * REJECTED   состояние отвергло коррекцию (CAS-конфликт или валидация);
 *            ни одного изменения
 * ```
 *
 * Исход первой обработки события окончательный: повторная доставка того же
 * `messageId` его не перезаписывает и коррекцию второй раз не применяет.
 */
export type AccountCorrectionApplication =
  | { readonly status: 'APPLIED'; readonly accountVersion: number }
  | { readonly status: 'UNCHANGED'; readonly accountVersion: number }
  | { readonly status: 'REJECTED'; readonly error: AccountStateError };

/**
 * Исходы коррекций проектора — только чтение.
 *
 * @example
 * ```typescript
 * const published = await bus.publishConfirmed(event);
 * const application = projector.correctionResult(event.metadata.messageId);
 * if (application?.status === 'APPLIED') {
 *   // коррекция записана в состояние — независимо от исхода других обработчиков
 * }
 * ```
 */
export interface AccountCorrectionResultView {
  /**
   * Исход коррекции с этим `messageId`.
   *
   * @param messageId - `metadata.messageId` события `TRADING_ACCOUNT_RECONCILED`
   * @returns Исход либо `undefined` — проектор это событие не обрабатывал
   *   (остановлен, событие не доставлено) или исход уже вытеснен
   */
  correctionResult(messageId: MessageId): AccountCorrectionApplication | undefined;
}
