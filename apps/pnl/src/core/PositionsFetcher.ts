/**
 * Загрузчик позиций с PnL, посчитанным площадкой.
 *
 * @remarks
 * Заменяет прежний `MarketEnricher`, который дотягивал resolved-статус рынка
 * по одному запросу на `conditionId` — только чтобы наша формула могла
 * досчитать `redeem_value`.
 *
 * Теперь этого шага нет вовсе: публичный Data API отдаёт позицию сразу с
 * `realizedPnl`, `avgPrice`, `totalBought` и `curPrice`. Это авторитетный
 * источник — ровно то число, которое показывает сайт, уже с учётом комиссий.
 *
 * **Почему больше не считаем PnL сами.** Прежняя формула воспроизводила
 * комиссию по `feeRateBps` из аутентифицированного эндпоинта. Публичный
 * контур ставку не отдаёт, а подставлять предполагаемую — значит тихо
 * разойтись с реальностью на величину, которую никто не заметит в отчёте.
 * Лучше взять число площадки, чем правдоподобно ошибиться.
 *
 * Ограничение API: ни `listClosedPositions`, ни `listPositions` не принимают
 * период. Отбор по датам делается здесь, после загрузки.
 *
 * @example
 * ```typescript
 * const fetcher = new PositionsFetcher(createPublicClient(), logger);
 * const { positions, skipped } = await fetcher.fetchAll({ wallet, fromTs, toTs });
 * ```
 */

import type { ILogger } from '@polymarket/logger';
import type { createPublicClient } from '@polymarket/client';
import { money, price, quantity, timestamp } from './vo.js';
import type { PositionPnl } from '../types.js';

/** Узкий порт: два метода из всего клиента. */
export type PositionsClient = Pick<
  ReturnType<typeof createPublicClient>,
  'listClosedPositions' | 'listPositions'
>;

/** Цена, выше которой исход считается выигравшим. */
const WINNING_PRICE = 0.99;

/** Позиция SDK: общие поля закрытой и открытой. */
type SdkPosition = {
  readonly conditionId?: unknown;
  readonly tokenId?: unknown;
  readonly title?: string | null;
  readonly outcome?: string | null;
  readonly outcomeIndex?: number | null;
  readonly avgPrice?: unknown;
  readonly totalBought?: unknown;
  readonly realizedPnl?: unknown;
  readonly curPrice?: unknown;
  readonly timestamp?: unknown;
  readonly endDate?: string | null;
  /** Slug рынка у площадки — по нему опознаётся семейство и ставка комиссии */
  readonly slug?: string | null;
  /** Slug события у площадки */
  readonly eventSlug?: string | null;
};

/** Результат загрузки позиций. */
export interface PositionsFetchResult {
  /** Позиции, пригодные для отчёта */
  readonly positions: PositionPnl[];
  /** Сколько позиций пропущено из-за неполных данных */
  readonly skipped: number;
}

/**
 * Конечное число из vendor-значения.
 *
 * @param value - Число либо десятичная строка SDK; `null`/отсутствие допустимы
 * @returns Число либо `undefined`, если значения нет или оно не конечно
 * @throws Не бросает
 *
 * @example
 * ```typescript
 * finite('0.53'); // 0.53
 * finite(null);   // undefined — а не 0
 * ```
 */
function finite(value: unknown): number | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : undefined;
}

/** Параметры запроса позиций. */
export interface FetchPositionsParams {
  /** Адрес кошелька */
  wallet: string;
  /** Начало периода в секундах Unix */
  fromTs: number;
  /** Конец периода в секундах Unix */
  toTs: number;
  /** Включать ли ещё не закрытые позиции. По умолчанию `false`. */
  includeOpen?: boolean;
}

/**
 * Загружает позиции пользователя с их реализованным PnL.
 */
export class PositionsFetcher {
  /**
   * @param _client - Публичный клиент SDK (`createPublicClient()`)
   * @param _logger - Логгер
   */
  constructor(
    private readonly _client: PositionsClient,
    private readonly _logger: ILogger
  ) {}

  /**
   * Загружает закрытые (и опционально открытые) позиции за период.
   *
   * Алгоритм:
   * 1. Итерируем `listClosedPositions()` — курсор ведёт SDK.
   * 2. Проверяем полноту строки (см. {@link PositionsFetcher._readPosition}):
   *    неполная позиция пропускается и считается, а не превращается в нули.
   * 3. Отбираем по `timestamp` в границах периода (API периода не знает).
   * 4. Если запрошено — добавляем открытые позиции из `listPositions()`;
   *    у них нет момента закрытия, поэтому по периоду они не фильтруются.
   *
   * @param params - Кошелёк, границы периода и флаг открытых позиций
   * @returns Позиции, отсортированные по времени закрытия, и число
   *   пропущенных из-за неполных данных
   * @throws {Error} При сетевом сбое или отказе API
   *
   * @example
   * ```typescript
   * const { positions, skipped } = await fetcher.fetchAll({ wallet, fromTs, toTs });
   * const withOpen = await fetcher.fetchAll({ wallet, fromTs, toTs, includeOpen: true });
   * ```
   */
  async fetchAll(params: FetchPositionsParams): Promise<PositionsFetchResult> {
    const fromMs = params.fromTs * 1000;
    const toMs = params.toTs * 1000;

    this._logger.info('Fetching closed positions', { wallet: params.wallet });

    const result: PositionPnl[] = [];
    const skipped = new Map<string, number>();
    const skip = (reason: string): void => void skipped.set(reason, (skipped.get(reason) ?? 0) + 1);
    let scanned = 0;

    for await (const page of this._client.listClosedPositions({ user: params.wallet })) {
      for (const p of page.items) {
        scanned += 1;
        // Строка с валидным моментом закрытия вне периода к отчёту не
        // относится — её прочие поля не проверяются и в «пропущенные» она не
        // попадает. Иначе майская позиция без `curPrice` объявляла бы неполным
        // июньский отчёт. Строки без момента и неполные строки периода
        // считаются как раньше.
        const knownClosedAtMs = finite(p.timestamp);
        if (knownClosedAtMs !== undefined && (knownClosedAtMs < fromMs || knownClosedAtMs > toMs)) continue;
        const read = this._readPosition(p, true);
        if (typeof read === 'string') {
          skip(read);
          continue;
        }
        const closedAtMs = read.closedAt?.toNumber() ?? Number.NaN;
        if (closedAtMs < fromMs || closedAtMs > toMs) continue;
        result.push(read);
      }
    }

    this._logger.info(`Closed positions: ${result.length} in period (${scanned} scanned)`);

    if (params.includeOpen === true) {
      let open = 0;
      for await (const page of this._client.listPositions({ user: params.wallet })) {
        for (const p of page.items) {
          const read = this._readPosition(p, false);
          if (typeof read === 'string') {
            skip(read);
            continue;
          }
          open += 1;
          result.push(read);
        }
      }
      this._logger.info(`Open positions: ${open}`);
    }

    const skippedTotal = [...skipped.values()].reduce((sum, count) => sum + count, 0);
    if (skippedTotal > 0) {
      this._logger.warn(`Skipped ${skippedTotal} positions with missing data`, Object.fromEntries(skipped));
    }

    result.sort(
      (a, b) => (a.closedAt?.toNumber() ?? Infinity) - (b.closedAt?.toNumber() ?? Infinity)
    );
    return { positions: result, skipped: skippedTotal };
  }

  /**
   * Переводит позицию SDK в нашу, если её данных достаточно для отчёта.
   *
   * @param p - Позиция SDK (закрытая или открытая)
   * @param closed - Закрытая позиция (`listClosedPositions`)
   * @returns Позиция либо причина пропуска
   * @throws Не бросает
   *
   * @remarks
   * Схема SDK допускает `null`/отсутствие любого поля. Раньше пробелы
   * превращались в числа: `Number(undefined)` = NaN проходил проверку периода
   * и ронял весь отчёт на преобразовании времени, `Number(null)` = 0 молча
   * выбрасывал позицию, `curPrice`/`realizedPnl` `null` давали «проигравший
   * токен» и $0, `avgPrice` `null` — цену 0.0001, а позиции без `conditionId`
   * сливались под ключом `''`. Теперь неполная позиция пропускается с
   * причиной: итоги не выдают отсутствие данных за расчёт.
   *
   * @example
   * ```typescript
   * const read = this._readPosition(item, true); // 'missing timestamp' | PositionPnl
   * ```
   */
  private _readPosition(p: SdkPosition, closed: boolean): PositionPnl | string {
    const conditionId = p.conditionId ?? undefined;
    if (conditionId === undefined || String(conditionId).length === 0) return 'missing conditionId';
    const tokenId = p.tokenId ?? undefined;
    if (tokenId === undefined || String(tokenId).length === 0) return 'missing tokenId';
    const realizedPnl = finite(p.realizedPnl);
    if (realizedPnl === undefined) return 'missing realizedPnl';
    const curPrice = finite(p.curPrice);
    if (curPrice === undefined) return 'missing curPrice';
    const avgPrice = finite(p.avgPrice);
    if (avgPrice === undefined) return 'missing avgPrice';
    const totalBought = finite(p.totalBought);
    if (totalBought === undefined) return 'missing totalBought';
    let closedAt: PositionPnl['closedAt'];
    if (closed) {
      const closedAtMs = finite(p.timestamp);
      if (closedAtMs === undefined) return 'missing timestamp';
      closedAt = timestamp(closedAtMs);
    }
    return {
      conditionId: String(conditionId),
      tokenId: String(tokenId),
      title: p.title ?? '',
      outcome: p.outcome ?? '',
      outcomeIndex: p.outcomeIndex ?? undefined,
      avgPrice: price(avgPrice),
      totalBought: quantity(totalBought),
      // Закрытая позиция несёт исход, а не цену: вендорские 1/0 — это
      // выплата, следствие резолюции. Открытая ещё торгуется — здесь
      // настоящая котировка.
      valuation: closed
        ? { state: 'SETTLED', won: curPrice >= WINNING_PRICE }
        : { state: 'OPEN', price: price(curPrice) },
      realizedPnl: money(realizedPnl),
      closed,
      ...(closedAt !== undefined ? { closedAt } : {}),
      endDate: p.endDate ?? undefined,
      ...(typeof p.slug === 'string' && p.slug.length > 0 ? { slug: p.slug } : {}),
      ...(typeof p.eventSlug === 'string' && p.eventSlug.length > 0 ? { eventSlug: p.eventSlug } : {}),
    };
  }
}
