/**
 * Ставка taker-комиссии рынков отчёта.
 *
 * @remarks
 * ### Почему ставку нельзя взять из сделки
 *
 * Аутентифицированный эндпоинт сделок отдаёт `feeRateBps: "0"` — поле не
 * заполняется, а поля `amount` (реально перемещённого USDC) у него нет.
 * Комиссию на этом пути можно только МОДЕЛИРОВАТЬ по формуле площадки, и
 * ставка в ней — знание о рынке: Polymarket назначает её по семейству рынков.
 * Раньше отчёт применял крипто-ставку ко ВСЕМ сделкам: у рынка без комиссии
 * (или с другой ставкой) `usdcSize` и `feeUsdc` расходились с реальностью.
 *
 * ### Что мы знаем, а чего нет
 *
 * Ставка известна только для семейства, которое мы опознаём по
 * vendor-идентификатору рынка: крипто Up/Down. Его ставка —
 * {@link POLYMARKET_CRYPTO_TAKER_FEE_RATE} (подтверждена замером на 2898
 * реальных сделках, см. `@polymarket/fill/polymarket-fee`). Для любого другого
 * рынка ставка НЕИЗВЕСТНА: резолвер отвечает отказом, и комиссия сделки в
 * отчёте — `null` («—»), а не подставленная крипто-ставка и не ноль.
 *
 * Семейство определяется по slug, который отдаёт площадка, а не по заголовку,
 * и только для известного крипто-актива ({@link CRYPTO_ASSET_PREFIX}):
 *
 * ```text
 * рынок    {asset}-updown-{окно}-{epoch}   btc-updown-15m-1774231200
 * событие  {asset}-up-or-down-{…}          bitcoin-up-or-down-august-19-8am-et
 * ```
 *
 * Обе формы взяты из реальных ответов площадки (фикстуры репозитория).
 * Позиции отчёта несут slug рынка и события, поэтому резолвер строится из
 * них: сделки рынков без позиции в периоде в отчёт всё равно не попадают.
 *
 * Резолвер реализует общий порт `PolymarketTakerFeeRateResolver`
 * (`@polymarket/fill`) — тот же контракт, что у приватного WS и REST-источника
 * аккаунта: ставка ДОЛЕЙ по condition id, неизвестный рынок — `Err`.
 */
import type { PolymarketTakerFeeRateResolver } from '@polymarket/fill';
import { POLYMARKET_CRYPTO_TAKER_FEE_RATE } from '@polymarket/fill/polymarket-fee';
import type { MarketId } from '@polymarket/ids';
import { Err, Ok } from '@polymarket/result';
import type { Result } from '@polymarket/result';
import type { PositionPnl } from '../types.js';

/**
 * Префиксы крипто-активов в slug-ах Up/Down площадки.
 *
 * @remarks
 * Префикс обязателен: `-up-or-down-` и `-updown-` сами по себе не доказывают
 * крипто-семейство (`politics-up-or-down-2026` получил бы крипто-ставку).
 * Список — активы серий Up/Down площадки в коротком и полном написании.
 * Незнакомый актив даёт «ставка неизвестна» (комиссия «—»), а не ошибку суммы,
 * поэтому новый актив достаточно дописать сюда вместе с тестом.
 */
const CRYPTO_ASSET_PREFIX = '(?:btc|bitcoin|eth|ethereum|sol|solana|xrp|ripple|doge|dogecoin|bnb|hype|hyperliquid)';

/** Slug рынка крипто Up/Down: `btc-updown-15m-1774231200`, `eth-updown-hourly-1774231200`. */
const CRYPTO_UP_DOWN_MARKET_SLUG = new RegExp(`^${CRYPTO_ASSET_PREFIX}-updown-[a-z0-9]+-\\d+$`);

/** Slug события крипто Up/Down: `bitcoin-up-or-down-august-19-8am-et`, `btc-up-or-down-5m`. */
const CRYPTO_UP_DOWN_EVENT_SLUG = new RegExp(`^${CRYPTO_ASSET_PREFIX}-up-or-down-[a-z0-9-]+$`);

/**
 * Относится ли рынок к семейству крипто Up/Down по slug-ам площадки.
 *
 * @param slug - Slug рынка
 * @param eventSlug - Slug события
 * @returns `true`, если хотя бы один slug имеет форму семейства
 *
 * @example
 * ```typescript
 * isCryptoUpDownSlug('btc-updown-15m-1774231200', undefined); // true
 * isCryptoUpDownSlug('will-trump-win-2028', 'presidential-election-2028'); // false
 * ```
 */
export function isCryptoUpDownSlug(slug: string | undefined, eventSlug: string | undefined): boolean {
  return (
    (slug !== undefined && CRYPTO_UP_DOWN_MARKET_SLUG.test(slug)) ||
    (eventSlug !== undefined && CRYPTO_UP_DOWN_EVENT_SLUG.test(eventSlug))
  );
}

/**
 * Ставки taker-комиссии рынков отчёта: известна только для крипто Up/Down.
 *
 * @example
 * ```typescript
 * const rates = ReportTakerFeeRates.fromPositions(positions);
 * const rate = rates.getTakerFeeRate(marketId); // Ok(0.07) | Err(unknown market)
 * ```
 */
export class ReportTakerFeeRates implements PolymarketTakerFeeRateResolver {
  /**
   * @param _rates - Ставки по condition id в нижнем регистре
   */
  private constructor(private readonly _rates: ReadonlyMap<string, number>) {}

  /**
   * Строит ставки по позициям отчёта.
   *
   * @param positions - Позиции периода (закрытые и, при `--open`, открытые)
   * @returns Резолвер: крипто Up/Down → крипто-ставка, остальные — неизвестны
   *
   * @example
   * ```typescript
   * const rates = ReportTakerFeeRates.fromPositions(closedPositions);
   * ```
   */
  public static fromPositions(positions: readonly PositionPnl[]): ReportTakerFeeRates {
    const rates = new Map<string, number>();
    for (const position of positions) {
      if (isCryptoUpDownSlug(position.slug, position.eventSlug)) {
        rates.set(position.conditionId.toLowerCase(), POLYMARKET_CRYPTO_TAKER_FEE_RATE);
      }
    }
    return new ReportTakerFeeRates(rates);
  }

  /**
   * Ставка taker-комиссии рынка.
   *
   * @param marketId - Condition id рынка сделки
   * @returns Доля (`0.07`) либо `Err`, если семейство рынка не опознано
   * @throws Не бросает
   *
   * @example
   * ```typescript
   * rates.getTakerFeeRate(marketId);
   * ```
   */
  public getTakerFeeRate(marketId: MarketId): Result<number, Error> {
    const rate = this._rates.get(String(marketId).toLowerCase());
    return rate === undefined
      ? Err(new Error(`taker fee rate is unknown for market ${String(marketId)}`))
      : Ok(rate);
  }
}
