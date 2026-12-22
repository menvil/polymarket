/**
 * `matchAccountState` — детерминированное сравнение локального снимка аккаунта
 * с authoritative состоянием площадки.
 *
 * @remarks
 * Все суммы — настоящие value objects из десятичных строк (см.
 * `helpers/matcherFixtures.ts`); ожидаемые значения сравниваются строками
 * `Decimal`, без арифметики на `number`. Тесты проверяют только классификацию:
 * matcher ничего не исправляет и ничего не запрашивает.
 */
import { describe, expect, it } from '@jest/globals';
import { AssetIdHelpers, assetIdToString } from '@polymarket/ids';
import type { TradeStatus } from '@polymarket/fill';
import type { AccountFillStatus } from '@polymarket/account-state';
import { Order } from '@polymarket/order';
import {
  matchAccountState,
  type AccountMismatch,
  type AccountStateComparison,
  type AccountStateMatchInput,
  type AccountStateMatchErrorReason,
} from '../src/index.js';
import {
  DOWN,
  MARKET_A,
  MARKET_B,
  OTHER,
  SCOPE,
  UP,
  fill,
  input,
  localOrder,
  must,
  portfolio,
  record,
  snapshot,
  venue,
  venueFill,
  venueOpenOrder,
  venueOrder,
} from './helpers/matcherFixtures.js';

/** Сравнение, которое обязано состояться. */
function compare(value: AccountStateMatchInput): AccountStateComparison {
  const result = matchAccountState(value);
  if (!result.ok) throw result.error;
  return result.value;
}

/** Причина отказа, который обязан случиться. */
function rejection(value: AccountStateMatchInput): AccountStateMatchErrorReason {
  const result = matchAccountState(value);
  if (result.ok) throw new Error('expected the matcher to reject its input');
  return result.error.reason;
}

/** Расхождения одного subject. */
function bySubject<S extends AccountMismatch['subject']>(
  comparison: AccountStateComparison,
  subject: S,
): Extract<AccountMismatch, { subject: S }>[] {
  return comparison.mismatches.filter((mismatch): mismatch is Extract<AccountMismatch, { subject: S }> => mismatch.subject === subject);
}

/** Краткая форма расхождений для сравнения таблиц. */
function summary(comparison: AccountStateComparison): string[] {
  return comparison.mismatches.map((mismatch) => {
    switch (mismatch.subject) {
      case 'COLLATERAL_TOTAL':
      case 'COLLATERAL_RESERVED':
        return `${mismatch.subject}:${mismatch.classification}`;
      case 'ASSET_QUANTITY':
      case 'ASSET_RESERVED':
        return `${mismatch.subject}:${assetIdToString(mismatch.asset) === assetIdToString(UP) ? 'UP' : 'DOWN'}:${mismatch.classification}`;
      case 'ORDER':
        return `ORDER:${String(mismatch.orderId)}:${mismatch.kind}:${mismatch.classification}`;
      case 'FILL':
        return `FILL:${String(mismatch.fillId)}:${mismatch.kind}:${mismatch.classification}`;
    }
  });
}

describe('collateral: полный баланс площадки против available + reserved', () => {
  it('1. полное совпадение → no-op: расхождений нет', () => {
    const comparison = compare(input(snapshot({ portfolio: portfolio({ available: '100' }) }), venue({ collateral: '100' })));

    expect(comparison.matches).toBe(true);
    expect(comparison.mismatches).toEqual([]);
    expect(comparison.ordersToLookUp).toEqual([]);
    expect(comparison.localVersion).toBe(7);
  });

  it('2. collateral 100, BUY 30 + 20 → reserved 50, available 50 (а не 100 + 50)', () => {
    const orders = [
      { id: 'buy-a', price: '0.6', size: '50' },
      { id: 'buy-b', price: '0.5', size: '40' },
    ];
    const comparison = compare(
      input(
        snapshot({ portfolio: portfolio({ available: '50', reserved: '50' }), orders: orders.map(localOrder) }),
        venue({ collateral: '100', openOrders: orders.map(venueOpenOrder) }),
      ),
    );

    expect(comparison.matches).toBe(true);
    expect(comparison.expected.collateral.total.value().toString()).toBe('100');
    expect(comparison.expected.collateral.reserved.value().toString()).toBe('50');
    expect(comparison.expected.collateral.available?.value().toString()).toBe('50');
  });

  it('2. локальный резерв не совпадает с выведенным: CONFIRMED с expected 50 и observed 0; полный баланс совпал', () => {
    const orders = [
      { id: 'buy-a', price: '0.6', size: '50' },
      { id: 'buy-b', price: '0.5', size: '40' },
    ];
    const comparison = compare(
      input(
        snapshot({ portfolio: portfolio({ available: '100' }), orders: orders.map(localOrder) }),
        venue({ collateral: '100', openOrders: orders.map(venueOpenOrder) }),
      ),
    );

    expect(summary(comparison)).toEqual(['COLLATERAL_RESERVED:CONFIRMED']);
    const [reserved] = bySubject(comparison, 'COLLATERAL_RESERVED');
    expect(reserved?.expected.value().toString()).toBe('50');
    expect(reserved?.observed.value().toString()).toBe('0');
  });

  it('3. BUY на рынке вне scope резервирует общий collateral', () => {
    const outside = { id: 'buy-other', asset: OTHER, price: '0.5', size: '20' };
    const comparison = compare(
      input(
        snapshot({ portfolio: portfolio({ available: '90', reserved: '10' }), orders: [localOrder(outside)] }),
        venue({ collateral: '100', openOrders: [venueOpenOrder(outside)] }),
      ),
    );

    expect(comparison.matches).toBe(true);
    expect(comparison.expected.collateral.reserved.value().toString()).toBe('10');
    expect(comparison.unverifiedAssets).toEqual([]);
  });

  it('6. частично исполненная BUY резервирует только остаток: 50 @ 0.6, исполнено 20 → 18', () => {
    const order = { id: 'buy-partial', price: '0.6', size: '50', filled: '20' };
    const applied = fill({ id: 'fill-partial', orderId: 'buy-partial' });
    const comparison = compare(
      input(
        snapshot({
          portfolio: portfolio({ available: '70', reserved: '18', positions: [{ asset: UP, quantity: '20' }] }),
          orders: [localOrder(order)],
          fills: [record(applied, 'CONFIRMED')],
        }),
        venue({
          collateral: '88',
          balances: [[UP, '20'], [DOWN, '0']],
          openOrders: [venueOpenOrder(order)],
          fills: [venueFill(applied, 'CONFIRMED')],
        }),
      ),
    );

    expect(comparison.matches).toBe(true);
    expect(comparison.expected.collateral.reserved.value().toString()).toBe('18');
    expect(comparison.expected.collateral.available?.value().toString()).toBe('70');
  });

  it('7. разница полного баланса: expected — баланс площадки, observed — available + reserved; резерв к балансу не прибавлен', () => {
    const order = { id: 'buy-a', price: '0.6', size: '50' };
    const comparison = compare(
      input(
        snapshot({ portfolio: portfolio({ available: '60', reserved: '30' }), orders: [localOrder(order)] }),
        venue({ collateral: '100', openOrders: [venueOpenOrder(order)] }),
      ),
    );

    const [total] = bySubject(comparison, 'COLLATERAL_TOTAL');
    expect(total?.expected.value().toString()).toBe('100');
    expect(total?.observed.value().toString()).toBe('90');
    expect(bySubject(comparison, 'COLLATERAL_RESERVED')).toEqual([]);
  });

  it('8. collateral площадки в USDC при портфеле в pUSD → отказ, без конвертации', () => {
    expect(rejection(input(snapshot({ portfolio: portfolio({ available: '100' }) }), venue({ collateral: '100', currency: 'USDC' })))).toBe(
      'CURRENCY_MISMATCH',
    );
  });

  it('8. исполнение площадки в USDC при collateral pUSD → отказ', () => {
    const usdc = fill({ id: 'fill-usdc', settlement: AssetIdHelpers.USDC });
    expect(
      rejection(input(snapshot({ portfolio: portfolio({ available: '100' }) }), venue({ collateral: '100', fills: [venueFill(usdc, 'CONFIRMED')] }))),
    ).toBe('CURRENCY_MISMATCH');
  });

  it('резерв BUY не выражается в 6 знаках pUSD → UNDETERMINED: правило округления не угадывается', () => {
    const order = { id: 'buy-odd', price: '0.123', size: '10.1234567' };
    const local = (reserved: string, available: string) =>
      snapshot({ portfolio: portfolio({ available, reserved }), orders: [localOrder(order)] });
    const venueState = venue({ collateral: '100', openOrders: [venueOpenOrder(order)] });

    const rounded = compare(input(local('1.245185', '98.754815'), venueState));
    const [reserved] = bySubject(rounded, 'COLLATERAL_RESERVED');
    expect(reserved?.classification).toBe('UNDETERMINED');
    expect(reserved?.expected.value().toString()).toBe('1.2451851741');
    expect(reserved?.ambiguousOrders.map(String)).toEqual(['buy-odd']);

    // Даже точное произведение — не согласие: как округлила площадка, неизвестно.
    const exact = compare(input(local('1.2451851741', '98.7548148259'), venueState));
    expect(summary(exact)).toEqual(['COLLATERAL_RESERVED:UNDETERMINED']);
    expect(bySubject(exact, 'COLLATERAL_RESERVED')[0]?.observed.value().toString()).toBe('1.2451851741');
    expect(bySubject(exact, 'COLLATERAL_RESERVED')[0]?.ambiguousOrders.map(String)).toEqual(['buy-odd']);
  });

  it('резерв BUY больше полного collateral площадки → NEEDS_FRESH_PASS, даже если локальный резерв совпал', () => {
    const order = { id: 'buy-1', price: '0.6', size: '50' };
    const comparison = compare(
      input(
        snapshot({ portfolio: portfolio({ available: '0', reserved: '30' }), orders: [localOrder(order)] }),
        venue({ collateral: '20', openOrders: [venueOpenOrder(order)] }),
      ),
    );

    expect(summary(comparison)).toEqual(['COLLATERAL_TOTAL:NEEDS_FRESH_PASS', 'COLLATERAL_RESERVED:NEEDS_FRESH_PASS']);
    const [reserved] = bySubject(comparison, 'COLLATERAL_RESERVED');
    expect(reserved?.expected.value().toString()).toBe('30');
    expect(reserved?.observed.value().toString()).toBe('30');
    expect(comparison.expected.collateral.available).toBeUndefined();
  });

  it('резерв больше collateral и неоднозначное округление → приоритет у UNDETERMINED', () => {
    const order = { id: 'buy-odd', price: '0.123', size: '10.1234567' };
    const comparison = compare(
      input(
        snapshot({ portfolio: portfolio({ available: '0', reserved: '1.2451851741' }), orders: [localOrder(order)] }),
        venue({ collateral: '1', openOrders: [venueOpenOrder(order)] }),
      ),
    );

    expect(bySubject(comparison, 'COLLATERAL_RESERVED')[0]?.classification).toBe('UNDETERMINED');
  });
});

describe('outcome-активы scope', () => {
  it('4. SELL внутри scope резервирует токены: UP 20, SELL 11 → reserved 11, available 9', () => {
    const sell = { id: 'sell-up', side: 'SELL' as const, price: '0.7', size: '11' };
    const comparison = compare(
      input(
        snapshot({
          portfolio: portfolio({ available: '100', positions: [{ asset: UP, quantity: '20', reserved: '11' }] }),
          orders: [localOrder(sell)],
        }),
        venue({ collateral: '100', balances: [[UP, '20'], [DOWN, '0']], openOrders: [venueOpenOrder(sell)] }),
      ),
    );

    expect(comparison.matches).toBe(true);
    const up = comparison.expected.assets.find((split) => assetIdToString(split.asset) === assetIdToString(UP));
    expect(up?.reserved.value().toString()).toBe('11');
    expect(up?.available?.value().toString()).toBe('9');
  });

  it('5. SELL вне scope не трогает токенный учёт: актив только в unverifiedAssets', () => {
    const sell = { id: 'sell-other', asset: OTHER, side: 'SELL' as const, price: '0.7', size: '5' };
    const comparison = compare(
      input(
        snapshot({
          portfolio: portfolio({ available: '100', positions: [{ asset: OTHER, quantity: '5', reserved: '5' }] }),
          orders: [localOrder(sell)],
        }),
        venue({ collateral: '100', openOrders: [venueOpenOrder(sell)] }),
      ),
    );

    expect(comparison.matches).toBe(true);
    expect(comparison.unverifiedAssets.map(assetIdToString)).toEqual([assetIdToString(OTHER)]);
    expect(comparison.expected.assets.map((split) => assetIdToString(split.asset))).toEqual(
      [UP, DOWN].map(assetIdToString).sort(),
    );
  });

  it('9. явный ноль площадки — нулевое владение: без позиции совпадает, с позицией 5 — расхождение', () => {
    const empty = compare(input(snapshot({ portfolio: portfolio({ available: '100' }) }), venue({ collateral: '100' })));
    expect(empty.matches).toBe(true);

    const held = compare(
      input(snapshot({ portfolio: portfolio({ available: '100', positions: [{ asset: UP, quantity: '5' }] }) }), venue({ collateral: '100' })),
    );
    const [quantity] = bySubject(held, 'ASSET_QUANTITY');
    expect(quantity?.expected.value().toString()).toBe('0');
    expect(quantity?.observed.value().toString()).toBe('5');
  });

  it.each<[string, Parameters<typeof venue>[0]['balances'], AccountStateMatchErrorReason]>([
    ['нет баланса DOWN (отсутствие ≠ ноль)', [[UP, '0']], 'ASSET_BALANCE_MISSING'],
    ['UP дважды', [[UP, '0'], [UP, '0'], [DOWN, '0']], 'ASSET_BALANCE_DUPLICATE'],
    ['актив вне scope', [[UP, '0'], [DOWN, '0'], [OTHER, '0']], 'ASSET_BALANCE_OUTSIDE_SCOPE'],
  ])('10. %s → отказ', (_label, balances, reason) => {
    expect(rejection(input(snapshot({ portfolio: portfolio({ available: '100' }) }), venue({ collateral: '100', balances })))).toBe(reason);
  });

  it('10. актив в scope дважды → отказ', () => {
    expect(
      rejection(
        input(snapshot({ portfolio: portfolio({ available: '100' }) }), venue({ collateral: '100' }), {
          scope: { marketIds: SCOPE.marketIds, assets: [UP, UP, DOWN] },
        }),
      ),
    ).toBe('INVALID_SCOPE');
  });

  it.each([
    ['актив связан с рынком дважды', [{ asset: UP, marketId: MARKET_A }, { asset: UP, marketId: MARKET_B }]],
    ['связан актив, которого в scope нет', [{ asset: OTHER, marketId: MARKET_A }]],
  ])('%s → отказ', (_label, assetMarkets) => {
    const state = input(snapshot({ portfolio: portfolio({ available: '100' }) }), venue({ collateral: '100' }), {
      scope: { marketIds: [MARKET_A, MARKET_B], assets: SCOPE.assets, assetMarkets },
    });
    expect(rejection(state)).toBe('INVALID_SCOPE');
  });

  it('19. позиция 10 против площадки 7 при неполном recentFills → свежий проход, provenance неизвестна', () => {
    const comparison = compare(
      input(
        snapshot({ portfolio: portfolio({ available: '100', positions: [{ asset: UP, quantity: '10' }] }) }),
        venue({ collateral: '100', balances: [[UP, '7'], [DOWN, '0']] }),
      ),
    );

    const [quantity] = bySubject(comparison, 'ASSET_QUANTITY');
    expect(quantity).toMatchObject({ classification: 'NEEDS_FRESH_PASS', provenance: 'UNKNOWN' });
    expect(quantity?.explainedBy).toBeUndefined();
    expect(quantity?.expected.value().toString()).toBe('7');
    expect(quantity?.observed.value().toString()).toBe('10');
  });

  it('резерв SELL больше количества на площадке — гонка чтений, NEEDS_FRESH_PASS, available не выводится', () => {
    const sell = { id: 'sell-up', side: 'SELL' as const, price: '0.7', size: '8' };
    const comparison = compare(
      input(
        snapshot({ portfolio: portfolio({ available: '100', positions: [{ asset: UP, quantity: '5', reserved: '5' }] }), orders: [localOrder(sell)] }),
        venue({ collateral: '100', balances: [[UP, '5'], [DOWN, '0']], openOrders: [venueOpenOrder(sell)] }),
      ),
    );

    const [reserved] = bySubject(comparison, 'ASSET_RESERVED');
    expect(reserved?.classification).toBe('NEEDS_FRESH_PASS');
    const up = comparison.expected.assets.find((split) => assetIdToString(split.asset) === assetIdToString(UP));
    expect(up?.available).toBeUndefined();
  });

  it('резерв SELL больше количества — NEEDS_FRESH_PASS и при совпавшем локальном резерве; в пределах количества — совпадение', () => {
    const sell = { id: 'sell-up', side: 'SELL' as const, price: '0.7', size: '8' };
    const local = snapshot({
      portfolio: portfolio({ available: '100', positions: [{ asset: UP, quantity: '8', reserved: '8' }] }),
      orders: [localOrder(sell)],
    });

    const race = compare(input(local, venue({ collateral: '100', balances: [[UP, '5'], [DOWN, '0']], openOrders: [venueOpenOrder(sell)] })));
    expect(summary(race)).toEqual(['ASSET_QUANTITY:UP:NEEDS_FRESH_PASS', 'ASSET_RESERVED:UP:NEEDS_FRESH_PASS']);
    const [reserved] = bySubject(race, 'ASSET_RESERVED');
    expect(reserved?.expected.value().toString()).toBe('8');
    expect(reserved?.observed.value().toString()).toBe('8');

    const fits = compare(input(local, venue({ collateral: '100', balances: [[UP, '8'], [DOWN, '0']], openOrders: [venueOpenOrder(sell)] })));
    expect(fits.matches).toBe(true);
  });
});

describe('заявки: по OrderId, только факты площадки', () => {
  it('11. новая внешняя заявка → DISCOVERED (не ошибка) и её резерв', () => {
    const external = { id: 'ext', price: '0.4', size: '25' };
    const comparison = compare(
      input(snapshot({ portfolio: portfolio({ available: '100' }) }), venue({ collateral: '100', openOrders: [venueOpenOrder(external)] })),
    );

    expect(summary(comparison)).toEqual(['COLLATERAL_RESERVED:CONFIRMED', 'ORDER:ext:DISCOVERED:CONFIRMED']);
    expect(bySubject(comparison, 'COLLATERAL_RESERVED')[0]?.expected.value().toString()).toBe('10');
  });

  it('12. локально открытая заявка исчезла из openOrders → нужен getOrderState, а не отмена', () => {
    const gone = { id: 'gone', price: '0.6', size: '50' };
    const comparison = compare(
      input(snapshot({ portfolio: portfolio({ available: '70', reserved: '30' }), orders: [localOrder(gone)] }), venue({ collateral: '100' })),
    );

    expect(summary(comparison)).toEqual(['COLLATERAL_RESERVED:NEEDS_ORDER_LOOKUP', 'ORDER:gone:NOT_LIVE_ON_VENUE:NEEDS_ORDER_LOOKUP']);
    expect(comparison.ordersToLookUp.map(String)).toEqual(['gone']);
    expect(bySubject(comparison, 'COLLATERAL_RESERVED')[0]?.unresolvedOrders.map(String)).toEqual(['gone']);
    expect(comparison.mismatches.some((mismatch) => mismatch.classification === 'CONFIRMED')).toBe(false);
  });

  it('12. ответ getOrderState (CANCELED) подтверждает статус заявки, но резерв — только свежий проход', () => {
    const gone = { id: 'gone', price: '0.6', size: '50' };
    const comparison = compare(
      input(snapshot({ portfolio: portfolio({ available: '70', reserved: '30' }), orders: [localOrder(gone)] }), venue({ collateral: '100' }), {
        resolvedOrders: [venueOrder({ ...gone, status: 'CANCELED' })],
      }),
    );

    expect(summary(comparison)).toEqual(['COLLATERAL_RESERVED:NEEDS_FRESH_PASS', 'ORDER:gone:STATE_DIFFERS:CONFIRMED']);
    expect(bySubject(comparison, 'ORDER')[0]?.difference).toEqual({ field: 'status', left: 'OPEN', right: 'CANCELED' });
    const [reserved] = bySubject(comparison, 'COLLATERAL_RESERVED');
    expect(reserved?.lookedUpOrders.map(String)).toEqual(['gone']);
    expect(reserved?.unresolvedOrders).toEqual([]);
    expect(comparison.ordersToLookUp).toEqual([]);
  });

  it('12. живая по ответу getOrderState заявка не входит в резерв прохода: поздний ответ и openOrders не смешиваются', () => {
    const gone = { id: 'gone', price: '0.6', size: '50' };
    const comparison = compare(
      input(snapshot({ portfolio: portfolio({ available: '70', reserved: '30' }), orders: [localOrder(gone)] }), venue({ collateral: '100' }), {
        resolvedOrders: [venueOrder(gone)],
      }),
    );

    expect(summary(comparison)).toEqual(['COLLATERAL_RESERVED:NEEDS_FRESH_PASS']);
    expect(comparison.expected.collateral.reserved.value().toString()).toBe('0');
    expect(bySubject(comparison, 'COLLATERAL_RESERVED')[0]?.lookedUpOrders.map(String)).toEqual(['gone']);
  });

  it('13. локальная PENDING-заявка без подтверждения площадки → нужен getOrderState, не отмена', () => {
    const pending = { id: 'p1', price: '0.6', size: '50', status: 'PENDING' as const };
    const comparison = compare(
      input(snapshot({ portfolio: portfolio({ available: '70', reserved: '30' }), orders: [localOrder(pending)] }), venue({ collateral: '100' })),
    );

    expect(summary(comparison)).toEqual(['COLLATERAL_RESERVED:NEEDS_ORDER_LOOKUP', 'ORDER:p1:PENDING_NOT_ON_VENUE:NEEDS_ORDER_LOOKUP']);
    expect(comparison.ordersToLookUp.map(String)).toEqual(['p1']);
  });

  it('13. PENDING, которую площадка уже приняла (OPEN), — подтверждённый переход статуса', () => {
    const pending = { id: 'p1', price: '0.6', size: '50' };
    const comparison = compare(
      input(
        snapshot({ portfolio: portfolio({ available: '70', reserved: '30' }), orders: [localOrder({ ...pending, status: 'PENDING' })] }),
        venue({ collateral: '100', openOrders: [venueOpenOrder(pending)] }),
      ),
    );

    expect(summary(comparison)).toEqual(['ORDER:p1:STATE_DIFFERS:CONFIRMED']);
  });

  it('локально CANCELED, площадка называет заявку живой → NEEDS_FRESH_PASS; резерв из неё тоже не подтверждён', () => {
    const order = { id: 'o1', price: '0.6', size: '50' };
    const comparison = compare(
      input(
        snapshot({ portfolio: portfolio({ available: '100' }), orders: [localOrder({ ...order, status: 'CANCELED' })] }),
        venue({ collateral: '100', openOrders: [venueOpenOrder(order)] }),
      ),
    );

    expect(summary(comparison)).toEqual(['COLLATERAL_RESERVED:NEEDS_FRESH_PASS', 'ORDER:o1:STATE_DIFFERS:NEEDS_FRESH_PASS']);
    expect(bySubject(comparison, 'ORDER')[0]?.difference).toEqual({ field: 'status', left: 'CANCELED', right: 'OPEN' });
    expect(bySubject(comparison, 'COLLATERAL_RESERVED')[0]?.contestedOrders.map(String)).toEqual(['o1']);
  });

  it('конфликт неизменяемой идентичности (цена) → IDENTITY_CONFLICT', () => {
    const comparison = compare(
      input(
        snapshot({ portfolio: portfolio({ available: '70', reserved: '30' }), orders: [localOrder({ id: 'o1', price: '0.6', size: '50' })] }),
        venue({ collateral: '100', openOrders: [venueOpenOrder({ id: 'o1', price: '0.55', size: '50' })] }),
      ),
    );

    const order = bySubject(comparison, 'ORDER')[0];
    expect(order).toMatchObject({ kind: 'IDENTITY_CONFLICT', classification: 'CONFLICT' });
    expect(order?.difference).toEqual({ field: 'price', left: '0.6', right: '0.55' });
    // Резерв 27.5 выведен из спорной заявки — подтверждать его нельзя.
    expect(bySubject(comparison, 'COLLATERAL_RESERVED')[0]).toMatchObject({ classification: 'NEEDS_FRESH_PASS' });
    expect(bySubject(comparison, 'COLLATERAL_RESERVED')[0]?.contestedOrders.map(String)).toEqual(['o1']);
  });

  it('площадка исполнила больше локального — CONFIRMED; меньше — противоречие авторитету, свежий проход', () => {
    const ahead = compare(
      input(
        snapshot({ portfolio: portfolio({ available: '70', reserved: '30' }), orders: [localOrder({ id: 'o1' })] }),
        venue({ collateral: '100', openOrders: [venueOpenOrder({ id: 'o1', filled: '20' })] }),
      ),
    );
    expect(bySubject(ahead, 'ORDER')[0]).toMatchObject({ kind: 'STATE_DIFFERS', classification: 'CONFIRMED' });

    const behind = compare(
      input(
        snapshot({ portfolio: portfolio({ available: '82', reserved: '18' }), orders: [localOrder({ id: 'o1', filled: '20' })] }),
        venue({ collateral: '100', openOrders: [venueOpenOrder({ id: 'o1', filled: '10' })] }),
      ),
    );
    expect(bySubject(behind, 'ORDER')[0]).toMatchObject({ kind: 'STATE_DIFFERS', classification: 'NEEDS_FRESH_PASS' });
    expect(bySubject(behind, 'COLLATERAL_RESERVED')[0]).toMatchObject({ classification: 'NEEDS_FRESH_PASS' });
  });

  it('ответ getOrderState для заявки, которая и так среди открытых, → отказ входа', () => {
    const order = { id: 'o1' };
    expect(
      rejection(
        input(snapshot({ portfolio: portfolio({ available: '70', reserved: '30' }), orders: [localOrder(order)] }), venue({ collateral: '100', openOrders: [venueOpenOrder(order)] }), {
          resolvedOrders: [venueOrder({ ...order, status: 'CANCELED' })],
        }),
      ),
    ).toBe('INVALID_RESOLVED_ORDER');
  });

  it('прогресс площадки меньше ровно на исполнения, которые она назвала FAILED, — откат, а не противоречие: CONFIRMED', () => {
    const f = fill({ id: 'f', orderId: 'o', size: '5' });
    const order = must(localOrder({ id: 'o', size: '20' }).applyFill({ id: f.id, orderId: f.orderId, asset: f.tokenId, side: f.side, size: f.size, price: f.price }));
    const local = snapshot({ portfolio: portfolio({ available: '88', reserved: '9' }), orders: [order], fills: [record(f, 'APPLIED')] });

    const explained = compare(input(local, venue({ collateral: '100', openOrders: [venueOpenOrder({ id: 'o', size: '20' })], fills: [venueFill(f, 'FAILED')] })));
    expect(bySubject(explained, 'ORDER')[0]).toMatchObject({ kind: 'STATE_DIFFERS', classification: 'CONFIRMED' });

    const unexplained = compare(input(local, venue({ collateral: '100', openOrders: [venueOpenOrder({ id: 'o', size: '20', filled: '2' })], fills: [venueFill(f, 'FAILED')] })));
    expect(bySubject(unexplained, 'ORDER')[0]).toMatchObject({ kind: 'STATE_DIFFERS', classification: 'NEEDS_FRESH_PASS' });

    // Без FAILED то же снижение — по-прежнему противоречие.
    const withoutFailed = compare(input(local, venue({ collateral: '100', openOrders: [venueOpenOrder({ id: 'o', size: '20' })] })));
    expect(bySubject(withoutFailed, 'ORDER')[0]).toMatchObject({ kind: 'STATE_DIFFERS', classification: 'NEEDS_FRESH_PASS' });

    // FAILED с другими фактами исполнения — конфликт фактов, не откат, даже
    // когда его размер ровно объяснил бы снижение.
    const other = fill({ id: 'f', orderId: 'o', size: '4' });
    const facts = compare(input(local, venue({ collateral: '100', openOrders: [venueOpenOrder({ id: 'o', size: '20', filled: '1' })], fills: [venueFill(other, 'FAILED')] })));
    expect(bySubject(facts, 'ORDER')[0]).toMatchObject({ kind: 'STATE_DIFFERS', classification: 'NEEDS_FRESH_PASS' });

    // FAILED по уже подтверждённому исполнению — конфликт финальности, не откат.
    const final = snapshot({ portfolio: portfolio({ available: '88', reserved: '9' }), orders: [order], fills: [record(f, 'CONFIRMED')] });
    const conflict = compare(input(final, venue({ collateral: '100', openOrders: [venueOpenOrder({ id: 'o', size: '20' })], fills: [venueFill(f, 'FAILED')] })));
    expect(bySubject(conflict, 'ORDER')[0]).toMatchObject({ kind: 'STATE_DIFFERS', classification: 'NEEDS_FRESH_PASS' });
  });

  it('FAILED вне прогресса заявки снижения не объясняет: без прогресса без записи, с неизвестным или при живой записи', () => {
    // Весь прогресс o — у записанного исполнения f1; g FAILED в нём не было.
    const f1 = fill({ id: 'f1', orderId: 'o', size: '5' });
    const g = fill({ id: 'g', orderId: 'o', size: '5' });
    const recorded = must(localOrder({ id: 'o', size: '20' }).applyFill({ id: f1.id, orderId: f1.orderId, asset: f1.tokenId, side: f1.side, size: f1.size, price: f1.price }));
    const withRecord = snapshot({ portfolio: portfolio({ available: '91', reserved: '9' }), orders: [recorded], fills: [record(f1, 'CONFIRMED')] });
    const noRoom = compare(input(withRecord, venue({ collateral: '100', openOrders: [venueOpenOrder({ id: 'o', size: '20' })], fills: [venueFill(g, 'FAILED')] })));
    expect(bySubject(noRoom, 'ORDER')[0]).toMatchObject({ kind: 'STATE_DIFFERS', classification: 'NEEDS_FRESH_PASS' });

    // Прогресс 5 у исполнения o-fill без записи: прогресс без записи неизвестен.
    const unknown = snapshot({ portfolio: portfolio({ available: '91', reserved: '9' }), orders: [localOrder({ id: 'o', size: '20', filled: '5' })] });
    const unknownRoom = compare(input(unknown, venue({ collateral: '100', openOrders: [venueOpenOrder({ id: 'o', size: '20' })], fills: [venueFill(g, 'FAILED')] })));
    expect(bySubject(unknownRoom, 'ORDER')[0]).toMatchObject({ kind: 'STATE_DIFFERS', classification: 'NEEDS_FRESH_PASS' });

    // Прогресс без записи есть, но FAILED g записан как CONFIRMED — конфликт финальности, не откат.
    const external = must(
      Order.rehydrate({
        id: recorded.id,
        asset: recorded.asset,
        side: recorded.side,
        price: recorded.price,
        size: recorded.size,
        status: 'PARTIALLY_FILLED',
        timestamp: recorded.timestamp,
        fill: { filledSize: recorded.filledSize, averagePrice: undefined, fillIds: [] },
      }),
    );
    const final = snapshot({ portfolio: portfolio({ available: '91', reserved: '9' }), orders: [external], fills: [record(g, 'CONFIRMED')] });
    const conflict = compare(input(final, venue({ collateral: '100', openOrders: [venueOpenOrder({ id: 'o', size: '20' })], fills: [venueFill(g, 'FAILED')] })));
    expect(bySubject(conflict, 'ORDER')[0]).toMatchObject({ kind: 'STATE_DIFFERS', classification: 'NEEDS_FRESH_PASS' });

    // А без записи у g — снятый прогресс без записи: CONFIRMED.
    const free = snapshot({ portfolio: portfolio({ available: '91', reserved: '9' }), orders: [external] });
    const explained = compare(input(free, venue({ collateral: '100', openOrders: [venueOpenOrder({ id: 'o', size: '20' })], fills: [venueFill(g, 'FAILED')] })));
    expect(bySubject(explained, 'ORDER')[0]).toMatchObject({ kind: 'STATE_DIFFERS', classification: 'CONFIRMED' });
  });

  it('терминальная внешняя заявка с FAILED вне fillIds: состояние не запрашивается (деньги от него не зависят), но ответ принимается', () => {
    const g = fill({ id: 'g', orderId: 'x', size: '5' });
    const base = localOrder({ id: 'x', size: '20' });
    const canceled = must(
      Order.rehydrate({
        id: base.id,
        asset: base.asset,
        side: base.side,
        price: base.price,
        size: base.size,
        status: 'CANCELED',
        timestamp: base.timestamp,
        fill: { filledSize: g.size, averagePrice: undefined, fillIds: [] },
      }),
    );
    const local = snapshot({ portfolio: portfolio({ available: '100' }), orders: [canceled] });
    const state = venue({ collateral: '100', fills: [venueFill(g, 'FAILED')] });

    expect(compare(input(local, state)).ordersToLookUp).toEqual([]);
    const answered = compare(input(local, state, { resolvedOrders: [venueOrder({ id: 'x', size: '20', filled: '0', status: 'CANCELED' })] }));
    expect(bySubject(answered, 'ORDER')[0]).toMatchObject({ kind: 'STATE_DIFFERS', classification: 'CONFIRMED' });
    // Ответ по заявке, терминальной и тут, и там, — не свидетельство резерва.
    expect(bySubject(answered, 'COLLATERAL_RESERVED')).toEqual([]);
  });

  it('отменённая заявка, которую площадка называет живой, не оживает и при объяснённом FAILED: NEEDS_FRESH_PASS', () => {
    const f = fill({ id: 'f', orderId: 'o', size: '5' });
    const canceled = must(must(localOrder({ id: 'o', size: '20' }).applyFill({ id: f.id, orderId: f.orderId, asset: f.tokenId, side: f.side, size: f.size, price: f.price })).cancel());
    const local = snapshot({ portfolio: portfolio({ available: '97' }), orders: [canceled], fills: [record(f, 'APPLIED')] });

    const revived = compare(input(local, venue({ collateral: '100', openOrders: [venueOpenOrder({ id: 'o', size: '20' })], fills: [venueFill(f, 'FAILED')] })));
    expect(bySubject(revived, 'ORDER')[0]).toMatchObject({ kind: 'STATE_DIFFERS', classification: 'NEEDS_FRESH_PASS' });

    // Площадка тоже называет её отменённой: снижение прогресса объяснено.
    const still = compare(
      input(local, venue({ collateral: '100', fills: [venueFill(f, 'FAILED')] }), { resolvedOrders: [venueOrder({ id: 'o', size: '20', status: 'CANCELED' })] }),
    );
    expect(bySubject(still, 'ORDER')[0]).toMatchObject({ kind: 'STATE_DIFFERS', classification: 'CONFIRMED' });
  });

  it('терминальная заявка, исполнение которой площадка назвала FAILED: нужен getOrderState, и ответ по ней допустим', () => {
    const f = fill({ id: 'f', orderId: 'o', size: '20' });
    const filled = must(localOrder({ id: 'o', size: '20' }).applyFill({ id: f.id, orderId: f.orderId, asset: f.tokenId, side: f.side, size: f.size, price: f.price }));
    expect(filled.status).toBe('FILLED');
    const local = snapshot({ portfolio: portfolio({ available: '88' }), orders: [filled], fills: [record(f, 'APPLIED')] });
    const state = venue({ collateral: '100', fills: [venueFill(f, 'FAILED')] });

    expect(compare(input(local, state)).ordersToLookUp.map(String)).toEqual(['o']);
    const answered = compare(input(local, state, { resolvedOrders: [venueOrder({ id: 'o', size: '20', filled: '0', status: 'OPEN' })] }));
    expect(answered.ordersToLookUp).toEqual([]);
    expect(bySubject(answered, 'ORDER')[0]).toMatchObject({ kind: 'STATE_DIFFERS', classification: 'CONFIRMED' });

    // Терминальная заявка без несостоявшегося исполнения — ответ по ней не нужен и не принимается.
    const plain = snapshot({ portfolio: portfolio({ available: '88' }), orders: [filled], fills: [record(f, 'CONFIRMED')] });
    expect(compare(input(plain, venue({ collateral: '88', fills: [venueFill(f, 'CONFIRMED')] }))).ordersToLookUp).toEqual([]);
    expect(
      rejection(input(plain, venue({ collateral: '88', fills: [venueFill(f, 'CONFIRMED')] }), { resolvedOrders: [venueOrder({ id: 'o', size: '20', filled: '20', status: 'FILLED' })] })),
    ).toBe('INVALID_RESOLVED_ORDER');
  });
});

describe('равные резервы не доказывают согласованность: свидетельства проверяются до «расхождения нет»', () => {
  // Локальный резерв 20 из заявки A, резерв прохода 20 из заявки B: числа
  // равны, но сравнивались разные наборы заявок из разных моментов времени.
  const a = { id: 'a', price: '0.5', size: '40' };
  const b = { id: 'b', price: '0.5', size: '40' };
  const sellA = { id: 'a', side: 'SELL' as const, price: '0.7', size: '10' };
  const sellB = { id: 'b', side: 'SELL' as const, price: '0.7', size: '10' };
  const buyLocal = (...orders: Parameters<typeof localOrder>[0][]) =>
    snapshot({ portfolio: portfolio({ available: '80', reserved: '20' }), orders: orders.map(localOrder) });
  const sellLocal = (...orders: Parameters<typeof localOrder>[0][]) =>
    snapshot({ portfolio: portfolio({ available: '100', positions: [{ asset: UP, quantity: '10', reserved: '10' }] }), orders: orders.map(localOrder) });
  const sellVenue = (...orders: Parameters<typeof venueOpenOrder>[0][]) =>
    venue({ collateral: '100', balances: [[UP, '10'], [DOWN, '0']], openOrders: orders.map(venueOpenOrder) });

  it('BUY: A живая по позднему getOrderState, в openOrders только B → NEEDS_FRESH_PASS, а не «совпало»', () => {
    const comparison = compare(
      input(buyLocal(a), venue({ collateral: '100', openOrders: [venueOpenOrder(b)] }), { resolvedOrders: [venueOrder(a)] }),
    );

    expect(comparison.matches).toBe(false);
    expect(summary(comparison)).toEqual(['COLLATERAL_RESERVED:NEEDS_FRESH_PASS', 'ORDER:b:DISCOVERED:CONFIRMED']);
    const [reserved] = bySubject(comparison, 'COLLATERAL_RESERVED');
    expect(reserved?.expected.value().toString()).toBe('20');
    expect(reserved?.observed.value().toString()).toBe('20');
    expect(reserved?.lookedUpOrders.map(String)).toEqual(['a']);
    expect(reserved?.unresolvedOrders).toEqual([]);
    expect(reserved?.contestedOrders).toEqual([]);
  });

  it('BUY: A без ответа getOrderState, в openOrders только B → NEEDS_ORDER_LOOKUP', () => {
    const comparison = compare(input(buyLocal(a), venue({ collateral: '100', openOrders: [venueOpenOrder(b)] })));

    expect(summary(comparison)).toEqual([
      'COLLATERAL_RESERVED:NEEDS_ORDER_LOOKUP',
      'ORDER:a:NOT_LIVE_ON_VENUE:NEEDS_ORDER_LOOKUP',
      'ORDER:b:DISCOVERED:CONFIRMED',
    ]);
    expect(bySubject(comparison, 'COLLATERAL_RESERVED')[0]?.unresolvedOrders.map(String)).toEqual(['a']);
  });

  it('BUY: резерв 20 = 20 выведен из заявки с конфликтом идентичности (40 @ 0.5 против 50 @ 0.4) → NEEDS_FRESH_PASS', () => {
    const comparison = compare(
      input(buyLocal(a), venue({ collateral: '100', openOrders: [venueOpenOrder({ id: 'a', price: '0.4', size: '50' })] })),
    );

    expect(summary(comparison)).toEqual(['COLLATERAL_RESERVED:NEEDS_FRESH_PASS', 'ORDER:a:IDENTITY_CONFLICT:CONFLICT']);
    const [reserved] = bySubject(comparison, 'COLLATERAL_RESERVED');
    expect(reserved?.expected.value().toString()).toBe('20');
    expect(reserved?.observed.value().toString()).toBe('20');
    expect(reserved?.contestedOrders.map(String)).toEqual(['a']);
  });

  it('BUY: приоритет сохранён — неразрешённая заявка важнее позднего ответа и при равных резервах', () => {
    const c = { id: 'c', price: '0.5', size: '10' };
    const comparison = compare(
      input(
        snapshot({ portfolio: portfolio({ available: '75', reserved: '25' }), orders: [localOrder(a), localOrder(c)] }),
        venue({ collateral: '100', openOrders: [venueOpenOrder({ id: 'b', price: '0.5', size: '50' })] }),
        { resolvedOrders: [venueOrder(a)] },
      ),
    );

    const [reserved] = bySubject(comparison, 'COLLATERAL_RESERVED');
    expect(reserved?.classification).toBe('NEEDS_ORDER_LOOKUP');
    expect(reserved?.expected.value().toString()).toBe('25');
    expect(reserved?.observed.value().toString()).toBe('25');
    expect(reserved?.unresolvedOrders.map(String)).toEqual(['c']);
    expect(reserved?.lookedUpOrders.map(String)).toEqual(['a']);
  });

  it('SELL: A живая по позднему getOrderState, в openOrders только B → NEEDS_FRESH_PASS; collateral не задет', () => {
    const comparison = compare(input(sellLocal(sellA), sellVenue(sellB), { resolvedOrders: [venueOrder(sellA)] }));

    expect(comparison.matches).toBe(false);
    expect(summary(comparison)).toEqual(['ASSET_RESERVED:UP:NEEDS_FRESH_PASS', 'ORDER:b:DISCOVERED:CONFIRMED']);
    const [reserved] = bySubject(comparison, 'ASSET_RESERVED');
    expect(reserved?.expected.value().toString()).toBe('10');
    expect(reserved?.observed.value().toString()).toBe('10');
    expect(reserved?.lookedUpOrders.map(String)).toEqual(['a']);
  });

  it('SELL: A без ответа getOrderState, в openOrders только B → NEEDS_ORDER_LOOKUP', () => {
    const comparison = compare(input(sellLocal(sellA), sellVenue(sellB)));

    expect(summary(comparison)).toEqual([
      'ASSET_RESERVED:UP:NEEDS_ORDER_LOOKUP',
      'ORDER:a:NOT_LIVE_ON_VENUE:NEEDS_ORDER_LOOKUP',
      'ORDER:b:DISCOVERED:CONFIRMED',
    ]);
    expect(bySubject(comparison, 'ASSET_RESERVED')[0]?.unresolvedOrders.map(String)).toEqual(['a']);
  });

  it('SELL: резерв 10 = 10 из заявки с конфликтом цены (цена резерв SELL не меняет) → NEEDS_FRESH_PASS', () => {
    const comparison = compare(input(sellLocal(sellA), sellVenue({ ...sellA, price: '0.6' })));

    expect(summary(comparison)).toEqual(['ASSET_RESERVED:UP:NEEDS_FRESH_PASS', 'ORDER:a:IDENTITY_CONFLICT:CONFLICT']);
    expect(bySubject(comparison, 'ASSET_RESERVED')[0]?.contestedOrders.map(String)).toEqual(['a']);
  });

  it('без свидетельств равные резервы по-прежнему совпадение: BUY и SELL', () => {
    expect(compare(input(buyLocal(a), venue({ collateral: '100', openOrders: [venueOpenOrder(a)] }))).matches).toBe(true);
    expect(compare(input(sellLocal(sellA), sellVenue(sellA))).matches).toBe(true);
  });
});

describe('исполнения: по FillId, две оси статуса', () => {
  it('14. новое исполнение без локальной заявки → DISCOVERED, а инвентарь и деньги объяснены им', () => {
    const manual = fill({ id: 'fill-manual', orderId: 'manual-order' });
    const comparison = compare(
      input(
        snapshot({ portfolio: portfolio({ available: '100' }) }),
        venue({ collateral: '88', balances: [[UP, '20'], [DOWN, '0']], fills: [venueFill(manual, 'CONFIRMED')] }),
      ),
    );

    expect(summary(comparison)).toEqual([
      'COLLATERAL_TOTAL:CONFIRMED',
      'ASSET_QUANTITY:UP:CONFIRMED',
      'FILL:fill-manual:DISCOVERED:CONFIRMED',
    ]);
    const [quantity] = bySubject(comparison, 'ASSET_QUANTITY');
    expect(quantity?.provenance).toBe('EXPLAINED_BY_FILLS');
    expect(quantity?.explainedBy?.confirmed.map(String)).toEqual(['fill-manual']);
  });

  it('15. один FillId с разными фактами → FACT_CONFLICT', () => {
    const comparison = compare(
      input(
        snapshot({ portfolio: portfolio({ available: '88', positions: [{ asset: UP, quantity: '20' }] }), fills: [record(fill({ id: 'f1' }), 'APPLIED')] }),
        venue({ collateral: '88', balances: [[UP, '20'], [DOWN, '0']], fills: [venueFill(fill({ id: 'f1', size: '25' }), 'MATCHED')] }),
      ),
    );

    const [mismatch] = bySubject(comparison, 'FILL');
    expect(mismatch).toMatchObject({ kind: 'FACT_CONFLICT', classification: 'CONFLICT' });
    expect(mismatch?.difference?.field).toBe('size');
  });

  /**
   * Локально применено BUY 20 UP @ 0.6 (total 88, UP 20). Площадка либо уже
   * отразила сделку (88 / 20), либо ещё нет (100 / 0).
   */
  it.each<[TradeStatus, string, string, string[]]>([
    ['MATCHED', '100', '0', ['COLLATERAL_TOTAL:IN_FLIGHT', 'ASSET_QUANTITY:UP:IN_FLIGHT']],
    ['MINED', '100', '0', ['COLLATERAL_TOTAL:IN_FLIGHT', 'ASSET_QUANTITY:UP:IN_FLIGHT']],
    ['MINED', '88', '20', []],
    ['RETRYING', '100', '0', ['COLLATERAL_TOTAL:IN_FLIGHT', 'ASSET_QUANTITY:UP:IN_FLIGHT']],
    ['CONFIRMED', '88', '20', ['FILL:f1:VENUE_CONFIRMED:CONFIRMED']],
    ['FAILED', '100', '0', ['COLLATERAL_TOTAL:CONFIRMED', 'ASSET_QUANTITY:UP:CONFIRMED', 'FILL:f1:VENUE_FAILED:CONFIRMED']],
  ])('16. локально APPLIED, площадка %s (collateral %s, UP %s)', (tradeStatus, collateral, upBalance, expected) => {
    const applied = fill({ id: 'f1' });
    const comparison = compare(
      input(
        snapshot({ portfolio: portfolio({ available: '88', positions: [{ asset: UP, quantity: '20' }] }), fills: [record(applied, 'APPLIED')] }),
        venue({ collateral, balances: [[UP, upBalance], [DOWN, '0']], fills: [venueFill(applied, tradeStatus)] }),
      ),
    );

    expect(summary(comparison)).toEqual(expected);
  });

  it.each<[AccountFillStatus | 'ABSENT', TradeStatus, string[]]>([
    ['ABSENT', 'MATCHED', ['FILL:f1:DISCOVERED:IN_FLIGHT']],
    ['ABSENT', 'FAILED', []],
    ['CONFIRMED', 'MATCHED', ['FILL:f1:FINALITY_CONFLICT:CONFLICT']],
    ['CONFIRMED', 'FAILED', ['FILL:f1:FINALITY_CONFLICT:CONFLICT']],
    ['REVERTED', 'CONFIRMED', ['FILL:f1:FINALITY_CONFLICT:CONFLICT']],
    ['REVERTED', 'FAILED', []],
  ])('16. локально %s, площадка %s — исполнения сравниваются по двум осям', (localStatus, tradeStatus, expected) => {
    const same = fill({ id: 'f1' });
    const comparison = compare(
      input(
        snapshot({ portfolio: portfolio({ available: '100' }), fills: localStatus === 'ABSENT' ? [] : [record(same, localStatus)] }),
        venue({ collateral: '100', fills: [venueFill(same, tradeStatus)] }),
      ),
    );

    expect(summary(comparison).filter((line) => line.startsWith('FILL'))).toEqual(expected);
  });

  it('исполнение, которого нет в recentFills, расхождением не считается: хвост ограничен', () => {
    const old = fill({ id: 'old', market: MARKET_B, asset: OTHER });
    const comparison = compare(
      input(
        snapshot({ portfolio: portfolio({ available: '88', positions: [{ asset: OTHER, quantity: '20' }] }), fills: [record(old, 'CONFIRMED')] }),
        venue({ collateral: '88' }),
      ),
    );
    expect(comparison.matches).toBe(true);
  });

  it('исполнение площадки на рынке вне scope → отказ входа', () => {
    const outside = fill({ id: 'f-out', market: MARKET_B, asset: OTHER });
    expect(
      rejection(input(snapshot({ portfolio: portfolio({ available: '100' }) }), venue({ collateral: '100', fills: [venueFill(outside, 'CONFIRMED')] }))),
    ).toBe('FILL_OUTSIDE_SCOPE');
  });
});

describe('сделки в полёте', () => {
  /**
   * Пример из задачи: collateral 100, BUY 50 @ 0.60 (резерв 30); 20 шар
   * MATCHED, ещё не MINED. Площадка: collateral 100, остаток 30 → резерв 18.
   * Локально после FILL_APPLIED: total 88.
   */
  function inFlight(venueCollateral: string) {
    const order = { id: 'buy-1', price: '0.6', size: '50', filled: '20' };
    const applied = fill({ id: 'f1', orderId: 'buy-1' });
    return input(
      snapshot({
        portfolio: portfolio({ available: '70', reserved: '18', positions: [{ asset: UP, quantity: '20' }] }),
        orders: [localOrder(order)],
        fills: [record(applied, 'APPLIED')],
      }),
      venue({ collateral: venueCollateral, openOrders: [venueOpenOrder(order)], fills: [venueFill(applied, 'MATCHED')] }),
    );
  }

  it('17. разница 12 pUSD объяснена конкретной MATCHED-сделкой → IN_FLIGHT, не «поднять 88 до 100»', () => {
    const comparison = compare(inFlight('100'));

    expect(summary(comparison)).toEqual(['COLLATERAL_TOTAL:IN_FLIGHT', 'ASSET_QUANTITY:UP:IN_FLIGHT']);
    const [total] = bySubject(comparison, 'COLLATERAL_TOTAL');
    expect(total?.expected.value().toString()).toBe('100');
    expect(total?.observed.value().toString()).toBe('88');
    expect(total?.explainedBy?.inFlight.map(String)).toEqual(['f1']);
    expect(comparison.expected.collateral.reserved.value().toString()).toBe('18');
    expect(comparison.mismatches.some((mismatch) => mismatch.classification === 'CONFIRMED')).toBe(false);
  });

  it('17. комиссия тейкера входит в эффект сделки, но не в резерв: total 87.9, разница 12.1 — объяснена', () => {
    const order = { id: 'buy-1', price: '0.6', size: '50', filled: '20' };
    const taker = fill({ id: 'f1', orderId: 'buy-1', fee: '0.1' });
    const comparison = compare(
      input(
        snapshot({
          portfolio: portfolio({ available: '69.9', reserved: '18', positions: [{ asset: UP, quantity: '20' }] }),
          orders: [localOrder(order)],
          fills: [record(taker, 'APPLIED')],
        }),
        venue({ collateral: '100', openOrders: [venueOpenOrder(order)], fills: [venueFill(taker, 'MATCHED')] }),
      ),
    );

    expect(bySubject(comparison, 'COLLATERAL_TOTAL')[0]).toMatchObject({ classification: 'IN_FLIGHT' });
    expect(bySubject(comparison, 'COLLATERAL_RESERVED')).toEqual([]);
  });

  it('18. разница, которую сделки не объясняют точно (100 → 95), → свежий проход, а не коррекция', () => {
    const comparison = compare(inFlight('95'));

    const [total] = bySubject(comparison, 'COLLATERAL_TOTAL');
    expect(total?.classification).toBe('NEEDS_FRESH_PASS');
    expect(total?.explainedBy).toBeUndefined();
  });

  it('локально применённое исполнение, которого нет в хвосте, может объяснить разницу только как IN_FLIGHT', () => {
    const unseen = fill({ id: 'f-unseen' });
    const comparison = compare(
      input(
        snapshot({ portfolio: portfolio({ available: '88', positions: [{ asset: UP, quantity: '20' }] }), fills: [record(unseen, 'APPLIED')] }),
        venue({ collateral: '100' }),
      ),
    );
    expect(bySubject(comparison, 'COLLATERAL_TOTAL')[0]?.explainedBy?.inFlight.map(String)).toEqual(['f-unseen']);
  });

  it('локально CONFIRMED, площадка MATCHED: разница объяснена этой сделкой, но как CONFLICT, а не IN_FLIGHT', () => {
    const confirmed = fill({ id: 'f1' });
    const comparison = compare(
      input(
        snapshot({ portfolio: portfolio({ available: '88', positions: [{ asset: UP, quantity: '20' }] }), fills: [record(confirmed, 'CONFIRMED')] }),
        venue({ collateral: '100', fills: [venueFill(confirmed, 'MATCHED')] }),
      ),
    );

    expect(summary(comparison)).toEqual(['COLLATERAL_TOTAL:CONFLICT', 'ASSET_QUANTITY:UP:CONFLICT', 'FILL:f1:FINALITY_CONFLICT:CONFLICT']);
    const explanation = bySubject(comparison, 'COLLATERAL_TOTAL')[0]?.explainedBy;
    expect(explanation?.conflicting.map(String)).toEqual(['f1']);
    expect(explanation?.inFlight).toEqual([]);
  });

  /**
   * f-a: CONFIRMED на площадке, локально нет (BUY 10 @ 0.6, −6 pUSD).
   * f-b: локально APPLIED, площадка MATCHED (BUY 20 @ 0.6, −12 pUSD).
   * Локально 88, площадка 94 = 100 − 6: разница +6 = −6 (f-a) + 12 (f-b).
   */
  it('разница из финальной и нефинальной сделок → IN_FLIGHT: сумму не подтвердить, все FillId в объяснении', () => {
    const external = fill({ id: 'f-a', size: '10' });
    const applied = fill({ id: 'f-b' });
    const comparison = compare(
      input(
        snapshot({ portfolio: portfolio({ available: '88', positions: [{ asset: UP, quantity: '20' }] }), fills: [record(applied, 'APPLIED')] }),
        venue({
          collateral: '94',
          balances: [[UP, '10'], [DOWN, '0']],
          fills: [venueFill(external, 'CONFIRMED'), venueFill(applied, 'MATCHED')],
        }),
      ),
    );

    expect(summary(comparison)).toEqual(['COLLATERAL_TOTAL:IN_FLIGHT', 'ASSET_QUANTITY:UP:IN_FLIGHT', 'FILL:f-a:DISCOVERED:CONFIRMED']);
    const explanation = bySubject(comparison, 'COLLATERAL_TOTAL')[0]?.explainedBy;
    expect(explanation?.confirmed.map(String)).toEqual(['f-a']);
    expect(explanation?.inFlight.map(String)).toEqual(['f-b']);
  });
});

describe('детерминизм', () => {
  /** Вход с несколькими заявками, исполнениями и активами. */
  function rich(reverse: boolean): AccountStateMatchInput {
    const orders = [
      { id: 'buy-a', price: '0.6', size: '50', filled: '20' },
      { id: 'buy-b', price: '0.5', size: '40' },
      { id: 'sell-up', side: 'SELL' as const, price: '0.7', size: '5' },
    ];
    const fills = [
      fill({ id: 'f1', orderId: 'buy-a' }),
      fill({ id: 'f2', orderId: 'manual', asset: DOWN, size: '3', price: '0.4' }),
      fill({ id: 'f3', orderId: 'manual', asset: DOWN, size: '1', price: '0.4' }),
    ];
    const order = <T>(values: readonly T[]) => (reverse ? [...values].reverse() : [...values]);
    const value = input(
      snapshot({
        portfolio: portfolio({ available: '50', reserved: '30', positions: [{ asset: UP, quantity: '25', reserved: '5' }] }),
        orders: order([...orders.map(localOrder), localOrder({ id: 'gone-1' }), localOrder({ id: 'gone-2', status: 'PENDING' })]),
        fills: order([record(fills[0]!, 'APPLIED')]),
      }),
      venue({
        collateral: '99',
        balances: order([[UP, '20'], [DOWN, '3']] as const),
        openOrders: order([
          ...orders.map(venueOpenOrder),
          venueOpenOrder({ id: 'ext-1', asset: OTHER, side: 'SELL', size: '2' }),
          venueOpenOrder({ id: 'ext-2', price: '0.3', size: '10' }),
        ]),
        fills: order([venueFill(fills[0]!, 'MATCHED'), venueFill(fills[1]!, 'CONFIRMED'), venueFill(fills[2]!, 'MATCHED')]),
      }),
    );
    return reverse ? { ...value, scope: { marketIds: SCOPE.marketIds, assets: [DOWN, UP] } } : value;
  }

  it('20. повторное сравнение тех же данных даёт тот же результат', () => {
    const value = rich(false);
    expect(compare(value)).toEqual(compare(value));
  });

  it('21. перестановка входных массивов не меняет результат', () => {
    const straight = compare(rich(false));
    const reversed = compare(rich(true));
    expect(reversed).toEqual(straight);
    expect(bySubject(straight, 'ORDER').map((mismatch) => String(mismatch.orderId))).toEqual(['ext-1', 'ext-2', 'gone-1', 'gone-2']);
    expect(straight.ordersToLookUp.map(String)).toEqual(['gone-1', 'gone-2']);
    expect(bySubject(straight, 'FILL').map((mismatch) => `${String(mismatch.fillId)}:${mismatch.classification}`)).toEqual([
      'f2:CONFIRMED',
      'f3:IN_FLIGHT',
    ]);
  });

  it('21. списки объяснения упорядочены по FillId независимо от порядка исполнений во входе', () => {
    const fills = [fill({ id: 'f-b', size: '10', price: '0.5' }), fill({ id: 'f-a', size: '10', price: '0.5' })];
    const build = (ordered: typeof fills) =>
      input(
        snapshot({
          portfolio: portfolio({ available: '90', positions: [{ asset: UP, quantity: '20' }] }),
          fills: ordered.map((value) => record(value, 'APPLIED')),
        }),
        venue({ collateral: '100', fills: ordered.map((value) => venueFill(value, 'MATCHED')) }),
      );

    const straight = compare(build(fills));
    const reversed = compare(build([...fills].reverse()));

    expect(bySubject(straight, 'COLLATERAL_TOTAL')[0]?.explainedBy?.inFlight.map(String)).toEqual(['f-a', 'f-b']);
    expect(reversed).toEqual(straight);
  });

  it('вход не мутируется: замороженные массивы и снимок проходят без ошибок', () => {
    const value = rich(false);
    const frozen: AccountStateMatchInput = Object.freeze({
      ...value,
      local: Object.freeze({ ...value.local, orders: Object.freeze([...value.local.orders]), fills: Object.freeze([...value.local.fills]) }),
      venue: Object.freeze({
        ...value.venue,
        assetBalances: Object.freeze([...value.venue.assetBalances]),
        openOrders: Object.freeze([...value.venue.openOrders]),
        recentFills: Object.freeze([...value.venue.recentFills]),
      }),
      scope: Object.freeze({ marketIds: Object.freeze([...value.scope.marketIds]), assets: Object.freeze([...value.scope.assets]) }),
    });
    expect(compare(frozen)).toEqual(compare(value));
  });
});
