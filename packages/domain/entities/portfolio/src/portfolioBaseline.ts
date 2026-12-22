/**
 * Authoritative-граница портфеля: что уже учтено фактом площадки, а не историей.
 *
 * @remarks
 * Обычно портфель — сумма известных операций. Но если площадка устойчиво
 * сообщает другое количество, а исполнений, которые его объясняют, нет,
 * портфель принимает само количество (`Portfolio.adoptCollateralTotal`,
 * `Portfolio.adoptInstrumentQuantity`). С этого момента эффект ЛЮБОГО более
 * раннего исполнения может быть уже внутри принятой величины:
 *
 * ```text
 * локально 8 → площадка 10, принято 10 → доходит настоящая покупка 2
 * 10 + 2 = 12 — одна и та же покупка учтена дважды
 * ```
 *
 * Граница запоминает момент наблюдения. Исполнение не позже неё не применяется
 * и не откатывается обычным путём — пока площадка не докажет, что его эффекта
 * в принятой величине нет.
 *
 * ### Почему граница живёт в портфеле, а не в позиции
 *
 * Закрытая позиция удаляется из портфеля. Граница обязана её пережить: после
 * «10 → 0 (redeem)» опоздавшая продажа тех же токенов так же опасна, как
 * опоздавшая покупка после «8 → 10». По той же причине здесь хранится неполнота
 * realized PnL закрытых позиций.
 *
 * ### Почему граница — момент, а не список исполнений
 *
 * Учтённых исполнений мы не знаем — в этом и состоит проблема. Известно только
 * время: всё, что вошло в принятую величину, исполнено не позже, чем её
 * прочитали. Поэтому граница стоит не раньше конца подтверждающего чтения (с
 * запасом на расхождение часов): отвергнутую лишнюю сделку разберёт сверка, а
 * пропущенная исказила бы баланс.
 *
 * @example
 * ```typescript
 * fillPrecedesBaseline(portfolio.baseline, instrumentId, fill.timestamp);
 * // 'INSTRUMENT' | 'COLLATERAL' | undefined
 * ```
 */
import type { InstrumentId } from '@polymarket/ids';
import type { Timestamp } from '@polymarket/timestamp';

/** Граница одного инструмента. */
export interface InstrumentBaseline {
  /** Исполненное не позже этого момента могло войти в принятое последним количество */
  readonly observedAt: Timestamp;
  /**
   * Полон ли realized PnL уже ЗАКРЫТЫХ позиций этого инструмента.
   *
   * @remarks
   * `false` — позиция, закрывшаяся с неизвестным PnL, из портфеля удалена, а
   * неполнота осталась. В `true` не возвращается.
   */
  readonly realizedPnLComplete: boolean;
}

/** Границы портфеля: денег и каждого инструмента. */
export interface PortfolioBaseline {
  /**
   * Исполненное не позже этого момента могло войти в принятый полный collateral;
   * `undefined` — он не принимался
   */
  readonly collateralObservedAt: Timestamp | undefined;
  /** Границы инструментов, количество которых когда-либо принималось */
  readonly instruments: ReadonlyMap<InstrumentId, InstrumentBaseline>;
}

/** Портфель, в котором ничего не принималось: вся величина — сумма операций. */
export const EMPTY_PORTFOLIO_BASELINE: PortfolioBaseline = Object.freeze({
  collateralObservedAt: undefined,
  instruments: new Map<InstrumentId, InstrumentBaseline>(),
});

/**
 * Какая граница стоит не раньше исполнения.
 *
 * @param baseline - Границы портфеля
 * @param instrumentId - Инструмент исполнения
 * @param executedAt - Время исполнения на площадке
 * @returns `INSTRUMENT` — принято количество этого инструмента; `COLLATERAL` —
 *   приняты только деньги; `undefined` — исполнение позже всех границ
 *
 * @remarks
 * Деньги затрагивает любое исполнение, поэтому граница collateral относится ко
 * всем инструментам. Совпадение моментов — «не позже»: порядок внутри одного
 * момента неизвестен, а время сделки площадки округлено до секунды вниз.
 *
 * @example
 * ```typescript
 * if (fillPrecedesBaseline(baseline, instrumentId, fill.timestamp) !== undefined) {
 *   // эффект исполнения может быть уже учтён
 * }
 * ```
 */
export function fillPrecedesBaseline(
  baseline: PortfolioBaseline,
  instrumentId: InstrumentId,
  executedAt: Timestamp,
): 'INSTRUMENT' | 'COLLATERAL' | undefined {
  const instrument = baseline.instruments.get(instrumentId);
  if (instrument !== undefined && !executedAt.isAfter(instrument.observedAt)) return 'INSTRUMENT';
  if (baseline.collateralObservedAt !== undefined && !executedAt.isAfter(baseline.collateralObservedAt)) {
    return 'COLLATERAL';
  }
  return undefined;
}

/**
 * Границы двух портфелей совпадают.
 *
 * @param a - Первая граница
 * @param b - Вторая граница
 * @returns `true`, если равны все моменты и признаки полноты
 *
 * @example
 * ```typescript
 * samePortfolioBaseline(portfolio.baseline, corrected.baseline);
 * ```
 */
export function samePortfolioBaseline(a: PortfolioBaseline, b: PortfolioBaseline): boolean {
  if (!sameMoment(a.collateralObservedAt, b.collateralObservedAt)) return false;
  if (a.instruments.size !== b.instruments.size) return false;
  for (const [instrumentId, left] of a.instruments) {
    const right = b.instruments.get(instrumentId);
    if (right === undefined || !left.observedAt.equals(right.observedAt)) return false;
    if (left.realizedPnLComplete !== right.realizedPnLComplete) return false;
  }
  return true;
}

/** Чем граница следующего состояния отличается от текущей. */
export interface PortfolioBaselineDifference {
  /** `COLLATERAL` либо инструмент */
  readonly subject: string;
  /**
   * `REGRESSED` — граница потеряна или сдвинута назад; `ADVANCED` — сдвинута
   * вперёд или появилась
   */
  readonly direction: 'REGRESSED' | 'ADVANCED';
}

/**
 * Первое отличие границы следующего портфеля от текущей.
 *
 * @param current - Граница текущего состояния
 * @param next - Граница состояния, которое предлагают записать
 * @param direction - Какое отличие искать; по умолчанию любое
 * @returns Отличие в каноническом порядке (collateral, затем инструменты) либо
 *   `undefined`
 *
 * @remarks
 * Двигать границу вправе только сверка, и только вперёд. Портфель без
 * известной границы посчитан от состояния ДО коррекции: записать его значило
 * бы молча отменить и саму коррекцию, и защиту от повторного учёта.
 *
 * Исчезнувшая неполнота realized PnL — тоже регресс: известным прошлое не
 * становится.
 *
 * @example
 * ```typescript
 * const lost = findBaselineDifference(account.portfolio.baseline, incoming.baseline, 'REGRESSED');
 * if (lost !== undefined) return Err(...); // портфель события устарел
 * ```
 */
export function findBaselineDifference(
  current: PortfolioBaseline,
  next: PortfolioBaseline,
  direction?: PortfolioBaselineDifference['direction'],
): PortfolioBaselineDifference | undefined {
  const wanted = (found: PortfolioBaselineDifference['direction'] | undefined): boolean =>
    found !== undefined && (direction === undefined || found === direction);

  const collateral = momentDirection(current.collateralObservedAt, next.collateralObservedAt);
  if (collateral !== undefined && wanted(collateral)) return { subject: 'COLLATERAL', direction: collateral };

  const instruments = [...new Set([...current.instruments.keys(), ...next.instruments.keys()])].sort();
  for (const instrumentId of instruments) {
    const before = current.instruments.get(instrumentId);
    const after = next.instruments.get(instrumentId);
    const moved =
      before?.realizedPnLComplete === false && after?.realizedPnLComplete !== false
        ? 'REGRESSED'
        : momentDirection(before?.observedAt, after?.observedAt);
    if (moved !== undefined && wanted(moved)) return { subject: String(instrumentId), direction: moved };
  }
  return undefined;
}

/**
 * Куда сдвинулся момент границы.
 *
 * @param before - Момент до
 * @param after - Момент после
 * @returns Направление либо `undefined`, если момент не изменился
 */
function momentDirection(
  before: Timestamp | undefined,
  after: Timestamp | undefined,
): PortfolioBaselineDifference['direction'] | undefined {
  if (sameMoment(before, after)) return undefined;
  if (after === undefined) return 'REGRESSED';
  return before !== undefined && after.isBefore(before) ? 'REGRESSED' : 'ADVANCED';
}

/** Два возможно отсутствующих момента совпадают. */
function sameMoment(a: Timestamp | undefined, b: Timestamp | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.equals(b);
}
