/**
 * Принятие факта площадки и всё, что с портфелем бывает ПОСЛЕ него: новые
 * сделки, опоздавшие исполнения, откаты.
 *
 * @remarks
 * Главный риск — не сама коррекция, а следующее исполнение: принятая величина
 * уже могла его учесть. Поэтому почти каждый тест второй половины проверяет
 * одно и то же с новой стороны: одно исполнение не попадает в портфель дважды.
 */
import { describe, expect, it } from '@jest/globals';
import { Fill } from '@polymarket/fill';
import {
  AssetIdHelpers,
  accountIdFromWallet,
  asPositionId,
  parseWalletAddress,
  type AssetId,
  type FillId,
  type InstrumentId,
  type MarketId,
  type OrderId,
  type VenueId,
} from '@polymarket/ids';
import { TimestampService, type Timestamp } from '@polymarket/timestamp';
import {
  Fee,
  MoneyService,
  OutcomePriceService,
  QuantityService,
  type Money,
  type OutcomePrice,
  type Quantity,
} from '@polymarket/value-objects';
import { Balance } from '@polymarket/value-objects/balance';
import { Portfolio, type ApplyFillParams } from '../../src/Portfolio.js';
import {
  EMPTY_PORTFOLIO_BASELINE,
  fillPrecedesBaseline,
  findBaselineDifference,
  samePortfolioBaseline,
} from '../../src/portfolioBaseline.js';
import { samePortfolioState } from '../../src/portfolioState.js';
import {
  getTotalAttributedUnrealizedPnL,
  getTotalUnrealizedPnL,
  getTotalValue,
} from '../../src/services/PortfolioValuationService.js';
import { asPortfolioId } from '../../src/value-objects/index.js';

/** Разворачивает `Result` фикстуры: отказ здесь — дефект самого теста. */
function must<T>(result: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!result.ok) throw new Error(`fixture failed: ${String(result.error)}`);
  return result.value;
}

const ACCOUNT = accountIdFromWallet(parseWalletAddress('0x1234567890abcdef1234567890abcdef12345678')!);
const VENUE = 'POLYMARKET' as VenueId;
const UP_ID = '55695501845784092214174724531633766378641431459789650894538985540007126410391';
const DOWN_ID = '11195501845784092214174724531633766378641431459789650894538985540007126410392';
const token = (id: string): AssetId => ({ type: 'POLYMARKET_CTF_TOKEN', tokenId: id }) as unknown as AssetId;
const UP = UP_ID as InstrumentId;
const DOWN = DOWN_ID as InstrumentId;
const POSITION = asPositionId('position-1')!;

const T0 = 1_700_000_000_000;
const at = (seconds: number): Timestamp => must(TimestampService.create(T0 + seconds * 1000));
const pusd = (value: string): Money => must(MoneyService.create(value, 'pUSD'));
const qty = (value: string): Quantity => must(QuantityService.create(value));
const price = (value: string): OutcomePrice => must(OutcomePriceService.create(value));

/** Сделка UP (или DOWN) в pUSD. */
const fill = (id: string, side: 'BUY' | 'SELL', size: string, px: string, seconds: number, instrument = UP_ID): Fill =>
  must(
    Fill.create({
      id: id as unknown as FillId,
      orderId: `order-${id}` as unknown as OrderId,
      accountId: ACCOUNT,
      venueId: VENUE,
      marketId: 'market-1' as unknown as MarketId,
      tokenId: token(instrument),
      settlementAssetId: AssetIdHelpers.PUSD,
      price: price(px),
      size: qty(size),
      side,
      timestamp: at(seconds),
      fee: Fee.zero(AssetIdHelpers.PUSD),
    }),
  );

/** Портфель без позиций. */
const cash = (available: string, reserved = '0'): Portfolio =>
  must(
    Portfolio.create({
      id: asPortfolioId('portfolio'),
      accountId: ACCOUNT,
      balance: Balance.of(pusd(available), pusd(reserved), ACCOUNT, VENUE),
    }),
  );

/** Применяет сделку тем же путём, что живой контур: резерв → исполнение. */
function trade(portfolio: Portfolio, executed: Fill, extra: Partial<ApplyFillParams> = {}): Portfolio {
  if (executed.side === 'BUY') {
    const notional = pusd(executed.getNotional().amount().value().toString());
    return must(must(portfolio.reserveForOrder(notional)).applyFill(executed, { positionId: POSITION, reservedNotional: notional, ...extra }));
  }
  const reserved = must(portfolio.reserveTokens(UP, executed.size));
  return must(reserved.applyFill(executed, { positionId: POSITION, ...extra }));
}

/** 8 токенов UP по 0.50, 96 pUSD. */
const holding = (): Portfolio => trade(cash('100'), fill('a', 'BUY', '8', '0.5', 0));

const adoptUp = (portfolio: Portfolio, quantity: string, seconds: number): Portfolio =>
  must(portfolio.adoptInstrumentQuantity({ asset: token(UP_ID), quantity: qty(quantity), observedAt: at(seconds), positionId: POSITION }));

/** Деньги и токены одной строкой: всего/свободно/резерв | количество/свободно/резерв. */
const shape = (portfolio: Portfolio): string => {
  const { balance } = portfolio;
  const tokens = portfolio.tokenBalances.get(UP);
  return [
    `${balance.total().value()}/${balance.available().value()}/${balance.reserved().value()}`,
    `${portfolio.getPosition(UP)?.quantity.value() ?? '-'}/${tokens?.available().value() ?? '-'}/${tokens?.reserved().value() ?? '-'}`,
  ].join(' | ');
};

describe('Portfolio: принятие факта площадки', () => {
  describe('adoptCollateralTotal()', () => {
    it('депозит: растёт свободное, резерв под заявкой не тронут', () => {
      expect(shape(must(cash('70', '30').adoptCollateralTotal(pusd('150'), at(1))))).toBe('150/120/30 | -/-/-');
    });

    it('вывод: уменьшается свободное', () => {
      expect(shape(must(cash('70', '30').adoptCollateralTotal(pusd('70'), at(1))))).toBe('70/40/30 | -/-/-');
    });

    it('резерв не помещается — отказ, а не отрицательный остаток и не урезанное обязательство', () => {
      const before = cash('70', '30');
      const result = before.adoptCollateralTotal(pusd('20'), at(1));
      expect(result.ok).toBe(false);
      expect(shape(before)).toBe('100/70/30 | -/-/-');
    });

    it('это не доход: позиции, их лоты и PnL прежние', () => {
      const before = holding();
      const after = must(before.adoptCollateralTotal(pusd('500'), at(5)));
      expect(after.getPosition(UP)).toBe(before.getPosition(UP));
      expect(after.isRealizedPnLComplete(UP)).toBe(true);
    });

    it('другая валюта и наблюдение старше принятого отвергаются', () => {
      expect(cash('100').adoptCollateralTotal(must(MoneyService.create('100', 'USDC')), at(1)).ok).toBe(false);
      const adopted = must(cash('100').adoptCollateralTotal(pusd('150'), at(5)));
      expect(adopted.adoptCollateralTotal(pusd('160'), at(4)).ok).toBe(false);
      expect(adopted.adoptCollateralTotal(pusd('160'), at(5)).ok).toBe(true);
    });
  });

  describe('adoptInstrumentQuantity()', () => {
    it('позиции не было: появляется из одного неизвестного инвентаря, деньги не меняются', () => {
      const adopted = adoptUp(cash('100'), '10', 5);
      const position = adopted.getPosition(UP)!;
      expect(shape(adopted)).toBe('100/100/0 | 10/10/0');
      expect(position.costBasisStatus).toBe('UNKNOWN');
      expect(position.openedAt.equals(at(5))).toBe(true);
    });

    it('heldSince: токены доказуемо были раньше наблюдения — позиция открыта тогда, граница прежняя', () => {
      const params = { asset: token(UP_ID), quantity: qty('10'), observedAt: at(60), positionId: POSITION };
      const adopted = must(cash('100').adoptInstrumentQuantity({ ...params, heldSince: at(10) }));
      const position = adopted.getPosition(UP);
      expect(position?.openedAt.equals(at(10))).toBe(true);
      expect(position?.unattributed?.observedAt.equals(at(60))).toBe(true);
      expect(adopted.baseline.instruments.get(UP)?.observedAt.equals(at(60))).toBe(true);
      // Факт из будущего наблюдению противоречит.
      expect(cash('100').adoptInstrumentQuantity({ ...params, heldSince: at(61) }).ok).toBe(false);
      // Открытую позицию он не передатирует.
      const grown = must(holding().adoptInstrumentQuantity({ ...params, heldSince: at(10) }));
      expect(grown.getPosition(UP)?.openedAt.equals(at(0))).toBe(true);
    });

    it('рост: 8 известных + 2 неизвестных; уменьшение: всё неизвестное', () => {
      expect(adoptUp(holding(), '10', 5).getPosition(UP)?.attributedQuantity.value().toString()).toBe('8');
      expect(adoptUp(holding(), '7', 5).getPosition(UP)?.unattributedQuantity.value().toString()).toBe('7');
    });

    it('резерв под SELL сохраняется; не помещается — отказ', () => {
      const selling = must(holding().reserveTokens(UP, qty('5')));
      expect(shape(adoptUp(selling, '10', 5))).toBe('96/96/0 | 10/5/5');
      expect(shape(adoptUp(selling, '5', 5))).toBe('96/96/0 | 5/0/5');
      expect(selling.adoptInstrumentQuantity({ asset: token(UP_ID), quantity: qty('4'), observedAt: at(5), positionId: POSITION }).ok).toBe(false);
    });

    it('ноль: позиции и токенов нет, а неполнота PnL и граница остались', () => {
      const gone = adoptUp(holding(), '0', 5);
      expect(shape(gone)).toBe('96/96/0 | -/-/-');
      expect(gone.isRealizedPnLComplete(UP)).toBe(false);
      expect(gone.baseline.instruments.get(UP)?.observedAt.equals(at(5))).toBe(true);
      // Новая позиция собственной истории не портит, но итог инструмента неполон навсегда.
      const reopened = trade(gone, fill('n', 'BUY', '3', '0.4', 6));
      expect(reopened.getPosition(UP)?.realizedPnLComplete).toBe(true);
      expect(reopened.isRealizedPnLComplete(UP)).toBe(false);
    });

    it('токены вернулись после неполного закрытия: прошлый итог полным не становится', () => {
      const gone = adoptUp(holding(), '0', 60);
      expect(gone.isRealizedPnLComplete(UP)).toBe(false);
      expect(adoptUp(gone, '5', 120).isRealizedPnLComplete(UP)).toBe(false);
    });

    it('то же количество: позиция прежняя, граница сдвинута', () => {
      const before = holding();
      const after = adoptUp(before, '8', 5);
      expect(after.getPosition(UP)).toBe(before.getPosition(UP));
      expect(samePortfolioState(before, after)).toBe(false);
    });

    it('наблюдение старше принятого отвергается', () => {
      const result = adoptUp(holding(), '10', 5).adoptInstrumentQuantity({
        asset: token(UP_ID), quantity: qty('11'), observedAt: at(4), positionId: POSITION,
      });
      expect(result.ok).toBe(false);
    });

    it('позиция с неизвестным инвентарём без границы — не портфель', () => {
      const adopted = adoptUp(holding(), '10', 5);
      const { id, accountId, balance, positions, tokenBalances, baseline } = adopted;
      expect(Portfolio.create({ id, accountId, balance, positions, tokenBalances }).ok).toBe(false);
      expect(Portfolio.create({ id, accountId, balance, positions, tokenBalances, baseline }).ok).toBe(true);
    });

    it('граница раньше самого неизвестного инвентаря — не портфель: сделка между ними учлась бы дважды', () => {
      const { id, accountId, balance, positions, tokenBalances } = adoptUp(holding(), '10', 5);
      const withBoundary = (seconds: number) =>
        Portfolio.create({
          id, accountId, balance, positions, tokenBalances,
          baseline: { collateralObservedAt: undefined, instruments: new Map([[UP, { observedAt: at(seconds), realizedPnLComplete: true }]]) },
        });
      expect(withBoundary(4).ok).toBe(false);
      expect(withBoundary(5).ok).toBe(true);
      expect(withBoundary(6).ok).toBe(true);
    });

    it('граница принадлежит портфелю: изменить её через переданный объект нельзя', () => {
      const { id, accountId, balance, positions, tokenBalances } = adoptUp(holding(), '10', 5);
      const entry = { observedAt: at(5), realizedPnLComplete: false };
      const restored = must(
        Portfolio.create({
          id, accountId, balance, positions, tokenBalances,
          baseline: { collateralObservedAt: undefined, instruments: new Map([[UP, entry]]) },
        }),
      );
      entry.realizedPnLComplete = true;
      entry.observedAt = at(1);
      expect(restored.isRealizedPnLComplete(UP)).toBe(false);
      expect(restored.baseline.instruments.get(UP)?.observedAt.equals(at(5))).toBe(true);
    });
  });

  describe('сделки после принятия', () => {
    it('новая покупка: лот с ценой, деньги списаны', () => {
      const bought = trade(adoptUp(holding(), '10', 5), fill('b', 'BUY', '4', '0.6', 6));
      expect(shape(bought)).toBe('93.6/93.6/0 | 14/14/0');
      expect(bought.getPosition(UP)?.lots).toHaveLength(2);
      expect(bought.getPosition(UP)?.unattributedQuantity.value().toString()).toBe('2');
    });

    it('продажа из полностью неизвестного: деньги и токены точны, PnL помечен неполным', () => {
      const sold = trade(adoptUp(cash('100'), '10', 5), fill('s', 'SELL', '4', '0.9', 6));
      expect(shape(sold)).toBe('103.6/103.6/0 | 6/6/0');
      expect(sold.isRealizedPnLComplete(UP)).toBe(false);
    });

    it('продажа ВСЕГО смешанного: позиция удалена, но итог не выглядит полным', () => {
      const sold = trade(adoptUp(holding(), '10', 5), fill('s', 'SELL', '10', '0.9', 6));
      expect(shape(sold)).toBe('105/105/0 | -/-/-');
      expect(sold.getPosition(UP)).toBeUndefined();
      expect(sold.isRealizedPnLComplete(UP)).toBe(false);
    });

    it('обычная продажа позиции без неизвестного: итог полон', () => {
      expect(trade(holding(), fill('s', 'SELL', '8', '0.9', 6)).isRealizedPnLComplete(UP)).toBe(true);
    });
  });

  describe('опоздавшее исполнение', () => {
    const late = fill('late', 'BUY', '2', '0.5', 3);

    it('8 → принято 10 → дошла настоящая покупка 2: НЕ становится 12', () => {
      const adopted = adoptUp(holding(), '10', 5);
      const reserved = must(adopted.reserveForOrder(pusd('1')));
      const result = reserved.applyFill(late, { positionId: POSITION, reservedNotional: pusd('1') });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.context).toMatchObject({ reason: 'FILL_PRECEDES_BASELINE', boundary: 'INSTRUMENT' });
      expect(shape(adopted)).toBe('96/96/0 | 10/10/0');
    });

    it('ровно в момент наблюдения денег — тоже не позже', () => {
      const adopted = must(cash('100').adoptCollateralTotal(pusd('150'), at(60)));
      const funded = must(adopted.reserveForOrder(pusd('1')));
      const params = { positionId: POSITION, reservedNotional: pusd('1') };
      expect(funded.applyFill(fill('edge', 'BUY', '2', '0.5', 60), params).ok).toBe(false);
      expect(funded.applyFill(fill('next', 'BUY', '2', '0.5', 61), params).ok).toBe(true);
    });

    it('ровно в момент наблюдения — тоже не позже', () => {
      const adopted = must(adoptUp(holding(), '10', 5).reserveForOrder(pusd('1')));
      const params = { positionId: POSITION, reservedNotional: pusd('1') };
      expect(adopted.applyFill(fill('edge', 'BUY', '2', '0.5', 5), params).ok).toBe(false);
      expect(adopted.applyFill(fill('next', 'BUY', '2', '0.5', 6), params).ok).toBe(true);
    });

    it('10 → принят ноль (redeem) → опоздавшая покупка не открывает позицию заново', () => {
      const gone = must(adoptUp(holding(), '0', 5).reserveForOrder(pusd('1')));
      expect(gone.applyFill(late, { positionId: POSITION, reservedNotional: pusd('1') }).ok).toBe(false);
    });

    it('принятые деньги закрывают сделки ЛЮБОГО инструмента', () => {
      const adopted = must(must(cash('100').adoptCollateralTotal(pusd('150'), at(5))).reserveForOrder(pusd('1')));
      const result = adopted.applyFill(fill('d', 'BUY', '2', '0.5', 3, DOWN_ID), { positionId: POSITION, reservedNotional: pusd('1') });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.context).toMatchObject({ boundary: 'COLLATERAL' });
    });

    it('принятое количество одного токена другой не закрывает', () => {
      expect(fillPrecedesBaseline(adoptUp(holding(), '10', 5).baseline, DOWN, at(3))).toBeUndefined();
    });

    it('площадка доказала обратное — применяется обычным путём, лот с настоящей ценой', () => {
      const applied = trade(adoptUp(holding(), '10', 5), late, { beyondBaseline: 'PROVEN_BY_VENUE' });
      expect(shape(applied)).toBe('95/95/0 | 12/12/0');
      expect(applied.getPosition(UP)?.attributedQuantity.value().toString()).toBe('10');
    });
  });

  describe('откат исполнения, которое раньше коррекции', () => {
    const second = fill('b', 'BUY', '2', '0.6', 2);

    it('принятое количество: прежние лоты не возвращаются даже с доказательством', () => {
      const before = holding();
      const applied = trade(before, second);
      const adopted = adoptUp(applied, '7', 5);

      expect(adopted.revertFill(second, before.getPosition(UP)).ok).toBe(false);
      expect(adopted.revertFill(second, before.getPosition(UP), { beyondBaseline: 'PROVEN_BY_VENUE' }).ok).toBe(false);
      expect(shape(adopted)).toBe('94.8/94.8/0 | 7/7/0');
    });

    it('принят ноль: «позиции нет» неотличимо от «её закрыла эта продажа» — повтор один ошибся бы', () => {
      const before = holding();
      const closing = fill('s', 'SELL', '8', '0.9', 2);
      const closed = trade(before, closing);
      const adopted = adoptUp(closed, '0', 5);

      // Без границы повтор совпал бы: позиции нет ни там, ни там.
      expect(closed.revertFill(closing, before.getPosition(UP)).ok).toBe(true);
      expect(adopted.revertFill(closing, before.getPosition(UP), { beyondBaseline: 'PROVEN_BY_VENUE' }).ok).toBe(false);
    });

    it('приняты только деньги: без доказательства — отказ, с ним — точный откат', () => {
      const before = holding();
      const adopted = must(trade(before, second).adoptCollateralTotal(pusd('200'), at(5)));

      expect(adopted.revertFill(second, before.getPosition(UP)).ok).toBe(false);
      const reverted = must(adopted.revertFill(second, before.getPosition(UP), { beyondBaseline: 'PROVEN_BY_VENUE' }));
      expect(shape(reverted)).toBe('201.2/201.2/0 | 8/8/0');
    });

    it('исполнение ПОСЛЕ границы откатывается как обычно, неизвестный инвентарь на месте', () => {
      const adopted = adoptUp(holding(), '10', 5);
      const later = fill('s', 'SELL', '3', '0.9', 6);
      const reverted = must(trade(adopted, later).revertFill(later, adopted.getPosition(UP)));
      expect(samePortfolioState(reverted, adopted)).toBe(true);
    });
  });

  describe('оценка', () => {
    const quotes = (): OutcomePrice => price('0.6');

    it('рыночная стоимость от себестоимости не зависит; PnL неизвестен, а не ноль', () => {
      const positions = [...adoptUp(holding(), '10', 5).getPositions()];
      expect(getTotalValue(positions, quotes, 'pUSD').value().toString()).toBe('6');
      expect(getTotalUnrealizedPnL(positions, quotes)).toBeUndefined();
      expect(getTotalAttributedUnrealizedPnL(positions, quotes).value().toString()).toBe('0.8');
    });

    it('позиция без котировки суммы не портит, как и раньше', () => {
      const positions = [...adoptUp(holding(), '10', 5).getPositions()];
      expect(getTotalUnrealizedPnL(positions, () => undefined)?.isZero()).toBe(true);
      expect(getTotalUnrealizedPnL([...holding().getPositions()], quotes)?.value().toString()).toBe('0.8');
    });
  });

  describe('сравнение границ', () => {
    const empty = EMPTY_PORTFOLIO_BASELINE;
    const adopted = adoptUp(holding(), '10', 5).baseline;

    it('потерянная или отодвинутая назад граница — REGRESSED, новая — ADVANCED', () => {
      expect(findBaselineDifference(adopted, empty)?.direction).toBe('REGRESSED');
      expect(findBaselineDifference(empty, adopted)?.direction).toBe('ADVANCED');
      expect(findBaselineDifference(empty, adopted, 'REGRESSED')).toBeUndefined();
      expect(findBaselineDifference(adoptUp(holding(), '10', 9).baseline, adopted)?.direction).toBe('REGRESSED');
      expect(findBaselineDifference(adopted, adopted)).toBeUndefined();
    });

    it('сдвиг одной границы вперёд не прячет регресса другой', () => {
      const both = (up: number, down: number) => ({
        collateralObservedAt: at(up),
        instruments: new Map([
          [UP, { observedAt: at(up), realizedPnLComplete: true }],
          [DOWN, { observedAt: at(down), realizedPnLComplete: true }],
        ]),
      });
      expect(findBaselineDifference(both(6, 6), both(9, 3), 'REGRESSED')).toEqual({ subject: String(DOWN), direction: 'REGRESSED' });
    });

    it('collateral сравнивается отдельно', () => {
      const money = must(cash('100').adoptCollateralTotal(pusd('150'), at(5))).baseline;
      expect(findBaselineDifference(money, empty)).toEqual({ subject: 'COLLATERAL', direction: 'REGRESSED' });
      expect(samePortfolioBaseline(money, empty)).toBe(false);
    });

    it('неполнота PnL закрытой позиции не «проходит»', () => {
      const incomplete = adoptUp(holding(), '0', 5).baseline;
      const complete = adoptUp(cash('100'), '0', 5).baseline;
      expect(findBaselineDifference(incomplete, complete)?.direction).toBe('REGRESSED');
      // Обратное — обычная продажа из неизвестного: границу она не двигает.
      expect(findBaselineDifference(complete, incomplete)).toBeUndefined();
      expect(samePortfolioBaseline(incomplete, complete)).toBe(false);
    });
  });
});
