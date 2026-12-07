/**
 * `Portfolio.revertFill` — точный откат исполнения.
 *
 * @remarks
 * Откат проверяется против самого `applyFill`: портфель после
 * `applyFill → revertFill` обязан совпасть с исходным по `samePortfolioState`,
 * включая лоты, их комиссии и реализованный PnL. Встречная сделка этого не
 * даёт — она оставила бы новый лот по цене продажи.
 */
import { describe, it, expect } from '@jest/globals';
import { Portfolio } from '../../src/Portfolio.js';
import { samePortfolioState } from '../../src/portfolioState.js';
import { asPortfolioId } from '../../src/value-objects/index.js';
import { Balance } from '@polymarket/value-objects/balance';
import { TokenBalance } from '@polymarket/value-objects/token-balance';
import {
  AssetQuantity,
  Fee,
  MoneyService,
  OutcomePriceService,
  QuantityService,
  type Money,
} from '@polymarket/value-objects';
import {
  AssetIdHelpers,
  accountIdFromWallet,
  asPositionId,
  parseWalletAddress,
  type AccountId,
  type AssetId,
  type FillId,
  type InstrumentId,
  type MarketId,
  type OrderId,
  type PositionId,
  type VenueId,
} from '@polymarket/ids';
import { TimestampService, type Timestamp } from '@polymarket/timestamp';
import { Fill } from '@polymarket/fill';
import { Position, PositionLot } from '@polymarket/position';

// ==================== Хелперы ====================

/** Разворачивает `Result` фикстуры: отказ здесь — дефект самого теста. */
function must<T>(result: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!result.ok) throw new Error(`fixture failed: ${String(result.error)}`);
  return result.value;
}

function wallet(address: string): AccountId {
  const parsed = parseWalletAddress(address);
  if (parsed === undefined) throw new Error('fixture failed: wallet');
  return accountIdFromWallet(parsed);
}

const ACCOUNT = wallet('0x1234567890abcdef1234567890abcdef12345678');
const STRANGER = wallet('0xabcdefabcdefabcdefabcdefabcdefabcdefabcd');
const VENUE = 'POLYMARKET' as VenueId;
const TOKEN_ID = '55695501845784092214174724531633766378641431459789650894538985540007126410391';
const TOKEN = { type: 'POLYMARKET_CTF_TOKEN', tokenId: TOKEN_ID } as unknown as AssetId;
const INSTRUMENT = TOKEN_ID as InstrumentId;
const POSITION_ID = must({ ok: true, value: asPositionId('position-1') as PositionId });

function ts(ms: number): Timestamp {
  return must(TimestampService.create(ms));
}

function pusd(value: string): Money {
  return must(MoneyService.create(value, 'pUSD'));
}

/** Исполнение в pUSD (комиссия — в pUSD, как у тейкера Polymarket). */
function fill(params: {
  readonly id: string;
  readonly side: 'BUY' | 'SELL';
  readonly size: string;
  readonly price: string;
  readonly fee?: string;
  readonly at: number;
  readonly account?: AccountId;
}): Fill {
  const asset = AssetIdHelpers.PUSD;
  return must(
    Fill.create({
      id: params.id as unknown as FillId,
      orderId: 'order-1' as unknown as OrderId,
      accountId: params.account ?? ACCOUNT,
      venueId: VENUE,
      marketId: 'market-1' as unknown as MarketId,
      tokenId: TOKEN,
      settlementAssetId: asset,
      price: must(OutcomePriceService.create(params.price)),
      size: must(QuantityService.create(params.size)),
      side: params.side,
      timestamp: ts(params.at),
      fee:
        params.fee === undefined
          ? Fee.zero(asset)
          : Fee.of(new AssetQuantity(asset, must(QuantityService.create(params.fee)))),
    }),
  );
}

/** Портфель без позиций. */
function cash(available: string, reserved = '0'): Portfolio {
  return must(
    Portfolio.create({
      id: asPortfolioId('portfolio-revert'),
      accountId: ACCOUNT,
      balance: Balance.of(pusd(available), pusd(reserved), ACCOUNT, VENUE),
    }),
  );
}

/** Портфель с позицией из двух лотов: 10 @ 0.40 (комиссия 0.1) и 10 @ 0.60. */
function holding(available = '100'): Portfolio {
  const lots = [
    PositionLot.create({
      quantity: must(QuantityService.create('10')),
      entryPrice: must(OutcomePriceService.create('0.4')),
      timestamp: ts(1_000),
      fee: Fee.of(new AssetQuantity(AssetIdHelpers.PUSD, must(QuantityService.create('0.1')))),
    }),
    PositionLot.create({
      quantity: must(QuantityService.create('10')),
      entryPrice: must(OutcomePriceService.create('0.6')),
      timestamp: ts(2_000),
    }),
  ];
  const position = must(
    Position.create({
      id: POSITION_ID,
      accountId: ACCOUNT,
      instrumentId: INSTRUMENT,
      asset: TOKEN,
      side: 'LONG',
      openedAt: ts(1_000),
      lots,
    }),
  );
  return must(
    Portfolio.create({
      id: asPortfolioId('portfolio-revert'),
      accountId: ACCOUNT,
      balance: Balance.of(pusd(available), pusd('0'), ACCOUNT, VENUE),
      positions: new Map([[INSTRUMENT, position]]),
      tokenBalances: new Map([
        [INSTRUMENT, TokenBalance.of(INSTRUMENT, must(QuantityService.create('20')), must(QuantityService.create('0')), ACCOUNT, VENUE)],
      ]),
    }),
  );
}

/** Покупка нормальным путём: резерв под номинал и его потребление. */
function bought(start: Portfolio, buy: Fill): Portfolio {
  const notional = pusd(buy.getNotional().amount().value().toString());
  return must(must(start.reserveForOrder(notional)).applyFill(buy, { positionId: POSITION_ID, reservedNotional: notional }));
}

/** Продажа нормальным путём: резерв токенов и его потребление. */
function sold(start: Portfolio, sell: Fill): Portfolio {
  return must(must(start.reserveTokens(INSTRUMENT, sell.size)).applyFill(sell, { positionId: POSITION_ID }));
}

function summary(portfolio: Portfolio) {
  const position = portfolio.getPosition(INSTRUMENT);
  return {
    available: portfolio.balance.available().value().toString(),
    reserved: portfolio.balance.reserved().value().toString(),
    tokens: portfolio.availableTokens(INSTRUMENT).value().toString(),
    lots: position?.lots.map((lot) => `${lot.quantity.value().toString()}@${lot.entryPrice.value().toString()}`) ?? [],
    realizedPnL: position?.realizedPnL.value().toString(),
  };
}

// ==================== Тесты ====================

describe('Portfolio.revertFill: позиция возвращается в состояние ДО исполнения', () => {
  it('BUY, открывший позицию, с комиссией: позиции нет, деньги возвращены вместе с комиссией', () => {
    const start = cash('100');
    const buy = fill({ id: 'buy-1', side: 'BUY', size: '20', price: '0.6', fee: '0.5', at: 3_000 });
    const after = bought(start, buy);
    expect(summary(after)).toMatchObject({ available: '87.5', reserved: '0', tokens: '20', lots: ['20@0.6'] });

    const reverted = must(after.revertFill(buy, undefined));

    expect(summary(reverted)).toMatchObject({ available: '100', reserved: '0', tokens: '0', lots: [] });
    expect(reverted.hasPosition(INSTRUMENT)).toBe(false);
    expect(samePortfolioState(reverted, start)).toBe(true);
  });

  it('BUY в существующую позицию: лот исполнения уходит, прежние лоты и история — как были', () => {
    const start = holding();
    const buy = fill({ id: 'buy-2', side: 'BUY', size: '5', price: '0.7', at: 3_000 });
    const after = bought(start, buy);

    const reverted = must(after.revertFill(buy, start.getPosition(INSTRUMENT)));

    expect(samePortfolioState(reverted, start)).toBe(true);
  });

  it('SELL по FIFO: закрытые лоты, их комиссии и реализованный PnL восстановлены, а не куплены заново', () => {
    const start = holding();
    // 15 @ 0.7 закрывают лот 10 @ 0.4 целиком и 5 из лота 10 @ 0.6
    const sell = fill({ id: 'sell-1', side: 'SELL', size: '15', price: '0.7', fee: '0.2', at: 3_000 });
    const after = sold(start, sell);
    expect(summary(after)).toMatchObject({ available: '110.3', lots: ['5@0.6'], realizedPnL: '3.5' });

    const reverted = must(after.revertFill(sell, start.getPosition(INSTRUMENT)));

    expect(summary(reverted)).toMatchObject({ available: '100', tokens: '20', lots: ['10@0.4', '10@0.6'], realizedPnL: '0' });
    expect(samePortfolioState(reverted, start)).toBe(true);
  });

  it('SELL, закрывший позицию целиком: позиция возвращается из закрытой', () => {
    const start = holding();
    const sell = fill({ id: 'sell-all', side: 'SELL', size: '20', price: '0.5', at: 3_000 });
    const after = sold(start, sell);
    expect(after.hasPosition(INSTRUMENT)).toBe(false);

    const reverted = must(after.revertFill(sell, start.getPosition(INSTRUMENT)));

    expect(samePortfolioState(reverted, start)).toBe(true);
  });
});

describe('Portfolio.revertFill: недоказуемый откат — отказ, состояние не меняется', () => {
  it('после исполнения позицию меняло следующее исполнение — «позиция до» уже ничего не доказывает', () => {
    const start = holding();
    const buy = fill({ id: 'buy-3', side: 'BUY', size: '5', price: '0.7', at: 3_000 });
    const later = fill({ id: 'sell-2', side: 'SELL', size: '3', price: '0.8', at: 4_000 });
    const after = sold(bought(start, buy), later);

    const reverted = after.revertFill(buy, start.getPosition(INSTRUMENT));

    expect(reverted.ok).toBe(false);
    if (!reverted.ok) expect(reverted.error.message).toContain('changed after fill buy-3');
    expect(summary(after)).toMatchObject({ lots: ['7@0.4', '10@0.6', '5@0.7'] });
  });

  it('подставленная «позиция до», из которой это исполнение не получается, → отказ', () => {
    const start = holding();
    const buy = fill({ id: 'buy-4', side: 'BUY', size: '5', price: '0.7', at: 3_000 });
    const after = bought(start, buy);

    expect(after.revertFill(buy, undefined).ok).toBe(false);
  });

  it('SELL без позиции до исполнения → отказ: продавать было нечего', () => {
    const sell = fill({ id: 'sell-3', side: 'SELL', size: '5', price: '0.7', at: 3_000 });
    expect(cash('100').revertFill(sell, undefined).ok).toBe(false);
  });

  it('откат SELL списывает выручку fail-closed: денег уже нет — отказ, а не зажим в ноль', () => {
    const start = holding('0');
    const sell = fill({ id: 'sell-4', side: 'SELL', size: '10', price: '0.5', at: 3_000 });
    const after = sold(start, sell);
    const spent = must(after.reserveForOrder(pusd('5')));

    const reverted = spent.revertFill(sell, start.getPosition(INSTRUMENT));

    expect(reverted.ok).toBe(false);
    expect(summary(spent)).toMatchObject({ available: '0', reserved: '5' });
  });

  it('резерв токенов больше количества после отката → отказ: резерв без токенов не держится', () => {
    const start = cash('100');
    const buy = fill({ id: 'buy-5', side: 'BUY', size: '20', price: '0.5', at: 3_000 });
    const reservedTokens = must(bought(start, buy).reserveTokens(INSTRUMENT, must(QuantityService.create('5'))));

    expect(reservedTokens.revertFill(buy, undefined).ok).toBe(false);
  });

  it('чужое исполнение → отказ до арифметики', () => {
    const foreign = fill({ id: 'buy-6', side: 'BUY', size: '5', price: '0.5', at: 3_000, account: STRANGER });
    const reverted = holding().revertFill(foreign, undefined);
    expect(reverted.ok).toBe(false);
    if (!reverted.ok) expect(reverted.error.message).toContain('revertFill: fill belongs to a different account');
  });
});

describe('Portfolio.applyFill BUY: резервация снимается, оплачивается поток сделки (ACC-04)', () => {
  /** Резерв по цене ЗАЯВКИ (лимит 0.80 × 10 = 8), исполнение по лучшей цене. */
  function reservedAtLimit(): Portfolio {
    return must(cash('100').reserveForOrder(pusd('8')));
  }

  it('BUY 10 по 0.50 из лимита 0.80: total 95, а не 92; available 95, reserved 0', () => {
    const buy = fill({ id: 'improved', side: 'BUY', size: '10', price: '0.5', at: 3_000 });
    const after = must(reservedAtLimit().applyFill(buy, { positionId: POSITION_ID, reservedNotional: pusd('8') }));

    expect(summary(after)).toMatchObject({ available: '95', reserved: '0', tokens: '10' });
  });

  it('apply → revert возвращает total к исходному: 100, а не 97', () => {
    const start = reservedAtLimit();
    const buy = fill({ id: 'improved', side: 'BUY', size: '10', price: '0.5', fee: '0.1', at: 3_000 });
    const after = must(start.applyFill(buy, { positionId: POSITION_ID, reservedNotional: pusd('8') }));
    expect(summary(after)).toMatchObject({ available: '94.9', reserved: '0' });

    const reverted = must(after.revertFill(buy, undefined));
    // Резервацию заявки откат не восстанавливает — ей владеет вызывающий.
    expect(summary(reverted)).toMatchObject({ available: '100', reserved: '0', tokens: '0' });
  });

  it('частичное исполнение с улучшением: снимается доля резерва, остаток ждёт неисполненный объём', () => {
    // Лимит 0.80 × 10 = 8 зарезервировано; исполнено 4 по 0.50 → снимается 3.2.
    const buy = fill({ id: 'partial', side: 'BUY', size: '4', price: '0.5', at: 3_000 });
    const after = must(reservedAtLimit().applyFill(buy, { positionId: POSITION_ID, reservedNotional: pusd('3.2') }));

    expect(summary(after)).toMatchObject({ available: '93.2', reserved: '4.8', tokens: '4' });
  });

  it('недостаточно резерва — отказ без изменения состояния', () => {
    const start = must(cash('100').reserveForOrder(pusd('1')));
    const buy = fill({ id: 'over', side: 'BUY', size: '10', price: '0.5', at: 3_000 });
    const before = summary(start);
    const applied = start.applyFill(buy, { positionId: POSITION_ID, reservedNotional: pusd('8') });
    expect(applied.ok).toBe(false);
    // Экземпляр неизменяем: отказ не мутировал ни деньги, ни позицию.
    expect(summary(start)).toEqual(before);
    expect(before).toMatchObject({ available: '99', reserved: '1', tokens: '0' });
  });
});
