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
import { DOWN, UP, fill, input, money, must, portfolio, qty, record, snapshot, venue, venueFill } from './helpers/matcherFixtures.js';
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

describe('приняты только деньги', () => {
  it('о токенах граница молчит: ранняя сделка обязана быть в разнице количества, «уже учтена» — не ответ', () => {
    const early = buy('early', '2', 30);
    const next = buy('next', '4', 90);
    const local = snapshot({ portfolio: adoptedMoney(holding('8'), '200') });
    const world = (tokens: string): AssetQuantityMismatch | undefined =>
      mismatches(
        input(local, venue({ collateral: '198', balances: [[UP, tokens], [DOWN, '0']], fills: [venueFill(early, 'CONFIRMED'), venueFill(next, 'CONFIRMED')] })),
      ).tokens;

    expect(ids(world('14')?.explainedBy?.confirmed)).toEqual(['early', 'next']);
    // +4 — это только next; куда делись 2 токена early, неизвестно.
    expect(world('12')?.explainedBy).toBeUndefined();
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
