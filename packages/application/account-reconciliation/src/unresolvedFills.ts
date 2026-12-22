/**
 * Неразобранные исполнения: площадка о них сообщила, а локальный учёт с ними не
 * согласован.
 *
 * @remarks
 * Проход видит только то, что площадка показала СЕЙЧАС: `recentFills` ограничен
 * рынками scope и свежим хвостом. Рынок вышел из scope — и сделки в ответе
 * больше нет, хотя никто её не разобрал. Поэтому наблюдение и вывод разделены:
 *
 * ```text
 * сделки нет в очередном ответе          наблюдение: reportedByLastPass = false
 * локальный учёт согласен со сделкой     вывод: она разобрана и из списка уходит
 * ```
 *
 * Согласие — то же правило, что у matcher-а ({@link isFillSettled}): для
 * `CONFIRMED` — сделка применена, для `FAILED` — не применялась или откачена.
 * Второго определения «разобрана» здесь нет. Поэтому в списке видна и сделка в
 * полёте, которую живой поток не доставил: пока она не финальна, её статус —
 * в `tradeStatus`. Запомненный нефинальный статус при этом стареет и с более
 * свежей локальной записью не спорит ({@link isResolved}).
 *
 * ```text
 * observeFills     прежние неразобранные + ответ площадки
 * unsettledFills   из них те, с которыми локальный учёт не согласован
 * ```
 *
 * Обе функции чистые; память между проходами держит `AccountReconciler`. Она
 * живёт, пока живёт рантайм: после перезапуска список начинается заново с того,
 * что покажет площадка.
 *
 * @example
 * ```typescript
 * const known = observeFills(previous, venue.recentFills);
 * const unresolved = unsettledFills(known, (id) => account.getFill(id));
 * ```
 */
import type { AccountFillRecord } from '@polymarket/account-state';
import { isTerminalTradeStatus, sameFillFact, type Fill, type TradeStatus } from '@polymarket/fill';
import type { FillId } from '@polymarket/ids';
import type { AuthoritativeAccountState } from './AuthoritativeAccountState.js';
import { isFillSettled } from './matchAccountState.js';

/**
 * Исполнение, которое площадка показала, а локальный учёт не разобрал.
 *
 * @remarks
 * Себестоимость и PnL из него не восстановлены. Рынок, актив и время — в самом
 * `fill`: по ним видно, какой рынок запросить, чтобы судьбу сделки решить.
 *
 * @example
 * ```typescript
 * health.unresolvedFills?.map(({ fill }) => fill.marketId); // рынки, где осталось неразобранное
 * ```
 */
export interface UnresolvedFill {
  /** Факт исполнения, каким его показала площадка */
  readonly fill: Fill;
  /** Последний статус сделки, который площадка сообщила */
  readonly tradeStatus: TradeStatus;
  /**
   * Была ли сделка в последнем ответе площадки.
   *
   * @remarks
   * `false` — её рынок вышел из scope или она ушла из свежего хвоста. Разобрана
   * она от этого не стала.
   */
  readonly reportedByLastPass: boolean;
}

/**
 * Прежние неразобранные исполнения вместе с ответом площадки.
 *
 * @param previous - Неразобранные до этого прохода
 * @param recentFills - Исполнения из ответа площадки
 * @returns Все известные исполнения; у показанных сейчас — свежие факт и статус
 * @throws Не бросает
 *
 * @example
 * ```typescript
 * observeFills(previous, []); // → те же сделки, reportedByLastPass: false
 * ```
 */
export function observeFills(
  previous: readonly UnresolvedFill[],
  recentFills: AuthoritativeAccountState['recentFills'],
): readonly UnresolvedFill[] {
  const reported = new Set(recentFills.map(({ fill }) => String(fill.id)));
  return [
    ...recentFills.map(({ fill, metadata }) => ({ fill, tradeStatus: metadata.tradeStatus, reportedByLastPass: true })),
    ...previous.filter(({ fill }) => !reported.has(String(fill.id))).map((item) => ({ ...item, reportedByLastPass: false })),
  ];
}

/**
 * Исполнения, с которыми локальный учёт не согласован.
 *
 * @param known - Известные исполнения ({@link observeFills})
 * @param localFill - Локальная запись исполнения; `undefined` — записи нет
 * @returns Замороженный список по времени исполнения, затем по `FillId`
 * @throws Не бросает
 *
 * @example
 * ```typescript
 * unsettledFills(known, (id) => account.getFill(id)); // → [] — разобрано всё
 * ```
 */
export function unsettledFills(
  known: readonly UnresolvedFill[],
  localFill: (id: FillId) => AccountFillRecord | undefined,
): readonly UnresolvedFill[] {
  return Object.freeze(
    known
      .filter((item) => !isResolved(localFill(item.fill.id), item))
      .sort(
        (left, right) =>
          left.fill.timestamp.toNumber() - right.fill.timestamp.toNumber() ||
          (String(left.fill.id) < String(right.fill.id) ? -1 : 1),
      )
      .map((item) => Object.freeze({ ...item })),
  );
}

/**
 * Разобрана ли сделка.
 *
 * @param local - Локальная запись исполнения; `undefined` — записи нет
 * @param item - Сделка с последним известным статусом
 * @returns `true`, если локальный учёт с ней согласован
 *
 * @remarks
 * Правило matcher-а сравнивает запись с ТЕКУЩИМ ответом площадки: «у нас
 * `CONFIRMED`, у площадки `MATCHED`» — противоречие. Но запомненный `MATCHED`
 * текущим ответом не является:
 *
 * ```text
 * проход 1     площадка: MATCHED, локально записи нет     → не разобрана
 * живой поток  сделка применена и подтверждена
 * проход 2     рынка нет в scope, площадка о ней молчит   → разобрана: MATCHED устарел
 * ```
 *
 * Финальный статус не стареет, и расхождение с ним остаётся.
 *
 * @example
 * ```typescript
 * isResolved(confirmedRecord, { fill, tradeStatus: 'MATCHED', reportedByLastPass: false }); // true
 * ```
 */
function isResolved(local: AccountFillRecord | undefined, item: UnresolvedFill): boolean {
  if (isFillSettled(local, item)) return true;
  const outdated = !item.reportedByLastPass && !isTerminalTradeStatus(item.tradeStatus);
  return outdated && local !== undefined && sameFillFact(local.fill, item.fill);
}
