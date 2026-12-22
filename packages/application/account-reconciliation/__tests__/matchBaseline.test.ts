/**
 * Matcher и authoritative-граница портфеля: что исполнение раньше принятой
 * величины объясняет, а что — нет.
 *
 * @remarks
 * Класс факта граница НЕ меняет: подтверждённая площадкой сделка остаётся
 * подтверждённой. Меняется только вопрос «есть ли её эффект в локальной
 * величине» — и ответа на него не даёт ни статус сделки, ни совпадение разницы с
 * её эффектом: нужен факт, который от этой разницы не зависит.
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

  it('разница РОВНО равна её эффекту — это совпадение чисел, а не доказательство', () => {
    // Сделки в принятом не было — или была, а потом пришли 2 токена и ушла 1:
    // площадка в обоих случаях показывает 12 и 99.
    const found = mismatches(world('99', '12'));
    expect(found.tokens).toMatchObject({ classification: 'NEEDS_FRESH_PASS', provenance: 'UNKNOWN' });
    expect(found.tokens?.explainedBy).toBeUndefined();
    expect(found.money).toMatchObject({ classification: 'NEEDS_FRESH_PASS' });
    expect(found.money?.explainedBy).toBeUndefined();
    expect(found.fill).toMatchObject({ kind: 'DISCOVERED', classification: 'CONFIRMED', precedesBaseline: 'INSTRUMENT' });
    expect(found.fill).not.toHaveProperty('baselineEffect');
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

describe('количество актива принято: никакое совпадение сумм сделку не доказывает', () => {
  const local = snapshot({ portfolio: adoptedUp(holding('8'), '10') });
  const one = buy('one', '1', 25);
  const two = buy('two', '2', 20);
  const back = fill({ id: 'back', side: 'SELL', size: '1', price: '0.5', at: OBSERVED_FROM + 40_000 });
  const world = (collateral: string, tokens: string, fills: readonly Fill[]): AccountStateMatchInput =>
    input(local, venue({ collateral, balances: [[UP, tokens], [DOWN, '0']], fills: fills.map((item) => venueFill(item, 'CONFIRMED')) }));

  it.each<[string, AccountStateMatchInput]>([
    ['сошлись токены, деньги нет', world('100', '12', [two])],
    ['сошлись деньги, токены нет', world('99', '10', [two])],
    ['сошлась одна из двух', world('99', '12', [two, one])],
    ['сошлись обе', world('98.5', '13', [two, one])],
    ['сошлась и одна, и все три: пара гасит себя', world('99', '12', [two, one, back])],
  ])('%s', (_, source) => {
    const comparison = must(matchAccountState(source));
    for (const item of comparison.mismatches) {
      if (item.subject === 'FILL') expect(item).not.toHaveProperty('baselineEffect');
      else expect(item).toMatchObject({ classification: 'NEEDS_FRESH_PASS' });
    }
    expect(comparison.matches).toBe(false);
  });

  it('обычная сделка рядом остаётся объяснением', () => {
    const next = buy('next', '4', 90);
    // Деньги: только next (−2). Токены: next и ещё 2 неизвестно откуда — не two.
    const found = mismatches(world('98', '16', [two, next]));
    expect(ids(found.money?.explainedBy?.confirmed)).toEqual(['next']);
    expect(found.tokens).toMatchObject({ classification: 'NEEDS_FRESH_PASS' });
  });

  it('актив сделки вне scope: количество его принято раньше, и одни деньги о ней тоже не говорят', () => {
    const source = input(local, venue({ collateral: '99', balances: [[DOWN, '0']], fills: [venueFill(two, 'CONFIRMED')] }), {
      scope: { marketIds: SCOPE.marketIds, assets: [DOWN] },
    });
    expect(mismatches(source).money).toMatchObject({ classification: 'NEEDS_FRESH_PASS' });
    expect(mismatches(source).money?.explainedBy).toBeUndefined();
  });
});

describe('приняты только деньги: количество актива — всё ещё сумма известных операций', () => {
  it('токены и деньги разошлись ровно на сделку: её не было ни там, ни там', () => {
    const early = buy('early', '2', 30);
    const local = snapshot({ portfolio: adoptedMoney(holding('8'), '200') });
    const found = mismatches(input(local, venue({ collateral: '199', balances: [[UP, '10'], [DOWN, '0']], fills: [venueFill(early, 'CONFIRMED')] })));
    expect(found.fill).toMatchObject({ precedesBaseline: 'COLLATERAL', baselineEffect: 'MISSING' });
    expect(ids(found.tokens?.explainedBy?.confirmed)).toEqual(['early']);
    expect(ids(found.money?.explainedBy?.confirmed)).toEqual(['early']);
  });

  it('актив сделки вне scope: количество не запрошено, деньги разошлись ровно на неё — объяснены ею', () => {
    const early = buy('early', '2', 30);
    const local = snapshot({ portfolio: adoptedMoney(holding('8'), '200') });
    const source = input(local, venue({ collateral: '199', balances: [[DOWN, '0']], fills: [venueFill(early, 'CONFIRMED')] }), {
      scope: { marketIds: SCOPE.marketIds, assets: [DOWN] },
    });
    expect(ids(mismatches(source).money?.explainedBy?.confirmed)).toEqual(['early']);
  });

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

describe('приняты только деньги, а сделок несколько: сделки актива проверяются вместе', () => {
  const local = snapshot({ portfolio: adoptedMoney(holding('8'), '200') });
  const two = buy('two', '2', 20);
  const three = buy('three', '3', 30);
  const down = (id: string, size: string): Fill => fill({ id, asset: DOWN, size, price: '0.5', at: OBSERVED_FROM });
  const effects = (source: AccountStateMatchInput): Record<string, string | undefined> =>
    Object.fromEntries(
      must(matchAccountState(source)).mismatches.flatMap((item) => (item.subject === 'FILL' ? [[String(item.fillId), item.baselineEffect]] : [])),
    );
  const world = (collateral: string, tokens: string, fills: readonly Fill[], downs = '0'): AccountStateMatchInput =>
    input(local, venue({ collateral, balances: [[UP, tokens], [DOWN, downs]], fills: fills.map((item) => venueFill(item, 'CONFIRMED')) }));

  it('количество сошлось на всех — доказаны все, даже если пара гасит сама себя', () => {
    const pair = [buy('one', '1', 25), fill({ id: 'back', side: 'SELL', size: '1', price: '0.5', at: OBSERVED_FROM + 40_000 })];
    expect(effects(world('199', '10', [two, ...pair]))).toEqual({ two: 'MISSING', one: 'MISSING', back: 'MISSING' });
  });

  it('количество сошлось лишь на одной из них — это случайность: не доказана ни одна', () => {
    expect(effects(world('199', '10', [two, three]))).toEqual({ two: undefined, three: undefined });
    expect(effects(world('199', '10', [two, buy('twin', '2', 30)]))).toEqual({ two: undefined, twin: undefined });
  });

  it('купленное и проданное раньше не мешает новой сделке', () => {
    const roundTrip = [buy('b', '10', 10), fill({ id: 's', side: 'SELL', size: '10', price: '0.5', at: OBSERVED_FROM + 20_000 })];
    const source = world('199', '10', [...roundTrip, buy('next', '2', 90)]);
    expect(effects(source)).toEqual({ b: undefined, s: undefined, next: undefined });
    expect(ids(mismatches(source).tokens?.explainedBy?.confirmed)).toEqual(['next']);
    expect(ids(mismatches(source).money?.explainedBy?.confirmed)).toEqual(['next']);
  });

  it('разницу одного актива сделки объясняют, другого — нет: первый от второго не зависит', () => {
    expect(effects(world('200', '13', [two, three, down('z', '4')], '1'))).toEqual({
      two: 'MONEY_ABSORBED',
      three: 'MONEY_ABSORBED',
      z: undefined,
    });
  });

  it('пропущены сделки двух активов: деньги сходятся, когда разобраны оба', () => {
    expect(effects(world('197', '10', [two, down('z', '4')], '4'))).toEqual({ two: 'MISSING', z: 'MISSING' });
  });

  it('сначала — актив, сделки которого сводят и деньги: порядок активов ответа не меняет', () => {
    // −1 в деньгах — это z; деньги three уже внутри принятых.
    const source = world('199', '11', [three, down('z', '2')], '2');
    expect(effects(source)).toEqual({ three: 'MONEY_ABSORBED', z: 'MISSING' });
    expect(ids(mismatches(source).money?.explainedBy?.confirmed)).toEqual(['z']);
  });

  it('деньги разошлись ещё и на своё: сделку доказывают токены, а деньги остаются необъяснёнными', () => {
    const source = world('250', '10', [two]);
    expect(effects(source)).toEqual({ two: 'MISSING' });
    expect(mismatches(source).money).toMatchObject({ classification: 'NEEDS_FRESH_PASS' });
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
