/**
 * Поясняющие поля отчёта: исходы, владение сделками, суммы после комиссии,
 * выплата при неполной истории, неполные позиции.
 *
 * @remarks
 * Пять дефектов внешнего ревью (PNL-01…05). Итог `netPnl` берётся из
 * `realizedPnl` площадки и ими не затронут; неверны были объясняющие поля —
 * сделки строки, комиссии, Sold, Redeem, денежный поток, роль, а также итог
 * комиссий и число побед/поражений.
 */
import { describe, it, expect } from '@jest/globals';
import { PnlCalculator } from '../src/core/PnlCalculator.js';
import { TradesFetcher, type AccountTradesClient } from '../src/core/TradesFetcher.js';
import { PositionsFetcher, type PositionsClient } from '../src/core/PositionsFetcher.js';
import type { NormalizedFill, PositionPnl } from '../src/types.js';
import { money, price, quantity, timestamp } from '../src/core/vo.js';

const warnings: string[] = [];
const logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: (message: string) => void warnings.push(message),
  error: () => undefined,
  fatal: () => undefined,
} as unknown as ConstructorParameters<typeof PnlCalculator>[0];

const COND = '0xcond';
const T0 = 1_780_272_000_000;

/** Закрытая позиция одного исхода. */
function position(outcome: string, tokenId: string, won: boolean, bought: number, pnl: number): PositionPnl {
  return {
    conditionId: COND,
    tokenId,
    title: 'BTC Up or Down',
    outcome,
    outcomeIndex: outcome === 'Up' ? 0 : 1,
    avgPrice: price(0.5),
    totalBought: quantity(bought),
    valuation: { state: 'SETTLED', won },
    realizedPnl: money(pnl),
    closed: true,
    closedAt: timestamp(T0 + 600_000),
  };
}

/** Покупка исхода по 0.50 с комиссией. */
function buy(token: string, outcome: string, size: number, fee: number, dt: number): NormalizedFill {
  return {
    transactionHash: `0xtx-${token}-${dt}`,
    market: COND,
    asset_id: token,
    side: 'BUY',
    size: quantity(size),
    price: price(0.5),
    usdcSize: money(size * 0.5 + fee),
    feeUsdc: money(fee),
    matchedAt: timestamp(T0 + dt),
    outcome,
  };
}

describe('PNL-01: сделки сопоставляются позиции по токену исхода', () => {
  it('UP BUY 10 и DOWN BUY 20 одного рынка — каждая строка получает только свои', () => {
    const report = new PnlCalculator(logger).compute({
      positions: [position('Up', 'tok-up', true, 10, 4.9), position('Down', 'tok-down', false, 20, -10.2)],
      fills: [buy('tok-up', 'Up', 10, 0.1, 1000), buy('tok-down', 'Down', 20, 0.2, 2000)],
      fromDate: '2026-06-01',
      toDate: '2026-06-01',
    });
    const up = report.markets.find((market) => market.outcomeName === 'Up')!;
    const down = report.markets.find((market) => market.outcomeName === 'Down')!;

    expect(up.fills.map((fill) => fill.outcomeName)).toEqual(['Up']);
    expect(up.netShares?.toNumber()).toBe(10);
    expect(down.netShares?.toNumber()).toBe(20);
    expect(up.fees?.toNumber()).toBeCloseTo(0.1, 9);
    expect(report.fees?.toNumber()).toBeCloseTo(0.3, 9);
    expect(up.redeemValue?.toNumber()).toBe(10);
    expect(report.netPnl.toNumber()).toBeCloseTo(-5.3, 9);
  });

  it('сделка по исходу без позиции не попадает в чужую строку', () => {
    const report = new PnlCalculator(logger).compute({
      positions: [position('Up', 'tok-up', true, 10, 4.9)],
      fills: [buy('tok-up', 'Up', 10, 0.1, 1000), buy('tok-down', 'Down', 20, 0.2, 2000)],
      fromDate: '2026-06-01',
      toDate: '2026-06-01',
    });
    expect(report.markets[0]!.fills).toHaveLength(1);
  });
});

describe('PNL-04: выплата не выдумывается при неполной истории', () => {
  it('лот куплен до окна, сделок в окне нет → «нет данных», а не 0 токенов и $0', () => {
    const report = new PnlCalculator(logger).compute({
      positions: [position('Up', 'tok-up', true, 10, 5)],
      fills: [],
      fromDate: '2026-06-01',
      toDate: '2026-06-01',
    });
    expect(report.markets[0]!.netShares).toBeNull();
    expect(report.markets[0]!.redeemValue).toBeNull();
  });

  it('куплено 10 до окна, продано 4 в окне → «нет данных», а не −4 и $0', () => {
    const sell: NormalizedFill = { ...buy('tok-up', 'Up', 4, 0, 1000), side: 'SELL', usdcSize: money(2) };
    const report = new PnlCalculator(logger).compute({
      positions: [position('Up', 'tok-up', true, 10, 3)],
      fills: [sell],
      fromDate: '2026-06-01',
      toDate: '2026-06-01',
    });
    expect(report.markets[0]!.redeemValue).toBeNull();
  });

  it('вся история в окне → выплата 10 × $1', () => {
    const report = new PnlCalculator(logger).compute({
      positions: [position('Up', 'tok-up', true, 10, 5)],
      fills: [buy('tok-up', 'Up', 10, 0, 1000)],
      fromDate: '2026-06-01',
      toDate: '2026-06-01',
    });
    expect(report.markets[0]!.redeemValue?.toNumber()).toBe(10);
  });

  it('роль публичной сделки неизвестна, а не TAKER', () => {
    const { liquidityRole: _role, ...publicFill } = buy('tok-up', 'Up', 10, 0, 1000);
    const report = new PnlCalculator(logger).compute({
      positions: [position('Up', 'tok-up', true, 10, 5)],
      fills: [publicFill],
      fromDate: '2026-06-01',
      toDate: '2026-06-01',
    });
    expect(report.markets[0]!.fills[0]!.liquidityRole).toBe('UNKNOWN');
  });
});

const OURS = '0xOurWallet';
const OTHER = '0xOtherWallet';

/** Сделка CLOB по умолчанию: наш TAKER BUY 20 по 0.50. */
function trade(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    id: 't1',
    conditionId: COND,
    tokenId: 'tok-up',
    owner: 'api-key-uuid',
    makerAddress: OURS,
    takerOrderId: 'o-taker',
    side: 'BUY',
    traderSide: 'TAKER',
    price: '0.5',
    size: '20',
    outcome: 'Up',
    status: 'CONFIRMED',
    feeRateBps: '0',
    bucketIndex: 0,
    transactionHash: '0xtx',
    makerOrders: [],
    matchedAt: '2026-06-01T00:00:00Z',
    updatedAt: '2026-06-01T00:00:00Z',
    ...overrides,
  };
}

/** Наша (или чужая) maker-заявка сделки. */
function makerOrder(address: string, side: string, amount: string): Record<string, unknown> {
  return {
    tokenId: 'tok-down',
    feeRateBps: '0',
    makerAddress: address,
    matchedAmount: amount,
    orderId: 'o-mk',
    outcome: 'Down',
    owner: 'api-key-uuid',
    price: '0.5',
    side,
  };
}

/** Клиент с одной страницей сделок. */
function tradesClient(trades: Record<string, unknown>[]): AccountTradesClient {
  return {
    async *listAccountTrades() {
      yield { items: trades as never };
    },
  } as unknown as AccountTradesClient;
}

/** Загружает сделки через аутентифицированный путь. */
async function fetchTrades(trades: Record<string, unknown>[]): Promise<{ fills: NormalizedFill[]; skipped: number }> {
  const fetcher = new TradesFetcher(tradesClient(trades), logger as never);
  const fills = await fetcher.fetchAll({ makerAddress: OURS, fromTs: 0, toTs: 2_000_000_000 });
  return { fills, skipped: fetcher.skippedWithoutOwnership };
}

describe('PNL-02: только сделки с доказанным владением', () => {
  it.each([
    ['MAKER без нашей заявки', trade({ traderSide: 'MAKER', makerAddress: OTHER, side: 'BUY', size: '100', makerOrders: [makerOrder(OTHER, 'SELL', '100')] })],
    ['MAKER с пустым makerOrders', trade({ traderSide: 'MAKER', makerAddress: OTHER, makerOrders: [] })],
    ['MAKER с нашей заявкой без исполнения', trade({ traderSide: 'MAKER', makerAddress: OTHER, makerOrders: [makerOrder(OURS, 'SELL', '0')] })],
    ['TAKER чужого кошелька', trade({ makerAddress: OTHER })],
  ])('%s → пропуск, а не чужая сторона сделки', async (_label, foreign) => {
    const { fills, skipped } = await fetchTrades([foreign]);
    expect(fills).toEqual([]);
    expect(skipped).toBe(1);
  });

  it('наш TAKER (адрес в другом регистре) и наша MAKER-заявка принимаются', async () => {
    const { fills, skipped } = await fetchTrades([
      trade({ id: 'taker', makerAddress: OURS.toUpperCase() }),
      trade({ id: 'maker', traderSide: 'MAKER', makerAddress: OTHER, makerOrders: [makerOrder(OURS, 'SELL', '8')] }),
    ]);
    expect(fills.map((fill) => [fill.liquidityRole, fill.side, fill.size.toNumber()])).toEqual([
      ['TAKER', 'BUY', 20],
      ['MAKER', 'SELL', 8],
    ]);
    expect(skipped).toBe(0);
  });
});

describe('PNL-03: суммы аутентифицированного пути — после комиссии', () => {
  // Документированная ставка: 20 × 0.07 × 0.5 × 0.5 = 0.35.
  it('TAKER SELL 20 по 0.50: перемещено 9.65, а не 10; комиссия 0.35', async () => {
    const { fills } = await fetchTrades([trade({ side: 'SELL' })]);
    expect(fills[0]!.usdcSize.toNumber()).toBeCloseTo(9.65, 9);
    expect(fills[0]!.feeUsdc?.toNumber()).toBeCloseTo(0.35, 9);
  });

  it('TAKER BUY 20 по 0.50: денежный поток −10.35, а не −10', async () => {
    const { fills } = await fetchTrades([trade({ side: 'BUY' })]);
    const report = new PnlCalculator(logger).compute({
      positions: [position('Up', 'tok-up', true, 20, 9.65)],
      fills,
      fromDate: '2026-06-01',
      toDate: '2026-06-01',
    });
    expect(report.markets[0]!.fills[0]!.cashFlow.toNumber()).toBeCloseTo(-10.35, 9);
    expect(report.markets[0]!.fills[0]!.fee?.toNumber()).toBeCloseTo(0.35, 9);
  });

  it('MAKER: ровно номинал, комиссии нет', async () => {
    const { fills } = await fetchTrades([
      trade({ traderSide: 'MAKER', makerAddress: OTHER, makerOrders: [makerOrder(OURS, 'SELL', '8')] }),
    ]);
    expect(fills[0]!.usdcSize.toNumber()).toBe(4);
    expect(fills[0]!.feeUsdc?.toNumber()).toBe(0);
  });
});

const FROM = Date.parse('2026-06-01T00:00:00Z') / 1000;
const TO = Date.parse('2026-06-01T23:59:59Z') / 1000;
const IN_PERIOD_MS = Date.parse('2026-06-01T12:00:00Z');

/** Клиент позиций с одной страницей закрытых и открытых. */
function positionsClient(closed: Record<string, unknown>[], open: Record<string, unknown>[] = []): PositionsClient {
  return {
    listClosedPositions: (async function* () {
      yield { items: closed, hasMore: false, nextCursor: undefined };
    }) as never,
    listPositions: (async function* () {
      yield { items: open, hasMore: false, nextCursor: undefined };
    }) as never,
  };
}

const FULL = {
  conditionId: COND,
  tokenId: 'tok-up',
  title: 'BTC',
  outcome: 'Up',
  outcomeIndex: 0,
  avgPrice: '0.5',
  totalBought: '10',
  realizedPnl: '5',
  curPrice: '1',
  timestamp: IN_PERIOD_MS,
};

describe('PNL-05: неполная позиция пропускается, а не превращается в нули', () => {
  const BROKEN: ReadonlyArray<readonly [keyof typeof FULL, null | undefined]> = [
    ['timestamp', undefined],
    ['timestamp', null],
    ['curPrice', null],
    ['realizedPnl', null],
    ['conditionId', null],
    ['avgPrice', null],
    ['tokenId', undefined],
  ];
  it.each(BROKEN)('%s = %s → позиция пропущена, отчёт не падает, соседняя сохранена', async (field, value) => {
    const broken = { ...FULL, tokenId: 'tok-broken', [field]: value };
    const fetcher = new PositionsFetcher(positionsClient([FULL, broken]), logger as never);
    const { positions, skipped } = await fetcher.fetchAll({ wallet: '0xw', fromTs: FROM, toTs: TO });

    expect(positions.map((p) => p.tokenId)).toEqual(['tok-up']);
    expect(skipped).toBe(1);
  });

  it('открытая позиция без котировки пропускается, а не оценивается по 0.0001', async () => {
    const fetcher = new PositionsFetcher(positionsClient([], [{ ...FULL, curPrice: null }]), logger as never);
    const { positions, skipped } = await fetcher.fetchAll({ wallet: '0xw', fromTs: FROM, toTs: TO, includeOpen: true });
    expect(positions).toEqual([]);
    expect(skipped).toBe(1);
  });

  it('число пропущенных доезжает до отчёта', () => {
    const report = new PnlCalculator(logger).compute({
      positions: [position('Up', 'tok-up', true, 10, 5)],
      fills: [],
      fromDate: '2026-06-01',
      toDate: '2026-06-01',
      skippedPositions: 2,
    });
    expect(report.skippedPositions).toBe(2);
  });
});
