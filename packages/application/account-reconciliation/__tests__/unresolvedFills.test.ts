/**
 * Неразобранные исполнения: что в списке остаётся, что из него уходит.
 *
 * @remarks
 * Правило одно: уйти из списка сделка может, только когда локальный учёт с ней
 * согласован. Молчание площадки согласием не является.
 */
import { describe, expect, it } from '@jest/globals';
import type { AccountFillRecord } from '@polymarket/account-state';
import type { Fill, TradeStatus } from '@polymarket/fill';
import type { UnresolvedFill } from '../src/index.js';
import { observeFills, unsettledFills } from '../src/unresolvedFills.js';
import { fill, record, venueFill } from './helpers/matcherFixtures.js';

const known = (item: Fill, tradeStatus: TradeStatus = 'CONFIRMED', reportedByLastPass = true): UnresolvedFill => ({
  fill: item,
  tradeStatus,
  reportedByLastPass,
});
const ids = (items: readonly UnresolvedFill[]): string[] => items.map(({ fill: { id } }) => String(id));
const nothing = (): undefined => undefined;

describe('наблюдение: прежние сделки и ответ площадки', () => {
  it('сделка из ответа — свежие факт и статус; остальные остаются с последним известным', () => {
    const first = fill({ id: 'a', size: '1' });
    const fresh = fill({ id: 'a', size: '2' });
    const silent = fill({ id: 'b', size: '1' });
    const seen = observeFills([known(first, 'MATCHED'), known(silent, 'MINED')], [venueFill(fresh, 'CONFIRMED')]);
    expect(seen).toEqual([known(fresh, 'CONFIRMED', true), known(silent, 'MINED', false)]);
  });

  it('снова показанная сделка перестаёт быть молчащей', () => {
    const item = fill({ id: 'a', size: '1' });
    expect(observeFills([known(item, 'CONFIRMED', false)], [venueFill(item, 'CONFIRMED')])).toEqual([known(item)]);
  });
});

describe('вывод: разобрана ли сделка', () => {
  const item = fill({ id: 'a', size: '1' });
  const settled = (local: AccountFillRecord | undefined, status: TradeStatus): boolean =>
    unsettledFills([known(item, status)], () => local).length === 0;

  it.each<[string, AccountFillRecord | undefined, TradeStatus, boolean]>([
    ['не применена, площадка подтвердила', undefined, 'CONFIRMED', false],
    ['не применена, ещё в полёте', undefined, 'MATCHED', false],
    ['не применена, не состоялась', undefined, 'FAILED', true],
    ['применена, площадка подтвердила', record(item, 'APPLIED'), 'CONFIRMED', true],
    ['применена, ещё в полёте', record(item, 'APPLIED'), 'MINED', true],
    ['применена, не состоялась', record(item, 'APPLIED'), 'FAILED', false],
    ['подтверждена с обеих сторон', record(item, 'CONFIRMED'), 'CONFIRMED', true],
    ['применена с другим фактом', record(fill({ id: 'a', size: '3' }), 'CONFIRMED'), 'CONFIRMED', false],
  ])('%s', (_, local, status, expected) => {
    expect(settled(local, status)).toBe(expected);
  });

  it.each<[string, AccountFillRecord | undefined, TradeStatus, boolean, boolean]>([
    ['подтверждена у нас, площадка молчит с тех пор, как была MATCHED', record(item, 'CONFIRMED'), 'MATCHED', false, true],
    ['откачена у нас, площадка молчит с тех пор, как была MINED', record(item, 'REVERTED'), 'MINED', false, true],
    ['…но если площадка говорит это СЕЙЧАС — противоречие', record(item, 'CONFIRMED'), 'MATCHED', true, false],
    ['финальный статус не стареет', record(item, 'REVERTED'), 'CONFIRMED', false, false],
    ['записи у нас так и нет', undefined, 'MATCHED', false, false],
    ['запись есть, но о другом факте', record(fill({ id: 'a', size: '3' }), 'CONFIRMED'), 'MATCHED', false, false],
  ])('запомненный статус: %s', (_, local, status, reportedNow, expected) => {
    expect(unsettledFills([known(item, status, reportedNow)], () => local).length === 0).toBe(expected);
  });

  it('порядок — по времени, затем по идентификатору; список чужой правки не допускает', () => {
    const items = [fill({ id: 'c', at: 2_000 }), fill({ id: 'b', at: 1_000 }), fill({ id: 'a', at: 2_000 })].map((value) => known(value));
    const listed = unsettledFills(items, nothing);
    expect(ids(listed)).toEqual(['b', 'a', 'c']);
    expect(ids(items)).toEqual(['c', 'b', 'a']);
    expect(Object.isFrozen(listed) && listed.every((value) => Object.isFrozen(value))).toBe(true);
  });
});
