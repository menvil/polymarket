/**
 * Загрузчик сделок с комиссиями — аутентифицированный путь.
 *
 * @remarks
 * Дополняет `ActivityFetcher`, а не заменяет его. Публичная лента активности
 * даёт сделки без двух вещей, и обе видны только своему аккаунту:
 *
 * - **роль MAKER/TAKER** — публичная лента её не различает.
 *
 * Комиссию здесь приходится СЧИТАТЬ по документированной формуле: поля
 * `amount` (реально перемещённый USDC) этот эндпоинт не отдаёт, а
 * `feeRateBps` приходит `"0"` — не заполняется. Публичная лента в этом
 * смысле точнее: там комиссия измеряется, а не моделируется.
 *
 * Ценой за них служит аутентификация: `listAccountTrades` живёт на
 * `createSecureClient`, а тот требует настоящий signer даже с готовыми
 * `credentials`. Поэтому путь включается только когда в окружении есть
 * `PRIVATE_KEY` и тройка `POLYMARKET_API_*`; без них отчёт строится по
 * публичным данным и печатает `—` в колонке комиссий.
 *
 * ### Нормализация sub-maker сделок
 * CLOB отдаёт сделку с точки зрения **тейкера**. Если наш адрес выступил
 * суб-мейкером, он лежит в `makerOrders[i].makerAddress`, и настоящие
 * параметры НАШЕЙ сделки (`tokenId`, `side`, `matchedAmount`, `price`,
 * `feeRateBps`, `outcome`) надо брать оттуда, а не с верхнего уровня —
 * иначе PnL считается по чужой стороне сделки.
 *
 * Публичной ленте эта нормализация не нужна: она отдаёт события уже от лица
 * кошелька.
 *
 * ### Только сделки с доказанным владением
 * Сделки `/data/trades` ограничены API-ключом, а не кошельком, поэтому
 * каждая сделка проверяется: TAKER — верхний `makerAddress` равен нашему
 * кошельку; MAKER — есть наш `makerOrders[i]` с `matchedAmount > 0`. Раньше
 * MAKER-строка без нашей заявки достраивалась из верхнего уровня, и чужая
 * сторона сделки (BUY 100 тейкера) записывалась нам; TAKER не проверялся
 * вовсе. Сделка без доказательства пропускается и считается, итог виден в
 * предупреждении лога.
 *
 * ### Суммы — после комиссии, как на публичном пути
 * `usdcSize` — фактически перемещённый USDC: BUY тейкера — номинал плюс
 * комиссия, SELL тейкера — номинал минус комиссия, мейкер — ровно номинал.
 * Комиссия кладётся в `feeUsdc`. Раньше здесь был номинал до комиссии, и
 * выручка и денежный поток расходились с публичным путём на величину комиссии.
 *
 * Сторона исполнения — ровно `BUY` или `SELL`; любое другое значение
 * отбрасывает исполнение (`Skipped N fills with a side other than BUY/SELL`).
 *
 * ### Ставка — своего рынка, неизвестная — не подменяется
 *
 * Ставку taker-комиссии даёт порт `PolymarketTakerFeeRateResolver` по рынку
 * КАЖДОЙ сделки. Раньше ко всем сделкам применялась крипто-ставка: у рынка без
 * комиссии (или с другой ставкой) `usdcSize` и `feeUsdc` были неверны. Ставка
 * `0` даёт нулевую комиссию. Неизвестная ставка — ни `feeUsdc`, ни
 * `usdcSize` не известны (`usdcSize: null`): номинал за сумму после комиссии
 * не выдаётся, а отчёт печатает «—» в сумме, денежном потоке и выручке.
 *
 * @example
 * ```typescript
 * const fetcher = new TradesFetcher(secureClient, logger, ReportTakerFeeRates.fromPositions(positions));
 * const fills = await fetcher.fetchAll({ makerAddress, fromTs, toTs });
 * ```
 */

import type { ILogger } from '@polymarket/logger';
import type { ClobTrade } from '@polymarket/bindings/clob';
import type { PolymarketTakerFeeRateResolver } from '@polymarket/fill';
import { calculatePolymarketTakerFeeNumber } from '@polymarket/fill/polymarket-fee';
import { asMarketId } from '@polymarket/ids';
import { money, price, quantity, timestamp } from './vo.js';
import type { NormalizedFill } from '../types.js';

/** Узкий порт: из secure-клиента нужен один метод. */
export interface AccountTradesClient {
  listAccountTrades(request?: {
    makerAddress?: string;
    after?: string;
    before?: string;
  }): AsyncIterable<{ items: ClobTrade[] }>;
}

/** Параметры запроса сделок. */
export interface FetchTradesParams {
  /** Наш адрес */
  makerAddress: string;
  /** Начало периода в секундах Unix */
  fromTs: number;
  /** Конец периода в секундах Unix */
  toTs: number;
}

/**
 * Сторона сделки — ровно `BUY` или `SELL`.
 *
 * @param raw - Сторона из ответа площадки
 * @returns Сторона либо `undefined` для любого другого значения
 *
 * @remarks
 * «Всё, что не BUY, — SELL» превращало бы испорченное или изменившееся поле
 * в исполнение с неверным знаком денежного потока.
 *
 * @example
 * ```typescript
 * toSide('SELL'); // 'SELL'
 * toSide('sell'); // undefined
 * ```
 */
function toSide(raw: unknown): NormalizedFill['side'] | undefined {
  return raw === 'BUY' || raw === 'SELL' ? raw : undefined;
}

/** Статусы, которые считаем реально исполненными. */
const EXECUTED_STATUSES = new Set(['CONFIRMED', 'MINED', 'MATCHED']);

/**
 * Загружает сделки аккаунта вместе со ставками комиссий.
 */
export class TradesFetcher {
  /**
   * @param _client - Аутентифицированный клиент SDK
   * @param _logger - Логгер
   * @param _takerFeeRates - Ставка taker-комиссии по рынку сделки
   */
  constructor(
    private readonly _client: AccountTradesClient,
    private readonly _logger: ILogger,
    private readonly _takerFeeRates: PolymarketTakerFeeRateResolver,
  ) {}

  /** TAKER-сделки последней загрузки с неизвестной ставкой рынка. */
  private _takerFillsWithUnknownFee = 0;

  /** Исполнения последней загрузки, отброшенные из-за неизвестной стороны. */
  private _skippedInvalidSide = 0;

  /** Сколько исполнений последней загрузки отброшено: сторона не `BUY`/`SELL`. */
  get skippedInvalidSide(): number {
    return this._skippedInvalidSide;
  }

  /** Сколько TAKER-сделок последней загрузки получили неизвестную комиссию. */
  get takerFillsWithUnknownFee(): number {
    return this._takerFillsWithUnknownFee;
  }

  /** Сделки последней загрузки, пропущенные без доказательства владения. */
  private _skippedWithoutOwnership = 0;

  /** Сколько сделок последней загрузки пропущено без доказательства владения. */
  get skippedWithoutOwnership(): number {
    return this._skippedWithoutOwnership;
  }

  /**
   * Загружает и нормализует все сделки за период.
   *
   * Алгоритм:
   * 1. Итерируем страницы `listAccountTrades()` — курсор ведёт SDK.
   * 2. Оставляем исполненные статусы (отбрасываем FAILED/RETRYING).
   * 3. Нормализуем sub-maker сделки к нашей стороне.
   *
   * @param params - Наш адрес и границы периода
   * @returns Fills со ставкой комиссии и ролью по ликвидности
   * @throws {Error} При сетевом сбое или отказе API
   *
   * @example
   * ```typescript
   * const fills = await fetcher.fetchAll({ makerAddress, fromTs, toTs });
   * const withFees = fills.filter((f) => f.feeRateBps !== undefined);
   * ```
   */
  async fetchAll(params: FetchTradesParams): Promise<NormalizedFill[]> {
    this._logger.info('Fetching account trades (authenticated)', {
      makerAddress: params.makerAddress,
      fromTs: params.fromTs,
      toTs: params.toTs,
    });

    const all: ClobTrade[] = [];
    for await (const page of this._client.listAccountTrades({
      makerAddress: params.makerAddress,
      after: params.fromTs.toString(),
      before: params.toTs.toString(),
    })) {
      all.push(...page.items);
    }

    // API возвращает и "CONFIRMED", и "TRADE_STATUS_CONFIRMED".
    const confirmed = all.filter((t) => {
      const status = t.status ?? '';
      return status === '' || EXECUTED_STATUSES.has(status.replace('TRADE_STATUS_', ''));
    });

    this._skippedWithoutOwnership = 0;
    this._takerFillsWithUnknownFee = 0;
    this._skippedInvalidSide = 0;
    const fills: NormalizedFill[] = [];
    for (const trade of confirmed) {
      fills.push(...this._normalizeTrade(trade, params.makerAddress));
    }

    fills.sort((a, b) => a.matchedAt.toNumber() - b.matchedAt.toNumber());
    this._logger.info(
      `Fetched ${confirmed.length} trades (${all.length} total) → ${fills.length} fills`
    );
    if (this._skippedWithoutOwnership > 0) {
      this._logger.warn(`Skipped ${this._skippedWithoutOwnership} trades without ownership proof`);
    }
    if (this._skippedInvalidSide > 0) {
      this._logger.warn(`Skipped ${this._skippedInvalidSide} fills with a side other than BUY/SELL`);
    }
    if (this._takerFillsWithUnknownFee > 0) {
      this._logger.warn(
        `${this._takerFillsWithUnknownFee} taker fills have an unknown fee: market fee rate is not known`,
      );
    }
    return fills;
  }

  /**
   * Приводит одну сделку к нашим fills.
   *
   * @param trade - Сделка из SDK
   * @param ourAddress - Наш адрес для поиска в `makerOrders`
   * @returns Обычно один fill, при мультипартийном матче — несколько
   */
  private _normalizeTrade(trade: ClobTrade, ourAddress: string): NormalizedFill[] {
    const ours = ourAddress.toLowerCase();
    if (trade.traderSide === 'TAKER') {
      // Тейкер — владелец верхнего уровня: его кошелёк в `makerAddress`.
      if (typeof trade.makerAddress !== 'string' || trade.makerAddress.toLowerCase() !== ours) {
        this._skippedWithoutOwnership += 1;
        this._logger.debug(`Trade ${trade.id}: TAKER side belongs to another wallet, skipped`);
        return [];
      }
      const fill = this._topLevelTakerFill(trade);
      return fill === undefined ? [] : [fill];
    }

    const fromMakerOrders: NormalizedFill[] = [];
    for (const mo of trade.makerOrders ?? []) {
      if (mo.makerAddress.toLowerCase() !== ours) continue;
      const matched = Number(mo.matchedAmount);
      if (!(matched > 0)) continue;
      const makerSide = toSide(mo.side);
      if (makerSide === undefined) {
        this._skippedInvalidSide += 1;
        continue;
      }
      const executionPrice = Number(mo.price);

      fromMakerOrders.push({
        transactionHash: trade.transactionHash,
        market: trade.conditionId,
        asset_id: mo.tokenId,
        side: makerSide,
        size: quantity(matched),
        price: price(executionPrice),
        // Мейкер комиссии не платит: перемещён ровно номинал.
        usdcSize: money(matched * executionPrice),
        feeUsdc: money(0),
        matchedAt: timestamp(Date.parse(trade.matchedAt)),
        outcome: mo.outcome,
        liquidityRole: 'MAKER',
      });
    }

    if (fromMakerOrders.length === 0) {
      // Верхний уровень MAKER-строки — сторона ТЕЙКЕРА: достраивать из него
      // «нашу» сделку значило бы записать себе чужую.
      this._skippedWithoutOwnership += 1;
      this._logger.debug(`Trade ${trade.id}: no own maker order with a matched amount, skipped`);
    }
    return fromMakerOrders;
  }

  /**
   * Строит fill тейкера из верхнего уровня сделки.
   *
   * @param trade - Сделка, где мы — тейкер (владение уже проверено)
   * @returns Fill с суммой после комиссии
   *
   * @remarks
   * Комиссия — по ставке РЫНКА сделки из `PolymarketTakerFeeRateResolver`
   * (поле `feeRateBps` эндпоинт не заполняет). `usdcSize` — фактически
   * перемещённый USDC: BUY платит номинал плюс комиссию, SELL получает номинал
   * минус комиссию. Ставка рынка неизвестна — ни комиссия, ни перемещённая
   * сумма не известны: `feeUsdc` не заполняется, `usdcSize` — `null` (номинал
   * за сумму после комиссии не выдаётся). Сторона не `BUY`/`SELL` — исполнение
   * отбрасывается (`undefined`).
   */
  private _topLevelTakerFill(trade: ClobTrade): NormalizedFill | undefined {
    const side = toSide(trade.side);
    if (side === undefined) {
      this._skippedInvalidSide += 1;
      return undefined;
    }
    const size = Number(trade.size);
    const executionPrice = Number(trade.price);
    const gross = size * executionPrice;
    const base = {
      transactionHash: trade.transactionHash,
      market: trade.conditionId,
      asset_id: trade.tokenId,
      side,
      size: quantity(size),
      price: price(executionPrice),
      matchedAt: timestamp(Date.parse(trade.matchedAt)),
      outcome: trade.outcome,
      liquidityRole: 'TAKER' as const,
    } satisfies Omit<NormalizedFill, 'usdcSize' | 'feeUsdc'>;
    const marketId = asMarketId(String(trade.conditionId));
    const rate = marketId === undefined ? undefined : this._takerFeeRates.getTakerFeeRate(marketId);
    if (rate === undefined || !rate.ok) {
      this._takerFillsWithUnknownFee += 1;
      return { ...base, usdcSize: null };
    }
    const fee = calculatePolymarketTakerFeeNumber(size, executionPrice, rate.value);
    return {
      ...base,
      usdcSize: money(side === 'BUY' ? gross + fee : gross - fee),
      feeUsdc: money(fee),
    };
  }
}
