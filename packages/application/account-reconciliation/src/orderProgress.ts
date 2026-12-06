/**
 * Прогресс заявки против площадки: объясняют ли известные исполнения разницу
 * `filledSize`.
 *
 * @remarks
 * Прогресс заявки на площадке (`size_matched`) растёт при матчинге и
 * сохраняется после отмены. Что с ним после `FAILED`, не документировано:
 * площадка может снять долю несостоявшегося исполнения или оставить её.
 * Локальный прогресс складывается из исполнений `fillIds` и прогресса без
 * записи — его даёт импорт внешней заявки, которая пришла с `filledSize`
 * площадки, но без исполнений за ним.
 *
 * Поэтому разница «площадка − локально» объясняется не одной формулой, а
 * назначением каждого известного исполнения заявки:
 *
 * ```text
 * исполнение                         чем может быть
 * CONFIRMED вне fillIds              новое (площадка прибавила) либо уже
 *                                    внутри прогресса без записи
 * в полёте вне fillIds               только внутри прогресса без записи:
 *                                    прогресс по ещё не состоявшимся
 *                                    деньгам план вперёд не учитывает
 * FAILED в fillIds (запись APPLIED   снято площадкой либо оставлено
 *   или уже REVERTED)
 * FAILED вне fillIds                 снято из прогресса без записи либо
 *                                    не учитывается вовсе
 * ```
 *
 * Разница объяснена, если существует назначение, при котором
 *
 * ```text
 * площадка − локально = Σ новых − Σ снятых
 * Σ CONFIRMED внутри + Σ в полёте + Σ снятых вне fillIds ≤ прогресс без записи
 * ```
 *
 * План от выбора назначения не зависит: заявка получает `filledSize`
 * площадки, её `fillIds` — оставшиеся живые и импортированные исполнения, а
 * резерв меняется на разницу прогресса. Поэтому достаточно СУЩЕСТВОВАНИЯ
 * назначения, а не его выбора. Им пользуются и matcher (класс расхождения
 * заявки), и планировщик (можно ли привести заявку к площадке).
 */
import type { AccountFillRecord } from '@polymarket/account-state';
import { findFillFactDifference, type Fill, type TradeStatus } from '@polymarket/fill';
import type { Order } from '@polymarket/order';
import { Quantity } from '@polymarket/value-objects';

/** Десятичное значение количества — то, что возвращает `Quantity.value()`. */
type Amount = ReturnType<Quantity['value']>;

/**
 * Предел различных сумм одного списка исполнений.
 *
 * @remarks
 * Перебор экспоненциален по числу исполнений с разными размерами и
 * квадратичен по числу сумм двух списков; у одной заявки в окне их единицы.
 * Очевидное назначение («все подтверждённые новые, ничего не снято»)
 * проверяется до перебора и предела не знает. За пределом разница считается
 * необъяснённой.
 */
const MAX_PROGRESS_SUMS = 256;

/** Исполнение площадки со статусом сделки. */
export interface VenueFillState {
  /** Canonical факт исполнения */
  readonly fill: Fill;
  /** Статус сделки на площадке */
  readonly tradeStatus: TradeStatus;
}

/** Известные исполнения одной заявки, разложенные по тому, чем они могут быть. */
export interface OrderProgressEvidence {
  /**
   * Прогресс без записи: `filledSize` минус размеры записей `fillIds`;
   * `undefined`, если у какого-то `fillId` записи нет или записи больше
   * прогресса.
   */
  readonly unattributed: Amount | undefined;
  /** `CONFIRMED` исполнения заявки на площадке вне `fillIds` */
  readonly confirmedOutside: readonly Fill[];
  /** Исполнения заявки в полёте (`MATCHED` / `MINED` / `RETRYING`) вне `fillIds` */
  readonly inFlightOutside: readonly Fill[];
  /**
   * Исполнения `fillIds` с записью `APPLIED`, которые площадка назвала
   * `FAILED`: их откат ещё впереди
   */
  readonly failedCounted: readonly Fill[];
  /**
   * Исполнения `fillIds` с записью `REVERTED`, которые площадка назвала
   * `FAILED`: деньги уже откачены, а прогресс заявка ещё учитывает (так
   * оставляет живой `FILL_REVERTED` без новой заявки)
   */
  readonly revertedCounted: readonly Fill[];
  /** `FAILED` исполнения заявки вне `fillIds`: записи нет или она `REVERTED` */
  readonly failedOutside: readonly Fill[];
}

/**
 * Раскладывает известные исполнения заявки.
 *
 * @param order - Локальная заявка
 * @param localFills - Локальные записи по строке `FillId`
 * @param venueFills - Исполнения площадки (окно `recentFills`)
 * @returns Свидетельства по заявке
 * @throws Не бросает
 *
 * @remarks
 * Исполнение с записью, факты которой расходятся с площадкой, свидетельством
 * не считается: это конфликт фактов, а не судьба исполнения. `FAILED` вне
 * `fillIds` с живой записью (`APPLIED`/`CONFIRMED`) — тоже нет: прогресс
 * заявки его не учёл, и снять из прогресса нечего.
 *
 * @example
 * ```typescript
 * const evidence = orderProgressEvidence(order, localFills, venueFills.values());
 * evidence.failedCounted.length; // 1 — f учтён заявкой и FAILED
 * ```
 */
export function orderProgressEvidence(
  order: Order,
  localFills: ReadonlyMap<string, AccountFillRecord>,
  venueFills: Iterable<VenueFillState>,
): OrderProgressEvidence {
  const counted = new Set(order.fillIds.map(String));
  const confirmedOutside: Fill[] = [];
  const inFlightOutside: Fill[] = [];
  const failedCounted: Fill[] = [];
  const revertedCounted: Fill[] = [];
  const failedOutside: Fill[] = [];
  for (const { fill, tradeStatus } of venueFills) {
    if (String(fill.orderId) !== String(order.id)) continue;
    const key = String(fill.id);
    const record = localFills.get(key);
    if (record !== undefined && findFillFactDifference(record.fill, fill) !== undefined) continue;
    if (counted.has(key)) {
      if (tradeStatus === 'FAILED' && record?.status === 'APPLIED') failedCounted.push(fill);
      if (tradeStatus === 'FAILED' && record?.status === 'REVERTED') revertedCounted.push(fill);
      continue;
    }
    if (tradeStatus === 'FAILED') {
      if (record === undefined || record.status === 'REVERTED') failedOutside.push(fill);
    } else if (tradeStatus === 'CONFIRMED') {
      confirmedOutside.push(fill);
    } else {
      inFlightOutside.push(fill);
    }
  }
  return {
    unattributed: unattributedProgress(order, localFills),
    confirmedOutside,
    inFlightOutside,
    failedCounted,
    revertedCounted,
    failedOutside,
  };
}

/**
 * Прогресс заявки, за которым нет локальной записи исполнения.
 *
 * @param order - Локальная заявка
 * @param localFills - Локальные записи по строке `FillId`
 * @returns `filledSize` минус размеры записей её `fillIds` (записи всех
 *   статусов), либо `undefined`, если у какого-то `fillId` записи нет или
 *   записи больше прогресса
 * @throws Не бросает
 *
 * @remarks
 * Такой прогресс появляется у внешней заявки (импорт берёт `filledSize`
 * площадки) и у заявки, долю исполнения которой площадка оставила после
 * `FAILED`. Без записи у `fillId` разделить прогресс нельзя — `undefined`.
 *
 * @example
 * ```typescript
 * unattributedProgress(imported, localFills); // 5 — внешняя заявка с прогрессом 5
 * ```
 */
export function unattributedProgress(order: Order, localFills: ReadonlyMap<string, AccountFillRecord>): Amount | undefined {
  let recorded = Quantity.ZERO.value();
  for (const fillId of order.fillIds) {
    const record = localFills.get(String(fillId));
    if (record === undefined) return undefined;
    recorded = recorded.plus(record.fill.size.value());
  }
  const left = order.filledSize.value().minus(recorded);
  return left.isNegative() ? undefined : left;
}

/**
 * Объясняют ли известные исполнения разницу прогресса заявки.
 *
 * @param local - Локальный `filledSize`
 * @param venue - `filledSize` площадки
 * @param evidence - Свидетельства по заявке
 * @returns `true`, если существует назначение исполнений (см. описание
 *   модуля), при котором `venue − local = Σ новых − Σ снятых` и прогресса без
 *   записи хватает
 * @throws Не бросает
 *
 * @remarks
 * Алгоритм — сначала очевидное назначение (все `CONFIRMED` вне `fillIds`
 * новые, ничего не снято), затем перебор сумм подмножеств: новые среди
 * `CONFIRMED` вне `fillIds` (a), снятые среди `FAILED` вне `fillIds` (b_out)
 * и снятые среди учтённых `FAILED` — откат впереди или уже позади (b_in). Для каждой пары (a, b_out), при которой
 * прогресса без записи хватает на остальное, нужна сумма
 * `b_in = a − b_out − (venue − local)`. Прогресс без записи неизвестен
 * (`fillId` без записи) — считается нулевым: тогда ничего не может быть
 * «уже внутри». Различных сумм больше {@link MAX_PROGRESS_SUMS} — разница
 * не объяснена.
 *
 * @example
 * ```typescript
 * // локально 5 без записи; f 5 стал CONFIRMED; площадка 5 → f уже внутри
 * progressExplained(qty5, qty5, evidence); // true
 * ```
 */
export function progressExplained(local: Quantity, venue: Quantity, evidence: OrderProgressEvidence): boolean {
  const room = evidence.unattributed ?? Quantity.ZERO.value();
  const confirmed = total(evidence.confirmedOutside);
  const inFlight = total(evidence.inFlightOutside);
  const difference = venue.value().minus(local.value());
  // Очевидное назначение: все подтверждённые новые, ничего не снято.
  if (difference.equals(confirmed) && inFlight.lte(room)) return true;

  const added = sums(evidence.confirmedOutside);
  const droppedOutside = sums(evidence.failedOutside);
  const droppedCounted = sums([...evidence.failedCounted, ...evidence.revertedCounted]);
  if (added === undefined || droppedOutside === undefined || droppedCounted === undefined) return false;
  for (const fresh of added.values()) {
    for (const outside of droppedOutside.values()) {
      const inside = confirmed.minus(fresh).plus(inFlight).plus(outside);
      if (inside.greaterThan(room)) continue;
      if (droppedCounted.has(fresh.minus(outside).minus(difference).toString())) return true;
    }
  }
  return false;
}

/**
 * Все различные суммы размеров подмножеств исполнений (включая пустое).
 *
 * @param fills - Исполнения
 * @returns Суммы по десятичной строке либо `undefined` за пределом
 *   {@link MAX_PROGRESS_SUMS}
 * @throws Не бросает
 *
 * @example
 * ```typescript
 * sums([f5, g10]); // 0, 5, 10, 15
 * ```
 */
function sums(fills: readonly Fill[]): ReadonlyMap<string, Amount> | undefined {
  const zero = Quantity.ZERO.value();
  let found = new Map<string, Amount>([[zero.toString(), zero]]);
  for (const fill of fills) {
    const next = new Map(found);
    for (const sum of found.values()) {
      const grown = sum.plus(fill.size.value());
      next.set(grown.toString(), grown);
    }
    if (next.size > MAX_PROGRESS_SUMS) return undefined;
    found = next;
  }
  return found;
}

/**
 * Сумма размеров исполнений.
 *
 * @param fills - Исполнения
 * @returns Сумма
 * @throws Не бросает
 *
 * @example
 * ```typescript
 * total([f5, g10]); // 15
 * ```
 */
function total(fills: readonly Fill[]): Amount {
  return fills.reduce((sum, fill) => sum.plus(fill.size.value()), Quantity.ZERO.value());
}
