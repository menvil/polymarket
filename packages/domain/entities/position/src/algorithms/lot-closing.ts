/**
 * Чистые вычисления для закрытия лотов позиции
 *
 * @remarks
 * Этот модуль содержит только pure функции без зависимости от Position.
 * Это исключает циклические зависимости и упрощает тестирование.
 *
 * ### Dependency graph:
 * ```
 * lot-closing.ts → PositionLot.ts, value-objects   (НЕТ импорта Position)
 * Position.ts    → lot-closing.ts
 * fifo-lifo.ts   → Position.ts
 * ```
 *
 * @example
 * ```typescript
 * import { computeClose } from './lot-closing';
 *
 * const result = computeClose(lots, 'LONG', closeQuantity, closePrice);
 * if (result.ok) {
 *   const { remainingLots, totalRealizedPnL, closedLots } = result.value;
 * }
 * ```
 */

import { Result, Ok, Err } from '@polymarket/result';
import { ValidationError } from '@polymarket/errors';
import { Quantity, OutcomePrice } from '@polymarket/value-objects';
import { SignedQuantity } from '@polymarket/value-objects/signed-quantity';
// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- внутренняя Decimal-арифметика/парсинг границы после VO-типизированного публичного API, см. docs/architecture/boundary-contract.md, Решение 1
import Decimal from 'decimal.js';
import { PositionLot } from '../core/PositionLot.js';
import type { UnattributedInventory } from '../core/UnattributedInventory.js';

/**
 * Информация о закрытом лоте
 *
 * @remarks
 * Используется для аудита и отчётности при закрытии позиции.
 */
export interface ClosedLotInfo {
  readonly lot: PositionLot;
  readonly closedQuantity: Quantity;
  readonly closePrice: OutcomePrice;
  readonly pnl: SignedQuantity;
}

/**
 * Результат вычисления закрытия лотов (pure computation)
 *
 * @remarks
 * Содержит итог вычисления без ссылки на Position.
 * Position создаёт новый экземпляр самостоятельно через applyClose().
 */
export interface LotCloseComputation {
  readonly remainingLots: readonly PositionLot[];
  readonly totalRealizedPnL: Decimal;
  readonly closedLots: readonly ClosedLotInfo[];
}

/**
 * Вычисляет закрытие лотов в переданном порядке (caller решает FIFO/LIFO)
 *
 * @param orderedLots - Лоты в порядке закрытия (FIFO = ASC, LIFO = DESC по timestamp)
 * @param side - Сторона позиции ('LONG' | 'SHORT')
 * @param closeQuantity - Количество для закрытия
 * @param closePrice - Цена закрытия
 * @returns Result с LotCloseComputation или ValidationError
 *
 * @remarks
 * ### Алгоритм:
 * 1. Валидация: closeQuantity > 0, lots.length > 0, closeQuantity <= sum(lots)
 * 2. Итерация по лотам в переданном порядке
 * 3. Полное или частичное закрытие каждого лота
 * 4. Возврат remainingLots и totalRealizedPnL
 *
 * ### Валидации:
 * - closeQuantity > 0 (положительное)
 * - lots.length > 0 (есть лоты)
 * - closeQuantity <= sum(lots) (не превышает доступное)
 *
 * @throws Не бросает — возвращает Result<LotCloseComputation, ValidationError>
 *
 * @example
 * ```typescript
 * // FIFO: передаём лоты в порядке ASC (старые первые)
 * const result = computeClose(position.lots, 'LONG', closeQty, closePrice);
 *
 * // LIFO: передаём лоты в порядке DESC (новые первые)
 * const reversed = [...position.lots].reverse();
 * const result = computeClose(reversed, 'LONG', closeQty, closePrice);
 * ```
 */
export function computeClose(
  orderedLots: readonly PositionLot[],
  side: 'LONG' | 'SHORT',
  closeQuantity: Quantity,
  closePrice: OutcomePrice
): Result<LotCloseComputation, ValidationError> {
  // Валидация 1: closeQuantity > 0
  if (closeQuantity.isZero() || closeQuantity.value().isNegative()) {
    return Err(
      new ValidationError('Close quantity must be positive', {
        context: { closeQuantity: closeQuantity.value().toString() },
      })
    );
  }

  // Валидация 2: есть лоты
  if (orderedLots.length === 0) {
    return Err(
      new ValidationError('Position has no lots to close', {
        context: {},
      })
    );
  }

  // Валидация 3: closeQuantity <= sum(lots)
  const totalLotsQty = orderedLots.reduce(
    (sum, lot) => sum.plus(lot.quantity.value()),
    new Decimal(0)
  );
  if (closeQuantity.value().gt(totalLotsQty)) {
    return Err(
      new ValidationError('Close quantity exceeds position quantity', {
        context: {
          closeQuantity: closeQuantity.value().toString(),
          positionQuantity: totalLotsQty.toString(),
        },
      })
    );
  }

  let remaining = closeQuantity.value();
  let totalRealizedPnL = new Decimal(0);
  const newLots: PositionLot[] = [];
  const closedLots: ClosedLotInfo[] = [];

  for (const lot of orderedLots) {
    // Если уже закрыли нужное количество — лот остаётся без изменений
    if (remaining.isZero()) {
      newLots.push(lot);
      continue;
    }

    const lotSize = lot.quantity.value();

    if (lotSize.lte(remaining)) {
      // Случай 1: закрываем лот полностью
      const pnl = calculateLotPnL(lot, lot.quantity, closePrice, side);
      totalRealizedPnL = totalRealizedPnL.plus(pnl);
      remaining = remaining.minus(lotSize);

      closedLots.push({
        lot,
        closedQuantity: lot.quantity,
        closePrice,
        pnl: SignedQuantity.of(pnl),
      });
    } else {
      // Случай 2: частичное закрытие лота
      const closedPart = Quantity.of(remaining);
      const pnl = calculateLotPnL(lot, closedPart, closePrice, side);
      totalRealizedPnL = totalRealizedPnL.plus(pnl);

      closedLots.push({
        lot,
        closedQuantity: closedPart,
        closePrice,
        pnl: SignedQuantity.of(pnl),
      });

      const remainingLotQty = lotSize.minus(remaining);
      newLots.push(lot.withQuantity(Quantity.of(remainingLotQty)));
      remaining = new Decimal(0);
    }
  }

  return Ok({
    remainingLots: newLots,
    totalRealizedPnL,
    closedLots,
  });
}

/**
 * Вычисляет weighted average entry price для массива лотов
 *
 * @param lots - Массив лотов
 * @returns Weighted average price или OutcomePrice.MIN для пустого массива
 *
 * @remarks
 * Формула: sum(lot.entryPrice * lot.quantity) / sum(lot.quantity)
 * Использует Decimal для точности промежуточных вычислений.
 *
 * @example
 * ```typescript
 * import Decimal from 'decimal.js';
 *
 * const lots = [
 *   PositionLot.create({ quantity: Quantity.of(new Decimal(50)), entryPrice: OutcomePrice.of(new Decimal(0.60)), timestamp }),
 *   PositionLot.create({ quantity: Quantity.of(new Decimal(50)), entryPrice: OutcomePrice.of(new Decimal(0.70)), timestamp }),
 * ];
 *
 * const avgPrice = calculateWeightedAveragePrice(lots);
 * console.log(avgPrice.value().toNumber()); // 0.65
 * ```
 */
export function calculateWeightedAveragePrice(lots: readonly PositionLot[]): OutcomePrice {
  if (lots.length === 0) {
    return OutcomePrice.MIN;
  }

  let totalNotional = new Decimal(0);
  let totalQuantity = new Decimal(0);

  for (const lot of lots) {
    totalNotional = totalNotional.plus(lot.getNotional());
    totalQuantity = totalQuantity.plus(lot.quantity.value());
  }

  if (totalQuantity.isZero()) {
    return OutcomePrice.MIN;
  }

  return OutcomePrice.of(totalNotional.dividedBy(totalQuantity));
}

/**
 * Рассчитывает P&L для лота
 *
 * @param lot - Лот позиции
 * @param closedQuantity - Закрываемое количество
 * @param closePrice - Цена закрытия
 * @param side - Сторона позиции
 * @returns P&L как Decimal (может быть отрицательным)
 *
 * @remarks
 * Формула:
 * - LONG: (closePrice - entryPrice) * closedQuantity
 * - SHORT: (entryPrice - closePrice) * closedQuantity
 *
 * @internal
 */
function calculateLotPnL(
  lot: PositionLot,
  closedQuantity: Quantity,
  closePrice: OutcomePrice,
  side: 'LONG' | 'SHORT'
): Decimal {
  const priceDiff = closePrice.value().minus(lot.entryPrice.value());
  const pnl = priceDiff.times(closedQuantity.value());
  return side === 'LONG' ? pnl : pnl.negated();
}

/**
 * Результат закрытия позиции с инвентарём неизвестного происхождения.
 */
export interface MixedCloseComputation {
  /** Лоты, сохранность которых после закрытия доказуема */
  readonly remainingLots: readonly PositionLot[];
  /** Остаток неизвестного происхождения (может быть нулевым) */
  readonly remainingUnattributed: Quantity;
  /** PnL только тех лотов, чьё закрытие этой операцией доказуемо */
  readonly provenRealizedPnL: Decimal;
  /**
   * Закрытие задело инвентарь, порядок или стоимость которого неизвестны, —
   * полный PnL операции не известен.
   */
  readonly pnlUnknown: boolean;
  /** Доказуемо закрытые лоты (для аудита) */
  readonly closedLots: readonly ClosedLotInfo[];
}

/** Вход {@link computeMixedClose}. */
export interface MixedCloseParams {
  /** Лоты позиции в порядке времени (ASC) */
  readonly lots: readonly PositionLot[];
  /** Инвентарь неизвестного происхождения; больше нуля */
  readonly unattributed: UnattributedInventory;
  /** Сторона позиции */
  readonly side: 'LONG' | 'SHORT';
  /** Сколько закрывается */
  readonly closeQuantity: Quantity;
  /** Цена закрытия */
  readonly closePrice: OutcomePrice;
  /** Стратегия закрытия */
  readonly strategy: 'FIFO' | 'LIFO';
}

/**
 * Закрывает часть позиции, в которой есть инвентарь неизвестного происхождения.
 *
 * @param params - Лоты, неизвестный инвентарь и параметры закрытия
 * @returns Доказуемый остаток и доказуемая часть PnL либо отказ
 * @throws Не бросает — ожидаемые отказы в `Err`
 *
 * @remarks
 * ### Две группы, а не одна очередь
 *
 * FIFO упорядочивает по времени приобретения, а у неизвестного инвентаря есть
 * только верхняя граница этого времени — `observedAt`:
 *
 * ```text
 * пул    лоты не позже observedAt + неизвестное количество   порядок ВНУТРИ неизвестен
 * новые  лоты позже observedAt                               заведомо новее пула
 * ```
 *
 * Порядок между группами доказуем, внутри пула — нет. Отсюда правила:
 *
 * ```text
 * FIFO   сначала пул, затем новые лоты;  LIFO — наоборот
 *
 * пул задет частично    какие токены ушли, неизвестно: лоты пула больше не
 *                       описывают остаток, весь остаток пула — неизвестного
 *                       происхождения; PnL операции неизвестен
 * пул закрыт целиком    все его лоты проданы — их PnL доказуем; PnL
 *                       неизвестной части нет, поэтому PnL операции неизвестен
 * пул не задет          обычное закрытие новых лотов, PnL точен
 * ```
 *
 * Поэтому настоящая покупка после коррекции не «заражается» неизвестностью:
 * когда старый пул распродан, у остатка снова известная себестоимость.
 *
 * Лот с временем РОВНО `observedAt` остаётся в пуле: раньше или позже
 * наблюдения он куплен, по одному моменту не сказать.
 *
 * @example
 * ```typescript
 * // лоты: 8 @ 0.50, неизвестно: 2; продаётся 3 @ 0.60 по FIFO
 * const closed = computeMixedClose({ lots, unattributed, side: 'LONG', closeQuantity: three, closePrice, strategy: 'FIFO' });
 * // remainingLots: [], remainingUnattributed: 7, pnlUnknown: true
 * ```
 */
export function computeMixedClose(params: MixedCloseParams): Result<MixedCloseComputation, ValidationError> {
  const { lots, unattributed, side, closeQuantity, closePrice, strategy } = params;
  const quantity = closeQuantity.value();

  if (quantity.lte(0)) {
    return Err(
      new ValidationError('Close quantity must be positive', {
        context: { closeQuantity: quantity.toString() },
      })
    );
  }

  const pool = lots.filter((lot) => !lot.timestamp.isAfter(unattributed.observedAt));
  const later = lots.filter((lot) => lot.timestamp.isAfter(unattributed.observedAt));
  const poolTotal = sumLots(pool).plus(unattributed.quantity.value());
  const laterTotal = sumLots(later);
  const total = poolTotal.plus(laterTotal);

  if (quantity.gt(total)) {
    return Err(
      new ValidationError('Close quantity exceeds position quantity', {
        context: { closeQuantity: quantity.toString(), positionQuantity: total.toString() },
      })
    );
  }

  const fromPool = strategy === 'FIFO' ? Decimal.min(quantity, poolTotal) : Decimal.max(quantity.minus(laterTotal), 0);
  const fromLater = quantity.minus(fromPool);

  let remainingLater: readonly PositionLot[] = later;
  let provenRealizedPnL = new Decimal(0);
  const closedLots: ClosedLotInfo[] = [];

  if (fromLater.gt(0)) {
    const ordered = strategy === 'FIFO' ? later : [...later].reverse();
    const closed = computeClose(ordered, side, Quantity.of(fromLater), closePrice);
    if (!closed.ok) return closed;
    remainingLater = closed.value.remainingLots;
    provenRealizedPnL = provenRealizedPnL.plus(closed.value.totalRealizedPnL);
    closedLots.push(...closed.value.closedLots);
  }

  if (fromPool.isZero()) {
    return Ok({
      remainingLots: [...pool, ...remainingLater],
      remainingUnattributed: unattributed.quantity,
      provenRealizedPnL,
      pnlUnknown: false,
      closedLots,
    });
  }

  if (fromPool.equals(poolTotal) && pool.length > 0) {
    // Пул распродан целиком: все его лоты закрыты этой операцией, и это
    // единственный случай, когда их PnL доказуем.
    const closed = computeClose(pool, side, Quantity.of(sumLots(pool)), closePrice);
    if (!closed.ok) return closed;
    provenRealizedPnL = provenRealizedPnL.plus(closed.value.totalRealizedPnL);
    closedLots.push(...closed.value.closedLots);
  }

  return Ok({
    remainingLots: remainingLater,
    remainingUnattributed: Quantity.of(poolTotal.minus(fromPool)),
    provenRealizedPnL,
    pnlUnknown: true,
    closedLots,
  });
}

/**
 * Суммарное количество лотов.
 *
 * @param lots - Лоты
 * @returns Сумма количеств; ноль для пустого списка
 */
function sumLots(lots: readonly PositionLot[]): Decimal {
  return lots.reduce((sum, lot) => sum.plus(lot.quantity.value()), new Decimal(0));
}
