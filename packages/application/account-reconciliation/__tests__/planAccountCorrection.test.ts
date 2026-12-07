/**
 * `planAccountCorrection` — что из найденного matcher-ом безопасно применить.
 *
 * @remarks
 * Локальное состояние строится доменными операциями (`helpers/planFixtures.ts`):
 * откат доказывает себя повтором исполнения, и подделанный портфель тест бы
 * не проверял. Суммы — value objects из десятичных строк; сравнение —
 * строками `Decimal`.
 */
import { describe, expect, it } from '@jest/globals';
import type { Fill } from '@polymarket/fill';
import { assetIdToString } from '@polymarket/ids';
import { Order } from '@polymarket/order';
import { Portfolio } from '@polymarket/portfolio';
import { samePositionState } from '@polymarket/position';
import {
  planAccountCorrection,
  type AccountCorrection,
  type AccountCorrectionPlan,
  type AccountMismatch,
  type AccountStateMatchInput,
} from '../src/index.js';
import {
  ACCOUNT,
  DOWN,
  MARKET_A,
  MARKET_B,
  OTHER,
  UP,
  fill,
  input,
  instrumentOf,
  localOrder,
  portfolio,
  record,
  snapshot,
  venue,
  venueFill,
  venueOpenOrder,
  venueOrder,
} from './helpers/matcherFixtures.js';
import { afterFill, cash, history, reserved } from './helpers/planFixtures.js';

/** План, который обязан построиться. */
function plan(value: AccountStateMatchInput): AccountCorrectionPlan {
  const result = planAccountCorrection(value);
  if (!result.ok) throw result.error;
  return result.value;
}

/** Коррекция плана; план обязан быть `CORRECTION`, портфель — валидным агрегатом. */
function correctionOf(value: AccountCorrectionPlan): AccountCorrection {
  if (value.kind !== 'CORRECTION') throw new Error(`expected CORRECTION, got ${value.kind}`);
  expectValidPortfolio(value.correction.portfolio);
  return value.correction;
}

/**
 * Портфель коррекции проходит `Portfolio.create` заново — все инварианты
 * агрегата, а не только те, что проверил путь его сборки.
 */
function expectValidPortfolio(candidate: Portfolio): void {
  const rebuilt = Portfolio.create({
    id: candidate.id,
    accountId: candidate.accountId,
    balance: candidate.balance,
    positions: candidate.positions,
    tokenBalances: candidate.tokenBalances,
  });
  expect(rebuilt.ok).toBe(true);
  expect(candidate.balance.available().value().isNegative()).toBe(false);
}

/** Метка расхождения. */
function label(mismatch: AccountMismatch): string {
  switch (mismatch.subject) {
    case 'COLLATERAL_TOTAL':
    case 'COLLATERAL_RESERVED':
      return mismatch.subject;
    case 'ASSET_QUANTITY':
    case 'ASSET_RESERVED':
      return `${mismatch.subject}:${assetIdToString(mismatch.asset) === assetIdToString(UP) ? 'UP' : 'DOWN'}`;
    case 'ORDER':
      return `ORDER:${String(mismatch.orderId)}`;
    case 'FILL':
      return `FILL:${String(mismatch.fillId)}`;
  }
}

/** Отложенные — `метка:причина`. */
function deferred(value: AccountCorrectionPlan): string[] {
  return value.deferred.map((item) => `${label(item.mismatch)}:${item.reason}`);
}

/** Деньги и позиция UP портфеля строками. */
function money(candidate: Portfolio) {
  const up = candidate.getPosition(instrumentOf(UP));
  return {
    available: candidate.balance.available().value().toString(),
    reserved: candidate.balance.reserved().value().toString(),
    up: up?.quantity.value().toString() ?? '0',
    upReserved: candidate.reservedTokens(instrumentOf(UP)).value().toString(),
  };
}

const T0 = 1_700_000_050_000;
const T1 = 1_700_000_060_000;
const T2 = 1_700_000_070_000;
const T3 = 1_700_000_080_000;

describe('исполнения: что сделать с пропущенным, подтверждённым и неудавшимся', () => {
  it('1. полное совпадение → NO_OP: публиковать нечего', () => {
    const result = plan(input(snapshot({ portfolio: cash('100') }), venue({ collateral: '100' })));

    expect(result.kind).toBe('NO_OP');
    expect(result.deferred).toEqual([]);
    expect(result.expectedAccountVersion).toBe(7);
  });

  it('2. пропущенный BUY своей заявки: экономика применена один раз, заявка заполнена, её резерв потреблён', () => {
    const o1 = { id: 'o1', price: '0.6', size: '20' };
    const f1 = fill({ id: 'f1', orderId: 'o1' });
    const result = plan(
      input(
        snapshot({ portfolio: reserved(cash('100'), '12'), orders: [localOrder(o1)] }),
        venue({ collateral: '88', balances: [[UP, '20'], [DOWN, '0']], fills: [venueFill(f1, 'CONFIRMED')] }),
        { resolvedOrders: [venueOrder({ ...o1, filled: '20', status: 'FILLED' })] },
      ),
    );

    const correction = correctionOf(result);
    expect(money(correction.portfolio)).toEqual({ available: '88', reserved: '0', up: '20', upReserved: '0' });
    expect(correction.fills.map((item) => String(item.id))).toEqual(['f1']);
    expect(correction.orders.map((order) => [String(order.id), order.status, order.filledSize.value().toString()])).toEqual([
      ['o1', 'FILLED', '20'],
    ]);
    expect(correction.revertedFills).toEqual([]);
    // Резерв подтверждён не был (поздний getOrderState) — но и не тронут:
    // 12 − 12 потреблённых исполнением своей заявки = 0, как у площадки.
    expect(deferred(result)).toEqual(['COLLATERAL_RESERVED:NOT_CONFIRMED']);
  });

  it('3. пропущенный SELL своей заявки: позиция закрыта по FIFO, токены резерва потреблены, выручка получена', () => {
    const b0 = fill({ id: 'b0', price: '0.5', size: '20', at: T0 });
    const base = history(cash('100'), [{ fill: b0, status: 'CONFIRMED' }]);
    const o2 = { id: 'o2', side: 'SELL' as const, price: '0.7', size: '20' };
    const f2 = fill({ id: 'f2', orderId: 'o2', side: 'SELL', price: '0.7', size: '20', at: T1 });
    const result = plan(
      input(
        snapshot({ portfolio: reserved(base.portfolio, '0', [[UP, '20']]), orders: [localOrder(o2)], fills: base.records }),
        venue({ collateral: '104', fills: [venueFill(b0, 'CONFIRMED'), venueFill(f2, 'CONFIRMED')] }),
        { resolvedOrders: [venueOrder({ ...o2, filled: '20', status: 'FILLED' })] },
      ),
    );

    const correction = correctionOf(result);
    expect(money(correction.portfolio)).toEqual({ available: '104', reserved: '0', up: '0', upReserved: '0' });
    expect(correction.portfolio.hasPosition(instrumentOf(UP))).toBe(false);
    expect(correction.orders.map((order) => order.status)).toEqual(['FILLED']);
    expect(deferred(result)).toEqual(['ASSET_RESERVED:UP:NOT_CONFIRMED']);
  });

  it('4. исполнение без локальной заявки (UI, другой процесс) импортируется: деньги — из свободных', () => {
    const external = fill({ id: 'f3', orderId: 'manual-order' });
    const result = plan(
      input(snapshot({ portfolio: cash('100') }), venue({ collateral: '88', balances: [[UP, '20'], [DOWN, '0']], fills: [venueFill(external, 'CONFIRMED')] })),
    );

    const correction = correctionOf(result);
    expect(money(correction.portfolio)).toEqual({ available: '88', reserved: '0', up: '20', upReserved: '0' });
    expect(correction.fills.map((item) => String(item.id))).toEqual(['f3']);
    expect(correction.orders).toEqual([]);
    expect(result.deferred).toEqual([]);
  });

  it('5. APPLIED → CONFIRMED: только запись, экономика повторно не применяется', () => {
    const f1 = fill({ id: 'f1' });
    const local = history(cash('100'), [{ fill: f1, status: 'APPLIED' }]);
    const before = snapshot({ portfolio: local.portfolio, fills: local.records });
    const result = plan(input(before, venue({ collateral: '88', balances: [[UP, '20'], [DOWN, '0']], fills: [venueFill(f1, 'CONFIRMED')] })));

    const correction = correctionOf(result);
    expect(correction.fills.map((item) => String(item.id))).toEqual(['f1']);
    expect(correction.portfolio).toBe(before.portfolio);
    expect(correction.revertedFills).toEqual([]);
  });

  it('6. APPLIED → FAILED → REVERTED: позиция, открытая исполнением, исчезает, деньги возвращены', () => {
    const f1 = fill({ id: 'f1' });
    const local = history(cash('100'), [{ fill: f1, status: 'APPLIED' }]);
    const result = plan(input(snapshot({ portfolio: local.portfolio, fills: local.records }), venue({ collateral: '100', fills: [venueFill(f1, 'FAILED')] })));

    const correction = correctionOf(result);
    expect(correction.revertedFills.map(({ fill: item, reason }) => [String(item.id), reason])).toEqual([
      ['f1', 'venue reported the trade FAILED'],
    ]);
    expect(money(correction.portfolio)).toEqual({ available: '100', reserved: '0', up: '0', upReserved: '0' });
    expect(correction.portfolio.hasPosition(instrumentOf(UP))).toBe(false);
    expect(correction.fills).toEqual([]);
  });

  it('7. откат BUY с комиссией тейкера возвращает и номинал, и комиссию', () => {
    const f1 = fill({ id: 'f1', fee: '0.5' });
    const local = history(cash('100'), [{ fill: f1, status: 'APPLIED' }]);
    expect(money(local.portfolio).available).toBe('87.5');

    const result = plan(input(snapshot({ portfolio: local.portfolio, fills: local.records }), venue({ collateral: '100', fills: [venueFill(f1, 'FAILED')] })));

    expect(money(correctionOf(result).portfolio)).toEqual({ available: '100', reserved: '0', up: '0', upReserved: '0' });
  });

  it('8. откат SELL восстанавливает закрытые FIFO-лоты с их ценами, комиссией и нулевым PnL — а не покупает заново', () => {
    const b1 = fill({ id: 'b1', price: '0.4', size: '10', fee: '0.1', at: T0 });
    const b2 = fill({ id: 'b2', price: '0.6', size: '10', at: T1 });
    const s1 = fill({ id: 's1', side: 'SELL', price: '0.7', size: '15', fee: '0.2', at: T2 });
    const local = history(cash('100'), [
      { fill: b1, status: 'CONFIRMED' },
      { fill: b2, status: 'CONFIRMED' },
      { fill: s1, status: 'APPLIED' },
    ]);
    expect(money(local.portfolio)).toMatchObject({ available: '100.2', up: '5' });

    const result = plan(
      input(
        snapshot({ portfolio: local.portfolio, fills: local.records }),
        venue({
          collateral: '89.9',
          balances: [[UP, '20'], [DOWN, '0']],
          fills: [venueFill(b1, 'CONFIRMED'), venueFill(b2, 'CONFIRMED'), venueFill(s1, 'FAILED')],
        }),
      ),
    );

    const correction = correctionOf(result);
    const position = correction.portfolio.getPosition(instrumentOf(UP));
    expect(position?.lots.map((lot) => `${lot.quantity.value().toString()}@${lot.entryPrice.value().toString()}`)).toEqual([
      '10@0.4',
      '10@0.6',
    ]);
    expect(position?.lots[0]?.fee?.quantity.amount().value().toString()).toBe('0.1');
    expect(position?.realizedPnL.value().toString()).toBe('0');
    const before = local.records[2]?.positionBefore;
    expect(before !== undefined && position !== undefined && samePositionState(position, before)).toBe(true);
    expect(money(correction.portfolio).available).toBe('89.9');
  });

  it('9. после неудавшегося исполнения позицию меняло следующее → явный отказ, а не выдуманная история', () => {
    const b1 = fill({ id: 'b1', price: '0.4', size: '10', at: T0 });
    const b2 = fill({ id: 'b2', price: '0.6', size: '5', at: T1 });
    const local = history(cash('100'), [
      { fill: b1, status: 'APPLIED' },
      { fill: b2, status: 'CONFIRMED' },
    ]);

    const result = plan(
      input(
        snapshot({ portfolio: local.portfolio, fills: local.records }),
        venue({ collateral: '97', balances: [[UP, '5'], [DOWN, '0']], fills: [venueFill(b1, 'FAILED'), venueFill(b2, 'CONFIRMED')] }),
      ),
    );

    expect(result.kind).toBe('DEFERRED');
    expect(deferred(result)).toEqual([
      'COLLATERAL_TOTAL:REVERT_NOT_PROVABLE',
      'ASSET_QUANTITY:UP:REVERT_NOT_PROVABLE',
      'FILL:b1:REVERT_NOT_PROVABLE',
    ]);
    expect(result.deferred[0]?.detail).toContain('fill b1 (applied version 2) cannot be reverted: fill b2 of');

    // Без записи b2 (позицию изменили мимо записей) последующее изменение
    // ловит повтор Portfolio.revertFill.
    const unrecorded = plan(
      input(
        snapshot({ portfolio: local.portfolio, fills: local.records.filter((item) => String(item.fill.id) === 'b1') }),
        venue({ collateral: '97', balances: [[UP, '5'], [DOWN, '0']], fills: [venueFill(b1, 'FAILED')] }),
      ),
    );
    expect(deferred(unrecorded)).toEqual([
      'COLLATERAL_TOTAL:REVERT_NOT_PROVABLE',
      'ASSET_QUANTITY:UP:REVERT_NOT_PROVABLE',
      'FILL:b1:REVERT_NOT_PROVABLE',
    ]);
    expect(unrecorded.deferred[0]?.detail).toContain('changed after fill b1');
  });

  it('9. откат продажи, закрывшей позицию, после нового открытия и закрытия → отказ: повтор не видит закрытой истории', () => {
    // a, s (закрыла), b (открыла заново), c (снова закрыла); площадка: s FAILED.
    // Без s: a, b, c — остаток 10 @ 0.2, PnL +3, $101. Откат s повтором
    // восстановил бы 10 @ 0.5 и PnL 0 при тех же $101 и 10 токенах.
    const a = fill({ id: 'a', price: '0.5', size: '10', at: T0 });
    const s = fill({ id: 's', side: 'SELL', price: '0.9', size: '10', at: T1 });
    const b = fill({ id: 'b', price: '0.2', size: '10', at: T2 });
    const c = fill({ id: 'c', side: 'SELL', price: '0.8', size: '10', at: T3 });
    const local = history(cash('100'), [
      { fill: a, status: 'CONFIRMED' },
      { fill: s, status: 'APPLIED' },
      { fill: b, status: 'CONFIRMED' },
      { fill: c, status: 'CONFIRMED' },
    ]);
    expect(local.portfolio.getPosition(instrumentOf(UP))).toBeUndefined();
    const truth = [a, b, c].reduce(afterFill, cash('100'));
    expect(money(truth)).toEqual({ available: '101', reserved: '0', up: '10', upReserved: '0' });
    expect(truth.getPosition(instrumentOf(UP))?.lots.map((lot) => lot.entryPrice.value().toString())).toEqual(['0.2']);
    // Повтор сам по себе откат принимает: продажа закрывает позицию, текущей нет.
    const replayed = local.portfolio.revertFill(s, local.records[1]?.positionBefore);
    expect(replayed.ok && replayed.value.getPosition(instrumentOf(UP))?.lots.map((lot) => lot.entryPrice.value().toString())).toEqual(['0.5']);

    const result = plan(
      input(
        snapshot({ portfolio: local.portfolio, fills: local.records }),
        venue({
          collateral: '101',
          balances: [[UP, '10'], [DOWN, '0']],
          fills: [venueFill(a, 'CONFIRMED'), venueFill(s, 'FAILED'), venueFill(b, 'CONFIRMED'), venueFill(c, 'CONFIRMED')],
        }),
      ),
    );

    expect(result.kind).toBe('DEFERRED');
    expect(deferred(result)).toEqual([
      'COLLATERAL_TOTAL:REVERT_NOT_PROVABLE',
      'ASSET_QUANTITY:UP:REVERT_NOT_PROVABLE',
      'FILL:s:REVERT_NOT_PROVABLE',
    ]);
    expect(result.deferred[0]?.detail).toContain('fill s (applied version 3) cannot be reverted: fill b of');
  });

  it('10. сделка в полёте (MATCHED) не откатывается и не подтверждается', () => {
    const f1 = fill({ id: 'f1' });
    const local = history(cash('100'), [{ fill: f1, status: 'APPLIED' }]);
    const result = plan(input(snapshot({ portfolio: local.portfolio, fills: local.records }), venue({ collateral: '100', fills: [venueFill(f1, 'MATCHED')] })));

    expect(result.kind).toBe('DEFERRED');
    expect(deferred(result)).toEqual(['COLLATERAL_TOTAL:NOT_CONFIRMED', 'ASSET_QUANTITY:UP:NOT_CONFIRMED']);
  });

  it('11. конфликт фактов исполнения не перезаписывается', () => {
    const f1 = fill({ id: 'f1' });
    const local = history(cash('100'), [{ fill: f1, status: 'APPLIED' }]);
    const result = plan(
      input(
        snapshot({ portfolio: local.portfolio, fills: local.records }),
        venue({ collateral: '88', balances: [[UP, '20'], [DOWN, '0']], fills: [venueFill(fill({ id: 'f1', size: '21' }), 'CONFIRMED')] }),
      ),
    );

    expect(result.kind).toBe('DEFERRED');
    expect(deferred(result)).toEqual(['FILL:f1:NOT_CONFIRMED']);
  });

  it('12. конфликт финальности: локально CONFIRMED, площадка FAILED → CONFIRMED не откатывается', () => {
    const f1 = fill({ id: 'f1' });
    const local = history(cash('100'), [{ fill: f1, status: 'CONFIRMED' }]);
    const result = plan(input(snapshot({ portfolio: local.portfolio, fills: local.records }), venue({ collateral: '100', fills: [venueFill(f1, 'FAILED')] })));

    expect(result.kind).toBe('DEFERRED');
    expect(deferred(result)).toEqual([
      'COLLATERAL_TOTAL:NOT_CONFIRMED',
      'ASSET_QUANTITY:UP:NOT_CONFIRMED',
      'FILL:f1:NOT_CONFIRMED',
    ]);
  });
});

describe('заявки и резервы', () => {
  it('13. внешняя BUY импортируется фактами площадки и вместе со своим резервом; локальные поля не выдумываются', () => {
    const external = { id: 'ext', price: '0.4', size: '25', createdAtMs: 1_699_999_000_000 };
    const result = plan(input(snapshot({ portfolio: cash('100') }), venue({ collateral: '100', openOrders: [venueOpenOrder(external)] })));

    const correction = correctionOf(result);
    const [order] = correction.orders;
    expect(order?.status).toBe('OPEN');
    expect(order?.timestamp.toNumber()).toBe(1_699_999_000_000);
    expect(order?.accountId).toEqual(ACCOUNT);
    expect(order?.strategyId).toBeUndefined();
    expect(order?.reason).toBeUndefined();
    expect(order?.averagePrice).toBeUndefined();
    expect(order?.fillIds).toEqual([]);
    expect(money(correction.portfolio)).toMatchObject({ available: '90', reserved: '10' });
    expect(result.deferred).toEqual([]);
  });

  it('13. внешняя LIVE-заявка с остатком меньше порога пыли импортируется, а не откладывается (ACC-03)', () => {
    // 10 из 10.005: площадка держит заявку живой, остаток 0.005 < 0.01.
    // Раньше Order.rehydrate отвергал такой PARTIALLY_FILLED, и импорт
    // откладывался как DOMAIN_REJECTED на каждом проходе при тех же фактах.
    const external = { id: 'ext-dust', price: '0.4', size: '10.005', filled: '10' };
    const result = plan(input(snapshot({ portfolio: cash('100') }), venue({ collateral: '100', openOrders: [venueOpenOrder(external)] })));

    const correction = correctionOf(result);
    expect(correction.orders[0]?.status).toBe('PARTIALLY_FILLED');
    expect(correction.orders[0]?.filledSize.value().toString()).toBe('10');
    expect(money(correction.portfolio)).toMatchObject({ available: '99.998', reserved: '0.002' });
    expect(result.deferred).toEqual([]);
  });

  it('13. внешняя SELL на активе scope резервирует его токены', () => {
    const b0 = fill({ id: 'b0', size: '20', at: T0 });
    const base = history(cash('100'), [{ fill: b0, status: 'CONFIRMED' }]);
    const result = plan(
      input(
        snapshot({ portfolio: base.portfolio, fills: base.records }),
        venue({
          collateral: '88',
          balances: [[UP, '20'], [DOWN, '0']],
          openOrders: [venueOpenOrder({ id: 'ext-sell', side: 'SELL', price: '0.7', size: '5' })],
          fills: [venueFill(b0, 'CONFIRMED')],
        }),
      ),
    );

    expect(money(correctionOf(result).portfolio)).toEqual({ available: '88', reserved: '0', up: '20', upReserved: '5' });
  });

  it('14. отмена по ответу getOrderState применяется, резерв остаётся до подтверждения; следующий проход его снимает', () => {
    const o1 = { id: 'o1', price: '0.6', size: '20' };
    const local = snapshot({ portfolio: reserved(cash('100'), '12'), orders: [localOrder(o1)] });
    const first = plan(input(local, venue({ collateral: '100' }), { resolvedOrders: [venueOrder({ ...o1, status: 'CANCELED' })] }));

    const cancel = correctionOf(first);
    expect(cancel.orders.map((order) => [order.status, order.reason])).toEqual([['CANCELED', undefined]]);
    // Резерв не подтверждён (поздний ответ) и не снят: available занижен, а не завышен.
    expect(cancel.portfolio).toBe(local.portfolio);
    expect(deferred(first)).toEqual(['COLLATERAL_RESERVED:NOT_CONFIRMED']);

    const [canceled] = cancel.orders;
    if (canceled === undefined) throw new Error('expected the canceled order');
    const second = plan(
      input(
        { ...local, version: 8, orders: [{ order: canceled, updatedAt: local.lastMutationAt }] },
        venue({ collateral: '100' }),
      ),
    );
    expect(money(correctionOf(second).portfolio)).toMatchObject({ available: '100', reserved: '0' });
    expect(second.deferred).toEqual([]);
  });

  it('14. PENDING, которую площадка приняла, → OPEN; резерв уже стоит', () => {
    const o1 = { id: 'o1', price: '0.6', size: '20' };
    const local = snapshot({ portfolio: reserved(cash('100'), '12'), orders: [localOrder({ ...o1, status: 'PENDING' })] });
    const result = plan(input(local, venue({ collateral: '100', openOrders: [venueOpenOrder(o1)] })));

    const correction = correctionOf(result);
    expect(correction.orders.map((order) => order.status)).toEqual(['OPEN']);
    expect(correction.portfolio).toBe(local.portfolio);
  });

  it('15. частичное исполнение: заявка PARTIALLY_FILLED, резерв = остаток × цена (подтверждён площадкой)', () => {
    const o1 = { id: 'o1', price: '0.6', size: '50' };
    const f1 = fill({ id: 'f1', orderId: 'o1' });
    const result = plan(
      input(
        snapshot({ portfolio: reserved(cash('100'), '30'), orders: [localOrder(o1)] }),
        venue({
          collateral: '88',
          balances: [[UP, '20'], [DOWN, '0']],
          openOrders: [venueOpenOrder({ ...o1, filled: '20' })],
          fills: [venueFill(f1, 'CONFIRMED')],
        }),
      ),
    );

    const correction = correctionOf(result);
    expect(money(correction.portfolio)).toEqual({ available: '70', reserved: '18', up: '20', upReserved: '0' });
    const [order] = correction.orders;
    expect([order?.status, order?.filledSize.value().toString(), order?.averagePrice?.value().toString()]).toEqual([
      'PARTIALLY_FILLED',
      '20',
      '0.6',
    ]);
    expect(order?.fillIds.map(String)).toEqual(['f1']);
    expect(result.deferred).toEqual([]);
  });

  it('16. BUY на рынке вне scope импортируется: резерв collateral общий для аккаунта', () => {
    const result = plan(
      input(snapshot({ portfolio: cash('100') }), venue({ collateral: '100', openOrders: [venueOpenOrder({ id: 'ext-other', asset: OTHER, price: '0.5', size: '20' })] })),
    );

    expect(money(correctionOf(result).portfolio)).toMatchObject({ available: '90', reserved: '10' });
  });

  it('17. SELL вне scope не меняет непроверенный токенный учёт', () => {
    const local = snapshot({ portfolio: cash('100') });
    const result = plan(
      input(local, venue({ collateral: '100', openOrders: [venueOpenOrder({ id: 'ext-sell', asset: OTHER, side: 'SELL', size: '5' })] })),
    );

    expect(result.kind).toBe('DEFERRED');
    expect(deferred(result)).toEqual(['ORDER:ext-sell:ASSET_OUT_OF_SCOPE']);
    expect(result.comparison.unverifiedAssets.map(assetIdToString)).toEqual([assetIdToString(OTHER)]);
  });

  it('18. неоднозначное округление резерва BUY (UNDETERMINED) → заявка не импортируется, резерв не угадывается', () => {
    const result = plan(
      input(snapshot({ portfolio: cash('100') }), venue({ collateral: '100', openOrders: [venueOpenOrder({ id: 'odd', price: '0.123', size: '10.1234567' })] })),
    );

    expect(result.kind).toBe('DEFERRED');
    expect(deferred(result)).toEqual(['COLLATERAL_RESERVED:NOT_CONFIRMED', 'ORDER:odd:RESERVE_NOT_CONFIRMED']);
  });

  it('19. NEEDS_ORDER_LOOKUP: заявки нет среди открытых — не отмена, ничего не меняется', () => {
    const result = plan(
      input(snapshot({ portfolio: reserved(cash('100'), '12'), orders: [localOrder({ id: 'o1', price: '0.6', size: '20' })] }), venue({ collateral: '100' })),
    );

    expect(result.kind).toBe('DEFERRED');
    expect(deferred(result)).toEqual(['COLLATERAL_RESERVED:NOT_CONFIRMED', 'ORDER:o1:NOT_CONFIRMED']);
  });

  it('20. NEEDS_FRESH_PASS: необъяснённый collateral (депозит) — подтверждённое исполнение тоже ждёт', () => {
    const external = fill({ id: 'f3', orderId: 'manual-order' });
    const result = plan(
      input(snapshot({ portfolio: cash('100') }), venue({ collateral: '138', balances: [[UP, '20'], [DOWN, '0']], fills: [venueFill(external, 'CONFIRMED')] })),
    );

    expect(result.kind).toBe('DEFERRED');
    expect(deferred(result)).toEqual([
      'COLLATERAL_TOTAL:NOT_CONFIRMED',
      'ASSET_QUANTITY:UP:COLLATERAL_NOT_CONFIRMED',
      'FILL:f3:COLLATERAL_NOT_CONFIRMED',
    ]);
  });

  it('21. равные резервы из разных заявок (поздний ответ) — резерв не подтверждён, внешняя заявка ждёт', () => {
    const a = { id: 'a', price: '0.5', size: '40' };
    const b = { id: 'b', price: '0.5', size: '40' };
    const result = plan(
      input(
        snapshot({ portfolio: reserved(cash('100'), '20'), orders: [localOrder(a)] }),
        venue({ collateral: '100', openOrders: [venueOpenOrder(b)] }),
        { resolvedOrders: [venueOrder(a)] },
      ),
    );

    expect(result.kind).toBe('DEFERRED');
    expect(deferred(result)).toEqual(['COLLATERAL_RESERVED:NOT_CONFIRMED', 'ORDER:b:RESERVE_NOT_CONFIRMED']);
  });

  it('21. спорная заявка (конфликт цены) — её резерв не трогается', () => {
    const result = plan(
      input(
        snapshot({ portfolio: reserved(cash('100'), '20'), orders: [localOrder({ id: 'a', price: '0.5', size: '40' })] }),
        venue({ collateral: '100', openOrders: [venueOpenOrder({ id: 'a', price: '0.4', size: '50' })] }),
      ),
    );

    expect(result.kind).toBe('DEFERRED');
    expect(deferred(result)).toEqual(['COLLATERAL_RESERVED:NOT_CONFIRMED', 'ORDER:a:NOT_CONFIRMED']);
  });
});

describe('учёт: провенанс, двойной эффект, зависимости', () => {
  it('22. неполный провенанс инвентаря: позиция не трогается, синтетического лота нет; независимое изменение применяется', () => {
    const b0 = fill({ id: 'b0', size: '8', at: T0 });
    const base = history(cash('100'), [{ fill: b0, status: 'CONFIRMED' }]);
    const local = snapshot({ portfolio: base.portfolio, fills: base.records });
    const result = plan(
      input(
        local,
        venue({
          collateral: '95.2',
          balances: [[UP, '10'], [DOWN, '0']],
          openOrders: [venueOpenOrder({ id: 'ext', price: '0.4', size: '25' })],
          fills: [venueFill(b0, 'CONFIRMED')],
        }),
      ),
    );

    const correction = correctionOf(result);
    expect(correction.portfolio.getPosition(instrumentOf(UP))).toBe(local.portfolio.getPosition(instrumentOf(UP)));
    expect(money(correction.portfolio)).toEqual({ available: '85.2', reserved: '10', up: '8', upReserved: '0' });
    expect(deferred(result)).toEqual(['ASSET_QUANTITY:UP:NOT_CONFIRMED']);
    const quantity = result.deferred[0]?.mismatch;
    expect(quantity?.subject === 'ASSET_QUANTITY' && quantity.provenance).toBe('UNKNOWN');
  });

  it('23. эффект исполнения уже отражён локально без записи → импорт отвергнут проверкой: экономика не применяется дважды', () => {
    const f1 = fill({ id: 'f1' });
    // Портфель уже содержит тот же эффект с более ранней отметкой времени —
    // ловит проверка кандидата.
    const effect = fill({ id: 'f1', at: T0 });
    const result = plan(
      input(snapshot({ portfolio: afterFill(cash('100'), effect) }), venue({ collateral: '88', balances: [[UP, '20'], [DOWN, '0']], fills: [venueFill(f1, 'CONFIRMED')] })),
    );

    expect(result.kind).toBe('DEFERRED');
    expect(deferred(result)).toEqual(['FILL:f1:CANDIDATE_DIVERGES']);
    expect(result.deferred[0]?.detail).toContain('collateral after fills is 76, venue reports 88');

    // Тот же эффект с временем самого исполнения раньше ловит правило момента:
    // позиция менялась в этот момент без записи.
    const sameMoment = plan(
      input(snapshot({ portfolio: afterFill(cash('100'), f1) }), venue({ collateral: '88', balances: [[UP, '20'], [DOWN, '0']], fills: [venueFill(f1, 'CONFIRMED')] })),
    );
    expect(deferred(sameMoment)).toEqual(['FILL:f1:FIFO_NOT_PROVABLE']);
    expect(sameMoment.deferred[0]?.detail).toContain('with an unrecorded change of position');
  });

  it('24. исполнение живой заявки, состояние которой площадка не сообщила, не применяется отдельно от заявки', () => {
    const f1 = fill({ id: 'f1', orderId: 'o1' });
    const result = plan(
      input(
        snapshot({ portfolio: reserved(cash('100'), '12'), orders: [localOrder({ id: 'o1', price: '0.6', size: '20' })] }),
        venue({ collateral: '88', balances: [[UP, '20'], [DOWN, '0']], fills: [venueFill(f1, 'CONFIRMED')] }),
      ),
    );

    expect(result.kind).toBe('DEFERRED');
    expect(deferred(result)).toEqual([
      'COLLATERAL_TOTAL:ORDER_STATE_UNKNOWN',
      'COLLATERAL_RESERVED:NOT_CONFIRMED',
      'ASSET_QUANTITY:UP:ORDER_STATE_UNKNOWN',
      'ORDER:o1:NOT_CONFIRMED',
      'FILL:f1:ORDER_STATE_UNKNOWN',
    ]);
  });

  it('24. подтверждённое исполнение применяется, а сделка в полёте на другом активе ждёт — кандидат согласован', () => {
    const confirmed = fill({ id: 'f3', orderId: 'manual-a' });
    const inFlight = fill({ id: 'f4', orderId: 'manual-b', asset: DOWN, size: '10' });
    const result = plan(
      input(
        snapshot({ portfolio: cash('100') }),
        venue({
          collateral: '88',
          balances: [[UP, '20'], [DOWN, '0']],
          fills: [venueFill(confirmed, 'CONFIRMED'), venueFill(inFlight, 'MATCHED')],
        }),
      ),
    );

    const correction = correctionOf(result);
    expect(correction.fills.map((item) => String(item.id))).toEqual(['f3']);
    expect(money(correction.portfolio)).toMatchObject({ available: '88', up: '20' });
    expect(correction.portfolio.hasPosition(instrumentOf(DOWN))).toBe(false);
    expect(deferred(result)).toEqual(['FILL:f4:NOT_CONFIRMED']);
  });

  it('24. подтверждённый резерв, зависящий от неподтверждённого заполнения заявки, не применяется: available не завышается', () => {
    const o1 = { id: 'o1', price: '0.6', size: '50' };
    // Площадка уже засчитала 20 (size_matched), а сделка ещё MATCHED.
    const inFlight = fill({ id: 'f1', orderId: 'o1' });
    const result = plan(
      input(
        snapshot({ portfolio: reserved(cash('100'), '30'), orders: [localOrder(o1)] }),
        venue({ collateral: '100', openOrders: [venueOpenOrder({ ...o1, filled: '20' })], fills: [venueFill(inFlight, 'MATCHED')] }),
      ),
    );

    expect(result.kind).toBe('DEFERRED');
    expect(deferred(result)).toEqual([
      'COLLATERAL_RESERVED:DEPENDS_ON_DEFERRED',
      'ORDER:o1:ORDER_PROGRESS_UNEXPLAINED',
      'FILL:f1:NOT_CONFIRMED',
    ]);
  });

  it('24. подтверждённое исполнение объясняет лишь часть заполнения заявки (остаток в полёте) → пакет ждёт целиком', () => {
    const o1 = { id: 'o1', price: '0.6', size: '50' };
    const confirmed = fill({ id: 'f1', orderId: 'o1', size: '10', at: T0 });
    const inFlight = fill({ id: 'f2', orderId: 'o1', size: '10', at: T1 });
    const result = plan(
      input(
        snapshot({ portfolio: reserved(cash('100'), '30'), orders: [localOrder(o1)] }),
        venue({
          collateral: '94',
          balances: [[UP, '10'], [DOWN, '0']],
          openOrders: [venueOpenOrder({ ...o1, filled: '20' })],
          fills: [venueFill(confirmed, 'CONFIRMED'), venueFill(inFlight, 'MATCHED')],
        }),
      ),
    );

    expect(result.kind).toBe('DEFERRED');
    expect(deferred(result)).toEqual([
      'COLLATERAL_TOTAL:ORDER_PROGRESS_UNEXPLAINED',
      'COLLATERAL_RESERVED:DEPENDS_ON_DEFERRED',
      'ASSET_QUANTITY:UP:ORDER_PROGRESS_UNEXPLAINED',
      'ORDER:o1:ORDER_PROGRESS_UNEXPLAINED',
      'FILL:f1:ORDER_PROGRESS_UNEXPLAINED',
      'FILL:f2:NOT_CONFIRMED',
    ]);
  });

  it('24. два неудавшихся исполнения одного инструмента откатываются от последнего применённого', () => {
    const b1 = fill({ id: 'b1', price: '0.4', size: '10', at: T0 });
    const b2 = fill({ id: 'b2', price: '0.6', size: '5', at: T1 });
    const local = history(cash('100'), [
      { fill: b1, status: 'APPLIED' },
      { fill: b2, status: 'APPLIED' },
    ]);
    const result = plan(
      input(snapshot({ portfolio: local.portfolio, fills: local.records }), venue({ collateral: '100', fills: [venueFill(b1, 'FAILED'), venueFill(b2, 'FAILED')] })),
    );

    const correction = correctionOf(result);
    expect(correction.revertedFills.map(({ fill: item }) => String(item.id))).toEqual(['b1', 'b2']);
    expect(money(correction.portfolio)).toEqual({ available: '100', reserved: '0', up: '0', upReserved: '0' });
  });

  it('24. откату не мешают поздние записи другого актива и откатанные (REVERTED) записи того же актива', () => {
    const a = fill({ id: 'a', price: '0.4', size: '10', at: T0 });
    const d = fill({ id: 'd', asset: DOWN, price: '0.5', size: '10', at: T1 });
    const x = fill({ id: 'x', price: '0.6', size: '5', at: T2 });
    const local = history(cash('100'), [
      { fill: a, status: 'APPLIED' },
      { fill: d, status: 'CONFIRMED' },
    ]);

    const result = plan(
      input(
        snapshot({ portfolio: local.portfolio, fills: [...local.records, record(x, 'REVERTED', 9)] }),
        venue({ collateral: '95', balances: [[UP, '0'], [DOWN, '10']], fills: [venueFill(a, 'FAILED'), venueFill(d, 'CONFIRMED')] }),
      ),
    );

    const correction = correctionOf(result);
    expect(correction.revertedFills.map(({ fill: item }) => String(item.id))).toEqual(['a']);
    expect(money(correction.portfolio)).toEqual({ available: '95', reserved: '0', up: '0', upReserved: '0' });
    expect(correction.portfolio.getPosition(instrumentOf(DOWN))?.quantity.value().toString()).toBe('10');
    expect(result.deferred).toEqual([]);
  });

  it('24. порядок откатов — из appliedVersion: ни индекс записи, ни время площадки, ни FillId его не задают', () => {
    // Применено: b0 (T0) → b (T1, v3) → c (T3, v4) → a (T2, v5): событие a
    // пришло позже c. Откатывать — a, c, b. По времени (c первым) и по FillId
    // в любую сторону порядок неверен, и повтор отката бы не совпал.
    const b0 = fill({ id: 'b0', price: '0.5', size: '10', at: T0 });
    const b = fill({ id: 'b', price: '0.4', size: '10', at: T1 });
    const c = fill({ id: 'c', price: '0.6', size: '5', at: T3 });
    const a = fill({ id: 'a', price: '0.3', size: '4', at: T2 });
    const local = history(cash('100'), [
      { fill: b0, status: 'CONFIRMED' },
      { fill: b, status: 'APPLIED' },
      { fill: c, status: 'APPLIED' },
      { fill: a, status: 'APPLIED' },
    ]);
    const venueState = venue({
      collateral: '95',
      balances: [[UP, '10'], [DOWN, '0']],
      fills: [venueFill(a, 'FAILED'), venueFill(b, 'FAILED'), venueFill(c, 'FAILED')],
    });
    const given = plan(input(snapshot({ portfolio: local.portfolio, fills: local.records }), venueState));
    const permuted = plan(input(snapshot({ portfolio: local.portfolio, fills: [...local.records].reverse() }), venueState));

    for (const result of [given, permuted]) {
      const correction = correctionOf(result);
      expect(correction.revertedFills.map(({ fill: item }) => String(item.id))).toEqual(['a', 'b', 'c']);
      expect(money(correction.portfolio)).toEqual({ available: '95', reserved: '0', up: '10', upReserved: '0' });
      expect(result.deferred).toEqual([]);
    }
  });

  it('24. две откатываемые записи одной версии применения: порядок неизвестен → отказ, а не угаданный порядок', () => {
    // b1 применено раньше a2. При равных версиях запасной порядок по FillId
    // (a2, b1) случайно верен — без явного отказа план откатил бы по догадке.
    const b1 = fill({ id: 'b1', price: '0.4', size: '10', at: T0 });
    const a2 = fill({ id: 'a2', price: '0.6', size: '5', at: T1 });
    const local = history(cash('100'), [
      { fill: b1, status: 'APPLIED' },
      { fill: a2, status: 'APPLIED' },
    ]);
    const tied = local.records.map((item) => ({ ...item, appliedVersion: 3 }));
    const result = plan(
      input(snapshot({ portfolio: local.portfolio, fills: tied }), venue({ collateral: '100', fills: [venueFill(b1, 'FAILED'), venueFill(a2, 'FAILED')] })),
    );

    expect(result.kind).toBe('DEFERRED');
    expect(deferred(result)).toEqual([
      'COLLATERAL_TOTAL:REVERT_NOT_PROVABLE',
      'ASSET_QUANTITY:UP:REVERT_NOT_PROVABLE',
      'FILL:a2:REVERT_NOT_PROVABLE',
      'FILL:b1:REVERT_NOT_PROVABLE',
    ]);
    expect(result.deferred[0]?.detail).toBe('fills a2 and b1 share applied version 3: their application order is unknown');
  });

  it('резерв не помещается в деньги кандидата → план без экономики и резервов: изменения без денег безопасны всегда', () => {
    // Локально 10, на площадке 100 (необъяснённый депозит) и внешняя BUY на 50.
    const result = plan(
      input(snapshot({ portfolio: cash('10') }), venue({ collateral: '100', openOrders: [venueOpenOrder({ id: 'ext', price: '0.5', size: '100' })] })),
    );

    expect(result.kind).toBe('DEFERRED');
    expect(deferred(result)).toEqual([
      'COLLATERAL_TOTAL:NOT_CONFIRMED',
      'COLLATERAL_RESERVED:CANDIDATE_DIVERGES',
      'ORDER:ext:CANDIDATE_DIVERGES',
    ]);
    expect(result.deferred[1]?.detail).toContain('collateral reservation 50');
  });

  it('локальная живая заявка без своего резерва: исполнение потребило бы резерв, которого нет → пакет ждёт', () => {
    const o1 = { id: 'o1', price: '0.6', size: '20' };
    const f1 = fill({ id: 'f1', orderId: 'o1' });
    const result = plan(
      input(
        snapshot({ portfolio: cash('100'), orders: [localOrder(o1)] }),
        venue({ collateral: '88', balances: [[UP, '20'], [DOWN, '0']], fills: [venueFill(f1, 'CONFIRMED')] }),
        { resolvedOrders: [venueOrder({ ...o1, filled: '20', status: 'FILLED' })] },
      ),
    );

    expect(result.kind).toBe('DEFERRED');
    expect(deferred(result)).toEqual([
      'COLLATERAL_TOTAL:CANDIDATE_DIVERGES',
      'COLLATERAL_RESERVED:NOT_CONFIRMED',
      'ASSET_QUANTITY:UP:CANDIDATE_DIVERGES',
      'ORDER:o1:CANDIDATE_DIVERGES',
      'FILL:f1:CANDIDATE_DIVERGES',
    ]);
    expect(result.deferred[0]?.detail).toContain('only 0 is reserved');
  });

  it('SELL на активе с неподтверждённым количеством не импортируется: резерв токенов без подтверждённых токенов', () => {
    const b0 = fill({ id: 'b0', size: '8', at: T0 });
    const base = history(cash('100'), [{ fill: b0, status: 'CONFIRMED' }]);
    const result = plan(
      input(
        snapshot({ portfolio: base.portfolio, fills: base.records }),
        venue({
          collateral: '95.2',
          balances: [[UP, '10'], [DOWN, '0']],
          openOrders: [venueOpenOrder({ id: 'ext-sell', side: 'SELL', price: '0.7', size: '5' })],
          fills: [venueFill(b0, 'CONFIRMED')],
        }),
      ),
    );

    expect(result.kind).toBe('DEFERRED');
    expect(deferred(result)).toEqual([
      'ASSET_QUANTITY:UP:NOT_CONFIRMED',
      'ASSET_RESERVED:UP:DEPENDS_ON_DEFERRED',
      'ORDER:ext-sell:RESERVE_NOT_CONFIRMED',
    ]);
  });

  it('25. кандидат каждой коррекции — валидный агрегат: Portfolio.create заново, total = площадке', () => {
    const o1 = { id: 'o1', price: '0.6', size: '50' };
    const f1 = fill({ id: 'f1', orderId: 'o1' });
    const correction = correctionOf(
      plan(
        input(
          snapshot({ portfolio: reserved(cash('100'), '30'), orders: [localOrder(o1)] }),
          venue({
            collateral: '88',
            balances: [[UP, '20'], [DOWN, '0']],
            openOrders: [venueOpenOrder({ ...o1, filled: '20' })],
            fills: [venueFill(f1, 'CONFIRMED')],
          }),
        ),
      ),
    );

    expect(correction.portfolio.balance.total().value().toString()).toBe('88');
    const up = correction.portfolio.getPosition(instrumentOf(UP));
    const tokens = correction.portfolio.tokenBalances.get(instrumentOf(UP));
    expect(up?.quantity.equals(tokens?.total() ?? up.quantity)).toBe(true);
  });

  it('26. продажа сверх известных лотов (неизвестная себестоимость) — не применяется: ни отрицательных, ни нулевых лотов, ни ложного PnL', () => {
    const b0 = fill({ id: 'b0', size: '8', at: T0 });
    const base = history(cash('100'), [{ fill: b0, status: 'CONFIRMED' }]);
    const local = snapshot({ portfolio: base.portfolio, fills: base.records });
    const sold = fill({ id: 's9', orderId: 'manual-sell', side: 'SELL', price: '0.7', size: '10', at: T3 });
    const result = plan(
      input(local, venue({ collateral: '102.2', fills: [venueFill(b0, 'CONFIRMED'), venueFill(sold, 'CONFIRMED')] })),
    );

    expect(result.kind).toBe('DEFERRED');
    expect(deferred(result)).toEqual([
      'COLLATERAL_TOTAL:ASSET_NOT_CONFIRMED',
      'ASSET_QUANTITY:UP:NOT_CONFIRMED',
      'FILL:s9:ASSET_NOT_CONFIRMED',
    ]);
    expect(local.portfolio.getPosition(instrumentOf(UP))?.realizedPnL.value().toString()).toBe('0');
  });
});

describe('история инструмента и идентичность заявки', () => {
  it('исторический BUY под уже применённой продажей: FIFO не доказать → экономика отложена, а не вставлена в текущую позицию', () => {
    // Пример ревью (здесь T0…T3): BUY 10 @ 0.80, BUY 10 @ 0.20 (пропущено),
    // BUY 10 @ 0.60, SELL 15 @ 0.90. История: 5 @ 0.20 + 10 @ 0.60 = 7.00.
    // Импорт в текущую позицию дал бы 10 @ 0.20 + 5 @ 0.60 = 5.00 — при тех
    // же деньгах и количестве.
    const b1 = fill({ id: 'b1', price: '0.8', size: '10', at: T0 });
    const b2 = fill({ id: 'b2', price: '0.2', size: '10', at: T1 });
    const b3 = fill({ id: 'b3', price: '0.6', size: '10', at: T2 });
    const s4 = fill({ id: 's4', side: 'SELL', price: '0.9', size: '15', at: T3 });
    const local = history(cash('100'), [
      { fill: b1, status: 'CONFIRMED' },
      { fill: b3, status: 'CONFIRMED' },
      { fill: s4, status: 'CONFIRMED' },
    ]);
    expect(money(local.portfolio)).toEqual({ available: '99.5', reserved: '0', up: '5', upReserved: '0' });

    const result = plan(
      input(
        snapshot({ portfolio: local.portfolio, fills: local.records }),
        venue({ collateral: '97.5', balances: [[UP, '15'], [DOWN, '0']], fills: [venueFill(b2, 'CONFIRMED')] }),
      ),
    );

    expect(result.kind).toBe('DEFERRED');
    expect(deferred(result)).toEqual([
      'COLLATERAL_TOTAL:FIFO_NOT_PROVABLE',
      'ASSET_QUANTITY:UP:FIFO_NOT_PROVABLE',
      'FILL:b2:FIFO_NOT_PROVABLE',
    ]);
    expect(result.deferred[0]?.detail).toContain('precedes fill s4');
  });

  it('исторический SELL под уже применённой покупкой: закрытие и новое открытие позиции импортом не восстановить', () => {
    // T0 BUY 10, T1 SELL 10 (пропущено — позиция закрыта), T2 BUY 10 (новая позиция).
    // Импорт в текущую позицию оставил бы её открытой с T0.
    const b0 = fill({ id: 'b0', price: '0.5', size: '10', at: T0 });
    const s1 = fill({ id: 's1', side: 'SELL', price: '0.8', size: '10', at: T1 });
    const b2 = fill({ id: 'b2', price: '0.6', size: '10', at: T2 });
    const local = history(cash('100'), [
      { fill: b0, status: 'CONFIRMED' },
      { fill: b2, status: 'CONFIRMED' },
    ]);

    const result = plan(
      input(
        snapshot({ portfolio: local.portfolio, fills: local.records }),
        venue({ collateral: '97', balances: [[UP, '10'], [DOWN, '0']], fills: [venueFill(s1, 'CONFIRMED')] }),
      ),
    );

    expect(result.kind).toBe('DEFERRED');
    expect(deferred(result)).toEqual([
      'COLLATERAL_TOTAL:FIFO_NOT_PROVABLE',
      'ASSET_QUANTITY:UP:FIFO_NOT_PROVABLE',
      'FILL:s1:FIFO_NOT_PROVABLE',
    ]);
    expect(result.deferred[0]?.detail).toContain('precedes fill b2');
  });

  it('история без записей (позиция инициализации) тоже держит импорт: последнее изменение позиции позже исполнения', () => {
    const b1 = fill({ id: 'b1', price: '0.8', size: '10', at: T0 });
    const b2 = fill({ id: 'b2', price: '0.2', size: '10', at: T1 });
    const b3 = fill({ id: 'b3', price: '0.6', size: '10', at: T2 });
    const local = history(cash('100'), [
      { fill: b1, status: 'CONFIRMED' },
      { fill: b3, status: 'CONFIRMED' },
    ]);

    const result = plan(
      input(
        snapshot({ portfolio: local.portfolio }),
        venue({ collateral: '84', balances: [[UP, '30'], [DOWN, '0']], fills: [venueFill(b2, 'CONFIRMED')] }),
      ),
    );

    expect(result.kind).toBe('DEFERRED');
    expect(deferred(result)).toContain('FILL:b2:FIFO_NOT_PROVABLE');
    expect(result.deferred.find((item) => item.reason === 'FIFO_NOT_PROVABLE')?.detail).toContain('precedes the last change of position');
  });

  it('позиция закрыта и удалена: историю после пропущенной покупки видят только записи', () => {
    // BUY 10 @ 0.80, BUY 10 @ 0.20 (пропущено), BUY 10 @ 0.60, SELL 20 @ 0.90 —
    // локально позиция закрыта. История: остаток 10 @ 0.60; импорт открыл бы
    // новую позицию 10 @ 0.20.
    const b0 = fill({ id: 'b0', price: '0.8', size: '10', at: T0 });
    const b1 = fill({ id: 'b1', price: '0.2', size: '10', at: T1 });
    const b2 = fill({ id: 'b2', price: '0.6', size: '10', at: T2 });
    const s3 = fill({ id: 's3', side: 'SELL', price: '0.9', size: '20', at: T3 });
    const local = history(cash('100'), [
      { fill: b0, status: 'CONFIRMED' },
      { fill: b2, status: 'CONFIRMED' },
      { fill: s3, status: 'CONFIRMED' },
    ]);
    expect(local.portfolio.getPosition(instrumentOf(UP))).toBeUndefined();

    const result = plan(
      input(
        snapshot({ portfolio: local.portfolio, fills: local.records }),
        venue({ collateral: '102', balances: [[UP, '10'], [DOWN, '0']], fills: [venueFill(b1, 'CONFIRMED')] }),
      ),
    );

    expect(result.kind).toBe('DEFERRED');
    expect(deferred(result)).toContain('FILL:b1:FIFO_NOT_PROVABLE');
    expect(result.deferred.find((item) => item.reason === 'FIFO_NOT_PROVABLE')?.detail).toContain('precedes fill s3');
  });

  it('пропущенная покупка того же момента, что локальная продажа, не импортируется: какой лот закрыт — не доказать', () => {
    // В момент T: A BUY 10 @ 0.5 и S SELL 5 @ 0.9 есть, B BUY 10 @ 0.2 пропущено.
    // Импорт дал бы 5 @ 0.5 + 10 @ 0.2; порядок B, A, S — 5 @ 0.2 + 10 @ 0.5.
    const a = fill({ id: 'a', price: '0.5', size: '10', at: T1 });
    const sell = fill({ id: 's', side: 'SELL', price: '0.9', size: '5', at: T1 });
    const b = fill({ id: 'b', price: '0.2', size: '10', at: T1 });
    const local = history(cash('100'), [
      { fill: a, status: 'CONFIRMED' },
      { fill: sell, status: 'CONFIRMED' },
    ]);

    const result = plan(
      input(
        snapshot({ portfolio: local.portfolio, fills: local.records }),
        venue({ collateral: '97.5', balances: [[UP, '15'], [DOWN, '0']], fills: [venueFill(b, 'CONFIRMED')] }),
      ),
    );

    expect(result.kind).toBe('DEFERRED');
    expect(deferred(result)).toContain('FILL:b:FIFO_NOT_PROVABLE');
    expect(result.deferred.find((item) => item.reason === 'FIFO_NOT_PROVABLE')?.detail).toContain('precedes fill s');
  });

  it('пропущенные покупка и продажа одного момента: покупка раньше — продажа берёт её лот, а не отказывает', () => {
    const sell = fill({ id: 'a-sell', side: 'SELL', price: '0.8', size: '5', at: T1 });
    const buy = fill({ id: 'b-buy', price: '0.5', size: '10', at: T1 });

    const result = plan(
      input(
        snapshot({ portfolio: cash('100') }),
        venue({ collateral: '99', balances: [[UP, '5'], [DOWN, '0']], fills: [venueFill(sell, 'CONFIRMED'), venueFill(buy, 'CONFIRMED')] }),
      ),
    );

    const correction = correctionOf(result);
    expect(correction.fills.map((item) => String(item.id))).toEqual(['a-sell', 'b-buy']);
    expect(money(correction.portfolio)).toEqual({ available: '99', reserved: '0', up: '5', upReserved: '0' });
    expect(result.deferred).toEqual([]);
  });

  it('откатанная (REVERTED) поздняя запись историей не считается', () => {
    const b0 = fill({ id: 'b0', price: '0.5', size: '10', at: T0 });
    const b1 = fill({ id: 'b1', price: '0.2', size: '10', at: T1 });
    const x = fill({ id: 'x', price: '0.6', size: '5', at: T2 });
    const base = history(cash('100'), [{ fill: b0, status: 'CONFIRMED' }]);

    const result = plan(
      input(
        snapshot({ portfolio: base.portfolio, fills: [...base.records, record(x, 'REVERTED', 3)] }),
        venue({ collateral: '93', balances: [[UP, '20'], [DOWN, '0']], fills: [venueFill(b1, 'CONFIRMED')] }),
      ),
    );

    const correction = correctionOf(result);
    expect(correction.fills.map((item) => String(item.id))).toEqual(['b1']);
    expect(money(correction.portfolio)).toEqual({ available: '93', reserved: '0', up: '20', upReserved: '0' });
    expect(result.deferred).toEqual([]);
  });

  it('исполнение того же момента, что последняя локальная запись, импортируется: равное время — не «позже», цена та же', () => {
    const b1 = fill({ id: 'b1', price: '0.8', size: '10', at: T1 });
    const b2 = fill({ id: 'b2', price: '0.8', size: '5', at: T1 });
    const local = history(cash('100'), [{ fill: b1, status: 'CONFIRMED' }]);

    const result = plan(
      input(
        snapshot({ portfolio: local.portfolio, fills: local.records }),
        venue({ collateral: '88', balances: [[UP, '15'], [DOWN, '0']], fills: [venueFill(b2, 'CONFIRMED')] }),
      ),
    );

    const correction = correctionOf(result);
    expect(correction.fills.map((item) => String(item.id))).toEqual(['b2']);
    expect(money(correction.portfolio)).toEqual({ available: '88', reserved: '0', up: '15', upReserved: '0' });
    expect(result.deferred).toEqual([]);
  });

  it('покупка того же момента, что локальная покупка по другой цене, не импортируется: очередь лотов момента не доказать', () => {
    // Импорт встал бы за локальным лотом (10 @ 0.8, 10 @ 0.2), а на площадке
    // мог быть и обратный порядок: следующая продажа закрыла бы другой лот.
    const b1 = fill({ id: 'b1', price: '0.8', size: '10', at: T1 });
    const b2 = fill({ id: 'b2', price: '0.2', size: '10', at: T1 });
    const local = history(cash('100'), [{ fill: b1, status: 'CONFIRMED' }]);

    const result = plan(
      input(
        snapshot({ portfolio: local.portfolio, fills: local.records }),
        venue({ collateral: '90', balances: [[UP, '20'], [DOWN, '0']], fills: [venueFill(b2, 'CONFIRMED')] }),
      ),
    );

    expect(result.kind).toBe('DEFERRED');
    expect(deferred(result)).toEqual([
      'COLLATERAL_TOTAL:FIFO_NOT_PROVABLE',
      'ASSET_QUANTITY:UP:FIFO_NOT_PROVABLE',
      'FILL:b2:FIFO_NOT_PROVABLE',
    ]);
    expect(result.deferred[0]?.detail).toContain('fills b1 and b2 of');
    expect(result.deferred[0]?.detail).toContain('the order of their FIFO lots is unknown');
  });

  it('позднее исполнение, которое этот же пакет откатывает, историей не считается: откат, затем импорт', () => {
    const b1 = fill({ id: 'b1', price: '0.4', size: '10', at: T0 });
    const b2 = fill({ id: 'b2', price: '0.2', size: '10', at: T1 });
    const b3 = fill({ id: 'b3', price: '0.6', size: '5', at: T2 });
    const local = history(cash('100'), [
      { fill: b1, status: 'CONFIRMED' },
      { fill: b3, status: 'APPLIED' },
    ]);

    const result = plan(
      input(
        snapshot({ portfolio: local.portfolio, fills: local.records }),
        venue({ collateral: '94', balances: [[UP, '20'], [DOWN, '0']], fills: [venueFill(b2, 'CONFIRMED'), venueFill(b3, 'FAILED')] }),
      ),
    );

    const correction = correctionOf(result);
    expect(correction.revertedFills.map(({ fill: item }) => String(item.id))).toEqual(['b3']);
    expect(correction.fills.map((item) => String(item.id))).toEqual(['b2']);
    expect(money(correction.portfolio)).toEqual({ available: '94', reserved: '0', up: '20', upReserved: '0' });
    expect(result.deferred).toEqual([]);
  });

  it('исполнение заявки с конфликтом идентичности не применяется: заявка не меняется, резерв по её локальной цене не считается', () => {
    // Локально A: 0.50 × 40; на площадке A: 0.40 × 40, исполнено 10.
    const a = { id: 'a', price: '0.5', size: '40' };
    const f1 = fill({ id: 'f1', orderId: 'a', price: '0.4', size: '10', at: T1 });
    const local = snapshot({ portfolio: reserved(cash('100'), '20'), orders: [localOrder(a)] });

    const result = plan(
      input(
        local,
        venue({
          collateral: '96',
          balances: [[UP, '10'], [DOWN, '0']],
          openOrders: [venueOpenOrder({ id: 'a', price: '0.4', size: '40', filled: '10' })],
          fills: [venueFill(f1, 'CONFIRMED')],
        }),
      ),
    );

    expect(result.kind).toBe('DEFERRED');
    expect(deferred(result)).toEqual(expect.arrayContaining(['ORDER:a:NOT_CONFIRMED', 'FILL:f1:ORDER_CONFLICT']));
    expect(result.deferred.find((item) => item.reason === 'ORDER_CONFLICT')?.detail).toBe(
      'fill f1 belongs to order a whose identity conflicts with the venue',
    );
    const conflict = result.comparison.mismatches.find((item) => item.subject === 'ORDER');
    expect(conflict?.subject === 'ORDER' && conflict.kind).toBe('IDENTITY_CONFLICT');
  });
});

describe('порядок сделок одного момента', () => {
  /** Метки отложенного пакета: деньги, количество UP и исполнения. */
  function fifoDeferred(...fillIds: string[]): string[] {
    return [
      'COLLATERAL_TOTAL:FIFO_NOT_PROVABLE',
      'ASSET_QUANTITY:UP:FIFO_NOT_PROVABLE',
      ...fillIds.map((id) => `FILL:${id}:FIFO_NOT_PROVABLE`),
    ];
  }

  /** Реализованный PnL позиции UP строкой. */
  function realized(candidate: Portfolio): string | undefined {
    return candidate.getPosition(instrumentOf(UP))?.realizedPnL.value().toString();
  }

  it('покупки по 0.80 и 0.20 и продажа в один момент: порядок не берётся из FillId — экономика отложена при любых ID', () => {
    // Оба порядка покупок согласованы с площадкой ($99, 10 токенов), а учёт
    // разный: PnL +1 и остаток 10 @ 0.20 либо +7 и остаток 10 @ 0.80.
    const moment = (cheapId: string, dearId: string) => ({
      dear: fill({ id: dearId, price: '0.8', size: '10', at: T1 }),
      cheap: fill({ id: cheapId, price: '0.2', size: '10', at: T1 }),
      sell: fill({ id: 's', side: 'SELL', price: '0.9', size: '10', at: T1 }),
    });
    const { dear, cheap, sell } = moment('b-a', 'b-b');
    const dearFirst = [dear, cheap, sell].reduce(afterFill, cash('100'));
    const cheapFirst = [cheap, dear, sell].reduce(afterFill, cash('100'));
    expect(money(dearFirst)).toEqual({ available: '99', reserved: '0', up: '10', upReserved: '0' });
    expect(money(cheapFirst)).toEqual(money(dearFirst));
    expect([realized(dearFirst), realized(cheapFirst)]).toEqual(['1', '7']);

    for (const [cheapId, dearId] of [
      ['b-a', 'b-b'],
      ['b-b', 'b-a'],
    ] as const) {
      const fills = moment(cheapId, dearId);
      const result = plan(
        input(
          snapshot({ portfolio: cash('100') }),
          venue({
            collateral: '99',
            balances: [[UP, '10'], [DOWN, '0']],
            fills: [fills.dear, fills.cheap, fills.sell].map((item) => venueFill(item, 'CONFIRMED')),
          }),
        ),
      );

      expect(result.kind).toBe('DEFERRED');
      expect(deferred(result)).toEqual(fifoDeferred('b-a', 'b-b', 's'));
      expect(result.deferred[0]?.detail).toContain('fills b-a and b-b of');
    }
  });

  it('каждый момент инструмента проверяется отдельно: ранний момент без вопросов не снимает проверку позднего', () => {
    const early = fill({ id: 'e', price: '0.5', size: '10', at: T0 });
    const dear = fill({ id: 'b-a', price: '0.8', size: '10', at: T1 });
    const cheap = fill({ id: 'b-b', price: '0.2', size: '10', at: T1 });
    const sell = fill({ id: 's', side: 'SELL', price: '0.9', size: '10', at: T1 });

    const result = plan(
      input(
        snapshot({ portfolio: cash('100') }),
        venue({ collateral: '94', balances: [[UP, '20'], [DOWN, '0']], fills: [early, dear, cheap, sell].map((item) => venueFill(item, 'CONFIRMED')) }),
      ),
    );

    expect(result.kind).toBe('DEFERRED');
    expect(deferred(result)).toEqual(fifoDeferred('b-a', 'b-b', 'e', 's'));
    expect(result.deferred[0]?.detail).toContain('fills b-a and b-b of');
  });

  it('каждый инструмент момента проверяется отдельно: чистый момент UP не снимает проверку DOWN в то же время', () => {
    // FillId UP сортируется первым: его момент проверяется раньше.
    const up = fill({ id: 'a-up', price: '0.5', size: '10', at: T1 });
    const dear = fill({ id: 'd1', asset: DOWN, price: '0.8', size: '10', at: T1 });
    const cheap = fill({ id: 'd2', asset: DOWN, price: '0.2', size: '10', at: T1 });

    const result = plan(
      input(
        snapshot({ portfolio: cash('100') }),
        venue({ collateral: '85', balances: [[UP, '10'], [DOWN, '20']], fills: [up, dear, cheap].map((item) => venueFill(item, 'CONFIRMED')) }),
      ),
    );

    expect(result.kind).toBe('DEFERRED');
    expect(result.deferred.every((item) => item.reason === 'FIFO_NOT_PROVABLE')).toBe(true);
    expect(result.deferred[0]?.detail).toContain('fills d1 and d2 of');
  });

  it('сделки разных инструментов одного момента друг другу не участники: покупки UP и DOWN по разной цене импортируются', () => {
    const up = fill({ id: 'u', price: '0.8', size: '10', at: T1 });
    const down = fill({ id: 'd', asset: DOWN, price: '0.2', size: '10', at: T1 });

    const result = plan(
      input(
        snapshot({ portfolio: cash('100') }),
        venue({ collateral: '90', balances: [[UP, '10'], [DOWN, '10']], fills: [up, down].map((item) => venueFill(item, 'CONFIRMED')) }),
      ),
    );

    const correction = correctionOf(result);
    expect(money(correction.portfolio)).toEqual({ available: '90', reserved: '0', up: '10', upReserved: '0' });
    expect(correction.portfolio.getPosition(instrumentOf(DOWN))?.quantity.value().toString()).toBe('10');
    expect(result.deferred).toEqual([]);
  });

  it('покупки одной цены разного размера и продажа в один момент импортируются: какой лот ни взять, цена входа та же', () => {
    const big = fill({ id: 'z-big', price: '0.5', size: '10', at: T1 });
    const small = fill({ id: 'a-small', price: '0.5', size: '5', at: T1 });
    const sell = fill({ id: 's', side: 'SELL', price: '0.9', size: '7', at: T1 });

    const result = plan(
      input(
        snapshot({ portfolio: cash('100') }),
        venue({ collateral: '98.8', balances: [[UP, '8'], [DOWN, '0']], fills: [big, small, sell].map((item) => venueFill(item, 'CONFIRMED')) }),
      ),
    );

    const correction = correctionOf(result);
    expect(money(correction.portfolio)).toEqual({ available: '98.8', reserved: '0', up: '8', upReserved: '0' });
    expect(realized(correction.portfolio)).toBe('2.8');
    expect(result.deferred).toEqual([]);
  });

  it('покупки одной цены с разной комиссией одного момента не импортируются: какой лот несёт комиссию — зависит от порядка', () => {
    const x = fill({ id: 'x', price: '0.5', size: '10', fee: '0.1', at: T1 });
    const y = fill({ id: 'y', price: '0.5', size: '10', at: T1 });

    const result = plan(
      input(
        snapshot({ portfolio: cash('100') }),
        venue({ collateral: '89.9', balances: [[UP, '20'], [DOWN, '0']], fills: [x, y].map((item) => venueFill(item, 'CONFIRMED')) }),
      ),
    );

    expect(result.kind).toBe('DEFERRED');
    expect(deferred(result)).toEqual(fifoDeferred('x', 'y'));
    expect(result.deferred[0]?.detail).toContain('fills x and y of');
  });

  it('покупки одной цены с одной ненулевой комиссией, но разного размера, не импортируются: лот хранит комиссию целиком', () => {
    // Продажа 7 оставила бы [3 (0.1), 5 (0.1)] или [8 (0.1)] — смотря по порядку.
    const big = fill({ id: 'x', price: '0.5', size: '10', fee: '0.1', at: T1 });
    const small = fill({ id: 'y', price: '0.5', size: '5', fee: '0.1', at: T1 });

    const result = plan(
      input(
        snapshot({ portfolio: cash('100') }),
        venue({ collateral: '92.3', balances: [[UP, '15'], [DOWN, '0']], fills: [big, small].map((item) => venueFill(item, 'CONFIRMED')) }),
      ),
    );

    expect(result.kind).toBe('DEFERRED');
    expect(deferred(result)).toEqual(fifoDeferred('x', 'y'));
    expect(result.deferred[0]?.detail).toContain('fills x and y of');
  });

  it('покупки одной цены с одной ненулевой комиссией и одного размера импортируются: лоты одинаковы целиком', () => {
    const x = fill({ id: 'x', price: '0.5', size: '10', fee: '0.1', at: T1 });
    const y = fill({ id: 'y', price: '0.5', size: '10', fee: '0.1', at: T1 });

    const result = plan(
      input(
        snapshot({ portfolio: cash('100') }),
        venue({ collateral: '89.8', balances: [[UP, '20'], [DOWN, '0']], fills: [x, y].map((item) => venueFill(item, 'CONFIRMED')) }),
      ),
    );

    const correction = correctionOf(result);
    expect(money(correction.portfolio)).toEqual({ available: '89.8', reserved: '0', up: '20', upReserved: '0' });
    expect(result.deferred).toEqual([]);
  });

  it('позиция изменилась в тот же момент без записи (портфель инициализации): момент откладывается — участника без факта не переставить', () => {
    // Лот 5 @ 0.5 в момент T1 известен только портфелю. Если пропущенная
    // покупка была раньше него, продажа 10 закрыла бы её лот целиком.
    const unrecorded = fill({ id: 'u', price: '0.5', size: '5', at: T1 });
    const base = history(cash('100'), [{ fill: unrecorded, status: 'CONFIRMED' }]);
    const buy = fill({ id: 'b', price: '0.2', size: '10', at: T1 });
    const sell = fill({ id: 's', side: 'SELL', price: '0.9', size: '10', at: T1 });

    const result = plan(
      input(
        snapshot({ portfolio: base.portfolio }),
        venue({ collateral: '104.5', balances: [[UP, '5'], [DOWN, '0']], fills: [buy, sell].map((item) => venueFill(item, 'CONFIRMED')) }),
      ),
    );

    // Количество локально и на площадке — 5: расходятся только деньги.
    expect(result.kind).toBe('DEFERRED');
    expect(deferred(result)).toEqual(['COLLATERAL_TOTAL:FIFO_NOT_PROVABLE', 'FILL:b:FIFO_NOT_PROVABLE', 'FILL:s:FIFO_NOT_PROVABLE']);
    expect(result.deferred[0]?.detail).toContain('shares moment');
    expect(result.deferred[0]?.detail).toContain('with an unrecorded change of position');
  });

  it('момент закрывает позицию при любом порядке: покупки по разной цене импортируются — закрыты все лоты', () => {
    const dear = fill({ id: 'b-a', price: '0.8', size: '10', at: T1 });
    const cheap = fill({ id: 'b-b', price: '0.2', size: '10', at: T1 });
    const sell = fill({ id: 's', side: 'SELL', price: '0.9', size: '20', at: T1 });

    const result = plan(
      input(
        snapshot({ portfolio: cash('100') }),
        venue({ collateral: '108', balances: [[UP, '0'], [DOWN, '0']], fills: [dear, cheap, sell].map((item) => venueFill(item, 'CONFIRMED')) }),
      ),
    );

    const correction = correctionOf(result);
    expect(money(correction.portfolio)).toEqual({ available: '108', reserved: '0', up: '0', upReserved: '0' });
    expect(correction.portfolio.getPosition(instrumentOf(UP))).toBeUndefined();
    expect(result.deferred).toEqual([]);
  });

  it('продажа и покупка одного момента, которые в одном порядке закрывают позицию, а в другом нет: экономика отложена', () => {
    const b0 = fill({ id: 'b0', price: '0.5', size: '10', at: T0 });
    const sell = fill({ id: 'z-sell', side: 'SELL', price: '0.9', size: '10', at: T1 });
    const buy = fill({ id: 'a-buy', price: '0.2', size: '10', at: T1 });
    const local = history(cash('100'), [{ fill: b0, status: 'CONFIRMED' }]);
    // Оба порядка согласованы с площадкой; позиции разные.
    const buyFirst = [buy, sell].reduce(afterFill, local.portfolio);
    const sellFirst = [sell, buy].reduce(afterFill, local.portfolio);
    expect(money(sellFirst)).toEqual(money(buyFirst));
    expect([realized(buyFirst), realized(sellFirst)]).toEqual(['4', '0']);
    const [kept, reopened] = [buyFirst, sellFirst].map((item) => item.getPosition(instrumentOf(UP)));
    expect(kept !== undefined && reopened !== undefined && samePositionState(kept, reopened)).toBe(false);

    const result = plan(
      input(
        snapshot({ portfolio: local.portfolio, fills: local.records }),
        venue({ collateral: '102', balances: [[UP, '10'], [DOWN, '0']], fills: [sell, buy].map((item) => venueFill(item, 'CONFIRMED')) }),
      ),
    );

    // Количество локально и на площадке — 10: расходятся только деньги.
    expect(result.kind).toBe('DEFERRED');
    expect(deferred(result)).toEqual([
      'COLLATERAL_TOTAL:FIFO_NOT_PROVABLE',
      'FILL:a-buy:FIFO_NOT_PROVABLE',
      'FILL:z-sell:FIFO_NOT_PROVABLE',
    ]);
    expect(result.deferred[0]?.detail).toContain('close the position in one order and keep it open in another');
  });

  it('пропущенная продажа того же момента, что локальная покупка, которую она могла опередить и закрыть позицию: отложена', () => {
    // Локально b0 (T0) и a1 (T1) в одной позиции; если s была раньше a1, она
    // закрыла позицию, и a1 открыла новую.
    const b0 = fill({ id: 'b0', price: '0.5', size: '10', at: T0 });
    const a1 = fill({ id: 'a1', price: '0.2', size: '10', at: T1 });
    const sell = fill({ id: 's', side: 'SELL', price: '0.9', size: '10', at: T1 });
    const local = history(cash('100'), [
      { fill: b0, status: 'CONFIRMED' },
      { fill: a1, status: 'CONFIRMED' },
    ]);

    const result = plan(
      input(
        snapshot({ portfolio: local.portfolio, fills: local.records }),
        venue({ collateral: '102', balances: [[UP, '10'], [DOWN, '0']], fills: [venueFill(sell, 'CONFIRMED')] }),
      ),
    );

    expect(result.kind).toBe('DEFERRED');
    expect(deferred(result)).toEqual(fifoDeferred('s'));
    expect(result.deferred[0]?.detail).toContain('close the position in one order');
  });

  it('продажа одного момента, которой хватает лотов до него, импортируется вместе с покупкой: позиция не закрывается ни в каком порядке', () => {
    const b0 = fill({ id: 'b0', price: '0.5', size: '10', at: T0 });
    const sell = fill({ id: 'a-sell', side: 'SELL', price: '0.9', size: '5', at: T1 });
    const buy = fill({ id: 'b-buy', price: '0.2', size: '10', at: T1 });
    const local = history(cash('100'), [{ fill: b0, status: 'CONFIRMED' }]);

    const result = plan(
      input(
        snapshot({ portfolio: local.portfolio, fills: local.records }),
        venue({ collateral: '97.5', balances: [[UP, '15'], [DOWN, '0']], fills: [sell, buy].map((item) => venueFill(item, 'CONFIRMED')) }),
      ),
    );

    const correction = correctionOf(result);
    expect(money(correction.portfolio)).toEqual({ available: '97.5', reserved: '0', up: '15', upReserved: '0' });
    expect(realized(correction.portfolio)).toBe('2');
    expect(result.deferred).toEqual([]);
  });

  it('две продажи и покупка одного момента без позиции до него импортируются: количество до момента считается один раз', () => {
    // Перед второй продажей в портфеле уже 10, но позицию до момента (0) это
    // не меняет: закрыть её внутри момента нельзя.
    const buy = fill({ id: 'b', price: '0.5', size: '15', at: T1 });
    const first = fill({ id: 's1', side: 'SELL', price: '0.9', size: '5', at: T1 });
    const second = fill({ id: 's2', side: 'SELL', price: '0.8', size: '5', at: T1 });

    const result = plan(
      input(
        snapshot({ portfolio: cash('100') }),
        venue({ collateral: '101', balances: [[UP, '5'], [DOWN, '0']], fills: [buy, first, second].map((item) => venueFill(item, 'CONFIRMED')) }),
      ),
    );

    const correction = correctionOf(result);
    expect(money(correction.portfolio)).toEqual({ available: '101', reserved: '0', up: '5', upReserved: '0' });
    expect(result.deferred).toEqual([]);
  });

  it('без импортной покупки порядок покупок момента задан записями: продажа из лотов разной цены импортируется', () => {
    const a = fill({ id: 'a', price: '0.8', size: '10', at: T1 });
    const b = fill({ id: 'b', price: '0.2', size: '10', at: T1 });
    const sell = fill({ id: 's', side: 'SELL', price: '0.9', size: '5', at: T1 });
    const local = history(cash('100'), [
      { fill: a, status: 'CONFIRMED' },
      { fill: b, status: 'CONFIRMED' },
    ]);

    const result = plan(
      input(
        snapshot({ portfolio: local.portfolio, fills: local.records }),
        venue({ collateral: '94.5', balances: [[UP, '15'], [DOWN, '0']], fills: [venueFill(sell, 'CONFIRMED')] }),
      ),
    );

    const correction = correctionOf(result);
    expect(money(correction.portfolio)).toEqual({ available: '94.5', reserved: '0', up: '15', upReserved: '0' });
    expect(realized(correction.portfolio)).toBe('0.5');
    expect(result.deferred).toEqual([]);
  });

  it('откатанная и откатываемая записи того же момента участниками не считаются', () => {
    const b1 = fill({ id: 'b1', price: '0.4', size: '10', at: T0 });
    const b2 = fill({ id: 'b2', price: '0.2', size: '10', at: T1 });
    const b3 = fill({ id: 'b3', price: '0.6', size: '5', at: T1 });
    const x = fill({ id: 'x', price: '0.7', size: '5', at: T1 });
    const local = history(cash('100'), [
      { fill: b1, status: 'CONFIRMED' },
      { fill: b3, status: 'APPLIED' },
    ]);

    const result = plan(
      input(
        snapshot({ portfolio: local.portfolio, fills: [...local.records, record(x, 'REVERTED', 9)] }),
        venue({ collateral: '94', balances: [[UP, '20'], [DOWN, '0']], fills: [venueFill(b2, 'CONFIRMED'), venueFill(b3, 'FAILED')] }),
      ),
    );

    const correction = correctionOf(result);
    expect(correction.revertedFills.map(({ fill: item }) => String(item.id))).toEqual(['b3']);
    expect(correction.fills.map((item) => String(item.id))).toEqual(['b2']);
    expect(money(correction.portfolio)).toEqual({ available: '94', reserved: '0', up: '20', upReserved: '0' });
    expect(result.deferred).toEqual([]);
  });

  it('предел перебора: 4096 различных сумм покупок момента с продажей ещё перебираются, 8192 — уже нет, экономика отложена', () => {
    // Покупки размеров 1, 2, 4, … дают 2^n различных сумм; продажа 0.5 ни
    // одной из них не равна — закрытия внутри момента нет.
    const moment = (count: number) => {
      const buys = Array.from({ length: count }, (_, index) =>
        fill({ id: `b${String(index).padStart(2, '0')}`, price: '0.01', size: String(2 ** index), at: T1 }),
      );
      const sell = fill({ id: 's', side: 'SELL', price: '0.02', size: '0.5', at: T1 });
      return [...buys, sell].map((item) => venueFill(item, 'CONFIRMED'));
    };

    // 12 покупок: 4095 токенов за 40.95, продажа 0.5 за 0.01.
    const within = plan(
      input(snapshot({ portfolio: cash('100') }), venue({ collateral: '59.06', balances: [[UP, '4094.5'], [DOWN, '0']], fills: moment(12) })),
    );
    expect(money(correctionOf(within).portfolio)).toEqual({ available: '59.06', reserved: '0', up: '4094.5', upReserved: '0' });

    // 13 покупок: 8191 токен за 81.91.
    const beyond = plan(
      input(snapshot({ portfolio: cash('100') }), venue({ collateral: '18.1', balances: [[UP, '8190.5'], [DOWN, '0']], fills: moment(13) })),
    );
    expect(beyond.kind).toBe('DEFERRED');
    expect(beyond.deferred.every((item) => item.reason === 'FIFO_NOT_PROVABLE')).toBe(true);
    expect(beyond.deferred[0]?.detail).toContain('too many fills of');
  });
});

describe('прогресс заявки: откат и импорт вместе с заявкой', () => {
  /** Заявка, исполненная этими исполнениями: `fillIds` — их `FillId`. */
  function orderFilledBy(params: { readonly id: string; readonly price: string; readonly size: string; readonly side?: 'BUY' | 'SELL' }, fills: readonly Fill[]): Order {
    let order = localOrder(params);
    for (const item of fills) {
      const next = order.applyFill({ id: item.id, orderId: item.orderId, asset: item.tokenId, side: item.side, size: item.size, price: item.price });
      if (!next.ok) throw next.error;
      order = next.value;
    }
    return order;
  }

  /** Заявка коррекции по строке `OrderId`. */
  function orderIn(correction: AccountCorrection, id: string): Order | undefined {
    return correction.orders.find((order) => String(order.id) === id);
  }

  it('площадка оставила прогресс заявки после FAILED: прогресс прежний, но уже без записи; резерв по остатку площадки', () => {
    const f = fill({ id: 'f', orderId: 'o', price: '0.6', size: '5' });
    const o = orderFilledBy({ id: 'o', price: '0.6', size: '20' }, [f]);
    const local = history(reserved(cash('100'), '9'), [{ fill: f, status: 'APPLIED' }]);

    const result = plan(
      input(
        snapshot({ portfolio: local.portfolio, orders: [o], fills: local.records }),
        venue({
          collateral: '100',
          balances: [[UP, '0'], [DOWN, '0']],
          openOrders: [venueOpenOrder({ id: 'o', price: '0.6', size: '20', filled: '5' })],
          fills: [venueFill(f, 'FAILED')],
        }),
      ),
    );

    const correction = correctionOf(result);
    expect(correction.revertedFills.map(({ fill: item }) => String(item.id))).toEqual(['f']);
    expect(money(correction.portfolio)).toEqual({ available: '91', reserved: '9', up: '0', upReserved: '0' });
    // Откатанное исполнение уходит из fillIds: прогресс 5 остаётся как прогресс
    // без записи — его снимет следующий проход, если площадка снимет.
    const kept = orderIn(correction, 'o');
    expect([kept?.status, kept?.filledSize.value().toString(), kept?.fillIds.map(String)]).toEqual(['PARTIALLY_FILLED', '5', []]);
    expect(result.deferred).toEqual([]);

    // Прогресс тот же, но площадка заявку отменила: заявка доходит до её статуса.
    const canceled = plan(
      input(
        snapshot({ portfolio: local.portfolio, orders: [o], fills: local.records }),
        venue({ collateral: '100', balances: [[UP, '0'], [DOWN, '0']], fills: [venueFill(f, 'FAILED')] }),
        { resolvedOrders: [venueOrder({ id: 'o', price: '0.6', size: '20', filled: '5', status: 'CANCELED' })] },
      ),
    );
    const moved = orderIn(correctionOf(canceled), 'o');
    expect([moved?.status, moved?.filledSize.value().toString(), moved?.fillIds.map(String)]).toEqual(['CANCELED', '5', []]);
  });

  it('прогресс площадки не равен ни прежнему, ни прежнему без отката → отказ всей коррекции, а не откат одних денег', () => {
    const f = fill({ id: 'f', orderId: 'o', price: '0.6', size: '5' });
    const o = orderFilledBy({ id: 'o', price: '0.6', size: '20' }, [f]);
    const local = history(reserved(cash('100'), '9'), [{ fill: f, status: 'APPLIED' }]);

    const result = plan(
      input(
        snapshot({ portfolio: local.portfolio, orders: [o], fills: local.records }),
        venue({
          collateral: '100',
          balances: [[UP, '0'], [DOWN, '0']],
          openOrders: [venueOpenOrder({ id: 'o', price: '0.6', size: '20', filled: '2' })],
          fills: [venueFill(f, 'FAILED')],
        }),
      ),
    );

    expect(result.kind).toBe('DEFERRED');
    expect(deferred(result)).toContain('FILL:f:REVERT_NOT_PROVABLE');
    expect(result.deferred.find((item) => item.reason === 'REVERT_NOT_PROVABLE')?.detail).toContain(
      'order o filled 5, venue reports 2: reverted fills f and its other known fills do not explain the difference',
    );
  });

  it('исполненная (FILLED) заявка, её исполнение FAILED: сначала getOrderState, затем откат заявки и возврат резерва живой заявки', () => {
    const f = fill({ id: 'f', orderId: 'o', price: '0.6', size: '20' });
    const o = orderFilledBy({ id: 'o', price: '0.6', size: '20' }, [f]);
    expect(o.status).toBe('FILLED');
    const local = history(cash('100'), [{ fill: f, status: 'APPLIED' }]);
    const state = venue({ collateral: '100', balances: [[UP, '0'], [DOWN, '0']], fills: [venueFill(f, 'FAILED')] });
    const local_ = snapshot({ portfolio: local.portfolio, orders: [o], fills: local.records });

    const blind = plan(input(local_, state));
    expect(blind.comparison.ordersToLookUp.map(String)).toEqual(['o']);
    expect(deferred(blind)).toContain('FILL:f:ORDER_STATE_UNKNOWN');
    expect(blind.deferred.find((item) => item.reason === 'ORDER_STATE_UNKNOWN')?.detail).toContain('order o changed by this package was not reported by the venue');

    const answered = plan(input(local_, state, { resolvedOrders: [venueOrder({ id: 'o', price: '0.6', size: '20', filled: '0', status: 'OPEN' })] }));
    const correction = correctionOf(answered);
    const order = orderIn(correction, 'o');
    expect([order?.status, order?.filledSize.value().toString(), order?.fillIds.map(String)]).toEqual(['OPEN', '0', []]);
    expect(money(correction.portfolio)).toEqual({ available: '88', reserved: '12', up: '0', upReserved: '0' });
  });

  it('отменённая заявка, её исполнение FAILED: статус и причина отмены сохраняются, резерв мёртвой заявке не возвращается', () => {
    const f = fill({ id: 'f', orderId: 'o', price: '0.6', size: '5' });
    const canceled = orderFilledBy({ id: 'o', price: '0.6', size: '20' }, [f]).cancel('strategy stopped');
    if (!canceled.ok) throw canceled.error;
    const local = history(cash('100'), [{ fill: f, status: 'APPLIED' }]);

    const result = plan(
      input(
        snapshot({ portfolio: local.portfolio, orders: [canceled.value], fills: local.records }),
        venue({ collateral: '100', balances: [[UP, '0'], [DOWN, '0']], fills: [venueFill(f, 'FAILED')] }),
        { resolvedOrders: [venueOrder({ id: 'o', price: '0.6', size: '20', filled: '0', status: 'CANCELED' })] },
      ),
    );

    const correction = correctionOf(result);
    const order = orderIn(correction, 'o');
    expect([order?.status, order?.reason, order?.filledSize.value().toString(), order?.fillIds.map(String)]).toEqual([
      'CANCELED',
      'strategy stopped',
      '0',
      [],
    ]);
    expect(money(correction.portfolio)).toEqual({ available: '100', reserved: '0', up: '0', upReserved: '0' });
  });

  it('внешняя заявка с прогрессом без записи: откат её исполнения оставляет прогресс площадки, а не обнуляет его', () => {
    const open = venueOpenOrder({ id: 'x', price: '0.6', size: '20', filled: '5' });
    const imported = orderIn(correctionOf(plan(input(snapshot({ portfolio: cash('100') }), venue({ collateral: '100', openOrders: [open] })))), 'x');
    if (imported === undefined) throw new Error('fixture failed: external order was not imported');
    const g = fill({ id: 'g', orderId: 'x', price: '0.6', size: '5' });
    const grown = imported.applyFill({ id: g.id, orderId: g.orderId, asset: g.tokenId, side: g.side, size: g.size, price: g.price });
    if (!grown.ok) throw grown.error;
    const local = history(reserved(cash('100'), '6'), [{ fill: g, status: 'APPLIED' }]);

    const result = plan(
      input(
        snapshot({ portfolio: local.portfolio, orders: [grown.value], fills: local.records }),
        venue({ collateral: '100', balances: [[UP, '0'], [DOWN, '0']], openOrders: [open], fills: [venueFill(g, 'FAILED')] }),
      ),
    );

    const correction = correctionOf(result);
    const order = orderIn(correction, 'x');
    expect([order?.status, order?.filledSize.value().toString(), order?.fillIds.map(String)]).toEqual(['PARTIALLY_FILLED', '5', []]);
    expect(money(correction.portfolio)).toEqual({ available: '91', reserved: '9', up: '0', upReserved: '0' });
  });

  it('пересборка заявки повтором оставшихся исполнений: прогресс, fillIds и VWAP — без откатываемого', () => {
    const f1 = fill({ id: 'f1', orderId: 'o', price: '0.55', size: '5', at: T0 });
    const f2 = fill({ id: 'f2', orderId: 'o', price: '0.6', size: '5', at: T1 });
    const o = orderFilledBy({ id: 'o', price: '0.6', size: '20' }, [f1, f2]);
    const local = history(reserved(cash('100'), '6'), [
      { fill: f1, status: 'CONFIRMED' },
      { fill: f2, status: 'APPLIED' },
    ]);

    const result = plan(
      input(
        snapshot({ portfolio: local.portfolio, orders: [o], fills: local.records }),
        venue({
          collateral: '97.25',
          balances: [[UP, '5'], [DOWN, '0']],
          openOrders: [venueOpenOrder({ id: 'o', price: '0.6', size: '20', filled: '5' })],
          fills: [venueFill(f1, 'CONFIRMED'), venueFill(f2, 'FAILED')],
        }),
      ),
    );

    const correction = correctionOf(result);
    const order = orderIn(correction, 'o');
    expect([order?.status, order?.filledSize.value().toString(), order?.fillIds.map(String), order?.averagePrice?.value().toString()]).toEqual([
      'PARTIALLY_FILLED',
      '5',
      ['f1'],
      '0.55',
    ]);
    expect(money(correction.portfolio)).toEqual({ available: '88.25', reserved: '9', up: '5', upReserved: '0' });
  });

  it('SELL-заявка: откат её исполнения возвращает токены и их резерв под заявку', () => {
    const b0 = fill({ id: 'b0', price: '0.5', size: '20', at: T0 });
    const s = fill({ id: 's', orderId: 'o', side: 'SELL', price: '0.7', size: '5', at: T1 });
    const o = orderFilledBy({ id: 'o', side: 'SELL', price: '0.7', size: '10' }, [s]);
    const bought = history(cash('100'), [{ fill: b0, status: 'CONFIRMED' }]);
    const sold = history(reserved(bought.portfolio, '0', [[UP, '5']]), [{ fill: s, status: 'APPLIED' }]);
    const records = [...bought.records, { ...sold.records[0]!, appliedVersion: 3 }];
    expect(money(sold.portfolio)).toEqual({ available: '93.5', reserved: '0', up: '15', upReserved: '5' });

    const result = plan(
      input(
        snapshot({ portfolio: sold.portfolio, orders: [o], fills: records }),
        venue({
          collateral: '90',
          balances: [[UP, '20'], [DOWN, '0']],
          openOrders: [venueOpenOrder({ id: 'o', side: 'SELL', price: '0.7', size: '10', filled: '0' })],
          fills: [venueFill(b0, 'CONFIRMED'), venueFill(s, 'FAILED')],
        }),
      ),
    );

    const correction = correctionOf(result);
    expect([orderIn(correction, 'o')?.status, orderIn(correction, 'o')?.filledSize.value().toString()]).toEqual(['OPEN', '0']);
    expect(money(correction.portfolio)).toEqual({ available: '90', reserved: '0', up: '20', upReserved: '10' });

    // Заявку площадка назвала живой только ответом getOrderState: резерв
    // стороны не подтверждён, и возврат считает сам откат.
    const looked = plan(
      input(
        snapshot({ portfolio: sold.portfolio, orders: [o], fills: records }),
        venue({ collateral: '90', balances: [[UP, '20'], [DOWN, '0']], fills: [venueFill(b0, 'CONFIRMED'), venueFill(s, 'FAILED')] }),
        { resolvedOrders: [venueOrder({ id: 'o', side: 'SELL', price: '0.7', size: '10', filled: '0', status: 'OPEN' })] },
      ),
    );
    expect(money(correctionOf(looked).portfolio)).toEqual({ available: '90', reserved: '0', up: '20', upReserved: '10' });
  });

  it('пакет с откатом заблокирован: расхождение заявки откладывается с причиной пакета, заявка не меняется', () => {
    const f = fill({ id: 'f', orderId: 'o', price: '0.6', size: '5', at: T0 });
    const h = fill({ id: 'h', orderId: 'other', price: '0.4', size: '5', at: T1 });
    const o = orderFilledBy({ id: 'o', price: '0.6', size: '20' }, [f]);
    const local = history(reserved(cash('100'), '9'), [
      { fill: f, status: 'APPLIED' },
      { fill: h, status: 'CONFIRMED' },
    ]);

    const result = plan(
      input(
        snapshot({ portfolio: local.portfolio, orders: [o], fills: local.records }),
        venue({
          collateral: '98',
          balances: [[UP, '5'], [DOWN, '0']],
          openOrders: [venueOpenOrder({ id: 'o', price: '0.6', size: '20' })],
          fills: [venueFill(f, 'FAILED'), venueFill(h, 'CONFIRMED')],
        }),
      ),
    );

    expect(result.kind).toBe('DEFERRED');
    expect(deferred(result)).toContain('ORDER:o:REVERT_NOT_PROVABLE');
    expect(deferred(result)).toContain('FILL:f:REVERT_NOT_PROVABLE');
  });

  it('прогресс заявки принадлежит исполнению без записи: новое исполнение к нему не относится', () => {
    // localOrder(filled) — прогресс 5 исполнения o-fill, записи которого нет.
    const o = localOrder({ id: 'o', price: '0.6', size: '20', filled: '5' });
    const g = fill({ id: 'g', orderId: 'o', price: '0.6', size: '5' });

    const result = plan(
      input(
        snapshot({ portfolio: reserved(cash('100'), '9'), orders: [o] }),
        venue({
          collateral: '97',
          balances: [[UP, '5'], [DOWN, '0']],
          openOrders: [venueOpenOrder({ id: 'o', price: '0.6', size: '20', filled: '5' })],
          fills: [venueFill(g, 'CONFIRMED')],
        }),
      ),
    );

    expect(result.kind).toBe('DEFERRED');
    expect(result.deferred.find((item) => item.reason === 'ORDER_PROGRESS_UNEXPLAINED')?.detail).toContain('order o filled 10 after confirmed fills, venue reports 5');
  });

  it('повтор сделки: у заявки в одном пакете откат f1 и подтверждённое f2 — площадка сняла f1 и прибавила f2', () => {
    const f1 = fill({ id: 'f1', orderId: 'o', price: '0.6', size: '5', at: T0 });
    const f2 = fill({ id: 'f2', orderId: 'o', price: '0.6', size: '5', at: T1 });
    const o = orderFilledBy({ id: 'o', price: '0.6', size: '20' }, [f1]);
    const local = history(reserved(cash('100'), '9'), [{ fill: f1, status: 'APPLIED' }]);

    const result = plan(
      input(
        snapshot({ portfolio: local.portfolio, orders: [o], fills: local.records }),
        venue({
          collateral: '97',
          balances: [[UP, '5'], [DOWN, '0']],
          openOrders: [venueOpenOrder({ id: 'o', price: '0.6', size: '20', filled: '5' })],
          fills: [venueFill(f1, 'FAILED'), venueFill(f2, 'CONFIRMED')],
        }),
      ),
    );

    const correction = correctionOf(result);
    expect(correction.revertedFills.map(({ fill: item }) => String(item.id))).toEqual(['f1']);
    expect(correction.fills.map((item) => String(item.id))).toEqual(['f2']);
    const order = orderIn(correction, 'o');
    expect([order?.status, order?.filledSize.value().toString(), order?.fillIds.map(String)]).toEqual(['PARTIALLY_FILLED', '5', ['f2']]);
    expect(money(correction.portfolio)).toEqual({ available: '88', reserved: '9', up: '5', upReserved: '0' });
    expect(result.deferred).toEqual([]);
  });

  it('отменённая заявка: откат f1 и запоздалое подтверждённое g — прогресс площадки, статус и резерв отменённой', () => {
    const f1 = fill({ id: 'f1', orderId: 'o', price: '0.6', size: '5', at: T0 });
    const g = fill({ id: 'g', orderId: 'o', price: '0.6', size: '5', at: T1 });
    const canceled = orderFilledBy({ id: 'o', price: '0.6', size: '20' }, [f1]).cancel();
    if (!canceled.ok) throw canceled.error;
    const local = history(cash('100'), [{ fill: f1, status: 'APPLIED' }]);

    const result = plan(
      input(
        snapshot({ portfolio: local.portfolio, orders: [canceled.value], fills: local.records }),
        venue({ collateral: '97', balances: [[UP, '5'], [DOWN, '0']], fills: [venueFill(f1, 'FAILED'), venueFill(g, 'CONFIRMED')] }),
        { resolvedOrders: [venueOrder({ id: 'o', price: '0.6', size: '20', filled: '10', status: 'CANCELED' })] },
      ),
    );

    // Площадка оставила f1 и прибавила g. Заявка терминальна: импорт её
    // fillIds не дополняет, прогресс без записи — 10; резерв мёртвой заявки
    // не потребляется.
    const correction = correctionOf(result);
    const order = orderIn(correction, 'o');
    expect([order?.status, order?.filledSize.value().toString(), order?.fillIds.map(String)]).toEqual(['CANCELED', '10', []]);
    expect(money(correction.portfolio)).toEqual({ available: '97', reserved: '0', up: '5', upReserved: '0' });
  });

  it('заявка учитывает исполнение без записи: её откат не пересобрать → отказ всей коррекции', () => {
    const f = fill({ id: 'f', orderId: 'o', price: '0.6', size: '5' });
    const withUnknown = localOrder({ id: 'o', price: '0.6', size: '20', filled: '5' });
    const counted = withUnknown.applyFill({ id: f.id, orderId: f.orderId, asset: f.tokenId, side: f.side, size: f.size, price: f.price });
    if (!counted.ok) throw counted.error;
    const local = history(reserved(cash('100'), '6'), [{ fill: f, status: 'APPLIED' }]);

    const result = plan(
      input(
        snapshot({ portfolio: local.portfolio, orders: [counted.value], fills: local.records }),
        venue({
          collateral: '100',
          balances: [[UP, '0'], [DOWN, '0']],
          openOrders: [venueOpenOrder({ id: 'o', price: '0.6', size: '20', filled: '5' })],
          fills: [venueFill(f, 'FAILED')],
        }),
      ),
    );

    expect(result.kind).toBe('DEFERRED');
    expect(result.deferred.find((item) => item.reason === 'REVERT_NOT_PROVABLE')?.detail).toContain('counts a fill without a local record');
  });

  it('заявка, у которой площадка впереди без подтверждённых исполнений, не держит пакет: ждёт отдельно', () => {
    const o = { id: 'o', price: '0.6', size: '20' };
    const u = fill({ id: 'u', orderId: 'other', asset: DOWN, price: '0.5', size: '10' });

    const result = plan(
      input(
        snapshot({ portfolio: reserved(cash('100'), '12'), orders: [localOrder(o)] }),
        venue({
          collateral: '95',
          balances: [[UP, '0'], [DOWN, '10']],
          openOrders: [venueOpenOrder({ ...o, filled: '5' })],
          fills: [venueFill(u, 'CONFIRMED')],
        }),
      ),
    );

    expect(result.kind).toBe('CORRECTION');
    expect(correctionOf(result).fills.map((item) => String(item.id))).toEqual(['u']);
    expect(deferred(result)).toContain('ORDER:o:ORDER_PROGRESS_UNEXPLAINED');
  });

  it('FILLED-заявка, все исполнения которой FAILED, а площадка прогресс оставила: деньги откачены, заявка FILLED без записей', () => {
    for (const side of ['BUY', 'SELL'] as const) {
      const b0 = fill({ id: 'b0', price: '0.5', size: '20', at: T0 });
      const f = fill({ id: 'f', orderId: 'o', side, price: '0.6', size: '20', at: T1 });
      const o = orderFilledBy({ id: 'o', side, price: '0.6', size: '20' }, [f]);
      expect(o.status).toBe('FILLED');
      const local = history(cash('100'), side === 'BUY' ? [{ fill: f, status: 'APPLIED' }] : [{ fill: b0, status: 'CONFIRMED' }, { fill: f, status: 'APPLIED' }]);
      // BUY: $88, UP 20 → без f $100, UP 0. SELL: $102, UP 0 → без f $90, UP 20.
      const truth = side === 'BUY' ? { collateral: '100', up: '0' } : { collateral: '90', up: '20' };

      const result = plan(
        input(
          snapshot({ portfolio: local.portfolio, orders: [o], fills: local.records }),
          venue({
            collateral: truth.collateral,
            balances: [[UP, truth.up], [DOWN, '0']],
            fills: [...(side === 'SELL' ? [venueFill(b0, 'CONFIRMED')] : []), venueFill(f, 'FAILED')],
          }),
          { resolvedOrders: [venueOrder({ id: 'o', side, price: '0.6', size: '20', filled: '20', status: 'FILLED' })] },
        ),
      );

      const correction = correctionOf(result);
      expect(correction.revertedFills.map(({ fill: item }) => String(item.id))).toEqual(['f']);
      const order = orderIn(correction, 'o');
      expect([order?.status, order?.filledSize.value().toString(), order?.fillIds.map(String)]).toEqual(['FILLED', '20', []]);
      expect(money(correction.portfolio)).toEqual({ available: truth.collateral, reserved: '0', up: truth.up, upReserved: '0' });
    }
  });

  it('много пропущенных исполнений живой заявки разного размера: очевидное назначение без перебора — импорт, а не отказ', () => {
    const fills = Array.from({ length: 13 }, (_, index) =>
      fill({ id: `f${String(index).padStart(2, '0')}`, orderId: 'o', price: '0.01', size: String(2 ** index), at: T0 + index * 10_000 }),
    );
    const result = plan(
      input(
        snapshot({ portfolio: reserved(cash('100'), '81.91'), orders: [localOrder({ id: 'o', price: '0.01', size: '8191' })] }),
        venue({
          collateral: '18.09',
          balances: [[UP, '8191'], [DOWN, '0']],
          fills: fills.map((item) => venueFill(item, 'CONFIRMED')),
        }),
        { resolvedOrders: [venueOrder({ id: 'o', price: '0.01', size: '8191', filled: '8191', status: 'FILLED' })] },
      ),
    );

    const correction = correctionOf(result);
    expect([orderIn(correction, 'o')?.status, orderIn(correction, 'o')?.filledSize.value().toString()]).toEqual(['FILLED', '8191']);
    expect(money(correction.portfolio)).toEqual({ available: '18.09', reserved: '0', up: '8191', upReserved: '0' });
  });

  it('старые данные: откаченная запись ещё в fillIds, площадка сняла её прогресс → заявка и резерв возвращаются', () => {
    const f = fill({ id: 'f', orderId: 'o', price: '0.6', size: '5' });
    const o = orderFilledBy({ id: 'o', price: '0.6', size: '20' }, [f]);
    // Живой FILL_REVERTED вернул деньги, но заявку не обновил.
    const local = snapshot({ portfolio: reserved(cash('100'), '9'), orders: [o], fills: [record(f, 'REVERTED', 3)] });

    const result = plan(
      input(
        local,
        venue({
          collateral: '100',
          balances: [[UP, '0'], [DOWN, '0']],
          openOrders: [venueOpenOrder({ id: 'o', price: '0.6', size: '20', filled: '0' })],
          fills: [venueFill(f, 'FAILED')],
        }),
      ),
    );

    const correction = correctionOf(result);
    const order = orderIn(correction, 'o');
    expect([order?.status, order?.filledSize.value().toString(), order?.fillIds.map(String)]).toEqual(['OPEN', '0', []]);
    expect(money(correction.portfolio)).toEqual({ available: '88', reserved: '12', up: '0', upReserved: '0' });
  });

  it('истёкшая заявка, которую площадка называет отменённой: откат её исполнения проходит, статус остаётся своим', () => {
    const f = fill({ id: 'f', orderId: 'o', price: '0.6', size: '5' });
    const expired = orderFilledBy({ id: 'o', price: '0.6', size: '20' }, [f]).expire();
    if (!expired.ok) throw expired.error;
    const local = history(cash('100'), [{ fill: f, status: 'APPLIED' }]);

    const result = plan(
      input(
        snapshot({ portfolio: local.portfolio, orders: [expired.value], fills: local.records }),
        venue({ collateral: '100', balances: [[UP, '0'], [DOWN, '0']], fills: [venueFill(f, 'FAILED')] }),
        { resolvedOrders: [venueOrder({ id: 'o', price: '0.6', size: '20', filled: '0', status: 'CANCELED' })] },
      ),
    );

    expect(result.kind).toBe('CORRECTION');
    expect(correctionOf(result).revertedFills.map(({ fill: item }) => String(item.id))).toEqual(['f']);
    const order = orderIn(correctionOf(result), 'o');
    expect([order?.status, order?.filledSize.value().toString()]).toEqual(['EXPIRED', '0']);
    expect(money(correctionOf(result).portfolio)).toEqual({ available: '100', reserved: '0', up: '0', upReserved: '0' });
  });

  it('SELL-заявка актива вне scope: площадка сняла прогресс уже откаченного исполнения — заявка не меняется, токенный резерв не проверить', () => {
    // scope: рынок B (и его исполнения) есть, актив OTHER — нет: баланса OTHER
    // площадка не сообщает, и токенный резерв этим проходом не проверить.
    const scope = { marketIds: [MARKET_A, MARKET_B], assets: [UP, DOWN] };
    const b0 = fill({ id: 'b0', asset: OTHER, market: MARKET_B, price: '0.5', size: '20', at: T0 });
    const s = fill({ id: 's', orderId: 'o', asset: OTHER, market: MARKET_B, side: 'SELL', price: '0.7', size: '5', at: T1 });
    // Прежний проход откатил s, а площадка прогресс оставила: o — 5 без записи.
    const sell = localOrder({ id: 'o', asset: OTHER, side: 'SELL', price: '0.7', size: '20' });
    const o = Order.rehydrate({
      id: sell.id,
      asset: sell.asset,
      side: sell.side,
      price: sell.price,
      size: sell.size,
      status: 'PARTIALLY_FILLED',
      timestamp: sell.timestamp,
      fill: { filledSize: s.size, averagePrice: undefined, fillIds: [] },
    });
    if (!o.ok) throw o.error;
    const bought = history(cash('100'), [{ fill: b0, status: 'CONFIRMED' }]);
    const local = reserved(bought.portfolio, '0', [[OTHER, '15']]);

    const result = plan(
      input(
        snapshot({ portfolio: local, orders: [o.value], fills: [...bought.records, record(s, 'REVERTED', 3)] }),
        venue({
          collateral: '90',
          balances: [[UP, '0'], [DOWN, '0']],
          openOrders: [venueOpenOrder({ id: 'o', asset: OTHER, side: 'SELL', price: '0.7', size: '20' })],
          fills: [venueFill(b0, 'CONFIRMED'), venueFill(s, 'FAILED')],
        }),
        { scope },
      ),
    );

    // Прогресс заявки вне scope не меняется: иначе остаток вырос бы, а резерв
    // под него остался бы 15 — 5 токенов «свободны», хотя площадка их держит.
    expect(deferred(result)).toContain('ORDER:o:ASSET_OUT_OF_SCOPE');
    if (result.kind === 'CORRECTION') expect(orderIn(result.correction, 'o')).toBeUndefined();
    expect(result.deferred.find((item) => item.reason === 'ASSET_OUT_OF_SCOPE')?.detail).toContain('token reservation');

    // Тот же вход, но OTHER в scope: заявка приводится, резерв токенов — 20.
    const inScope = plan(
      input(
        snapshot({ portfolio: local, orders: [o.value], fills: [...bought.records, record(s, 'REVERTED', 3)] }),
        venue({
          collateral: '90',
          balances: [[UP, '0'], [DOWN, '0'], [OTHER, '20']],
          openOrders: [venueOpenOrder({ id: 'o', asset: OTHER, side: 'SELL', price: '0.7', size: '20' })],
          fills: [venueFill(b0, 'CONFIRMED'), venueFill(s, 'FAILED')],
        }),
        { scope: { ...scope, assets: [UP, DOWN, OTHER] } },
      ),
    );
    const settled = correctionOf(inScope);
    expect([orderIn(settled, 'o')?.status, orderIn(settled, 'o')?.filledSize.value().toString()]).toEqual(['OPEN', '0']);
    expect(settled.portfolio.reservedTokens(instrumentOf(OTHER)).value().toString()).toBe('20');
  });

  it('BUY-заявка актива вне scope приводится к площадке: резерв collateral общий для аккаунта', () => {
    const scope = { marketIds: [MARKET_A, MARKET_B], assets: [UP, DOWN] };
    const b = fill({ id: 'b', orderId: 'o', asset: OTHER, market: MARKET_B, price: '0.6', size: '5', at: T0 });
    const buy = localOrder({ id: 'o', asset: OTHER, price: '0.6', size: '20' });
    const o = Order.rehydrate({
      id: buy.id,
      asset: buy.asset,
      side: buy.side,
      price: buy.price,
      size: buy.size,
      status: 'PARTIALLY_FILLED',
      timestamp: buy.timestamp,
      fill: { filledSize: b.size, averagePrice: undefined, fillIds: [] },
    });
    if (!o.ok) throw o.error;

    const result = plan(
      input(
        snapshot({ portfolio: reserved(cash('100'), '9'), orders: [o.value], fills: [record(b, 'REVERTED', 3)] }),
        venue({
          collateral: '100',
          balances: [[UP, '0'], [DOWN, '0']],
          openOrders: [venueOpenOrder({ id: 'o', asset: OTHER, price: '0.6', size: '20' })],
          fills: [venueFill(b, 'FAILED')],
        }),
        { scope },
      ),
    );

    const correction = correctionOf(result);
    expect([orderIn(correction, 'o')?.status, orderIn(correction, 'o')?.filledSize.value().toString()]).toEqual(['OPEN', '0']);
    expect(money(correction.portfolio)).toEqual({ available: '88', reserved: '12', up: '0', upReserved: '0' });
  });

  it('откат исполнения заявки с конфликтом идентичности → ORDER_CONFLICT: заявка не меняется, резерв по её цене не считается', () => {
    const f = fill({ id: 'f', orderId: 'o', price: '0.6', size: '5' });
    const o = orderFilledBy({ id: 'o', price: '0.6', size: '20' }, [f]);
    const local = history(reserved(cash('100'), '9'), [{ fill: f, status: 'APPLIED' }]);

    const result = plan(
      input(
        snapshot({ portfolio: local.portfolio, orders: [o], fills: local.records }),
        venue({
          collateral: '100',
          balances: [[UP, '0'], [DOWN, '0']],
          openOrders: [venueOpenOrder({ id: 'o', price: '0.5', size: '20' })],
          fills: [venueFill(f, 'FAILED')],
        }),
      ),
    );

    expect(result.kind).toBe('DEFERRED');
    expect(deferred(result)).toContain('FILL:f:ORDER_CONFLICT');
    expect(result.deferred.find((item) => item.reason === 'ORDER_CONFLICT')?.detail).toContain('order o changed by this package has an identity that conflicts');
  });

  it('внешняя заявка: подтверждённое исполнение при выросшем прогрессе площадки прибавляется, а не относится к прежнему', () => {
    const open = venueOpenOrder({ id: 'x', price: '0.6', size: '20', filled: '5' });
    const imported = orderIn(correctionOf(plan(input(snapshot({ portfolio: cash('100') }), venue({ collateral: '100', openOrders: [open] })))), 'x');
    if (imported === undefined) throw new Error('fixture failed: external order was not imported');
    expect([imported.filledSize.value().toString(), imported.fillIds]).toEqual(['5', []]);

    const g = fill({ id: 'g', orderId: 'x', price: '0.6', size: '5' });
    const grown = plan(
      input(
        snapshot({ portfolio: reserved(cash('100'), '9'), orders: [imported] }),
        venue({
          collateral: '97',
          balances: [[UP, '5'], [DOWN, '0']],
          openOrders: [venueOpenOrder({ id: 'x', price: '0.6', size: '20', filled: '10' })],
          fills: [venueFill(g, 'CONFIRMED')],
        }),
      ),
    );
    const correction = correctionOf(grown);
    expect([orderIn(correction, 'x')?.filledSize.value().toString(), orderIn(correction, 'x')?.fillIds.map(String)]).toEqual(['10', ['g']]);
    expect(money(correction.portfolio)).toEqual({ available: '91', reserved: '6', up: '5', upReserved: '0' });

    // Исполнение больше прогресса без записи: отнести некуда — прибавлено,
    // и несовпадение с площадкой ловит проверка кандидата.
    const big = fill({ id: 'g', orderId: 'x', price: '0.6', size: '7' });
    const bigger = plan(
      input(
        snapshot({ portfolio: reserved(cash('100'), '9'), orders: [imported] }),
        venue({ collateral: '95.8', balances: [[UP, '7'], [DOWN, '0']], openOrders: [open], fills: [venueFill(big, 'CONFIRMED')] }),
      ),
    );
    expect(bigger.kind).toBe('DEFERRED');
    expect(bigger.deferred.find((item) => item.reason === 'ORDER_PROGRESS_UNEXPLAINED')?.detail).toContain('order x filled 12 after confirmed fills, venue reports 5');
  });
});

describe('детерминизм и неизменность входа', () => {
  /** Вход с исполнением, заявкой, внешней заявкой и откатом. */
  function richInput(order: 'given' | 'reversed'): AccountStateMatchInput {
    const b1 = fill({ id: 'b1', price: '0.4', size: '10', at: T0 });
    const f2 = fill({ id: 'f2', asset: DOWN, price: '0.3', size: '10', at: T1 });
    const local = history(cash('100'), [
      { fill: b1, status: 'APPLIED' },
      { fill: f2, status: 'APPLIED' },
    ]);
    const missed = fill({ id: 'f9', orderId: 'manual', price: '0.5', size: '4', at: T2 });
    const fills = [venueFill(b1, 'FAILED'), venueFill(f2, 'CONFIRMED'), venueFill(missed, 'CONFIRMED')];
    const openOrders = [venueOpenOrder({ id: 'ext-1', price: '0.2', size: '10' }), venueOpenOrder({ id: 'ext-2', price: '0.3', size: '10' })];
    const flip = <T>(items: readonly T[]): T[] => (order === 'given' ? [...items] : [...items].reverse());
    return input(
      snapshot({ portfolio: local.portfolio, fills: flip(local.records) }),
      venue({ collateral: '95', balances: flip([[UP, '4'], [DOWN, '10']] as const), openOrders: flip(openOrders), fills: flip(fills) }),
    );
  }

  /** Наблюдаемое содержание плана. */
  function shape(value: AccountCorrectionPlan) {
    const correction = value.kind === 'CORRECTION' ? value.correction : undefined;
    return {
      kind: value.kind,
      deferred: deferred(value),
      orders: correction?.orders.map((order) => `${String(order.id)}:${order.status}`),
      fills: correction?.fills.map((item) => String(item.id)),
      reverted: correction?.revertedFills.map(({ fill: item }) => String(item.id)),
      money: correction === undefined ? undefined : money(correction.portfolio),
    };
  }

  it('31. одинаковый вход → одинаковый план; перестановка массивов входа ничего не меняет', () => {
    const given = shape(plan(richInput('given')));

    expect(given).toEqual({
      kind: 'CORRECTION',
      deferred: [],
      orders: ['ext-1:OPEN', 'ext-2:OPEN'],
      fills: ['f2', 'f9'],
      reverted: ['b1'],
      money: { available: '90', reserved: '5', up: '4', upReserved: '0' },
    });
    expect(shape(plan(richInput('given')))).toEqual(given);
    expect(shape(plan(richInput('reversed')))).toEqual(given);
  });

  it('32. вход не мутируется: замороженные массивы и снимок проходят, портфель снимка прежний', () => {
    const value = richInput('given');
    const frozen: AccountStateMatchInput = Object.freeze({
      ...value,
      local: Object.freeze({ ...value.local, orders: Object.freeze([...value.local.orders]), fills: Object.freeze([...value.local.fills]) }),
      venue: Object.freeze({
        ...value.venue,
        openOrders: Object.freeze([...value.venue.openOrders]),
        recentFills: Object.freeze([...value.venue.recentFills]),
        assetBalances: Object.freeze([...value.venue.assetBalances]),
      }),
    });
    const portfolioBefore = money(frozen.local.portfolio);

    expect(plan(frozen).kind).toBe('CORRECTION');
    expect(money(frozen.local.portfolio)).toEqual(portfolioBefore);
    expect(frozen.local.fills.map((item) => item.status)).toEqual(['APPLIED', 'APPLIED']);
  });

  it('расхождение из сравнения попадает в план ровно один раз: исправлено или отложено', () => {
    const value = plan(richInput('given'));
    const deferredSet = new Set(value.deferred.map((item) => item.mismatch));
    expect(deferredSet.size).toBe(value.deferred.length);
    for (const item of value.deferred) expect(value.comparison.mismatches).toContain(item.mismatch);
  });

  it('портфель снимка с позицией вне истории (фикстура) не мешает планированию денег', () => {
    const local = snapshot({ portfolio: portfolio({ available: '100', positions: [{ asset: DOWN, quantity: '5' }] }) });
    const result = plan(input(local, venue({ collateral: '100', balances: [[UP, '0'], [DOWN, '5']], openOrders: [venueOpenOrder({ id: 'ext', price: '0.5', size: '10' })] })));
    expect(money(correctionOf(result).portfolio)).toMatchObject({ available: '95', reserved: '5' });
  });

  it('local record() без провенанса для подтверждённых исполнений — норма: им откат не нужен', () => {
    expect(record(fill({ id: 'x' }), 'CONFIRMED').positionBefore).toBeUndefined();
  });
});
