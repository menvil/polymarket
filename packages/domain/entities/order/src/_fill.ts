/**
 * Математика исполнений — приватный модуль пакета
 *
 * @remarks
 * Не экспортируется из index.ts.
 * Содержит всю арифметику fill-состояния:
 * - addFill: добавить исполнение с валидацией
 * - isFull: заявка завершена — ЕДИНСТВЕННОЕ определение завершённости в пакете
 *   (им пользуются и `Order.applyFill()`, и `Order.rehydrate()`)
 * - emptyFill: начальное состояние
 * - VWAP: взвешенная средняя цена
 */

// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- внутренняя Decimal-арифметика/парсинг границы после VO-типизированного публичного API, см. docs/architecture/boundary-contract.md, Решение 1
import Decimal from 'decimal.js';
import { Result, Ok, Err } from '@polymarket/result';
import { Quantity, OutcomePrice } from '@polymarket/value-objects';
import type { FillState } from './OrderState.js';
import type { FillData } from '@polymarket/fill';
import { TradingError } from '@polymarket/errors';

/**
 * Порог «пыли» для определения полного исполнения.
 *
 * @remarks
 * Polymarket CLOB округляет fill size до 2 знаков после запятой.
 * Если ордер на 5.071832064 → fill приходит на 5.07.
 * Остаток 0.001832064 меньше минимального размера ордера (0.01).
 * Без dust threshold ордер навсегда застревает в PARTIALLY_FILLED.
 *
 * Экспортируется только внутри пакета (для текста ошибок `Order.rehydrate()`);
 * из index.ts не реэкспортируется.
 */
export const DUST_THRESHOLD = new Decimal('0.01');

/**
 * Создаёт пустое fill-состояние для новой заявки
 */
export function emptyFill(): FillState {
  return {
    filledSize: Quantity.ZERO,
    averagePrice: undefined,
    fillIds: [],
  };
}

/**
 * Добавляет исполнение к текущему fill-состоянию
 *
 * @param state - Текущее fill-состояние
 * @param fill - Данные нового исполнения
 * @param orderSize - Полный размер заявки (для проверки превышения)
 * @returns Новое fill-состояние или ошибка
 *
 * @remarks
 * Алгоритм:
 * 1. Проверяет что fillSize > 0
 * 2. Проверяет отсутствие дубликата fillId
 * 3. Проверяет что fillSize <= remainingSize
 * 4. Вычисляет новый filledSize
 * 5. Вычисляет VWAP
 */
export function addFill(
  state: FillState,
  fill: FillData,
  orderSize: Quantity,
): Result<FillState, TradingError> {
  if (fill.size.isZero()) {
    return Err(new TradingError('Fill size must be positive', { context: { fillId: fill.id } }));
  }

  if ((state.fillIds as unknown as string[]).includes(fill.id as string)) {
    return Err(new TradingError(`Duplicate fill id: ${fill.id}`, { context: { fillId: fill.id } }));
  }

  const remaining = orderSize.value().minus(state.filledSize.value());
  if (fill.size.value().gt(remaining)) {
    return Err(new TradingError(
      `Fill size (${fill.size.value()}) exceeds remaining size (${remaining})`,
      { context: { fillId: fill.id } },
    ));
  }

  const newFilledSize = Quantity.of(state.filledSize.value().plus(fill.size.value()));
  const newAvgPrice = _vwap(state.filledSize, state.averagePrice, fill.size, fill.price);

  return Ok({
    filledSize: newFilledSize,
    averagePrice: newAvgPrice,
    fillIds: [...state.fillIds, fill.id],
  });
}

/**
 * Проверяет, что заявка завершена (effective completion).
 *
 * @param state - Fill-состояние заявки
 * @param orderSize - Полный размер заявки
 * @returns true, если исполнено ровно `orderSize` либо остаток
 *   `0 <= orderSize - filledSize < DUST_THRESHOLD`
 * @throws Не бросает исключений
 *
 * @remarks
 * Учитывает dust threshold: если остаток (orderSize - filledSize) < DUST_THRESHOLD (0.01),
 * ордер считается полностью исполненным. Это необходимо потому что Polymarket CLOB
 * округляет fill size до 2 знаков после запятой, и остаток может быть меньше
 * минимального размера ордера.
 *
 * Граница строгая: остаток, равный 0.01, завершением НЕ считается.
 *
 * Завершение по порогу пыли не выдумывает исполнение: `filledSize` остаётся
 * реально исполненным объёмом, а остаток пыли — в `size - filledSize`.
 *
 * Единственное определение завершённости в пакете: live-переход
 * (`Order.applyFill()`) и восстановление (`Order.rehydrate()`) обязаны
 * использовать его оба, иначе заявка сможет создать состояние, которое сама
 * же не восстановит.
 *
 * @example
 * ```typescript
 * // orderSize = 5.071832064, filledSize = 5.07
 * // remaining = 0.001832064 < 0.01 → true (FILLED)
 * isFull(state, orderSize); // true
 * ```
 */
export function isFull(state: FillState, orderSize: Quantity): boolean {
  if (state.filledSize.equals(orderSize)) return true;
  const remaining = orderSize.value().minus(state.filledSize.value());
  return remaining.gte(0) && remaining.lt(DUST_THRESHOLD);
}

/**
 * Взвешенная средняя цена (VWAP)
 *
 * @remarks
 * Формула: (currentSize * currentAvg + newSize * newPrice) / (currentSize + newSize)
 * Если первое исполнение — возвращает newPrice напрямую.
 *
 * Неизвестная средняя остаётся неизвестной. Заявка, импортированная сверкой
 * из состояния площадки, может прийти уже частично исполненной, а цены её
 * прошлых исполнений площадка не сообщает: `filledSize > 0`, `averagePrice`
 * — `undefined`. Здесь стояло «нет средней → цена нового исполнения», то есть
 * VWAP одного последнего исполнения выдавался за VWAP всей заявки.
 */
function _vwap(
  currentSize: Quantity,
  currentAvg: OutcomePrice | undefined,
  newSize: Quantity,
  newPrice: OutcomePrice,
): OutcomePrice | undefined {
  if (currentSize.isZero()) {
    return newPrice;
  }
  if (!currentAvg) {
    return undefined;
  }

  const currentNotional = currentSize.value().times(currentAvg.value());
  const newNotional = newSize.value().times(newPrice.value());
  const totalSize = currentSize.value().plus(newSize.value());

  return OutcomePrice.of(currentNotional.plus(newNotional).dividedBy(totalSize));
}
