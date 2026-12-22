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
 *               версии verifiedAccountVersion с покрытием verifiedScope:
 *               verified NO_OP (или transitional-снимок старого источника),
 *               и эта версия была текущей в момент записи
 * DEGRADED      согласованность не подтверждена: коррекция записана и ждёт
 *               проверочного прохода (или предел проверок исчерпан),
 *               расхождения отложены, часть активов или позиций вне scope,
 *               серия конфликтов версий исчерпана у ранее READY аккаунта
 * UNHEALTHY     последняя завершённая сверка технически отказала (источник,
 *               вход, состояние, шина, проектор не записал коррекцию) или
 *               reconciler бросил исключение (дефект)
 * ```
 *
 * Успешно вычисленный план — не восстановленный аккаунт: `READY` ставит
 * только проход, который сам подтвердил согласованность. Коррекция, даже
 * полная, `READY` не ставит — её подтверждает свежий проверочный проход. И
 * снимает `READY` она СРАЗУ: пока проверочный проход идёт (а он может
 * ждать площадку секундами), потребитель видит `DEGRADED`
 * (`VERIFICATION_PENDING`), а не прежнее подтверждение версии, которой уже
 * нет. `DEGRADED` — не отказ: `lastSuccessAt` он не обновляет, а причину
 * хранит в `incompleteReason` и `deferralReasons`.
 *
 * `READY` — про ТЕКУЩИЕ величины, а не про историю: принятое у площадки
 * количество неизвестного происхождения его не отменяет. Полноту
 * себестоимости и PnL потребитель читает из позиции и портфеля
 * (`Position.costBasisStatus`, `Portfolio.isRealizedPnLComplete`).
 *
 * По той же причине `READY` не снимают сделки, которые старше принятой величины
 * и могли в неё войти: применить их нельзя, назвать учтёнными — тоже, а деньги и
 * токены уже совпали. Они перечислены в `unresolvedFills` — это диагностика
 * прошлого, а не сомнение в настоящем. Список копится по всем проходам: молчание
 * площадки о сделке её не разбирает.
 *
 * ### Какую версию подтвердили
 *
 * `READY` привязан к версии: `verifiedAccountVersion` и `verifiedScope`
 * говорят, ЧТО именно подтверждено. Живые мутации после этого `READY` не
 * снимают — запрещать ли торговлю после каждой WS-мутации, решает будущая
 * политика RiskGuard, сравнивая текущую версию аккаунта с подтверждённой.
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
import type { AccountVenueStateScope } from './AuthoritativeAccountState.js';
import type { AccountReconciliationFailureCode } from './errors.js';
import type { AccountReconciliationTrigger } from './trigger.js';
import type { UnresolvedFill } from './unresolvedFills.js';

/** Состояние сверки одного аккаунта. */
export type AccountReconciliationHealthStatus = 'INITIALIZING' | 'READY' | 'DEGRADED' | 'UNHEALTHY';

/**
 * Почему последняя сверка не подтвердила согласованность (`DEGRADED`).
 *
 * @remarks
 * ```text
 * DEFERRED                     расхождения есть, безопасно применить нечего;
 *                              причины — в deferralReasons
 * VERIFICATION_PENDING         коррекция записана, свежий проход её ещё не
 *                              подтвердил: ставится сразу после коррекции и
 *                              остаётся, если предел проверочных проходов
 *                              исчерпан
 * UNVERIFIED_ASSETS            расхождений нет, но активы живых SELL вне
 *                              scope не проверены — согласие не доказано
 * INCOMPLETE_SCOPE             расхождений нет, но у аккаунта есть локальные
 *                              позиции вне scope: их баланс площадки не
 *                              запрошен, и проверка ограниченного scope не
 *                              выдаётся за проверку всего аккаунта
 * VERSION_CONFLICTS_EXHAUSTED  ранее READY аккаунт меняется быстрее, чем
 *                              сверка успевает подтвердить актуальную версию
 * ```
 */
export type AccountReconciliationIncompleteReason =
  | 'DEFERRED'
  | 'VERIFICATION_PENDING'
  | 'UNVERIFIED_ASSETS'
  | 'INCOMPLETE_SCOPE'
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
 * `lastSuccessAt`, `verifiedAccountVersion` и `verifiedScope` описывают
 * ПОСЛЕДНЮЮ подтверждающую сверку и обновляются только вместе: когда, какая
 * версия, с каким покрытием. Вне `READY` они — история.
 *
 * `unresolvedFills` от статуса не зависит: его обновляет каждый успешный проход,
 * чем бы он ни закончился, а отказ оставляет прежний список.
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
  /**
   * Версия аккаунта, которую подтвердила последняя подтверждающая сверка.
   *
   * @remarks
   * В момент записи она была текущей: координатор сверяет её с состоянием
   * непосредственно перед тем, как поставить `READY`. Последующие живые
   * мутации её не меняют — сравнивать с текущей версией может потребитель.
   */
  readonly verifiedAccountVersion?: number;
  /**
   * Покрытие последней подтверждающей сверки — scope, с которым запрошена
   * площадка.
   *
   * @remarks
   * Нет у transitional-снимка старого источника: тот полный по построению.
   */
  readonly verifiedScope?: AccountVenueStateScope;
  /**
   * Исполнения, о которых площадка сообщила, а локальный учёт с ними не
   * согласован; нет поля — таких нет.
   *
   * @remarks
   * Их цена и PnL в учёте отсутствуют. Сделка остаётся в списке, пока её не
   * разобрали: применили, откатили либо площадка назвала её `FAILED`. Была ли она
   * в последнем ответе — отдельный признак (`reportedByLastPass`): рынок мог
   * просто выйти из scope. Перезапуск рантайма список не переживает.
   */
  readonly unresolvedFills?: readonly UnresolvedFill[];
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
 * Что health запоминает об отказе: вид и текст.
 *
 * @remarks
 * Любой `AccountReconciliationFailure` подходит как есть; дефект
 * reconciler-а (`RECONCILER_DEFECT`) класса не имеет, и координатор передаёт
 * его этим же видом.
 *
 * @example
 * ```typescript
 * const failure: AccountReconciliationHealthFailure = { failureCode: 'RECONCILER_DEFECT', message: 'boom' };
 * ```
 */
export interface AccountReconciliationHealthFailure {
  /** Вид отказа */
  readonly failureCode: AccountReconciliationFailureCode;
  /** Текст отказа (на английском) */
  readonly message: string;
}

/**
 * Подтверждённое сверкой: версия и покрытие.
 *
 * @example
 * ```typescript
 * health.recordSuccess(venueId, accountId, { accountVersion: 7, scope }, now);
 * ```
 */
export interface AccountReconciliationVerification {
  /** Подтверждённая версия аккаунта — текущая в момент записи */
  readonly accountVersion: number;
  /** Scope прохода; нет у transitional-снимка */
  readonly scope?: AccountVenueStateScope;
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
   * @param verification - Подтверждённая версия и покрытие
   * @param at - Время по инъецированным часам
   *
   * @remarks
   * Актуальность версии проверяет вызывающий (координатор) непосредственно
   * перед вызовом: health версию только запоминает.
   *
   * @example
   * ```typescript
   * health.recordSuccess(venueId, accountId, { accountVersion: pass.accountVersion, scope: pass.scope }, now);
   * ```
   */
  public recordSuccess(
    venueId: VenueId,
    accountId: AccountId,
    verification: AccountReconciliationVerification,
    at: Timestamp,
  ): void {
    // Текущих отказа и неполноты больше нет — их описания снимаются; время
    // последнего события остаётся историей. Подтверждение заменяется целиком:
    // transitional-снимок без scope не наследует scope прошлой сверки.
    const { verifiedScope: _previousScope, ...rest } = withoutCurrentProblem(this.get(venueId, accountId));
    this._records.set(venueId, accountId, {
      ...rest,
      status: 'READY',
      lastSuccessAt: at,
      verifiedAccountVersion: verification.accountVersion,
      ...(verification.scope === undefined ? {} : { verifiedScope: verification.scope }),
    });
  }

  /**
   * Запоминает исполнения, с которыми локальный учёт не согласован.
   *
   * @param venueId - Площадка аккаунта
   * @param accountId - Аккаунт
   * @param fills - Полный список после прохода; `undefined` — таких нет
   *
   * @remarks
   * Статус не меняется: неразобранное прошлое текущих величин не касается. Список
   * заменяется целиком — накапливает его проход, а не health.
   *
   * @example
   * ```typescript
   * health.recordUnresolvedFills(venueId, accountId, pass.unresolvedFills);
   * ```
   */
  public recordUnresolvedFills(venueId: VenueId, accountId: AccountId, fills: readonly UnresolvedFill[] | undefined): void {
    const { unresolvedFills: _previous, ...rest } = this.get(venueId, accountId);
    this._records.set(venueId, accountId, {
      ...rest,
      ...(fills === undefined || fills.length === 0 ? {} : { unresolvedFills: Object.freeze([...fills]) }),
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
   * @param failure - Отказ прохода (конфликт версий сюда не попадает) или
   *   дефект reconciler-а
   * @param at - Время по инъецированным часам
   *
   * @example
   * ```typescript
   * health.recordFailure(venueId, accountId, sourceError, now);
   * ```
   */
  public recordFailure(
    venueId: VenueId,
    accountId: AccountId,
    failure: AccountReconciliationHealthFailure,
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
