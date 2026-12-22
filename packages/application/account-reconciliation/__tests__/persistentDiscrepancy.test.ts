/**
 * Правила подтверждения необъяснённой разницы — чистая часть.
 *
 * @remarks
 * Номера в названиях — сценарии спецификации MR #125. Здесь нет ни шины, ни
 * часов: проверяется, ЧТО считается независимым наблюдением той же разницы и
 * какие проходы не свидетельствуют ни о чём.
 */
import { describe, expect, it } from '@jest/globals';
import { asPositionId } from '@polymarket/ids';
import type { Portfolio } from '@polymarket/portfolio';
import {
  accumulateEvidence,
  authoritativeBoundary,
  DEFAULT_PERSISTENT_DISCREPANCY_POLICY as POLICY,
  isDiscrepancyConfirmed,
  NO_DISCREPANCY_EVIDENCE,
  type AccountStateMatchInput,
  type DiscrepancyEvidence,
} from '../src/index.js';
import { checkedPersistencePolicy } from '../src/persistentDiscrepancy.js';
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
  money,
  must,
  portfolio,
  qty,
  record,
  snapshot,
  venue,
  venueFill,
  venueOpenOrder,
  venueOrder,
  ts,
} from './helpers/matcherFixtures.js';
import { walletAccount } from './helpers/fixtures.js';
import { at, OBSERVED_FROM, observe, pass } from './helpers/persistence.js';

/** 100 pUSD локально, 150 у площадки: депозит, о котором никто не сообщил. */
const deposit = (version = 7): AccountStateMatchInput =>
  input(snapshot({ portfolio: portfolio({ available: '100' }), version }), venue({ collateral: '150' }));

/** Сколько наблюдений засчитано первой необъяснённой разнице входа. */
const counted = (evidence: DiscrepancyEvidence, source: AccountStateMatchInput): number =>
  evidence.get(observe(source).candidates[0]?.identity ?? '')?.observations ?? 0;

const isConfirmed = (evidence: DiscrepancyEvidence, source: AccountStateMatchInput): boolean =>
  isDiscrepancyConfirmed(evidence, observe(source).candidates[0]?.identity ?? '', POLICY);

describe('накопление наблюдений', () => {
  it('1–2. одно наблюдение не подтверждает, два независимых — подтверждают', () => {
    const first = pass(NO_DISCREPANCY_EVIDENCE, deposit(), 0);
    expect(counted(first, deposit())).toBe(1);
    expect(isConfirmed(first, deposit())).toBe(false);

    const second = pass(first, deposit(), 120);
    expect(counted(second, deposit())).toBe(2);
    expect(isConfirmed(second, deposit())).toBe(true);
  });

  it('3. слишком раннее наблюдение не засчитывается, но и не сбрасывает; интервал — от КОНЦА прошлого чтения', () => {
    const first = pass(NO_DISCREPANCY_EVIDENCE, deposit(), 0); // чтение 0..1
    const early = pass(first, deposit(), 60); // 59 секунд после конца
    expect(counted(early, deposit())).toBe(1);
    expect(counted(pass(early, deposit(), 61), deposit())).toBe(2);
  });

  it('3. частые проходы не «накапливают» интервал: отсчёт от последнего ЗАСЧИТАННОГО', () => {
    let evidence = pass(NO_DISCREPANCY_EVIDENCE, deposit(), 0);
    for (const second of [10, 20, 30, 40, 50]) evidence = pass(evidence, deposit(), second);
    expect(counted(evidence, deposit())).toBe(1);
    expect(counted(pass(evidence, deposit(), 61), deposit())).toBe(2);
  });

  it('10. повторно поданный результат того же чтения счётчик не увеличивает', () => {
    const window = { startedAt: at(0), completedAt: at(1) };
    const first = accumulateEvidence(NO_DISCREPANCY_EVIDENCE, observe(deposit()), window, POLICY);
    const again = accumulateEvidence(first, observe(deposit()), window, POLICY);
    expect(counted(again, deposit())).toBe(1);
  });

  it('5. исчезнувшая разница забывается: вернувшаяся считается заново', () => {
    const first = pass(NO_DISCREPANCY_EVIDENCE, deposit(), 0);
    const clean = input(snapshot({ portfolio: portfolio({ available: '100' }) }), venue({ collateral: '100' }));
    const gone = pass(first, clean, 120);
    expect(gone.size).toBe(0);
    expect(counted(pass(gone, deposit(), 240), deposit())).toBe(1);
  });

  it('политика, подтверждающая одним проходом или ставящая границу раньше чтения, — дефект конфигурации', () => {
    expect(() => checkedPersistencePolicy({ ...POLICY, minObservations: 1 })).toThrow(RangeError);
    expect(() => checkedPersistencePolicy({ ...POLICY, minObservations: 2.5 })).toThrow(RangeError);
    expect(() => checkedPersistencePolicy({ ...POLICY, minIntervalMs: 0 })).toThrow(RangeError);
    expect(() => checkedPersistencePolicy({ ...POLICY, maxClockSkewMs: -1 })).toThrow(RangeError);
    expect(() => checkedPersistencePolicy({ ...POLICY, maxClockSkewMs: 0.5 })).toThrow(RangeError);
    const loosest = { minObservations: 2, minIntervalMs: 1, maxClockSkewMs: 0 };
    expect(checkedPersistencePolicy(loosest)).toEqual(loosest);
  });

  it('больше наблюдений по политике — позже подтверждение', () => {
    const strict = { ...POLICY, minObservations: 3 };
    const two = pass(pass(NO_DISCREPANCY_EVIDENCE, deposit(), 0, strict), deposit(), 120, strict);
    const identity = observe(deposit()).candidates[0]!.identity;
    expect(isDiscrepancyConfirmed(two, identity, strict)).toBe(false);
    expect(isDiscrepancyConfirmed(pass(two, deposit(), 240, strict), identity, strict)).toBe(true);
  });
});

describe('граница принятой величины', () => {
  it('не раньше конца подтверждающего чтения: всё, что могло войти в ответ, — по эту сторону', () => {
    expect(authoritativeBoundary(at(122), { ...POLICY, maxClockSkewMs: 0 }).equals(at(122))).toBe(true);
  });

  it('сверху — допуск на расхождение часов площадки и наших', () => {
    expect(authoritativeBoundary(at(122), POLICY).equals(at(127))).toBe(true);
    expect(authoritativeBoundary(ts(1_000), { ...POLICY, maxClockSkewMs: 3 }).toNumber()).toBe(1_003);
  });

  it('первое наблюдение помнится, сколько бы их ни засчитали: с него токены уже были', () => {
    let evidence = pass(NO_DISCREPANCY_EVIDENCE, deposit(), 0);
    for (const second of [120, 240]) evidence = pass(evidence, deposit(), second);
    expect([...evidence.values()][0]?.firstObservedAt.equals(at(1))).toBe(true);
  });
});

describe('идентичность разницы', () => {
  const base = input(
    snapshot({ portfolio: portfolio({ available: '100', positions: [{ asset: UP, quantity: '8' }] }) }),
    venue({ collateral: '100', balances: [[UP, '10'], [DOWN, '0']] }),
  );
  const identities = (source: AccountStateMatchInput): string[] => observe(source).candidates.map(({ identity }) => identity);

  it('4. другая величина — у площадки или локально — другая разница', () => {
    const venueMoved = input(base.local, venue({ collateral: '100', balances: [[UP, '11'], [DOWN, '0']] }));
    const localMoved = input(
      snapshot({ portfolio: portfolio({ available: '100', positions: [{ asset: UP, quantity: '9' }] }) }),
      base.venue,
    );
    expect(identities(venueMoved)).not.toEqual(identities(base));
    expect(identities(localMoved)).not.toEqual(identities(base));
    expect(counted(pass(pass(NO_DISCREPANCY_EVIDENCE, base, 0), venueMoved, 120), venueMoved)).toBe(1);
  });

  it('6. другая версия аккаунта — другая разница, даже если величины те же', () => {
    expect(counted(pass(pass(NO_DISCREPANCY_EVIDENCE, deposit(7), 0), deposit(8), 120), deposit(8))).toBe(1);
  });

  it('7. другой scope — другие условия', () => {
    const narrow = { ...deposit(), scope: { marketIds: [MARKET_A], assets: [UP] }, venue: venue({ collateral: '150', balances: [[UP, '0']] }) };
    const markets = { ...deposit(), scope: { ...SCOPE, marketIds: [MARKET_A, MARKET_B] } };
    const relinked = { ...deposit(), scope: { ...SCOPE, assetMarkets: SCOPE.assetMarkets!.map(({ asset }) => ({ asset, marketId: MARKET_B })) } };
    expect(identities(narrow)).not.toEqual(identities(deposit()));
    expect(identities(markets)).not.toEqual(identities(deposit()));
    expect(identities(relinked)).not.toEqual(identities(deposit()));

    // Состав активов — условие сам по себе, а не только через связи с рынками.
    const wider: AccountStateMatchInput = {
      ...base,
      scope: { ...SCOPE, assets: [...SCOPE.assets, OTHER] },
      venue: venue({ collateral: '100', balances: [[UP, '10'], [DOWN, '0'], [OTHER, '0']] }),
    };
    expect(identities(wider)).toHaveLength(1);
    expect(identities(wider)).not.toEqual(identities(base));
  });

  it('новый факт рядом — другие условия: новая заявка и новая сделка', () => {
    const order = localOrder({ id: 'o', price: '0.5', size: '10' });
    const facts = (extra: Parameters<typeof venue>[0], orders: readonly ReturnType<typeof localOrder>[]): AccountStateMatchInput =>
      input(snapshot({ portfolio: portfolio({ available: '95', reserved: '5' }), orders }), venue(extra));
    const quiet = facts({ collateral: '150', openOrders: [venueOpenOrder({ id: 'o', price: '0.5', size: '10' })] }, [order]);
    const known = fill({ id: 'f', size: '1' });
    const traded: AccountStateMatchInput = {
      ...quiet,
      local: { ...quiet.local, fills: [record(known, 'CONFIRMED')] },
      venue: { ...quiet.venue, recentFills: [venueFill(known, 'CONFIRMED')] },
    };
    expect(identities(traded)).toHaveLength(1);
    expect(identities(traded)).not.toEqual(identities(quiet));
  });

  it('площадка называет ту же сделку с другими фактами — другие условия', () => {
    const world = (facts: Partial<Parameters<typeof fill>[0]>): AccountStateMatchInput => {
      const local = must(base.local.portfolio.adoptInstrumentQuantity({ asset: UP, quantity: qty('10'), observedAt: at(60), positionId: asPositionId('p')! }));
      const early = fill({ id: 'f', size: '1', price: '0.5', at: OBSERVED_FROM, ...facts });
      return input(snapshot({ portfolio: local }), venue({ collateral: '150', balances: [[UP, '10'], [DOWN, '0']], fills: [venueFill(early, 'CONFIRMED')] }));
    };
    const same = identities(world({}));
    expect(same).toHaveLength(1);
    expect(identities(world({}))).toEqual(same);
    for (const facts of [
      { price: '0.6' },
      { size: '2' },
      { fee: '0.01' },
      { side: 'SELL' as const },
      { asset: DOWN },
      { at: OBSERVED_FROM + 1 },
      { orderId: 'another-order' },
    ]) {
      expect(identities(world(facts))).not.toEqual(same);
    }
  });

  it('…или с другим статусом: не состоялась и подтверждена — не одно и то же', () => {
    const early = fill({ id: 'f', size: '1', price: '0.5', at: OBSERVED_FROM });
    const adopted = must(base.local.portfolio.adoptInstrumentQuantity({ asset: UP, quantity: qty('10'), observedAt: at(60), positionId: asPositionId('p')! }));
    const world = (status: 'CONFIRMED' | 'FAILED'): AccountStateMatchInput =>
      input(snapshot({ portfolio: adopted }), venue({ collateral: '150', balances: [[UP, '10'], [DOWN, '0']], fills: [venueFill(early, status)] }));
    expect(identities(world('FAILED'))).toHaveLength(1);
    expect(identities(world('FAILED'))).not.toEqual(identities(world('CONFIRMED')));
  });

  it('…в том числе с другим рынком', () => {
    const world = (market: typeof MARKET_A): AccountStateMatchInput => {
      const known = fill({ id: 'f', size: '1', market });
      const local = snapshot({ portfolio: portfolio({ available: '100' }), fills: [record(known, 'CONFIRMED')] });
      return {
        ...input(local, venue({ collateral: '150', fills: [venueFill(known, 'CONFIRMED')] })),
        scope: { marketIds: [MARKET_A, MARKET_B], assets: SCOPE.assets },
      };
    };
    expect(identities(world(MARKET_A))).toHaveLength(1);
    expect(identities(world(MARKET_A))).not.toEqual(identities(world(MARKET_B)));
  });

  it('у открытой заявки другое время создания — это другая заявка', () => {
    const world = (createdAt: number): AccountStateMatchInput => ({
      ...deposit(),
      venue: venue({ collateral: '150', openOrders: [venueOpenOrder({ id: 'x', price: '0.5', size: '10', createdAtMs: createdAt })] }),
    });
    expect(identities(world(1_000))).toEqual(identities(world(1_000)));
    expect(identities(world(1_000))).not.toEqual(identities(world(2_000)));
  });

  it('внешняя заявка площадки и другой ответ getOrderState — другие условия', () => {
    const quiet = deposit();
    const external: AccountStateMatchInput = {
      ...quiet,
      venue: { ...quiet.venue, openOrders: [venueOpenOrder({ id: 'x', price: '0.5', size: '10' })] },
    };
    expect(identities(external)).toHaveLength(1);
    expect(identities(external)).not.toEqual(identities(quiet));

    const order = { id: 'o', price: '0.5', size: '10' };
    const answered = (status: 'CANCELED' | 'EXPIRED'): AccountStateMatchInput =>
      input(snapshot({ portfolio: portfolio({ available: '95', reserved: '5' }), orders: [localOrder(order)] }), venue({ collateral: '150' }), {
        resolvedOrders: [venueOrder({ ...order, status })],
      });
    expect(identities(answered('CANCELED'))).not.toEqual(identities(answered('EXPIRED')));
  });

  it('границы между идентификаторами однозначны: «a»+«bc» — не «ab»+«c»', () => {
    const over = (...marketIds: string[]): AccountStateMatchInput => ({
      ...deposit(),
      scope: { marketIds: marketIds as never, assets: SCOPE.assets },
    });
    expect(identities(over('a', 'bc'))).not.toEqual(identities(over('ab', 'c')));
  });

  it('11. перестановка массивов входа идентичность не меняет', () => {
    const orders = [localOrder({ id: 'a', price: '0.5', size: '10' }), localOrder({ id: 'b', price: '0.5', size: '10' })];
    const f = fill({ id: 'f', size: '1' });
    const g = fill({ id: 'g', size: '2' });
    const direct = input(
      snapshot({ portfolio: portfolio({ available: '90', reserved: '10' }), orders, fills: [record(f, 'CONFIRMED'), record(g, 'CONFIRMED')] }),
      venue({
        collateral: '150',
        balances: [[UP, '3'], [DOWN, '4']],
        openOrders: [venueOpenOrder({ id: 'a', price: '0.5', size: '10' }), venueOpenOrder({ id: 'b', price: '0.5', size: '10' })],
        fills: [venueFill(f, 'CONFIRMED'), venueFill(g, 'CONFIRMED')],
      }),
    );
    const shuffled: AccountStateMatchInput = {
      ...direct,
      local: { ...direct.local, orders: [...direct.local.orders].reverse(), fills: [...direct.local.fills].reverse() },
      scope: { ...direct.scope, assets: [...direct.scope.assets].reverse(), assetMarkets: [...direct.scope.assetMarkets!].reverse() },
      venue: {
        ...direct.venue,
        assetBalances: [...direct.venue.assetBalances].reverse(),
        openOrders: [...direct.venue.openOrders].reverse(),
        recentFills: [...direct.venue.recentFills].reverse(),
      },
    };
    expect(identities(direct)).toHaveLength(3); // collateral, UP, DOWN
    expect(identities(shuffled)).toEqual(identities(direct));
  });

  it('12. свидетельство одного аккаунта или площадки другому не подходит', () => {
    const evidence = pass(NO_DISCREPANCY_EVIDENCE, deposit(), 0);
    const [candidate] = observe(deposit()).candidates;
    const stranger = observe({ ...deposit(), local: { ...deposit().local, accountId: walletAccount('0xabcdefabcdefabcdefabcdefabcdefabcdefabcd') } });
    expect(stranger.candidates[0]?.identity).not.toBe(candidate?.identity);
    const comparison = observe({ ...deposit(), local: { ...deposit().local, venueId: 'KALSHI' as never } } as AccountStateMatchInput);
    expect(comparison.candidates[0]?.identity).not.toBe(candidate?.identity);
    expect(evidence.has(comparison.candidates[0]?.identity ?? '')).toBe(false);
  });

  it('разница двух активов — две разные разницы', () => {
    const both = input(snapshot({ portfolio: portfolio({ available: '100' }) }), venue({ collateral: '100', balances: [[UP, '5'], [DOWN, '5']] }));
    expect(new Set(identities(both)).size).toBe(2);
  });
});

describe('4.4. повторение ничего не доказывает рядом с тем, что само объясняет разницу', () => {
  /** Любой проход с причиной прерывает последовательность. */
  function expectBlocked(source: AccountStateMatchInput, reason: string): void {
    const { candidates, blocker } = observe(source);
    expect(candidates.length).toBeGreaterThan(0);
    expect(blocker?.reason).toBe(reason);
    expect(pass(pass(NO_DISCREPANCY_EVIDENCE, deposit(), 0), source, 120).size).toBe(0);
    let evidence: DiscrepancyEvidence = NO_DISCREPANCY_EVIDENCE;
    for (const second of [0, 120, 240, 360]) evidence = pass(evidence, source, second);
    expect(evidence.size).toBe(0);
  }

  const known = fill({ id: 'f', size: '10', price: '0.5' });

  it.each(['MATCHED', 'MINED', 'RETRYING'] as const)('13. сделка %s: баланс ещё изменится', (status) => {
    expectBlocked(input(snapshot({ portfolio: portfolio({ available: '100' }) }), venue({ collateral: '150', fills: [venueFill(known, status)] })), 'FILL_IN_FLIGHT');
  });

  it('13. и тогда, когда расхождения по самой сделке нет: локально она уже учтена', () => {
    const local = snapshot({ portfolio: portfolio({ available: '95', positions: [{ asset: UP, quantity: '10' }] }), fills: [record(known, 'APPLIED')] });
    expectBlocked(input(local, venue({ collateral: '150', balances: [[UP, '10'], [DOWN, '0']], fills: [venueFill(known, 'MINED')] })), 'FILL_IN_FLIGHT');
  });

  it('13. сделка учтена локально, а хвост площадки её не показывает: токены ждут её, деньги рядом не подтвердить', () => {
    // Токены: 10 локально, 0 у площадки — ровно эта сделка. Деньги — что-то ещё.
    const local = snapshot({ portfolio: portfolio({ available: '95', positions: [{ asset: UP, quantity: '10' }] }), fills: [record(known, 'APPLIED')] });
    expectBlocked(input(local, venue({ collateral: '150' })), 'FILL_IN_FLIGHT');
  });

  describe('13. сделка учтена локально, её рынок вне scope, площадка о ней молчит', () => {
    const sold = fill({ id: 'sold', side: 'SELL', size: '10', price: '0.9', asset: OTHER, market: MARKET_B });
    const after = (status: 'APPLIED' | 'CONFIRMED' | 'REVERTED') => snapshot({ portfolio: portfolio({ available: '109' }), fills: [record(sold, status)] });

    it('деньги не подтверждаются: выручка у нас учтена, у площадки — неизвестно', () => {
      // 100 + 50 (депозит): выручки 9 в числе площадки нет.
      const source = input(after('APPLIED'), venue({ collateral: '150' }));
      expectBlocked(source, 'FILL_IN_FLIGHT');
      expect(observe(source).blocker?.detail).toContain('fill sold is applied locally but the venue did not report it');
    });

    it('финальная или отменённая сделка не мешает', () => {
      expect(observe(input(after('CONFIRMED'), venue({ collateral: '150' }))).blocker).toBeUndefined();
      expect(observe(input(after('REVERTED'), venue({ collateral: '150' }))).blocker).toBeUndefined();
    });

    it('сделка, количество инструмента которой приняли позже, не мешает: её запись может остаться APPLIED навсегда', () => {
      const adopted = (seconds: number) =>
        must(portfolio({ available: '109' }).adoptInstrumentQuantity({ asset: OTHER, quantity: qty('0'), observedAt: at(seconds), positionId: asPositionId('p')! }));
      const settled = fill({ id: 'sold', side: 'SELL', size: '10', price: '0.9', asset: OTHER, market: MARKET_B, at: OBSERVED_FROM + 10_000 });
      const world = (local: Portfolio) => input(snapshot({ portfolio: local, fills: [record(settled, 'APPLIED')] }), venue({ collateral: '150' }));
      expect(observe(world(adopted(60))).blocker).toBeUndefined();
      expectBlocked(world(adopted(5)), 'FILL_IN_FLIGHT');
      // Принятые деньги о токенах не говорят: такая сделка ещё может быть в пути.
      expectBlocked(world(must(portfolio({ available: '100' }).adoptCollateralTotal(money('109'), at(60)))), 'FILL_IN_FLIGHT');
    });

    it('количеству другого актива она не помеха, своему — помеха', () => {
      const tokens = venue({ collateral: '109', balances: [[UP, '3'], [DOWN, '0']] });
      expect(observe(input(after('APPLIED'), tokens)).blocker).toBeUndefined();
      const own = snapshot({ portfolio: portfolio({ available: '100', positions: [{ asset: UP, quantity: '10' }] }), fills: [record(known, 'APPLIED')] });
      expectBlocked(input(own, venue({ collateral: '100', balances: [[UP, '3'], [DOWN, '0']] })), 'FILL_IN_FLIGHT');
    });
  });

  describe('сделки рынка не запрошены: разница может быть обычной сделкой', () => {
    const local = snapshot({ portfolio: portfolio({ available: '100' }) });
    const upLink = { asset: UP, marketId: MARKET_A };
    const scoped = (scope: AccountStateMatchInput['scope'], state: Parameters<typeof venue>[0]): AccountStateMatchInput =>
      input(local, venue(state), { scope });
    const tokens = { collateral: '100', balances: [[UP, '10'], [DOWN, '0']] as [typeof UP, string][] };

    it.each([
      ['связь актива с рынком не названа', { marketIds: [MARKET_A], assets: [UP, DOWN] }],
      ['рынок назван, но не запрошен', { marketIds: [], assets: [UP, DOWN], assetMarkets: [upLink] }],
      ['запрошен другой рынок', { marketIds: [MARKET_B], assets: [UP, DOWN], assetMarkets: [upLink] }],
    ])('%s', (_, scope) => {
      expectBlocked(scoped(scope, tokens), 'ASSET_MARKET_NOT_QUERIED');
      expect(observe(scoped(scope, tokens)).blocker?.detail).toContain('were not requested');
    });

    it('чужой незапрошенный рынок мешает деньгам, но не количеству', () => {
      const partial = { marketIds: [MARKET_A], assets: [UP, DOWN], assetMarkets: [upLink] };
      expect(observe(scoped(partial, tokens)).blocker).toBeUndefined();
      expectBlocked(scoped(partial, { collateral: '150' }), 'ASSET_MARKET_NOT_QUERIED');
    });
  });

  it('15. отменённая заявка с несостоявшейся сделкой: расхождения заявки нет, но её состояние площадка не доказала', () => {
    const order = { id: 'o', price: '0.5', size: '10', filled: '4', status: 'CANCELED' as const };
    const partial = fill({ id: 'o-fill', orderId: 'o', size: '4', price: '0.5' });
    const local = snapshot({
      portfolio: portfolio({ available: '98', positions: [{ asset: UP, quantity: '4' }] }),
      orders: [localOrder(order)],
      fills: [record(partial, 'APPLIED')],
    });
    expectBlocked(input(local, venue({ collateral: '150', balances: [[UP, '4'], [DOWN, '0']], fills: [venueFill(partial, 'FAILED')] })), 'ORDER_STATE_UNKNOWN');
  });

  it('49. живая SELL на активе вне scope: чьи сделки изменили деньги, не видно', () => {
    const local = snapshot({ portfolio: portfolio({ available: '100' }) });
    expectBlocked(input(local, venue({ collateral: '150', openOrders: [venueOpenOrder({ id: 's', side: 'SELL', asset: OTHER, price: '0.9', size: '5' })] })), 'ASSET_OUT_OF_SCOPE');
  });

  it('14. противоречие фактов и противоречие финальности', () => {
    const local = (status: 'APPLIED' | 'REVERTED') => snapshot({ portfolio: portfolio({ available: '100' }), fills: [record(known, status)] });
    const other = fill({ id: 'f', size: '10', price: '0.6' });
    expectBlocked(input(local('APPLIED'), venue({ collateral: '150', fills: [venueFill(other, 'CONFIRMED')] })), 'FILL_CONFLICT');
    expectBlocked(input(local('REVERTED'), venue({ collateral: '150', fills: [venueFill(known, 'CONFIRMED')] })), 'FILL_CONFLICT');
  });

  it('14. резерв, который не выразить в единицах collateral (UNDETERMINED)', () => {
    const order = { id: 'o', price: '0.333', size: '10.00001' };
    const local = snapshot({ portfolio: portfolio({ available: '96.66999667', reserved: '3.33000333' }), orders: [localOrder(order)] });
    expectBlocked(input(local, venue({ collateral: '150', openOrders: [venueOpenOrder(order)] })), 'RESERVE_NOT_CONFIRMED');
  });

  it('15. заявка без ответа площадки отменённой не считается, сколько ни повторяй', () => {
    const local = snapshot({ portfolio: portfolio({ available: '95', reserved: '5' }), orders: [localOrder({ id: 'o', price: '0.5', size: '10' })] });
    expectBlocked(input(local, venue({ collateral: '150' })), 'ORDER_STATE_UNKNOWN');
  });

  it('поздний ответ getOrderState объясняет заявку, но резерв не подтверждает', () => {
    const order = { id: 'o', price: '0.5', size: '10' };
    const local = snapshot({ portfolio: portfolio({ available: '95', reserved: '5' }), orders: [localOrder(order)] });
    expectBlocked(
      input(local, venue({ collateral: '150' }), { resolvedOrders: [venueOrder({ ...order, status: 'CANCELED' })] }),
      'RESERVE_NOT_CONFIRMED',
    );
  });

  it('резерв больше денег площадки', () => {
    const order = { id: 'o', price: '0.5', size: '100' };
    const local = snapshot({ portfolio: portfolio({ available: '50', reserved: '50' }), orders: [localOrder(order)] });
    expectBlocked(input(local, venue({ collateral: '30', openOrders: [venueOpenOrder(order)] })), 'RESERVE_NOT_CONFIRMED');
  });

  it('конфликт идентичности заявки', () => {
    const local = snapshot({ portfolio: portfolio({ available: '95', reserved: '5' }), orders: [localOrder({ id: 'o', price: '0.5', size: '10' })] });
    expectBlocked(input(local, venue({ collateral: '150', openOrders: [venueOpenOrder({ id: 'o', price: '0.6', size: '10' })] })), 'ORDER_CONFLICT');
  });

  it('49. позиция вне scope: её сделки в этом проходе не видны, а деньги они меняют', () => {
    const local = snapshot({ portfolio: portfolio({ available: '100', positions: [{ asset: OTHER, quantity: '5' }] }) });
    expectBlocked(input(local, venue({ collateral: '150' })), 'ASSET_OUT_OF_SCOPE');
  });

  it('…но количество актива В scope позиция вне scope не заслоняет', () => {
    const local = snapshot({ portfolio: portfolio({ available: '100', positions: [{ asset: OTHER, quantity: '5' }] }) });
    expect(observe(input(local, venue({ collateral: '100', balances: [[UP, '3'], [DOWN, '0']] }))).blocker).toBeUndefined();
  });
});
