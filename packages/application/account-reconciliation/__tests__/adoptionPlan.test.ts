/**
 * План принятия необъяснённой величины и судьба сделок вокруг неё.
 *
 * @remarks
 * Каждая коррекция проверяется замыканием: применить её к снимку и сверить с
 * ТЕМ ЖЕ состоянием площадки ещё раз. План, после которого расхождение
 * осталось, исправлением не является, как бы правдоподобно он ни выглядел.
 */
import { describe, expect, it } from '@jest/globals';
import type { AccountFillRecord, AccountStateSnapshot } from '@polymarket/account-state';
import type { Fill } from '@polymarket/fill';
import type { AssetId } from '@polymarket/ids';
import { asPositionId } from '@polymarket/ids';
import type { Order } from '@polymarket/order';
import type { Portfolio } from '@polymarket/portfolio';
import {
  planAccountCorrection,
  type AccountCorrectionPlan,
  type AccountStateMatchInput,
  type AuthoritativeAccountState,
} from '../src/index.js';
import {
  DOWN,
  MARKET_B,
  OTHER,
  OTHER_SCOPE,
  SCOPE,
  UP,
  fill,
  input,
  instrumentOf,
  localOrder,
  money,
  must,
  portfolio,
  qty,
  record,
  snapshot,
  venue,
  venueFill,
  venueOpenOrder,
} from './helpers/matcherFixtures.js';
import { at, BOUNDARY, confirmed, FIRST_SEEN, OBSERVED_FROM, pass } from './helpers/persistence.js';
import { afterFill, cash, history } from './helpers/planFixtures.js';

const POSITION = asPositionId('position-adopted')!;

type Correction = Extract<AccountCorrectionPlan, { kind: 'CORRECTION' }>;

/** План по входу с двумя независимыми наблюдениями. */
const plan = (source: AccountStateMatchInput): AccountCorrectionPlan => must(planAccountCorrection(confirmed(source)));

/** План, который обязан быть коррекцией. */
function correction(source: AccountStateMatchInput): Correction {
  const built = plan(source);
  if (built.kind !== 'CORRECTION') throw new Error(`expected CORRECTION, got ${built.kind}: ${JSON.stringify(reasons(built))}`);
  return built;
}

/** Отложенное: «предмет: причина». */
const reasons = (built: AccountCorrectionPlan): string[] =>
  built.deferred.map(({ mismatch, reason }) => `${mismatch.subject}: ${reason}`);

/** Снимок после применения коррекции — то же, что сделает проектор. */
function applied(source: AccountStateMatchInput, built: Correction): AccountStateSnapshot {
  const { portfolio: next, orders, fills, revertedFills } = built.correction;
  const version = source.local.version + 1;
  const orderMap = new Map(source.local.orders.map((item) => [String(item.order.id), item]));
  for (const order of orders) orderMap.set(String(order.id), { order, updatedAt: at(200) });
  const fillMap = new Map<string, AccountFillRecord>(source.local.fills.map((item) => [String(item.fill.id), item]));
  for (const value of fills) {
    const known = fillMap.get(String(value.id));
    fillMap.set(String(value.id), known === undefined ? record(value, 'CONFIRMED', version) : { ...known, status: 'CONFIRMED', confirmedAt: at(200) });
  }
  for (const { fill: value } of revertedFills) {
    fillMap.set(String(value.id), { ...fillMap.get(String(value.id))!, status: 'REVERTED', revertedAt: at(200), revertReason: 'x' });
  }
  return { ...source.local, version, portfolio: next, orders: [...orderMap.values()], fills: [...fillMap.values()] };
}

/** Коррекция исправила ВСЁ: повторная сверка с той же площадкой — NO_OP. */
function expectSettled(source: AccountStateMatchInput, built: Correction): void {
  const again = must(planAccountCorrection({ ...source, local: applied(source, built) }));
  expect({ kind: again.kind, deferred: reasons(again) }).toEqual({ kind: 'NO_OP', deferred: [] });
}

/** Деньги «всего/свободно/резерв». */
const cashOf = (target: Portfolio): string => {
  const { balance } = target;
  return [balance.total(), balance.available(), balance.reserved()].map((part) => part.value().toString()).join('/');
};

/** Токены «количество = известно + неизвестно, резерв». */
const tokensOf = (target: Portfolio, asset: AssetId = UP): string => {
  const instrumentId = instrumentOf(asset);
  const position = target.getPosition(instrumentId);
  if (position === undefined) return 'none';
  const reserved = target.reservedTokens(instrumentId).value().toString();
  return `${position.quantity.value()} = ${position.attributedQuantity.value()} + ${position.unattributedQuantity.value()}, ${reserved} reserved`;
};

const holding = (quantity: string, reserved = '0', available = '100'): Portfolio =>
  portfolio({ available, positions: [{ asset: UP, quantity, reserved }] });

/** Принимает количество UP заранее — «прошлая» коррекция. */
const adoptedUp = (target: Portfolio, quantity: string, seconds: number, asset: AssetId = UP): Portfolio =>
  must(target.adoptInstrumentQuantity({ asset, quantity: qty(quantity), observedAt: at(seconds), positionId: POSITION }));
const adoptedMoney = (target: Portfolio, total: string, seconds: number): Portfolio =>
  must(target.adoptCollateralTotal(money(total), at(seconds)));

/** Сделка на `seconds` секунде от начала наблюдений. */
const trade = (id: string, side: 'BUY' | 'SELL', size: string, price: string, seconds: number, asset: AssetId = UP): Fill =>
  fill({ id, side, size, price, asset, at: OBSERVED_FROM + seconds * 1000, ...(asset === OTHER ? { market: MARKET_B } : {}) });

const ups = (quantity: string, collateral: string, more: Partial<Parameters<typeof venue>[0]> = {}): AuthoritativeAccountState =>
  venue({ collateral, balances: [[UP, quantity], [DOWN, '0']], ...more });

describe('без зрелых свидетельств план ничего не принимает', () => {
  const source = input(snapshot({ portfolio: cash('100') }), venue({ collateral: '150' }));

  it('1. свидетельств нет вовсе — прежнее поведение; одно наблюдение — ждём', () => {
    expect(reasons(must(planAccountCorrection(source)))).toEqual(['COLLATERAL_TOTAL: NOT_CONFIRMED']);

    const { persistence } = confirmed(source);
    const once = must(planAccountCorrection({ ...source, persistence: { ...persistence!, evidence: pass(new Map(), source, 0) } }));
    expect(once.kind).toBe('DEFERRED');
    expect(reasons(once)).toEqual(['COLLATERAL_TOTAL: AWAITING_CONFIRMATION']);
    expect(once.deferred[0]?.detail).toContain('observed 1 of 2');
  });

  it('свидетельство другой разницы план узнаёт и не принимает', () => {
    const other = confirmed(input(snapshot({ portfolio: cash('100') }), venue({ collateral: '151' })));
    const built = must(planAccountCorrection({ ...source, persistence: other.persistence! }));
    expect(reasons(built)).toEqual(['COLLATERAL_TOTAL: AWAITING_CONFIRMATION']);
  });

  it('13. разницу целиком объясняет сделка, которой в хвосте нет: сколько ни повторяй, это полёт, а не неизвестное', () => {
    const f = trade('f', 'BUY', '20', '0.6', 10);
    const { portfolio: local, records } = history(cash('100'), [{ fill: f, status: 'APPLIED' }]);
    const built = plan(input(snapshot({ portfolio: local, fills: records }), ups('0', '100')));
    expect(built.kind).toBe('DEFERRED');
    expect(reasons(built)).toEqual(['COLLATERAL_TOTAL: NOT_CONFIRMED', 'ASSET_QUANTITY: NOT_CONFIRMED']);
  });

  it('разницы принимаются вместе: пока одна не подтверждена, ждут обе', () => {
    const both = input(snapshot({ portfolio: holding('8') }), ups('10', '150'));
    const { persistence } = confirmed(both);
    const [first] = [...persistence!.evidence];
    const built = must(planAccountCorrection({ ...both, persistence: { ...persistence!, evidence: new Map([first!]) } }));
    expect(built.kind).toBe('DEFERRED');
    expect(reasons(built)).toEqual(['COLLATERAL_TOTAL: AWAITING_CONFIRMATION', 'ASSET_QUANTITY: AWAITING_CONFIRMATION']);
  });

  it('план чистый: тот же вход — тот же план, вход не изменён', () => {
    const both = confirmed(input(snapshot({ portfolio: holding('8') }), ups('10', '150')));
    const first = must(planAccountCorrection(both));
    const second = must(planAccountCorrection(both));
    expect(second).toEqual(first);
    expect(cashOf(both.local.portfolio)).toBe('100/100/0');
  });
});

describe('8. collateral', () => {
  it('31/37. рост: деньги приняты, это не сделка и не прибыль', () => {
    const source = input(snapshot({ portfolio: holding('8') }), ups('8', '150'));
    const built = correction(source);

    expect(cashOf(built.correction.portfolio)).toBe('150/150/0');
    expect(built.correction).toMatchObject({ orders: [], fills: [], revertedFills: [] });
    expect(built.correction.portfolio.getPosition(instrumentOf(UP))).toBe(source.local.portfolio.getPosition(instrumentOf(UP)));
    expect(built.adopted.map(({ subject }) => subject)).toEqual(['COLLATERAL_TOTAL']);
    expectSettled(source, built);
  });

  it('32. уменьшение', () => {
    const source = input(snapshot({ portfolio: cash('100') }), venue({ collateral: '70' }));
    expect(cashOf(correction(source).correction.portfolio)).toBe('70/70/0');
    expectSettled(source, correction(source));
  });

  it('33. живая BUY: 100/70/30 → 150/120/30', () => {
    const order = { id: 'o', price: '0.5', size: '60' };
    const source = input(
      snapshot({ portfolio: cash('70', '30'), orders: [localOrder(order)] }),
      venue({ collateral: '150', openOrders: [venueOpenOrder(order)] }),
    );
    expect(cashOf(correction(source).correction.portfolio)).toBe('150/120/30');
    expectSettled(source, correction(source));
  });

  it('35. резерв не помещается в деньги площадки: ни отрицательного остатка, ни урезанного обязательства', () => {
    const order = { id: 'o', price: '0.5', size: '60' };
    const source = input(
      snapshot({ portfolio: cash('70', '30'), orders: [localOrder(order)] }),
      venue({ collateral: '20', openOrders: [venueOpenOrder(order)] }),
    );
    const built = plan(source);
    expect(built.kind).toBe('DEFERRED');
    expect(reasons(built)).toContain('COLLATERAL_TOTAL: RESERVE_NOT_CONFIRMED');
  });
});

describe('к какому моменту относится принятое', () => {
  const both = input(snapshot({ portfolio: cash('100') }), ups('10', '150'));

  it('граница денег и токенов — конец подтверждающего чтения с допуском; открытая позиция — с первого наблюдения', () => {
    const { portfolio: next } = correction(both).correction;
    expect(next.baseline.collateralObservedAt?.equals(at(BOUNDARY))).toBe(true);
    expect(next.baseline.instruments.get(instrumentOf(UP))?.observedAt.equals(at(BOUNDARY))).toBe(true);
    expect(next.getPosition(instrumentOf(UP))?.openedAt.equals(at(FIRST_SEEN))).toBe(true);
  });

  it('разницы замечены не одновременно: граница одна, а токены держим с их собственного наблюдения', () => {
    const { persistence } = confirmed(both);
    const [first, second] = [...persistence!.evidence];
    const evidence = new Map([first!, [second![0], { ...second![1], firstObservedAt: at(141) }]]);
    const built = must(planAccountCorrection({ ...both, persistence: { ...persistence!, evidence } }));
    if (built.kind !== 'CORRECTION') throw new Error(`expected CORRECTION, got ${built.kind}`);
    expect(built.correction.portfolio.baseline.collateralObservedAt?.equals(at(BOUNDARY))).toBe(true);
    expect(built.correction.portfolio.getPosition(instrumentOf(UP))?.openedAt.equals(at(141))).toBe(true);
  });

  it('граница ставится всему срезу: совпавшие величины могли сложиться из двух пропущенных операций', () => {
    // Приняты только токены UP; деньги и DOWN совпали и не меняются.
    const local = portfolio({ available: '100', positions: [{ asset: UP, quantity: '8' }, { asset: DOWN, quantity: '3' }] });
    const source = input(snapshot({ portfolio: local }), venue({ collateral: '100', balances: [[UP, '10'], [DOWN, '3']] }));
    const built = correction(source);
    const { portfolio: next } = built.correction;
    expect(built.adopted.map(({ subject }) => subject)).toEqual(['ASSET_QUANTITY']);
    expect(cashOf(next)).toBe('100/100/0');
    expect(next.getPosition(instrumentOf(DOWN))).toBe(local.getPosition(instrumentOf(DOWN)));
    expect(next.baseline.collateralObservedAt?.equals(at(BOUNDARY))).toBe(true);
    expect(next.baseline.instruments.get(instrumentOf(DOWN))?.observedAt.equals(at(BOUNDARY))).toBe(true);
    expectSettled(source, built);
  });

  it('…кроме актива, сделка которого ещё без ответа площадки: её откат за границей инструмента невозможен', () => {
    const pending = trade('pending', 'BUY', '3', '0.5', 10, DOWN);
    const { portfolio: local, records } = history(holding('8'), [{ fill: pending, status: 'APPLIED' }]);
    const source = input(snapshot({ portfolio: local, fills: records }), venue({ collateral: '98.5', balances: [[UP, '10'], [DOWN, '3']] }));
    const { baseline } = correction(source).correction.portfolio;
    expect([...baseline.instruments.keys()]).toEqual([instrumentOf(UP)]);
    expect(baseline.collateralObservedAt?.equals(at(BOUNDARY))).toBe(true);
  });

  it('сделка между первым наблюдением и границей, которой в принятом не было, ложится в открытую коррекцией позицию', () => {
    const { portfolio: next } = correction(both).correction;
    const late = fill({ id: 'late', orderId: 'o', size: '2', price: '0.5', at: OBSERVED_FROM + 130_000 });
    const order = { id: 'o', price: '0.5', size: '10' };
    const source = input(
      snapshot({ portfolio: must(next.reserveForOrder(money('5'))), orders: [localOrder(order)] }),
      ups('12', '149', { openOrders: [venueOpenOrder({ ...order, filled: '2' })], fills: [venueFill(late, 'CONFIRMED')] }),
    );
    const built = correction(source);
    expect(tokensOf(built.correction.portfolio)).toBe('12 = 2 + 10, 0 reserved');
    expect(built.correction.fills.map(({ id }) => String(id))).toEqual(['late']);
    expectSettled(source, built);
  });
});

describe('5. инвентарь', () => {
  it('16. пусто → 10: позиция без лотов и без цены', () => {
    const source = input(snapshot({ portfolio: cash('100') }), ups('10', '100'));
    const built = correction(source);
    expect(tokensOf(built.correction.portfolio)).toBe('10 = 0 + 10, 0 reserved');
    expect(built.correction.portfolio.getPosition(instrumentOf(UP))?.averageEntryPrice).toBeUndefined();
    expect(built.correction.fills).toHaveLength(0);
    expectSettled(source, built);
  });

  it.each([
    ['17. 8 известных → 10', '8', '10', '10 = 8 + 2, 0 reserved'],
    ['18. 10 известных → 7', '10', '7', '7 = 0 + 7, 0 reserved'],
    ['19. 10 → 0', '10', '0', 'none'],
  ])('%s', (_, before, after, expected) => {
    const source = input(snapshot({ portfolio: holding(before) }), ups(after, '100'));
    const built = correction(source);
    expect(tokensOf(built.correction.portfolio)).toBe(expected);
    expect(cashOf(built.correction.portfolio)).toBe('100/100/0');
    expectSettled(source, built);
  });

  it('19. полное исчезновение: ни продажи, ни прибыли, но итог помечен неполным', () => {
    const { portfolio: next, fills } = correction(input(snapshot({ portfolio: holding('10') }), ups('0', '100'))).correction;
    expect(fills).toHaveLength(0);
    expect(next.tokenBalances.size).toBe(0);
    expect(next.isRealizedPnLComplete(instrumentOf(UP))).toBe(false);
  });

  it('20–21. уже неизвестное растёт, смешанное уменьшается', () => {
    const mixed = adoptedUp(holding('8'), '10', 0);
    const grown = correction(input(snapshot({ portfolio: mixed }), ups('13', '100')));
    expect(tokensOf(grown.correction.portfolio)).toBe('13 = 8 + 5, 0 reserved');
    const shrunk = correction(input(snapshot({ portfolio: mixed }), ups('9', '100')));
    expect(tokensOf(shrunk.correction.portfolio)).toBe('9 = 0 + 9, 0 reserved');
  });

  it('34. живая SELL держит свои токены', () => {
    const order = { id: 's', side: 'SELL' as const, price: '0.9', size: '5' };
    const orders = [localOrder(order)];
    const open = { openOrders: [venueOpenOrder(order)] };
    const grown = input(snapshot({ portfolio: holding('8', '5'), orders }), ups('10', '100', open));
    expect(tokensOf(correction(grown).correction.portfolio)).toBe('10 = 8 + 2, 5 reserved');
    expectSettled(grown, correction(grown));

    const tooFew = plan(input(snapshot({ portfolio: holding('8', '5'), orders }), ups('4', '100', open)));
    expect(tooFew.kind).toBe('DEFERRED');
    expect(reasons(tooFew)).toContain('ASSET_QUANTITY: RESERVE_NOT_CONFIRMED');
  });

  it('36. merge 10 UP + 10 DOWN → 10 pUSD: деньги и оба актива одной коррекцией', () => {
    const local = snapshot({
      portfolio: portfolio({ available: '100', positions: [{ asset: UP, quantity: '10' }, { asset: DOWN, quantity: '10' }] }),
    });
    const source = input(local, venue({ collateral: '110' }));
    const built = correction(source);
    expect(cashOf(built.correction.portfolio)).toBe('110/110/0');
    expect(built.correction.portfolio.positions.size).toBe(0);
    expect(built.adopted).toHaveLength(3);
    expectSettled(source, built);
  });
});

describe('9.1. известные сделки имеют приоритет', () => {
  it('47. разница объяснена сделкой: обычный импорт, ничего не принято', () => {
    const f = trade('f', 'BUY', '20', '0.6', 10);
    const source = input(snapshot({ portfolio: cash('100') }), ups('20', '88', { fills: [venueFill(f, 'CONFIRMED')] }));
    const built = correction(source);
    expect(tokensOf(built.correction.portfolio)).toBe('20 = 20 + 0, 0 reserved');
    expect(built.adopted).toEqual([]);
    expect(built.correction.portfolio.baseline.instruments.size).toBe(0);
  });

  it('пропущенная покупка и депозит: лот с ценой — из сделки, принят только остаток денег', () => {
    const f = trade('f', 'BUY', '20', '0.6', 10);
    const source = input(snapshot({ portfolio: cash('5') }), ups('20', '43', { fills: [venueFill(f, 'CONFIRMED')] }));
    const built = correction(source);
    // 5 + 50 (депозит) − 12: до депозита на покупку не хватило бы.
    expect(cashOf(built.correction.portfolio)).toBe('43/43/0');
    expect(tokensOf(built.correction.portfolio)).toBe('20 = 20 + 0, 0 reserved');
    expect(built.correction.fills.map(({ id }) => String(id))).toEqual(['f']);
    expectSettled(source, built);
  });

  it('пропущенная покупка и неизвестный приход того же токена: лот сделки известен, остаток — нет', () => {
    const f = trade('f', 'BUY', '2', '0.5', 10);
    const source = input(snapshot({ portfolio: holding('8') }), ups('13', '99', { fills: [venueFill(f, 'CONFIRMED')] }));
    const built = correction(source);
    expect(tokensOf(built.correction.portfolio)).toBe('13 = 10 + 3, 0 reserved');
    expectSettled(source, built);
  });

  it('пропущенная покупка и УХОД токенов: ушли её токены или прежние, неизвестно — лотов не остаётся', () => {
    const f = trade('f', 'BUY', '2', '0.5', 10);
    const source = input(snapshot({ portfolio: holding('10') }), ups('7', '99', { fills: [venueFill(f, 'CONFIRMED')] }));
    const built = correction(source);
    expect(tokensOf(built.correction.portfolio)).toBe('7 = 0 + 7, 0 reserved');
    expectSettled(source, built);
  });

  it('пропущенная продажа и merge остатка: чьи лоты она закрыла — неизвестно, PnL не «по FIFO»', () => {
    const f = trade('f', 'SELL', '4', '0.9', 10);
    const source = input(snapshot({ portfolio: holding('10') }), ups('0', '103.6', { fills: [venueFill(f, 'CONFIRMED')] }));
    const built = correction(source);
    const { portfolio: next } = built.correction;
    expect(cashOf(next)).toBe('103.6/103.6/0');
    expect(next.getPosition(instrumentOf(UP))).toBeUndefined();
    expect(next.isRealizedPnLComplete(instrumentOf(UP))).toBe(false);
    expectSettled(source, built);
  });

  it('пропущенная продажа и частичный уход: остаток неизвестен, накопленный PnL сделкой не «дополнен»', () => {
    const f = trade('f', 'SELL', '4', '0.9', 10);
    const source = input(snapshot({ portfolio: holding('10') }), ups('3', '103.6', { fills: [venueFill(f, 'CONFIRMED')] }));
    const position = correction(source).correction.portfolio.getPosition(instrumentOf(UP));
    expect(tokensOf(correction(source).correction.portfolio)).toBe('3 = 0 + 3, 0 reserved');
    expect(position?.realizedPnL.isZero()).toBe(true);
    expect(position?.realizedPnLComplete).toBe(false);
  });

  it('пропущенная продажа и приход: принятый до неё остаток не делает её «слишком ранней»', () => {
    const f = trade('f', 'SELL', '3', '0.9', 10);
    const source = input(snapshot({ portfolio: holding('10') }), ups('8', '102.7', { fills: [venueFill(f, 'CONFIRMED')] }));
    const built = correction(source);
    expect(built.correction.fills.map(({ id }) => String(id))).toEqual(['f']);
    expect(built.correction.portfolio.getPosition(instrumentOf(UP))?.quantity.value().toString()).toBe('8');
    expect(cashOf(built.correction.portfolio)).toBe('102.7/102.7/0');
  });

  it('старт на кошельке со старыми токенами: покупки в хвосте нет, продажа есть — сама продажа доказывает, что токены были', () => {
    const f = trade('f', 'SELL', '4', '0.9', 10);
    const source = input(snapshot({ portfolio: cash('100') }), ups('10', '103.6', { fills: [venueFill(f, 'CONFIRMED')] }));
    const built = correction(source);
    const position = built.correction.portfolio.getPosition(instrumentOf(UP));
    expect(tokensOf(built.correction.portfolio)).toBe('10 = 0 + 10, 0 reserved');
    expect(cashOf(built.correction.portfolio)).toBe('103.6/103.6/0');
    expect(position?.openedAt.equals(f.timestamp)).toBe(true); // не позже собственной продажи
    expect(position?.realizedPnLComplete).toBe(false);
    expect(built.correction.fills.map(({ id }) => String(id))).toEqual(['f']);
    expectSettled(source, built);
  });

  it('проданное целиком до старта: количества совпали нулями, продавать нечего — отложено с причиной', () => {
    const f = trade('f', 'SELL', '4', '0.9', 10);
    const built = plan(input(snapshot({ portfolio: cash('100') }), ups('0', '103.6', { fills: [venueFill(f, 'CONFIRMED')] })));
    expect(built.kind).toBe('DEFERRED');
    expect(reasons(built)).toContain('FILL: DOMAIN_REJECTED');
  });

  it('…и когда в ту же секунду была ещё и покупка', () => {
    const buy = trade('b', 'BUY', '2', '0.5', 10);
    const sell = trade('s', 'SELL', '4', '0.9', 10);
    const source = input(snapshot({ portfolio: cash('100') }), ups('10', '102.6', { fills: [venueFill(buy, 'CONFIRMED'), venueFill(sell, 'CONFIRMED')] }));
    const built = correction(source);
    expect(tokensOf(built.correction.portfolio)).toBe('10 = 0 + 10, 0 reserved');
    expectSettled(source, built);
  });

  it('уход не мог предшествовать сделкам пакета — отложено с причиной, а не угадано', () => {
    const buy = trade('b', 'BUY', '10', '0.5', 10);
    const sell = trade('s', 'SELL', '1', '0.9', 20);
    // 2 + 10 − 1 = 11, у площадки 5: до сделок ушло бы −4 токена.
    const source = input(snapshot({ portfolio: holding('2') }), ups('5', '95.9', { fills: [venueFill(buy, 'CONFIRMED'), venueFill(sell, 'CONFIRMED')] }));
    const built = plan(source);
    expect(built.kind).toBe('DEFERRED');
    expect(reasons(built)).toContain('ASSET_QUANTITY: FIFO_NOT_PROVABLE');
  });

  it('FIFO_NOT_PROVABLE повторением не обходится', () => {
    const early = trade('early', 'BUY', '5', '0.5', 10);
    const { portfolio: local, records } = history(cash('100'), [
      { fill: trade('a', 'BUY', '10', '0.4', 0), status: 'CONFIRMED' },
      { fill: trade('b', 'SELL', '3', '0.9', 20), status: 'CONFIRMED' },
    ]);
    const total = local.balance.total().value().minus('2.5').plus('50').toString(); // сделка и депозит
    const source = input(snapshot({ portfolio: local, fills: records }), ups('12', total, { fills: [venueFill(early, 'CONFIRMED')] }));
    const built = plan(source);
    expect(built.kind).toBe('DEFERRED');
    expect(reasons(built)).toContain('COLLATERAL_TOTAL: FIFO_NOT_PROVABLE');
  });

  it('ORDER_PROGRESS_UNEXPLAINED повторением не обходится: это её исполнение и могло дать разницу', () => {
    const order = { id: 'o', price: '0.5', size: '20' };
    const source = input(
      snapshot({ portfolio: cash('90', '10'), orders: [localOrder(order)] }),
      ups('4', '98', { openOrders: [venueOpenOrder({ ...order, filled: '4' })] }),
    );
    const built = plan(source);
    expect(built.kind).toBe('DEFERRED');
    expect(reasons(built).every((reason) => !reason.endsWith('AWAITING_CONFIRMATION'))).toBe(true);
  });

  it('сделка уже внутри локального количества (записи нет): депозит рядом не повод учесть её второй раз', () => {
    const f = trade('f', 'BUY', '8', '0.5', 10);
    const source = input(snapshot({ portfolio: holding('8') }), ups('8', '150', { fills: [venueFill(f, 'CONFIRMED')] }));
    const built = plan(source);
    expect(built.kind).toBe('DEFERRED');
    expect(reasons(built)).toContain('COLLATERAL_TOTAL: CANDIDATE_DIVERGES');
  });
});

describe('7. опоздавшая сделка после принятия', () => {
  /** 8 лотов, принято 10 на 60-й секунде: граница инструмента. */
  const mixed = adoptedUp(holding('8'), '10', 60);

  it('28. 8 → 10 → покупка 2 у площадки: не 12, а явное «не разобрано»', () => {
    const late = trade('late', 'BUY', '2', '0.5', 30);
    const built = plan(input(snapshot({ portfolio: mixed }), ups('10', '100', { fills: [venueFill(late, 'CONFIRMED')] })));
    expect(built.kind).toBe('DEFERRED');
    expect(reasons(built)).toEqual(['FILL: FILL_PRECEDES_BASELINE']);
  });

  it('28. рядом с ней новая сделка применяется, опоздавшая по-прежнему нет', () => {
    const late = trade('late', 'BUY', '2', '0.5', 30);
    const next = trade('next', 'BUY', '4', '0.5', 90);
    const source = input(snapshot({ portfolio: mixed }), ups('14', '98', { fills: [venueFill(late, 'CONFIRMED'), venueFill(next, 'CONFIRMED')] }));
    const built = correction(source);
    expect(tokensOf(built.correction.portfolio)).toBe('14 = 12 + 2, 0 reserved');
    expect(built.correction.fills.map(({ id }) => String(id))).toEqual(['next']);
    expect(reasons(built)).toEqual(['FILL: FILL_PRECEDES_BASELINE']);
  });

  it('площадка изменилась РОВНО на неё: это не доказательство — количество верное, цены у него нет', () => {
    const late = trade('late', 'BUY', '2', '0.5', 30);
    const source = input(snapshot({ portfolio: mixed }), ups('12', '99', { fills: [venueFill(late, 'CONFIRMED')] }));
    const built = correction(source);
    expect(tokensOf(built.correction.portfolio)).toBe('12 = 8 + 4, 0 reserved');
    expect(cashOf(built.correction.portfolio)).toBe('99/99/0');
    expect(built.correction.fills).toHaveLength(0);
    expect(reasons(built)).toEqual(['FILL: FILL_PRECEDES_BASELINE']);
  });

  it('деньги говорят «уже учтена», токены — «нет»: сделка не доказана, а разница — обычная неизвестная', () => {
    const late = trade('late', 'BUY', '2', '0.5', 30);
    const source = input(snapshot({ portfolio: mixed }), ups('12', '100', { fills: [venueFill(late, 'CONFIRMED')] }));
    const once = must(planAccountCorrection({ ...source, persistence: { ...confirmed(source).persistence!, evidence: pass(new Map(), source, 100) } }));
    expect(reasons(once)).toEqual(['ASSET_QUANTITY: AWAITING_CONFIRMATION', 'FILL: FILL_PRECEDES_BASELINE']);

    const built = correction(source);
    expect(tokensOf(built.correction.portfolio)).toBe('12 = 8 + 4, 0 reserved');
    expect(built.correction.fills).toHaveLength(0);
    expect(reasons(built)).toEqual(['FILL: FILL_PRECEDES_BASELINE']);
  });

  it('…и депозит рядом совпавшее количество доказательством не делает: цена сделки переводу не приписывается', () => {
    const late = trade('late', 'BUY', '2', '0.5', 30);
    const built = correction(input(snapshot({ portfolio: mixed }), ups('12', '150', { fills: [venueFill(late, 'CONFIRMED')] })));
    expect(tokensOf(built.correction.portfolio)).toBe('12 = 8 + 4, 0 reserved');
    expect(cashOf(built.correction.portfolio)).toBe('150/150/0');
    expect(built.correction.fills).toHaveLength(0);
    expect(reasons(built)).toEqual(['FILL: FILL_PRECEDES_BASELINE']);
  });

  it('…и наоборот: деньги разошлись ровно на неё, токены нет — деньги приняты, сделка нет', () => {
    const late = trade('late', 'BUY', '2', '0.5', 30);
    const built = correction(input(snapshot({ portfolio: mixed }), ups('10', '99', { fills: [venueFill(late, 'CONFIRMED')] })));
    expect(tokensOf(built.correction.portfolio)).toBe('10 = 8 + 2, 0 reserved');
    expect(cashOf(built.correction.portfolio)).toBe('99/99/0');
    expect(built.correction.fills).toHaveLength(0);
  });

  it('другой актив разошёлся на недоказанную сделку: приняты оба количества, сделка — нет', () => {
    // DOWN 0 → 2 ровно на опоздавшую покупку, но деньги её не показывают.
    const local = adoptedUp(adoptedUp(holding('8'), '8', 60), '0', 60, DOWN);
    const late = trade('late', 'BUY', '2', '0.5', 30, DOWN);
    const source = input(snapshot({ portfolio: local }), venue({ collateral: '100', balances: [[UP, '10'], [DOWN, '2']], fills: [venueFill(late, 'CONFIRMED')] }));
    const built = correction(source);
    expect(tokensOf(built.correction.portfolio)).toBe('10 = 8 + 2, 0 reserved');
    expect(tokensOf(built.correction.portfolio, DOWN)).toBe('2 = 0 + 2, 0 reserved');
    expect(built.correction.fills).toHaveLength(0);
    expect(reasons(built)).toEqual(['FILL: FILL_PRECEDES_BASELINE']);
  });

  it('10 → 0 (redeem) → опоздавшая покупка 10: позиция не воскресает', () => {
    const gone = adoptedUp(holding('10'), '0', 60);
    const late = trade('late', 'BUY', '10', '0.5', 30);
    const built = plan(input(snapshot({ portfolio: gone }), ups('0', '100', { fills: [venueFill(late, 'CONFIRMED')] })));
    expect(built.kind).toBe('DEFERRED');
    expect(reasons(built)).toEqual(['FILL: FILL_PRECEDES_BASELINE']);
  });

  it('новая необъяснённая разница рядом с опоздавшей сделкой принимается, сделка — нет', () => {
    const late = trade('late', 'BUY', '2', '0.5', 30);
    const built = correction(input(snapshot({ portfolio: mixed }), ups('17', '100', { fills: [venueFill(late, 'CONFIRMED')] })));
    expect(tokensOf(built.correction.portfolio)).toBe('17 = 8 + 9, 0 reserved');
    expect(built.correction.fills).toHaveLength(0);
    expect(reasons(built)).toEqual(['FILL: FILL_PRECEDES_BASELINE']);
  });

  it('деньги приняты без токенов (рынок был вне scope): сделка даёт лот, деньги второй раз не списывает', () => {
    const elsewhere = trade('m', 'BUY', '10', '0.5', 30, OTHER);
    const local = adoptedMoney(cash('5'), '0', 60); // её 5 pUSD уже ушли «без причины»
    const source = input(snapshot({ portfolio: local }), venue({ collateral: '0', balances: [[OTHER, '10']], fills: [venueFill(elsewhere, 'CONFIRMED')] }), {
      scope: OTHER_SCOPE,
    });
    const built = correction(source);
    expect(cashOf(built.correction.portfolio)).toBe('0/0/0');
    expect(tokensOf(built.correction.portfolio, OTHER)).toBe('10 = 10 + 0, 0 reserved');
    expect(built.correction.portfolio.getPosition(instrumentOf(OTHER))?.averageEntryPrice?.value().toString()).toBe('0.5');
    // Граница денег — прежнее наблюдение: нового факта о деньгах нет.
    expect(built.correction.portfolio.baseline.collateralObservedAt?.equals(at(60))).toBe(true);
    expectSettled(source, built);
  });

  it('то же для продажи: выручка уже учтена', () => {
    const start = adoptedMoney(afterFill(cash('10'), trade('a', 'BUY', '10', '0.5', 0, OTHER)), '14', 60);
    const sold = trade('m', 'SELL', '10', '0.9', 30, OTHER);
    const known: AccountFillRecord = record(trade('a', 'BUY', '10', '0.5', 0, OTHER), 'CONFIRMED');
    const source = input(snapshot({ portfolio: start, fills: [known] }), venue({ collateral: '14', balances: [[OTHER, '0']], fills: [venueFill(sold, 'CONFIRMED')] }), {
      scope: OTHER_SCOPE,
    });
    const built = correction(source);
    expect(cashOf(built.correction.portfolio)).toBe('14/14/0');
    expect(tokensOf(built.correction.portfolio, OTHER)).toBe('none');
    expectSettled(source, built);
  });
});

describe('неразобранная сделка не портит следующие', () => {
  it('своя заявка доказывает свою сделку, чужая рядом остаётся неразобранной', () => {
    const order = { id: 'o', price: '0.5', size: '10' };
    const local = adoptedUp(portfolio({ available: '95', reserved: '5', positions: [{ asset: UP, quantity: '8' }] }), '10', 60);
    const out = fill({ id: 'out', orderId: 'o', size: '3', price: '0.5', at: OBSERVED_FROM + 30_000 });
    const source = input(
      snapshot({ portfolio: local, orders: [localOrder(order)] }),
      ups('13', '98.5', {
        openOrders: [venueOpenOrder({ ...order, filled: '3' })],
        fills: [venueFill(trade('in', 'BUY', '2', '0.5', 20), 'CONFIRMED'), venueFill(out, 'CONFIRMED')],
      }),
    );
    const built = correction(source);
    expect(tokensOf(built.correction.portfolio)).toBe('13 = 11 + 2, 0 reserved');
    expect(built.correction.fills.map(({ id }) => String(id))).toEqual(['out']);
    expect(reasons(built)).toEqual(['FILL: FILL_PRECEDES_BASELINE']);
  });

  it('старые покупка и продажа рынка, вошедшего в scope позже, не блокируют импорт пропущенной сделки', () => {
    const old = [trade('b', 'BUY', '10', '0.5', 10), trade('s', 'SELL', '10', '0.6', 20)];
    const live = trade('n', 'BUY', '3', '0.5', 70);
    const missed = trade('m', 'BUY', '2', '0.5', 80);
    const start = adoptedMoney(cash('100'), '101', 60);
    const source = input(
      snapshot({ portfolio: afterFill(start, live), fills: [record(live, 'CONFIRMED')] }),
      ups('5', '98.5', { fills: [...old, live, missed].map((item) => venueFill(item, 'CONFIRMED')) }),
    );
    const built = correction(source);
    expect(cashOf(built.correction.portfolio)).toBe('98.5/98.5/0');
    expect(tokensOf(built.correction.portfolio)).toBe('5 = 5 + 0, 0 reserved');
    expect(built.correction.fills.map(({ id }) => String(id))).toEqual(['m']);
    expect(reasons(built)).toEqual(['FILL: FILL_PRECEDES_BASELINE', 'FILL: FILL_PRECEDES_BASELINE']);
  });

  it('опоздавшая сделка своей живой заявки и депозит рядом: сходятся деньги, токены и прогресс', () => {
    const own = fill({ id: 'own', orderId: 'o', size: '2', price: '0.5', at: OBSERVED_FROM + 30_000 });
    const order = { id: 'o', price: '0.5', size: '10' };
    const local = adoptedUp(portfolio({ available: '95', reserved: '5', positions: [{ asset: UP, quantity: '8' }] }), '10', 60);
    const source = input(
      snapshot({ portfolio: local, orders: [localOrder(order)] }),
      ups('12', '149', { openOrders: [venueOpenOrder({ ...order, filled: '2' })], fills: [venueFill(own, 'CONFIRMED')] }),
    );
    const built = correction(source);
    expect(cashOf(built.correction.portfolio)).toBe('149/145/4');
    expect(tokensOf(built.correction.portfolio)).toBe('12 = 10 + 2, 0 reserved');
    expect(built.correction.orders.map((item) => item.filledSize.value().toString())).toEqual(['2']);
    expectSettled(source, built);
  });
});

describe('7. FAILED после принятия', () => {
  const base = trade('a', 'BUY', '8', '0.5', 0);
  const failed = trade('f', 'BUY', '2', '0.5', 10);
  const { portfolio: traded, records } = history(cash('100'), [
    { fill: base, status: 'CONFIRMED' },
    { fill: failed, status: 'APPLIED' },
  ]);
  const failedFills = { fills: [venueFill(base, 'CONFIRMED'), venueFill(failed, 'FAILED')] };

  it('29. принятое количество отменило прошлое: старые лоты не возвращаются', () => {
    const local = adoptedUp(traded, '7', 60);
    const built = plan(input(snapshot({ portfolio: local, fills: records }), ups('7', '95', failedFills)));
    expect(built.kind).toBe('DEFERRED');
    expect(reasons(built)).toEqual(['FILL: FILL_PRECEDES_BASELINE']);
  });

  it('29. площадка потом вернула деньги и забрала токены: сходимся величинами, без воскрешения лотов', () => {
    const local = adoptedUp(traded, '7', 60);
    const built = correction(input(snapshot({ portfolio: local, fills: records }), ups('5', '96', failedFills)));
    expect(cashOf(built.correction.portfolio)).toBe('96/96/0');
    expect(tokensOf(built.correction.portfolio)).toBe('5 = 0 + 5, 0 reserved');
    expect(built.correction.revertedFills).toHaveLength(0);
    expect(reasons(built)).toEqual(['FILL: FILL_PRECEDES_BASELINE']);
  });

  it('приняты только деньги, разница равна откату: точный revertFill', () => {
    const local = adoptedMoney(traded, '200', 60);
    const source = input(snapshot({ portfolio: local, fills: records }), ups('8', '201', failedFills));
    const built = correction(source);
    expect(cashOf(built.correction.portfolio)).toBe('201/201/0');
    expect(tokensOf(built.correction.portfolio)).toBe('8 = 8 + 0, 0 reserved');
    expect(built.correction.revertedFills.map(({ fill: value }) => String(value.id))).toEqual(['f']);
    expectSettled(source, built);
  });

  it('приняты только деньги, а разницы в них нет: возврат уже внутри — откат меняет только токены и бережёт прежние лоты', () => {
    const local = adoptedMoney(traded, '200', 60);
    const source = input(snapshot({ portfolio: local, fills: records }), ups('8', '200', failedFills));
    const built = correction(source);
    expect(cashOf(built.correction.portfolio)).toBe('200/200/0');
    expect(tokensOf(built.correction.portfolio)).toBe('8 = 8 + 0, 0 reserved');
    expect(built.correction.portfolio.getPosition(instrumentOf(UP))?.averageEntryPrice?.value().toString()).toBe('0.5');
    expect(built.correction.portfolio.baseline.collateralObservedAt?.equals(at(60))).toBe(true);
    expect(built.correction.revertedFills.map(({ fill: value }) => String(value.id))).toEqual(['f']);
    expectSettled(source, built);
  });

  it('то же для несостоявшейся продажи: выручка из денег уже ушла, токены возвращаются с лотами', () => {
    const sale = trade('s', 'SELL', '8', '0.9', 10);
    const sold = history(cash('4'), [
      { fill: base, status: 'CONFIRMED' },
      { fill: sale, status: 'APPLIED' },
    ]);
    const source = input(
      snapshot({ portfolio: adoptedMoney(sold.portfolio, '0', 60), fills: sold.records }),
      ups('8', '0', { fills: [venueFill(base, 'CONFIRMED'), venueFill(sale, 'FAILED')] }),
    );
    const built = correction(source);
    expect(cashOf(built.correction.portfolio)).toBe('0/0/0');
    expect(tokensOf(built.correction.portfolio)).toBe('8 = 8 + 0, 0 reserved');
    expectSettled(source, built);
  });

  it('приняты только деньги, а их разница не объяснена: revertFill точен, остаток денег принимается', () => {
    const local = adoptedMoney(traded, '200', 60);
    const source = input(snapshot({ portfolio: local, fills: records }), ups('8', '250', failedFills));
    const built = correction(source);
    expect(cashOf(built.correction.portfolio)).toBe('250/250/0');
    expect(tokensOf(built.correction.portfolio)).toBe('8 = 8 + 0, 0 reserved');
    expect(built.correction.revertedFills.map(({ fill: value }) => String(value.id))).toEqual(['f']);
    expectSettled(source, built);
  });
});

describe('порядок входа значения не имеет', () => {
  it('деньги, два актива, сделка и заявки в обратном порядке — тот же план', () => {
    const f = trade('f', 'SELL', '4', '0.9', 10);
    const g = trade('g', 'BUY', '2', '0.5', 12, DOWN);
    const orders: Order[] = [localOrder({ id: 'a', price: '0.5', size: '10' }), localOrder({ id: 'b', price: '0.4', size: '10' })];
    const direct = input(
      snapshot({ portfolio: portfolio({ available: '91', reserved: '9', positions: [{ asset: UP, quantity: '10' }] }), orders }),
      venue({
        collateral: '150',
        balances: [[UP, '3'], [DOWN, '5']],
        openOrders: [venueOpenOrder({ id: 'a', price: '0.5', size: '10' }), venueOpenOrder({ id: 'b', price: '0.4', size: '10' })],
        fills: [venueFill(f, 'CONFIRMED'), venueFill(g, 'CONFIRMED')],
      }),
    );
    const shuffled: AccountStateMatchInput = {
      ...direct,
      scope: { ...SCOPE, assets: [...SCOPE.assets].reverse(), assetMarkets: [...SCOPE.assetMarkets!].reverse() },
      local: { ...direct.local, orders: [...direct.local.orders].reverse() },
      venue: {
        ...direct.venue,
        assetBalances: [...direct.venue.assetBalances].reverse(),
        openOrders: [...direct.venue.openOrders].reverse(),
        recentFills: [...direct.venue.recentFills].reverse(),
      },
    };
    const straight = correction(direct);
    const reversed = correction(shuffled);
    expect(tokensOf(straight.correction.portfolio)).toBe('3 = 0 + 3, 0 reserved');
    expect(tokensOf(straight.correction.portfolio, DOWN)).toBe('5 = 2 + 3, 0 reserved');
    expect(tokensOf(reversed.correction.portfolio)).toBe(tokensOf(straight.correction.portfolio));
    expect(tokensOf(reversed.correction.portfolio, DOWN)).toBe(tokensOf(straight.correction.portfolio, DOWN));
    expect(cashOf(reversed.correction.portfolio)).toBe(cashOf(straight.correction.portfolio));
    expect(reversed.correction.fills.map(({ id }) => String(id))).toEqual(straight.correction.fills.map(({ id }) => String(id)));
    expectSettled(direct, straight);
  });
});
