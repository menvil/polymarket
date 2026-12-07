/**
 * Health сверки аккаунта — отдельно от `AccountHotState`.
 *
 * @remarks
 * Health отвечает на вопрос «подтверждено ли локальное состояние аккаунта
 * authoritative-источником», а не «сколько у нас денег». Поэтому он НЕ живёт
 * ни в `AccountHotState`, ни в `Portfolio`:
 *
 * ```text
 * AccountHotState       факты об аккаунте, строятся ТОЛЬКО из событий
 * reconciliation health результат наших попыток эти факты подтвердить
 * ```
 *
 * Смешать их значило бы дать проекции второго писателя (координатор) и
 * сделать replay событий зависимым от того, удавались ли когда-то запросы к
 * источнику.
 *
 * ### Статусы
 *
 * ```text
 * INITIALIZING  подтверждающей сверки ещё не было
 * READY         последняя завершённая сверка ПОДТВЕРДИЛА согласованность на
 *               актуальной версии с достаточным покрытием: verified NO_OP
 *               (или transitional-снимок старого источника)
 * DEGRADED      сверка выполнена, но согласованность не подтверждена:
 *               расхождения отложены, коррекция не проверена свежим
 *               проходом, часть активов вне scope, серия конфликтов версий
 *               исчерпана у ранее READY аккаунта
 * UNHEALTHY     последняя завершённая сверка технически отказала (источник,
 *               вход, состояние, шина)
 * ```
 *
 * Успешно вычисленный план — не восстановленный аккаунт: `READY` ставит
 * только проход, который сам подтвердил согласованность. Коррекция, даже
 * полная, `READY` не ставит — её подтверждает свежий проверочный проход.
 * `DEGRADED` — не отказ: `lastSuccessAt` он не обновляет, а причину хранит в
 * `incompleteReason` и `deferralReasons`.
 *
 * Конфликт версий сам по себе завершённой сверкой не считается: снимок
 * устарел, и координатор делает свежий проход. Только исчерпание серии
 * конфликтов снимает `READY` (подтвердить актуальное состояние не удалось),
 * не трогая остальные статусы.
 *
 * Отказ ДРУГОГО critical-обработчика события коррекции после того, как
 * проектор её записал, статус не меняет: запись — факт, согласованность
 * решает свежий проход. Он хранится отдельно (`lastHandlerFailureAt` /
 * `lastHandlerFailureReason`) и успехом не снимается.
 *
 * Health — текущее состояние, а не история: хранится последний исход, а не
 * лента попыток. Время — только от инъецированных часов.
 */
import type { AccountId, VenueId } from '@polymarket/ids';
import type { Timestamp } from '@polymarket/timestamp';
import type { AccountCorrectionDeferralReason } from './accountCorrectionPlan.js';
import { AccountScopedMap } from './accountScopedMap.js';
import type { AccountReconciliationFailure, AccountReconciliationFailureCode } from './errors.js';
import type { AccountReconciliationTrigger } from './trigger.js';

/** Состояние сверки одного аккаунта. */
export type AccountReconciliationHealthStatus = 'INITIALIZING' | 'READY' | 'DEGRADED' | 'UNHEALTHY';

/**
 * Почему последняя сверка не подтвердила согласованность (`DEGRADED`).
 *
 * @remarks
 * ```text
 * DEFERRED                     расхождения есть, безопасно применить нечего;
 *                              причины — в deferralReasons
 * VERIFICATION_PENDING         коррекция применена, но предел проверочных
 *                              проходов исчерпан раньше, чем свежий проход
 *                              подтвердил согласованность
 * UNVERIFIED_ASSETS            расхождений нет, но активы живых SELL вне
 *                              scope не проверены — согласие не доказано
 * VERSION_CONFLICTS_EXHAUSTED  ранее READY аккаунт меняется быстрее, чем
 *                              сверка успевает подтвердить актуальную версию
 * ```
 */
export type AccountReconciliationIncompleteReason =
  | 'DEFERRED'
  | 'VERIFICATION_PENDING'
  | 'UNVERIFIED_ASSETS'
  | 'VERSION_CONFLICTS_EXHAUSTED';

/**
 * Health сверки одного аккаунта — immutable snapshot.
 *
 * @remarks
 * Каждое обновление заменяет запись целиком, поэтому потребитель, получивший
 * её, видит согласованный набор полей и не увидит, как они меняются под ним.
 *
 * `failureCode`/`failureReason` описывают ТЕКУЩИЙ отказ и есть только в
 * `UNHEALTHY`; `incompleteReason`/`deferralReasons` — текущую неполноту и есть
 * только в `DEGRADED`. Подтверждающая сверка снимает оба набора.
 * `lastFailureAt` и `lastIncompleteAt` остаются — это время последнего
 * события, а не признак текущего.
 *
 * @example
 * ```typescript
 * const health = coordinator.health().get(venueId, accountId);
 * if (health.status !== 'READY') {
 *   // состояние аккаунта не подтверждено источником
 * }
 * ```
 */
export interface AccountReconciliationHealth {
  /** Текущий статус сверки */
  readonly status: AccountReconciliationHealthStatus;
  /** Причина последнего начатого прохода */
  readonly lastTrigger?: AccountReconciliationTrigger;
  /** Когда начался последний проход, включая отброшенный из-за конфликта версий */
  readonly lastAttemptAt?: Timestamp;
  /** Когда последний раз сверка ПОДТВЕРДИЛА согласованность (verified) */
  readonly lastSuccessAt?: Timestamp;
  /** Когда последний раз сверка завершилась без подтверждения (`DEGRADED`) */
  readonly lastIncompleteAt?: Timestamp;
  /** Почему согласованность не подтверждена — только в `DEGRADED` */
  readonly incompleteReason?: AccountReconciliationIncompleteReason;
  /** Причины отложенных расхождений, без повторов — только в `DEGRADED` */
  readonly deferralReasons?: readonly AccountCorrectionDeferralReason[];
  /**
   * Когда последний раз ДРУГОЙ critical-обработчик события коррекции упал уже
   * после того, как проектор её записал.
   *
   * @remarks
   * Отдельно от статуса: состояние аккаунта коррекцию получило, и
   * подтверждает его (или нет) свежий проход. Поле — история, подтверждающая
   * сверка его не снимает.
   */
  readonly lastHandlerFailureAt?: Timestamp;
  /** Текст последнего такого отказа */
  readonly lastHandlerFailureReason?: string;
  /** Когда последний раз сверка отказала */
  readonly lastFailureAt?: Timestamp;
  /** Вид текущего отказа — только в `UNHEALTHY` */
  readonly failureCode?: AccountReconciliationFailureCode;
  /** Текст текущего отказа — только в `UNHEALTHY` */
  readonly failureReason?: string;
}

/**
 * Health сверки — только чтение.
 *
 * @example
 * ```typescript
 * coordinator.health().get(venueId, accountId).status; // → 'INITIALIZING'
 * ```
 */
export interface AccountReconciliationHealthView {
  /**
   * Health аккаунта.
   *
   * @param venueId - Площадка аккаунта
   * @param accountId - Аккаунт
   * @returns Текущий health; для аккаунта, по которому сверку ещё не
   *   запрашивали, — `INITIALIZING`
   *
   * @remarks
   * Ответ определён для ЛЮБОГО аккаунта, а не `undefined` для незнакомого:
   * иначе потребитель мог бы принять «ничего не известно» за «всё хорошо».
   * Незнакомый аккаунт не подтверждён — это и есть `INITIALIZING`.
   */
  get(venueId: VenueId, accountId: AccountId): AccountReconciliationHealth;
}

/** Health аккаунта, по которому ещё не было ни одного прохода. */
const INITIAL_HEALTH: AccountReconciliationHealth = Object.freeze({ status: 'INITIALIZING' });

/**
 * Изменяемое хранилище health.
 *
 * @remarks
 * НЕ экспортируется из пакета: единственный писатель — координатор, наружу
 * уходит только {@link AccountReconciliationHealthView}.
 */
export class AccountReconciliationHealthState implements AccountReconciliationHealthView {
  private readonly _records = new AccountScopedMap<AccountReconciliationHealth>();

  /** {@inheritDoc AccountReconciliationHealthView.get} */
  public get(venueId: VenueId, accountId: AccountId): AccountReconciliationHealth {
    return this._records.get(venueId, accountId) ?? INITIAL_HEALTH;
  }

  /**
   * Отмечает начало прохода.
   *
   * @param venueId - Площадка аккаунта
   * @param accountId - Аккаунт
   * @param trigger - Причина прохода
   * @param at - Время по инъецированным часам
   *
   * @remarks
   * Статус не меняется: начатый проход ещё ничего не подтвердил и ничего не
   * опроверг.
   */
  public recordAttempt(
    venueId: VenueId,
    accountId: AccountId,
    trigger: AccountReconciliationTrigger,
    at: Timestamp,
  ): void {
    this._records.set(venueId, accountId, {
      ...this.get(venueId, accountId),
      lastTrigger: trigger,
      lastAttemptAt: at,
    });
  }

  /**
   * Отмечает сверку, подтвердившую согласованность (verified).
   *
   * @param venueId - Площадка аккаунта
   * @param accountId - Аккаунт
   * @param at - Время по инъецированным часам
   */
  public recordSuccess(venueId: VenueId, accountId: AccountId, at: Timestamp): void {
    // Текущих отказа и неполноты больше нет — их описания снимаются; время
    // последнего события остаётся историей.
    this._records.set(venueId, accountId, {
      ...withoutCurrentProblem(this.get(venueId, accountId)),
      status: 'READY',
      lastSuccessAt: at,
    });
  }

  /**
   * Отмечает сверку, которая выполнилась, но согласованность не подтвердила.
   *
   * @param venueId - Площадка аккаунта
   * @param accountId - Аккаунт
   * @param reason - Почему согласованность не подтверждена
   * @param deferralReasons - Причины отложенных расхождений (повторы убираются)
   * @param at - Время по инъецированным часам
   *
   * @remarks
   * `lastSuccessAt` не трогается: неполная сверка успешной не считается.
   *
   * @example
   * ```typescript
   * health.recordIncomplete(venueId, accountId, 'DEFERRED', ['FIFO_NOT_PROVABLE'], now);
   * ```
   */
  public recordIncomplete(
    venueId: VenueId,
    accountId: AccountId,
    reason: AccountReconciliationIncompleteReason,
    deferralReasons: readonly AccountCorrectionDeferralReason[],
    at: Timestamp,
  ): void {
    this._records.set(venueId, accountId, {
      ...withoutCurrentProblem(this.get(venueId, accountId)),
      status: 'DEGRADED',
      lastIncompleteAt: at,
      incompleteReason: reason,
      deferralReasons: Object.freeze([...new Set(deferralReasons)]),
    });
  }

  /**
   * Отмечает отказ другого обработчика события коррекции после её записи.
   *
   * @param venueId - Площадка аккаунта
   * @param accountId - Аккаунт
   * @param failure - Отказ шины или обработчика
   * @param at - Время по инъецированным часам
   *
   * @remarks
   * Статус не меняется: запись коррекции — факт, а согласованность решает
   * свежий проход.
   *
   * @example
   * ```typescript
   * health.recordHandlerFailure(venueId, accountId, criticalHandlerError, now);
   * ```
   */
  public recordHandlerFailure(venueId: VenueId, accountId: AccountId, failure: unknown, at: Timestamp): void {
    this._records.set(venueId, accountId, {
      ...this.get(venueId, accountId),
      lastHandlerFailureAt: at,
      lastHandlerFailureReason: describeHandlerFailure(failure),
    });
  }

  /**
   * Отмечает исчерпание серии конфликтов версий.
   *
   * @param venueId - Площадка аккаунта
   * @param accountId - Аккаунт
   * @param at - Время по инъецированным часам
   *
   * @remarks
   * Конфликт — не отказ, поэтому `UNHEALTHY` не ставится, а `INITIALIZING`,
   * `DEGRADED` и `UNHEALTHY` не меняются. Но `READY` снимается: подтвердить
   * актуальную версию не удалось, и прежнее подтверждение относится к
   * версии, которой уже нет.
   */
  public recordConflictsExhausted(venueId: VenueId, accountId: AccountId, at: Timestamp): void {
    if (this.get(venueId, accountId).status !== 'READY') return;
    this.recordIncomplete(venueId, accountId, 'VERSION_CONFLICTS_EXHAUSTED', [], at);
  }

  /**
   * Отмечает отказ сверки.
   *
   * @param venueId - Площадка аккаунта
   * @param accountId - Аккаунт
   * @param failure - Отказ прохода (конфликт версий сюда не попадает)
   * @param at - Время по инъецированным часам
   */
  public recordFailure(
    venueId: VenueId,
    accountId: AccountId,
    failure: AccountReconciliationFailure,
    at: Timestamp,
  ): void {
    this._records.set(venueId, accountId, {
      ...withoutCurrentProblem(this.get(venueId, accountId)),
      status: 'UNHEALTHY',
      lastFailureAt: at,
      failureCode: failure.failureCode,
      failureReason: failure.message,
    });
  }
}

/**
 * Health без описания текущей проблемы — отказа и неполноты.
 *
 * @param health - Текущая запись
 * @returns Запись без `failureCode`, `failureReason`, `incompleteReason`,
 *   `deferralReasons`; время прошлых событий сохраняется
 */
function withoutCurrentProblem(health: AccountReconciliationHealth): AccountReconciliationHealth {
  const {
    failureCode: _code,
    failureReason: _reason,
    incompleteReason: _incomplete,
    deferralReasons: _deferrals,
    ...rest
  } = health;
  return rest;
}

/**
 * Текст отказа обработчика вместе с исходной причиной.
 *
 * @param failure - Отказ шины (обычно `CriticalHandlerError`) или исключение
 * @returns `message` отказа и, если он обёртка с `context.originalError`, —
 *   `message` исходной ошибки через `: `
 *
 * @remarks
 * `CriticalHandlerError` шины говорит лишь «critical-обработчик упал»; что
 * именно упало, лежит в `context.originalError`. Проверка структурная, чтобы
 * health не зависел от классов ошибок шины.
 *
 * @example
 * ```typescript
 * describeHandlerFailure(criticalHandlerError);
 * // → 'EventBus critical handler threw …: downstream consumer failed'
 * ```
 */
function describeHandlerFailure(failure: unknown): string {
  if (!(failure instanceof Error)) return String(failure);
  const context: unknown = (failure as { context?: unknown }).context;
  const original =
    typeof context === 'object' && context !== null ? (context as { originalError?: unknown }).originalError : undefined;
  if (original === undefined || original === failure) return failure.message;
  return `${failure.message}: ${original instanceof Error ? original.message : String(original)}`;
}
