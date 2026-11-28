/**
 * Детерминированное сравнение локального состояния аккаунта с authoritative
 * состоянием площадки.
 *
 * @remarks
 * ```text
 * AccountStateSnapshot (локально, зафиксирован ДО запросов к площадке)
 *            │
 *            ├── matchAccountState ── AuthoritativeAccountState (площадка)
 *            ▼
 * AccountStateComparison: совпадает / подтверждено / в полёте /
 *                         нужен getOrderState / нужен свежий проход / конфликт
 * ```
 *
 * Чистая синхронная функция: без сети, часов, событий и мутаций. Ни
 * `Portfolio`, ни `Order`, ни записи снимка она не меняет; результат —
 * диагностика для будущего `CorrectionPlan`, а не команда.
 *
 * ### Порядок снимка и чтений
 *
 * Снимок фиксируется синхронно ДО запросов к площадке
 * (`captureAccountSnapshot`), как версия у CAS. Тогда площадка может быть
 * только «впереди» снимка: событие после снимка видно площадке, но не
 * снимку. Классы ниже опираются на это: «площадка впереди» — `CONFIRMED`,
 * «локально впереди площадки» — подозрение (`NEEDS_FRESH_PASS` или
 * `CONFLICT`).
 */
import {
  OPEN_ORDER_STATUSES,
  type Order,
} from '@polymarket/order';
import type { AccountFillRecord, AccountStateSnapshot } from '@polymarket/account-state';
import { findFillFactDifference, type Fill, type TradeStatus } from '@polymarket/fill';
import {
  AssetIdHelpers,
  accountIdEquals,
  assetIdToInstrumentId,
  assetIdToString,
  type FillId,
  type InstrumentId,
  type OrderId,
  type SupportedCurrency,
} from '@polymarket/ids';
import { Err, Ok, type Result } from '@polymarket/result';
import {
  MoneyService,
  Quantity,
  QuantityService,
  SideService,
  SignedQuantity,
  SignedQuantityService,
  type Money,
} from '@polymarket/value-objects';
import type {
  AccountVenueStateScope,
  AuthoritativeAccountState,
  AuthoritativeOrderState,
  AuthoritativeOutcomeAssetId,
} from './AuthoritativeAccountState.js';
import type {
  AccountFillExplanation,
  AccountMismatch,
  AccountMismatchClass,
  AccountOrderFactField,
  AccountStateComparison,
  AssetQuantityMismatch,
  AssetReservedMismatch,
  CollateralReservedMismatch,
  CollateralTotalMismatch,
  ExpectedAssetSplit,
  ExpectedCollateralSplit,
  FillMismatch,
  OrderMismatch,
} from './accountStateComparison.js';
import { AccountStateMatchError, type AccountStateMatchErrorReason } from './errors.js';

/**
 * Вход matcher-а: один согласованный локальный снимок и один проход площадки.
 *
 * @remarks
 * - `local` — {@link AccountStateSnapshot}, зафиксированный ДО запросов к
 *   площадке; живой `AccountRuntimeStateView` сюда не передаётся: он меняется
 *   под ногами;
 * - `venue` и `scope` — ответ `IAccountVenueStateSource.getAccountState` и
 *   scope, с которым он запрошен;
 * - `resolvedOrders` — уже полученные ответы `getOrderState` для локально
 *   живых заявок, которых нет среди `openOrders`. Matcher сам ничего не
 *   запрашивает: без ответа такая заявка получает `NEEDS_ORDER_LOOKUP`;
 * - `collateralDecimals` — число знаков базовой единицы collateral площадки
 *   (pUSD — 6). По нему видно, выражается ли резерв BUY в единицах collateral
 *   точно; если нет — правило округления площадки неизвестно, и резерв
 *   `UNDETERMINED`, а не угаданное значение.
 */
export interface AccountStateMatchInput {
  /** Локальный снимок аккаунта */
  readonly local: AccountStateSnapshot;
  /** Authoritative состояние площадки за один проход */
  readonly venue: AuthoritativeAccountState;
  /** Scope, с которым запрошено состояние площадки */
  readonly scope: AccountVenueStateScope;
  /** Ответы `getOrderState` для локально живых заявок, которых нет среди открытых */
  readonly resolvedOrders?: readonly AuthoritativeOrderState[];
  /** Знаков в базовой единице collateral площадки (pUSD: 6) */
  readonly collateralDecimals: number;
}

/** Исход сравнения. */
export type AccountStateMatchResult = Result<AccountStateComparison, AccountStateMatchError>;

/**
 * Сравнивает локальный снимок аккаунта с состоянием площадки.
 *
 * @param input - Снимок, состояние площадки, scope, ответы getOrderState и точность collateral
 * @returns Сравнение либо отказ, если вход противоречит контракту
 * @throws Никогда — нарушения контракта возвращаются как `Err`
 *
 * @remarks
 * Алгоритм:
 * 1. Проверка входа (отказ, а не «разумное умолчание»): валюта collateral
 *    площадки = валюте портфеля; scope без дубликатов; `assetBalances` —
 *    ровно активы scope по одному разу; `openOrders` и `recentFills` без
 *    повторов; исполнения принадлежат аккаунту, рынкам scope и валюте
 *    collateral; ответы `getOrderState` — только для локально живых заявок,
 *    которых нет среди открытых.
 * 2. Заявки — по `OrderId`, а не по позиции в массиве (см. `compareOrder`).
 * 3. Исполнения из `recentFills` — по `FillId` (см. `compareFill`).
 *    Исполнение, которого нет в хвосте, расхождением не считается.
 * 4. Резерв collateral: `Σ (size − filledSize) × price` по живым BUY площадки
 *    всего аккаунта, без комиссии; против `Balance.reserved`.
 * 5. Полный collateral площадки против `Balance.total()`; разница
 *    объясняется исполнениями (см. `explainDifference`) либо требует свежего
 *    прохода.
 * 6. Каждый актив scope: количество против `Position.quantity`, резерв
 *    `Σ (size − filledSize)` по живым SELL против `TokenBalance.reserved`.
 *    SELL вне scope токенный учёт не трогает — актив попадает в
 *    `unverifiedAssets`.
 * 7. Расхождения сортируются канонически — результат не зависит от порядка
 *    входных массивов.
 *
 * @example
 * ```typescript
 * const snapshot = captureAccountSnapshot(view.getAccount(venueId, accountId)!);
 * const venue = await source.getAccountState(venueId, accountId, scope);
 * if (!venue.ok) return venue;
 * const comparison = matchAccountState({ local: snapshot, venue: venue.value, scope, collateralDecimals: 6 });
 * if (comparison.ok) comparison.value.ordersToLookUp; // → заявки для getOrderState
 * ```
 */
export function matchAccountState(input: AccountStateMatchInput): AccountStateMatchResult {
  const context = prepareContext(input);
  if (!context.ok) return context;
  const ctx = context.value;

  const orderMismatches = compareOrders(ctx);
  const fillMismatches = compareFills(ctx);

  const reserved = compareCollateralReserved(ctx, orderMismatches);
  if (!reserved.ok) return reserved;
  const total = compareCollateralTotal(ctx);
  if (!total.ok) return total;
  const assets = compareAssets(ctx, orderMismatches);
  if (!assets.ok) return assets;

  const mismatches: AccountMismatch[] = [
    ...(total.value.mismatch === undefined ? [] : [total.value.mismatch]),
    ...(reserved.value.mismatch === undefined ? [] : [reserved.value.mismatch]),
    ...assets.value.mismatches,
    ...orderMismatches,
    ...fillMismatches,
  ];

  const ordersToLookUp = orderMismatches
    .filter((mismatch) => mismatch.classification === 'NEEDS_ORDER_LOOKUP')
    .map((mismatch) => mismatch.orderId);

  return Ok({
    venueId: ctx.local.venueId,
    accountId: ctx.local.accountId,
    localVersion: ctx.local.version,
    matches: mismatches.length === 0,
    expected: {
      collateral: splitCollateral(ctx.venue.collateralBalance, reserved.value.expected),
      assets: assets.value.expected,
    },
    unverifiedAssets: unverifiedAssets(ctx),
    ordersToLookUp,
    mismatches,
  });
}

// ────────────────────────────────────────────────────────────
// Подготовка входа
// ────────────────────────────────────────────────────────────

/** Вход, проверенный и разложенный по ключам. */
interface MatchContext {
  readonly local: AccountStateSnapshot;
  readonly venue: AuthoritativeAccountState;
  readonly collateralDecimals: number;
  /** Активы scope по строке актива, в порядке ключей */
  readonly scopeAssets: ReadonlyMap<string, ScopeAsset>;
  /** Локальные заявки по строке `OrderId` */
  readonly localOrders: ReadonlyMap<string, Order>;
  /** Живые заявки площадки по строке `OrderId` */
  readonly venueOpenOrders: ReadonlyMap<string, AuthoritativeOrderState>;
  /** Ответы `getOrderState` по строке `OrderId` */
  readonly resolvedOrders: ReadonlyMap<string, AuthoritativeOrderState>;
  /** Локальные исполнения по строке `FillId` */
  readonly localFills: ReadonlyMap<string, AccountFillRecord>;
  /** Исполнения площадки по строке `FillId` */
  readonly venueFills: ReadonlyMap<string, VenueFill>;
}

/** Актив scope с его инструментом и балансом площадки. */
interface ScopeAsset {
  readonly asset: AuthoritativeOutcomeAssetId;
  readonly instrumentId: InstrumentId;
  readonly venueQuantity: Quantity;
}

/** Исполнение площадки с его статусом. */
interface VenueFill {
  readonly fill: Fill;
  readonly tradeStatus: TradeStatus;
}

/**
 * Проверяет вход и раскладывает его по ключам.
 *
 * @param input - Вход matcher-а
 * @returns Контекст сравнения либо отказ
 */
function prepareContext(input: AccountStateMatchInput): Result<MatchContext, AccountStateMatchError> {
  const { local, venue, scope } = input;
  const fail = (reason: AccountStateMatchErrorReason, detail: string) =>
    Err(new AccountStateMatchError(reason, local.venueId, local.accountId, detail));

  if (!Number.isInteger(input.collateralDecimals) || input.collateralDecimals < 0) {
    return fail('INVALID_COLLATERAL_DECIMALS', `collateral decimals must be a non-negative integer, got ${input.collateralDecimals}`);
  }

  const currency = local.portfolio.balance.currency();
  if (venue.collateralBalance.currency() !== currency) {
    return fail(
      'CURRENCY_MISMATCH',
      `venue collateral is in ${venue.collateralBalance.currency()}, portfolio balance is in ${currency}`,
    );
  }

  const scopeMarkets = new Set<string>();
  for (const marketId of scope.marketIds) {
    const key = String(marketId);
    if (scopeMarkets.has(key)) return fail('INVALID_SCOPE', `scope lists market ${key} twice`);
    scopeMarkets.add(key);
  }

  const balances = new Map<string, Quantity>();
  for (const balance of venue.assetBalances) {
    const key = assetIdToString(balance.asset);
    if (balances.has(key)) return fail('ASSET_BALANCE_DUPLICATE', `asset ${key} has two venue balances`);
    balances.set(key, balance.quantity);
  }

  const scopeAssets = new Map<string, ScopeAsset>();
  for (const asset of [...scope.assets].sort(byAssetKey)) {
    const key = assetIdToString(asset);
    if (scopeAssets.has(key)) return fail('INVALID_SCOPE', `scope lists asset ${key} twice`);
    const instrumentId = assetIdToInstrumentId(asset);
    if (instrumentId === undefined) return fail('INVALID_SCOPE', `scope asset ${key} does not resolve to an instrument`);
    const venueQuantity = balances.get(key);
    if (venueQuantity === undefined) return fail('ASSET_BALANCE_MISSING', `venue returned no balance for scope asset ${key}`);
    scopeAssets.set(key, { asset, instrumentId, venueQuantity });
  }
  for (const key of balances.keys()) {
    if (!scopeAssets.has(key)) return fail('ASSET_BALANCE_OUTSIDE_SCOPE', `venue returned a balance for asset ${key} outside scope`);
  }

  const venueOpenOrders = new Map<string, AuthoritativeOrderState>();
  for (const order of venue.openOrders) {
    const key = String(order.orderId);
    if (venueOpenOrders.has(key)) return fail('DUPLICATE_OPEN_ORDER', `venue listed open order ${key} twice`);
    venueOpenOrders.set(key, order);
  }

  const localOrders = new Map<string, Order>(local.orders.map((record) => [String(record.order.id), record.order]));

  const resolvedOrders = new Map<string, AuthoritativeOrderState>();
  for (const order of input.resolvedOrders ?? []) {
    const key = String(order.orderId);
    if (resolvedOrders.has(key)) return fail('INVALID_RESOLVED_ORDER', `order ${key} was resolved twice`);
    if (venueOpenOrders.has(key)) return fail('INVALID_RESOLVED_ORDER', `order ${key} is both open on the venue and resolved separately`);
    const localOrder = localOrders.get(key);
    if (localOrder === undefined || !OPEN_ORDER_STATUSES.has(localOrder.status)) {
      return fail('INVALID_RESOLVED_ORDER', `order ${key} is not a live local order missing from the venue open orders`);
    }
    resolvedOrders.set(key, order);
  }

  const localFills = new Map<string, AccountFillRecord>();
  for (const record of local.fills) {
    if (!settlesIn(record.fill, currency)) {
      return fail('CURRENCY_MISMATCH', `local fill ${record.fill.id} settles in ${assetIdToString(record.fill.settlementAssetId)}, collateral is ${currency}`);
    }
    localFills.set(String(record.fill.id), record);
  }

  const venueFills = new Map<string, VenueFill>();
  for (const { fill, metadata } of venue.recentFills) {
    const key = String(fill.id);
    if (venueFills.has(key)) return fail('DUPLICATE_VENUE_FILL', `venue listed fill ${key} twice`);
    if (fill.venueId !== local.venueId || !accountIdEquals(fill.accountId, local.accountId)) {
      return fail('FILL_ACCOUNT_MISMATCH', `venue fill ${key} belongs to another account`);
    }
    if (!scopeMarkets.has(String(fill.marketId))) {
      return fail('FILL_OUTSIDE_SCOPE', `venue fill ${key} is on market ${fill.marketId} outside scope`);
    }
    if (!settlesIn(fill, currency)) {
      return fail('CURRENCY_MISMATCH', `venue fill ${key} settles in ${assetIdToString(fill.settlementAssetId)}, collateral is ${currency}`);
    }
    venueFills.set(key, { fill, tradeStatus: metadata.tradeStatus });
  }

  return Ok({
    local,
    venue,
    collateralDecimals: input.collateralDecimals,
    scopeAssets,
    localOrders,
    venueOpenOrders,
    resolvedOrders,
    localFills,
    venueFills,
  });
}

// ────────────────────────────────────────────────────────────
// Заявки
// ────────────────────────────────────────────────────────────

/**
 * Сравнивает заявки по `OrderId`.
 *
 * @param ctx - Контекст сравнения
 * @returns Расхождения заявок в порядке строки `OrderId`
 *
 * @remarks
 * ```text
 * только на площадке (open)                 DISCOVERED           CONFIRMED
 * только локально, OPEN / PARTIALLY_FILLED  NOT_LIVE_ON_VENUE    NEEDS_ORDER_LOOKUP
 * только локально, PENDING                  PENDING_NOT_ON_VENUE NEEDS_ORDER_LOOKUP
 * только локально, терминальная             —                    (согласовано)
 * обе стороны                               compareOrder
 * ```
 *
 * Сторона площадки — запись `openOrders` либо переданный ответ
 * `getOrderState`.
 */
function compareOrders(ctx: MatchContext): OrderMismatch[] {
  const keys = new Set<string>([...ctx.localOrders.keys(), ...ctx.venueOpenOrders.keys()]);
  const mismatches: OrderMismatch[] = [];
  for (const key of [...keys].sort()) {
    const local = ctx.localOrders.get(key);
    const venue = ctx.venueOpenOrders.get(key) ?? ctx.resolvedOrders.get(key);

    if (local === undefined) {
      if (venue !== undefined) {
        mismatches.push({ subject: 'ORDER', orderId: venue.orderId, kind: 'DISCOVERED', classification: 'CONFIRMED', venue });
      }
      continue;
    }

    if (venue === undefined) {
      if (local.status === 'PENDING') {
        mismatches.push({ subject: 'ORDER', orderId: local.id, kind: 'PENDING_NOT_ON_VENUE', classification: 'NEEDS_ORDER_LOOKUP', local });
      } else if (OPEN_ORDER_STATUSES.has(local.status)) {
        mismatches.push({ subject: 'ORDER', orderId: local.id, kind: 'NOT_LIVE_ON_VENUE', classification: 'NEEDS_ORDER_LOOKUP', local });
      }
      continue;
    }

    const mismatch = compareOrder(local, venue);
    if (mismatch !== undefined) mismatches.push(mismatch);
  }
  return mismatches;
}

/**
 * Сравнивает одну заявку, известную обеим сторонам, по фактам площадки.
 *
 * @param local - Локальная заявка
 * @param venue - Её состояние на площадке
 * @returns Расхождение либо `undefined`
 *
 * @remarks
 * ```text
 * asset / side / price / size расходятся     IDENTITY_CONFLICT  CONFLICT
 * filledSize площадки МЕНЬШЕ локального      STATE_DIFFERS      NEEDS_FRESH_PASS
 * filledSize площадки больше                 STATE_DIFFERS      CONFIRMED
 * status расходится (PENDING против OPEN,    STATE_DIFFERS      CONFIRMED
 * OPEN против терминального ответа)
 * ```
 *
 * `size_matched` площадки растёт в момент матчинга, вместе с приватным
 * событием, а снимок зафиксирован до чтений — поэтому «площадка исполнила
 * больше» означает событие после снимка (или пропущенное), а «локально
 * исполнено больше» — противоречие авторитету, которое один проход не
 * разрешает. Локальные `strategyId`, `timestamp`, `reason` не сравниваются:
 * площадка их не знает.
 */
function compareOrder(local: Order, venue: AuthoritativeOrderState): OrderMismatch | undefined {
  const base = { subject: 'ORDER' as const, orderId: local.id, local, venue };
  const identity = findOrderFactDifference(local, venue);
  if (identity !== undefined) {
    return { ...base, kind: 'IDENTITY_CONFLICT', classification: 'CONFLICT', difference: identity };
  }
  if (!local.filledSize.equals(venue.filledSize)) {
    const difference = {
      field: 'filledSize' as const,
      left: local.filledSize.value().toString(),
      right: venue.filledSize.value().toString(),
    };
    const classification: AccountMismatchClass = venue.filledSize.isLessThan(local.filledSize) ? 'NEEDS_FRESH_PASS' : 'CONFIRMED';
    return { ...base, kind: 'STATE_DIFFERS', classification, difference };
  }
  if (local.status !== venue.status) {
    return {
      ...base,
      kind: 'STATE_DIFFERS',
      classification: 'CONFIRMED',
      difference: { field: 'status', left: local.status, right: venue.status },
    };
  }
  return undefined;
}

/**
 * Первое расхождение неизменяемых фактов заявки, которые знает площадка.
 *
 * @param local - Локальная заявка
 * @param venue - Состояние площадки
 * @returns Расхождение `asset` / `side` / `price` / `size` либо `undefined`
 *
 * @remarks
 * Canonical `findOrderIdentityDifference` здесь не подходит: он сравнивает и
 * `strategyId`, `timestamp`, `accountId` — поля, которых у площадки нет.
 * Каждое поле сравнивается своим canonical-равенством.
 */
function findOrderFactDifference(
  local: Order,
  venue: AuthoritativeOrderState,
): { readonly field: AccountOrderFactField; readonly left: string; readonly right: string } | undefined {
  if (!AssetIdHelpers.equals(local.asset, venue.asset)) {
    return { field: 'asset', left: assetIdToString(local.asset), right: assetIdToString(venue.asset) };
  }
  if (!SideService.equals(local.side, venue.side)) {
    return { field: 'side', left: local.side, right: venue.side };
  }
  if (!local.price.equals(venue.price)) {
    return { field: 'price', left: local.price.value().toString(), right: venue.price.value().toString() };
  }
  if (!local.size.equals(venue.size)) {
    return { field: 'size', left: local.size.value().toString(), right: venue.size.value().toString() };
  }
  return undefined;
}

// ────────────────────────────────────────────────────────────
// Исполнения
// ────────────────────────────────────────────────────────────

/**
 * Сравнивает исполнения `recentFills` с локальными записями по `FillId`.
 *
 * @param ctx - Контекст сравнения
 * @returns Расхождения исполнений в порядке строки `FillId`
 */
function compareFills(ctx: MatchContext): FillMismatch[] {
  const mismatches: FillMismatch[] = [];
  for (const key of [...ctx.venueFills.keys()].sort()) {
    const venue = ctx.venueFills.get(key);
    if (venue === undefined) continue;
    const mismatch = compareFill(ctx.localFills.get(key), venue);
    if (mismatch !== undefined) mismatches.push(mismatch);
  }
  return mismatches;
}

/**
 * Сравнивает одно исполнение площадки с локальной записью.
 *
 * @param local - Локальная запись (если есть)
 * @param venue - Исполнение площадки со статусом сделки
 * @returns Расхождение либо `undefined`
 *
 * @remarks
 * Две оси не смешиваются: `TradeStatus` — что говорит площадка,
 * `AccountFillStatus` — что сделал рантайм. «Сделка есть в ответе» не
 * означает `CONFIRMED`.
 *
 * ```text
 * локально нет      FAILED                    —  (эффекта нет нигде)
 *                   CONFIRMED                 DISCOVERED         CONFIRMED
 *                   MATCHED / MINED / RETRYING DISCOVERED        IN_FLIGHT
 * факты расходятся  любой                     FACT_CONFLICT      CONFLICT
 * APPLIED           CONFIRMED                 VENUE_CONFIRMED    CONFIRMED
 *                   FAILED                    VENUE_FAILED       CONFIRMED (откат)
 *                   MATCHED / MINED / RETRYING —  (ждёт финальности)
 * CONFIRMED         CONFIRMED                 —
 *                   любой другой              FINALITY_CONFLICT  CONFLICT
 * REVERTED          FAILED                    —
 *                   любой другой              FINALITY_CONFLICT  CONFLICT
 * ```
 */
function compareFill(local: AccountFillRecord | undefined, venue: VenueFill): FillMismatch | undefined {
  const { fill, tradeStatus } = venue;
  const base = { subject: 'FILL' as const, fillId: fill.id, tradeStatus };

  if (local === undefined) {
    if (tradeStatus === 'FAILED') return undefined;
    return { ...base, kind: 'DISCOVERED', classification: tradeStatus === 'CONFIRMED' ? 'CONFIRMED' : 'IN_FLIGHT' };
  }

  const withLocal = { ...base, localStatus: local.status };
  const difference = findFillFactDifference(local.fill, fill);
  if (difference !== undefined) {
    return { ...withLocal, kind: 'FACT_CONFLICT', classification: 'CONFLICT', difference };
  }

  switch (local.status) {
    case 'APPLIED':
      if (tradeStatus === 'CONFIRMED') return { ...withLocal, kind: 'VENUE_CONFIRMED', classification: 'CONFIRMED' };
      if (tradeStatus === 'FAILED') return { ...withLocal, kind: 'VENUE_FAILED', classification: 'CONFIRMED' };
      return undefined;
    case 'CONFIRMED':
      return tradeStatus === 'CONFIRMED' ? undefined : { ...withLocal, kind: 'FINALITY_CONFLICT', classification: 'CONFLICT' };
    case 'REVERTED':
      return tradeStatus === 'FAILED' ? undefined : { ...withLocal, kind: 'FINALITY_CONFLICT', classification: 'CONFLICT' };
  }
}

// ────────────────────────────────────────────────────────────
// Collateral
// ────────────────────────────────────────────────────────────

/** Итог сравнения резерва collateral. */
interface ReservedComparison {
  /** Резерв, выведенный из живых BUY площадки */
  readonly expected: Money;
  readonly mismatch?: CollateralReservedMismatch;
}

/**
 * Резерв collateral под живые BUY площадки против `Balance.reserved`.
 *
 * @param ctx - Контекст сравнения
 * @param orderMismatches - Уже найденные расхождения заявок
 * @returns Ожидаемый резерв и расхождение (если есть) либо отказ арифметики
 *
 * @remarks
 * ```text
 * reserved = Σ (size − filledSize) × price   по ВСЕМ живым BUY площадки,
 *                                            включая рынки вне scope; без комиссии
 * ```
 *
 * Классы при расхождении, по приоритету:
 *
 * ```text
 * есть локально живая BUY без ответа площадки        NEEDS_ORDER_LOOKUP
 * точный резерв какой-то BUY не выражается в          UNDETERMINED
 *   единицах collateral (правило округления неизвестно)
 * резерв больше полного collateral площадки           NEEDS_FRESH_PASS
 * иначе                                               CONFIRMED
 * ```
 */
function compareCollateralReserved(
  ctx: MatchContext,
  orderMismatches: readonly OrderMismatch[],
): Result<ReservedComparison, AccountStateMatchError> {
  const currency = ctx.local.portfolio.balance.currency();
  const amounts: Money[] = [];
  const ambiguous: OrderId[] = [];
  for (const order of liveVenueOrders(ctx)) {
    if (order.side !== 'BUY') continue;
    const reservation = buyReservation(ctx, order, currency);
    if (!reservation.ok) return reservation;
    if (reservation.value.value().decimalPlaces() > ctx.collateralDecimals) ambiguous.push(order.orderId);
    amounts.push(reservation.value);
  }
  const expected = sumMoney(ctx, amounts, currency);
  if (!expected.ok) return expected;

  const observed = ctx.local.portfolio.balance.reserved();
  if (sameMoney(expected.value, observed)) return Ok({ expected: expected.value });

  const unresolvedOrders = unresolvedLocalOrders(orderMismatches, 'BUY');
  const exceedsTotal = ctx.venue.collateralBalance.value().lessThan(expected.value.value());
  const classification: AccountMismatchClass =
    unresolvedOrders.length > 0
      ? 'NEEDS_ORDER_LOOKUP'
      : ambiguous.length > 0
        ? 'UNDETERMINED'
        : exceedsTotal
          ? 'NEEDS_FRESH_PASS'
          : 'CONFIRMED';
  return Ok({
    expected: expected.value,
    mismatch: {
      subject: 'COLLATERAL_RESERVED',
      classification,
      expected: expected.value,
      observed,
      unresolvedOrders,
      ambiguousOrders: [...ambiguous].sort(byString),
    },
  });
}

/**
 * Резерв одной живой BUY: `(size − filledSize) × price`.
 *
 * @param ctx - Контекст (для текста отказа)
 * @param order - Живая заявка площадки
 * @param currency - Валюта collateral
 * @returns Точный резерв без округления либо отказ арифметики
 */
function buyReservation(
  ctx: MatchContext,
  order: AuthoritativeOrderState,
  currency: SupportedCurrency,
): Result<Money, AccountStateMatchError> {
  const remaining = QuantityService.subtract(order.size, order.filledSize);
  if (!remaining.ok) return arithmetic(ctx, `order ${order.orderId}: remaining size`, remaining.error);
  const price = MoneyService.create(order.price.value(), currency);
  if (!price.ok) return arithmetic(ctx, `order ${order.orderId}: limit price`, price.error);
  const reservation = MoneyService.multiply(price.value, remaining.value.value());
  if (!reservation.ok) return arithmetic(ctx, `order ${order.orderId}: reservation`, reservation.error);
  return Ok(reservation.value);
}

/** Итог сравнения полного collateral. */
interface TotalComparison {
  readonly mismatch?: CollateralTotalMismatch;
}

/**
 * Полный collateral площадки против `Balance.total()`.
 *
 * @param ctx - Контекст сравнения
 * @returns Расхождение (если есть) либо отказ арифметики
 *
 * @remarks
 * Резервации к полному балансу не прибавляются: `collateralBalance` уже
 * включает деньги под открытыми BUY. Разница объясняется денежными эффектами
 * исполнений (`Fill.getNetCashFlow()` — номинал и комиссия тейкера) — см.
 * {@link explainDifference}.
 */
function compareCollateralTotal(ctx: MatchContext): Result<TotalComparison, AccountStateMatchError> {
  const expected = ctx.venue.collateralBalance;
  const observed = ctx.local.portfolio.balance.total();
  if (sameMoney(expected, observed)) return Ok({});

  const difference = signedDifference(ctx, expected, observed);
  if (!difference.ok) return difference;
  const explanation = explainDifference(ctx, difference.value, (fill) => fill.getNetCashFlow().amount);
  if (!explanation.ok) return explanation;

  return Ok({
    mismatch: {
      subject: 'COLLATERAL_TOTAL',
      classification: classifyExplained(explanation.value),
      expected,
      observed,
      ...(explanation.value === undefined ? {} : { explainedBy: explanation.value }),
    },
  });
}

/**
 * Разделение collateral, которое следует из площадки.
 *
 * @param total - Полный collateral площадки
 * @param reserved - Резерв под живые BUY площадки
 * @returns `total`, `reserved` и `available`, если резерв не больше баланса
 */
function splitCollateral(total: Money, reserved: Money): ExpectedCollateralSplit {
  const available = MoneyService.subtract(total, reserved);
  if (!available.ok || available.value.isNegative()) return { total, reserved };
  return { total, reserved, available: available.value };
}

// ────────────────────────────────────────────────────────────
// Активы scope
// ────────────────────────────────────────────────────────────

/** Итог сравнения активов scope. */
interface AssetsComparison {
  readonly expected: readonly ExpectedAssetSplit[];
  readonly mismatches: readonly (AssetQuantityMismatch | AssetReservedMismatch)[];
}

/**
 * Сравнивает каждый актив scope: количество и резерв под SELL.
 *
 * @param ctx - Контекст сравнения
 * @param orderMismatches - Уже найденные расхождения заявок
 * @returns Ожидаемые разделения и расхождения в порядке строки актива
 *
 * @remarks
 * ```text
 * venue quantity      ↔  Position.quantity (= TokenBalance.total по инварианту)
 * Σ SELL remaining    ↔  TokenBalance.reserved
 * ```
 *
 * Явный ноль площадки — нулевое владение: локальной позиции быть не должно.
 * Разницу количества объясняют только исполнения этого актива; без
 * объяснения — `NEEDS_FRESH_PASS` и `provenance: UNKNOWN`: текущий инвентарь
 * известен, а лоты и себестоимость из одной разницы не восстанавливаются.
 */
function compareAssets(
  ctx: MatchContext,
  orderMismatches: readonly OrderMismatch[],
): Result<AssetsComparison, AccountStateMatchError> {
  const expected: ExpectedAssetSplit[] = [];
  const mismatches: (AssetQuantityMismatch | AssetReservedMismatch)[] = [];
  for (const [key, scoped] of ctx.scopeAssets) {
    const { asset, instrumentId, venueQuantity } = scoped;
    const observedQuantity = ctx.local.portfolio.getPosition(instrumentId)?.quantity ?? Quantity.ZERO;
    const observedReserved = ctx.local.portfolio.tokenBalances.get(instrumentId)?.reserved() ?? Quantity.ZERO;

    const sells: Quantity[] = [];
    for (const order of liveVenueOrders(ctx)) {
      if (order.side !== 'SELL' || assetIdToString(order.asset) !== key) continue;
      const remaining = QuantityService.subtract(order.size, order.filledSize);
      if (!remaining.ok) return arithmetic(ctx, `order ${order.orderId}: remaining size`, remaining.error);
      sells.push(remaining.value);
    }
    const reserved = sumQuantity(ctx, sells);
    if (!reserved.ok) return reserved;

    const available = QuantityService.subtract(venueQuantity, reserved.value);
    expected.push({
      asset,
      quantity: venueQuantity,
      reserved: reserved.value,
      ...(available.ok && !reserved.value.isGreaterThan(venueQuantity) ? { available: available.value } : {}),
    });

    if (!venueQuantity.equals(observedQuantity)) {
      const difference = signedDifference(ctx, venueQuantity, observedQuantity);
      if (!difference.ok) return difference;
      const explanation = explainDifference(ctx, difference.value, (fill) =>
        assetIdToString(fill.tokenId) === key ? fill.getSignedQuantity().amount : undefined,
      );
      if (!explanation.ok) return explanation;
      mismatches.push({
        subject: 'ASSET_QUANTITY',
        asset,
        classification: classifyExplained(explanation.value),
        expected: venueQuantity,
        observed: observedQuantity,
        ...(explanation.value === undefined ? {} : { explainedBy: explanation.value }),
        provenance: explanation.value === undefined ? 'UNKNOWN' : 'EXPLAINED_BY_FILLS',
      });
    }

    if (!reserved.value.equals(observedReserved)) {
      const unresolvedOrders = unresolvedLocalOrders(orderMismatches, 'SELL', key);
      const classification: AccountMismatchClass =
        unresolvedOrders.length > 0
          ? 'NEEDS_ORDER_LOOKUP'
          : reserved.value.isGreaterThan(venueQuantity)
            ? 'NEEDS_FRESH_PASS'
            : 'CONFIRMED';
      mismatches.push({
        subject: 'ASSET_RESERVED',
        asset,
        classification,
        expected: reserved.value,
        observed: observedReserved,
        unresolvedOrders,
      });
    }
  }
  return Ok({ expected, mismatches });
}

/**
 * Активы живых SELL площадки вне scope.
 *
 * @param ctx - Контекст сравнения
 * @returns Активы без повторов, по строке актива
 *
 * @remarks
 * Баланса такого актива в состоянии нет, поэтому его токенный учёт этим
 * проходом не подтверждается и не меняется. Чтобы учесть его, вызывающий
 * расширяет scope.
 */
function unverifiedAssets(ctx: MatchContext): AuthoritativeOutcomeAssetId[] {
  const assets = new Map<string, AuthoritativeOutcomeAssetId>();
  for (const order of liveVenueOrders(ctx)) {
    const key = assetIdToString(order.asset);
    if (order.side === 'SELL' && !ctx.scopeAssets.has(key)) assets.set(key, order.asset);
  }
  return [...assets.entries()].sort(([left], [right]) => byString(left, right)).map(([, asset]) => asset);
}

// ────────────────────────────────────────────────────────────
// Объяснение разницы исполнениями
// ────────────────────────────────────────────────────────────

/**
 * Где эффект исполнения отражён на стороне площадки.
 *
 * @remarks
 * `REFLECTED` / `NOT_REFLECTED` — известно; остальные — неизвестно, и
 * перебираются как гипотезы:
 *
 * ```text
 * MATCHED / MINED / RETRYING   сделка нефинальна; меняет ли она уже баланс CLOB,
 *                              не документировано (MINED или CONFIRMED)
 * UNSEEN                       локально APPLIED, а в свежем хвосте площадки
 *                              сделки нет — отсутствие ничего не доказывает
 * ```
 */
type VenueReflection = 'REFLECTED' | 'NOT_REFLECTED' | UnknownReflection;

/** Неизвестное отражение — группа гипотезы. */
type UnknownReflection = 'MATCHED' | 'MINED' | 'RETRYING' | 'UNSEEN';

/** Порядок групп при переборе гипотез. */
const UNKNOWN_GROUPS: readonly UnknownReflection[] = ['MATCHED', 'MINED', 'RETRYING', 'UNSEEN'];

/** Куда попадает ненулевой вклад исполнения в объяснении. */
type ExplanationCategory = 'inFlight' | 'confirmed' | 'conflicting';

/** Вклад одного исполнения в разницу «площадка − локально». */
interface EffectTerm {
  readonly key: string;
  readonly fillId: FillId;
  /** Эффект, учтённый локально; `undefined` — локально не учтён */
  readonly local?: SignedQuantity;
  /** Эффект на стороне площадки, если она его отражает */
  readonly venue: SignedQuantity;
  readonly reflection: VenueReflection;
  readonly category: ExplanationCategory;
}

/**
 * Ищет исполнения, которые ТОЧНО объясняют разницу «площадка − локально».
 *
 * @param ctx - Контекст сравнения
 * @param difference - Наблюдаемая разница `venue − local`
 * @param effectOf - Эффект исполнения на сравниваемую величину; `undefined` — не влияет
 * @returns Объяснение, `undefined` (не найдено) либо отказ арифметики
 *
 * @remarks
 * Для каждого исполнения из объединения локальных записей и `recentFills`
 * (по `FillId` — эффект одного исполнения не учитывается дважды):
 *
 * ```text
 * учтено локально (l)   запись APPLIED или CONFIRMED
 * отражено площадкой (v) CONFIRMED → да; FAILED → нет;
 *                        MATCHED / MINED / RETRYING → неизвестно;
 *                        нет в хвосте: локально CONFIRMED → да,
 *                        APPLIED → неизвестно, иначе → нет
 * вклад                  v × эффект площадки − l × эффект локально
 * ```
 *
 * Неизвестные группы перебираются как гипотезы «группа отражена / нет» —
 * не больше 2⁴ вариантов, от «ничего не отражено» к большему. Первая
 * гипотеза, чья сумма вкладов РАВНА наблюдаемой разнице, — объяснение. Любая
 * разница на этот перебор не списывается: нет точного совпадения — нет
 * объяснения, и решать будет свежий проход.
 */
function explainDifference(
  ctx: MatchContext,
  difference: SignedQuantity,
  effectOf: (fill: Fill) => SignedQuantity | undefined,
): Result<AccountFillExplanation | undefined, AccountStateMatchError> {
  const terms = effectTerms(ctx, effectOf);
  const groups = UNKNOWN_GROUPS.filter((group) => terms.some((term) => term.reflection === group));

  for (let mask = 0; mask < 2 ** groups.length; mask += 1) {
    const reflected = new Set(groups.filter((_, index) => (mask & (1 << index)) !== 0));
    const contributions: { readonly term: EffectTerm; readonly amount: SignedQuantity }[] = [];
    for (const term of terms) {
      const amount = contribution(ctx, term, reflected);
      if (!amount.ok) return amount;
      if (!amount.value.isZero()) contributions.push({ term, amount: amount.value });
    }
    const total = sumSigned(ctx, contributions.map(({ amount }) => amount));
    if (!total.ok) return total;
    if (!total.value.equals(difference)) continue;

    const ids = (category: ExplanationCategory) =>
      contributions.filter(({ term }) => term.category === category).map(({ term }) => term.fillId);
    return Ok({ inFlight: ids('inFlight'), confirmed: ids('confirmed'), conflicting: ids('conflicting') });
  }
  return Ok(undefined);
}

/**
 * Вклады исполнений в сравниваемую величину, в порядке строки `FillId`.
 *
 * @param ctx - Контекст сравнения
 * @param effectOf - Эффект исполнения на величину
 * @returns Вклады исполнений, влияющих на величину хотя бы на одной стороне
 */
function effectTerms(ctx: MatchContext, effectOf: (fill: Fill) => SignedQuantity | undefined): EffectTerm[] {
  const keys = new Set<string>([...ctx.localFills.keys(), ...ctx.venueFills.keys()]);
  const terms: EffectTerm[] = [];
  for (const key of [...keys].sort()) {
    const local = ctx.localFills.get(key);
    const venue = ctx.venueFills.get(key);
    const counted = local !== undefined && (local.status === 'APPLIED' || local.status === 'CONFIRMED');
    const localEffect = counted ? effectOf(local.fill) : undefined;
    const venueEffect = venue !== undefined ? effectOf(venue.fill) : local !== undefined ? effectOf(local.fill) : undefined;
    if (localEffect === undefined && venueEffect === undefined) continue;

    const reflection = reflectionOf(local, venue);
    const conflicting = local !== undefined && venue !== undefined && findFillFactDifference(local.fill, venue.fill) !== undefined;
    const fillId = (venue?.fill ?? local?.fill)?.id;
    if (fillId === undefined) continue;

    terms.push({
      key,
      fillId,
      ...(localEffect === undefined ? {} : { local: localEffect }),
      venue: venueEffect ?? SignedQuantity.ZERO,
      reflection,
      category: categoryOf(local, venue, reflection, conflicting),
    });
  }
  return terms;
}

/**
 * Отражён ли эффект исполнения на стороне площадки.
 *
 * @param local - Локальная запись
 * @param venue - Исполнение площадки
 * @returns Известное отражение либо группа гипотезы
 */
function reflectionOf(local: AccountFillRecord | undefined, venue: VenueFill | undefined): VenueReflection {
  if (venue !== undefined) {
    if (venue.tradeStatus === 'CONFIRMED') return 'REFLECTED';
    if (venue.tradeStatus === 'FAILED') return 'NOT_REFLECTED';
    return venue.tradeStatus;
  }
  if (local?.status === 'CONFIRMED') return 'REFLECTED';
  if (local?.status === 'APPLIED') return 'UNSEEN';
  return 'NOT_REFLECTED';
}

/**
 * Категория ненулевого вклада исполнения.
 *
 * @param local - Локальная запись
 * @param venue - Исполнение площадки
 * @param reflection - Отражение на стороне площадки
 * @param conflicting - Расходятся ли факты при одном `FillId`
 * @returns Категория объяснения
 *
 * @remarks
 * ```text
 * факты расходятся                         conflicting
 * отражение неизвестно                     inFlight
 * CONFIRMED на площадке, локально REVERTED conflicting
 * FAILED на площадке, локально CONFIRMED   conflicting
 * иначе (CONFIRMED нет локально; FAILED    confirmed
 *   при локальном APPLIED)
 * ```
 */
function categoryOf(
  local: AccountFillRecord | undefined,
  venue: VenueFill | undefined,
  reflection: VenueReflection,
  conflicting: boolean,
): ExplanationCategory {
  if (conflicting) return 'conflicting';
  if (reflection !== 'REFLECTED' && reflection !== 'NOT_REFLECTED') return 'inFlight';
  if (venue?.tradeStatus === 'CONFIRMED' && local?.status === 'REVERTED') return 'conflicting';
  if (venue?.tradeStatus === 'FAILED' && local?.status === 'CONFIRMED') return 'conflicting';
  return 'confirmed';
}

/**
 * Вклад исполнения при данной гипотезе: `v × эффект площадки − l × эффект локально`.
 *
 * @param ctx - Контекст (для текста отказа)
 * @param term - Вклад исполнения
 * @param reflected - Группы, отражённые в этой гипотезе
 * @returns Знаковый вклад либо отказ арифметики
 */
function contribution(
  ctx: MatchContext,
  term: EffectTerm,
  reflected: ReadonlySet<UnknownReflection>,
): Result<SignedQuantity, AccountStateMatchError> {
  const isReflected =
    term.reflection === 'REFLECTED' || (term.reflection !== 'NOT_REFLECTED' && reflected.has(term.reflection));
  const venuePart = isReflected ? term.venue : SignedQuantity.ZERO;
  const result = SignedQuantityService.subtract(venuePart, term.local ?? SignedQuantity.ZERO);
  return result.ok ? Ok(result.value) : arithmetic(ctx, `fill ${term.key}: contribution`, result.error);
}

/**
 * Класс расхождения величины по найденному объяснению.
 *
 * @param explanation - Объяснение исполнениями либо `undefined`
 * @returns `NEEDS_FRESH_PASS` без объяснения; иначе худшая категория вклада
 *
 * @remarks
 * ```text
 * нет объяснения            NEEDS_FRESH_PASS   (неатомарный проход мог создать разницу)
 * есть conflicting          CONFLICT
 * есть confirmed            CONFIRMED          (исправляется на уровне исполнений)
 * только inFlight           IN_FLIGHT          (не исправлять)
 * ```
 */
function classifyExplained(explanation: AccountFillExplanation | undefined): AccountMismatchClass {
  if (explanation === undefined) return 'NEEDS_FRESH_PASS';
  if (explanation.conflicting.length > 0) return 'CONFLICT';
  if (explanation.confirmed.length > 0) return 'CONFIRMED';
  return 'IN_FLIGHT';
}

// ────────────────────────────────────────────────────────────
// Общие помощники
// ────────────────────────────────────────────────────────────

/**
 * Живые заявки площадки: `openOrders` плюс ответы `getOrderState` в живом статусе.
 *
 * @param ctx - Контекст сравнения
 * @returns Заявки в порядке строки `OrderId`
 */
function liveVenueOrders(ctx: MatchContext): AuthoritativeOrderState[] {
  const live = [
    ...ctx.venueOpenOrders.values(),
    ...[...ctx.resolvedOrders.values()].filter((order) => order.status === 'OPEN' || order.status === 'PARTIALLY_FILLED'),
  ];
  return live.sort((left, right) => byString(String(left.orderId), String(right.orderId)));
}

/**
 * Локально живые заявки без ответа площадки на нужной стороне.
 *
 * @param orderMismatches - Расхождения заявок
 * @param side - Сторона заявок
 * @param assetKey - Если задан — только заявки этого актива
 * @returns Идентификаторы в порядке строки
 */
function unresolvedLocalOrders(
  orderMismatches: readonly OrderMismatch[],
  side: 'BUY' | 'SELL',
  assetKey?: string,
): OrderId[] {
  return orderMismatches
    .filter((mismatch) => mismatch.classification === 'NEEDS_ORDER_LOOKUP' && mismatch.local?.side === side)
    .filter((mismatch) => assetKey === undefined || (mismatch.local !== undefined && assetIdToString(mismatch.local.asset) === assetKey))
    .map((mismatch) => mismatch.orderId);
}

/**
 * Рассчитывается ли исполнение в валюте collateral.
 *
 * @param fill - Исполнение
 * @param currency - Валюта collateral
 * @returns `true`, если актив расчёта — эта валюта
 */
function settlesIn(fill: Fill, currency: SupportedCurrency): boolean {
  const asset = fill.settlementAssetId;
  return asset.type === 'CURRENCY' && asset.currency === currency;
}

/** Равны ли две суммы одной валюты. */
function sameMoney(left: Money, right: Money): boolean {
  return left.currency() === right.currency() && left.value().equals(right.value());
}

/**
 * Сумма денег одной валюты.
 *
 * @param ctx - Контекст (для текста отказа)
 * @param amounts - Слагаемые
 * @param currency - Валюта суммы
 * @returns Сумма (ноль для пустого списка) либо отказ
 */
function sumMoney(
  ctx: MatchContext,
  amounts: readonly Money[],
  currency: SupportedCurrency,
): Result<Money, AccountStateMatchError> {
  const zero = MoneyService.create(0, currency);
  if (!zero.ok) return arithmetic(ctx, 'zero money', zero.error);
  let total = zero.value;
  for (const amount of amounts) {
    const next = MoneyService.add(total, amount);
    if (!next.ok) return arithmetic(ctx, 'money sum', next.error);
    total = next.value;
  }
  return Ok(total);
}

/**
 * Сумма количеств.
 *
 * @param ctx - Контекст (для текста отказа)
 * @param amounts - Слагаемые
 * @returns Сумма (ноль для пустого списка) либо отказ
 */
function sumQuantity(ctx: MatchContext, amounts: readonly Quantity[]): Result<Quantity, AccountStateMatchError> {
  let total = Quantity.ZERO;
  for (const amount of amounts) {
    const next = QuantityService.add(total, amount);
    if (!next.ok) return arithmetic(ctx, 'quantity sum', next.error);
    total = next.value;
  }
  return Ok(total);
}

/**
 * Сумма знаковых величин.
 *
 * @param ctx - Контекст (для текста отказа)
 * @param amounts - Слагаемые
 * @returns Сумма либо отказ
 */
function sumSigned(ctx: MatchContext, amounts: readonly SignedQuantity[]): Result<SignedQuantity, AccountStateMatchError> {
  let total = SignedQuantity.ZERO;
  for (const amount of amounts) {
    const next = SignedQuantityService.add(total, amount);
    if (!next.ok) return arithmetic(ctx, 'signed sum', next.error);
    total = next.value;
  }
  return Ok(total);
}

/**
 * Знаковая разница `venue − local` двух неотрицательных величин.
 *
 * @param ctx - Контекст (для текста отказа)
 * @param venue - Значение площадки
 * @param local - Локальное значение
 * @returns Разница либо отказ
 */
function signedDifference(
  ctx: MatchContext,
  venue: Money | Quantity,
  local: Money | Quantity,
): Result<SignedQuantity, AccountStateMatchError> {
  const left = SignedQuantityService.create(venue.value());
  if (!left.ok) return arithmetic(ctx, 'venue value', left.error);
  const right = SignedQuantityService.create(local.value());
  if (!right.ok) return arithmetic(ctx, 'local value', right.error);
  const difference = SignedQuantityService.subtract(left.value, right.value);
  return difference.ok ? Ok(difference.value) : arithmetic(ctx, 'difference', difference.error);
}

/**
 * Отказ арифметики value objects.
 *
 * @param ctx - Контекст сравнения
 * @param what - Что считалось
 * @param error - Исходная ошибка
 * @returns `Err(ARITHMETIC_FAILED)`
 */
function arithmetic(ctx: MatchContext, what: string, error: unknown): Result<never, AccountStateMatchError> {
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

/** Сравнение строк для канонического порядка. */
function byString(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Сравнение активов по canonical-строке. */
function byAssetKey(left: AuthoritativeOutcomeAssetId, right: AuthoritativeOutcomeAssetId): number {
  return byString(assetIdToString(left), assetIdToString(right));
}
