/**
 * Фикстуры планировщика коррекции: локальное состояние, построенное
 * доменными операциями.
 *
 * @remarks
 * Откат проверяет себя повтором исполнения (`Portfolio.revertFill`), поэтому
 * локальный портфель после «живого» исполнения обязан быть ровно тем, что
 * дал бы `Portfolio.applyFill`, а запись — нести позицию до исполнения, как
 * её записывает `AccountHotState`. Подделанный портфель здесь тест бы не
 * проверял, а обманывал.
 */
import { asPositionId, type AssetId, type PositionId } from '@polymarket/ids';
import type { AccountFillRecord, AccountFillStatus } from '@polymarket/account-state';
import type { Fill } from '@polymarket/fill';
import type { Portfolio } from '@polymarket/portfolio';
import { instrumentOf, money, must, portfolio, qty, record } from './matcherFixtures.js';

/** Позиция, открытая «живым» исполнением в фикстуре. */
const LIVE_POSITION = asPositionId('position-live') as PositionId;

/**
 * Портфель только с деньгами.
 *
 * @param available - Свободно
 * @param reserved - Зарезервировано под BUY
 * @returns Портфель без позиций
 */
export function cash(available: string, reserved = '0'): Portfolio {
  return portfolio({ available, reserved });
}

/**
 * Портфель после исполнения — нормальным путём агрегата.
 *
 * @param start - Портфель до исполнения
 * @param fill - Исполнение
 * @returns `reserve*` ровно под исполнение → `Portfolio.applyFill`
 */
export function afterFill(start: Portfolio, fill: Fill): Portfolio {
  const instrumentId = instrumentOf(fill.tokenId);
  const positionId = start.getPosition(instrumentId)?.id ?? LIVE_POSITION;
  if (fill.side === 'BUY') {
    const notional = money(fill.getNotional().amount().value().toString());
    return must(must(start.reserveForOrder(notional)).applyFill(fill, { positionId, reservedNotional: notional }));
  }
  return must(must(start.reserveTokens(instrumentId, fill.size)).applyFill(fill, { positionId }));
}

/**
 * История исполнений: портфель после всех и записи с провенансом.
 *
 * @param start - Портфель до первого исполнения
 * @param fills - Исполнения по порядку применения и их статус на нашей оси
 * @returns Итоговый портфель и записи (позиция до исполнения и версия
 *   применения — как в `AccountHotState`: версия 1 — инициализация, каждое
 *   исполнение — следующая мутация)
 */
export function history(
  start: Portfolio,
  fills: readonly { readonly fill: Fill; readonly status: AccountFillStatus }[],
): { readonly portfolio: Portfolio; readonly records: AccountFillRecord[] } {
  let current = start;
  const records: AccountFillRecord[] = [];
  for (const [index, { fill, status }] of fills.entries()) {
    const positionBefore = current.getPosition(instrumentOf(fill.tokenId));
    current = afterFill(current, fill);
    records.push({ ...record(fill, status, index + 2), ...(positionBefore === undefined ? {} : { positionBefore }) });
  }
  return { portfolio: current, records };
}

/**
 * Резервирует деньги под BUY-заявки и токены под SELL.
 *
 * @param start - Портфель
 * @param collateral - Резерв денег
 * @param tokens - Резерв токенов по активу
 * @returns Портфель с резервами
 */
export function reserved(
  start: Portfolio,
  collateral: string,
  tokens: readonly (readonly [AssetId, string])[] = [],
): Portfolio {
  let current = collateral === '0' ? start : must(start.reserveForOrder(money(collateral)));
  for (const [asset, quantity] of tokens) {
    current = must(current.reserveTokens(instrumentOf(asset), qty(quantity)));
  }
  return current;
}
