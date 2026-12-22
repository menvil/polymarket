/**
 * Функции оценки стоимости и P&L портфеля
 *
 * @remarks
 * Вынесены из Portfolio aggregate намеренно — требуют внешних рыночных цен,
 * которые не являются частью доменного состояния.
 *
 * ### Почему функции, не класс:
 * Stateless-операции не нуждаются в классах. Функции проще тестировать,
 * импортировать и использовать по отдельности.
 *
 * ### Почему не в Portfolio:
 * Оценка требует текущих котировок — внешних данных.
 * Portfolio aggregate не должен зависеть от рыночного состояния.
 *
 * ### Отсутствие cast:
 * Функции принимают `Iterable<Position>` — тот же тип, что возвращает
 * `portfolio.getPositions()`. Нет промежуточных интерфейсов, нет cast.
 *
 * @example
 * ```typescript
 * import { getTotalValue, getTotalUnrealizedPnL } from './services/PortfolioValuationService';
 *
 * const getPrice = (instrumentId: InstrumentId) => prices.get(instrumentId);
 *
 * const totalValue = getTotalValue(portfolio.getPositions(), getPrice, 'USDC');
 * const pnl = getTotalUnrealizedPnL(portfolio.getPositions(), getPrice);
 * ```
 */

import type { InstrumentId } from '@polymarket/ids';
import { Money, type SupportedCurrency } from '@polymarket/value-objects/money';
import { SignedQuantity } from '@polymarket/value-objects/signed-quantity';
import { OutcomePrice } from '@polymarket/value-objects';
// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- внутренняя Decimal-арифметика/парсинг границы после VO-типизированного публичного API, см. docs/architecture/boundary-contract.md, Решение 1
import Decimal from 'decimal.js';
import type { Position } from '@polymarket/position';

/**
 * Функция-провайдер текущих цен
 *
 * @remarks
 * Возвращает типобезопасный OutcomePrice VO, а не duck-typed `{ value(): Decimal }`.
 * Caller обязан предоставить валидный OutcomePrice (в диапазоне [0.0001, 0.9999]).
 */
export type PriceProvider = (instrumentId: InstrumentId) => OutcomePrice | undefined;

/**
 * Считает суммарную стоимость позиций портфеля
 *
 * @param positions - Итерируемые позиции (из portfolio.getPositions())
 * @param getPrice - Провайдер текущих цен
 * @param currency - Валюта результата (обычно 'USDC')
 * @returns Суммарная стоимость как Money
 *
 * @remarks
 * Алгоритм: для каждой позиции вычисляет quantity × price.
 * LONG — положительная стоимость, SHORT — отрицательная.
 * Позиции без цены пропускаются.
 *
 * @example
 * ```typescript
 * const value = getTotalValue(portfolio.getPositions(), getPrice, 'USDC');
 * console.log(value.value().toNumber()); // 12500
 * ```
 */
export function getTotalValue(
  positions: Iterable<Position>,
  getPrice: PriceProvider,
  currency: SupportedCurrency
): Money {
  let total = new Decimal(0);

  for (const position of positions) {
    const price = getPrice(position.instrumentId);
    if (!price) continue;

    const positionValue = position.quantity.value().times(price.value());
    total = position.side === 'LONG'
      ? total.plus(positionValue)
      : total.minus(positionValue);
  }

  return Money.of(total, currency);
}

/**
 * Считает суммарный unrealized P&L по всем позициям
 *
 * @param positions - Итерируемые позиции (из portfolio.getPositions())
 * @param getPrice - Провайдер текущих цен
 * @returns Суммарный unrealized P&L; `undefined`, если у какой-то позиции с
 *   ценой неизвестна себестоимость
 *
 * @remarks
 * Делегирует расчёт каждой позиции через `position.getUnrealizedPnL(price)`.
 * Позиции без цены пропускаются (PnL не считается).
 *
 * Позиция с неизвестной себестоимостью НЕ пропускается: сумма без неё
 * выглядела бы полным PnL портфеля. Известную часть отдаёт
 * {@link getTotalAttributedUnrealizedPnL}. Рыночная стоимость
 * ({@link getTotalValue}) от себестоимости не зависит и известна всегда.
 *
 * @example
 * ```typescript
 * const pnl = getTotalUnrealizedPnL(portfolio.getPositions(), getPrice);
 * console.log(pnl?.value().toNumber()); // -150.5; undefined — себестоимость неполна
 * ```
 */
export function getTotalUnrealizedPnL(
  positions: Iterable<Position>,
  getPrice: PriceProvider
): SignedQuantity | undefined {
  let total = new Decimal(0);

  for (const position of positions) {
    const price = getPrice(position.instrumentId);
    if (!price) continue;

    const unrealized = position.getUnrealizedPnL(price);
    if (unrealized === undefined) return undefined;
    total = total.plus(unrealized.value());
  }

  return SignedQuantity.of(total);
}

/**
 * Считает unrealized P&L только известной части позиций — по их лотам.
 *
 * @param positions - Итерируемые позиции (из portfolio.getPositions())
 * @param getPrice - Провайдер текущих цен
 * @returns P&L лотов всех позиций с ценой
 *
 * @remarks
 * Это НЕ PnL портфеля, если хотя бы у одной позиции есть инвентарь
 * неизвестного происхождения: он сюда не входит.
 *
 * @example
 * ```typescript
 * const known = getTotalAttributedUnrealizedPnL(portfolio.getPositions(), getPrice);
 * ```
 */
export function getTotalAttributedUnrealizedPnL(
  positions: Iterable<Position>,
  getPrice: PriceProvider
): SignedQuantity {
  let total = new Decimal(0);

  for (const position of positions) {
    const price = getPrice(position.instrumentId);
    if (!price) continue;

    total = total.plus(position.getAttributedUnrealizedPnL(price).value());
  }

  return SignedQuantity.of(total);
}
