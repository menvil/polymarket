/**
 * Планирование проходов сверки: per-account single-flight + coalescing.
 *
 * @remarks
 * ```text
 * request(A) ──► проход A#1 идёт
 * request(A) ─┐
 * request(A)  ├► requestedAgain = true   (10 запросов → ОДИН следующий проход)
 * request(A) ─┘
 *              проход A#1 завершён ──► ОДИН свежий проход A#2
 *                                      (новые запросы во время A#2 → A#3, …)
 *
 * request(B) ──► проход B#1 идёт параллельно с A — аккаунты независимы
 * ```
 *
 * ### Почему не запускать проход на каждый запрос
 *
 * Параллельные проходы одного аккаунта читали бы источник наперегонки, и
 * каждый, кроме первого, почти наверняка упёрся бы в конфликт версий, созданный
 * соседом. Запросы, пришедшие во время прохода, не могут быть обслужены им —
 * он уже начал читать источник РАНЬШЕ них, — поэтому они сливаются в один
 * следующий, свежий проход.
 *
 * ### Конфликт версий — свежий проход, а не повтор
 *
 * ```text
 * проход прочитал version 100
 * живое событие          → version 101
 * RECONCILED(expected = 100) → AccountReconciliationVersionConflictError
 * ```
 *
 * Координатор НЕ ставит `UNHEALTHY` (это нормальная гонка), НЕ публикует тот
 * же снимок повторно (он устарел) и помечает `requestedAgain`: следующий
 * проход заново читает и версию, и источник. Запросы, ожидавшие отброшенного
 * прохода, переходят к следующему — отброшенный проход ничего не подтвердил.
 *
 * Серия конфликтов ограничена `maxConsecutiveVersionConflicts`: аккаунт,
 * который живой контур меняет быстрее, чем источник успевает ответить, иначе
 * держал бы координатор в бесконечной петле запросов к источнику. По
 * исчерпании ожидающие получают последний конфликт, `READY` снимается
 * (`DEGRADED`, `VERSION_CONFLICTS_EXHAUSTED`), остальные статусы не
 * меняются, и решение о следующем запросе остаётся за рантаймом.
 *
 * ### Scope запроса
 *
 * Запрос несёт `AccountVenueStateScope` — рынки и активы, которые нужны его
 * автору. Проход обслуживает всех ожидающих, поэтому его scope —
 * ОБЪЕДИНЕНИЕ scope всех запросов, которые он обслужит (без повторов):
 * объединённый запрос не теряет покрытие ни одного из них. Scope
 * пересчитывается на КАЖДЫЙ проход — и на свежий после конфликта, и на
 * проверочный — из ожидающих этого прохода, поэтому запрос, пришедший
 * позже, расширяет и повтор. Scope запроса копируется и замораживается в
 * момент `request()`: вызывающий, поменявший свои массивы, пока запрос ждёт
 * очереди, не может убрать из прохода актив, который просил проверить.
 *
 * ### Проверочный проход после коррекции
 *
 * ```text
 * проход: CORRECTION_APPLIED / PARTIALLY_CORRECTED → коррекция записана,
 *         но ничего не подтверждено
 *   → СРАЗУ DEGRADED (VERIFICATION_PENDING): прежний READY относится к
 *     версии, которой больше нет
 *   → свежий проверочный проход тем же ожидающим (не более
 *     maxVerificationPasses за цепочку)
 *   → NO_OP verified на текущей версии → READY; ожидающие получают его
 *     исход и appliedCorrections всей цепочки
 * предел исчерпан → остаётся DEGRADED (VERIFICATION_PENDING)
 * DEFERRED / NO_OP без полного покрытия → DEGRADED, повторов нет
 * отказ после коррекции → Err с appliedCorrections цепочки
 * ```
 *
 * Пока проверочный проход ждёт площадку (секунды), потребитель health видит
 * `DEGRADED`, а не подтверждение старой версии.
 *
 * Проверочный проход — это не «многопроходное подтверждение устойчивого
 * расхождения»: повтор того же неподтверждённого расхождения его не
 * подтверждает. Отложенные расхождения (IN_FLIGHT, FIFO_NOT_PROVABLE,
 * CONFLICT, …) немедленных повторов не получают — исход возвращается с
 * причиной, следующий проход запускает следующий trigger рантайма.
 *
 * ### Health
 *
 * ```text
 * verified NO_OP / transitional SNAPSHOT_APPLIED,
 *   accountVersion всё ещё текущая                 READY (+ verifiedAccountVersion,
 *                                                         verifiedScope)
 * verified, но версия уже ушла                     как конфликт версий: свежий проход
 * DEFERRED                                         DEGRADED (DEFERRED)
 * NO_OP, позиции вне scope                         DEGRADED (INCOMPLETE_SCOPE)
 * NO_OP, активы живых SELL вне scope               DEGRADED (UNVERIFIED_ASSETS)
 * коррекция записана                               DEGRADED (VERIFICATION_PENDING) — сразу
 * отказ источника / входа / состояния / шины /
 *   проектора                                      UNHEALTHY
 * reconciler бросил (дефект)                       UNHEALTHY (RECONCILER_DEFECT), promise отвергнут
 * ```
 *
 * ### Актуальность подтверждённой версии
 *
 * Reconciler проверяет версию перед тем, как вернуть NO_OP, но между его
 * возвратом и записью health есть асинхронная граница — живое событие может
 * успеть поднять версию. Поэтому координатор сверяет `pass.accountVersion` с
 * текущей версией аккаунта ОДНИМ синхронным участком с записью `READY`.
 * Не совпала — подтверждена версия, которой уже нет: это конфликт версий, и
 * ожидающие переходят к свежему проходу.
 *
 * ### Один reconciler и один координатор на аккаунт
 *
 * Координатор вызывает ровно тот reconciler, с которым создан: целевой
 * `AccountReconciler` либо transitional `TransitionalAccountReconciler`;
 * fallback одного на другой нет. Single-flight и coalescing работают ВНУТРИ
 * экземпляра, поэтому composition root обязан держать ОДИН координатор на
 * аккаунт: два координатора одного аккаунта сверяли бы его параллельно, и
 * health у каждого был бы свой.
 *
 * ### Чего здесь нет
 *
 * Таймеров, cron, каденций, backoff и startup-хуков: координатор только
 * выполняет запросы. Когда запрашивать `STARTUP`, как часто `PERIODIC` и что
 * считать `RECONNECT` — решает будущий runtime wiring.
 */
import type { TradingAccountReconciledEvent } from '@polymarket/application-events';
import {
  AccountReconciliationVersionConflictError,
  type AccountHotStateView,
} from '@polymarket/account-state';
import { assetIdToString, type AccountId, type VenueId } from '@polymarket/ids';
import type { IClock } from '@polymarket/time';
import { TimestampService, type Timestamp } from '@polymarket/timestamp';
import type { AccountCorrectionDeferralReason } from './accountCorrectionPlan.js';
import { AccountScopedMap } from './accountScopedMap.js';
import { EMPTY_RECONCILIATION_SCOPE, type AccountReconciler } from './AccountReconciler.js';
import type { AccountVenueStateScope } from './AuthoritativeAccountState.js';
import { AccountReconciliationValidationError, type AccountReconciliationError } from './errors.js';
import {
  AccountReconciliationHealthState,
  type AccountReconciliationHealthView,
} from './health.js';
import type {
  AccountReconciliationCorrectionPass,
  AccountReconciliationPass,
  AccountReconciliationRequestResult,
} from './reconciliationPass.js';
import type { AccountReconciliationTrigger } from './trigger.js';

/**
 * Серия конфликтов версий подряд, после которой координатор прекращает
 * свежие проходы по текущим запросам.
 *
 * @remarks
 * Предохранитель от бесконечной петли, а не каденция: при обычной работе
 * конфликт случается редко и снимается следующим же проходом.
 */
export const DEFAULT_MAX_CONSECUTIVE_VERSION_CONFLICTS = 3;

/**
 * Предел проверочных проходов после применённой коррекции в одной цепочке.
 *
 * @remarks
 * Трёх хватает на типичную цепочку «отмена заявки → свежий проход
 * исправляет резерв → свежий проход подтверждает», и это предохранитель от
 * бесконечной петли, а не каденция.
 */
export const DEFAULT_MAX_VERIFICATION_PASSES = 3;

/** Зависимости координатора. */
export interface AccountReconciliationCoordinatorOptions {
  /**
   * Выполняет один проход сверки.
   *
   * @remarks
   * Целевой `AccountReconciler` либо transitional
   * `TransitionalAccountReconciler` (его `reconcile` scope игнорирует).
   */
  readonly reconciler: Pick<AccountReconciler, 'reconcile'>;
  /**
   * Read-only проекция приватного состояния — та же, что видит reconciler.
   *
   * @remarks
   * Нужна только для одной проверки: версия, которую подтвердил проход,
   * всё ещё текущая в момент записи `READY`. Мутирующего API у координатора
   * нет.
   */
  readonly accountState: AccountHotStateView;
  /** Инъецированные часы — единственный источник времени health */
  readonly clock: IClock;
  /**
   * Предел конфликтов версий подряд для одной серии запросов.
   *
   * @defaultValue {@link DEFAULT_MAX_CONSECUTIVE_VERSION_CONFLICTS}
   */
  readonly maxConsecutiveVersionConflicts?: number;
  /**
   * Предел проверочных проходов после коррекции в одной цепочке запросов.
   *
   * @defaultValue {@link DEFAULT_MAX_VERIFICATION_PASSES}
   */
  readonly maxVerificationPasses?: number;
}

/** Ожидающий запрос: получит исход прохода, который его обслужит. */
interface Waiter {
  readonly resolve: (result: AccountReconciliationRequestResult) => void;
  readonly reject: (error: unknown) => void;
  /** Scope, который нужен автору запроса — замороженная копия на момент запроса */
  readonly scope: AccountVenueStateScope;
}

/**
 * Планировочное состояние одного аккаунта.
 *
 * @remarks
 * `requestedAgain` — тот самый dirty-флаг: пока идёт проход, любой новый
 * запрос или конфликт версий взводит его, и цикл делает ещё один проход.
 */
interface AccountSlot {
  /** Идёт ли сейчас цикл проходов этого аккаунта */
  running: boolean;
  /** Нужен ли ещё один свежий проход после текущего */
  requestedAgain: boolean;
  /** Запросы, пришедшие после начала текущего прохода */
  waiting: Waiter[];
  /** Причина самого свежего из этих запросов */
  nextTrigger: AccountReconciliationTrigger | undefined;
}

/**
 * Координирует проходы сверки по аккаунтам и ведёт их health.
 *
 * @example
 * ```typescript
 * const coordinator = AccountReconciliationCoordinator.create({ reconciler, accountState, clock });
 * const result = await coordinator.request(venueId, accountId, 'STARTUP', scope);
 * coordinator.health().get(venueId, accountId).status; // → 'READY' | 'DEGRADED' | 'UNHEALTHY' | 'INITIALIZING'
 * ```
 */
export class AccountReconciliationCoordinator {
  private readonly _slots = new AccountScopedMap<AccountSlot>();
  private readonly _health = new AccountReconciliationHealthState();
  private readonly _maxConflicts: number;
  private readonly _maxVerifications: number;

  private constructor(private readonly _options: AccountReconciliationCoordinatorOptions) {
    this._maxConflicts =
      _options.maxConsecutiveVersionConflicts ?? DEFAULT_MAX_CONSECUTIVE_VERSION_CONFLICTS;
    this._maxVerifications = _options.maxVerificationPasses ?? DEFAULT_MAX_VERIFICATION_PASSES;
  }

  /**
   * Создаёт координатор.
   *
   * @param options - Reconciler, read-only состояние, часы, пределы конфликтов
   *   и проверочных проходов
   * @returns Координатор без запущенных проходов
   * @throws {RangeError} Если предел конфликтов не положительное целое либо
   *   предел проверочных проходов не целое ≥ 0
   *
   * @example
   * ```typescript
   * const coordinator = AccountReconciliationCoordinator.create({ reconciler, accountState, clock });
   * ```
   */
  public static create(options: AccountReconciliationCoordinatorOptions): AccountReconciliationCoordinator {
    const max = options.maxConsecutiveVersionConflicts;
    if (max !== undefined && (!Number.isInteger(max) || max < 1)) {
      throw new RangeError(`maxConsecutiveVersionConflicts must be a positive integer, got ${max}`);
    }
    const verifications = options.maxVerificationPasses;
    if (verifications !== undefined && (!Number.isInteger(verifications) || verifications < 0)) {
      throw new RangeError(`maxVerificationPasses must be a non-negative integer, got ${verifications}`);
    }
    return new AccountReconciliationCoordinator(options);
  }

  /**
   * Health сверки — только чтение.
   *
   * @returns Проекция health по всем аккаунтам
   */
  public health(): AccountReconciliationHealthView {
    return this._health;
  }

  /**
   * Запрашивает сверку аккаунта.
   *
   * @param venueId - Площадка аккаунта
   * @param accountId - Аккаунт
   * @param trigger - Причина запроса (для health)
   * @param scope - Рынки и активы, которые нужны автору запроса; по умолчанию —
   *   только account-wide части ({@link EMPTY_RECONCILIATION_SCOPE})
   * @returns Исход цепочки проходов, начавшейся после этого запроса: конфликт
   *   версий — только при исчерпании предела; после коррекции — исход
   *   проверочного прохода с `appliedCorrections` всей цепочки; отказ —
   *   тоже с `appliedCorrections`, если цепочка успела записать коррекцию
   *
   * @remarks
   * Если по аккаунту уже идёт проход, новый не запускается: запрос ставится
   * в ожидание, и после текущего выполняется ОДИН свежий проход на все
   * накопившиеся запросы — со scope, объединяющим scope каждого из них.
   * Scope копируется и замораживается здесь же, при постановке в очередь.
   *
   * Promise никогда не отвергается из-за отказа сверки — отказ приходит как
   * `ok: false`. Отвергается он только при дефекте, выпущенном самим
   * reconciler'ом наружу вопреки контракту; health при этом —
   * `UNHEALTHY` (`RECONCILER_DEFECT`).
   *
   * Коррекция считается записанной по исходу проектора для её события, а не
   * по ответу шины (`IEventBus.publishConfirmed()` ждёт drain). Поэтому
   * ждать `request()` из handler'а шины нельзя: подтверждённая публикация
   * ждала бы drain, который держит сам handler.
   *
   * @example
   * ```typescript
   * const result = await coordinator.request(venueId, accountId, 'RECONNECT', scope);
   * if (!result.ok) logger.warn('Account reconciliation failed', { code: result.error.message });
   * ```
   */
  public request(
    venueId: VenueId,
    accountId: AccountId,
    trigger: AccountReconciliationTrigger,
    scope: AccountVenueStateScope = EMPTY_RECONCILIATION_SCOPE,
  ): Promise<AccountReconciliationRequestResult> {
    const slot = this._slots.getOrCreate(venueId, accountId, () => ({
      running: false,
      requestedAgain: false,
      waiting: [],
      nextTrigger: undefined,
    }));
    // Копия — сейчас, а не когда очередь дойдёт до запроса: массивы
    // принадлежат вызывающему, и он может поменять их, пока запрос ждёт.
    const requested = freezeScope(scope);

    return new Promise<AccountReconciliationRequestResult>((resolve, reject) => {
      slot.waiting.push({ resolve, reject, scope: requested });
      slot.nextTrigger = trigger;
      slot.requestedAgain = true;
      if (!slot.running) {
        slot.running = true;
        void this._drive(venueId, accountId, slot, trigger);
      }
    });
  }

  /**
   * Цикл проходов одного аккаунта: пока `requestedAgain` — ещё один проход.
   *
   * @param venueId - Площадка аккаунта
   * @param accountId - Аккаунт
   * @param slot - Планировочное состояние аккаунта
   * @param firstTrigger - Причина запроса, запустившего цикл
   *
   * @remarks
   * ```text
   * while requestedAgain:
   *   requestedAgain = false
   *   взять ожидающих (+ перенесённых после конфликта или коррекции)
   *   проход со scope = объединение scope ожидающих
   *   verified, но версия уже не текущая     → это конфликт версий
   *   конфликт версий и предел не исчерпан   → перенести ожидающих, requestedAgain = true
   *   коррекция                              → DEGRADED (VERIFICATION_PENDING) сразу;
   *     предел проверок не исчерпан          → перенести ожидающих, requestedAgain = true
   *   иначе → health, отдать исход ожидающим (с appliedCorrections цепочки —
   *           и в Ok, и в отказе)
   * ```
   *
   * Проверка условия цикла и `running = false` выполняются одним синхронным
   * участком после последнего `await`: запрос, пришедший между ними, не может
   * потеряться — он либо увидит `running = true` и взведёт флаг, либо
   * запустит новый цикл сам.
   */
  private async _drive(
    venueId: VenueId,
    accountId: AccountId,
    slot: AccountSlot,
    firstTrigger: AccountReconciliationTrigger,
  ): Promise<void> {
    let carried: Waiter[] = [];
    let trigger = firstTrigger;
    let conflicts = 0;
    // Цепочка запроса: сколько проверочных проходов сделано после коррекций и
    // какие коррекции применены. Сбрасывается, когда ожидающие получают исход.
    let verifications = 0;
    let applied: TradingAccountReconciledEvent[] = [];
    let handlerFailures: unknown[] = [];
    const endChain = (): void => {
      verifications = 0;
      applied = [];
      handlerFailures = [];
    };

    try {
      while (slot.requestedAgain) {
        slot.requestedAgain = false;
        const waiters = [...carried, ...slot.waiting];
        slot.waiting = [];
        carried = [];
        // Повтор после конфликта сохраняет причину исходного запроса; новые
        // запросы приносят свою.
        trigger = slot.nextTrigger ?? trigger;
        slot.nextTrigger = undefined;
        const scope = mergeScopes(waiters.map((waiter) => waiter.scope));

        this._health.recordAttempt(venueId, accountId, trigger, this._now());
        let result: Awaited<ReturnType<AccountReconciliationCoordinatorOptions['reconciler']['reconcile']>>;
        try {
          result = await this._options.reconciler.reconcile(venueId, accountId, scope);
        } catch (error) {
          // Дефект reconciler'а, а не отказ сверки: ожидающие обязаны узнать о
          // нём, а не зависнуть навсегда, а health — не остаться READY.
          this._health.recordFailure(venueId, accountId, reconcilerDefect(error), this._now());
          for (const waiter of [...waiters, ...slot.waiting]) waiter.reject(error);
          slot.waiting = [];
          slot.requestedAgain = false;
          return;
        }

        let failure: AccountReconciliationError;
        if (result.ok) {
          const pass = result.value;
          if (pass.event !== undefined) applied.push(pass.event);
          if ('handlerFailure' in pass) {
            // Запись коррекции — факт; отказ соседнего обработчика того же
            // события фиксируется отдельно, повторного применения нет.
            handlerFailures.push(pass.handlerFailure);
            this._health.recordHandlerFailure(venueId, accountId, pass.handlerFailure, this._now());
          }
          // Проверка версии и запись READY — один синхронный участок: между
          // ними живое событие вклиниться не может.
          const stale = this._staleVerification(venueId, accountId, pass);
          if (stale === undefined) {
            conflicts = 0;
            if (isCorrection(pass)) {
              // Коррекция записана, но ничего не подтвердила: прежний READY
              // относится к версии, которой больше нет, — снимаем его сразу, а
              // не после исчерпания проверочных проходов.
              this._health.recordIncomplete(
                venueId,
                accountId,
                'VERIFICATION_PENDING',
                deferralReasonsOf(pass),
                this._now(),
              );
              if (verifications < this._maxVerifications) {
                // Те же ожидающие получают исход свежего проверочного прохода.
                verifications += 1;
                carried = waiters;
                slot.requestedAgain = true;
                continue;
              }
            } else {
              this._recordPass(venueId, accountId, pass);
            }
            settle(waiters, {
              ok: true,
              value: {
                ...pass,
                appliedCorrections: Object.freeze([...applied]),
                ...(handlerFailures.length === 0 ? {} : { handlerFailures: Object.freeze([...handlerFailures]) }),
              },
            });
            endChain();
            continue;
          }
          failure = stale;
        } else {
          failure = result.error;
        }

        const failed = (): AccountReconciliationRequestResult => ({
          ok: false,
          error: failure,
          // Отказ не отменяет уже записанных коррекций: состояние изменилось,
          // и вызывающий обязан это знать.
          appliedCorrections: Object.freeze([...applied]),
          ...(handlerFailures.length === 0 ? {} : { handlerFailures: Object.freeze([...handlerFailures]) }),
        });

        if (failure instanceof AccountReconciliationVersionConflictError) {
          conflicts += 1;
          if (conflicts < this._maxConflicts) {
            // Устаревший снимок отброшен. Никто из ожидающих не обслужен —
            // все переходят к свежему проходу.
            carried = waiters;
            slot.requestedAgain = true;
            continue;
          }
          // Предел исчерпан: конфликт не отказ, UNHEALTHY не ставится, но
          // READY снимается — актуальная версия не подтверждена.
          conflicts = 0;
          this._health.recordConflictsExhausted(venueId, accountId, this._now());
          settle(waiters, failed());
          endChain();
          continue;
        }

        conflicts = 0;
        this._health.recordFailure(venueId, accountId, failure, this._now());
        settle(waiters, failed());
        endChain();
      }
    } finally {
      slot.running = false;
    }
  }

  /**
   * Проверяет, что подтверждённая проходом версия всё ещё текущая.
   *
   * @param venueId - Площадка аккаунта
   * @param accountId - Аккаунт
   * @param pass - Успешный проход
   * @returns `undefined`, если проход не `verified` или его версия текущая;
   *   иначе — конфликт версий (или `ACCOUNT_NOT_INITIALIZED`, если аккаунта
   *   в состоянии нет)
   *
   * @remarks
   * Reconciler проверил версию перед возвратом, но между возвратом и этим
   * местом — асинхронная граница. Вызывается в одном синхронном участке с
   * записью `READY`.
   */
  private _staleVerification(
    venueId: VenueId,
    accountId: AccountId,
    pass: AccountReconciliationPass,
  ): AccountReconciliationError | undefined {
    if (!pass.verified) return undefined;
    const current = this._options.accountState.getAccount(venueId, accountId);
    if (current === undefined) {
      return new AccountReconciliationValidationError(
        'ACCOUNT_NOT_INITIALIZED',
        venueId,
        accountId,
        'account disappeared from the private account state before the verification was recorded',
      );
    }
    if (current.version === pass.accountVersion) return undefined;
    return new AccountReconciliationVersionConflictError(venueId, accountId, pass.accountVersion, current.version);
  }

  /**
   * Переводит завершённый проход без коррекции в health.
   *
   * @param venueId - Площадка аккаунта
   * @param accountId - Аккаунт
   * @param pass - Проход: NO_OP, DEFERRED или transitional SNAPSHOT_APPLIED
   *
   * @remarks
   * `READY` — только проход, который сам подтвердил согласованность
   * (`verified`), с его версией и покрытием; актуальность версии проверена
   * перед вызовом ({@link _staleVerification}). NO_OP без полного покрытия и
   * DEFERRED — `DEGRADED`: позиции вне scope — `INCOMPLETE_SCOPE`, активы
   * живых SELL вне scope — `UNVERIFIED_ASSETS`.
   */
  private _recordPass(venueId: VenueId, accountId: AccountId, pass: AccountReconciliationPass): void {
    const now = this._now();
    if (pass.verified) {
      this._health.recordSuccess(
        venueId,
        accountId,
        { accountVersion: pass.accountVersion, ...(pass.scope === undefined ? {} : { scope: pass.scope }) },
        now,
      );
      return;
    }
    if (pass.outcome === 'DEFERRED') {
      this._health.recordIncomplete(venueId, accountId, 'DEFERRED', deferralReasonsOf(pass), now);
      return;
    }
    const reason = (pass.uncoveredPositions?.length ?? 0) > 0 ? 'INCOMPLETE_SCOPE' : 'UNVERIFIED_ASSETS';
    this._health.recordIncomplete(venueId, accountId, reason, deferralReasonsOf(pass), now);
  }

  /**
   * Текущее время по инъецированным часам.
   *
   * @returns Момент для записи в health
   */
  private _now(): Timestamp {
    return TimestampService.now(this._options.clock);
  }
}

/**
 * Проход, записавший коррекцию.
 *
 * @param pass - Проход
 * @returns `true` для `CORRECTION_APPLIED` и `PARTIALLY_CORRECTED`
 */
function isCorrection(pass: AccountReconciliationPass): pass is AccountReconciliationCorrectionPass {
  return pass.outcome === 'CORRECTION_APPLIED' || pass.outcome === 'PARTIALLY_CORRECTED';
}

/**
 * Отказ для health, когда reconciler бросил исключение вместо `Err`.
 *
 * @param error - Брошенное значение
 * @returns Отказ `RECONCILER_DEFECT` с текстом исключения
 */
function reconcilerDefect(error: unknown): { readonly failureCode: 'RECONCILER_DEFECT'; readonly message: string } {
  const detail = error instanceof Error ? error.message : String(error);
  return { failureCode: 'RECONCILER_DEFECT', message: `Account reconciler threw instead of returning Err: ${detail}` };
}

/**
 * Неизменяемая копия scope запроса.
 *
 * @param scope - Scope, переданный вызывающим
 * @returns Замороженная копия массивов
 */
function freezeScope(scope: AccountVenueStateScope): AccountVenueStateScope {
  return Object.freeze({
    marketIds: Object.freeze([...scope.marketIds]),
    assets: Object.freeze([...scope.assets]),
  });
}

/**
 * Причины отложенных расхождений прохода.
 *
 * @param pass - Проход
 * @returns Причины из `plan.deferred` (пусто для прохода без плана)
 */
function deferralReasonsOf(pass: AccountReconciliationPass): readonly AccountCorrectionDeferralReason[] {
  return pass.plan?.deferred.map((deferral) => deferral.reason) ?? [];
}

/**
 * Объединяет scope запросов, которые обслужит один проход.
 *
 * @param scopes - Scope каждого ожидающего запроса
 * @returns Замороженный scope: каждый рынок и актив ровно один раз, в порядке
 *   первого появления
 *
 * @remarks
 * Ключи — те же, что у matcher-а: `String(marketId)` и `assetIdToString`.
 * Повтор в scope matcher отвергает (`INVALID_SCOPE`), поэтому объединение
 * обязано их убирать.
 */
function mergeScopes(scopes: readonly AccountVenueStateScope[]): AccountVenueStateScope {
  const marketIds = new Map<string, AccountVenueStateScope['marketIds'][number]>();
  const assets = new Map<string, AccountVenueStateScope['assets'][number]>();
  for (const scope of scopes) {
    for (const marketId of scope.marketIds) {
      if (!marketIds.has(String(marketId))) marketIds.set(String(marketId), marketId);
    }
    for (const asset of scope.assets) {
      const key = assetIdToString(asset);
      if (!assets.has(key)) assets.set(key, asset);
    }
  }
  return Object.freeze({
    marketIds: Object.freeze([...marketIds.values()]),
    assets: Object.freeze([...assets.values()]),
  });
}

/**
 * Отдаёт исход прохода всем запросам, которые он обслужил.
 *
 * @param waiters - Обслуженные запросы
 * @param result - Исход прохода
 */
function settle(waiters: readonly Waiter[], result: AccountReconciliationRequestResult): void {
  for (const waiter of waiters) waiter.resolve(result);
}
