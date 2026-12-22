/**
 * Сущность Position (Позиция)
 *
 * @remarks
 * Представляет открытую/закрытую позицию по активу.
 * Position является неизменяемой доменной сущностью (immutable entity).
 *
 * ### Архитектура (DDD):
 * - **Источник истины**: `lots[]` (известное происхождение) и `unattributed`
 *   (количество без происхождения) — остальные поля вычислены
 * - **quantity** = sum(lot.quantity) + unattributed.quantity — derived getter
 * - **averageEntryPrice** = weighted average по лотам — derived getter;
 *   `undefined`, если часть количества неизвестного происхождения
 * - **openedQuantity** — хранимое поле, не меняется при close() (исходный размер)
 * - **openedAt** — timestamp первого открытия, неизменён
 * - **updatedAt** — обновляется при close() и addLots()
 * - **Мутация**: `close()` → `computeClose()` → `applyClose()` → новый экземпляр
 * - **Рост позиции**: `addLots()` → merge + sort → новый экземпляр с увеличенным openedQuantity
 * - **Authoritative-количество**: `adoptQuantity()` — принять количество площадки,
 *   происхождение изменения которого неизвестно
 *
 * ### Инвариант сортировки:
 * `lots` всегда отсортированы по `timestamp` ASC — конструктор гарантирует это
 * для **любого** пути создания: create(), applyClose(), addLots().
 * Это критично для корректности FIFO: `closeFIFO` использует `this.lots` as-is.
 *
 * ### Dependency graph (без циклов):
 * ```
 * PositionLot.ts  → value-objects
 * lot-closing.ts  → PositionLot.ts, value-objects     (нет Position!)
 * Position.ts     → PositionLot.ts, lot-closing.ts
 * fifo-lifo.ts    → Position.ts                       (thin wrapper)
 * ```
 *
 * ### Жизненный цикл:
 * ```
 * OPEN → PARTIALLY_CLOSED → CLOSED
 * ```
 *
 * ### Определение статуса через quantity и openedQuantity:
 * - `quantity === 0` → CLOSED (нет ни лотов, ни неизвестного инвентаря)
 * - `quantity < openedQuantity` → PARTIALLY_CLOSED (были закрытия)
 * - `quantity === openedQuantity` → OPEN (закрытий не было)
 *
 * ### Известное и неизвестное:
 * ```
 * costBasisStatus       COMPLETE | PARTIAL | UNKNOWN — себестоимость ТЕКУЩЕГО количества
 * realizedPnLComplete   false — часть прошлых закрытий не имеет точного PnL
 * ```
 * Неизвестное не подменяется нулём: `averageEntryPrice`, `getUnrealizedPnL()` и
 * `getTotalPnL()` возвращают `undefined`, а доказуемая часть доступна отдельно
 * (`attributed*`). Рыночная стоимость (количество × цена) от этого не зависит.
 *
 * @remarks
 * Почему не realizedPnL для PARTIALLY_CLOSED?
 * При закрытии по цене входа (closePrice == entryPrice) realizedPnL = 0,
 * но позиция всё равно частично закрыта. openedQuantity — корректный индикатор.
 *
 * @remarks
 * Почему fees убраны из Position?
 * Комиссии принадлежат Fill (исполнению ордера), а не Position.
 * Позиция отражает рыночный риск; комиссии — это операционные расходы
 * на уровне Fill/Ledger, а не позиции.
 *
 * @example
 * ```typescript
 * import { Position, PositionLot } from '@polymarket/position';
 * import { Quantity, OutcomePrice } from '@polymarket/value-objects';
import { Timestamp } from '@polymarket/timestamp';
 * import { asPositionId, asInstrumentId, parseAccountId, AssetIdHelpers } from '@polymarket/ids';
 * import Decimal from 'decimal.js';
 *
 * const lot = PositionLot.create({
 *   quantity: Quantity.of(new Decimal(100)),
 *   entryPrice: OutcomePrice.of(new Decimal(0.65)),
 *   timestamp: Timestamp.of(new Decimal(1705318200000)),
 * });
 *
 * const now = Timestamp.now();
 * const result = Position.create({
 *   id: asPositionId('pos-123')!,
 *   accountId: parseAccountId('venue:POLYMARKET:account-456')!,
 *   instrumentId: asInstrumentId('market-abc-token-yes')!,
 *   asset: AssetIdHelpers.USDC,
 *   side: 'LONG',
 *   openedAt: now,
 *   lots: [lot],
 * });
 *
 * if (result.ok) {
 *   const position = result.value;
 *   const closeResult = position.close(
 *     Quantity.of(new Decimal(50)),
 *     OutcomePrice.of(new Decimal(0.75)),
 *     'FIFO',
 *     Timestamp.now(),
 *   );
 * }
 * ```
 */

import { Result, Ok, Err } from '@polymarket/result';
import { OutcomePrice, Quantity } from '@polymarket/value-objects';
import { Timestamp } from '@polymarket/timestamp';
import { SignedQuantity } from '@polymarket/value-objects/signed-quantity';
import { ValidationError } from '@polymarket/errors';
import type { PositionId, AccountId, InstrumentId, AssetId } from '@polymarket/ids';
// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- внутренняя Decimal-арифметика/парсинг границы после VO-типизированного публичного API, см. docs/architecture/boundary-contract.md, Решение 1
import Decimal from 'decimal.js';
import { PositionLot } from './core/PositionLot.js';
import type { UnattributedInventory } from './core/UnattributedInventory.js';
import {
  computeClose,
  computeMixedClose,
  calculateWeightedAveragePrice,
  type LotCloseComputation,
  type ClosedLotInfo,
} from './algorithms/lot-closing.js';

/**
 * Сторона позиции
 *
 * @remarks
 * - LONG — длинная позиция (покупка)
 * - SHORT — короткая позиция (продажа)
 */
export type PositionSide = 'LONG' | 'SHORT';

/**
 * Статус позиции
 *
 * @remarks
 * - OPEN — позиция открыта полностью (закрытий не было)
 * - PARTIALLY_CLOSED — частично закрыта (quantity < openedQuantity)
 * - CLOSED — полностью закрыта (quantity === 0)
 */
export type PositionStatus = 'OPEN' | 'PARTIALLY_CLOSED' | 'CLOSED';

/**
 * Насколько известна себестоимость текущего количества позиции.
 *
 * @remarks
 * - COMPLETE — всё количество описано лотами (или позиция закрыта)
 * - PARTIAL — часть описана лотами, часть неизвестного происхождения
 * - UNKNOWN — лотов нет, всё количество неизвестного происхождения
 */
export type PositionCostBasisStatus = 'COMPLETE' | 'PARTIAL' | 'UNKNOWN';

/**
 * Результат закрытия позиции
 *
 * @remarks
 * Содержит новую позицию после закрытия и реализованный P&L.
 * Определён в Position.ts чтобы избежать циклических зависимостей.
 */
export interface CloseResult {
  readonly position: Position;
  /**
   * PnL этого закрытия; `undefined` — неизвестен.
   *
   * @remarks
   * Неизвестен, если закрытие задело инвентарь неизвестного происхождения.
   * Ноль здесь означал бы «продали по цене входа» — другое утверждение.
   */
  readonly realizedPnL: SignedQuantity | undefined;
  /** Доказуемо закрытые лоты */
  readonly closedLots: readonly ClosedLotInfo[];
}

/**
 * Параметры создания Position
 *
 * @remarks
 * - `quantity` и `averageEntryPrice` исключены — вычисляются из `lots`
 * - `openedQuantity` — исходный размер позиции, сохраняется неизменным через все close()
 *   Если не передан — устанавливается равным текущему quantity при создании
 * - `openedAt` — timestamp первого открытия (неизменён)
 * - `updatedAt` — timestamp последней операции (defaults to openedAt)
 * - `fees` убраны — комиссии принадлежат Fill, не Position
 * - `unattributed` — количество неизвестного происхождения; нулевое не передаётся
 * - `realizedPnLComplete` — `false`, если часть закрытий не имеет точного PnL
 */
export interface PositionParams {
  readonly id: PositionId;
  readonly accountId: AccountId;
  readonly instrumentId: InstrumentId;
  readonly asset: AssetId;
  readonly side: PositionSide;
  readonly openedAt: Timestamp;
  readonly updatedAt?: Timestamp;
  readonly lots: readonly PositionLot[];
  readonly openedQuantity?: Quantity;
  readonly realizedPnL?: SignedQuantity;
  readonly unattributed?: UnattributedInventory;
  readonly realizedPnLComplete?: boolean;
}

/**
 * Класс Position — неизменяемая доменная сущность
 *
 * @remarks
 * - `lots[]` и `unattributed` — источник истины
 * - `quantity` и `averageEntryPrice` — вычисляемые getters
 * - `openedQuantity` — хранимое поле, не изменяется при close()
 * - `openedAt` — неизменяемый timestamp открытия
 * - `updatedAt` — обновляется при каждом close() и addLots()
 * - Конструктор сортирует лоты по timestamp ASC и freeze'ит объект
 * - `close()` возвращает новый экземпляр через `applyClose()`
 *
 * ### Инварианты:
 * - Все лоты в `lots` имеют quantity > 0 (проверяется в create() и addLots())
 * - `lots` всегда отсортированы по timestamp ASC (гарантирует **конструктор**)
 * - `quantity == Σ lots + unattributed.quantity`; `unattributed.quantity > 0`
 * - `openedQuantity >= quantity` (исходный размер >= текущий)
 * - `updatedAt >= openedAt` (последнее обновление не раньше открытия)
 */
export class Position {
  public readonly id: PositionId;
  public readonly accountId: AccountId;
  public readonly instrumentId: InstrumentId;
  public readonly asset: AssetId;
  public readonly side: PositionSide;
  /** Timestamp первого открытия позиции — неизменён */
  public readonly openedAt: Timestamp;
  /** Timestamp последней операции (close/addLots) — defaults to openedAt */
  public readonly updatedAt: Timestamp;
  public readonly lots: readonly PositionLot[];
  /**
   * Исходный суммарный объём позиции.
   *
   * @remarks
   * Сохраняется неизменным через все close()-вызовы для корректного
   * определения статуса PARTIALLY_CLOSED.
   * Увеличивается при addLots() (рост позиции).
   * При создании позиции с нуля = текущему quantity.
   */
  public readonly openedQuantity: Quantity;
  /**
   * Накопленный realized PnL — его ДОКАЗУЕМАЯ часть.
   *
   * @remarks
   * Полон, только если {@link realizedPnLComplete}. Иначе часть количества
   * закрыта операциями без известной себестоимости, и выдавать это число за
   * полный PnL позиции нельзя.
   */
  public readonly realizedPnL: SignedQuantity;
  /** `false` — PnL части закрытий неизвестен; обратно в `true` не возвращается */
  public readonly realizedPnLComplete: boolean;
  /** Инвентарь неизвестного происхождения; `undefined` — его нет */
  public readonly unattributed: UnattributedInventory | undefined;

  /**
   * Derived getter: суммарный объём позиции — лоты и неизвестный инвентарь
   *
   * @returns Quantity.ZERO если нет ни того, ни другого
   *
   * @remarks
   * Вычисляется как sum(lot.quantity) + unattributed.quantity.
   * Изменяется автоматически при создании нового экземпляра после close().
   *
   * @example
   * ```typescript
   * console.log(position.quantity.value().toNumber()); // 100
   * ```
   */
  public get quantity(): Quantity {
    if (this.unattributed === undefined) return this.attributedQuantity;
    return Quantity.of(this.attributedQuantity.value().plus(this.unattributed.quantity.value()));
  }

  /**
   * Количество известного происхождения — сумма лотов.
   *
   * @returns Quantity.ZERO если лотов нет
   *
   * @example
   * ```typescript
   * position.quantity;              // 10
   * position.attributedQuantity;    // 8
   * position.unattributedQuantity;  // 2
   * ```
   */
  public get attributedQuantity(): Quantity {
    if (this.lots.length === 0) {
      return Quantity.ZERO;
    }
    const total = this.lots.reduce(
      (sum, lot) => sum.plus(lot.quantity.value()),
      new Decimal(0)
    );
    return Quantity.of(total);
  }

  /**
   * Количество неизвестного происхождения.
   *
   * @returns Quantity.ZERO если всё количество описано лотами
   *
   * @example
   * ```typescript
   * if (!position.unattributedQuantity.isZero()) {
   *   // себестоимость позиции известна не полностью
   * }
   * ```
   */
  public get unattributedQuantity(): Quantity {
    return this.unattributed?.quantity ?? Quantity.ZERO;
  }

  /**
   * Насколько известна себестоимость текущего количества.
   *
   * @returns COMPLETE / PARTIAL / UNKNOWN; закрытая позиция — COMPLETE
   *
   * @remarks
   * Говорит о ТЕКУЩЕМ количестве. О прошлых закрытиях — {@link realizedPnLComplete}:
   * позиция, распродавшая неизвестный инвентарь, снова COMPLETE, но её
   * накопленный PnL неполон навсегда.
   *
   * @example
   * ```typescript
   * if (position.costBasisStatus !== 'COMPLETE') {
   *   // averageEntryPrice и unrealized PnL неизвестны
   * }
   * ```
   */
  public get costBasisStatus(): PositionCostBasisStatus {
    if (this.unattributed === undefined) return 'COMPLETE';
    return this.lots.length === 0 ? 'UNKNOWN' : 'PARTIAL';
  }

  /**
   * Derived getter: средневзвешенная цена входа всей позиции
   *
   * @returns Цена; `undefined`, если часть количества неизвестного
   *   происхождения; OutcomePrice.MIN у закрытой позиции
   *
   * @remarks
   * Формула: sum(lot.price * lot.qty) / sum(lot.qty)
   *
   * Средняя по одним лотам — цена не всей позиции, а её известной части, и
   * выдавать её за среднюю нельзя: для этого есть
   * {@link attributedAverageEntryPrice}.
   *
   * @example
   * ```typescript
   * // Два лота: 50@0.60 + 50@0.70 → average = 0.65
   * console.log(position.averageEntryPrice?.value().toNumber()); // 0.65
   * ```
   */
  public get averageEntryPrice(): OutcomePrice | undefined {
    if (this.unattributed !== undefined) return undefined;
    return calculateWeightedAveragePrice(this.lots);
  }

  /**
   * Средневзвешенная цена входа ИЗВЕСТНОЙ части позиции.
   *
   * @returns Цена по лотам; `undefined`, если лотов нет
   *
   * @remarks
   * Это не себестоимость позиции: сколько количества она описывает, говорит
   * {@link attributedQuantity}.
   *
   * @example
   * ```typescript
   * // лоты 8 @ 0.50 и ещё 2 неизвестного происхождения
   * position.averageEntryPrice;           // undefined
   * position.attributedAverageEntryPrice; // 0.50 — по 8 из 10
   * ```
   */
  public get attributedAverageEntryPrice(): OutcomePrice | undefined {
    return this.lots.length === 0 ? undefined : calculateWeightedAveragePrice(this.lots);
  }

  /**
   * Приватный конструктор — используйте Position.create()
   *
   * @param params - Параметры позиции
   *
   * @remarks
   * ### Гарантии конструктора:
   * - Сортирует лоты по timestamp ASC — инвариант выполняется для **любого** пути создания
   *   (create, applyClose, addLots). Конструктор — единственная точка контроля инварианта.
   * - Freeze'ит объект (`Object.freeze`) — runtime-защита неизменяемости
   * - `openedQuantity` устанавливается равным текущему quantity если не передан
   * - `updatedAt` defaults to `openedAt` если не передан
   *
   * ### Почему sort в конструкторе, а не только в create()/addLots()?
   * Инвариант "lots всегда ASC" критичен для корректности FIFO.
   * TypeScript не запрещает `new Position(unsortedLots)` внутри пакета —
   * любой новый метод (applyClose, addLots и т.д.) мог бы нарушить порядок.
   * Центральный sort в конструкторе устраняет этот класс ошибок раз и навсегда.
   * Для позиций с типичным числом лотов (10-50) O(n log n) незначимо.
   */
  private constructor(params: PositionParams) {
    this.id = params.id;
    this.accountId = params.accountId;
    this.instrumentId = params.instrumentId;
    this.asset = params.asset;
    this.side = params.side;
    this.openedAt = params.openedAt;
    this.updatedAt = params.updatedAt ?? params.openedAt;
    // Конструктор гарантирует ASC-порядок для всех путей создания
    this.lots = [...params.lots].sort((a, b) => a.timestamp.toNumber() - b.timestamp.toNumber());
    this.realizedPnL = params.realizedPnL ?? SignedQuantity.ZERO;
    this.realizedPnLComplete = params.realizedPnLComplete ?? true;
    this.unattributed = params.unattributed === undefined ? undefined : Object.freeze({ ...params.unattributed });
    // openedQuantity: если не передан — текущий quantity (первое открытие)
    // Примечание: this.lots и this.unattributed уже присвоены выше, поэтому
    // this.quantity работает корректно
    this.openedQuantity = params.openedQuantity ?? this.quantity;
    Object.freeze(this);
  }

  /**
   * Создаёт Position с валидацией обязательных полей и инвариантов лотов
   *
   * @param params - Параметры позиции
   * @returns Result<Position, ValidationError>
   *
   * @remarks
   * ### Валидации:
   * - Обязательные identity-поля: id, accountId, instrumentId, asset, openedAt
   * - Инварианты лотов: все лоты должны иметь quantity > 0
   *
   * ### Валидируемые инварианты:
   * - `openedQuantity >= sum(lots) + unattributed` — если `openedQuantity` передан явно
   * - `unattributed.quantity > 0` и `unattributed.observedAt >= openedAt`
   * - `updatedAt >= openedAt` — если `updatedAt` передан явно
   *
   * quantity и averageEntryPrice не требуют валидации — они вычислены из lots.
   *
   * @throws Не бросает — возвращает Result
   *
   * @example
   * ```typescript
   * const result = Position.create({
   *   id: asPositionId('pos-1')!,
   *   accountId: parseAccountId('venue:POLYMARKET:acc-1')!,
   *   instrumentId: asInstrumentId('token-yes')!,
   *   asset: AssetIdHelpers.USDC,
   *   side: 'LONG',
   *   openedAt: Timestamp.now(),
   *   lots: [lot],
   * });
   * ```
   */
  public static create(params: PositionParams): Result<Position, ValidationError> {
    if (!params.id) {
      return Err(new ValidationError('Position ID is required', { context: { field: 'id' } }));
    }

    if (!params.accountId) {
      return Err(
        new ValidationError('Account ID is required', {
          context: { field: 'accountId', positionId: params.id },
        })
      );
    }

    if (!params.instrumentId) {
      return Err(
        new ValidationError('Instrument ID is required', {
          context: { field: 'instrumentId', positionId: params.id },
        })
      );
    }

    if (!params.asset) {
      return Err(
        new ValidationError('Asset ID is required', {
          context: { field: 'asset', positionId: params.id },
        })
      );
    }

    if (!params.openedAt) {
      return Err(
        new ValidationError('openedAt is required', {
          context: { field: 'openedAt', positionId: params.id },
        })
      );
    }

    if (params.side !== 'LONG' && params.side !== 'SHORT') {
      return Err(
        new ValidationError('Position side must be LONG or SHORT', {
          context: { field: 'side', positionId: params.id, value: params.side },
        })
      );
    }

    // Защита от null/undefined: lots должен быть массивом
    if (!params.lots || !Array.isArray(params.lots)) {
      return Err(
        new ValidationError('lots must be an array', {
          context: { field: 'lots', positionId: params.id },
        })
      );
    }

    // Инвариант лотов: нет пустых лотов (quantity = 0)
    // Пустой лот — признак бага в коде вызывающей стороны.
    // computeClose никогда не производит пустые лоты, поэтому
    // этот check защищает только внешние create()-вызовы.
    const emptyLot = params.lots.find(lot => lot.quantity.isZero());
    if (emptyLot) {
      return Err(
        new ValidationError('Lots must not contain empty lots (zero quantity)', {
          context: { field: 'lots', positionId: params.id },
        })
      );
    }

    // Неизвестный инвентарь: ноль — это его отсутствие, а не запись о нём.
    // Наблюдение раньше открытия позиции описывало бы не её.
    if (params.unattributed !== undefined) {
      if (params.unattributed.quantity.isZero()) {
        return Err(
          new ValidationError('Unattributed inventory must be positive; zero must be absence', {
            context: { field: 'unattributed', positionId: params.id },
          })
        );
      }
      if (params.unattributed.observedAt.isBefore(params.openedAt)) {
        return Err(
          new ValidationError('unattributed.observedAt must be >= openedAt', {
            context: {
              field: 'unattributed',
              observedAt: params.unattributed.observedAt.toNumber(),
              openedAt: params.openedAt.toNumber(),
              positionId: params.id,
            },
          })
        );
      }
    }

    // Инвариант: openedQuantity >= sum(lots) + unattributed
    // Если передан явно — проверяем, что он не меньше текущего quantity.
    // (При rehydration из storage openedQuantity всегда >= quantity по природе операций.)
    if (params.openedQuantity !== undefined) {
      const currentQty = params.lots.reduce(
        (sum, lot) => sum.plus(lot.quantity.value()),
        params.unattributed?.quantity.value() ?? new Decimal(0)
      );
      if (params.openedQuantity.value().lt(currentQty)) {
        return Err(
          new ValidationError('openedQuantity must be >= current quantity (lots and unattributed inventory)', {
            context: {
              field: 'openedQuantity',
              openedQuantity: params.openedQuantity.value().toString(),
              currentQuantity: currentQty.toString(),
              positionId: params.id,
            },
          })
        );
      }
    }

    // Инвариант: updatedAt >= openedAt
    if (params.updatedAt !== undefined) {
      if (params.updatedAt.toNumber() < params.openedAt.toNumber()) {
        return Err(
          new ValidationError('updatedAt must be >= openedAt', {
            context: {
              field: 'updatedAt',
              updatedAt: params.updatedAt.toNumber(),
              openedAt: params.openedAt.toNumber(),
              positionId: params.id,
            },
          })
        );
      }
    }

    return Ok(new Position(params));
  }

  /**
   * Закрывает позицию используя FIFO или LIFO стратегию
   *
   * @param closeQuantity - Количество для закрытия
   * @param closePrice - Цена закрытия
   * @param strategy - 'FIFO' (старые лоты первые) или 'LIFO' (новые первые)
   * @param closedAt - Timestamp операции закрытия (записывается в updatedAt)
   * @returns Result<CloseResult, ValidationError>
   *
   * @remarks
   * ### Алгоритм:
   * 1. Валидация strategy — явная проверка, не implicit else (защита от runtime `as any`)
   * 2. FIFO: `orderedLots = this.lots` (уже отсортированы ASC конструктором)
   * 3. LIFO: `orderedLots = [...this.lots].reverse()` (DESC)
   * 4. `computeClose(orderedLots, side, qty, price)` — pure computation без Position
   * 5. `applyClose(computation, closedAt)` — Entity создаёт новый экземпляр
   *    Конструктор нового Position пересортирует remainingLots → инвариант сохранён.
   *
   * ### Если есть неизвестный инвентарь
   * Вместо шагов 2–4 — `computeMixedClose`: лоты, порядок которых относительно
   * неизвестных токенов не доказать, в остаток не переносятся, а PnL закрытия,
   * задевшего их, — `undefined`. Накопленный `realizedPnL` получает только
   * доказуемую часть, и `realizedPnLComplete` становится `false`.
   *
   * @throws Не бросает — возвращает Result
   *
   * @example
   * ```typescript
   * const result = position.close(
   *   Quantity.of(new Decimal(50)),
   *   OutcomePrice.of(new Decimal(0.75)),
   *   'FIFO',
   *   Timestamp.now(),
   * );
   * if (result.ok) {
   *   const { position: newPosition, realizedPnL } = result.value;
   *   // newPosition.getStatus() === 'PARTIALLY_CLOSED' или 'CLOSED'
   *   // newPosition.updatedAt === closedAt
   * }
   * ```
   */
  public close(
    closeQuantity: Quantity,
    closePrice: OutcomePrice,
    strategy: 'FIFO' | 'LIFO',
    closedAt: Timestamp,
  ): Result<CloseResult, ValidationError> {
    if (strategy !== 'FIFO' && strategy !== 'LIFO') {
      return Err(
        new ValidationError(
          `Invalid close strategy: "${strategy as string}". Must be 'FIFO' or 'LIFO'`,
          { context: { field: 'strategy', value: strategy, positionId: this.id } }
        )
      );
    }

    if (closedAt.toNumber() < this.openedAt.toNumber()) {
      return Err(
        new ValidationError('closedAt must be >= openedAt', {
          context: { field: 'closedAt', value: closedAt.toNumber(), positionId: this.id },
        })
      );
    }

    if (this.unattributed !== undefined) {
      return this.closeMixed(this.unattributed, closeQuantity, closePrice, strategy, closedAt);
    }

    const orderedLots =
      strategy === 'FIFO' ? this.lots : [...this.lots].reverse();

    const computationResult = computeClose(orderedLots, this.side, closeQuantity, closePrice);
    if (!computationResult.ok) {
      return computationResult;
    }

    const newPosition = this.applyClose(computationResult.value, closedAt);
    return Ok({
      position: newPosition,
      realizedPnL: SignedQuantity.of(computationResult.value.totalRealizedPnL),
      closedLots: computationResult.value.closedLots,
    });
  }

  /**
   * Добавляет новые лоты к позиции (рост позиции)
   *
   * @param newLots - Новые лоты для добавления
   * @param addedAt - Timestamp операции добавления (записывается в updatedAt)
   * @returns Result<Position, ValidationError>
   *
   * @remarks
   * ### Алгоритм:
   * 1. Валидация: newLots не пустой, нет лотов с quantity = 0
   * 2. Merge: [...this.lots, ...newLots] (конструктор отсортирует по timestamp ASC)
   * 3. openedQuantity += sum(newLots.quantity) (рост исходного размера)
   * 4. updatedAt = addedAt
   *
   * ### Инварианты:
   * - openedQuantity всегда растёт при addLots()
   * - После addLots() lots отсортированы по timestamp ASC
   *
   * @throws Не бросает — возвращает Result
   *
   * @example
   * ```typescript
   * const moreLots = [newLot1, newLot2];
   * const result = position.addLots(moreLots, Timestamp.now());
   * if (result.ok) {
   *   const grown = result.value;
   *   // grown.openedQuantity > position.openedQuantity
   *   // grown.quantity > position.quantity
   * }
   * ```
   */
  public addLots(
    newLots: readonly PositionLot[],
    addedAt: Timestamp,
  ): Result<Position, ValidationError> {
    if (addedAt.toNumber() < this.openedAt.toNumber()) {
      return Err(
        new ValidationError('addedAt must be >= openedAt', {
          context: { field: 'addedAt', positionId: this.id },
        })
      );
    }

    if (newLots.length === 0) {
      return Err(
        new ValidationError('New lots must not be empty', {
          context: { field: 'newLots', positionId: this.id },
        })
      );
    }

    const emptyLot = newLots.find(lot => lot.quantity.isZero());
    if (emptyLot) {
      return Err(
        new ValidationError('New lots must not contain empty lots (zero quantity)', {
          context: { field: 'newLots', positionId: this.id },
        })
      );
    }

    // Объединяем лоты — конструктор отсортирует
    const mergedLots = [...this.lots, ...newLots];

    // openedQuantity растёт на сумму новых лотов
    const addedQty = newLots.reduce(
      (sum, lot) => sum.plus(lot.quantity.value()),
      new Decimal(0)
    );
    const newOpenedQuantity = Quantity.of(this.openedQuantity.value().plus(addedQty));

    return Ok(
      new Position({
        id: this.id,
        accountId: this.accountId,
        instrumentId: this.instrumentId,
        asset: this.asset,
        side: this.side,
        openedAt: this.openedAt,
        updatedAt: addedAt,
        lots: mergedLots,
        openedQuantity: newOpenedQuantity,
        realizedPnL: this.realizedPnL,
        realizedPnLComplete: this.realizedPnLComplete,
        ...(this.unattributed === undefined ? {} : { unattributed: this.unattributed }),
      })
    );
  }

  /**
   * Принимает количество площадки, изменение которого исполнениями не объяснено.
   *
   * @param quantity - Полное количество, подтверждённое площадкой (может быть нулём)
   * @param observedAt - Момент наблюдения, к которому это количество относится
   * @returns Позиция с этим количеством либо отказ
   * @throws Не бросает — ожидаемые отказы в `Err`
   *
   * @remarks
   * Это НЕ сделка: лот не создаётся, цена не назначается, PnL не считается.
   *
   * ```text
   * больше    лоты сохраняются, разница → неизвестный инвентарь
   * меньше    лоты НЕ сохраняются: какие токены ушли — неизвестно; весь остаток
   *           → неизвестный инвентарь, realizedPnLComplete → false
   * ноль      позиция закрыта, realizedPnLComplete → false
   * столько же → та же позиция
   * ```
   *
   * Наблюдение старше последней сделки или прошлого принятия — отказ: нынешнюю
   * позицию оно не описывает.
   *
   * ### Почему при уменьшении нельзя снять лоты по FIFO
   *
   * FIFO описывает наши ПРОДАЖИ. Здесь продажи нет: токены могли уйти
   * переводом, redeem-ом, merge-ем или сделкой, которой мы не видели, — и могли
   * уйти не «минус 3», а «минус 10 плюс 7». Срезать 3 с головы или с хвоста
   * значило бы объявить себестоимость остатка достоверной без основания.
   * Накопленный `realizedPnL` не обнуляется — он доказан прошлыми сделками, —
   * но полным больше не считается.
   *
   * При росте свидетельства ухода нет: известные лоты остаются, а место
   * неизвестных токенов в очереди FIFO не назначается (`computeMixedClose`).
   *
   * ### `updatedAt` не меняется
   *
   * Это время последней СДЕЛКИ позиции: на него опирается доказательство
   * порядка FIFO при импорте пропущенных исполнений. Момент наблюдения хранит
   * `unattributed.observedAt`, а границу, которая переживает закрытие, —
   * `Portfolio.baseline`.
   *
   * @example
   * ```typescript
   * const grown = position.adoptQuantity(ten, observedAt);   // лоты 8 → 8 + 2 неизвестных
   * const shrunk = position.adoptQuantity(seven, observedAt); // лоты 10 → 7 неизвестных
   * ```
   */
  public adoptQuantity(quantity: Quantity, observedAt: Timestamp): Result<Position, ValidationError> {
    if (observedAt.isBefore(this.updatedAt)) {
      return Err(
        new ValidationError('observedAt must be >= updatedAt: an older observation does not describe this position', {
          context: {
            field: 'observedAt',
            observedAt: observedAt.toNumber(),
            updatedAt: this.updatedAt.toNumber(),
            positionId: this.id,
          },
        })
      );
    }

    if (this.unattributed !== undefined && observedAt.isBefore(this.unattributed.observedAt)) {
      return Err(
        new ValidationError('observedAt must be >= unattributed.observedAt: a newer observation is already adopted', {
          context: {
            field: 'observedAt',
            observedAt: observedAt.toNumber(),
            adoptedAt: this.unattributed.observedAt.toNumber(),
            positionId: this.id,
          },
        })
      );
    }

    const change = quantity.value().minus(this.quantity.value());
    if (change.isZero()) return Ok(this);

    const base = {
      id: this.id,
      accountId: this.accountId,
      instrumentId: this.instrumentId,
      asset: this.asset,
      side: this.side,
      openedAt: this.openedAt,
      updatedAt: this.updatedAt,
      realizedPnL: this.realizedPnL,
    };

    if (change.isPositive()) {
      return Ok(
        new Position({
          ...base,
          lots: this.lots,
          openedQuantity: Quantity.of(this.openedQuantity.value().plus(change)),
          realizedPnLComplete: this.realizedPnLComplete,
          unattributed: { quantity: Quantity.of(this.unattributedQuantity.value().plus(change)), observedAt },
        })
      );
    }

    return Ok(
      new Position({
        ...base,
        lots: [],
        openedQuantity: this.openedQuantity,
        realizedPnLComplete: false,
        ...(quantity.isZero() ? {} : { unattributed: { quantity, observedAt } }),
      })
    );
  }

  /**
   * Закрытие позиции, в которой есть неизвестный инвентарь.
   *
   * @param unattributed - Неизвестный инвентарь позиции
   * @param closeQuantity - Сколько закрывается
   * @param closePrice - Цена закрытия
   * @param strategy - FIFO или LIFO
   * @param closedAt - Момент закрытия (записывается в `updatedAt`)
   * @returns Результат закрытия; PnL — `undefined`, если он не доказуем
   *
   * @remarks
   * Правила — в `computeMixedClose`; здесь только сборка нового экземпляра.
   *
   * @internal
   */
  private closeMixed(
    unattributed: UnattributedInventory,
    closeQuantity: Quantity,
    closePrice: OutcomePrice,
    strategy: 'FIFO' | 'LIFO',
    closedAt: Timestamp,
  ): Result<CloseResult, ValidationError> {
    const closed = computeMixedClose({ lots: this.lots, unattributed, side: this.side, closeQuantity, closePrice, strategy });
    if (!closed.ok) return closed;

    const { remainingLots, remainingUnattributed, provenRealizedPnL, pnlUnknown, closedLots } = closed.value;
    const position = new Position({
      id: this.id,
      accountId: this.accountId,
      instrumentId: this.instrumentId,
      asset: this.asset,
      side: this.side,
      openedAt: this.openedAt,
      updatedAt: closedAt,
      lots: remainingLots,
      openedQuantity: this.openedQuantity,
      realizedPnL: SignedQuantity.of(this.realizedPnL.value().plus(provenRealizedPnL)),
      realizedPnLComplete: this.realizedPnLComplete && !pnlUnknown,
      ...(remainingUnattributed.isZero()
        ? {}
        : { unattributed: { quantity: remainingUnattributed, observedAt: unattributed.observedAt } }),
    });
    return Ok({
      position,
      realizedPnL: pnlUnknown ? undefined : SignedQuantity.of(provenRealizedPnL),
      closedLots,
    });
  }

  /**
   * Применяет результат вычисления закрытия — создаёт новый экземпляр Position
   *
   * @param computation - Результат computeClose()
   * @param closedAt - Timestamp операции закрытия
   * @returns Новый Position с обновлёнными лотами и накопленным realizedPnL
   *
   * @remarks
   * - Накапливает realizedPnL: newPnL = this.realizedPnL + computation.totalRealizedPnL
   * - Сохраняет `openedQuantity` неизменным (исходный размер позиции)
   * - Конструктор нового Position гарантирует ASC-сортировку remainingLots
   * - updatedAt = closedAt (аудит-след операции закрытия)
   *
   * @internal
   */
  private applyClose(computation: LotCloseComputation, closedAt: Timestamp): Position {
    const newRealizedPnL = this.realizedPnL.value().plus(computation.totalRealizedPnL);
    return new Position({
      id: this.id,
      accountId: this.accountId,
      instrumentId: this.instrumentId,
      asset: this.asset,
      side: this.side,
      openedAt: this.openedAt,
      updatedAt: closedAt,
      lots: computation.remainingLots,
      openedQuantity: this.openedQuantity, // сохраняем исходный размер
      realizedPnL: SignedQuantity.of(newRealizedPnL),
      realizedPnLComplete: this.realizedPnLComplete,
    });
  }

  /**
   * Возвращает статус позиции на основе quantity и openedQuantity
   *
   * @returns PositionStatus
   *
   * @remarks
   * ### Логика:
   * - `quantity === 0` → CLOSED (нет ни лотов, ни неизвестного инвентаря)
   * - `quantity < openedQuantity` → PARTIALLY_CLOSED (были закрытия)
   * - `quantity === openedQuantity` → OPEN (закрытий не было)
   *
   * ### Почему не realizedPnL для PARTIALLY_CLOSED?
   * При закрытии по цене входа: `closePrice == entryPrice` → `realizedPnL = 0`,
   * но позиция всё равно частично закрыта.
   * Правильный индикатор — `openedQuantity > quantity`.
   *
   * @example
   * ```typescript
   * // Lot: 100@0.60, close 50@0.60 → realizedPnL=0, status='PARTIALLY_CLOSED' ✓
   * console.log(position.getStatus()); // 'OPEN' | 'PARTIALLY_CLOSED' | 'CLOSED'
   * ```
   */
  public getStatus(): PositionStatus {
    if (this.isClosed()) {
      return 'CLOSED';
    }
    if (this.quantity.value().lt(this.openedQuantity.value())) {
      return 'PARTIALLY_CLOSED';
    }
    return 'OPEN';
  }

  /**
   * Проверяет открыта ли позиция (есть количество)
   *
   * @returns true если есть лоты или инвентарь неизвестного происхождения
   */
  public isOpen(): boolean {
    return !this.isClosed();
  }

  /**
   * Проверяет закрыта ли позиция (нет количества)
   *
   * @returns true если нет ни лотов, ни инвентаря неизвестного происхождения
   */
  public isClosed(): boolean {
    return this.lots.length === 0 && this.unattributed === undefined;
  }

  /**
   * Вычисляет unrealized P&L по текущей рыночной цене
   *
   * @param currentPrice - Текущая рыночная цена
   * @returns Unrealized P&L (ZERO для закрытой позиции); `undefined`, если
   *   себестоимость части количества неизвестна
   *
   * @remarks
   * - LONG: `(currentPrice - averageEntryPrice) * quantity`
   * - SHORT: `-(currentPrice - averageEntryPrice) * quantity`
   *
   * Известная часть — {@link getAttributedUnrealizedPnL}.
   *
   * @example
   * ```typescript
   * const pnl = position.getUnrealizedPnL(OutcomePrice.of(new Decimal(0.75)));
   * // 100 * (0.75 - 0.65) = 10
   * ```
   */
  public getUnrealizedPnL(currentPrice: OutcomePrice): SignedQuantity | undefined {
    return this.unattributed === undefined ? this.getAttributedUnrealizedPnL(currentPrice) : undefined;
  }

  /**
   * Unrealized P&L ИЗВЕСТНОЙ части позиции — по лотам.
   *
   * @param currentPrice - Текущая рыночная цена
   * @returns P&L лотов; ZERO, если лотов нет
   *
   * @remarks
   * Это не PnL позиции: он описывает только {@link attributedQuantity}. У
   * позиции без неизвестного инвентаря совпадает с {@link getUnrealizedPnL}.
   *
   * @example
   * ```typescript
   * // лоты 8 @ 0.50 и 2 неизвестных, цена 0.60
   * position.getUnrealizedPnL(price);           // undefined
   * position.getAttributedUnrealizedPnL(price); // 0.8 — по 8 из 10
   * ```
   */
  public getAttributedUnrealizedPnL(currentPrice: OutcomePrice): SignedQuantity {
    if (this.lots.length === 0) {
      return SignedQuantity.ZERO;
    }

    const priceDiff = currentPrice.value().minus(calculateWeightedAveragePrice(this.lots).value());
    const pnl = priceDiff.times(this.attributedQuantity.value());

    return SignedQuantity.of(this.side === 'LONG' ? pnl : pnl.negated());
  }

  /**
   * Возвращает total P&L (realized + unrealized)
   *
   * @param currentPrice - Текущая рыночная цена
   * @returns Total P&L; `undefined`, если неизвестен unrealized P&L либо
   *   неполон накопленный realized P&L
   *
   * @example
   * ```typescript
   * const total = position.getTotalPnL(OutcomePrice.of(new Decimal(0.75)));
   * // 15 realized + 10 unrealized = 25
   * ```
   */
  public getTotalPnL(currentPrice: OutcomePrice): SignedQuantity | undefined {
    const unrealized = this.getUnrealizedPnL(currentPrice);
    if (unrealized === undefined || !this.realizedPnLComplete) return undefined;
    const total = this.realizedPnL.value().plus(unrealized.value());
    return SignedQuantity.of(total);
  }

  /**
   * Преобразует Position в plain object
   *
   * @returns Record с string для Decimal-полей (сохранение точности)
   *
   * @remarks
   * Decimal-поля (quantity, openedQuantity, averageEntryPrice, realizedPnL) → string.
   * openedAt/updatedAt → number (epoch ms).
   *
   * Неизвестная средняя цена — `null`, а не `'0'`: ноль прочитали бы как цену.
   * `realizedPnL` — доказуемая часть; полна ли она, говорит `realizedPnLComplete`.
   *
   * @example
   * ```typescript
   * const json = position.toJSON();
   * console.log(json.quantity);       // '100' (string)
   * console.log(json.openedQuantity); // '100' (string)
   * console.log(json.openedAt);       // 1705318200000 (number)
   * ```
   */
  public toJSON(): Record<string, unknown> {
    return {
      id: this.id,
      accountId: this.accountId,
      instrumentId: this.instrumentId,
      asset: this.asset,
      side: this.side,
      quantity: this.quantity.value().toString(),
      openedQuantity: this.openedQuantity.value().toString(),
      attributedQuantity: this.attributedQuantity.value().toString(),
      unattributedQuantity: this.unattributedQuantity.value().toString(),
      unattributedObservedAt: this.unattributed?.observedAt.toNumber() ?? null,
      averageEntryPrice: this.averageEntryPrice?.value().toString() ?? null,
      costBasisStatus: this.costBasisStatus,
      openedAt: this.openedAt.toNumber(),
      updatedAt: this.updatedAt.toNumber(),
      status: this.getStatus(),
      realizedPnL: this.realizedPnL.value().toString(),
      realizedPnLComplete: this.realizedPnLComplete,
      lotsCount: this.lots.length,
    };
  }

  /**
   * Строковое представление для логирования
   *
   * @returns Человекочитаемое описание позиции
   *
   * @example
   * ```typescript
   * console.log(position.toString());
   * // "Position[pos-123]: LONG 100/100 @ 0.65 (OPEN)"
   * //                           ↑ qty/openedQty
   * // неизвестная себестоимость: "... LONG 10/10 @ unknown (OPEN)"
   * ```
   */
  public toString(): string {
    return `Position[${this.id}]: ${this.side} ${this.quantity.value().toNumber()}/${this.openedQuantity.value().toNumber()} @ ${this.averageEntryPrice?.value().toString() ?? 'unknown'} (${this.getStatus()})`;
  }
}
