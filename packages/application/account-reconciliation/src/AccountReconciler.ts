/**
 * Один проход authoritative-сверки аккаунта — целевой путь через
 * `IAccountVenueStateSource`.
 *
 * @remarks
 * ```text
 * reconcile(venueId, accountId, scope)
 *         ↓  синхронно, ДО первого await
 * captureAccountSnapshot          версия, портфель, заявки, исполнения
 *         ↓
 * source.getAccountState(scope)   факты площадки за один проход
 *         ↓
 * matchAccountState               → ordersToLookUp (решение matcher-а)
 *         ↓
 * source.getOrderState × N        только ordersToLookUp, каждый OrderId один раз
 *         ↓
 * accumulateEvidence              необъяснённые разницы этого прохода + прошлых
 *         ↓
 * planAccountCorrection(resolvedOrders, persistence)   NO_OP / CORRECTION / DEFERRED
 *         ↓
 * CORRECTION → publishConfirmed(TRADING_ACCOUNT_RECONCILED = plan.correction)
 *              → AccountStateProjector → CAS + атомарный commit
 *              → исход ПРОЕКТОРА по messageId: применена ли коррекция
 * NO_OP / DEFERRED → проверка, что версия аккаунта всё ещё версия снимка
 * ```
 *
 * ### Применена ли коррекция — решает проектор, а не шина
 *
 * `publishConfirmed()` подтверждает, что ШИНА обработала событие. Проектор
 * остановлен — шина вернёт `Ok`, а состояние не изменится; проектор записал,
 * а упал другой critical-обработчик того же события — шина вернёт `Err`,
 * хотя запись уже сделана. Поэтому `CORRECTION_APPLIED` ставится только по
 * исходу самого `AccountStateProjector` для этого события
 * (`AccountCorrectionResultView`): нет исхода — `CORRECTION_NOT_APPLIED`;
 * запись есть, а соседний обработчик упал — запись остаётся фактом,
 * отказ уходит в `handlerFailure`, коррекция повторно не применяется.
 *
 * ### Чего здесь нет
 *
 * Ни классификации расхождений, ни бухгалтерии: класс расхождения решает
 * matcher, что и как исправлять — планировщик, применяет — проектор. Проход
 * только связывает их и переводит исход в {@link AccountReconciliationPass}.
 * Состояние он не пишет: единственный писатель `AccountHotState` —
 * `AccountStateProjector`.
 *
 * ### Ответы getOrderState — не openOrders
 *
 * Адресный ответ получен ПОСЛЕ основного прохода — это наблюдение другого
 * момента. Он уходит планировщику как `resolvedOrders` и объясняет судьбу
 * заявки, но в `openOrders` не добавляется и резерв не подтверждает: для
 * этого нужен свежий проход. `undefined` — заявка остаётся неразрешённой,
 * статус не угадывается, и проход не может считаться полностью согласованным.
 *
 * ### Актуальность исхода без события
 *
 * CORRECTION защищён CAS проектора. NO_OP и DEFERRED ничего не публикуют,
 * поэтому сами проверяют, что версия аккаунта после всех await осталась
 * версией снимка. Иначе NO_OP, посчитанный по v10, выдал бы за проверенное
 * состояние v11, которого сверка не видела, — это `VersionConflict`, и
 * координатор делает свежий проход. Версию исхода проход возвращает в
 * `accountVersion`: между возвратом и записью health есть ещё одна
 * асинхронная граница, и координатор проверяет её повторно перед `READY`.
 *
 * ### Свидетельства устойчивых расхождений живут между проходами
 *
 * Необъяснённую разницу подтверждают несколько независимых проходов
 * (`persistentDiscrepancy.ts`). Правила — чистые функции; здесь только память
 * между вызовами, по одной записи на аккаунт. Она забирается ДО первого await
 * и возвращается, только если проход закончился `DEFERRED` на актуальной
 * версии:
 *
 * ```text
 * отказ источника, шины, состояния   ┐
 * конфликт версий                    │  свидетельств не остаётся —
 * коррекция записана                 │  следующий проход считает заново
 * NO_OP: расхождения больше нет      │
 * исключение                         ┘
 * ```
 *
 * Поэтому «сбросить» ничего отдельно не нужно и забыть нельзя. Сам reconciler
 * проходов не планирует: наблюдения копятся между независимыми `request()`.
 *
 * ### Неразобранные исполнения тоже, но живут иначе
 *
 * Свидетельство — серия одинаковых ответов, и любой сбой её рвёт. Исполнение,
 * которое площадка однажды показала, — факт: ни отказ следующего прохода, ни его
 * отсутствие в следующем ответе факта не отменяют. Поэтому список
 * (`unresolvedFills.ts`) переживает всё, а убирает сделку из него только
 * согласие с ней локального учёта.
 *
 * ### Ограниченный scope — не проверка всего аккаунта
 *
 * Площадка отвечает балансами только по активам scope. Локальная позиция,
 * инструмент которой scope не покрывает, этим проходом не сравнивалась:
 *
 * ```text
 *                 local   venue
 * collateral      100     100
 * open orders     0       0
 * UP tokens       20      —      (UP вне scope: баланс не запрошен)
 * ```
 *
 * Такой NO_OP — не подтверждение аккаунта: инструмент попадает в
 * `uncoveredPositions`, и проход не `verified` (health — `DEGRADED`,
 * `INCOMPLETE_SCOPE`). Scope не расширяется автоматически: что сверять,
 * решает вызывающий (динамический scope — отдельный будущий шаг).
 */
import {
  AccountReconciliationVersionConflictError,
  captureAccountSnapshot,
  type AccountCorrectionResultView,
  type AccountHotStateView,
  type AccountStateSnapshot,
} from '@polymarket/account-state';
import type { IEventBus } from '@polymarket/event-bus';
import {
  assetIdToInstrumentId,
  assetIdToString,
  type AccountId,
  type InstrumentId,
  type OrderId,
  type VenueId,
} from '@polymarket/ids';
import type { MessageMetadataGenerator } from '@polymarket/messages';
import { Err, Ok, type Result } from '@polymarket/result';
import type { IClock } from '@polymarket/time';
import { TimestampService } from '@polymarket/timestamp';
import type { AccountCorrectionPlan } from './accountCorrectionPlan.js';
import { AccountScopedMap } from './accountScopedMap.js';
import type {
  AccountVenueStateScope,
  AuthoritativeOrderState,
} from './AuthoritativeAccountState.js';
import { deliverProjectedCorrection, guardSourceRead } from './correctionDelivery.js';
import {
  AccountReconciliationValidationError,
  type AccountReconciliationError,
  type AccountStateMatchError,
} from './errors.js';
import type { IAccountVenueStateSource } from './IAccountVenueStateSource.js';
import { matchAccountState } from './matchAccountState.js';
import {
  accumulateEvidence,
  checkedPersistencePolicy,
  DEFAULT_PERSISTENT_DISCREPANCY_POLICY,
  NO_DISCREPANCY_EVIDENCE,
  observeDiscrepancies,
  type DiscrepancyEvidence,
  type PersistentDiscrepancyPolicy,
} from './persistentDiscrepancy.js';
import { planAccountCorrection } from './planAccountCorrection.js';
import type { AccountReconciliationPassResult } from './reconciliationPass.js';
import { freezeScope } from './reconciliationScope.js';
import { observeFills, unsettledFills, type UnresolvedFill } from './unresolvedFills.js';

/**
 * Пустой scope: только account-wide части — collateral и живые заявки.
 *
 * @remarks
 * Запрос без scope проверяет то, что площадка сообщает на весь аккаунт, и не
 * подтверждает ни одного outcome-актива. Если у аккаунта есть живые SELL, их
 * активы попадут в `unverifiedAssets`, а локальные позиции — в
 * `uncoveredPositions`, и проход не будет `verified`. Пустой scope
 * подтверждает только аккаунт без позиций и без живых SELL.
 */
export const EMPTY_RECONCILIATION_SCOPE: AccountVenueStateScope = Object.freeze({
  marketIds: Object.freeze([]),
  assets: Object.freeze([]),
});

/**
 * Зависимости reconciler'а.
 *
 * @remarks
 * `accountState` — только view: мутирующего API у сверки нет по построению.
 * `collateralDecimals` — знаков базовой единицы collateral площадки; его
 * передаёт composition root из canonical-конфигурации валюты площадки
 * (для Polymarket pUSD — 6: on-chain `decimals()` = 6, см.
 * `polymarket-collateral.ts` в `@polymarket/fill`). Сам пакет сверки
 * Polymarket-констант не знает.
 */
export interface AccountReconcilerDependencies {
  /** Authoritative-источник текущего состояния площадки */
  readonly source: IAccountVenueStateSource;
  /**
   * Canonical-шина — та же, по которой идут живые события аккаунта.
   *
   * @remarks
   * Коррекция публикуется через `publishConfirmed()`. Поэтому reconcile()
   * нельзя вызывать с `await` из handler'а шины.
   */
  readonly eventBus: IEventBus;
  /** Read-only проекция приватного состояния */
  readonly accountState: AccountHotStateView;
  /**
   * Исходы коррекций самого `AccountStateProjector` по `messageId`.
   *
   * @remarks
   * Обычно — тот же проектор, что отдаёт `accountState`
   * (`AccountStateProjector` реализует этот порт). По нему, а не по ответу
   * шины, решается, записана ли коррекция.
   */
  readonly corrections: AccountCorrectionResultView;
  /** Генератор canonical metadata рантайма (время — только его часы) */
  readonly metadata: MessageMetadataGenerator;
  /** Знаков в базовой единице collateral площадки */
  readonly collateralDecimals: number;
  /**
   * Часы рантайма — те же, что у координатора и metadata.
   *
   * @remarks
   * По ним измеряется интервал между независимыми наблюдениями и ставится
   * момент authoritative-границы.
   */
  readonly clock: IClock;
  /**
   * Сколько наблюдений подтверждают необъяснённую разницу; по умолчанию —
   * `DEFAULT_PERSISTENT_DISCREPANCY_POLICY`.
   */
  readonly persistence?: PersistentDiscrepancyPolicy;
}

/** Итог адресных запросов заявок. */
interface OrderLookup {
  /** Доказанные площадкой состояния */
  readonly resolved: readonly AuthoritativeOrderState[];
  /** Заявки, состояние которых площадка доказать не смогла */
  readonly unresolved: readonly OrderId[];
}

/**
 * Выполняет один проход authoritative-сверки аккаунта.
 *
 * @remarks
 * Не планирует проходы, не повторяет их и не ведёт health — этим владеет
 * {@link AccountReconciliationCoordinator}. Параллельный вызов для ОДНОГО
 * аккаунта безопасен для состояния (CAS и проверка версии отвергнут
 * устаревший снимок), но расточителен — рантайм вызывает сверку через
 * координатор.
 *
 * @example
 * ```typescript
 * const reconciler = AccountReconciler.create({
 *   source, eventBus, accountState: projector.state(), corrections: projector, metadata,
 *   collateralDecimals: 6, // pUSD
 *   clock,
 * });
 * const pass = await reconciler.reconcile(venueId, accountId, { marketIds: [market], assets: [up, down] });
 * if (pass.ok && pass.value.outcome === 'NO_OP' && pass.value.verified) {
 *   // аккаунт согласован с площадкой на этой версии
 * }
 * ```
 */
export class AccountReconciler {
  /** Свидетельства необъяснённых разниц между проходами, по аккаунтам. */
  private readonly _evidence = new AccountScopedMap<DiscrepancyEvidence>();
  /** Исполнения площадки, с которыми локальный учёт не согласован, по аккаунтам. */
  private readonly _unresolvedFills = new AccountScopedMap<readonly UnresolvedFill[]>();

  private constructor(
    private readonly _deps: AccountReconcilerDependencies,
    private readonly _policy: PersistentDiscrepancyPolicy,
  ) {}

  /**
   * Создаёт reconciler.
   *
   * @param deps - Источник площадки, шина, read-only состояние, генератор
   *   metadata, точность collateral, часы и политика подтверждения
   * @returns Готовый reconciler
   * @throws {RangeError} Если `collateralDecimals` не целое ≥ 0 либо политика
   *   подтверждала бы разницу одним проходом или ставила границу раньше чтения —
   *   дефект конфигурации, а не отказ прохода
   *
   * @example
   * ```typescript
   * const reconciler = AccountReconciler.create({
   *   source, eventBus, accountState: projector.state(), corrections: projector, metadata, collateralDecimals: 6, clock,
   * });
   * ```
   */
  public static create(deps: AccountReconcilerDependencies): AccountReconciler {
    if (!Number.isInteger(deps.collateralDecimals) || deps.collateralDecimals < 0) {
      throw new RangeError(
        `collateralDecimals must be a non-negative integer, got ${String(deps.collateralDecimals)}`,
      );
    }
    return new AccountReconciler(deps, checkedPersistencePolicy(deps.persistence ?? DEFAULT_PERSISTENT_DISCREPANCY_POLICY));
  }

  /**
   * Выполняет один проход сверки аккаунта.
   *
   * @param venueId - Площадка аккаунта
   * @param accountId - Аккаунт
   * @param scope - Рынки и outcome-активы текущего торгового контура; задаёт
   *   вызывающий. По умолчанию — {@link EMPTY_RECONCILIATION_SCOPE}
   * @returns Исход прохода
   *
   * @remarks
   * Никогда не бросает: отказ источника, исключение адаптера, отказ входа,
   * состояния или шины — `Err`.
   *
   * ```text
   * Ok(NO_OP)                 текущие величины совпали, версия актуальна;
   *                           verified — если нет unverifiedAssets, позиций вне
   *                           scope (uncoveredPositions) и неразрешённых заявок
   * Ok(CORRECTION_APPLIED)    проектор ЗАПИСАЛ коррекцию; не verified; отказ
   *                           соседнего обработчика того же события — в
   *                           handlerFailure, запись остаётся фактом
   * Ok(PARTIALLY_CORRECTED)   то же, но часть расхождений отложена
   * Ok(DEFERRED)              безопасно применить нечего; версия актуальна;
   *                           только этот исход сохраняет свидетельства
   *                           необъяснённых разниц до следующего прохода
   * Err(VersionConflict)      снимок устарел (CAS коррекции или проверка
   *                           версии NO_OP/DEFERRED) — нужен свежий проход
   * Err(Validation)           аккаунт не принят; getOrderState вернул чужую
   *                           заявку; matcher/план отвергли вход
   *                           (AUTHORITATIVE_STATE_REJECTED); проектор отверг
   *                           коррекцию (CORRECTION_REJECTED)
   * Err(CorrectionNotApplied) шина подтвердила обработку, а проектор
   *                           исхода не записал (остановлен, не подписан)
   * Err(Source)               чтение площадки (getAccountState или любой
   *                           getOrderState) не удалось — коррекции нет
   * Err(Publish)              шина не обработала коррекцию, и проектор
   *                           исхода не записал
   * ```
   *
   * Любой `Ok` несёт `unresolvedFills` — исполнения, с которыми локальный учёт
   * не согласован, включая показанные площадкой раньше.
   *
   * Проходы одного аккаунта вызывающий обязан выполнять по одному: иначе
   * отложенный проход вернул бы свидетельства, последовательность которых уже
   * прервал соседний отказ. Так работает `AccountReconciliationCoordinator`
   * (single-flight на аккаунт) — единственный вызывающий в системе.
   *
   * @example
   * ```typescript
   * const pass = await reconciler.reconcile(venueId, accountId, scope);
   * ```
   */
  public async reconcile(
    venueId: VenueId,
    accountId: AccountId,
    scope: AccountVenueStateScope = EMPTY_RECONCILIATION_SCOPE,
  ): Promise<AccountReconciliationPassResult> {
    // Снимок — одним синхронным участком ДО первого await: версия, портфель,
    // заявки и исполнения описывают одно и то же состояние. Незнакомый
    // аккаунт к площадке не ведёт.
    const account = this._deps.accountState.getAccount(venueId, accountId);
    if (account === undefined) return Err(notInitialized(venueId, accountId));
    const snapshot = captureAccountSnapshot(account);
    const passScope = freezeScope(scope);
    const { source, collateralDecimals, clock } = this._deps;
    // Забираем до первого await: любой исход, кроме DEFERRED, последовательность
    // наблюдений прерывает.
    const previous = this._evidence.take(venueId, accountId) ?? NO_DISCREPANCY_EVIDENCE;

    const startedAt = TimestampService.now(clock);
    const venue = await guardSourceRead('getAccountState', venueId, accountId, () =>
      source.getAccountState(venueId, accountId, passScope),
    );
    if (!venue.ok) return venue;
    const completedAt = TimestampService.now(clock);

    const input = { local: snapshot, venue: venue.value, scope: passScope, collateralDecimals };
    const initial = matchAccountState(input);
    if (!initial.ok) return Err(rejected(venueId, accountId, initial.error));
    // Ответ принят matcher-ом — его исполнения уже факты: чем бы проход ни
    // закончился, забыть их нельзя.
    this._rememberFills(venueId, accountId, observeFills(this._unresolvedFills.get(venueId, accountId) ?? [], venue.value.recentFills));

    const lookup = await this._lookUpOrders(venueId, accountId, initial.value.ordersToLookUp);
    if (!lookup.ok) return lookup;

    // Свидетельствует сравнение С ответами на адресные запросы: заявка, судьба
    // которой ещё неизвестна, разницу подтвердить не даёт.
    const resolved = { ...input, resolvedOrders: lookup.value.resolved };
    const final = matchAccountState(resolved);
    if (!final.ok) return Err(rejected(venueId, accountId, final.error));
    const evidence = accumulateEvidence(
      previous,
      observeDiscrepancies(resolved, final.value),
      { startedAt, completedAt },
      this._policy,
    );

    const plan = planAccountCorrection({
      ...resolved,
      persistence: { evidence, policy: this._policy, completedAt },
    });
    if (!plan.ok) return Err(rejected(venueId, accountId, plan.error));

    const pass = await this._conclude(snapshot, passScope, plan.value, lookup.value.unresolved);
    if (!pass.ok) return pass;
    if (pass.value.outcome === 'DEFERRED') this._evidence.set(venueId, accountId, evidence);
    // Коррекция могла разобрать часть списка: сверяем его с тем, что записано.
    const unresolvedFills = this._rememberFills(venueId, accountId, this._unresolvedFills.get(venueId, accountId) ?? []);
    return unresolvedFills.length === 0 ? pass : Ok({ ...pass.value, unresolvedFills });
  }

  /**
   * Запоминает исполнения, с которыми не согласован ТЕКУЩИЙ учёт аккаунта.
   *
   * @param venueId - Площадка аккаунта
   * @param accountId - Аккаунт
   * @param known - Известные исполнения площадки
   * @returns Те из них, которые не разобраны
   */
  private _rememberFills(venueId: VenueId, accountId: AccountId, known: readonly UnresolvedFill[]): readonly UnresolvedFill[] {
    const account = this._deps.accountState.getAccount(venueId, accountId);
    const unresolved = unsettledFills(known, (fillId) => account?.getFill(fillId));
    this._unresolvedFills.set(venueId, accountId, unresolved);
    return unresolved;
  }

  /**
   * Запрашивает состояние заявок, которые назвал matcher.
   *
   * @param venueId - Площадка аккаунта
   * @param accountId - Аккаунт
   * @param ordersToLookUp - `AccountStateComparison.ordersToLookUp`
   * @returns Доказанные состояния и неразрешённые заявки либо отказ
   *
   * @remarks
   * Запрашиваются ровно заявки matcher-а — и живые без ответа, и терминальные
   * с исполнением `FAILED`, — каждый `OrderId` один раз, параллельно (их
   * немного: заявки одного торгового контура). Гарантии старой сверки
   * сохранены:
   *
   * ```text
   * ответ на чужой OrderId            → ORDER_ID_MISMATCH, коррекции нет
   * отказ или исключение источника    → SourceError с заявкой, коррекции нет
   *                                     (консервативно: весь проход)
   * undefined                         → неразрешённая, статус не угадывается
   * ```
   */
  private async _lookUpOrders(
    venueId: VenueId,
    accountId: AccountId,
    ordersToLookUp: readonly OrderId[],
  ): Promise<Result<OrderLookup, AccountReconciliationError>> {
    const unique: OrderId[] = [];
    const seen = new Set<string>();
    for (const orderId of ordersToLookUp) {
      if (seen.has(String(orderId))) continue;
      seen.add(String(orderId));
      unique.push(orderId);
    }
    if (unique.length === 0) return Ok({ resolved: [], unresolved: [] });

    const { source } = this._deps;
    const answers = await Promise.all(
      unique.map((orderId) =>
        guardSourceRead(
          'getOrderState',
          venueId,
          accountId,
          () => source.getOrderState(venueId, accountId, orderId),
          orderId,
        ),
      ),
    );

    const resolved: AuthoritativeOrderState[] = [];
    const unresolved: OrderId[] = [];
    for (const [index, answer] of answers.entries()) {
      const orderId = unique[index]!;
      if (!answer.ok) return answer;
      const state = answer.value;
      if (state === undefined) {
        unresolved.push(orderId);
        continue;
      }
      if (String(state.orderId) !== String(orderId)) {
        return Err(
          new AccountReconciliationValidationError(
            'ORDER_ID_MISMATCH',
            venueId,
            accountId,
            `getOrderState(${String(orderId)}) returned order ${String(state.orderId)}`,
          ),
        );
      }
      resolved.push(state);
    }
    return Ok({ resolved, unresolved });
  }

  /**
   * Переводит план в исход прохода: публикует коррекцию либо проверяет
   * актуальность снимка.
   *
   * @param snapshot - Снимок, на котором построен план
   * @param scope - Scope прохода
   * @param plan - План
   * @param unresolvedOrders - Заявки без доказанного состояния
   * @returns Исход прохода
   *
   * @remarks
   * Проверка версии и возврат NO_OP/DEFERRED — один синхронный участок после
   * последнего await: между ними живое событие вклиниться не может.
   *
   * `verified` — только NO_OP с полным покрытием: нет активов живых SELL вне
   * scope (`unverifiedAssets` matcher-а), нет локальных позиций вне scope
   * ({@link uncoveredPositions}) и нет неразрешённых заявок.
   *
   * План, в котором отложены ОДНИ сделки раньше authoritative-границы, — тоже
   * NO_OP ({@link onlyHistoryDeferred}): деньги, токены, резервы и заявки
   * совпали, а неразобранное прошлое текущих величин не меняет. `DEFERRED`
   * здесь держал бы аккаунт неподтверждённым, пока рынок в scope, — площадка
   * показывает его сделки все и всегда.
   */
  private async _conclude(
    snapshot: AccountStateSnapshot,
    scope: AccountVenueStateScope,
    plan: AccountCorrectionPlan,
    unresolvedOrders: readonly OrderId[],
  ): Promise<AccountReconciliationPassResult> {
    const { venueId, accountId } = snapshot;
    const uncovered = uncoveredPositions(snapshot, scope);

    if (plan.kind === 'CORRECTION') {
      const delivered = await deliverProjectedCorrection(this._deps, plan.correction);
      if (!delivered.ok) return delivered;
      const { event, application, handlerFailure } = delivered.value;
      return Ok({
        outcome: plan.deferred.length > 0 ? 'PARTIALLY_CORRECTED' : 'CORRECTION_APPLIED',
        // Записанная коррекция ещё ничего не подтвердила: состояние после
        // неё проверяет только свежий проход.
        verified: false,
        accountVersion: application.accountVersion,
        event,
        plan,
        scope,
        unresolvedOrders,
        uncoveredPositions: uncovered,
        ...('handlerFailure' in delivered.value ? { handlerFailure } : {}),
      });
    }

    const current = this._deps.accountState.getAccount(venueId, accountId);
    if (current === undefined) return Err(notInitialized(venueId, accountId));
    if (current.version !== snapshot.version) {
      return Err(
        new AccountReconciliationVersionConflictError(venueId, accountId, snapshot.version, current.version),
      );
    }

    const coverage = { accountVersion: snapshot.version, plan, scope, unresolvedOrders, uncoveredPositions: uncovered };
    if (plan.kind === 'DEFERRED' && !onlyHistoryDeferred(plan, scope)) {
      return Ok({ outcome: 'DEFERRED', verified: false, ...coverage });
    }
    return Ok({
      outcome: 'NO_OP',
      verified:
        plan.comparison.unverifiedAssets.length === 0 &&
        uncovered.length === 0 &&
        unresolvedOrders.length === 0,
      ...coverage,
    });
  }
}

/**
 * Отложены ли планом ОДНИ сделки раньше authoritative-границы.
 *
 * @param plan - План без изменений
 * @param scope - Scope прохода
 * @returns `false`, если отложено что-то ещё или количество актива такой сделки
 *   этим проходом не сверялось
 *
 * @remarks
 * Каждое расхождение плана либо исправлено, либо отложено. Поэтому «отложены
 * только `FILL_PRECEDES_BASELINE`» значит, что величины, резервы и заявки
 * совпали с площадкой. Сделка актива вне scope — исключение: его баланс не
 * запрошен, и совпадение величин на него не распространяется.
 *
 * @example
 * ```typescript
 * onlyHistoryDeferred(plan, scope); // → true — READY возможен, сделки в unresolvedFills
 * ```
 */
function onlyHistoryDeferred(plan: AccountCorrectionPlan, scope: AccountVenueStateScope): boolean {
  const assets = new Set(scope.assets.map(assetIdToString));
  return plan.deferred.every(
    ({ mismatch, reason }) =>
      mismatch.subject === 'FILL' && reason === 'FILL_PRECEDES_BASELINE' && assets.has(assetIdToString(mismatch.asset)),
  );
}

/**
 * Инструменты локальных позиций, которые scope прохода не покрывает.
 *
 * @param snapshot - Снимок аккаунта
 * @param scope - Scope прохода
 * @returns Инструменты позиций и токенных балансов снимка, ни один актив
 *   scope которых не адресует, — без повторов, по строке инструмента
 *
 * @remarks
 * Площадка сообщает балансы только по активам scope (ключ сравнения тот же,
 * что у matcher-а: `assetIdToInstrumentId`). Позиция вне scope этим проходом
 * не сравнивалась — её согласие с площадкой не доказано. Нулевые позиции и
 * балансы портфель не хранит, поэтому любой ключ здесь — владение.
 *
 * @example
 * ```typescript
 * uncoveredPositions(snapshot, { marketIds: [], assets: [] }); // → все инструменты позиций
 * ```
 */
function uncoveredPositions(snapshot: AccountStateSnapshot, scope: AccountVenueStateScope): readonly InstrumentId[] {
  const covered = new Set<string>();
  for (const asset of scope.assets) {
    const instrumentId = assetIdToInstrumentId(asset);
    if (instrumentId !== undefined) covered.add(String(instrumentId));
  }
  const { positions, tokenBalances } = snapshot.portfolio;
  const uncovered = new Map<string, InstrumentId>();
  for (const instrumentId of [...positions.keys(), ...tokenBalances.keys()]) {
    if (!covered.has(String(instrumentId))) uncovered.set(String(instrumentId), instrumentId);
  }
  return Object.freeze(
    [...uncovered.entries()].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)).map(([, id]) => id),
  );
}

/**
 * Отказ для аккаунта, не принятого приватным состоянием.
 *
 * @param venueId - Площадка аккаунта
 * @param accountId - Аккаунт
 * @returns `ACCOUNT_NOT_INITIALIZED`
 */
function notInitialized(venueId: VenueId, accountId: AccountId): AccountReconciliationValidationError {
  return new AccountReconciliationValidationError(
    'ACCOUNT_NOT_INITIALIZED',
    venueId,
    accountId,
    'account is not initialized in the private account state',
  );
}

/**
 * Отказ входа matcher-а или планировщика с сохранённой исходной ошибкой.
 *
 * @param venueId - Площадка аккаунта
 * @param accountId - Аккаунт
 * @param error - Отказ matcher-а или планировщика
 * @returns `AUTHORITATIVE_STATE_REJECTED` с исходной ошибкой в `originalError`
 */
function rejected(
  venueId: VenueId,
  accountId: AccountId,
  error: AccountStateMatchError,
): AccountReconciliationValidationError {
  return new AccountReconciliationValidationError(
    'AUTHORITATIVE_STATE_REJECTED',
    venueId,
    accountId,
    `${error.reason}: ${error.message}`,
    error,
  );
}
