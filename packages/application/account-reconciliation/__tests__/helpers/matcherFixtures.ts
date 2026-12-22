/**
 * Фикстуры для тестов `matchAccountState`.
 *
 * @remarks
 * Все значения собираются НАСТОЯЩИМИ value objects и domain-конструкторами из
 * десятичных строк: `Money`, `Quantity`, `OutcomePrice`, `Portfolio.create`,
 * `Order.create`, `Fill.create`. Арифметики на JavaScript `number` здесь нет —
 * ожидаемые суммы в тестах записаны строками и сравниваются через
 * `Decimal.equals` внутри value objects.
 */
import { TokenBalance } from '@polymarket/value-objects/token-balance';
import {
  Balance,
  FeeService,
  MoneyService,
  OutcomePriceService,
  QuantityService,
  type Money,
  type Quantity,
  type Side,
} from '@polymarket/value-objects';
import {
  AssetIdHelpers,
  asFillId,
  asMarketId,
  asOrderId,
  asPolymarketCtfToken,
  asPositionId,
  assetIdToInstrumentId,
  type AccountId,
  type AssetId,
  type InstrumentId,
  type MarketId,
  type SupportedCurrency,
} from '@polymarket/ids';
import { Fill, type TradeStatus } from '@polymarket/fill';
import { Order } from '@polymarket/order';
import { Portfolio, asPortfolioId } from '@polymarket/portfolio';
import { Position, PositionLot } from '@polymarket/position';
import type { AccountFillRecord, AccountFillStatus, AccountStateSnapshot } from '@polymarket/account-state';
import type {
  AccountStateMatchInput,
  AccountVenueStateScope,
  AuthoritativeAccountState,
  AuthoritativeFillState,
  AuthoritativeOpenOrderState,
  AuthoritativeOrderState,
  AuthoritativeOrderStatus,
  AuthoritativeOutcomeAssetId,
} from '../../src/index.js';
import { VENUE, must, ts, walletAccount } from './fixtures.js';

export { VENUE, must, ts };

/** Аккаунт тестов matcher-а. */
export const ACCOUNT = walletAccount();

/** Рынок scope. */
export const MARKET_A = asMarketId('market-a') as MarketId;

/** Рынок вне scope. */
export const MARKET_B = asMarketId('market-b') as MarketId;

/**
 * CTF-токен по числовому id.
 *
 * @param id - Десятичная строка token id
 * @returns Outcome-актив
 */
function ctfToken(id: string): AuthoritativeOutcomeAssetId {
  const asset = asPolymarketCtfToken(id);
  if (asset === undefined) throw new Error(`fixture failed: invalid CTF token ${id}`);
  return asset as AuthoritativeOutcomeAssetId;
}

/** UP рынка A (scope). */
export const UP = ctfToken('100000000000000000000000000000000000000000000001');
/** DOWN рынка A (scope). */
export const DOWN = ctfToken('100000000000000000000000000000000000000000000002');
/** Токен рынка B (вне scope). */
export const OTHER = ctfToken('200000000000000000000000000000000000000000000001');

/** Инструмент актива. */
export function instrumentOf(asset: AssetId): InstrumentId {
  const instrumentId = assetIdToInstrumentId(asset);
  if (instrumentId === undefined) throw new Error('fixture failed: asset without instrument');
  return instrumentId;
}

/** Деньги из десятичной строки (по умолчанию pUSD — collateral Polymarket). */
export function money(value: string, currency: SupportedCurrency = 'pUSD'): Money {
  return must(MoneyService.create(value, currency));
}

/** Количество из десятичной строки. */
export function qty(value: string): Quantity {
  return must(QuantityService.create(value));
}

/** Позиция портфеля: количество и резерв под SELL. */
export interface PositionFixture {
  readonly asset: AssetId;
  readonly quantity: string;
  readonly reserved?: string;
}

/**
 * Портфель с балансом и позициями.
 *
 * @param params - Владелец, свободные и зарезервированные деньги, валюта, позиции
 * @returns `Portfolio` с согласованными позициями и токенными балансами
 */
export function portfolio(params: {
  /** Владелец (по умолчанию {@link ACCOUNT}) */
  readonly accountId?: AccountId;
  readonly available: string;
  readonly reserved?: string;
  readonly currency?: SupportedCurrency;
  readonly positions?: readonly PositionFixture[];
}): Portfolio {
  const currency = params.currency ?? 'pUSD';
  const owner = params.accountId ?? ACCOUNT;
  const positions = new Map<InstrumentId, Position>();
  const tokenBalances = new Map<InstrumentId, TokenBalance>();
  for (const [index, position] of (params.positions ?? []).entries()) {
    const instrumentId = instrumentOf(position.asset);
    const quantity = qty(position.quantity);
    const reserved = qty(position.reserved ?? '0');
    const openedAt = ts(1_700_000_000_000);
    positions.set(
      instrumentId,
      must(
        Position.create({
          id: asPositionId(`position-${index}`) as never,
          accountId: owner,
          instrumentId,
          asset: position.asset,
          side: 'LONG',
          openedAt,
          lots: [PositionLot.create({ quantity, entryPrice: must(OutcomePriceService.create('0.5')), timestamp: openedAt })],
        }),
      ),
    );
    tokenBalances.set(
      instrumentId,
      TokenBalance.of(instrumentId, must(QuantityService.subtract(quantity, reserved)), reserved, owner, VENUE),
    );
  }
  return must(
    Portfolio.create({
      id: asPortfolioId('portfolio-matcher'),
      accountId: owner,
      balance: Balance.of(money(params.available, currency), money(params.reserved ?? '0', currency), owner, VENUE),
      positions,
      tokenBalances,
    }),
  );
}

/** Параметры заявки. */
export interface OrderFixture {
  readonly id: string;
  readonly asset?: AssetId;
  readonly side?: Side;
  readonly price?: string;
  readonly size?: string;
  readonly filled?: string;
  readonly status?: 'PENDING' | 'OPEN' | 'CANCELED';
  /** Момент приёма площадкой (только для заявки площадки) */
  readonly createdAtMs?: number;
}

/**
 * Локальная заявка доменным путём: create → accept → applyFill / cancel.
 *
 * @param params - Идентичность, лимит, исполненная часть, статус
 * @returns Canonical `Order`
 */
export function localOrder(params: OrderFixture): Order {
  const created = must(
    Order.create({
      id: asOrderId(params.id) as never,
      asset: params.asset ?? UP,
      side: params.side ?? 'BUY',
      price: must(OutcomePriceService.create(params.price ?? '0.6')),
      size: qty(params.size ?? '50'),
      timestamp: ts(1_700_000_000_000),
      accountId: ACCOUNT,
    }),
  );
  if (params.status === 'PENDING') return created;
  let order = must(created.accept());
  if (params.filled !== undefined && params.filled !== '0') {
    order = must(
      order.applyFill({
        id: asFillId(`${params.id}-fill`) as never,
        orderId: order.id,
        asset: order.asset,
        side: order.side,
        size: qty(params.filled),
        price: order.price,
      }),
    );
  }
  return params.status === 'CANCELED' ? must(order.cancel('test')) : order;
}

/**
 * Состояние заявки на площадке.
 *
 * @param params - Идентичность, лимит, исполненная часть, статус
 * @returns Факты площадки (статус по умолчанию — из исполненной части)
 */
export function venueOrder(
  params: Omit<OrderFixture, 'status'> & { readonly status?: AuthoritativeOrderStatus },
): AuthoritativeOrderState {
  const filled = params.filled ?? '0';
  return {
    orderId: asOrderId(params.id) as never,
    asset: (params.asset ?? UP) as AuthoritativeOutcomeAssetId,
    side: params.side ?? 'BUY',
    price: must(OutcomePriceService.create(params.price ?? '0.6')),
    size: qty(params.size ?? '50'),
    filledSize: qty(filled),
    status: params.status ?? (filled === '0' ? 'OPEN' : 'PARTIALLY_FILLED'),
    createdAt: ts(params.createdAtMs ?? 1_700_000_000_000),
  };
}

/**
 * Живая заявка площадки — элемент `openOrders`.
 *
 * @param params - Как у {@link venueOrder}, статус живой
 * @returns Живая заявка
 */
export function venueOpenOrder(params: Omit<OrderFixture, 'status'>): AuthoritativeOpenOrderState {
  return venueOrder(params) as AuthoritativeOpenOrderState;
}

/** Параметры исполнения. */
export interface FillFixture {
  readonly id: string;
  readonly orderId?: string;
  readonly asset?: AssetId;
  readonly market?: MarketId;
  readonly side?: Side;
  readonly price?: string;
  readonly size?: string;
  readonly fee?: string;
  readonly settlement?: AssetId;
  /** Момент исполнения, мс (по умолчанию 1_700_000_100_000) */
  readonly at?: number;
}

/**
 * Canonical исполнение (по умолчанию — BUY 20 UP @ 0.6 в pUSD без комиссии).
 *
 * @param params - Факты исполнения
 * @returns `Fill`
 */
export function fill(params: FillFixture): Fill {
  const settlement = params.settlement ?? AssetIdHelpers.PUSD;
  return must(
    Fill.create({
      id: asFillId(params.id) as never,
      orderId: asOrderId(params.orderId ?? 'order-x') as never,
      accountId: ACCOUNT,
      venueId: VENUE,
      marketId: params.market ?? MARKET_A,
      tokenId: params.asset ?? UP,
      settlementAssetId: settlement,
      price: must(OutcomePriceService.create(params.price ?? '0.6')),
      size: qty(params.size ?? '20'),
      side: params.side ?? 'BUY',
      timestamp: ts(params.at ?? 1_700_000_100_000),
      fee: must(FeeService.create(settlement, params.fee ?? '0')),
    }),
  );
}

/**
 * Локальная запись исполнения в заданном runtime-статусе.
 *
 * @param value - Исполнение
 * @param status - Статус на нашей оси
 * @param appliedVersion - Версия аккаунта, на которой исполнение применено
 * @returns Запись в форме `AccountHotState`
 * @throws Не бросает
 *
 * @remarks
 * Версия по умолчанию одна на все записи — matcher-у порядок применения не
 * нужен. Несколько записей `APPLIED` одной версии `AccountHotState` не
 * производит, и планировщик откажет их откатывать (`REVERT_NOT_PROVABLE`):
 * для откатов историю строит `history()` из `planFixtures.ts`.
 *
 * @example
 * ```typescript
 * const local = record(fill({ id: 'f1' }), 'APPLIED', 3);
 * ```
 */
export function record(value: Fill, status: AccountFillStatus, appliedVersion = 2): AccountFillRecord {
  return {
    fill: value,
    status,
    appliedAt: ts(1_700_000_200_000),
    appliedVersion,
    ...(status === 'CONFIRMED' ? { confirmedAt: ts(1_700_000_300_000) } : {}),
    ...(status === 'REVERTED' ? { revertedAt: ts(1_700_000_300_000), revertReason: 'test' } : {}),
  };
}

/** Исполнение площадки со статусом сделки. */
export function venueFill(value: Fill, tradeStatus: TradeStatus): AuthoritativeFillState {
  return { fill: value, metadata: { tradeStatus, liquidity: 'MAKER' } };
}

/**
 * Локальный снимок аккаунта.
 *
 * @param params - Портфель, заявки, исполнения, версия
 * @returns Снимок в форме `captureAccountSnapshot`
 */
export function snapshot(params: {
  readonly portfolio: Portfolio;
  readonly orders?: readonly Order[];
  readonly fills?: readonly AccountFillRecord[];
  readonly version?: number;
}): AccountStateSnapshot {
  return {
    venueId: VENUE,
    accountId: ACCOUNT,
    version: params.version ?? 7,
    lastMutationAt: ts(1_700_000_400_000),
    portfolio: params.portfolio,
    orders: (params.orders ?? []).map((order) => ({ order, updatedAt: ts(1_700_000_400_000) })),
    fills: params.fills ?? [],
  };
}

/**
 * Состояние площадки.
 *
 * @param params - Collateral, балансы активов (по умолчанию UP и DOWN нулевые), заявки, исполнения
 * @returns `AuthoritativeAccountState`
 */
export function venue(params: {
  readonly collateral: string;
  readonly currency?: SupportedCurrency;
  readonly balances?: readonly (readonly [AuthoritativeOutcomeAssetId, string])[];
  readonly openOrders?: readonly AuthoritativeOpenOrderState[];
  readonly fills?: readonly AuthoritativeFillState[];
}): AuthoritativeAccountState {
  const balances = params.balances ?? [[UP, '0'], [DOWN, '0']];
  return {
    collateralBalance: money(params.collateral, params.currency ?? 'pUSD'),
    assetBalances: balances.map(([asset, quantity]) => ({ asset, quantity: qty(quantity) })),
    openOrders: params.openOrders ?? [],
    recentFills: params.fills ?? [],
  };
}

/** Scope по умолчанию: рынок A и оба его исхода. */
export const SCOPE: AccountVenueStateScope = {
  marketIds: [MARKET_A],
  assets: [UP, DOWN],
  assetMarkets: [{ asset: UP, marketId: MARKET_A }, { asset: DOWN, marketId: MARKET_A }],
};

/** Рынок B и его исход. */
export const OTHER_SCOPE: AccountVenueStateScope = {
  marketIds: [MARKET_B],
  assets: [OTHER],
  assetMarkets: [{ asset: OTHER, marketId: MARKET_B }],
};

/**
 * Вход matcher-а со scope и точностью pUSD по умолчанию.
 *
 * @param local - Снимок
 * @param venueState - Состояние площадки
 * @param overrides - Что отличается
 * @returns Вход `matchAccountState`
 */
export function input(
  local: AccountStateSnapshot,
  venueState: AuthoritativeAccountState,
  overrides: Partial<AccountStateMatchInput> = {},
): AccountStateMatchInput {
  return { local, venue: venueState, scope: SCOPE, collateralDecimals: 6, ...overrides };
}
