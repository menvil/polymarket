/**
 * Matcher и authoritative-граница портфеля: что исполнение раньше принятой
 * величины объясняет, а что — нет.
 *
 * @remarks
 * Класс факта граница НЕ меняет: подтверждённая площадкой сделка остаётся
 * подтверждённой. Меняется только вопрос «есть ли её эффект в локальной
 * величине» — и ответ даёт сама разница с площадкой, а не статус сделки.
 */
import { describe, expect, it } from '@jest/globals';
import type { Fill } from '@polymarket/fill';
import { asPositionId } from '@polymarket/ids';
import type { Portfolio } from '@polymarket/portfolio';
import {
  matchAccountState,
  type AccountStateMatchInput,
  type AssetQuantityMismatch,
  type CollateralTotalMismatch,
  type FillMismatch,
} from '../src/index.js';
import {
  DOWN,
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
} from './helpers/matcherFixtures.js';
import { at, OBSERVED_FROM } from './helpers/persistence.js';

const holding = (quantity: string, available = '100'): Portfolio => portfolio({ available, positions: [{ asset: UP, quantity }] });
/** Количество UP принято у площадки на 60-й секунде. */
const adoptedUp = (target: Portfolio, quantity: string): Portfolio =>
  must(target.adoptInstrumentQuantity({ asset: UP, quantity: qty(quantity), observedAt: at(60), positionId: asPositionId('p')! }));
/** Collateral принят у площадки на 60-й секунде. */
const adoptedMoney = (target: Portfolio, total: string): Portfolio => must(target.adoptCollateralTotal(money(total), at(60)));
const buy = (id: string, size: string, seconds: number): Fill => fill({ id, size, price: '0.5', at: OBSERVED_FROM + seconds * 1000 });

/** Расхождения по предмету. */
function mismatches(source: AccountStateMatchInput) {
  const all = must(matchAccountState(source)).mismatches;
  return {
    fill: all.find((item): item is FillMismatch => item.subject === 'FILL'),
    money: all.find((item): item is CollateralTotalMismatch => item.subject === 'COLLATERAL_TOTAL'),
    tokens: all.find((item): item is AssetQuantityMismatch => item.subject === 'ASSET_QUANTITY'),
  };
}
const ids = (values: readonly unknown[] | undefined): string[] => (values ?? []).map(String);

describe('отметка границы', () => {
  const late = buy('late', '2', 30);

  it('количество принято позже сделки → INSTRUMENT; только деньги → COLLATERAL; сделка позже → нет отметки', () => {
    const world = (target: Portfolio, traded: Fill): FillMismatch | undefined =>
      mismatches(input(snapshot({ portfolio: target }), venue({ collateral: '100', balances: [[UP, '10'], [DOWN, '0']], fills: [venueFill(traded, 'CONFIRMED')] }))).fill;

    expect(world(adoptedUp(holding('8'), '10'), late)).toMatchObject({ kind: 'DISCOVERED', classification: 'CONFIRMED', precedesBaseline: 'INSTRUMENT' });
    expect(world(adoptedMoney(holding('10'), '100.5'), late)?.precedesBaseline).toBe('COLLATERAL');
    expect(world(adoptedUp(holding('8'), '10'), buy('next', '2', 61))).not.toHaveProperty('precedesBaseline');
    expect(world(holding('10'), late)).not.toHaveProperty('precedesBaseline');
  });

  it('ровно в момент границы — ещё не позже неё', () => {
    const edge = buy('edge', '2', 60);
    const source = input(
      snapshot({ portfolio: adoptedUp(holding('8'), '10') }),
      venue({ collateral: '100', balances: [[UP, '10'], [DOWN, '0']], fills: [venueFill(edge, 'CONFIRMED')] }),
    );
    expect(mismatches(source).fill?.precedesBaseline).toBe('INSTRUMENT');
  });

  it('граница одного инструмента не касается другого', () => {
    const other = fill({ id: 'down', asset: DOWN, size: '2', price: '0.5', at: OBSERVED_FROM });
    const source = input(
      snapshot({ portfolio: adoptedUp(holding('8'), '10') }),
      venue({ collateral: '99', balances: [[UP, '10'], [DOWN, '2']], fills: [venueFill(other, 'CONFIRMED')] }),
    );
    const found = mismatches(source);
    expect(found.fill).not.toHaveProperty('precedesBaseline');
    expect(ids(found.tokens?.explainedBy?.confirmed)).toEqual(['down']);
  });
});

describe('что объясняет сделка раньше границы', () => {
  const late = buy('late', '2', 30);
  const local = snapshot({ portfolio: adoptedUp(holding('8'), '10') });
  const world = (collateral: string, tokens: string, fills = [venueFill(late, 'CONFIRMED')]): AccountStateMatchInput =>
    input(local, venue({ collateral, balances: [[UP, tokens], [DOWN, '0']], fills }));

  it('величины совпали: разницы нет, сделка сама по себе её не создаёт', () => {
    const found = mismatches(world('100', '10'));
    expect(found.money).toBeUndefined();
    expect(found.tokens).toBeUndefined();
    expect(found.fill).toBeDefined();
  });

  it('разница РОВНО равна её эффекту: в принятой величине её не было', () => {
    const found = mismatches(world('99', '12'));
    expect(ids(found.tokens?.explainedBy?.confirmed)).toEqual(['late']);
    expect(ids(found.money?.explainedBy?.confirmed)).toEqual(['late']);
    expect(found.tokens?.classification).toBe('CONFIRMED');
  });

  it('любая другая разница ею не объяснена', () => {
    const found = mismatches(world('100', '13'));
    expect(found.tokens).toMatchObject({ classification: 'NEEDS_FRESH_PASS' });
    expect(found.tokens?.explainedBy).toBeUndefined();
  });

  it('новая сделка объясняет разницу БЕЗ опоздавшей: та уже учтена', () => {
    const next = buy('next', '4', 90);
    const found = mismatches(world('98', '14', [venueFill(late, 'CONFIRMED'), venueFill(next, 'CONFIRMED')]));
    expect(ids(found.tokens?.explainedBy?.confirmed)).toEqual(['next']);
    expect(ids(found.money?.explainedBy?.confirmed)).toEqual(['next']);
  });
});

describe('деньги и токены обязаны говорить о ней одно и то же', () => {
  const late = buy('late', '2', 30);
  const local = snapshot({ portfolio: adoptedUp(holding('8'), '10') });
  const world = (collateral: string, tokens: string, fills = [venueFill(late, 'CONFIRMED')]): AccountStateMatchInput =>
    input(local, venue({ collateral, balances: [[UP, tokens], [DOWN, '0']], fills }));
  const unexplained = { classification: 'NEEDS_FRESH_PASS' };

  it('токены разошлись на неё, деньги нет — количество не объяснено, сделка остаётся расхождением', () => {
    const found = mismatches(world('100', '12'));
    expect(found.tokens).toMatchObject({ ...unexplained, provenance: 'UNKNOWN' });
    expect(found.tokens?.explainedBy).toBeUndefined();
    expect(found.money).toBeUndefined();
    expect(found.fill).toMatchObject({ kind: 'DISCOVERED', classification: 'CONFIRMED', precedesBaseline: 'INSTRUMENT' });
  });

  it('деньги разошлись на неё, токены нет — деньги не объяснены', () => {
    const found = mismatches(world('99', '10'));
    expect(found.money).toMatchObject(unexplained);
    expect(found.tokens).toBeUndefined();
  });

  it('деньги разошлись на что-то другое — токены тоже не объяснены', () => {
    const found = mismatches(world('150', '12'));
    expect(found.money).toMatchObject(unexplained);
    expect(found.tokens).toMatchObject(unexplained);
  });

  it('новая сделка рядом остаётся объяснением и без опровергнутой', () => {
    const next = buy('next', '4', 90);
    // Деньги: только next (−2). Токены: next и ещё 2 неизвестно откуда — не late.
    const found = mismatches(world('98', '16', [venueFill(late, 'CONFIRMED'), venueFill(next, 'CONFIRMED')]));
    expect(ids(found.money?.explainedBy?.confirmed)).toEqual(['next']);
    expect(found.tokens).toMatchObject(unexplained);
  });

  it('опровержение одной тянет за собой ту, что объясняла деньги вместе с ней', () => {
    const down = fill({ id: 'z', asset: DOWN, size: '4', price: '0.5', at: OBSERVED_FROM });
    const both = snapshot({
      portfolio: must(adoptedUp(holding('8'), '10').adoptInstrumentQuantity({ asset: DOWN, quantity: qty('0'), observedAt: at(60), positionId: asPositionId('d')! })),
    });
    // −3 = late (−1) и z (−2), но токенов z нет: сумма перестаёт что-либо доказывать.
    const source = input(both, venue({ collateral: '97', balances: [[UP, '12'], [DOWN, '0']], fills: [venueFill(late, 'CONFIRMED'), venueFill(down, 'CONFIRMED')] }));
    const found = mismatches(source);
    expect(found.money).toMatchObject(unexplained);
    expect(found.tokens).toMatchObject(unexplained);
  });

  it('опровергнутая на прошлом шаге не возвращается: сравнение заканчивается', () => {
    const down = fill({ id: 'z', asset: DOWN, size: '4', price: '0.5', at: OBSERVED_FROM });
    const both = snapshot({
      portfolio: must(adoptedUp(holding('8'), '10').adoptInstrumentQuantity({ asset: DOWN, quantity: qty('0'), observedAt: at(60), positionId: asPositionId('d')! })),
    });
    // Шаг 1: токены говорят о late, деньги нет. Шаг 2: без неё деньги говорят о z, токены нет.
    const source = input(both, venue({ collateral: '98', balances: [[UP, '12'], [DOWN, '0']], fills: [venueFill(late, 'CONFIRMED'), venueFill(down, 'CONFIRMED')] }));
    const found = mismatches(source);
    expect(found.money).toMatchObject(unexplained);
    expect(found.tokens).toMatchObject(unexplained);
  });

  it('актив сделки вне scope: его количество не запрошено, судить не о чем — деньги объяснены ею', () => {
    const source = input(local, venue({ collateral: '99', balances: [[DOWN, '0']], fills: [venueFill(late, 'CONFIRMED')] }), {
      scope: { marketIds: SCOPE.marketIds, assets: [DOWN] },
    });
    expect(ids(mismatches(source).money?.explainedBy?.confirmed)).toEqual(['late']);
  });
});

describe('приняты только деньги', () => {
  it('токены сделки пришли, деньги молчат — не противоречие: они уже внутри принятого', () => {
    const early = buy('early', '2', 30);
    const local = snapshot({ portfolio: adoptedMoney(holding('8'), '200') });
    const found = mismatches(input(local, venue({ collateral: '200', balances: [[UP, '10'], [DOWN, '0']], fills: [venueFill(early, 'CONFIRMED')] })));
    expect(ids(found.tokens?.explainedBy?.confirmed)).toEqual(['early']);
  });

  it('деньги разошлись на неё, а токенов нет — противоречие и здесь', () => {
    const early = buy('early', '2', 30);
    const local = snapshot({ portfolio: adoptedMoney(holding('8'), '200') });
    const found = mismatches(input(local, venue({ collateral: '199', balances: [[UP, '8'], [DOWN, '0']], fills: [venueFill(early, 'CONFIRMED')] })));
    expect(found.money?.explainedBy).toBeUndefined();
  });

  it('актив сделки вне scope, а деньги разошлись на другое: о ней не доказано ничего', () => {
    const early = buy('early', '2', 30);
    const local = snapshot({ portfolio: adoptedMoney(holding('8'), '200') });
    const source = input(local, venue({ collateral: '250', balances: [[DOWN, '0']], fills: [venueFill(early, 'CONFIRMED')] }), {
      scope: { marketIds: SCOPE.marketIds, assets: [DOWN] },
    });
    expect(mismatches(source).fill).toMatchObject({ precedesBaseline: 'COLLATERAL' });
    expect(mismatches(source).fill).not.toHaveProperty('baselineEffect');
  });

  it('разницу количества ранняя сделка объясняет, только если без неё не обойтись', () => {
    const early = buy('early', '2', 30);
    const next = buy('next', '4', 90);
    const local = snapshot({ portfolio: adoptedMoney(holding('8'), '200') });
    const world = (tokens: string): AssetQuantityMismatch | undefined =>
      mismatches(
        input(local, venue({ collateral: '198', balances: [[UP, tokens], [DOWN, '0']], fills: [venueFill(early, 'CONFIRMED'), venueFill(next, 'CONFIRMED')] })),
      ).tokens;

    expect(ids(world('14')?.explainedBy?.confirmed)).toEqual(['early', 'next']);
    // +4 — это ровно next. Куда делись 2 токена early, неизвестно, но next от этого не хуже.
    expect(ids(world('12')?.explainedBy?.confirmed)).toEqual(['next']);
    expect(world('13')?.explainedBy).toBeUndefined();
  });
});

describe('ранних сделок несколько: судьба каждой — своя', () => {
  const local = snapshot({ portfolio: adoptedUp(holding('8'), '10') });
  const two = buy('two', '2', 20);
  const three = buy('three', '3', 30);
  const effects = (source: AccountStateMatchInput): Record<string, string | undefined> =>
    Object.fromEntries(
      must(matchAccountState(source)).mismatches.flatMap((item) => (item.subject === 'FILL' ? [[String(item.fillId), item.baselineEffect]] : [])),
    );
  const world = (collateral: string, tokens: string, fills: readonly Fill[], down = '0'): AccountStateMatchInput =>
    input(local, venue({ collateral, balances: [[UP, tokens], [DOWN, down]], fills: fills.map((item) => venueFill(item, 'CONFIRMED')) }));

  it('одна уже внутри принятой величины, другая — нет: доказана только пропущенная', () => {
    const source = world('98.5', '13', [two, three]);
    expect(effects(source)).toEqual({ two: undefined, three: 'MISSING' });
    const found = mismatches(source);
    expect(ids(found.tokens?.explainedBy?.confirmed)).toEqual(['three']);
    expect(ids(found.money?.explainedBy?.confirmed)).toEqual(['three']);
  });

  it('пропущены обе', () => {
    expect(effects(world('97.5', '15', [two, three]))).toEqual({ two: 'MISSING', three: 'MISSING' });
  });

  it('две одинаковые, пропущена одна: которая — неизвестно, не доказана ни одна', () => {
    const source = world('99', '12', [two, buy('twin', '2', 40)]);
    expect(effects(source)).toEqual({ two: undefined, twin: undefined });
    expect(mismatches(source).tokens?.explainedBy).toBeUndefined();
  });

  describe('покупка и продажа, которые гасят друг друга', () => {
    const one = buy('one', '1', 25);
    const back = fill({ id: 'back', side: 'SELL', size: '1', price: '0.5', at: OBSERVED_FROM + 40_000 });

    it('доказана только сделка, без которой не сходится: пара могла быть уже учтена', () => {
      expect(effects(world('99', '12', [two, one, back]))).toEqual({ two: 'MISSING', one: undefined, back: undefined });
    });

    it('другого объяснения нет — доказаны обе, хоть стороны и разные', () => {
      expect(effects(world('99', '12', [three, back]))).toEqual({ three: 'MISSING', back: 'MISSING' });
    });

    it('одна покупка неотличима от двух других — не доказана ни одна', () => {
      const again = buy('again', '1', 35);
      expect(effects(world('99', '12', [two, one, again]))).toEqual({ two: undefined, one: undefined, again: undefined });
      // Другая цена пары — другие деньги: неоднозначности нет.
      const dear = fill({ id: 'again', size: '1', price: '0.6', at: OBSERVED_FROM + 35_000 });
      expect(effects(world('99', '12', [two, one, dear]))).toEqual({ two: 'MISSING', one: undefined, again: undefined });
    });

    it('те же деньги за другое количество — не то же объяснение', () => {
      const cheap = fill({ id: 'cheap', size: '4', price: '0.25', at: OBSERVED_FROM + 35_000 });
      expect(effects(world('99', '12', [two, cheap]))).toEqual({ two: 'MISSING', cheap: undefined });
    });

    it('актив вне scope: количество не запрошено, и другой набор с теми же деньгами — тоже объяснение', () => {
      const outside = (id: string, size: string, price: string) =>
        fill({ id, asset: OTHER, market: MARKET_B, size, price, at: OBSERVED_FROM + 25_000 });
      const source = input(
        snapshot({ portfolio: must(holding('10').adoptInstrumentQuantity({ asset: OTHER, quantity: qty('0'), observedAt: at(60), positionId: asPositionId('o')! })) }),
        venue({
          collateral: '98',
          balances: [[UP, '10'], [DOWN, '0']],
          fills: [outside('single', '4', '0.5'), outside('half', '2', '0.5'), outside('rest', '4', '0.25')].map((item) => venueFill(item, 'CONFIRMED')),
        }),
        // Сделки рынка запрошены, а баланс его актива — нет.
        { scope: { ...SCOPE, marketIds: [...SCOPE.marketIds, MARKET_B] } },
      );
      expect(effects(source)).toEqual({ single: undefined, half: undefined, rest: undefined });
    });

    it('предел — на один актив: много сделок по разным активам друг другу не мешают', () => {
      const up = Array.from({ length: 7 }, (_unused, index) => buy(`u${index}`, String(2 ** index), 25));
      const down = Array.from({ length: 7 }, (_unused, index) =>
        fill({ id: `d${index}`, asset: DOWN, size: String(2 ** index), price: '0.5', at: OBSERVED_FROM + 25_000 }));
      const local = must(
        adoptedUp(holding('8', '1000'), '10').adoptInstrumentQuantity({ asset: DOWN, quantity: qty('0'), observedAt: at(60), positionId: asPositionId('d')! }),
      );
      // По 127 токенов каждого актива за 0.5.
      const source = input(
        snapshot({ portfolio: local }),
        venue({ collateral: '873', balances: [[UP, '137'], [DOWN, '127']], fills: [...up, ...down].map((item) => venueFill(item, 'CONFIRMED')) }),
      );
      expect(new Set(Object.values(effects(source)))).toEqual(new Set(['MISSING']));
    });

    it('слишком много разных сумм — неоднозначность не исключена, ничего не доказано', () => {
      const many = Array.from({ length: 13 }, (_unused, index) => buy(`m${index}`, String(2 ** index), 25));
      // 2 ** 13 − 1 токенов по 0.5: сходится ровно на всех.
      const source = input(
        snapshot({ portfolio: adoptedUp(holding('8', '10000'), '10') }),
        venue({ collateral: '5904.5', balances: [[UP, '8201'], [DOWN, '0']], fills: many.map((item) => venueFill(item, 'CONFIRMED')) }),
      );
      expect(new Set(Object.values(effects(source)))).toEqual(new Set([undefined]));
    });

    it('количество не принималось: токены всех сделок в портфель не попадали', () => {
      const source = input(
        snapshot({ portfolio: adoptedMoney(holding('8'), '200') }),
        venue({ collateral: '199', balances: [[UP, '10'], [DOWN, '0']], fills: [two, one, back].map((item) => venueFill(item, 'CONFIRMED')) }),
      );
      expect(effects(source)).toEqual({ two: 'MISSING', one: 'MISSING', back: 'MISSING' });
    });
  });

  it('приняты только деньги, подходят две одинаковые сделки — не доказана ни одна', () => {
    const twins = [buy('left', '2', 25), buy('right', '2', 30)];
    const source = input(
      snapshot({ portfolio: adoptedMoney(holding('8'), '200') }),
      venue({ collateral: '199', balances: [[UP, '10'], [DOWN, '0']], fills: twins.map((item) => venueFill(item, 'CONFIRMED')) }),
    );
    expect(effects(source)).toEqual({ left: undefined, right: undefined });
  });

  it('приняты только деньги: купленное и проданное раньше не мешает новой сделке', () => {
    const roundTrip = [buy('b', '10', 10), fill({ id: 's', side: 'SELL', size: '10', price: '0.5', at: OBSERVED_FROM + 20_000 })];
    const next = buy('next', '2', 90);
    const source = input(
      snapshot({ portfolio: adoptedMoney(holding('8'), '200') }),
      venue({ collateral: '199', balances: [[UP, '10'], [DOWN, '0']], fills: [...roundTrip, next].map((item) => venueFill(item, 'CONFIRMED')) }),
    );
    expect(effects(source)).toEqual({ b: undefined, s: undefined, next: undefined });
    expect(ids(mismatches(source).tokens?.explainedBy?.confirmed)).toEqual(['next']);
    expect(ids(mismatches(source).money?.explainedBy?.confirmed)).toEqual(['next']);
  });

  describe('разные активы', () => {
    const down = (id: string, size: string): Fill => fill({ id, asset: DOWN, size, price: '0.5', at: OBSERVED_FROM });
    const moneyOnly = snapshot({ portfolio: adoptedMoney(holding('8'), '200') });

    it('разницу одного сделки объясняют, другого — нет: первый от второго не зависит', () => {
      const fills = [two, three, down('z', '4')].map((item) => venueFill(item, 'CONFIRMED'));
      const source = input(moneyOnly, venue({ collateral: '200', balances: [[UP, '13'], [DOWN, '1']], fills }));
      expect(effects(source)).toEqual({ two: 'MONEY_ABSORBED', three: 'MONEY_ABSORBED', z: undefined });
    });

    it('пропущены сделки двух активов: деньги сходятся только на обеих сразу', () => {
      const target = must(
        adoptedUp(holding('8'), '10').adoptInstrumentQuantity({ asset: DOWN, quantity: qty('0'), observedAt: at(60), positionId: asPositionId('d')! }),
      );
      const fills = [two, down('z', '4')].map((item) => venueFill(item, 'CONFIRMED'));
      const source = input(snapshot({ portfolio: target }), venue({ collateral: '97', balances: [[UP, '12'], [DOWN, '4']], fills }));
      expect(effects(source)).toEqual({ two: 'MISSING', z: 'MISSING' });
    });

    it('сначала — гипотеза, которая сводит и деньги: порядок активов ответа не меняет', () => {
      // DOWN принят по количеству, UP — нет. −1 в деньгах — это z; two уже внутри принятых денег.
      const target = must(
        adoptedMoney(holding('8'), '200').adoptInstrumentQuantity({ asset: DOWN, quantity: qty('0'), observedAt: at(60), positionId: asPositionId('d')! }),
      );
      const fills = [three, down('z', '2')].map((item) => venueFill(item, 'CONFIRMED'));
      const source = input(snapshot({ portfolio: target }), venue({ collateral: '199', balances: [[UP, '11'], [DOWN, '2']], fills }));
      expect(effects(source)).toEqual({ three: 'MONEY_ABSORBED', z: 'MISSING' });
      expect(ids(mismatches(source).money?.explainedBy?.confirmed)).toEqual(['z']);
    });
  });
});

describe('прогресс заявки доказывает, что её сделки в принятой величине не было', () => {
  const own = fill({ id: 'own', orderId: 'o', size: '2', price: '0.5', at: OBSERVED_FROM + 30_000 });
  const world = (
    params: { readonly filled: string; readonly venueFilled: string; readonly canceled?: true; readonly extra?: 'MATCHED' | 'FAILED' },
  ): FillMismatch | undefined => {
    const order = { id: 'o', price: '0.5', size: '10' };
    const canceled = { status: 'CANCELED' as const };
    const extra = fill({ id: 'extra', orderId: 'o', size: '1', price: '0.5' });
    const source = input(
      snapshot({ portfolio: adoptedUp(holding('8'), '10'), orders: [localOrder({ ...order, filled: params.filled, ...(params.canceled ? canceled : {}) })] }),
      // Рядом депозит 50: одни деньги о сделке ничего не говорят.
      venue({
        collateral: '149',
        balances: [[UP, '12'], [DOWN, '0']],
        openOrders: params.canceled ? [] : [venueOpenOrder({ ...order, filled: params.venueFilled })],
        fills: [venueFill(own, 'CONFIRMED'), ...(params.extra === undefined ? [] : [venueFill(extra, params.extra)])],
      }),
      params.canceled ? { resolvedOrders: [venueOrder({ ...order, filled: params.venueFilled, ...canceled })] } : {},
    );
    return must(matchAccountState(source)).mismatches.find((item): item is FillMismatch => item.subject === 'FILL' && String(item.fillId) === 'own');
  };

  it('площадка впереди ровно на неё', () => {
    const proven = { precedesBaseline: 'INSTRUMENT', baselineEffect: 'MISSING' };
    expect(world({ filled: '0', venueFilled: '2' })).toMatchObject(proven);
    // Несостоявшаяся сделка той же заявки прогресса не даёт.
    expect(world({ filled: '0', venueFilled: '2', extra: 'FAILED' })).toMatchObject(proven);
    // А сделка в полёте — даёт: сумма сходится вместе с ней.
    expect(world({ filled: '0', venueFilled: '3', extra: 'MATCHED' })).toMatchObject(proven);
  });

  it.each<[string, Parameters<typeof world>[0]]>([
    ['прогресс совпал: сделка заявкой уже учтена', { filled: '2', venueFilled: '2' }],
    ['впереди на другой размер', { filled: '0', venueFilled: '3' }],
    ['сумма с её же сделкой в полёте больше прогресса', { filled: '0', venueFilled: '2', extra: 'MATCHED' }],
    ['заявка терминальна локально', { filled: '0', venueFilled: '2', canceled: true, extra: 'FAILED' }],
  ])('не доказательство: %s', (_, params) => {
    expect(world(params)).not.toHaveProperty('baselineEffect');
  });
});

describe('сделка, учтённая локально до принятия', () => {
  const old = buy('old', '2', 10);

  it('принятое количество заменило её эффект: FAILED разницу количества не объясняет', () => {
    const local = snapshot({ portfolio: adoptedUp(holding('8'), '7'), fills: [record(old, 'APPLIED')] });
    const found = mismatches(input(local, venue({ collateral: '100', balances: [[UP, '5'], [DOWN, '0']], fills: [venueFill(old, 'FAILED')] })));
    expect(found.fill).toMatchObject({ kind: 'VENUE_FAILED', precedesBaseline: 'INSTRUMENT' });
    expect(found.tokens).toMatchObject({ classification: 'NEEDS_FRESH_PASS' });
  });

  it('приняты только деньги: количество по-прежнему объясняет, деньги — если разница равна возврату', () => {
    const local = snapshot({ portfolio: adoptedMoney(holding('10'), '200'), fills: [record(old, 'APPLIED')] });
    const world = (collateral: string): AccountStateMatchInput =>
      input(local, venue({ collateral, balances: [[UP, '8'], [DOWN, '0']], fills: [venueFill(old, 'FAILED')] }));

    const returned = mismatches(world('201'));
    expect(ids(returned.tokens?.explainedBy?.confirmed)).toEqual(['old']);
    expect(ids(returned.money?.explainedBy?.confirmed)).toEqual(['old']);

    const silent = mismatches(world('200'));
    expect(silent.money).toBeUndefined();
    expect(silent.fill?.precedesBaseline).toBe('COLLATERAL');
  });

  it('подтверждение APPLIED → CONFIRMED границы не касается: эффект не меняется', () => {
    const local = snapshot({ portfolio: adoptedUp(holding('8'), '10'), fills: [record(old, 'APPLIED')] });
    const found = mismatches(input(local, venue({ collateral: '100', balances: [[UP, '10'], [DOWN, '0']], fills: [venueFill(old, 'CONFIRMED')] })));
    expect(found.fill).toMatchObject({ kind: 'VENUE_CONFIRMED', classification: 'CONFIRMED' });
    expect(found.fill).not.toHaveProperty('precedesBaseline');
  });
});
