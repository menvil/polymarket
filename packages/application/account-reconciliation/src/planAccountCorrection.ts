/**
 * Планировщик коррекции аккаунта: из результата matcher-а — коррекция,
 * которую можно безопасно применить одной мутацией.
 *
 * @remarks
 * ```text
 * AccountStateSnapshot + AuthoritativeAccountState
 *         ↓ matchAccountState            что расходится и насколько подтверждено
 * AccountStateComparison
 *         ↓ planAccountCorrection        что безопасно применить и как
 * AccountCorrectionPlan.correction       = payload TRADING_ACCOUNT_RECONCILED
 *         ↓ вызывающий публикует
 * AccountStateProjector → AccountHotState (CAS + один commit)
 * ```
 *
 * Чистая синхронная функция: ни сети, ни часов, ни ссылок на живое
 * состояние — только снимок, факты площадки и сравнение.
 *
 * ### Группы изменений
 *
 * ```text
 * записи без денег       APPLIED → CONFIRMED; PENDING → OPEN; живая → CANCELED /
 *                        EXPIRED (резерв не трогается)
 * экономика исполнений   импорт подтверждённого исполнения, откат FAILED,
 *                        заполнение заявок этими исполнениями — ВСЁ ИЛИ НИЧЕГО
 * принятые величины      необъяснённая разница полного collateral или
 *                        количества актива, подтверждённая несколькими
 *                        независимыми проходами, — остаток ПОСЛЕ известных
 *                        исполнений (см. «Принятие»)
 * резервы                резерв стороны = выведенный из openOrders, если matcher
 *                        его подтвердил и заявки кандидата совпали с площадкой;
 *                        иначе — локальная бухгалтерия (исполнение заявки
 *                        потребляет её резерв, отмена резерв не снимает)
 * ```
 *
 * ### Экономика — доменными операциями, затем проверка
 *
 * Разница баланса одного прохода никогда не «применяется» сама. Применяются
 * исполнения — `Portfolio.applyFill` / `Portfolio.revertFill`, — и кандидат
 * ПОСЛЕ них обязан совпасть с площадкой:
 *
 * ```text
 * кандидат: total == collateralBalance, количество каждого затронутого
 *           актива == assetBalances, заполнение каждой затронутой заявки ==
 *           её filledSize на площадке
 * иначе — экономика откладывается целиком (CANDIDATE_DIVERGES / …)
 * ```
 *
 * Поэтому эффект исполнения не применяется дважды: если разница баланса уже
 * отражена локально, импорт исполнения сдвинет кандидата ОТ площадки, и
 * проверка его отвергнет.
 *
 * ### Принятие необъяснённой величины — согласованным срезом
 *
 * Свидетельства повторных проходов приходят во входе (`persistence`); план
 * чистый и сам их не копит. Величины площадки принимаются все вместе и только
 * если в этом проходе не осталось ничего другого неразрешённого:
 *
 * ```text
 * все необъяснённые разницы прохода подтверждены политикой
 * нет причины, при которой повторение не доказательство (observeDiscrepancies)
 * известные исполнения применены доменными операциями — у них приоритет
 * кандидат: collateral и КАЖДЫЙ актив scope == площадка; резервы подтверждены
 *           и помещаются
 * отложены только исполнения раньше прежней границы (FILL_PRECEDES_BASELINE)
 * ```
 *
 * Иначе ничего не принимается, а необъяснённая разница получает причину,
 * которая этому помешала: `FIFO_NOT_PROVABLE`, `ORDER_PROGRESS_UNEXPLAINED` и
 * прочие отказы повторением не обходятся.
 *
 * ### Зависимости — консервативно
 *
 * Все исполнения меняют общий collateral, поэтому экономика — один пакет:
 * отказ любой его части откладывает весь пакет. Живая заявка, импорт которой
 * требует резерва, применяется только вместе с подтверждённым резервом своей
 * стороны. Отложенное не мешает независимым изменениям без денег.
 */
import type { AccountFillRecord } from '@polymarket/account-state';
import type { Fill } from '@polymarket/fill';
import {
  assetIdToInstrumentId,
  assetIdToString,
  asPositionId,
  type InstrumentId,
  type SupportedCurrency,
} from '@polymarket/ids';
import { OPEN_ORDER_STATUSES, Order, TERMINAL_STATUSES, type OrderState } from '@polymarket/order';
import { samePortfolioState, type BeyondBaselineProof, type Portfolio } from '@polymarket/portfolio';
import { Err, Ok, type Result } from '@polymarket/result';
import type { Timestamp } from '@polymarket/timestamp';
import { MoneyService, Quantity, QuantityService, type Money, type OutcomePrice } from '@polymarket/value-objects';
import type {
  AccountCorrection,
  AccountCorrectionDeferral,
  AccountCorrectionDeferralReason,
  AccountCorrectionPlan,
} from './accountCorrectionPlan.js';
import type {
  AccountMismatch,
  AccountStateComparison,
  AssetQuantityMismatch,
  AssetReservedMismatch,
  CollateralReservedMismatch,
  CollateralTotalMismatch,
  FillMismatch,
  OrderMismatch,
} from './accountStateComparison.js';
import type { AuthoritativeOrderState, AuthoritativeOrderStatus } from './AuthoritativeAccountState.js';
import { AccountStateMatchError } from './errors.js';
import { matchAccountState, type AccountStateMatchInput } from './matchAccountState.js';
import { orderProgressEvidence, progressExplained, unattributedProgress, type VenueFillState } from './orderProgress.js';
import {
  authoritativeBoundary,
  isDiscrepancyConfirmed,
  isUnexplained,
  observeDiscrepancies,
  unreportedFills,
  type DiscrepancyPersistence,
  type PersistenceBlocker,
  type UnexplainedMismatch,
} from './persistentDiscrepancy.js';

/**
 * Вход планирования: вход matcher-а и свидетельства повторных проходов.
 *
 * @remarks
 * Без `persistence` необъяснённая разница всегда откладывается
 * (`NOT_CONFIRMED`): один проход её не подтверждает.
 */
export interface AccountCorrectionPlanInput extends AccountStateMatchInput {
  /** Свидетельства необъяснённых расхождений, включая этот проход */
  readonly persistence?: DiscrepancyPersistence;
}

/** Исход планирования. */
export type AccountCorrectionPlanResult = Result<AccountCorrectionPlan, AccountStateMatchError>;

/** Причина отката, записываемая в `revertReason` исполнения. */
const VENUE_FAILED_REASON = 'venue reported the trade FAILED';

/**
 * Строит план коррекции аккаунта.
 *
 * @param input - Вход {@link matchAccountState} (снимок, состояние площадки,
 *   scope, ответы `getOrderState`, точность collateral) и, если они есть,
 *   свидетельства повторных проходов
 * @returns План (`NO_OP` / `CORRECTION` / `DEFERRED`) либо отказ входа или
 *   арифметики — тот же {@link AccountStateMatchError}, что у matcher-а
 * @throws Не бросает: отказ входа и арифметики возвращается как `Err`, а
 *   отказ доменной операции — как отложенное расхождение с причиной
 *
 * @remarks
 * ### Алгоритм
 *
 * ```text
 * 1. matchAccountState(input); расхождений нет → NO_OP
 * 2. расхождение не CONFIRMED → отложено NOT_CONFIRMED (класс — решение
 *    matcher-а, план его не пересматривает); необъяснённая разница
 *    величины — принимается, если подтверждена повторными проходами, иначе
 *    отложена с причиной (AWAITING_CONFIRMATION и другие)
 * 3. экономика исполнений (всё или ничего):
 *    допуск (collateral и активы подтверждены, заявка исполнения не
 *    конфликтна и известна) → резервы портфеля сняты → откаты (revertFill,
 *    в обратном порядке appliedVersion) → импорт подтверждённых только в
 *    конец истории инструмента и только если порядок сделок одного момента
 *    не меняет учёт (иначе FIFO_NOT_PROVABLE; резерв ровно под исполнение +
 *    applyFill) → заявки пакета к прогрессу площадки, если его объясняют их
 *    исполнения (settleOrders), резерв — на разницу прогресса → проверка
 *    кандидата
 * 4. заявки: импорт внешних (Order.rehydrate с фактами площадки),
 *    переходы статуса без денег (accept / cancel / expire)
 * 5. резервы сторон: подтверждённые → из openOrders; иначе — локальные минус
 *    потреблённое исполнениями заявок
 * 6. записи без денег: APPLIED → CONFIRMED
 * 7. ничего не изменилось → DEFERRED; иначе CORRECTION
 * ```
 *
 * Если с принятой величиной план не сошёлся или в нём осталось что-то
 * неразрешённое, он строится заново БЕЗ принятия — ровно как для одного
 * прохода.
 *
 * Если собрать итоговый портфель не удалось (резерв не помещается в деньги
 * кандидата), план строится заново без экономики и без изменения резервов:
 * изменения без денег безопасны всегда.
 *
 * ### Чего план не делает
 *
 * - не выдумывает исполнения, лоты, цены входа, `strategyId`, причины;
 * - не уменьшает и не увеличивает позицию без исполнения, которое это
 *   объясняет, по ОДНОМУ проходу; подтверждённое несколькими — принимает как
 *   инвентарь неизвестного происхождения, без лота и цены;
 * - не применяет и не откатывает исполнение раньше authoritative-границы, пока
 *   факт, не зависящий от разницы с площадкой, не доказал, что в принятую
 *   величину оно не вошло;
 * - не отменяет заявку, которой нет среди открытых (`NEEDS_ORDER_LOOKUP`);
 * - не откатывает `CONFIRMED` и не переписывает конфликтующие факты;
 * - не меняет заявку, идентичность которой конфликтует с площадкой;
 * - не вставляет исполнение «задним числом» под уже применённую историю
 *   инструмента — повтора истории (replay) план не строит;
 * - не выбирает порядок сделок одного момента, если от него зависит учёт
 *   (`FillId` — не время сделки);
 * - не откатывает деньги исполнения без прогресса и резерва заявки, которая
 *   его учла, и не считает прогресс внешней заявки дважды;
 * - не берёт порядок из позиции элемента во входном массиве.
 *
 * @example
 * ```typescript
 * const local = captureAccountSnapshot(view.getAccount(venueId, accountId)!);
 * const venue = await source.getAccountState(venueId, accountId, scope);
 * if (!venue.ok) return venue;
 * const plan = planAccountCorrection({ local, venue: venue.value, scope, collateralDecimals: 6 });
 * if (plan.ok && plan.value.kind === 'CORRECTION') {
 *   await bus.publishConfirmed({ type: 'TRADING_ACCOUNT_RECONCILED', payload: plan.value.correction, metadata: meta.nextRoot() });
 * }
 * ```
 */
export function planAccountCorrection(input: AccountCorrectionPlanInput): AccountCorrectionPlanResult {
  const matched = matchAccountState(input);
  if (!matched.ok) return matched;
  const comparison = matched.value;
  const header = {
    venueId: comparison.venueId,
    accountId: comparison.accountId,
    expectedAccountVersion: comparison.localVersion,
    comparison,
  };
  if (comparison.mismatches.length === 0) return Ok({ ...header, kind: 'NO_OP', deferred: [] });

  const ctx = planContext(input, comparison);
  let adoption = adoptionVerdict(input, comparison);
  let full = draftPlan(ctx, { adoption });
  if (!full.ok) return full;
  if (adoption.kind === 'ADMITTED') {
    const obstacle = adoptionObstacle(full.value, comparison);
    if (obstacle !== undefined) {
      adoption = withholdAdoption(adoption.mismatches, obstacle);
      full = draftPlan(ctx, { adoption });
      if (!full.ok) return full;
    }
  }
  let draft = full.value;
  if (draft.kind === 'UNBUILDABLE') {
    // Изменения без денег от экономики и резервов не зависят: план без них
    // собирается всегда (снять и вернуть те же резервы — тождество).
    const safe = draftPlan(ctx, { frozen: draft.detail, adoption });
    if (!safe.ok) return safe;
    if (safe.value.kind === 'UNBUILDABLE') {
      return Err(new AccountStateMatchError('ARITHMETIC_FAILED', ctx.local.venueId, ctx.local.accountId, safe.value.detail));
    }
    draft = safe.value;
  }

  const deferred = draft.decisions.deferrals(comparison.mismatches);
  if (!draft.changed) return Ok({ ...header, kind: 'DEFERRED', deferred });
  const adopted = adoption.kind === 'ADMITTED' ? adoption.mismatches : [];
  return Ok({ ...header, kind: 'CORRECTION', correction: draft.correction, adopted, deferred });
}

// ────────────────────────────────────────────────────────────
// Принятие необъяснённой величины
// ────────────────────────────────────────────────────────────

/** Можно ли принять необъяснённые величины этого прохода. */
type Adoption =
  /** Необъяснённых разниц нет либо свидетельств во входе нет */
  | { readonly kind: 'NONE' }
  /** Принять все разом */
  | {
      readonly kind: 'ADMITTED';
      readonly mismatches: readonly UnexplainedMismatch[];
      /** Граница: исполненное позже неё в эти величины войти не могло */
      readonly observedAt: Timestamp;
      /** Когда площадка впервые показала эти величины: раньше границы */
      readonly firstObservedAt: Timestamp;
    }
  /** Не принимать; у каждой разницы — своя причина */
  | { readonly kind: 'WITHHELD'; readonly reasons: ReadonlyMap<AccountMismatch, PersistenceBlocker> };

/**
 * Решает, подтверждены ли необъяснённые разницы прохода.
 *
 * @param input - Вход планирования
 * @param comparison - Результат matcher-а
 * @returns Решение
 *
 * @remarks
 * Идентичность пересчитывается по входу ЭТОГО плана: свидетельство другого
 * расхождения или других условий её не найдёт. Разницы принимаются вместе:
 * подтверждённые деньги рядом с только что появившейся разницей токенов —
 * возможно, половина одной операции.
 */
function adoptionVerdict(input: AccountCorrectionPlanInput, comparison: AccountStateComparison): Adoption {
  const { persistence } = input;
  if (persistence === undefined) return { kind: 'NONE' };
  const { candidates, blocker } = observeDiscrepancies(input, comparison);
  if (candidates.length === 0) return { kind: 'NONE' };
  const mismatches = candidates.map(({ mismatch }) => mismatch);
  if (blocker !== undefined) return withholdAdoption(mismatches, blocker);

  const { evidence, policy, completedAt } = persistence;
  // Первое наблюдение — самой поздней из величин: остальные к этому моменту уже
  // были такими же.
  const firstObservedAt = latest(candidates.map(({ identity }) => evidence.get(identity)?.firstObservedAt));
  if (firstObservedAt !== undefined && candidates.every(({ identity }) => isDiscrepancyConfirmed(evidence, identity, policy))) {
    return { kind: 'ADMITTED', mismatches, observedAt: authoritativeBoundary(completedAt, policy), firstObservedAt };
  }
  return {
    kind: 'WITHHELD',
    reasons: new Map(
      candidates.map(({ mismatch, identity }) => [
        mismatch,
        {
          reason: 'AWAITING_CONFIRMATION' as const,
          detail:
            `observed ${evidence.get(identity)?.observations ?? 0} of ${policy.minObservations} times, ` +
            `at least ${policy.minIntervalMs} ms apart; every unexplained difference of the pass has to be confirmed`,
        },
      ]),
    ),
  };
}

/**
 * Самый поздний момент.
 *
 * @param moments - Моменты; `undefined` пропускаются
 * @returns Последний из них либо `undefined`, если их нет
 */
function latest(moments: readonly (Timestamp | undefined)[]): Timestamp | undefined {
  return moments.reduce<Timestamp | undefined>(
    (last, moment) => (moment !== undefined && (last === undefined || moment.isAfter(last)) ? moment : last),
    undefined,
  );
}

/**
 * Не принимать ни одну из разниц — по общей причине.
 *
 * @param mismatches - Необъяснённые разницы прохода
 * @param reason - Причина
 * @returns Решение `WITHHELD`
 */
function withholdAdoption(mismatches: readonly UnexplainedMismatch[], reason: PersistenceBlocker): Adoption {
  return { kind: 'WITHHELD', reasons: new Map(mismatches.map((mismatch) => [mismatch, reason])) };
}

/**
 * Что в черновике мешает принять величины площадки.
 *
 * @param draft - Черновик с принятием
 * @param comparison - Результат matcher-а
 * @returns Причина либо `undefined`, если принятие безопасно
 *
 * @remarks
 * Рядом с принятой величиной допускается только одно отложенное — исполнение
 * раньше прежней границы: его эффект учтён или нет, но итоговые величины от
 * этого не зависят. Любое другое (прогресс заявки без исполнений, отказ FIFO,
 * незавершённый импорт) могло само дать эту разницу.
 */
function adoptionObstacle(draft: Draft, comparison: AccountStateComparison): PersistenceBlocker | undefined {
  if (draft.kind === 'UNBUILDABLE') return { reason: 'RESERVE_NOT_CONFIRMED', detail: draft.detail };
  const other = draft.decisions.deferrals(comparison.mismatches).find(({ reason }) => reason !== 'FILL_PRECEDES_BASELINE');
  return other === undefined ? undefined : { reason: other.reason, detail: other.detail };
}

// ────────────────────────────────────────────────────────────
// Контекст
// ────────────────────────────────────────────────────────────

/** Актив scope: инструмент, баланс площадки и выведенный резерв SELL. */
interface ScopeAsset {
  readonly instrumentId: InstrumentId;
  readonly venueQuantity: Quantity;
  readonly expectedReserved: Quantity;
}

/** Вход планирования, разложенный по ключам. */
interface PlanContext {
  readonly input: AccountStateMatchInput;
  readonly local: AccountStateMatchInput['local'];
  readonly comparison: AccountStateComparison;
  readonly currency: SupportedCurrency;
  readonly localOrders: ReadonlyMap<string, Order>;
  /** Состояние заявки на площадке: `openOrders` и ответы `getOrderState` */
  readonly venueOrders: ReadonlyMap<string, AuthoritativeOrderState>;
  readonly venueFills: ReadonlyMap<string, Fill>;
  /** Исполнения площадки со статусом сделки — свидетельства прогресса заявок */
  readonly venueFillStates: ReadonlyMap<string, VenueFillState>;
  readonly localFills: ReadonlyMap<string, AccountFillRecord>;
  /** Заявки, идентичность которых matcher назвал конфликтной (`CONFLICT`) */
  readonly conflictingOrders: ReadonlySet<string>;
  readonly scopeAssets: ReadonlyMap<string, ScopeAsset>;
  readonly collateralTotal?: CollateralTotalMismatch;
  readonly collateralReserved?: CollateralReservedMismatch;
  readonly assetQuantity: ReadonlyMap<string, AssetQuantityMismatch>;
  readonly assetReserved: ReadonlyMap<string, AssetReservedMismatch>;
  readonly orderMismatches: readonly OrderMismatch[];
  readonly fillMismatches: readonly FillMismatch[];
}

/**
 * Раскладывает вход и сравнение по ключам.
 *
 * @param input - Вход планирования (уже проверен matcher-ом)
 * @param comparison - Результат matcher-а
 * @returns Контекст
 *
 * @remarks
 * Вход уже прошёл проверки `matchAccountState` (дубликаты, scope, валюта,
 * принадлежность исполнений), поэтому здесь ничего не отвергается.
 */
function planContext(input: AccountStateMatchInput, comparison: AccountStateComparison): PlanContext {
  const venueOrders = new Map<string, AuthoritativeOrderState>();
  for (const order of [...input.venue.openOrders, ...(input.resolvedOrders ?? [])]) {
    venueOrders.set(String(order.orderId), order);
  }

  const scopeAssets = new Map<string, ScopeAsset>();
  for (const split of comparison.expected.assets) {
    const instrumentId = assetIdToInstrumentId(split.asset);
    if (instrumentId === undefined) continue; // matcher уже отверг бы такой scope
    scopeAssets.set(assetIdToString(split.asset), {
      instrumentId,
      venueQuantity: split.quantity,
      expectedReserved: split.reserved,
    });
  }

  let collateralTotal: CollateralTotalMismatch | undefined;
  let collateralReserved: CollateralReservedMismatch | undefined;
  const assetQuantity = new Map<string, AssetQuantityMismatch>();
  const assetReserved = new Map<string, AssetReservedMismatch>();
  const orderMismatches: OrderMismatch[] = [];
  const fillMismatches: FillMismatch[] = [];
  for (const mismatch of comparison.mismatches) {
    switch (mismatch.subject) {
      case 'COLLATERAL_TOTAL':
        collateralTotal = mismatch;
        break;
      case 'COLLATERAL_RESERVED':
        collateralReserved = mismatch;
        break;
      case 'ASSET_QUANTITY':
        assetQuantity.set(assetIdToString(mismatch.asset), mismatch);
        break;
      case 'ASSET_RESERVED':
        assetReserved.set(assetIdToString(mismatch.asset), mismatch);
        break;
      case 'ORDER':
        orderMismatches.push(mismatch);
        break;
      case 'FILL':
        fillMismatches.push(mismatch);
        break;
    }
  }

  return {
    input,
    local: input.local,
    comparison,
    currency: input.local.portfolio.balance.currency(),
    localOrders: new Map(input.local.orders.map((record) => [String(record.order.id), record.order])),
    venueOrders,
    venueFills: new Map(input.venue.recentFills.map(({ fill }) => [String(fill.id), fill])),
    venueFillStates: new Map(
      input.venue.recentFills.map(({ fill, metadata }) => [String(fill.id), { fill, tradeStatus: metadata.tradeStatus }]),
    ),
    localFills: new Map(input.local.fills.map((record) => [String(record.fill.id), record])),
    conflictingOrders: new Set(
      orderMismatches.filter((mismatch) => mismatch.classification === 'CONFLICT').map((mismatch) => String(mismatch.orderId)),
    ),
    scopeAssets,
    ...(collateralTotal === undefined ? {} : { collateralTotal }),
    ...(collateralReserved === undefined ? {} : { collateralReserved }),
    assetQuantity,
    assetReserved,
    orderMismatches,
    fillMismatches,
  };
}

// ────────────────────────────────────────────────────────────
// Решения по расхождениям
// ────────────────────────────────────────────────────────────

/**
 * Учёт решений: каждое расхождение либо исправлено, либо отложено — ровно
 * один раз; первое решение окончательно.
 */
class Decisions {
  private readonly _deferred = new Map<AccountMismatch, AccountCorrectionDeferral>();
  private readonly _resolved = new Set<AccountMismatch>();

  /** Решение по расхождению уже принято. */
  public isDecided(mismatch: AccountMismatch): boolean {
    return this._deferred.has(mismatch) || this._resolved.has(mismatch);
  }

  /** Отложить, если решения ещё нет. */
  public defer(mismatch: AccountMismatch, reason: AccountCorrectionDeferralReason, detail: string): void {
    if (!this.isDecided(mismatch)) this._deferred.set(mismatch, { mismatch, reason, detail });
  }

  /** Отметить исправленным, если решения ещё нет. */
  public resolve(mismatch: AccountMismatch): void {
    if (!this.isDecided(mismatch)) this._resolved.add(mismatch);
  }

  /**
   * Отложенные — в порядке сравнения.
   *
   * @param mismatches - Все расхождения сравнения
   * @returns Отложенные; расхождение без решения — `DEPENDS_ON_DEFERRED`
   */
  public deferrals(mismatches: readonly AccountMismatch[]): AccountCorrectionDeferral[] {
    const result: AccountCorrectionDeferral[] = [];
    for (const mismatch of mismatches) {
      if (this._resolved.has(mismatch)) continue;
      result.push(
        this._deferred.get(mismatch) ?? {
          mismatch,
          reason: 'DEPENDS_ON_DEFERRED',
          detail: 'the change it needs is deferred in this plan',
        },
      );
    }
    return result;
  }
}

// ────────────────────────────────────────────────────────────
// Черновик плана
// ────────────────────────────────────────────────────────────

/** Режим черновика. */
interface DraftMode {
  /**
   * Не трогать ни экономику, ни резервы: предыдущая попытка не собрала
   * портфель, и это — её причина.
   */
  readonly frozen?: string;
  /** Решение о необъяснённых величинах */
  readonly adoption: Adoption;
}

/** Собранный черновик. */
type Draft =
  | {
      readonly kind: 'DRAFT';
      readonly decisions: Decisions;
      readonly changed: boolean;
      readonly correction: AccountCorrection;
    }
  | { readonly kind: 'UNBUILDABLE'; readonly detail: string };

/**
 * Собирает черновик коррекции в заданном режиме.
 *
 * @param ctx - Контекст планирования
 * @param mode - Ограничения попытки
 * @returns Черновик, «не собирается» (резерв не поместился) либо отказ
 *   арифметики
 */
function draftPlan(ctx: PlanContext, mode: DraftMode): Result<Draft, AccountStateMatchError> {
  const decisions = new Decisions();
  const { adoption } = mode;
  for (const mismatch of ctx.comparison.mismatches) {
    if (mismatch.classification === 'CONFIRMED') continue;
    if (adoption.kind === 'ADMITTED' && isUnexplained(mismatch)) continue; // решит экономика
    const withheld = adoption.kind === 'WITHHELD' ? adoption.reasons.get(mismatch) : undefined;
    decisions.defer(
      mismatch,
      withheld?.reason ?? 'NOT_CONFIRMED',
      withheld?.detail ?? `matcher classified it ${mismatch.classification}`,
    );
  }
  for (const mismatch of ctx.fillMismatches) {
    if (mismatch.classification !== 'CONFIRMED' || baselineVerdict(mismatch) !== 'REFUSED') continue;
    decisions.defer(
      mismatch,
      'FILL_PRECEDES_BASELINE',
      `fill ${mismatch.fillId} is not later than the authoritative ${mismatch.precedesBaseline ?? ''} baseline ` +
        'and the venue does not prove its effect is missing from it',
    );
  }

  const released = releaseReservations(ctx.local.portfolio);
  if (!released.ok) return arithmetic(ctx, 'release reservations', released.error);

  // 1. Экономика исполнений — всё или ничего.
  const economics = mode.frozen === undefined
    ? planEconomics(ctx, released.value, adoption.kind === 'ADMITTED' ? adoption : undefined)
    : Ok<Economics>(blockedEconomics(ctx, 'CANDIDATE_DIVERGES', mode.frozen));
  if (!economics.ok) return economics;
  const applied = economics.value.kind === 'APPLIED' ? economics.value : undefined;
  if (economics.value.kind === 'BLOCKED') {
    const { reason, detail } = economics.value;
    for (const mismatch of economics.value.mismatches) decisions.defer(mismatch, reason, detail);
  }
  if (applied !== undefined) for (const mismatch of applied.mismatches) decisions.resolve(mismatch);

  const working = new Map(ctx.localOrders);
  for (const [key, order] of applied?.orders ?? new Map<string, Order>()) working.set(key, order);
  const portfolio = applied?.portfolio ?? released.value;

  // 2. Заявки: переходы без денег и кандидаты на импорт.
  const imports = planOrders(ctx, decisions, working);

  // 3. Резервы.
  const reserves = planReserves(ctx, decisions, { portfolio, working, imports, applied, frozen: mode.frozen });
  if (!reserves.ok) return reserves;
  const built = reserveTargets(portfolio, reserves.value);
  if (!built.ok) return Ok({ kind: 'UNBUILDABLE', detail: built.error });

  // 4. Записи без денег: APPLIED → CONFIRMED.
  const confirmed: Fill[] = [...(applied?.imported ?? [])];
  for (const mismatch of ctx.fillMismatches) {
    if (mismatch.kind !== 'VENUE_CONFIRMED' || decisions.isDecided(mismatch)) continue;
    const local = ctx.localFills.get(String(mismatch.fillId));
    if (local === undefined) continue;
    confirmed.push(local.fill);
    decisions.resolve(mismatch);
  }

  for (const order of reserves.value.acceptedImports) working.set(String(order.id), order);
  const orders = [...working.entries()]
    .filter(([key, order]) => ctx.localOrders.get(key) !== order)
    .sort(([left], [right]) => byString(left, right))
    .map(([, order]) => order);
  const fills = confirmed.sort((left, right) => byString(String(left.id), String(right.id)));
  const revertedFills = [...(applied?.reverted ?? [])]
    .sort((left, right) => byString(String(left.fill.id), String(right.fill.id)))
    .map((record) => ({ fill: record.fill, reason: VENUE_FAILED_REASON }));

  const portfolioChanged = !samePortfolioState(ctx.local.portfolio, built.value);
  const correction: AccountCorrection = {
    venueId: ctx.local.venueId,
    accountId: ctx.local.accountId,
    expectedAccountVersion: ctx.local.version,
    portfolio: portfolioChanged ? built.value : ctx.local.portfolio,
    orders,
    fills,
    revertedFills,
  };
  const changed = portfolioChanged || orders.length > 0 || fills.length > 0 || revertedFills.length > 0;
  return Ok({ kind: 'DRAFT', decisions, changed, correction });
}

// ────────────────────────────────────────────────────────────
// Экономика исполнений
// ────────────────────────────────────────────────────────────

/** Итог экономики исполнений. */
type Economics =
  | { readonly kind: 'NONE' }
  | {
      readonly kind: 'BLOCKED';
      readonly reason: AccountCorrectionDeferralReason;
      readonly detail: string;
      /** Расхождения пакета — откладываются вместе */
      readonly mismatches: readonly AccountMismatch[];
    }
  | {
      readonly kind: 'APPLIED';
      /** Портфель без резервов, с применёнными откатами и импортом */
      readonly portfolio: Portfolio;
      readonly imported: readonly Fill[];
      readonly reverted: readonly AccountFillRecord[];
      /** Локальные заявки, заполненные импортированными исполнениями */
      readonly orders: ReadonlyMap<string, Order>;
      /** Резерв локальных живых BUY, потреблённый их исполнениями */
      readonly collateralConsumed: Money;
      /** Резерв токенов локальных живых SELL, потреблённый их исполнениями */
      readonly tokensConsumed: ReadonlyMap<InstrumentId, Quantity>;
      /** Резерв живых BUY, возвращённый откатом их исполнений */
      readonly collateralRestored: Money;
      /** Резерв токенов живых SELL, возвращённый откатом их исполнений */
      readonly tokensRestored: ReadonlyMap<InstrumentId, Quantity>;
      /** Расхождения пакета — исправлены */
      readonly mismatches: readonly AccountMismatch[];
    };

/**
 * Что делать с исполнением относительно authoritative-границы.
 *
 * @remarks
 * ```text
 * ORDINARY        позже всех границ — обычный путь
 * PROVEN          раньше границы, но доказано, что в принятой величине его нет
 * MONEY_ABSORBED  принят был только collateral, и деньги исполнения уже в нём,
 *                 а токены — нет: их и лот меняет исполнение, деньги остаются
 * REFUSED         эффект может быть уже учтён — не трогать
 * ```
 */
type BaselineVerdict = 'ORDINARY' | 'PROVEN' | 'MONEY_ABSORBED' | 'REFUSED';

/**
 * Решение matcher-а об исполнении относительно authoritative-границы.
 *
 * @param mismatch - Расхождение `DISCOVERED` или `VENUE_FAILED`
 * @returns Решение
 *
 * @remarks
 * План его только читает: доказательство — в прогрессе заявок и в том, что
 * именно у площадки принимали, и всё это уже сопоставил matcher
 * (`baselineEffect`). «Сделка настоящая» само по себе не значит «её ещё не
 * посчитали», и точное совпадение разницы с её эффектом — тоже.
 *
 * @example
 * ```typescript
 * // локально 8 → принято 10 → дошла покупка 2, у площадки по-прежнему 10
 * baselineVerdict(mismatch); // 'REFUSED'
 * ```
 */
function baselineVerdict(mismatch: FillMismatch): BaselineVerdict {
  if (mismatch.precedesBaseline === undefined) return 'ORDINARY';
  if (mismatch.baselineEffect === undefined) return 'REFUSED';
  return mismatch.baselineEffect === 'MISSING' ? 'PROVEN' : 'MONEY_ABSORBED';
}

/** Импортируемое исполнение пакета. */
interface PackageImport {
  readonly mismatch: FillMismatch;
  readonly fill: Fill;
  readonly verdict: Exclude<BaselineVerdict, 'REFUSED'>;
}

/** Откатываемое исполнение пакета. */
interface PackageRevert {
  readonly mismatch: FillMismatch;
  readonly record: AccountFillRecord;
  readonly verdict: Exclude<BaselineVerdict, 'REFUSED'>;
}

/** Состав пакета экономики. */
interface EconomicsPackage {
  readonly imports: readonly PackageImport[];
  readonly reverts: readonly PackageRevert[];
  /** Все расхождения, которые пакет исправляет или откладывает вместе */
  readonly mismatches: readonly AccountMismatch[];
  /** Активы исполнений пакета, по строке актива */
  readonly assets: ReadonlySet<string>;
  /**
   * Заявки, прогресс которых площадка сняла без исполнений пакета, а matcher
   * это объяснил (`STATE_DIFFERS CONFIRMED`, площадка позади): например,
   * несостоявшееся исполнение внешней заявки. Денег пакет им не меняет —
   * только прогресс и резерв.
   */
  readonly settles: ReadonlySet<string>;
}

/**
 * Собирает состав пакета экономики.
 *
 * @param ctx - Контекст планирования
 * @returns Импорт, откаты и расхождения, которые от них зависят
 *
 * @remarks
 * В пакет входят: исполнения `DISCOVERED CONFIRMED` (импорт), `VENUE_FAILED`
 * (откат), подтверждённые разницы полного collateral и количества активов
 * этих исполнений, и подтверждённые расхождения заявок, которые пакет
 * приводит к площадке: локальных живых заявок импортируемых исполнений,
 * заявок, в прогрессе которых есть откатываемое, и заявок, прогресс которых площадка сняла
 * (`settles`).
 *
 * Исполнение раньше authoritative-границы входит, только если доказано, что в
 * принятой величине его нет ({@link baselineVerdict}).
 */
function economicsPackage(ctx: PlanContext): EconomicsPackage {
  const imports: PackageImport[] = [];
  const reverts: PackageRevert[] = [];
  for (const mismatch of ctx.fillMismatches) {
    if (mismatch.classification !== 'CONFIRMED') continue;
    const verdict = baselineVerdict(mismatch);
    if (verdict === 'REFUSED') continue; // отложено FILL_PRECEDES_BASELINE
    const key = String(mismatch.fillId);
    if (mismatch.kind === 'DISCOVERED') {
      const fill = ctx.venueFills.get(key);
      if (fill !== undefined) imports.push({ mismatch, fill, verdict });
    } else if (mismatch.kind === 'VENUE_FAILED') {
      const record = ctx.localFills.get(key);
      if (record !== undefined) reverts.push({ mismatch, record, verdict });
    }
  }

  const assets = new Set<string>([
    ...imports.map(({ fill }) => assetIdToString(fill.tokenId)),
    ...reverts.map(({ record }) => assetIdToString(record.fill.tokenId)),
  ]);
  // Заявка импорта — в пакете, только если она локально живая; заявка
  // отката — только если учла откатываемое в прогрессе: иначе пакет её не
  // трогает. Прогресс, снятый площадкой без исполнений пакета, — тоже пакет.
  // SELL вне scope сюда не входит: остаток растёт, а токенный резерв актива
  // вне scope план не выставляет (planReserves) — токены оказались бы
  // «свободны», хотя площадка держит их под заявку. BUY входит: резерв
  // collateral общий для аккаунта.
  const settles = new Set<string>();
  for (const mismatch of ctx.orderMismatches) {
    if (mismatch.kind !== 'STATE_DIFFERS' || mismatch.classification !== 'CONFIRMED') continue;
    const { venue, local } = mismatch;
    if (venue === undefined || local === undefined || !venue.filledSize.isLessThan(local.filledSize)) continue;
    if (local.side === 'SELL' && !ctx.scopeAssets.has(assetIdToString(local.asset))) continue;
    settles.add(String(mismatch.orderId));
  }
  const orderIds = new Set([
    ...imports
      .filter(({ fill }) => {
        const order = ctx.localOrders.get(String(fill.orderId));
        return order !== undefined && OPEN_ORDER_STATUSES.has(order.status);
      })
      .map(({ fill }) => String(fill.orderId)),
    ...reverts.filter(({ record }) => countsFill(ctx, record.fill)).map(({ record }) => String(record.fill.orderId)),
    ...settles,
  ]);
  const mismatches: AccountMismatch[] = [...imports.map(({ mismatch }) => mismatch), ...reverts.map(({ mismatch }) => mismatch)];
  if (ctx.collateralTotal?.classification === 'CONFIRMED') mismatches.push(ctx.collateralTotal);
  for (const key of assets) {
    const quantity = ctx.assetQuantity.get(key);
    if (quantity?.classification === 'CONFIRMED') mismatches.push(quantity);
  }
  for (const mismatch of ctx.orderMismatches) {
    if (mismatch.kind === 'STATE_DIFFERS' && mismatch.classification === 'CONFIRMED' && orderIds.has(String(mismatch.orderId))) {
      mismatches.push(mismatch);
    }
  }
  return { imports, reverts, mismatches, assets, settles };
}

/**
 * Пакет экономики, отложенный целиком.
 *
 * @param ctx - Контекст планирования
 * @param reason - Причина
 * @param detail - Пояснение
 * @returns `BLOCKED` со всеми расхождениями пакета либо `NONE`, если пакет пуст
 */
function blockedEconomics(ctx: PlanContext, reason: AccountCorrectionDeferralReason, detail: string): Economics {
  const pkg = economicsPackage(ctx);
  if (pkg.imports.length === 0 && pkg.reverts.length === 0 && pkg.settles.size === 0) return { kind: 'NONE' };
  return { kind: 'BLOCKED', reason, detail, mismatches: pkg.mismatches };
}

/**
 * Применяет экономику исполнений к портфелю без резервов и проверяет итог.
 *
 * @param ctx - Контекст планирования
 * @param released - Снимок портфеля со снятыми резервами
 * @param adoption - Принимаемые величины площадки, если они подтверждены
 * @returns Применённая экономика, отложенный пакет, `NONE` либо отказ арифметики
 *
 * @remarks
 * ### Допуск
 *
 * ```text
 * полный collateral       нет расхождения, CONFIRMED или принимается этим планом
 * актив каждого           в scope; количество — так же
 * исполнения
 * заявка исполнения      matcher не назвал её идентичность конфликтной
 *                         (IDENTITY_CONFLICT): такую заявку план не меняет и
 *                         её цене резерв не считает
 * исполнение локальной    состояние заявки на площадке известно (openOrders
 * живой заявки            или ответ getOrderState)
 * ```
 *
 * ### Применение
 *
 * ```text
 * откаты      в обратном порядке применения (appliedVersion записи, по
 *             убыванию): Portfolio.revertFill (позиция до исполнения — из
 *             записи; доказывается повтором). Две записи одной версии —
 *             порядок неизвестен → REVERT_NOT_PROVABLE; после записи по
 *             её активу применялось живое исполнение, которое пакет не
 *             откатывает, → REVERT_NOT_PROVABLE (см. {@link appliedAfter}:
 *             повтор не видит закрытия и нового открытия позиции)
 * импорт      по времени исполнения, одного момента — BUY раньше SELL,
 *             затем FillId; только поверх истории, которая не позже
 *             исполнения, и только если порядок внутри момента не меняет
 *             учёт (см. «FIFO» ниже):
 *             BUY  reserveForOrder(номинал) → applyFill(reservedNotional = номинал)
 *             SELL reserveTokens(size)      → applyFill
 * заявки      заявки пакета (локальные живые заявки импорта, заявки, в
 *             прогрессе которых есть откатываемое, и заявки, прогресс
 *             которых площадка сняла) получают filledSize площадки, если
 *             разницу объясняют их известные исполнения, и собираются
 *             повтором исполнений (см. {@link settleOrders}); резерв живой
 *             заявки меняется на разницу прогресса × цена (BUY) или на
 *             разницу в токенах (SELL)
 * ```
 *
 * Резерв «ровно под исполнение» — тот же нормальный путь `applyFill`, что у
 * живого контура: деньги и токены исполнения проходят через одну экономику
 * агрегата, а не через отдельную «бухгалтерию импорта». Итоговые резервы
 * выставляются потом целиком.
 *
 * Порядок откатов берётся из записи, а не из индекса массива `snapshot.fills`:
 * иначе перестановка тех же фактов меняла бы результат. Ни `FillId`, ни
 * время площадки этот порядок не задают — события могли быть получены и
 * применены не в порядке времени сделок.
 *
 * ### FIFO: импорт только в конец истории инструмента
 *
 * Импорт применяет исполнение к ТЕКУЩЕЙ позиции. Это верно, только если
 * после исполнения по этому инструменту ничего не применялось: иначе более
 * поздние продажи уже закрыли лоты по FIFO без него, и вставка «задним
 * числом» даёт тот же баланс и то же количество, но другие лоты,
 * себестоимость и realized PnL — проверка кандидата этого не видит.
 *
 * ```text
 * T1 BUY 10 @ 0.80   есть        история:  5 @ 0.20 + 10 @ 0.60 = 7.00, PnL +4.50
 * T2 BUY 10 @ 0.20   пропущено   импорт:  10 @ 0.20 +  5 @ 0.60 = 5.00, PnL +2.50
 * T3 BUY 10 @ 0.60   есть
 * T4 SELL 15 @ 0.90  есть
 * ```
 *
 * Поэтому импорт допускается, только если ни одна применённая запись того же
 * актива (кроме откатываемых этим пакетом и `REVERTED`) и ни одно изменение
 * текущей позиции (`Position.updatedAt`, — история без записей) не лежит в
 * истории после исполнения (правило сделок одного момента — в
 * {@link laterHistory}); иначе пакет откладывается `FIFO_NOT_PROVABLE`.
 * Повтора истории план не строит, поэтому и доказуемые частные случаи
 * (после пропущенной покупки были только покупки) пока откладываются.
 *
 * Порядок сделок ОДНОГО момента (время площадки — секунды) фактами не задан,
 * а свой порядок импорта (BUY раньше SELL, затем `FillId`) проверка кандидата
 * не опровергнет: деньги и количество от него не зависят. Поэтому момент с
 * импортом допускается, только если любой допустимый порядок даёт тот же
 * учёт ({@link momentOrderMatters}):
 *
 * ```text
 * $100; BUY 10 @ 0.80, BUY 10 @ 0.20, SELL 10 @ 0.90 в момент T
 * 0.80 раньше   $99, 10 токенов, PnL +1, остаток 10 @ 0.20
 * 0.20 раньше   $99, 10 токенов, PnL +7, остаток 10 @ 0.80
 * ```
 *
 * ### Принимаемые величины: остаток, а не вся разница
 *
 * Известные исполнения имеют приоритет: принимается только то, что осталось
 * после них. Порядок неизвестного изменения относительно сделок этого же
 * пакета фактами не задан, поэтому:
 *
 * ```text
 * количество, у актива есть импортная ПРОДАЖА   остаток принимается ДО неё: лоты,
 *                                               которые она закрыла бы, не доказать —
 *                                               её PnL неизвестен, а не «по FIFO»
 * количество, продаж нет                        после исполнений: лоты импортных
 *                                               покупок остаются известными
 * деньги                                        приход — до исполнений, уход — после:
 *                                               на итог порядок не влияет, а
 *                                               промежуточный баланс не уходит в минус
 * ```
 *
 * Граница ставится всему срезу, а не только изменившимся величинам
 * ({@link AdoptedResidual.afterFills}).
 *
 * ### Проверка кандидата
 *
 * ```text
 * total                       == collateralBalance площадки
 * количество актива пакета    == assetBalances площадки (с принятием — каждого
 *                                актива scope)
 * заполнение заявки пакета    == filledSize площадки; статус — тот же или
 *                                достижим cancel/expire
 * локальный резерв стороны    ≥ потреблённого исполнениями её заявок
 * ```
 *
 * Любое несовпадение — пакет откладывается целиком: частично применённая
 * экономика оставила бы общий collateral неподтверждённым.
 */
function planEconomics(
  ctx: PlanContext,
  released: Portfolio,
  adoption: Extract<Adoption, { kind: 'ADMITTED' }> | undefined,
): Result<Economics, AccountStateMatchError> {
  const pkg = economicsPackage(ctx);
  if (adoption === undefined && pkg.imports.length === 0 && pkg.reverts.length === 0 && pkg.settles.size === 0) {
    return Ok({ kind: 'NONE' });
  }
  const mismatches: readonly AccountMismatch[] = [...pkg.mismatches, ...(adoption?.mismatches ?? [])];
  const block = (reason: AccountCorrectionDeferralReason, detail: string): Result<Economics, AccountStateMatchError> =>
    Ok({ kind: 'BLOCKED', reason, detail, mismatches });
  const settled = (mismatch: CollateralTotalMismatch | AssetQuantityMismatch): boolean =>
    mismatch.classification === 'CONFIRMED' || (adoption !== undefined && isUnexplained(mismatch));

  // Допуск.
  const total = ctx.collateralTotal;
  if (total !== undefined && !settled(total)) {
    return block('COLLATERAL_NOT_CONFIRMED', `collateral total is ${total.classification}`);
  }
  for (const key of [...pkg.assets].sort()) {
    if (!ctx.scopeAssets.has(key)) return block('ASSET_NOT_CONFIRMED', `fill asset ${key} is outside scope`);
    const quantity = ctx.assetQuantity.get(key);
    if (quantity !== undefined && !settled(quantity)) {
      return block('ASSET_NOT_CONFIRMED', `quantity of ${key} is ${quantity.classification}`);
    }
  }
  for (const { fill } of pkg.imports) {
    const key = String(fill.orderId);
    // Класс заявки — решение matcher-а: конфликтную заявку не заполняем и её
    // локальной цене резерв не считаем.
    if (ctx.conflictingOrders.has(key)) {
      return block('ORDER_CONFLICT', `fill ${fill.id} belongs to order ${key} whose identity conflicts with the venue`);
    }
    const order = ctx.localOrders.get(key);
    if (order !== undefined && OPEN_ORDER_STATUSES.has(order.status) && !ctx.venueOrders.has(key)) {
      return block('ORDER_STATE_UNKNOWN', `fill ${fill.id} belongs to live order ${order.id} the venue did not report`);
    }
  }

  // Откаты: в обратном порядке применения — так позиция каждого следующего
  // отката снова совпадает с той, что была сразу после его исполнения.
  // FillId — только чтобы текст отказа при равных версиях не зависел от входа.
  let portfolio = released;
  const reverts = [...pkg.reverts].sort(
    (left, right) =>
      right.record.appliedVersion - left.record.appliedVersion || byString(String(left.record.fill.id), String(right.record.fill.id)),
  );
  for (const [index, { record }] of reverts.entries()) {
    const previous = reverts[index - 1]?.record;
    if (previous !== undefined && previous.appliedVersion === record.appliedVersion) {
      return block(
        'REVERT_NOT_PROVABLE',
        `fills ${previous.fill.id} and ${record.fill.id} share applied version ${record.appliedVersion}: their application order is unknown`,
      );
    }
  }
  const reverting = new Set(reverts.map(({ record }) => String(record.fill.id)));
  for (const { record } of reverts) {
    const followed = appliedAfter(ctx, record, reverting);
    if (followed !== undefined) return block('REVERT_NOT_PROVABLE', followed);
  }
  for (const { record, verdict } of reverts) {
    const { fill, positionBefore } = record;
    const revert = (target: Portfolio, proof: ReturnType<typeof beyondBaseline>): Result<Portfolio, string> => {
      const result = target.revertFill(fill, positionBefore, proof);
      return result.ok ? result : Err(result.error.message);
    };
    const reverted = verdict === 'MONEY_ABSORBED'
      ? withMoneyAbsorbed(ctx, portfolio, fill, fill.getNetCashFlow().amount.value().negated(), revert)
      : revert(portfolio, beyondBaseline(verdict));
    if (!reverted.ok) return block('REVERT_NOT_PROVABLE', reverted.error);
    portfolio = reverted.value;
  }

  // Одного момента — сначала покупки: продажа берёт самые старые лоты, а лот
  // того же момента могла взять, только если покупка была раньше неё.
  const imports = [...pkg.imports].sort(
    (left, right) =>
      left.fill.timestamp.toNumber() - right.fill.timestamp.toNumber() ||
      sideRank(left.fill) - sideRank(right.fill) ||
      byString(String(left.fill.id), String(right.fill.id)),
  );

  // Остаток, который нельзя принять после продажи этого же пакета.
  const residual = adoption === undefined ? undefined : new AdoptedResidual(ctx, adoption, imports.map(({ fill }) => fill));
  const adoptedFirst = residual?.beforeFills(portfolio);
  if (adoptedFirst !== undefined) {
    if (!adoptedFirst.ok) return block(adoptedFirst.error.reason, adoptedFirst.error.detail);
    portfolio = adoptedFirst.value;
  }

  // Импорт: деньги и позиция. Заявки — ниже, целиком.
  const checkedMoments = new Set<string>();
  for (const { fill, verdict } of imports) {
    const preceded = laterHistory(ctx, portfolio, fill, reverting);
    if (preceded !== undefined) return block('FIFO_NOT_PROVABLE', preceded);
    // Момент проверяется один раз, перед первым его импортом: портфель ещё
    // без сделок этого момента, и количество до него выводится из записей.
    const moment = `${assetIdToString(fill.tokenId)}@${fill.timestamp.toNumber()}`;
    if (!checkedMoments.has(moment)) {
      checkedMoments.add(moment);
      const unordered = momentOrderMatters(ctx, portfolio, fill, imports, reverting, residual?.opened(fill) ?? false);
      if (unordered !== undefined) return block('FIFO_NOT_PROVABLE', unordered);
    }
    // Принятый до импорта остаток сдвинул границу за эти исполнения: их
    // эффекта в нём нет по построению, а итог сверит проверка кандидата.
    const proof = beyondBaseline(residual?.movesBaselineFirst === true ? 'PROVEN' : verdict);
    const applied = verdict === 'MONEY_ABSORBED'
      ? withMoneyAbsorbed(ctx, portfolio, fill, fill.getNetCashFlow().amount.value(), (target, proven) =>
          applyImportedFill(ctx, target, fill, proven),
        )
      : applyImportedFill(ctx, portfolio, fill, proof);
    if (!applied.ok) return block('DOMAIN_REJECTED', applied.error);
    portfolio = applied.value;
  }
  const adoptedLast = residual?.afterFills(portfolio);
  if (adoptedLast !== undefined) {
    if (!adoptedLast.ok) return block(adoptedLast.error.reason, adoptedLast.error.detail);
    portfolio = adoptedLast.value;
  }

  // Заявки пакета — к прогрессу площадки; резерв — на разницу прогресса.
  const progress = settleOrders(ctx, pkg, imports);
  if (!progress.ok) return block(progress.error.reason, progress.error.detail);
  const orders = new Map<string, Order>();
  let collateralConsumed = MoneyService.create(0, ctx.currency);
  if (!collateralConsumed.ok) return arithmetic(ctx, 'zero collateral', collateralConsumed.error);
  let collateralRestored = collateralConsumed;
  const tokensConsumed = new Map<InstrumentId, Quantity>();
  const tokensRestored = new Map<InstrumentId, Quantity>();
  for (const { key, before, order, change, venueLive } of progress.value) {
    orders.set(key, order);
    const grew = change.isPositive();
    if (grew ? !OPEN_ORDER_STATUSES.has(before.status) : !venueLive || change.isZero()) continue;
    const size = Quantity.of(change.abs());
    if (before.side === 'BUY') {
      const amount = buyReservation(ctx, before.price, size);
      if (!amount.ok) return amount;
      const target = grew ? collateralConsumed : collateralRestored;
      const sum = MoneyService.add(target.value, amount.value);
      if (!sum.ok) return arithmetic(ctx, `order ${key}: reservation change`, sum.error);
      if (grew) collateralConsumed = sum;
      else collateralRestored = sum;
    } else {
      const instrumentId = assetIdToInstrumentId(before.asset);
      if (instrumentId === undefined) return block('ASSET_NOT_CONFIRMED', `order ${key} asset has no instrument`);
      const target = grew ? tokensConsumed : tokensRestored;
      const sum = QuantityService.add(target.get(instrumentId) ?? Quantity.ZERO, size);
      if (!sum.ok) return arithmetic(ctx, `order ${key}: token reservation change`, sum.error);
      target.set(instrumentId, sum.value);
    }
  }

  // Проверка кандидата против площадки.
  const venueTotal = ctx.input.venue.collateralBalance;
  const candidateTotal = portfolio.balance.total();
  if (!candidateTotal.value().equals(venueTotal.value())) {
    return block(
      'CANDIDATE_DIVERGES',
      `collateral after fills is ${candidateTotal.value().toString()}, venue reports ${venueTotal.value().toString()}`,
    );
  }
  for (const key of [...(adoption === undefined ? pkg.assets : ctx.scopeAssets.keys())].sort()) {
    const scoped = ctx.scopeAssets.get(key);
    if (scoped === undefined) continue;
    const quantity = portfolio.getPosition(scoped.instrumentId)?.quantity ?? Quantity.ZERO;
    if (!quantity.equals(scoped.venueQuantity)) {
      return block(
        'CANDIDATE_DIVERGES',
        `quantity of ${key} after fills is ${quantity.value().toString()}, venue reports ${scoped.venueQuantity.value().toString()}`,
      );
    }
  }
  for (const [key, order] of [...orders.entries()].sort(([left], [right]) => byString(left, right))) {
    const venue = ctx.venueOrders.get(key);
    if (venue === undefined) continue;
    if (!order.filledSize.equals(venue.filledSize)) {
      return block(
        'ORDER_PROGRESS_UNEXPLAINED',
        `order ${key} filled ${order.filledSize.value().toString()} after confirmed fills, venue reports ${venue.filledSize.value().toString()}`,
      );
    }
    // Терминальная заявка, которую площадка зовёт другим терминальным
    // статусом, остаётся своей: перехода между ними нет, а их расхождение —
    // отдельное (matcher: NEEDS_FRESH_PASS) и деньги не держит.
    if (order.isTerminal && TERMINAL_STATUSES.has(venue.status)) continue;
    const moved = transitionTo(order, venue.status);
    if (!moved.ok) return block(moved.error.reason, `order ${key}: ${moved.error.detail}`);
    orders.set(key, moved.value);
  }
  const localReserved = ctx.local.portfolio.balance.reserved();
  if (collateralConsumed.value.value().greaterThan(localReserved.value())) {
    return block(
      'CANDIDATE_DIVERGES',
      `fills consume ${collateralConsumed.value.value().toString()} of BUY reservations, only ${localReserved.value().toString()} is reserved`,
    );
  }
  for (const [instrumentId, consumed] of tokensConsumed) {
    const reserved = ctx.local.portfolio.reservedTokens(instrumentId);
    if (consumed.isGreaterThan(reserved)) {
      return block(
        'CANDIDATE_DIVERGES',
        `fills consume ${consumed.value().toString()} reserved tokens of ${String(instrumentId)}, only ${reserved.value().toString()} is reserved`,
      );
    }
  }

  return Ok({
    kind: 'APPLIED',
    portfolio,
    imported: imports.map(({ fill }) => fill),
    reverted: reverts.map(({ record }) => record),
    orders,
    collateralConsumed: collateralConsumed.value,
    tokensConsumed,
    collateralRestored: collateralRestored.value,
    tokensRestored,
    mismatches,
  });
}

/** Отказ шага экономики с причиной. */
interface EconomicsRefusal {
  readonly reason: AccountCorrectionDeferralReason;
  readonly detail: string;
}

/**
 * Принимаемый остаток: что и когда относительно исполнений пакета.
 *
 * @remarks
 * Порядок объяснён в {@link planEconomics}. Остаток считается от портфеля
 * кандидата, поэтому эффект известных исполнений в него не входит и дважды не
 * учитывается.
 */
class AdoptedResidual {
  private readonly _quantities: readonly { readonly mismatch: AssetQuantityMismatch; readonly first: boolean }[];
  private _moneyDone: boolean;
  private _movesBaselineFirst = false;
  /** Активы, позицию которых открыл сам остаток */
  private readonly _opened = new Set<string>();

  /**
   * @param _ctx - Контекст планирования
   * @param _adoption - Принимаемые величины
   * @param _imports - Импортируемые исполнения пакета
   */
  constructor(
    private readonly _ctx: PlanContext,
    private readonly _adoption: Extract<Adoption, { kind: 'ADMITTED' }>,
    private readonly _imports: readonly Fill[],
  ) {
    const quantities: { mismatch: AssetQuantityMismatch; first: boolean }[] = [];
    for (const mismatch of _adoption.mismatches) {
      if (mismatch.subject !== 'ASSET_QUANTITY') continue;
      const key = assetIdToString(mismatch.asset);
      quantities.push({
        mismatch,
        first: _imports.some((fill) => fill.side === 'SELL' && assetIdToString(fill.tokenId) === key),
      });
    }
    this._quantities = quantities;
    this._moneyDone = !_adoption.mismatches.some(({ subject }) => subject === 'COLLATERAL_TOTAL');
  }

  /**
   * Позицию актива этого исполнения открыл сам остаток, а не прежняя история.
   *
   * @param fill - Исполнение пакета
   * @returns `true`, если до пакета позиции не было
   */
  public opened(fill: Fill): boolean {
    return this._opened.has(assetIdToString(fill.tokenId));
  }

  /** Граница сдвинута до импорта: исполнениям пакета нужно доказательство. */
  public get movesBaselineFirst(): boolean {
    return this._movesBaselineFirst;
  }

  /**
   * Принимает то, что должно быть учтено до исполнений.
   *
   * @param portfolio - Портфель после откатов
   * @returns Портфель либо отказ с причиной
   */
  public beforeFills(portfolio: Portfolio): Result<Portfolio, EconomicsRefusal> {
    let current = portfolio;
    for (const { mismatch, first } of this._quantities) {
      if (!first) continue;
      const key = assetIdToString(mismatch.asset);
      const before = this._imports
        .filter((fill) => assetIdToString(fill.tokenId) === key)
        .reduce((left, fill) => left.minus(fill.getSignedQuantity().amount.value()), mismatch.expected.value());
      if (before.isNegative()) {
        return Err({
          reason: 'FIFO_NOT_PROVABLE',
          detail:
            `an unexplained change of ${key} cannot precede every fill of the package: ` +
            'which inventory its sales closed cannot be proven',
        });
      }
      // Продажи пакета доказывают, что токены были уже тогда: позиция
      // открывается не позже первого исполнения.
      const heldSince = this._imports.find((fill) => assetIdToString(fill.tokenId) === key)?.timestamp;
      const instrumentId = this._ctx.scopeAssets.get(key)?.instrumentId;
      if (instrumentId !== undefined && current.getPosition(instrumentId) === undefined) this._opened.add(key);
      const adopted = this._adoptQuantity(current, mismatch.asset, Quantity.of(before), heldSince);
      if (!adopted.ok) return adopted;
      current = adopted.value;
      this._movesBaselineFirst = true;
    }

    if (this._moneyDone) return Ok(current);
    const total = current.balance.total().value();
    const effects = this._imports.reduce(
      (sum, fill) => sum.plus(fill.getNetCashFlow().amount.value()),
      total.minus(total),
    );
    const income = this._ctx.input.venue.collateralBalance.value().minus(total).minus(effects);
    if (!income.isPositive() || income.isZero()) return Ok(current);
    this._moneyDone = true;
    this._movesBaselineFirst = true;
    return this._adoptMoney(current, total.plus(income));
  }

  /**
   * Принимает остальное: величины площадки как они есть, и ставит границу всему
   * срезу.
   *
   * @param portfolio - Портфель после импорта
   * @returns Портфель либо отказ с причиной
   *
   * @remarks
   * Границу получают деньги и КАЖДЫЙ актив scope, в том числе совпавшие.
   * Необъяснённое изменение одной величины — признак, что в этом интервале мы
   * чего-то не видели, а совпадение другой могло сложиться из двух таких
   * операций:
   *
   * ```text
   * пропущены: покупка 2 UP за 1 и продажа 2 токенов рынка вне scope за 1
   * видно      UP +2, деньги те же → приняты токены UP
   * потом      доходит продажа: без границы денег она прибавила бы 1 к уже
   *            сверенной сумме — и баланс был бы неверен до следующей сверки
   * ```
   *
   * Совпавшая величина при этом НЕ меняется: берётся количество самого
   * кандидата, а не площадки, и расхождение, которое внесли бы сделки пакета,
   * по-прежнему поймает проверка кандидата.
   *
   * Исключение — актив, у которого есть учтённая сделка без ответа площадки: её
   * судьба не решена, а откат за границей инструмента невозможен.
   */
  public afterFills(portfolio: Portfolio): Result<Portfolio, EconomicsRefusal> {
    let current = portfolio;
    for (const { mismatch, first } of this._quantities) {
      if (first) continue;
      const adopted = this._adoptQuantity(current, mismatch.asset, mismatch.expected);
      if (!adopted.ok) return adopted;
      current = adopted.value;
    }

    const changed = new Set(this._quantities.map(({ mismatch }) => assetIdToString(mismatch.asset)));
    const undecided = new Set(unreportedFills(this._ctx.input).map(({ tokenId }) => assetIdToString(tokenId)));
    for (const asset of this._ctx.input.scope.assets) {
      const key = assetIdToString(asset);
      const instrumentId = assetIdToInstrumentId(asset);
      if (instrumentId === undefined || changed.has(key) || undecided.has(key)) continue;
      const matched = this._adoptQuantity(current, asset, current.getPosition(instrumentId)?.quantity ?? Quantity.ZERO);
      if (!matched.ok) return matched;
      current = matched.value;
    }
    return this._adoptMoney(
      current,
      this._moneyDone ? current.balance.total().value() : this._ctx.input.venue.collateralBalance.value(),
    );
  }

  /**
   * Принимает количество одного актива.
   *
   * @param portfolio - Портфель кандидата
   * @param asset - Актив
   * @param quantity - Принимаемое количество
   * @param soldAt - Первая сделка пакета по этому активу, если она доказывает,
   *   что токены были уже тогда
   * @returns Портфель либо `DOMAIN_REJECTED`
   *
   * @remarks
   * Идентификатор новой позиции выводится из инструмента и момента границы:
   * открывшего её факта нет, и подделывать его нельзя.
   *
   * Открыта она не границей, а первым наблюдением (или более ранней сделкой):
   * тогда токены уже были. Датировать её границей значило бы объявить историей
   * позиции момент, в который ничего не произошло, — и настоящая сделка между
   * наблюдением и границей не легла бы в неё как «слишком ранняя».
   */
  private _adoptQuantity(
    portfolio: Portfolio,
    asset: AssetQuantityMismatch['asset'],
    quantity: Quantity,
    soldAt?: Timestamp,
  ): Result<Portfolio, EconomicsRefusal> {
    const { observedAt, firstObservedAt } = this._adoption;
    const key = assetIdToString(asset);
    const positionId = asPositionId(`position:unattributed:${key}@${observedAt.toNumber()}`);
    if (positionId === undefined) return Err({ reason: 'DOMAIN_REJECTED', detail: `cannot derive a position id for ${key}` });
    const adopted = portfolio.adoptInstrumentQuantity({
      asset,
      quantity,
      observedAt,
      positionId,
      heldSince: soldAt?.isBefore(firstObservedAt) === true ? soldAt : firstObservedAt,
    });
    return adopted.ok ? adopted : Err({ reason: 'DOMAIN_REJECTED', detail: adopted.error.message });
  }

  /**
   * Принимает полный collateral.
   *
   * @param portfolio - Портфель кандидата
   * @param total - Принимаемая сумма
   * @returns Портфель либо `DOMAIN_REJECTED`
   */
  private _adoptMoney(portfolio: Portfolio, total: Amount): Result<Portfolio, EconomicsRefusal> {
    const money = MoneyService.create(total, this._ctx.currency);
    if (!money.ok) return Err({ reason: 'DOMAIN_REJECTED', detail: money.error.message });
    const adopted = portfolio.adoptCollateralTotal(money.value, this._adoption.observedAt);
    return adopted.ok ? adopted : Err({ reason: 'DOMAIN_REJECTED', detail: adopted.error.message });
  }
}

/**
 * Параметр доменной операции для исполнения раньше authoritative-границы.
 *
 * @param verdict - Решение {@link baselineVerdict}
 * @returns `beyondBaseline`, если доказано, что эффекта в принятой величине нет;
 *   пусто для обычного исполнения
 */
function beyondBaseline(verdict: BaselineVerdict): { readonly beyondBaseline?: BeyondBaselineProof } {
  return verdict === 'PROVEN' ? { beyondBaseline: 'PROVEN_BY_VENUE' } : {};
}

/**
 * Применяет или откатывает исполнение, деньги которого уже внутри принятого
 * collateral.
 *
 * @param ctx - Контекст планирования
 * @param portfolio - Портфель кандидата
 * @param fill - Сделка раньше границы collateral
 * @param effect - Как операция меняет деньги: `getNetCashFlow()` у импорта, со
 *   знаком минус — у отката
 * @param operation - Доменная операция; второй аргумент — доказательство для неё
 * @returns Портфель с новыми токенами и лотами и ПРЕЖНИМ collateral либо текст
 *   отказа
 *
 * @remarks
 * Так бывает, когда сделка прошла на рынке вне scope: её деньги сверка увидела
 * и приняла как необъяснённые, а токены — нет. Теперь сделка известна:
 *
 * ```text
 * токены, лот, цена   меняет она — выдумывать «неизвестный инвентарь» незачем
 * деньги              уже учтены; полный collateral до и после одинаков
 * граница collateral  не двигается: тот же принятый факт, того же момента
 * ```
 *
 * С откатом `FAILED` то же: возврат денег уже принят, и точный `revertFill`
 * сохраняет прежние лоты. Принятое вместо него количество их стёрло бы.
 *
 * Операции, которая деньги списывает, они возвращаются ДО неё (на счёте их уже
 * нет); полученное убирается после.
 */
function withMoneyAbsorbed(
  ctx: PlanContext,
  portfolio: Portfolio,
  fill: Fill,
  effect: Amount,
  operation: (target: Portfolio, proof: { readonly beyondBaseline: BeyondBaselineProof }) => Result<Portfolio, string>,
): Result<Portfolio, string> {
  const observedAt = portfolio.baseline.collateralObservedAt;
  if (observedAt === undefined) return Err(`fill ${fill.id}: collateral was never adopted`);
  const total = portfolio.balance.total();
  const adoptTotal = (target: Portfolio, amount: Amount): Result<Portfolio, string> => {
    const money = MoneyService.create(amount, ctx.currency);
    if (!money.ok) return Err(`fill ${fill.id}: ${money.error.message}`);
    const adopted = target.adoptCollateralTotal(money.value, observedAt);
    return adopted.ok ? adopted : Err(adopted.error.message);
  };

  const funded = effect.isNegative() ? adoptTotal(portfolio, total.value().minus(effect)) : Ok(portfolio);
  if (!funded.ok) return funded;
  const applied = operation(funded.value, { beyondBaseline: 'PROVEN_BY_VENUE' });
  return applied.ok ? adoptTotal(applied.value, total.value()) : applied;
}

/**
 * Применялось ли что-то по активу откатываемого исполнения ПОСЛЕ него.
 *
 * @param ctx - Контекст планирования
 * @param record - Откатываемая запись
 * @param reverting - `FillId` исполнений, которые этот пакет откатывает
 * @returns Пояснение, почему откат не доказать, либо `undefined`, если
 *   после записи по её активу живых исполнений не применялось
 * @throws Не бросает
 *
 * @remarks
 * `Portfolio.revertFill` доказывает откат повтором: исполнение, применённое
 * к «позиции до», обязано дать текущую позицию. Если исполнение закрыло
 * позицию, повтор сравнивает лишь «позиции нет» с «позиции нет» — и не видит
 * истории, которая открыла и снова закрыла позицию после него:
 *
 * ```text
 * BUY a 10 @ 0.5, SELL s 10 @ 0.9 (закрыла), BUY b 10 @ 0.2, SELL c 10 @ 0.8
 * площадка: s FAILED; без s — a, b, c: остаток 10 @ 0.2, PnL +3, $101
 * откат s повтором: восстановит 10 @ 0.5, PnL 0, $101 — деньги и
 *                   количество совпадут, себестоимость нет
 * ```
 *
 * Порядок применения знает запись (`appliedVersion`), поэтому откат
 * допускается, только если после откатываемой записи по тому же активу не
 * применялось ни одно живое исполнение (`APPLIED`/`CONFIRMED`; откатываемые
 * этим же пакетом и `REVERTED` не в счёт — их эффекта в позиции нет или
 * пакет снимает его раньше). Повтор `revertFill` остаётся второй проверкой:
 * он ловит изменения позиции без записи, пока позиция открыта. Изменение без
 * записи, после которого позиции нет, не видит ни одна из двух; без записи
 * позицию сейчас меняет только портфель инициализации (до всех исполнений)
 * и старый `AccountReconciler`, у которого нет рабочего источника.
 *
 * Из нескольких поздних записей в пояснение попадает самая ранняя по версии
 * (при равной версии — меньший `FillId`), чтобы текст не зависел от
 * порядка входа.
 *
 * @example
 * ```typescript
 * const followed = appliedAfter(ctx, record, reverting);
 * if (followed !== undefined) return block('REVERT_NOT_PROVABLE', followed);
 * ```
 */
function appliedAfter(ctx: PlanContext, record: AccountFillRecord, reverting: ReadonlySet<string>): string | undefined {
  const asset = assetIdToString(record.fill.tokenId);
  let first: AccountFillRecord | undefined;
  for (const other of ctx.local.fills) {
    if (other.status === 'REVERTED' || reverting.has(String(other.fill.id))) continue;
    if (assetIdToString(other.fill.tokenId) !== asset || other.appliedVersion <= record.appliedVersion) continue;
    const earlier =
      first === undefined ||
      other.appliedVersion < first.appliedVersion ||
      (other.appliedVersion === first.appliedVersion && byString(String(other.fill.id), String(first.fill.id)) < 0);
    if (earlier) first = other;
  }
  if (first === undefined) return undefined;
  return (
    `fill ${record.fill.id} (applied version ${record.appliedVersion}) cannot be reverted: fill ${first.fill.id} of ${asset} ` +
    `was applied after it (version ${first.appliedVersion}); the position history after it cannot be undone without replaying it`
  );
}

/**
 * Есть ли у инструмента исполнения уже применённая история позже него.
 *
 * @param ctx - Контекст планирования
 * @param portfolio - Портфель кандидата (после откатов и предыдущих импортов)
 * @param fill - Импортируемое исполнение
 * @param reverting - `FillId` исполнений, которые этот пакет откатывает
 * @returns Пояснение, почему FIFO после импорта не доказать, либо
 *   `undefined`, если исполнение ложится в конец истории инструмента
 * @throws Не бросает
 *
 * @remarks
 * Два источника истории:
 *
 * ```text
 * записи снимка      применённые (APPLIED/CONFIRMED) исполнения того же
 *                    актива, кроме откатываемых этим пакетом, позже
 *                    импортируемого (правило времени — ниже)
 * текущая позиция    Position.updatedAt строго позже — изменение, которого
 *                    нет в записях (портфель инициализации или прежней
 *                    коррекции)
 * ```
 *
 * ### Сделки одного момента
 *
 * Время площадки — секунды (`match_time`), и порядок сделок одного момента
 * фактами не задан. Здесь решается только, считать ли запись того же момента
 * историей ПОСЛЕ импорта:
 *
 * ```text
 * импорт   запись того же момента   позже?
 * BUY      SELL                     да: продажа могла закрыть лот этого
 *                                   момента, и какой именно — FIFO
 *                                   между лотами одного момента не скажет
 * BUY      BUY                      нет
 * SELL     любая                    нет
 * ```
 *
 * Меняет ли учёт порядок внутри момента (очередь лотов разной цены,
 * закрытие и новое открытие позиции) — отдельная проверка всего момента,
 * {@link momentOrderMatters}.
 *
 * Пример первой строки: локально A BUY 10 @ 0.5 и S SELL 5 @ 0.9 в момент T,
 * пропущен B BUY 10 @ 0.2 в тот же T. Импорт дал бы лоты 5 @ 0.5 + 10 @ 0.2,
 * а порядок B, A, S — 5 @ 0.2 + 10 @ 0.5; оба согласуются с фактами.
 *
 * Из нескольких поздних записей в пояснение попадает самая поздняя (при
 * равном времени — меньший `FillId`), чтобы текст не зависел от порядка входа.
 *
 * @example
 * ```typescript
 * const preceded = laterHistory(ctx, portfolio, fill, reverting);
 * if (preceded !== undefined) return block('FIFO_NOT_PROVABLE', preceded);
 * ```
 */
function laterHistory(ctx: PlanContext, portfolio: Portfolio, fill: Fill, reverting: ReadonlySet<string>): string | undefined {
  const asset = assetIdToString(fill.tokenId);
  let latest: AccountFillRecord | undefined;
  for (const record of ctx.local.fills) {
    if (record.status === 'REVERTED' || reverting.has(String(record.fill.id))) continue;
    if (assetIdToString(record.fill.tokenId) !== asset || !isLaterHistory(record.fill, fill)) continue;
    const later =
      latest === undefined ||
      record.fill.timestamp.isAfter(latest.fill.timestamp) ||
      (record.fill.timestamp.equals(latest.fill.timestamp) && byString(String(record.fill.id), String(latest.fill.id)) < 0);
    if (later) latest = record;
  }
  if (latest !== undefined) {
    return (
      `fill ${fill.id} at ${fill.timestamp.toISO()} precedes fill ${latest.fill.id} at ${latest.fill.timestamp.toISO()} ` +
      `already applied to ${asset}: FIFO lots after it cannot be proven without replaying history`
    );
  }

  const instrumentId = assetIdToInstrumentId(fill.tokenId);
  const position = instrumentId === undefined ? undefined : portfolio.getPosition(instrumentId);
  if (position !== undefined && position.updatedAt.isAfter(fill.timestamp)) {
    return (
      `fill ${fill.id} at ${fill.timestamp.toISO()} precedes the last change of position ${position.id} ` +
      `at ${position.updatedAt.toISO()}: FIFO lots after it cannot be proven without replaying history`
    );
  }
  return undefined;
}

/**
 * Лежит ли применённое исполнение в истории ПОСЛЕ импортируемого.
 *
 * @param applied - Уже применённое исполнение того же актива
 * @param imported - Импортируемое исполнение
 * @returns `true`, если `applied` строго позже либо это продажа того же
 *   момента, а импорт — покупка (см. {@link laterHistory})
 * @throws Не бросает
 *
 * @example
 * ```typescript
 * isLaterHistory(sellAtT, buyAtT);  // true — порядок одного момента меняет лоты
 * isLaterHistory(buyAtT, sellAtT);  // false
 * ```
 */
function isLaterHistory(applied: Fill, imported: Fill): boolean {
  if (applied.timestamp.isAfter(imported.timestamp)) return true;
  return applied.timestamp.equals(imported.timestamp) && imported.side === 'BUY' && applied.side === 'SELL';
}

/** Десятичное значение количества — то, что возвращает `Quantity.value()`. */
type Amount = ReturnType<Quantity['value']>;

/**
 * Предел различных сумм подмножеств одной стороны момента.
 *
 * @remarks
 * Перебор сумм экспоненциален по числу сделок с разными размерами. Сделок
 * одного момента одного инструмента на практике единицы; за пределом план не
 * перебирает дальше, а откладывает пакет — тем же `FIFO_NOT_PROVABLE`.
 */
const MAX_MOMENT_SUMS = 4096;

/**
 * Меняет ли неизвестный порядок сделок одного момента учёт инструмента.
 *
 * @param ctx - Контекст планирования
 * @param portfolio - Портфель кандидата перед первым импортом этого момента
 * @param fill - Первый импорт момента (актив и время задают момент)
 * @param imports - Все импорты пакета
 * @param reverting - `FillId` исполнений, которые этот пакет откатывает
 * @param openedByResidual - Позицию открыл принимаемый остаток этого же пакета
 * @returns Пояснение, почему порядок момента не доказать, либо `undefined`,
 *   если любой допустимый порядок даёт тот же учёт
 * @throws Не бросает
 *
 * @remarks
 * Время площадки — секунды (`match_time`), поэтому порядок сделок одного
 * момента фактами не задан. Импорт выбирает свой (BUY раньше SELL, затем
 * `FillId`), и проверка кандидата видит только деньги и количество.
 * Например, из $100 сделки BUY 10 @ 0.80, BUY 10 @ 0.20, SELL 10 @ 0.90 в
 * один момент дают $99 и 10 токенов при любом порядке, но realized PnL +1 и
 * остаток по 0.20 либо +7 и остаток по 0.80 — смотря по тому, чей `FillId`
 * меньше.
 *
 * Участники момента — импорты пакета и живые записи (`APPLIED`/`CONFIRMED`,
 * кроме откатываемых) того же актива в то же время. Порядок не важен, если
 * после момента позиции нет, ЛИБО выполнены оба остальных условия:
 *
 * ```text
 * после момента позиции нет    все лоты момента и до него закрыты при любом
 * (или продано больше, чем     порядке, а закрытая позиция удаляется;
 * было)                        перепродажу отвергнет сам домен
 * лоты одного момента          все покупки момента (если среди них есть
 * взаимозаменяемы              импорт) — одной цены и одной комиссии, а при
 *                              ненулевой комиссии и одного размера: какой
 *                              бы лот FIFO ни взял, цена входа та же, а
 *                              различаться может только деление
 *                              количества между лотами
 * позиция не закрывается       ни в каком порядке количество не доходит до
 * внутри момента               нуля, пока у момента остаются покупки
 * ```
 *
 * Размер при ненулевой комиссии: лот хранит комиссию целиком и после
 * частичного закрытия (`PositionLot.withQuantity`). Лоты 10 и 5 с комиссией
 * f каждый и продажа 7 оставляют [3 (f), 5 (f)] или [8 (f)] — от порядка
 * зависело бы, сколько комиссии хранит позиция.
 *
 * Без импортной покупки очередь лотов момента уже принята живым контуром —
 * в порядке получения событий. Это не время сделок, но и не выбор плана:
 * импортная продажа берёт тот же префикс этой очереди, где бы между
 * покупками ни стояла, — ровно то, что дал бы живой контур, получи он
 * продажу вовремя. Пересматривать уже принятую очередь без повтора истории
 * план не берётся. Покупки, импортированные прежней коррекцией, в очередь
 * попали только через эту же проверку.
 *
 * Изменение позиции в тот же момент без записи (`Position.updatedAt` равен
 * моменту, а живых записей момента нет — портфель инициализации или прежней
 * коррекции) — участник без факта: его не переставить, поэтому такой момент
 * откладывается сразу.
 *
 * Закрытие внутри момента: позиция до момента `Q`, покупки `B`, продажи `S`,
 * после момента `Q + ΣB − ΣS > 0`. В порядке «покупки B', затем продажи S'
 * (хотя бы одна)» количество проходит `Q + ΣB' − ΣS'` и остаётся
 * неотрицательным, поэтому равенство `Q + ΣB' = ΣS'` — допустимый порядок, в
 * котором позиция закрывается. B' при этом не все покупки (иначе
 * `ΣS' ≥ Q + ΣB > ΣS`), и оставшиеся открывают позицию заново: другой
 * идентификатор, начало, открытое количество, realized PnL. Порядок «все
 * покупки, затем продажи» её не закрывает: учёт зависит от порядка.
 *
 * ```text
 * позиция 10 @ 0.5; в момент T пропущены SELL 10 @ 0.9 и BUY 10 @ 0.2
 * BUY, SELL   позиция та же: PnL +4, открыто 20, остаток 10 @ 0.2
 * SELL, BUY   позиция закрыта (+4 ушли с ней), новая: PnL 0, открыто 10
 * ```
 *
 * Пояснение не зависит от порядка входа: участники упорядочены по `FillId`.
 *
 * @example
 * ```typescript
 * const unordered = momentOrderMatters(ctx, portfolio, fill, imports, reverting, false);
 * if (unordered !== undefined) return block('FIFO_NOT_PROVABLE', unordered);
 * ```
 */
function momentOrderMatters(
  ctx: PlanContext,
  portfolio: Portfolio,
  fill: Fill,
  imports: readonly { readonly fill: Fill }[],
  reverting: ReadonlySet<string>,
  openedByResidual: boolean,
): string | undefined {
  const asset = assetIdToString(fill.tokenId);
  const sameMoment = (other: Fill): boolean => assetIdToString(other.tokenId) === asset && other.timestamp.equals(fill.timestamp);
  const imported = imports.map((item) => item.fill).filter(sameMoment);
  const applied = ctx.local.fills
    .filter((record) => record.status !== 'REVERTED' && !reverting.has(String(record.fill.id)))
    .map((record) => record.fill)
    .filter(sameMoment);
  const members = [...applied, ...imported].sort((left, right) => byString(String(left.id), String(right.id)));
  const at = fill.timestamp.toISO();
  const instrumentId = assetIdToInstrumentId(fill.tokenId);
  const position = instrumentId === undefined ? undefined : portfolio.getPosition(instrumentId);
  // Позиция менялась в этот же момент, а записи момента нет (портфель
  // инициализации или прежней коррекции): участник без факта, которого не
  // переставить и не проверить. Позиция, открытая принимаемым остатком, —
  // не участник: остаток принят ДО всех исполнений пакета.
  if (!openedByResidual && position !== undefined && applied.length === 0 && position.updatedAt.equals(fill.timestamp)) {
    return (
      `fill ${fill.id} shares moment ${at} with an unrecorded change of position ${position.id}: ` +
      `the order of the moment is unknown`
    );
  }
  if (members.length < 2) return undefined;

  // Количество до момента: текущее без живых записей момента.
  const before = applied.reduce(
    (quantity, member) => (member.side === 'BUY' ? quantity.minus(member.size.value()) : quantity.plus(member.size.value())),
    (position?.quantity ?? Quantity.ZERO).value(),
  );
  const after = members.reduce(
    (quantity, member) => (member.side === 'BUY' ? quantity.plus(member.size.value()) : quantity.minus(member.size.value())),
    before,
  );
  // После момента позиции нет при любом порядке (закрытая удаляется), а
  // продажу сверх количества отвергнет сам домен — порядок тут не решает.
  if (after.lte(0)) return undefined;

  const buys = members.filter((member) => member.side === 'BUY');
  const first = buys[0];
  if (first !== undefined && imported.some((member) => member.side === 'BUY')) {
    const other = buys.find(
      (member) =>
        !member.price.equals(first.price) || !member.fee.equals(first.fee) || (!first.fee.isZero() && !member.size.equals(first.size)),
    );
    if (other !== undefined) {
      return (
        `fills ${first.id} and ${other.id} of ${asset} share moment ${at} with lots that are not interchangeable (price, fee, or size under a fee): ` +
        `the order of their FIFO lots is unknown`
      );
    }
  }

  const sells = members.filter((member) => member.side === 'SELL');
  if (buys.length === 0 || sells.length === 0) return undefined;
  const buySums = subsetSums(buys);
  const sellSums = subsetSums(sells);
  if (buySums === undefined || sellSums === undefined) {
    return `too many fills of ${asset} share moment ${at}: whether their order closes the position cannot be checked`;
  }
  for (const partial of buySums.values()) {
    const closing = sellSums.get(before.plus(partial).toString());
    if (closing !== undefined && !closing.isZero()) {
      return (
        `fills of ${asset} at moment ${at} close the position in one order and keep it open in another: ` +
        `the position history of the moment is unknown`
      );
    }
  }
  return undefined;
}

/**
 * Все различные суммы размеров подмножеств сделок (включая пустое).
 *
 * @param fills - Сделки одной стороны момента
 * @returns Суммы по десятичной строке либо `undefined`, если различных сумм
 *   больше {@link MAX_MOMENT_SUMS}
 * @throws Не бросает
 *
 * @remarks
 * Одинаковые размеры дают одинаковые суммы, поэтому множество растёт по
 * числу РАЗЛИЧНЫХ сумм, а не подмножеств. Ключ — `Decimal.toString()`:
 * значение без хвостовых нулей, одно на число.
 *
 * @example
 * ```typescript
 * subsetSums([buy10, buy5]); // суммы 0, 5, 10, 15
 * ```
 */
function subsetSums(fills: readonly Fill[]): ReadonlyMap<string, Amount> | undefined {
  const zero = Quantity.ZERO.value();
  let sums = new Map<string, Amount>([[zero.toString(), zero]]);
  for (const member of fills) {
    const next = new Map(sums);
    for (const sum of sums.values()) {
      const grown = sum.plus(member.size.value());
      next.set(grown.toString(), grown);
    }
    if (next.size > MAX_MOMENT_SUMS) return undefined;
    sums = next;
  }
  return sums;
}

/**
 * Применяет импортируемое исполнение нормальным путём агрегата.
 *
 * @param ctx - Контекст планирования
 * @param portfolio - Портфель кандидата
 * @param fill - Подтверждённое исполнение площадки
 * @param proof - Доказательство для исполнения раньше authoritative-границы
 * @returns Портфель после исполнения либо текст отказа домена
 *
 * @remarks
 * Позиция, которую открывает исполнение, получает идентификатор
 * `position:<FillId>`: локальный суррогатный ключ, которого площадка не
 * знает, выводится детерминированно из открывшего её факта, а не
 * придумывается. Если в моменте несколько покупок, открывшей считается
 * первая в порядке импорта (наименьший `FillId`): ключ не зависит от порядка
 * входа, а учёт не зависит от ключа вовсе.
 */
function applyImportedFill(
  ctx: PlanContext,
  portfolio: Portfolio,
  fill: Fill,
  proof: { readonly beyondBaseline?: BeyondBaselineProof },
): Result<Portfolio, string> {
  const instrumentId = assetIdToInstrumentId(fill.tokenId);
  if (instrumentId === undefined) return Err(`fill ${fill.id}: token has no instrument`);
  const positionId = portfolio.getPosition(instrumentId)?.id ?? asPositionId(`position:${String(fill.id)}`);
  if (positionId === undefined) return Err(`fill ${fill.id}: cannot derive a position id`);

  if (fill.side === 'BUY') {
    const notional = MoneyService.create(fill.getNotional().amount().value(), ctx.currency);
    if (!notional.ok) return Err(`fill ${fill.id}: ${notional.error.message}`);
    const reserved = portfolio.reserveForOrder(notional.value);
    if (!reserved.ok) return Err(`fill ${fill.id}: ${reserved.error.message}`);
    const applied = reserved.value.applyFill(fill, { positionId, reservedNotional: notional.value, ...proof });
    return applied.ok ? applied : Err(applied.error.message);
  }

  const reserved = portfolio.reserveTokens(instrumentId, fill.size);
  if (!reserved.ok) return Err(`fill ${fill.id}: ${reserved.error.message}`);
  const applied = reserved.value.applyFill(fill, { positionId, ...proof });
  return applied.ok ? applied : Err(applied.error.message);
}

/**
 * Заполняет локальную живую заявку её подтверждённым исполнением.
 *
 * @param order - Локальная заявка (`OPEN_ORDER_STATUSES`)
 * @param fill - Исполнение этой заявки
 * @returns Заявка после исполнения либо текст отказа домена
 *
 * @remarks
 * `PENDING`, у которой есть исполнение, площадка приняла: сначала
 * `accept()`, затем `Order.applyFill` — те же доменные переходы, что у
 * живого контура.
 */
function fillOrder(order: Order, fill: Fill): Result<Order, string> {
  let current = order;
  if (current.status === 'PENDING') {
    const accepted = current.accept();
    if (!accepted.ok) return Err(accepted.error.message);
    current = accepted.value;
  }
  const filled = current.applyFill(fillData(fill));
  return filled.ok ? filled : Err(filled.error.message);
}

/**
 * Данные исполнения в форме `Order.applyFill`.
 *
 * @param fill - Canonical исполнение
 * @returns `FillData` заявки
 * @throws Не бросает
 *
 * @example
 * ```typescript
 * order.applyFill(fillData(fill));
 * ```
 */
function fillData(fill: Fill): Parameters<Order['applyFill']>[0] {
  return { id: fill.id, orderId: fill.orderId, asset: fill.tokenId, side: fill.side, size: fill.size, price: fill.price };
}

/**
 * Полное состояние заявки — вход `Order.rehydrate`.
 *
 * @param order - Заявка
 * @returns Её состояние без изменений
 * @throws Не бросает
 *
 * @example
 * ```typescript
 * Order.rehydrate({ ...orderState(order), fill: rebuilt });
 * ```
 */
function orderState(order: Order): OrderState {
  return {
    id: order.id,
    asset: order.asset,
    side: order.side,
    price: order.price,
    size: order.size,
    status: order.status,
    timestamp: order.timestamp,
    fill: order.fill,
    ...(order.reason === undefined ? {} : { reason: order.reason }),
    ...(order.strategyId === undefined ? {} : { strategyId: order.strategyId }),
    ...(order.accountId === undefined ? {} : { accountId: order.accountId }),
  };
}

/**
 * Учла ли локальная заявка исполнения это исполнение в своём прогрессе.
 *
 * @param ctx - Контекст планирования
 * @param fill - Исполнение
 * @returns `true`, если заявка исполнения есть локально и её `fillIds`
 *   содержит его
 * @throws Не бросает
 *
 * @example
 * ```typescript
 * countsFill(ctx, record.fill); // true — o.fillIds содержит f
 * ```
 */
function countsFill(ctx: PlanContext, fill: Fill): boolean {
  const order = ctx.localOrders.get(String(fill.orderId));
  return order !== undefined && order.fillIds.some((fillId) => String(fillId) === String(fill.id));
}

/** Заявка пакета, приведённая к прогрессу площадки. */
interface SettledOrder {
  readonly key: string;
  /** Локальная заявка до пакета */
  readonly before: Order;
  /** Заявка после пакета */
  readonly order: Order;
  /** `filledSize` площадки минус локальный */
  readonly change: Amount;
  /** Площадка называет заявку живой (`OPEN` / `PARTIALLY_FILLED`) */
  readonly venueLive: boolean;
}

/**
 * Заявки пакета: приводит их прогресс к площадке, если известные исполнения
 * это объясняют.
 *
 * @param ctx - Контекст планирования
 * @param pkg - Пакет экономики
 * @param imports - Импорты пакета в порядке применения
 * @returns Заявки после пакета либо причина отложить пакет
 * @throws Не бросает
 *
 * @remarks
 * Заявка в пакете, если её касается пакет:
 *
 * ```text
 * импорт исполнения локальной живой заявки
 * откат исполнения, которое заявка учла (fillIds)
 * площадка сняла прогресс, и matcher это объяснил (STATE_DIFFERS CONFIRMED)
 * ```
 *
 * Прогресс НЕ складывается из шагов «прибавить импорт, вычесть откат»: так
 * он ломался, когда шаги пересекались — внешняя заявка пришла с прогрессом
 * площадки, а исполнение за ним подтвердилось позже (прибавлено дважды),
 * или площадка сняла долю несостоявшегося исполнения через проход после его
 * отката. Вместо этого заявка получает `filledSize` площадки, если разницу
 * объясняют её известные исполнения ({@link progressExplained}); от того,
 * какое из объяснений верно, итог не зависит. Иначе:
 *
 * ```text
 * заявка конфликтна (IDENTITY_CONFLICT)    ORDER_CONFLICT
 * площадка заявку не сообщила              ORDER_STATE_UNKNOWN (matcher
 *                                          попросит getOrderState)
 * разница не объяснена, есть откат         REVERT_NOT_PROVABLE
 * разница не объяснена, откатов нет        ORDER_PROGRESS_UNEXPLAINED
 * ```
 *
 * Заявка собирается заново {@link rebuildOrder}; резерв меняется на разницу
 * прогресса (см. вызывающий `planEconomics`).
 *
 * @example
 * ```typescript
 * const settled = settleOrders(ctx, pkg, imports);
 * if (!settled.ok) return block(settled.error.reason, settled.error.detail);
 * ```
 */
function settleOrders(
  ctx: PlanContext,
  pkg: EconomicsPackage,
  imports: readonly { readonly fill: Fill }[],
): Result<readonly SettledOrder[], { readonly reason: AccountCorrectionDeferralReason; readonly detail: string }> {
  const imported = new Map<string, Fill[]>();
  for (const { fill } of imports) {
    const key = String(fill.orderId);
    const order = ctx.localOrders.get(key);
    if (order === undefined || !OPEN_ORDER_STATUSES.has(order.status)) continue;
    imported.set(key, [...(imported.get(key) ?? []), fill]);
  }
  const reverted = new Map<string, string[]>();
  for (const { record } of pkg.reverts) {
    if (!countsFill(ctx, record.fill)) continue;
    const key = String(record.fill.orderId);
    reverted.set(key, [...(reverted.get(key) ?? []), String(record.fill.id)]);
  }

  const settled: SettledOrder[] = [];
  const keys = new Set([...imported.keys(), ...reverted.keys(), ...pkg.settles]);
  for (const key of [...keys].sort(byString)) {
    const before = ctx.localOrders.get(key);
    if (before === undefined) continue;
    const fills = imported.get(key) ?? [];
    const removed = [...(reverted.get(key) ?? [])].sort(byString);
    if (ctx.conflictingOrders.has(key)) {
      return Err({ reason: 'ORDER_CONFLICT', detail: `order ${key} changed by this package has an identity that conflicts with the venue` });
    }
    const venue = ctx.venueOrders.get(key);
    if (venue === undefined) {
      return Err({ reason: 'ORDER_STATE_UNKNOWN', detail: `order ${key} changed by this package was not reported by the venue` });
    }
    const evidence = orderProgressEvidence(before, ctx.localFills, ctx.venueFillStates.values());
    if (!progressExplained(before.filledSize, venue.filledSize, evidence)) {
      if (removed.length > 0) {
        return Err({
          reason: 'REVERT_NOT_PROVABLE',
          detail:
            `order ${key} filled ${before.filledSize.value().toString()}, venue reports ${venue.filledSize.value().toString()}: ` +
            `reverted fills ${removed.join(', ')} and its other known fills do not explain the difference`,
        });
      }
      const after = fills.reduce((sum, fill) => sum.plus(fill.size.value()), before.filledSize.value());
      const detail = after.equals(venue.filledSize.value())
        ? `order ${key}: venue reports ${after.toString()}, but its fills in flight or their number do not let the plan prove it`
        : `order ${key} filled ${after.toString()} after confirmed fills, venue reports ${venue.filledSize.value().toString()}`;
      return Err({ reason: 'ORDER_PROGRESS_UNEXPLAINED', detail });
    }
    const rebuilt = rebuildOrder(ctx, before, venue.filledSize, new Set(removed), fills);
    if (!rebuilt.ok) return Err({ reason: removed.length > 0 ? 'REVERT_NOT_PROVABLE' : 'DOMAIN_REJECTED', detail: rebuilt.error });
    settled.push({
      key,
      before,
      order: rebuilt.value,
      change: venue.filledSize.value().minus(before.filledSize.value()),
      venueLive: venue.status === 'OPEN' || venue.status === 'PARTIALLY_FILLED',
    });
  }
  return Ok(settled);
}

/**
 * Заявка с прогрессом площадки — повтором её исполнений.
 *
 * @param ctx - Контекст планирования
 * @param order - Локальная заявка
 * @param venueFilled - `filledSize` площадки
 * @param removed - `FillId` откатываемых исполнений
 * @param imported - Импортированные исполнения заявки в порядке применения
 * @returns Заявка после пакета либо текст отказа
 * @throws Не бросает
 *
 * @remarks
 * Прогресс, VWAP и статус не вычитаются, а собираются тем же шагом, что у
 * живого контура: заявка с прогрессом без записи (что площадка учла сверх
 * известных исполнений) и без исполнений, затем `Order.applyFill` оставшихся
 * исполнений по порядку `fillIds` и импортированных:
 *
 * ```text
 * без записи = filledSize площадки − Σ оставшихся − Σ импортированных  (≥ 0)
 * ```
 *
 * VWAP известен, только если прогресса без записи нет. Отменённая, истёкшая
 * или отвергнутая заявка сохраняет статус и причину; `FILLED` получает статус
 * по новому прогрессу, а к статусу площадки её ведёт проверка кандидата.
 *
 * Если у какого-то `fillId` записи нет, разделить прогресс нельзя: откат
 * отказывает, а импорт прибавляется прежним `Order.applyFill`, и
 * несовпадение с площадкой ловит проверка кандидата.
 *
 * @example
 * ```typescript
 * rebuildOrder(ctx, order, qty('0'), new Set(['f']), []); // OPEN, filled 0
 * ```
 */
function rebuildOrder(
  ctx: PlanContext,
  order: Order,
  venueFilled: Quantity,
  removed: ReadonlySet<string>,
  imported: readonly Fill[],
): Result<Order, string> {
  if (unattributedProgress(order, ctx.localFills) === undefined) {
    if (removed.size > 0) return Err(`order ${order.id} counts a fill without a local record: its progress cannot be rebuilt`);
    let current = order;
    for (const fill of imported) {
      const filled = fillOrder(current, fill);
      if (!filled.ok) return filled;
      current = filled.value;
    }
    return Ok(current);
  }

  const kept: Fill[] = [];
  for (const fillId of order.fillIds) {
    if (removed.has(String(fillId))) continue;
    const record = ctx.localFills.get(String(fillId));
    if (record === undefined) return Err(`order ${order.id} counts fill ${fillId} without a local record`);
    // Уже откаченное исполнение в fillIds — не живое: его прогресс, если
    // площадка его оставила, переходит в прогресс без записи.
    if (record.status !== 'REVERTED') kept.push(record.fill);
  }
  const replayed = [...kept, ...imported];
  const base = replayed.reduce((left, fill) => left.minus(fill.size.value()), venueFilled.value());
  if (base.isNegative()) {
    return Err(`order ${order.id}: venue progress ${venueFilled.value().toString()} is below its known fills`);
  }

  // Статус базы — по её прогрессу: весь прогресс без записи может оказаться
  // и полным (FILLED-заявка, все исполнения которой откачены, а площадка
  // прогресс оставила).
  let start: Result<Order, Error> = Err(new Error('no status fits'));
  for (const status of base.isZero() ? (['OPEN'] as const) : (['PARTIALLY_FILLED', 'FILLED'] as const)) {
    start = Order.rehydrate({
      id: order.id,
      asset: order.asset,
      side: order.side,
      price: order.price,
      size: order.size,
      status,
      timestamp: order.timestamp,
      fill: { filledSize: Quantity.of(base), averagePrice: undefined, fillIds: [] },
      ...(order.strategyId === undefined ? {} : { strategyId: order.strategyId }),
      ...(order.accountId === undefined ? {} : { accountId: order.accountId }),
    });
    if (start.ok) break;
  }
  if (!start.ok) return Err(`order ${order.id}: ${start.error.message}`);
  let current = start.value;
  for (const fill of replayed) {
    const next = current.applyFill(fillData(fill));
    if (!next.ok) return Err(`order ${order.id}: ${next.error.message}`);
    current = next.value;
  }
  if (order.status !== 'CANCELED' && order.status !== 'EXPIRED' && order.status !== 'REJECTED') return Ok(current);
  const terminal = Order.rehydrate({ ...orderState(order), fill: current.fill });
  return terminal.ok ? terminal : Err(`order ${order.id}: ${terminal.error.message}`);
}

// ────────────────────────────────────────────────────────────
// Заявки
// ────────────────────────────────────────────────────────────

/** Кандидат на импорт внешней живой заявки. */
interface OrderImport {
  readonly mismatch: OrderMismatch;
  readonly order: Order;
}

/**
 * Решает заявки, не заполненные экономикой: импорт внешних и переходы
 * статуса без денег.
 *
 * @param ctx - Контекст планирования
 * @param decisions - Учёт решений
 * @param working - Заявки кандидата (меняются на месте)
 * @returns Кандидаты на импорт — их примут резервы
 *
 * @remarks
 * ```text
 * DISCOVERED       Order.rehydrate(факты площадки, timestamp = createdAt,
 *                  accountId аккаунта; strategyId, reason — нет; средняя
 *                  цена и fillIds прошлых исполнений — неизвестны)
 * STATE_DIFFERS    filledSize равен: accept / cancel / expire;
 *                  SELL актива вне scope с другим filledSize →
 *                  ASSET_OUT_OF_SCOPE (токенный резерв не проверить);
 *                  filledSize площадки больше без подтверждённых исполнений
 *                  → ORDER_PROGRESS_UNEXPLAINED
 * ```
 *
 * Переход в терминальный статус резерв заявки не снимает: снять его
 * разрешено только подтверждённому резерву стороны (см. {@link planReserves}).
 * До тех пор `available` занижен — ошибка в безопасную сторону.
 */
function planOrders(ctx: PlanContext, decisions: Decisions, working: Map<string, Order>): OrderImport[] {
  const imports: OrderImport[] = [];
  for (const mismatch of ctx.orderMismatches) {
    if (decisions.isDecided(mismatch) || mismatch.classification !== 'CONFIRMED') continue;
    const venue = mismatch.venue;
    if (venue === undefined) continue;
    const key = String(mismatch.orderId);

    if (mismatch.kind === 'DISCOVERED') {
      const imported = Order.rehydrate({
        id: venue.orderId,
        asset: venue.asset,
        side: venue.side,
        price: venue.price,
        size: venue.size,
        status: venue.status,
        timestamp: venue.createdAt,
        fill: { filledSize: venue.filledSize, averagePrice: undefined, fillIds: [] },
        accountId: ctx.local.accountId,
      });
      if (!imported.ok) decisions.defer(mismatch, 'DOMAIN_REJECTED', imported.error.message);
      else imports.push({ mismatch, order: imported.value });
      continue;
    }

    if (mismatch.kind !== 'STATE_DIFFERS') continue;
    const current = working.get(key);
    if (current === undefined) continue;
    if (!current.filledSize.equals(venue.filledSize) && current.side === 'SELL' && !ctx.scopeAssets.has(assetIdToString(current.asset))) {
      decisions.defer(
        mismatch,
        'ASSET_OUT_OF_SCOPE',
        `order ${key} sells asset ${assetIdToString(current.asset)} outside scope: its token reservation cannot be checked, so its progress is not changed`,
      );
      continue;
    }
    if (!current.filledSize.equals(venue.filledSize)) {
      decisions.defer(
        mismatch,
        'ORDER_PROGRESS_UNEXPLAINED',
        `venue filled ${venue.filledSize.value().toString()}, confirmed fills give ${current.filledSize.value().toString()}`,
      );
      continue;
    }
    const moved = transitionTo(current, venue.status);
    if (!moved.ok) {
      decisions.defer(mismatch, moved.error.reason, moved.error.detail);
      continue;
    }
    working.set(key, moved.value);
    decisions.resolve(mismatch);
  }
  return imports;
}

/**
 * Переводит заявку в статус площадки доменными переходами.
 *
 * @param order - Заявка с уже совпавшим `filledSize`
 * @param target - Статус площадки
 * @returns Заявка в этом статусе либо причина, почему перехода нет
 *
 * @remarks
 * ```text
 * PENDING → *          accept() — площадка знает заявку, значит приняла её
 * → CANCELED           cancel() без причины: причины площадка не сообщает
 * → EXPIRED            expire()
 * → REJECTED           нет: reject() требует причины, а она неизвестна
 * → OPEN/PARTIALLY/
 *   FILLED             только исполнениями, не переходом
 * ```
 */
function transitionTo(
  order: Order,
  target: AuthoritativeOrderStatus,
): Result<Order, { readonly reason: AccountCorrectionDeferralReason; readonly detail: string }> {
  if (order.status === target) return Ok(order);
  if (target === 'REJECTED') {
    return Err({ reason: 'ORDER_TRANSITION_UNSUPPORTED', detail: 'REJECTED needs a reason the venue does not report' });
  }
  let current = order;
  if (current.status === 'PENDING') {
    const accepted = current.accept();
    if (!accepted.ok) return Err({ reason: 'DOMAIN_REJECTED', detail: accepted.error.message });
    current = accepted.value;
    if (current.status === target) return Ok(current);
  }
  const moved = target === 'CANCELED' ? current.cancel() : target === 'EXPIRED' ? current.expire() : undefined;
  if (moved === undefined) {
    return Err({ reason: 'ORDER_TRANSITION_UNSUPPORTED', detail: `${current.status} → ${target} happens only through fills` });
  }
  return moved.ok ? Ok(moved.value) : Err({ reason: 'DOMAIN_REJECTED', detail: moved.error.message });
}

// ────────────────────────────────────────────────────────────
// Резервы
// ────────────────────────────────────────────────────────────

/** Итоговые резервы и принятые импорты заявок. */
interface ReserveTargets {
  readonly collateral: Money;
  readonly tokens: ReadonlyMap<InstrumentId, Quantity>;
  readonly acceptedImports: readonly Order[];
}

/** Что нужно резервам от остальных шагов. */
interface ReserveInputs {
  readonly portfolio: Portfolio;
  readonly working: ReadonlyMap<string, Order>;
  readonly imports: readonly OrderImport[];
  readonly applied: Extract<Economics, { kind: 'APPLIED' }> | undefined;
  readonly frozen: string | undefined;
}

/**
 * Решает резервы сторон и импорт внешних живых заявок.
 *
 * @param ctx - Контекст планирования
 * @param decisions - Учёт решений
 * @param inputs - Портфель кандидата, его заявки, кандидаты на импорт,
 *   экономика и режим
 * @returns Целевые резервы и принятые импорты либо отказ арифметики
 *
 * @remarks
 * ```text
 * сторона подтверждена  matcher: нет расхождения резерва или CONFIRMED,
 *                       и живые заявки кандидата этой стороны (с импортом)
 *                       == openOrders площадки (id, цена, объём, исполнено),
 *                       а для актива ещё и количество кандидата == площадке
 *   → резерв = выведенный из openOrders; импорт этой стороны принят
 * иначе
 *   → резерв = локальный − потреблённый исполнениями заявок (экономика);
 *     импорт этой стороны отложен RESERVE_NOT_CONFIRMED
 * ```
 *
 * SELL на активе вне scope не импортируется (`ASSET_OUT_OF_SCOPE`): его
 * токенный учёт этим проходом не проверен. Резерв инструментов вне scope не
 * меняется.
 */
function planReserves(
  ctx: PlanContext,
  decisions: Decisions,
  inputs: ReserveInputs,
): Result<ReserveTargets, AccountStateMatchError> {
  const { portfolio, working, imports, applied, frozen } = inputs;
  const accepted: Order[] = [];
  const live = [...working.values()].filter((order) => OPEN_ORDER_STATUSES.has(order.status));
  const venueLive = ctx.input.venue.openOrders;

  // Collateral: все BUY аккаунта, включая рынки вне scope.
  const buyImports = imports.filter(({ order }) => order.side === 'BUY');
  const reserved = ctx.collateralReserved;
  const collateralConfirmed =
    frozen === undefined &&
    (reserved === undefined || reserved.classification === 'CONFIRMED') &&
    sameLiveOrders(
      [...live.filter((order) => order.side === 'BUY'), ...buyImports.map(({ order }) => order)],
      venueLive.filter((order) => order.side === 'BUY'),
    );
  let collateral: Money;
  if (collateralConfirmed) {
    collateral = ctx.comparison.expected.collateral.reserved;
    for (const item of buyImports) {
      accepted.push(item.order);
      decisions.resolve(item.mismatch);
    }
    if (reserved !== undefined) decisions.resolve(reserved);
  } else {
    const local = ctx.local.portfolio.balance.reserved();
    const left = applied === undefined ? Ok(local) : MoneyService.subtract(local, applied.collateralConsumed);
    if (!left.ok) return arithmetic(ctx, 'collateral reservation left after fills', left.error);
    const back = applied === undefined ? left : MoneyService.add(left.value, applied.collateralRestored);
    if (!back.ok) return arithmetic(ctx, 'collateral reservation returned by reverts', back.error);
    collateral = back.value;
    const why = frozen ?? 'collateral reservation is not confirmed against the venue open orders';
    for (const item of buyImports) decisions.defer(item.mismatch, frozen === undefined ? 'RESERVE_NOT_CONFIRMED' : 'CANDIDATE_DIVERGES', why);
    if (reserved !== undefined) decisions.defer(reserved, frozen === undefined ? 'DEPENDS_ON_DEFERRED' : 'CANDIDATE_DIVERGES', why);
  }

  // Токены: по активу scope.
  const tokens = new Map<InstrumentId, Quantity>();
  for (const [instrumentId, balance] of ctx.local.portfolio.tokenBalances) {
    tokens.set(instrumentId, balance.reserved());
  }
  for (const [key, scoped] of ctx.scopeAssets) {
    const sellImports = imports.filter(({ order }) => order.side === 'SELL' && assetIdToString(order.asset) === key);
    const assetReserved = ctx.assetReserved.get(key);
    const quantity = portfolio.getPosition(scoped.instrumentId)?.quantity ?? Quantity.ZERO;
    const confirmed =
      frozen === undefined &&
      quantity.equals(scoped.venueQuantity) &&
      (assetReserved === undefined || assetReserved.classification === 'CONFIRMED') &&
      sameLiveOrders(
        [
          ...live.filter((order) => order.side === 'SELL' && assetIdToString(order.asset) === key),
          ...sellImports.map(({ order }) => order),
        ],
        venueLive.filter((order) => order.side === 'SELL' && assetIdToString(order.asset) === key),
      );
    if (confirmed) {
      tokens.set(scoped.instrumentId, scoped.expectedReserved);
      for (const item of sellImports) {
        accepted.push(item.order);
        decisions.resolve(item.mismatch);
      }
      if (assetReserved !== undefined) decisions.resolve(assetReserved);
      continue;
    }
    const local = ctx.local.portfolio.reservedTokens(scoped.instrumentId);
    const consumed = applied?.tokensConsumed.get(scoped.instrumentId);
    const left = consumed === undefined ? Ok(local) : QuantityService.subtract(local, consumed);
    if (!left.ok) return arithmetic(ctx, `reserved tokens of ${key} left after fills`, left.error);
    const restored = applied?.tokensRestored.get(scoped.instrumentId);
    const back = restored === undefined ? left : QuantityService.add(left.value, restored);
    if (!back.ok) return arithmetic(ctx, `reserved tokens of ${key} returned by reverts`, back.error);
    tokens.set(scoped.instrumentId, back.value);
    const why = frozen ?? `token reservation of ${key} is not confirmed against the venue`;
    for (const item of sellImports) decisions.defer(item.mismatch, frozen === undefined ? 'RESERVE_NOT_CONFIRMED' : 'CANDIDATE_DIVERGES', why);
    if (assetReserved !== undefined) decisions.defer(assetReserved, frozen === undefined ? 'DEPENDS_ON_DEFERRED' : 'CANDIDATE_DIVERGES', why);
  }

  for (const { mismatch, order } of imports) {
    if (order.side === 'SELL' && !ctx.scopeAssets.has(assetIdToString(order.asset))) {
      decisions.defer(mismatch, 'ASSET_OUT_OF_SCOPE', `asset ${assetIdToString(order.asset)} is outside scope; its token accounting is not verified`);
    }
  }

  return Ok({ collateral, tokens, acceptedImports: accepted });
}

/**
 * Совпадают ли живые заявки кандидата с живыми заявками площадки.
 *
 * @param candidate - Живые заявки кандидата одной стороны (и актива)
 * @param venue - `openOrders` площадки той же стороны (и актива)
 * @returns `true`, если наборы совпали по `OrderId`, цене, объёму и исполнению
 *
 * @remarks
 * Это и есть условие, при котором резерв, выведенный из `openOrders`,
 * описывает ЛОКАЛЬНЫЕ заявки: иначе резерв встал бы под заявки, которых
 * локально нет (или наоборот).
 */
function sameLiveOrders(candidate: readonly Order[], venue: readonly AuthoritativeOrderState[]): boolean {
  if (candidate.length !== venue.length) return false;
  const byId = new Map(venue.map((order) => [String(order.orderId), order]));
  return candidate.every((order) => {
    const facts = byId.get(String(order.id));
    return (
      facts !== undefined &&
      order.price.equals(facts.price) &&
      order.size.equals(facts.size) &&
      order.filledSize.equals(facts.filledSize)
    );
  });
}

/**
 * Выставляет целевые резервы на портфель без резервов.
 *
 * @param portfolio - Портфель кандидата со снятыми резервами
 * @param targets - Целевые резервы
 * @returns Портфель с резервами либо текст, почему резерв не поместился
 */
function reserveTargets(portfolio: Portfolio, targets: ReserveTargets): Result<Portfolio, string> {
  let current = portfolio;
  if (!targets.collateral.isZero()) {
    const reserved = current.reserveForOrder(targets.collateral);
    if (!reserved.ok) return Err(`collateral reservation ${targets.collateral.value().toString()}: ${reserved.error.message}`);
    current = reserved.value;
  }
  for (const [instrumentId, quantity] of [...targets.tokens.entries()].sort(([left], [right]) => byString(String(left), String(right)))) {
    if (quantity.isZero()) continue;
    const reserved = current.reserveTokens(instrumentId, quantity);
    if (!reserved.ok) return Err(`token reservation of ${String(instrumentId)}: ${reserved.error.message}`);
    current = reserved.value;
  }
  return Ok(current);
}

/**
 * Снимает все резервы: деньги и токены целиком в `available`.
 *
 * @param portfolio - Портфель снимка
 * @returns Портфель без резервов
 *
 * @remarks
 * Кандидат строится от «всё свободно», а итоговые резервы выставляются
 * одним шагом: так у экономики исполнений и у резервов нет порядка, от
 * которого зависел бы результат.
 */
function releaseReservations(portfolio: Portfolio): Result<Portfolio, Error> {
  let current = portfolio;
  if (!current.balance.reserved().isZero()) {
    const released = current.releaseReservation(current.balance.reserved());
    if (!released.ok) return released;
    current = released.value;
  }
  for (const [instrumentId, balance] of portfolio.tokenBalances) {
    if (balance.reserved().isZero()) continue;
    const released = current.releaseTokens(instrumentId, balance.reserved());
    if (!released.ok) return released;
    current = released.value;
  }
  return Ok(current);
}

// ────────────────────────────────────────────────────────────
// Помощники
// ────────────────────────────────────────────────────────────

/**
 * Резерв BUY под объём по цене заявки — та же формула, что у matcher-а.
 *
 * @param ctx - Контекст (валюта и текст отказа)
 * @param price - Лимитная цена заявки
 * @param size - Объём
 * @returns `size × price` в валюте collateral либо отказ арифметики
 */
function buyReservation(ctx: PlanContext, price: OutcomePrice, size: Quantity): Result<Money, AccountStateMatchError> {
  const unit = MoneyService.create(price.value(), ctx.currency);
  if (!unit.ok) return arithmetic(ctx, 'order price', unit.error);
  const reservation = MoneyService.multiply(unit.value, size.value());
  if (!reservation.ok) return arithmetic(ctx, 'BUY reservation', reservation.error);
  return Ok(reservation.value);
}

/**
 * Отказ арифметики value objects.
 *
 * @param ctx - Контекст (идентичность аккаунта)
 * @param what - Что считалось
 * @param error - Исходная ошибка
 * @returns `Err(AccountStateMatchError('ARITHMETIC_FAILED'))`
 */
function arithmetic(ctx: PlanContext, what: string, error: unknown): Result<never, AccountStateMatchError> {
  return Err(
    new AccountStateMatchError(
      'ARITHMETIC_FAILED',
      ctx.local.venueId,
      ctx.local.accountId,
      `${what}: ${error instanceof Error ? error.message : String(error)}`,
      error,
    ),
  );
}

/**
 * Порядок сторон внутри одного момента: покупка раньше продажи.
 *
 * @param fill - Исполнение
 * @returns `0` для BUY, `1` для SELL
 */
function sideRank(fill: Fill): number {
  return fill.side === 'BUY' ? 0 : 1;
}

/** Сравнение строк для канонического порядка. */
function byString(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
