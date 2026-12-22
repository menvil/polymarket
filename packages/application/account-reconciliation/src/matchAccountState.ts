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
import type { AccountFillRecord, AccountFillStatus, AccountStateSnapshot } from '@polymarket/account-state';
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
import { fillPrecedesBaseline } from '@polymarket/portfolio';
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
  ReserveEvidence,
} from './accountStateComparison.js';
import { AccountStateMatchError, type AccountStateMatchErrorReason } from './errors.js';
import { orderProgressEvidence, progressExplained, type OrderProgressEvidence } from './orderProgress.js';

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
 *   живых заявок, которых нет среди `openOrders`, и для терминальных с
 *   исполнением `FAILED` (их откат меняет и прогресс заявки). Matcher сам
 *   ничего не запрашивает: без ответа живая заявка получает
 *   `NEEDS_ORDER_LOOKUP`; в `ordersToLookUp` попадают она и терминальная,
 *   исполнение которой ждёт отката.
 *   Ответ получен ПОСЛЕ прохода, поэтому он объясняет судьбу заявки
 *   (расхождение `ORDER`), но в резерв не входит и подтвердить резерв не
 *   может — для этого нужен свежий проход;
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
 * 4. Резерв collateral: `Σ (size − filledSize) × price` по живым BUY из
 *    `openOrders` прохода (весь аккаунт), без комиссии; против
 *    `Balance.reserved`. Резерв не подтверждается, если он больше полного
 *    collateral, неоднозначно округляется или опирается на заявки с
 *    неподтверждённым состоянием (см. `classifyReserve`).
 * 5. Полный collateral площадки против `Balance.total()`; разница
 *    объясняется исполнениями (см. `explainDifference`) либо требует свежего
 *    прохода.
 * 6. Каждый актив scope: количество против `Position.quantity`, резерв
 *    `Σ (size − filledSize)` по живым SELL против `TokenBalance.reserved`.
 *    SELL вне scope токенный учёт не трогает — актив попадает в
 *    `unverifiedAssets`.
 * 7. Исполнение раньше authoritative-границы объясняет разницы, только если
 *    доказано, что в принятую величину оно не вошло (см. `settleEarlyFills`).
 * 8. Расхождения сортируются канонически — результат не зависит от порядка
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
  const early = settleEarlyFills(ctx, orderMismatches);
  if (!early.ok) return early;
  const fillMismatches = compareFills(ctx, early.value);

  const reserved = compareCollateralReserved(ctx, orderMismatches);
  if (!reserved.ok) return reserved;
  const total = compareCollateralTotal(ctx, early.value);
  if (!total.ok) return total;
  const assets = compareAssets(ctx, orderMismatches, early.value);
  if (!assets.ok) return assets;

  const mismatches: AccountMismatch[] = [
    ...(total.value.mismatch === undefined ? [] : [total.value.mismatch]),
    ...(reserved.value.mismatch === undefined ? [] : [reserved.value.mismatch]),
    ...assets.value.mismatches,
    ...orderMismatches,
    ...fillMismatches,
  ];

  const ordersToLookUp = [
    ...orderMismatches.filter((mismatch) => mismatch.classification === 'NEEDS_ORDER_LOOKUP').map((mismatch) => mismatch.orderId),
    ...ordersOfFailedFills(ctx),
  ];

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
  /**
   * Живые заявки прохода (`openOrders`) в порядке строки `OrderId` — один раз
   * на сравнение. Источник резервов: ответы `getOrderState` сюда не входят.
   */
  readonly liveOrders: readonly AuthoritativeOrderState[];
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
  const linkedAssets = new Set<string>();
  for (const { asset, marketId } of scope.assetMarkets ?? []) {
    const key = assetIdToString(asset);
    if (!scopeAssets.has(key)) return fail('INVALID_SCOPE', `scope links asset ${key} to market ${marketId}, but does not list the asset`);
    if (linkedAssets.has(key)) return fail('INVALID_SCOPE', `scope links asset ${key} to a market twice`);
    linkedAssets.add(key);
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

  // Ответ getOrderState — по живой локальной заявке, которой нет среди
  // открытых, либо по терминальной, исполнение которой площадка назвала FAILED.
  const resolvedOrders = new Map<string, AuthoritativeOrderState>();
  for (const order of input.resolvedOrders ?? []) {
    const key = String(order.orderId);
    if (resolvedOrders.has(key)) return fail('INVALID_RESOLVED_ORDER', `order ${key} was resolved twice`);
    if (venueOpenOrders.has(key)) return fail('INVALID_RESOLVED_ORDER', `order ${key} is both open on the venue and resolved separately`);
    const localOrder = localOrders.get(key);
    const live = localOrder !== undefined && OPEN_ORDER_STATUSES.has(localOrder.status);
    const failed =
      localOrder !== undefined && localOrder.isTerminal && hasFailedFill(orderProgressEvidence(localOrder, localFills, venueFills.values()));
    if (!live && !failed) {
      return fail(
        'INVALID_RESOLVED_ORDER',
        `order ${key} is neither a live local order missing from the venue open orders nor a terminal one with a failed fill`,
      );
    }
    resolvedOrders.set(key, order);
  }

  return Ok({
    local,
    venue,
    collateralDecimals: input.collateralDecimals,
    scopeAssets,
    localOrders,
    venueOpenOrders,
    liveOrders: [...venueOpenOrders.values()].sort((left, right) => byString(String(left.orderId), String(right.orderId))),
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
 * `getOrderState`. Терминальной заявке, исполнение которой площадка назвала
 * `FAILED`, ответ нужен тоже — её просит {@link ordersOfFailedFills}.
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

    const mismatch = compareOrder(local, venue, orderProgressEvidence(local, ctx.localFills, ctx.venueFills.values()));
    if (mismatch !== undefined) mismatches.push(mismatch);
  }
  return mismatches;
}

/**
 * Ждёт ли заявка отката своего исполнения.
 *
 * @param evidence - Свидетельства по заявке
 * @returns `true`, если заявка учла исполнение (запись `APPLIED`), которое
 *   площадка назвала `FAILED`
 * @throws Не бросает
 *
 * @remarks
 * Только такой откат план не применит, не зная состояния заявки. Уже
 * откаченные или не учтённые заявкой `FAILED` прогресс терминальной заявки
 * могут снять тоже, но деньги от него не зависят (резерва у терминальной
 * заявки нет), а спрашивать о них пришлось бы на каждом проходе, пока
 * исполнение в окне.
 *
 * @example
 * ```typescript
 * awaitsRevert(orderProgressEvidence(order, localFills, venueFills.values()));
 * ```
 */
function awaitsRevert(evidence: OrderProgressEvidence): boolean {
  return evidence.failedCounted.length > 0;
}

/**
 * Есть ли у заявки исполнение, которое площадка назвала `FAILED`.
 *
 * @param evidence - Свидетельства по заявке
 * @returns `true`, если есть хоть одно `FAILED`: учтённое, уже откаченное
 *   или вне `fillIds`
 * @throws Не бросает
 *
 * @remarks
 * Ответ `getOrderState` по терминальной заявке принимается при любом таком
 * исполнении, а не только при ожидающем откате: повторно использованный
 * ответ не должен превращать проход в отказ входа.
 *
 * @example
 * ```typescript
 * hasFailedFill(evidence); // true — f FAILED уже откачен
 * ```
 */
function hasFailedFill(evidence: OrderProgressEvidence): boolean {
  return evidence.failedCounted.length + evidence.revertedCounted.length + evidence.failedOutside.length > 0;
}

/**
 * Терминальные локальные заявки, состояние которых нужно спросить у площадки:
 * их исполнение ждёт отката ({@link awaitsRevert}).
 *
 * @param ctx - Контекст сравнения
 * @returns `OrderId` таких заявок, которых нет ни в `openOrders`, ни среди
 *   ответов `getOrderState`, в порядке строки
 * @throws Не бросает
 *
 * @remarks
 * Терминальная заявка, которой площадка не сообщает, обычно согласована. Но
 * если её исполнение не состоялось, откат меняет и её прогресс, а какой он
 * теперь на площадке — без `getOrderState` не узнать: заявка могла снова
 * стать живой. План до ответа такой откат не применяет (`ORDER_STATE_UNKNOWN`).
 *
 * @example
 * ```typescript
 * ordersOfFailedFills(ctx); // [o1] — FILLED локально, её исполнение FAILED
 * ```
 */
function ordersOfFailedFills(ctx: MatchContext): OrderId[] {
  const ids: OrderId[] = [];
  for (const [key, local] of [...ctx.localOrders.entries()].sort(([left], [right]) => byString(left, right))) {
    if (!local.isTerminal || ctx.venueOpenOrders.has(key) || ctx.resolvedOrders.has(key)) continue;
    if (awaitsRevert(orderProgressEvidence(local, ctx.localFills, ctx.venueFills.values()))) ids.push(local.id);
  }
  return ids;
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
 *   и разницу объясняют её исполнения        STATE_DIFFERS      CONFIRMED
 *   (FAILED снято, см. progressExplained)
 * локально терминальна, площадка — другой    STATE_DIFFERS      NEEDS_FRESH_PASS
 *   статус (CANCELED против OPEN); кроме
 *   FILLED, которую объяснённый откат
 *   снова делает живой
 * filledSize площадки больше                 STATE_DIFFERS      CONFIRMED
 * status расходится вперёд (PENDING против   STATE_DIFFERS      CONFIRMED
 *   OPEN, OPEN против терминального ответа)
 * ```
 *
 * Снимок зафиксирован до чтений, поэтому площадка может быть только
 * «впереди». `size_matched` площадки растёт в момент матчинга, вместе с
 * приватным событием: «площадка исполнила больше» — событие после снимка
 * (или пропущенное). Обратное — «локально исполнено больше» или локально
 * терминальная заявка, которую площадка называет живой, — противоречие
 * авторитету: терминальная заявка не оживает, и один проход это не
 * разрешает. Исключение — снижение, которое объясняют известные исполнения
 * заявки: несостоявшиеся сняты, подтверждённые и в полёте учтены
 * ({@link progressExplained}). Это не противоречие, а их откат. Оживить так
 * можно только `FILLED`-заявку: отменённая, истёкшая или отвергнутая
 * терминальна и после отката. Локальные `strategyId`, `timestamp`, `reason`
 * не сравниваются: площадка их не знает.
 *
 * @param evidence - Известные исполнения заявки (см. {@link orderProgressEvidence})
 */
function compareOrder(local: Order, venue: AuthoritativeOrderState, evidence: OrderProgressEvidence): OrderMismatch | undefined {
  const base = { subject: 'ORDER' as const, orderId: local.id, local, venue };
  const identity = findOrderFactDifference(local, venue);
  if (identity !== undefined) {
    return { ...base, kind: 'IDENTITY_CONFLICT', classification: 'CONFLICT', difference: identity };
  }
  const regresses = local.isTerminal && local.status !== venue.status;
  if (!local.filledSize.equals(venue.filledSize)) {
    const difference = {
      field: 'filledSize' as const,
      left: local.filledSize.value().toString(),
      right: venue.filledSize.value().toString(),
    };
    const confirmed = venue.filledSize.isLessThan(local.filledSize)
      ? (!regresses || local.status === 'FILLED') && progressExplained(local.filledSize, venue.filledSize, evidence)
      : !regresses;
    return { ...base, kind: 'STATE_DIFFERS', classification: confirmed ? 'CONFIRMED' : 'NEEDS_FRESH_PASS', difference };
  }
  if (local.status !== venue.status) {
    return {
      ...base,
      kind: 'STATE_DIFFERS',
      classification: regresses ? 'NEEDS_FRESH_PASS' : 'CONFIRMED',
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
 * @param early - Решение об исполнениях раньше authoritative-границы
 * @returns Расхождения исполнений в порядке строки `FillId`
 */
function compareFills(ctx: MatchContext, early: EarlyFills): FillMismatch[] {
  const mismatches: FillMismatch[] = [];
  for (const key of [...ctx.venueFills.keys()].sort()) {
    const venue = ctx.venueFills.get(key);
    if (venue === undefined) continue;
    const boundary = baselineOf(ctx, venue.fill);
    const effect = early.missing.has(key) ? 'MISSING' : early.moneyAbsorbed.has(key) ? 'MONEY_ABSORBED' : undefined;
    const mismatch = compareFill(ctx.localFills.get(key), venue, {
      ...(boundary === undefined ? {} : { precedesBaseline: boundary }),
      ...(boundary === undefined || effect === undefined ? {} : { baselineEffect: effect }),
    });
    if (mismatch !== undefined) mismatches.push(mismatch);
  }
  return mismatches;
}

/**
 * Сравнивает одно исполнение площадки с локальной записью.
 *
 * @param local - Локальная запись (если есть)
 * @param venue - Исполнение площадки со статусом сделки
 * @param early - Отметка об authoritative-границе; пусто, если исполнение позже
 *   неё. Граница меняет не класс факта, а то, можно ли применить его эффект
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
function compareFill(
  local: AccountFillRecord | undefined,
  venue: VenueFill,
  early: Pick<FillMismatch, 'precedesBaseline' | 'baselineEffect'>,
): FillMismatch | undefined {
  const { fill, tradeStatus } = venue;
  const base = { subject: 'FILL' as const, fillId: fill.id, asset: fill.tokenId, tradeStatus };

  if (local === undefined) {
    if (tradeStatus === 'FAILED') return undefined;
    return { ...base, ...early, kind: 'DISCOVERED', classification: tradeStatus === 'CONFIRMED' ? 'CONFIRMED' : 'IN_FLIGHT' };
  }

  const withLocal = { ...base, localStatus: local.status };
  const difference = findFillFactDifference(local.fill, fill);
  if (difference !== undefined) {
    return { ...withLocal, kind: 'FACT_CONFLICT', classification: 'CONFLICT', difference };
  }
  if (isFinalityConflict(local.status, tradeStatus)) {
    return { ...withLocal, kind: 'FINALITY_CONFLICT', classification: 'CONFLICT' };
  }
  if (local.status !== 'APPLIED') return undefined;
  if (tradeStatus === 'CONFIRMED') return { ...withLocal, kind: 'VENUE_CONFIRMED', classification: 'CONFIRMED' };
  if (tradeStatus === 'FAILED') return { ...withLocal, ...early, kind: 'VENUE_FAILED', classification: 'CONFIRMED' };
  return undefined;
}

/** Чья authoritative-граница не раньше исполнения. */
type BaselineBoundary = NonNullable<ReturnType<typeof fillPrecedesBaseline>>;

/**
 * Authoritative-граница, не раньше которой лежит исполнение.
 *
 * @param ctx - Контекст сравнения
 * @param fill - Исполнение
 * @returns Граница локального портфеля либо `undefined`, если исполнение позже
 *
 * @example
 * ```typescript
 * baselineOf(ctx, venue.fill); // 'INSTRUMENT' — количество принято позже этой сделки
 * ```
 */
function baselineOf(ctx: MatchContext, fill: Fill): BaselineBoundary | undefined {
  const instrumentId = assetIdToInstrumentId(fill.tokenId);
  return instrumentId === undefined
    ? undefined
    : fillPrecedesBaseline(ctx.local.portfolio.baseline, instrumentId, fill.timestamp);
}

/**
 * Противоречит ли локальная финальность исполнения статусу площадки.
 *
 * @param localStatus - Runtime-статус локальной записи
 * @param tradeStatus - Статус сделки на площадке
 * @returns `true`, если локально финальная запись расходится с площадкой
 *
 * @remarks
 * ```text
 * локально CONFIRMED  площадка не CONFIRMED (MATCHED, MINED, RETRYING, FAILED)
 * локально REVERTED   площадка не FAILED (MATCHED, MINED, RETRYING, CONFIRMED)
 * ```
 *
 * Одно правило для `compareFill` (`FINALITY_CONFLICT`) и для объяснения
 * разницы (`conflicting`): исполнение, которое по оси исполнений —
 * конфликт, не может объяснить разницу баланса как «в полёте».
 * `APPLIED` финальным не является — против `MATCHED` это обычный полёт.
 *
 * @example
 * ```typescript
 * isFinalityConflict('CONFIRMED', 'MATCHED'); // true
 * isFinalityConflict('APPLIED', 'MATCHED');   // false
 * ```
 */
function isFinalityConflict(localStatus: AccountFillStatus, tradeStatus: TradeStatus): boolean {
  return (localStatus === 'CONFIRMED' && tradeStatus !== 'CONFIRMED') || (localStatus === 'REVERTED' && tradeStatus !== 'FAILED');
}

// ────────────────────────────────────────────────────────────
// Исполнения раньше authoritative-границы
// ────────────────────────────────────────────────────────────

/**
 * Что доказано об исполнениях раньше authoritative-границы.
 *
 * @remarks
 * Исполнение, которого нет ни в одном наборе, не доказано: его эффект мог уже
 * войти в принятую величину, и разницу им не объясняют.
 */
interface EarlyFills {
  /** Эффекта нет ни в деньгах, ни в токенах */
  readonly missing: ReadonlySet<string>;
  /** Деньги уже внутри принятого collateral, токенов нет */
  readonly moneyAbsorbed: ReadonlySet<string>;
}

/** Исполнение раньше границы, судьбу которого решает разница с площадкой. */
interface EarlyCandidate {
  readonly key: string;
  readonly assetKey: string;
  readonly boundary: BaselineBoundary;
  readonly fact: Fill;
}

/** Разница одной величины и вклады исполнений в неё. */
interface ValueDifference {
  readonly difference: SignedQuantity;
  readonly terms: readonly EffectTerm[];
}

/**
 * Решает судьбу исполнений раньше authoritative-границы — один раз и сразу по
 * деньгам и токенам.
 *
 * @param ctx - Контекст сравнения
 * @param orderMismatches - Уже найденные расхождения заявок
 * @returns Решение либо отказ арифметики
 *
 * @remarks
 * Вошёл ли эффект такой сделки в принятую величину, из неё самой не видно.
 * Доказательств два: прогресс её заявки ({@link fillsAheadOfOrders}) и разница с
 * площадкой. Сделка меняет деньги и токены сразу, поэтому разницы проверяются
 * вместе: совпадение одной — совпадение чисел, а не доказательство.
 *
 * ```text
 * локально 10 (принято), опоздала покупка 2 @ 0.5; у площадки 12
 * деньги −1       её не было в принятой величине — объясняет обе разницы
 * деньги те же    токены пришли откуда-то ещё — не объясняет ничего
 * ```
 *
 * Гипотезы — от самой скромной; первая доказанная побеждает:
 *
 * ```text
 * 1. не пропущено ничего     разницы объясняются без ранних сделок
 * 2. пропущены все           рынок только что вошёл в scope
 * 3. пропущены все сделки    то же, но разница другого актива сделками не
 *    одного актива           объясняется
 * 4. пропущена ровно одна    остальные уже внутри принятой величины
 * ```
 *
 * Участвуют только сделки активов, количество которых иначе не объяснить:
 * сделка по сошедшемуся активу пропущенной быть не может. Гипотеза доказана,
 * только если то же самое нельзя объяснить без какой-то из её сделок
 * ({@link hasOtherExplanation}); если на четвёртом шаге подходят две сделки
 * одного актива, не доказана ни одна. Сами гипотезы из произвольных подмножеств
 * не строятся: чем больше вариантов, тем вероятнее случайное совпадение. Не
 * доказанная разница остаётся необъяснённой, и её примут повторные проходы,
 * просто без цены.
 *
 * Сначала ищется гипотеза, которая сводит и деньги; только потом — та, при
 * которой разница денег остаётся необъяснённой ({@link judgeEarly}). Каждый шаг
 * цикла решает судьбу хотя бы одной сделки, поэтому он конечен.
 */
function settleEarlyFills(
  ctx: MatchContext,
  orderMismatches: readonly OrderMismatch[],
): Result<EarlyFills, AccountStateMatchError> {
  let settled: EarlyFills = { missing: fillsAheadOfOrders(ctx, orderMismatches), moneyAbsorbed: new Set() };
  const money = moneyDifference(ctx);
  if (!money.ok) return money;
  // Деньги меняет любая сделка, поэтому среди вкладов денег — все ранние.
  const candidates: EarlyCandidate[] = [];
  for (const { key, early } of money.value.terms) {
    const fact = ctx.venueFills.get(key)?.fill ?? ctx.localFills.get(key)?.fill;
    const boundary = fact === undefined ? undefined : baselineOf(ctx, fact);
    if (!early || fact === undefined || boundary === undefined || settled.missing.has(key)) continue;
    candidates.push({ key, assetKey: assetIdToString(fact.tokenId), boundary, fact });
  }
  if (candidates.length === 0) return Ok(settled);

  const quantities = new Map<string, ValueDifference>();
  for (const assetKey of ctx.scopeAssets.keys()) {
    const quantity = quantityDifference(ctx, assetKey);
    if (!quantity.ok) return quantity;
    quantities.set(assetKey, quantity.value);
  }

  for (;;) {
    const moneySettled = isSettled(ctx, money.value, settled, 'COLLATERAL');
    if (!moneySettled.ok) return moneySettled;
    const pending = new Set<string>();
    for (const [assetKey, quantity] of quantities) {
      const tokensSettled = isSettled(ctx, quantity, settled, 'QUANTITY');
      if (!tokensSettled.ok) return tokensSettled;
      if (!tokensSettled.value) pending.add(assetKey);
    }
    const open = candidates.filter(
      ({ key, assetKey }) =>
        !settled.missing.has(key) &&
        !settled.moneyAbsorbed.has(key) &&
        (ctx.scopeAssets.has(assetKey) ? pending.has(assetKey) : !moneySettled.value),
    );
    const next = proveEarly(ctx, { money: money.value, quantities, moneySettled: moneySettled.value }, open, settled);
    if (!next.ok) return next;
    if (next.value === undefined) return Ok(settled);
    settled = next.value;
  }
}

/** Разницы прохода, по которым судят ранние сделки. */
interface EarlyEvidence {
  readonly money: ValueDifference;
  readonly quantities: ReadonlyMap<string, ValueDifference>;
  /** Разницы денег нет либо она объяснена без новых гипотез */
  readonly moneySettled: boolean;
}

/**
 * Первая доказанная гипотеза о пропущенных ранних сделках.
 *
 * @param ctx - Контекст сравнения
 * @param evidence - Разницы прохода
 * @param open - Сделки, судьба которых ещё не решена
 * @param settled - Уже решённое
 * @returns Дополненное решение, `undefined` (ничего не доказано) либо отказ
 *   арифметики
 */
function proveEarly(
  ctx: MatchContext,
  evidence: EarlyEvidence,
  open: readonly EarlyCandidate[],
  settled: EarlyFills,
): Result<EarlyFills | undefined, AccountStateMatchError> {
  if (open.length === 0) return Ok(undefined);
  const byAsset = new Map<string, EarlyCandidate[]>();
  for (const candidate of open) {
    const known = byAsset.get(candidate.assetKey);
    if (known === undefined) byAsset.set(candidate.assetKey, [candidate]);
    else known.push(candidate);
  }
  for (const moneyMayStayUnexplained of [false, true]) {
    for (const group of [open, ...byAsset.values()]) {
      const verdict = judgeEarly(ctx, evidence, group, settled, moneyMayStayUnexplained);
      if (!verdict.ok) return verdict;
      if (verdict.value !== undefined && !hasOtherExplanation(ctx, open, group)) return verdict;
    }
    for (const group of byAsset.values()) {
      const proven: EarlyFills[] = [];
      for (const candidate of group) {
        const verdict = judgeEarly(ctx, evidence, [candidate], settled, moneyMayStayUnexplained);
        if (!verdict.ok) return verdict;
        if (verdict.value !== undefined && !hasOtherExplanation(ctx, open, [candidate])) proven.push(verdict.value);
      }
      if (proven.length === 1) return Ok(proven[0]);
    }
  }
  return Ok(undefined);
}

/**
 * Сколько разных сумм ранних сделок просматривается в поисках другого объяснения.
 *
 * @remarks
 * Одинаковые суммы сливаются, а активы разбираются по одному, поэтому предел
 * достижим только на десятке и более неразобранных ранних сделок ОДНОГО актива,
 * и все разного размера. Тогда ничего не доказано:
 * неоднозначность не исключена, а разницу примут повторные проходы.
 */
const MAX_EARLY_SUMS = 4096;

/**
 * Есть ли у разницы, объяснённой гипотезой, другое такое же объяснение.
 *
 * @param ctx - Контекст сравнения
 * @param open - Сделки, судьба которых ещё не решена
 * @param group - Сделки гипотезы: разницу они уже объясняют
 * @returns `true`, если тот же эффект даёт набор, в котором какой-то сделки
 *   гипотезы нет, либо если исключить такой набор не удалось
 *
 * @remarks
 * Сходится сумма, а доказать нужно каждую сделку:
 *
 * ```text
 * покупка 2, покупка 1, продажа 1 — все по 0.5; у площадки +2 токена, −1 pUSD
 *   все три либо только первая   доказана лишь первая: пара гасит сама себя
 * покупка 2, покупка 1, покупка 1 — все по 0.5; та же разница
 *   первая либо две другие       не доказана ни одна
 * ```
 *
 * Перебор здесь только ОПРОВЕРГАЕТ: гипотез он не добавляет, и случайное
 * совпадение доказательством не становится. Деньги у сделок общие, а количество
 * каждого актива scope обязано сойтись отдельно, поэтому активы разбираются по
 * очереди: число сумм не растёт с числом активов.
 *
 * Сделки с границей `COLLATERAL` не перебираются: количество их актива не
 * принималось, и токены в портфель заведомо не попадали.
 */
function hasOtherExplanation(
  ctx: MatchContext,
  open: readonly EarlyCandidate[],
  group: readonly EarlyCandidate[],
): boolean {
  const claimed = new Set(group.map(({ key }) => key));
  const pool = open.filter(({ boundary }) => boundary === 'INSTRUMENT');
  if (!pool.some(({ key }) => claimed.has(key))) return false;

  // Каждая сумма — отличие набора от гипотезы. Другое объяснение — нулевое
  // отличие при пропущенной сделке гипотезы.
  const zero = Quantity.ZERO.value();
  let sums: readonly EarlySum[] = [{ omitsClaimed: false, money: zero, tokens: zero }];
  for (const asset of new Set(pool.map(({ assetKey }) => assetKey))) {
    const scoped = ctx.scopeAssets.has(asset);
    for (const { key, fact } of pool.filter(({ assetKey }) => assetKey === asset)) {
      const isClaimed = claimed.has(key);
      const money = fact.getNetCashFlow().amount.value();
      const tokens = scoped ? fact.getSignedQuantity().amount.value() : zero;
      const next = new Map<string, EarlySum>();
      for (const sum of sums) {
        const changed: EarlySum = isClaimed
          ? { omitsClaimed: true, money: sum.money.minus(money), tokens: sum.tokens.minus(tokens) }
          : { ...sum, money: sum.money.plus(money), tokens: sum.tokens.plus(tokens) };
        for (const item of [sum, changed]) next.set(`${String(item.omitsClaimed)}|${item.money.toString()}|${item.tokens.toString()}`, item);
      }
      if (next.size > MAX_EARLY_SUMS) return true;
      sums = [...next.values()];
    }
    // Сделки других активов это количество уже не изменят: не сошлось — отброшено.
    sums = sums.filter(({ tokens }) => tokens.isZero());
  }
  return sums.some(({ omitsClaimed, money }) => omitsClaimed && money.isZero());
}

/** Отличие набора ранних сделок от гипотезы. */
interface EarlySum {
  /** В наборе нет хотя бы одной сделки гипотезы */
  readonly omitsClaimed: boolean;
  /** Отличие денег по всем просмотренным сделкам */
  readonly money: ReturnType<SignedQuantity['value']>;
  /** Отличие количества текущего актива; у актива вне scope — ноль: оно не запрошено */
  readonly tokens: ReturnType<SignedQuantity['value']>;
}

/**
 * Доказывает ли разница с площадкой, что эти сделки в принятую величину не вошли.
 *
 * @param ctx - Контекст сравнения
 * @param evidence - Разницы прохода
 * @param group - Сделки гипотезы
 * @param settled - Уже решённое
 * @param moneyMayStayUnexplained - Допустима ли гипотеза, при которой разница
 *   денег остаётся необъяснённой
 * @returns Дополненное решение, `undefined` (не доказано) либо отказ арифметики
 *
 * @remarks
 * Количество каждого актива сделок обязано сойтись. Дальше решают деньги:
 *
 * ```text
 * сошлись вместе со сделками            missing
 * сошлись и без них, принимались        moneyAbsorbed: токены в портфель не
 *   одни деньги                         попадали, а деньги уже внутри принятого
 * не сошлись никак, принимались         missing: разницу денег план примет
 *   одни деньги                         целиком, порядок на итог не влияет
 * иначе                                 не доказано
 * ```
 *
 * Два средних случая — только для границы `COLLATERAL`: принятый collateral о
 * токенах не говорит ничего. Количество актива вне scope не запрошено, поэтому
 * о такой сделке судят по одним деньгам.
 */
function judgeEarly(
  ctx: MatchContext,
  evidence: EarlyEvidence,
  group: readonly EarlyCandidate[],
  settled: EarlyFills,
  moneyMayStayUnexplained: boolean,
): Result<EarlyFills | undefined, AccountStateMatchError> {
  const missing: EarlyFills = { ...settled, missing: new Set([...settled.missing, ...group.map(({ key }) => key)]) };
  for (const assetKey of new Set(group.map((candidate) => candidate.assetKey))) {
    const quantity = evidence.quantities.get(assetKey);
    if (quantity === undefined) continue;
    const explanation = explainDifference(ctx, quantity.difference, selectTerms(quantity.terms, missing, 'QUANTITY'));
    if (!explanation.ok) return explanation;
    if (explanation.value === undefined) return Ok(undefined);
  }

  const money = explainDifference(ctx, evidence.money.difference, selectTerms(evidence.money.terms, missing, 'COLLATERAL'));
  if (!money.ok) return money;
  if (money.value !== undefined) return Ok(missing);
  if (group.some(({ assetKey, boundary }) => boundary !== 'COLLATERAL' || !ctx.scopeAssets.has(assetKey))) return Ok(undefined);
  if (evidence.moneySettled) {
    return Ok({ ...settled, moneyAbsorbed: new Set([...settled.moneyAbsorbed, ...group.map(({ key }) => key)]) });
  }
  return Ok(moneyMayStayUnexplained ? missing : undefined);
}

/**
 * Ранние сделки, о которых говорит прогресс их собственной заявки.
 *
 * @param ctx - Контекст сравнения
 * @param orderMismatches - Уже найденные расхождения заявок
 * @returns `FillId` сделок, эффекта которых в принятой величине заведомо нет;
 *   сделка позже границы среди них ничего не меняет — она и так обычная
 *
 * @remarks
 * Величину у площадки принимают, только когда прогресс каждой заявки совпал
 * (иначе — `ORDER_PROGRESS_UNEXPLAINED`), а растёт он в момент матчинга, раньше
 * баланса. Поэтому, если площадка сейчас впереди локальной заявки РОВНО на
 * размер её неучтённых сделок, при принятии их ещё не было:
 *
 * ```text
 * заявка o: локально 0, у площадки 2; неучтённая сделка o — покупка 2
 * → сделка пропущена, что бы ни показывали деньги рядом (депозит, перевод)
 * ```
 *
 * Без этого правила сделку пришлось бы отложить, а с ней и прогресс заявки —
 * и он не дал бы принять ни одну величину аккаунта.
 *
 * Прогресс растёт и от сделки в полёте, поэтому в сумму входят все, кроме
 * `FAILED`. Неравенство размеров — не доказательство: чья-то сделка не видна. Не
 * доказательство и прогресс заявки, терминальной локально: её состояние при
 * принятии величины площадку не спрашивали.
 */
function fillsAheadOfOrders(ctx: MatchContext, orderMismatches: readonly OrderMismatch[]): ReadonlySet<string> {
  const ahead = new Set<string>();
  for (const { kind, classification, local, venue } of orderMismatches) {
    if (kind !== 'STATE_DIFFERS' || classification !== 'CONFIRMED' || local === undefined || venue === undefined) continue;
    if (!OPEN_ORDER_STATUSES.has(local.status) || !venue.filledSize.isGreaterThan(local.filledSize)) continue;
    const uncounted = [...ctx.venueFills.entries()].filter(
      ([key, { fill, tradeStatus }]) => fill.orderId === local.id && !ctx.localFills.has(key) && tradeStatus !== 'FAILED',
    );
    const size = uncounted.reduce((sum, [, { fill }]) => sum.plus(fill.size.value()), local.filledSize.value());
    if (!size.equals(venue.filledSize.value())) continue;
    for (const [key] of uncounted) ahead.add(key);
  }
  return ahead;
}

/**
 * Разница полного collateral и вклады исполнений в неё.
 *
 * @param ctx - Контекст сравнения
 * @returns Разница «площадка − локально» либо отказ арифметики
 */
function moneyDifference(ctx: MatchContext): Result<ValueDifference, AccountStateMatchError> {
  const difference = signedDifference(ctx, ctx.venue.collateralBalance, ctx.local.portfolio.balance.total());
  return difference.ok
    ? Ok({ difference: difference.value, terms: effectTerms(ctx, (fill) => fill.getNetCashFlow().amount) })
    : difference;
}

/**
 * Разница количества актива scope и вклады исполнений в неё.
 *
 * @param ctx - Контекст сравнения
 * @param assetKey - Строка актива scope
 * @returns Разница «площадка − локально» либо отказ арифметики
 */
function quantityDifference(ctx: MatchContext, assetKey: string): Result<ValueDifference, AccountStateMatchError> {
  const scoped = ctx.scopeAssets.get(assetKey);
  const observed = scoped === undefined ? undefined : ctx.local.portfolio.getPosition(scoped.instrumentId)?.quantity;
  const difference = signedDifference(ctx, scoped?.venueQuantity ?? Quantity.ZERO, observed ?? Quantity.ZERO);
  return difference.ok
    ? Ok({
        difference: difference.value,
        terms: effectTerms(ctx, (fill) => (assetIdToString(fill.tokenId) === assetKey ? fill.getSignedQuantity().amount : undefined)),
      })
    : difference;
}

/**
 * Нет ли у величины необъяснённой разницы.
 *
 * @param ctx - Контекст сравнения
 * @param value - Разница и вклады
 * @param early - Решение о ранних сделках
 * @param dimension - Какая это величина
 * @returns `true`, если разницы нет либо её объясняют исполнения; отказ
 *   арифметики
 */
function isSettled(
  ctx: MatchContext,
  value: ValueDifference,
  early: EarlyFills,
  dimension: ExplainedDimension,
): Result<boolean, AccountStateMatchError> {
  if (value.difference.isZero()) return Ok(true);
  const explanation = explainDifference(ctx, value.difference, selectTerms(value.terms, early, dimension));
  return explanation.ok ? Ok(explanation.value !== undefined) : explanation;
}

/**
 * Вклады, которые участвуют в объяснении при данном решении о ранних сделках.
 *
 * @param terms - Все вклады величины
 * @param early - Решение о ранних сделках
 * @param dimension - Какая это величина
 * @returns Обычные вклады и вклады пропущенных ранних сделок; у сделки с уже
 *   учтёнными деньгами — только токены
 */
function selectTerms(
  terms: readonly EffectTerm[],
  early: EarlyFills,
  dimension: ExplainedDimension,
): readonly EffectTerm[] {
  return terms.filter(
    ({ key, early: isEarly }) =>
      !isEarly || early.missing.has(key) || (dimension === 'QUANTITY' && early.moneyAbsorbed.has(key)),
  );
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
 * reserved = Σ (size − filledSize) × price   по ВСЕМ живым BUY из openOrders
 *                                            прохода, включая рынки вне scope;
 *                                            без комиссии
 * ```
 *
 * Расхождение есть, если резервы не равны, а также при РАВНЫХ резервах, когда
 * равенство ничего не доказывает: резерв больше полного collateral площадки
 * (проход внутренне несогласован), резерв какой-то BUY не выражается в
 * единицах collateral (совпадение с точным произведением не говорит, как
 * округлила площадка) или есть BUY, мешающие подтвердить резерв
 * ({@link hasReserveEvidence}: сравнивались разные наборы заявок). Поэтому
 * свидетельства собираются ДО решения «расхождения нет». Класс —
 * {@link classifyReserve}.
 */
function compareCollateralReserved(
  ctx: MatchContext,
  orderMismatches: readonly OrderMismatch[],
): Result<ReservedComparison, AccountStateMatchError> {
  const currency = ctx.local.portfolio.balance.currency();
  const amounts: Money[] = [];
  const ambiguous: OrderId[] = [];
  for (const order of ctx.liveOrders) {
    if (order.side !== 'BUY') continue;
    const reservation = buyReservation(ctx, order, currency);
    if (!reservation.ok) return reservation;
    if (reservation.value.value().decimalPlaces() > ctx.collateralDecimals) ambiguous.push(order.orderId);
    amounts.push(reservation.value);
  }
  const expected = sumMoney(ctx, amounts, currency);
  if (!expected.ok) return expected;

  const observed = ctx.local.portfolio.balance.reserved();
  const exceedsTotal = ctx.venue.collateralBalance.value().lessThan(expected.value.value());
  const evidence = reserveEvidence(ctx, orderMismatches, 'BUY');
  if (sameMoney(expected.value, observed) && !exceedsTotal && ambiguous.length === 0 && !hasReserveEvidence(evidence)) {
    return Ok({ expected: expected.value });
  }

  return Ok({
    expected: expected.value,
    mismatch: {
      subject: 'COLLATERAL_RESERVED',
      classification: classifyReserve(evidence, ambiguous.length > 0, exceedsTotal),
      expected: expected.value,
      observed,
      ...evidence,
      ambiguousOrders: ambiguous,
    },
  });
}

/**
 * Класс расхождения резерва (collateral или актива), по приоритету.
 *
 * @param evidence - Заявки, мешающие подтвердить резерв
 * @param ambiguous - Есть ли BUY с неоднозначным округлением резерва
 * @param exceedsTotal - Больше ли резерв полного баланса площадки
 * @returns Класс расхождения
 *
 * @remarks
 * ```text
 * есть локально живая заявка без ответа площадки   NEEDS_ORDER_LOOKUP
 * резерв не выражается в единицах collateral       UNDETERMINED
 * резерв больше полного баланса площадки,          NEEDS_FRESH_PASS
 *   либо заявка разрешена поздним getOrderState,
 *   либо расхождение заявки не подтверждено
 * иначе                                            CONFIRMED
 * ```
 *
 * `CONFIRMED` значит: резерв выведен только из наблюдений этого прохода, и
 * каждая заявка, из которой он выведен, сама согласована или подтверждена.
 *
 * @example
 * ```typescript
 * classifyReserve({ unresolvedOrders: [], lookedUpOrders: [], contestedOrders: [] }, false, true); // 'NEEDS_FRESH_PASS'
 * ```
 */
function classifyReserve(evidence: ReserveEvidence, ambiguous: boolean, exceedsTotal: boolean): AccountMismatchClass {
  if (evidence.unresolvedOrders.length > 0) return 'NEEDS_ORDER_LOOKUP';
  if (ambiguous) return 'UNDETERMINED';
  if (exceedsTotal || evidence.lookedUpOrders.length > 0 || evidence.contestedOrders.length > 0) return 'NEEDS_FRESH_PASS';
  return 'CONFIRMED';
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
 * @param early - Решение об исполнениях раньше authoritative-границы
 * @returns Расхождение (если есть) либо отказ арифметики
 *
 * @remarks
 * Резервации к полному балансу не прибавляются: `collateralBalance` уже
 * включает деньги под открытыми BUY. Разница объясняется денежными эффектами
 * исполнений (`Fill.getNetCashFlow()` — номинал и комиссия тейкера) — см.
 * {@link explainDifference}.
 */
function compareCollateralTotal(ctx: MatchContext, early: EarlyFills): Result<TotalComparison, AccountStateMatchError> {
  const expected = ctx.venue.collateralBalance;
  const observed = ctx.local.portfolio.balance.total();
  if (sameMoney(expected, observed)) return Ok({});

  const money = moneyDifference(ctx);
  if (!money.ok) return money;
  const explanation = explainDifference(ctx, money.value.difference, selectTerms(money.value.terms, early, 'COLLATERAL'));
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
 * @param early - Решение об исполнениях раньше authoritative-границы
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
 *
 * Резерв SELL больше количества на площадке — расхождение и при равных
 * резервах: проход внутренне несогласован (гонка чтений), и совпадение с
 * локальным резервом ничего не подтверждает. То же, если есть SELL этого
 * актива, мешающие подтвердить резерв ({@link hasReserveEvidence}): равные
 * числа собраны из разных наборов заявок. Класс — {@link classifyReserve}.
 *
 * Живые SELL группируются по активу один раз на сравнение, в порядке
 * `OrderId`; SELL вне scope сюда не попадают (см. {@link unverifiedAssets}).
 */
function compareAssets(
  ctx: MatchContext,
  orderMismatches: readonly OrderMismatch[],
  early: EarlyFills,
): Result<AssetsComparison, AccountStateMatchError> {
  const sellsByAsset = new Map<string, Quantity[]>();
  for (const order of ctx.liveOrders) {
    const key = assetIdToString(order.asset);
    if (order.side !== 'SELL' || !ctx.scopeAssets.has(key)) continue;
    const remaining = QuantityService.subtract(order.size, order.filledSize);
    if (!remaining.ok) return arithmetic(ctx, `order ${order.orderId}: remaining size`, remaining.error);
    const sells = sellsByAsset.get(key);
    if (sells === undefined) sellsByAsset.set(key, [remaining.value]);
    else sells.push(remaining.value);
  }

  const expected: ExpectedAssetSplit[] = [];
  const mismatches: (AssetQuantityMismatch | AssetReservedMismatch)[] = [];
  for (const [key, scoped] of ctx.scopeAssets) {
    const { asset, instrumentId, venueQuantity } = scoped;
    const observedQuantity = ctx.local.portfolio.getPosition(instrumentId)?.quantity ?? Quantity.ZERO;
    const observedReserved = ctx.local.portfolio.tokenBalances.get(instrumentId)?.reserved() ?? Quantity.ZERO;

    const reserved = sumQuantity(ctx, sellsByAsset.get(key) ?? []);
    if (!reserved.ok) return reserved;
    const exceedsQuantity = reserved.value.isGreaterThan(venueQuantity);

    const available = QuantityService.subtract(venueQuantity, reserved.value);
    expected.push({
      asset,
      quantity: venueQuantity,
      reserved: reserved.value,
      ...(available.ok && !exceedsQuantity ? { available: available.value } : {}),
    });

    if (!venueQuantity.equals(observedQuantity)) {
      const quantity = quantityDifference(ctx, key);
      if (!quantity.ok) return quantity;
      const explanation = explainDifference(ctx, quantity.value.difference, selectTerms(quantity.value.terms, early, 'QUANTITY'));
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

    const evidence = reserveEvidence(ctx, orderMismatches, 'SELL', key);
    if (!reserved.value.equals(observedReserved) || exceedsQuantity || hasReserveEvidence(evidence)) {
      mismatches.push({
        subject: 'ASSET_RESERVED',
        asset,
        classification: classifyReserve(evidence, false, exceedsQuantity),
        expected: reserved.value,
        observed: observedReserved,
        ...evidence,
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
 *
 * Это диагностика, а не подтверждение, поэтому здесь учитываются и живые
 * ответы `getOrderState`: заявка, живая по позднему ответу, тоже держит
 * токены актива вне scope.
 */
function unverifiedAssets(ctx: MatchContext): AuthoritativeOutcomeAssetId[] {
  const assets = new Map<string, AuthoritativeOutcomeAssetId>();
  const lookedUpLive = [...ctx.resolvedOrders.values()].filter((order) => order.status === 'OPEN' || order.status === 'PARTIALLY_FILLED');
  for (const order of [...ctx.liveOrders, ...lookedUpLive]) {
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

/** Величина, разницу которой объясняют исполнения. */
type ExplainedDimension = 'COLLATERAL' | 'QUANTITY';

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
  /** Исполнение не позже authoritative-границы: участвует, только если доказано */
  readonly early: boolean;
}

/**
 * Ищет исполнения, которые ТОЧНО объясняют разницу «площадка − локально».
 *
 * @param ctx - Контекст сравнения
 * @param difference - Наблюдаемая разница `venue − local`
 * @param terms - Вклады исполнений ({@link effectTerms}, {@link selectTerms})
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
 *
 * Исполнения раньше authoritative-границы сюда попадают, только если их эффекта
 * в принятой величине нет — это решает {@link settleEarlyFills}.
 */
function explainDifference(
  ctx: MatchContext,
  difference: SignedQuantity,
  terms: readonly EffectTerm[],
): Result<AccountFillExplanation | undefined, AccountStateMatchError> {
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
 * @param effectOf - Эффект исполнения на величину; `undefined` — не влияет
 * @returns Вклады исполнений, которые хоть при какой-то гипотезе не равны нулю
 *
 * @remarks
 * Исполнение, учтённое локально ДО принятия количества инструмента, вклада не
 * даёт вовсе: принятая величина заменила его эффект. Исполнение, одинаково
 * учтённое обеими сторонами, — тоже: таких в долгой истории рынка большинство.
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
    const fact = venue?.fill ?? local?.fill;
    if (fact === undefined) continue;
    const boundary = baselineOf(ctx, fact);
    // Количество принято после этого исполнения: что бы с ним ни стало, его
    // прежний эффект в локальной величине больше не лежит.
    if (counted && boundary === 'INSTRUMENT') continue;
    if (reflection === 'REFLECTED' && venueEffect !== undefined && localEffect?.equals(venueEffect) === true) continue;
    if (reflection === 'NOT_REFLECTED' && localEffect === undefined) continue;

    terms.push({
      key,
      fillId: fact.id,
      ...(localEffect === undefined ? {} : { local: localEffect }),
      venue: venueEffect ?? SignedQuantity.ZERO,
      reflection,
      category: categoryOf(local, venue, reflection, conflicting),
      early: boundary !== undefined,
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
 * Порядок важен: противоречие финальности проверяется ДО неизвестного
 * отражения, иначе локально `CONFIRMED` против `MATCHED` (`compareFill`:
 * `FINALITY_CONFLICT`) объяснило бы разницу как «в полёте».
 *
 * ```text
 * факты расходятся                         conflicting
 * финальность противоречит площадке        conflicting  (isFinalityConflict)
 * отражение неизвестно                     inFlight     (APPLIED против MATCHED,
 *                                                        MATCHED без локальной записи)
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
  if (local !== undefined && venue !== undefined && isFinalityConflict(local.status, venue.tradeStatus)) return 'conflicting';
  if (reflection !== 'REFLECTED' && reflection !== 'NOT_REFLECTED') return 'inFlight';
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
 * есть inFlight             IN_FLIGHT          (не исправлять, даже рядом с confirmed)
 * только confirmed          CONFIRMED          (исправляется на уровне исполнений)
 * ```
 *
 * `CONFIRMED` — только если разница целиком состоит из финальных фактов.
 * Если часть её даёт нефинальная сделка, подтвердить сумму нельзя: когда
 * сделка дойдёт до площадки, «подтверждённая» разница изменится. Все
 * `FillId` при этом остаются в объяснении, а финальные исполнения
 * подтверждаются своими расхождениями `FILL`.
 */
function classifyExplained(explanation: AccountFillExplanation | undefined): AccountMismatchClass {
  if (explanation === undefined) return 'NEEDS_FRESH_PASS';
  if (explanation.conflicting.length > 0) return 'CONFLICT';
  if (explanation.inFlight.length > 0) return 'IN_FLIGHT';
  return 'CONFIRMED';
}

// ────────────────────────────────────────────────────────────
// Общие помощники
// ────────────────────────────────────────────────────────────

/**
 * Заявки стороны (и актива), которые мешают подтвердить резерв.
 *
 * @param ctx - Контекст сравнения
 * @param orderMismatches - Расхождения заявок (в порядке строки `OrderId`)
 * @param side - Сторона резерва: `BUY` — collateral, `SELL` — токены актива
 * @param assetKey - Если задан — только заявки этого актива
 * @returns Свидетельства по {@link ReserveEvidence}, каждый список — по строке `OrderId`
 *
 * @remarks
 * Заявка относится к резерву, если её локальная ИЛИ площадочная версия
 * стоит на этой стороне (и активе): при конфликте идентичности стороны или
 * актива она мешает обоим резервам.
 *
 * ```text
 * unresolvedOrders  расхождение NEEDS_ORDER_LOOKUP
 * lookedUpOrders    заявка, разрешённая ответом getOrderState, живая
 *                   локально или по ответу
 * contestedOrders   расхождение NEEDS_FRESH_PASS или CONFLICT
 * ```
 */
function reserveEvidence(
  ctx: MatchContext,
  orderMismatches: readonly OrderMismatch[],
  side: 'BUY' | 'SELL',
  assetKey?: string,
): ReserveEvidence {
  const touches = (...orders: readonly (Order | AuthoritativeOrderState | undefined)[]) =>
    orders.some((order) => order !== undefined && order.side === side && (assetKey === undefined || assetIdToString(order.asset) === assetKey));
  const ofClass = (...classes: readonly AccountMismatchClass[]) =>
    orderMismatches
      .filter((mismatch) => classes.includes(mismatch.classification) && touches(mismatch.local, mismatch.venue))
      .map((mismatch) => mismatch.orderId);
  // Ответ по заявке, терминальной и локально, и на площадке, резерва не
  // касается: под мёртвую заявку резерва нет ни там, ни там.
  const lookedUpOrders = [...ctx.resolvedOrders.entries()]
    .filter(([key, resolved]) => {
      const local = ctx.localOrders.get(key);
      const live = (local !== undefined && OPEN_ORDER_STATUSES.has(local.status)) || OPEN_ORDER_STATUSES.has(resolved.status);
      return live && touches(local, resolved);
    })
    .sort(([left], [right]) => byString(left, right))
    .map(([, resolved]) => resolved.orderId);
  return {
    unresolvedOrders: ofClass('NEEDS_ORDER_LOOKUP'),
    lookedUpOrders,
    contestedOrders: ofClass('NEEDS_FRESH_PASS', 'CONFLICT'),
  };
}

/**
 * Есть ли заявки, мешающие подтвердить резерв.
 *
 * @param evidence - Свидетельства резерва из {@link reserveEvidence}
 * @returns `true`, если хотя бы один список не пуст
 *
 * @remarks
 * Проверяется ДО вывода «расхождения нет»: равенство чисел не доказывает
 * согласованность, если резервы собраны из разных заявок или разных моментов
 * времени. Локальный резерв 20 из заявки A и резерв прохода 20 из заявки B
 * совпадают случайно; при этом A нет среди `openOrders`, и её судьба либо
 * неизвестна (`unresolvedOrders`), либо известна только из позднего
 * `getOrderState` (`lookedUpOrders`). Резерв, выведенный из заявки со
 * спорным расхождением (`contestedOrders`), не надёжнее самой заявки.
 *
 * @example
 * ```typescript
 * hasReserveEvidence({ unresolvedOrders: [], lookedUpOrders: [orderId], contestedOrders: [] }); // true
 * ```
 */
function hasReserveEvidence(evidence: ReserveEvidence): boolean {
  return evidence.unresolvedOrders.length > 0 || evidence.lookedUpOrders.length > 0 || evidence.contestedOrders.length > 0;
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
