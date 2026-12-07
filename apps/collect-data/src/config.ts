import { readFileSync } from 'node:fs';
import { isTimerDelayMs, MAX_TIMER_DELAY_MS } from './runtime/DataCollectorConfig.js';

/**
 * Конфигурация скрипта сбора данных.
 *
 * @remarks
 * Все параметры загружаются из переменных окружения.
 * При отсутствии обязательной переменной — выбрасывается Error при старте.
 *
 * ### Пример .env:
 * ```env
 * GAMMA_API_BASE_URL=https://gamma-api.polymarket.com
 * POLYMARKET_WS_URL=wss://ws-subscriptions-clob.polymarket.com/ws/market
 * DATA_COLLECTION_OUTPUT_DIR=./snapshots
 * MARKET_DISCOVERY_MIN_SPREAD=0.02
 * ```
 */

/** Конфигурация скрипта сбора данных */
export interface CollectorConfig {
  /**
   * Включить DNS override через DoH (Cloudflare 1.1.1.1).
   * Использовать на машинах с заблокированным DNS провайдера.
   * По умолчанию: false.
   */
  readonly dnsOverrideEnabled: boolean;

  /** URL Gamma API для дискавери рынков */
  readonly gammaApiBaseUrl: string;

  /** URL Polymarket WebSocket */
  readonly wsUrl: string;

  /** Минимальный спред */
  readonly minSpread: number;

  /** Минимальная ликвидность рынка (глубина стакана, не дневной объём) */
  readonly minLiquidity: number;

  /** Максимальное количество одновременно отслеживаемых рынков */
  readonly maxMarkets: number;

  /** Обязательные ключевые слова (ALL должны присутствовать в question) */
  readonly requiredKeywords: readonly string[];

  /** Ключевые слова «хотя бы одно» */
  readonly anyOfKeywords: readonly string[];

  /** Запрещённые ключевые слова */
  readonly excludedKeywords: readonly string[];

  /** Директория для записи снапшотов (например `./data/snapshots`) */
  readonly outputDir: string;

  /**
   * Поддиректория источника внутри date-папки.
   * @example `'polymarket'` → `data/snapshots/YYYY-MM-DD/polymarket/`
   */
  readonly sourceSubDir: string;

  /** Сжатие файла при финализации */
  readonly compression: 'none' | 'gzip';

  /** Размер буфера событий */
  readonly bufferSize: number;

  /** Интервал периодического сброса буфера (мс) */
  readonly flushIntervalMs: number;

  /**
   * JSON-конфигурация CEX бирж (опционально).
   * Если не задан — CEX коллектор не запускается.
   * @example `'{"binance":{"type":"spot","symbols":["BTC/USDT"],"orderbook":true,"trades":true}}'`
   */
  readonly cexConfig: string | null;

  /**
   * Размер окна CEX-партиции (минуты).
   * Не задан — дефолт `CexWindowRecorder` (5 минут).
   */
  readonly cexWindowMinutes: number | undefined;

  /** Записей в буфере CEX-окна до сброса на диск. */
  readonly cexBufferSize: number;

  /** Интервал периодического сброса буферов CEX-окон (мс). */
  readonly cexFlushIntervalMs: number;

  /**
   * Базовые криптоактивы owner policy коллектора (пусто = любой поддержанный).
   * @remarks
   * После cutover рынки отбирает owner policy (`family CRYPTO_UP_DOWN`), а не
   * keyword-фильтр discovery. Пустой список — «любой актив».
   */
  readonly policyAssets: readonly string[];

  /**
   * Номиналы серий owner policy коллектора (пусто = любой).
   * @remarks Формат `<число><m|h>` (`5m`, `15m`, `1h`), как в `parsePolicyConfig`.
   */
  readonly policyDurations: readonly string[];

  /**
   * Окно обзора каталога discovery в часах (как далеко вперёд искать рынки).
   * @remarks
   * Не задано — параметр НЕ передаётся, и действует canonical дефолт самого
   * `PolymarketMarketDiscovery` (6ч, покрывает серии 5m/15m/1h/4h). Своего
   * дубля дефолта конфигурация приложения не заводит.
   */
  readonly discoveryWindowHours: number | undefined;

  /**
   * Пауза между control-тиками рантайма (мс): один тик = `runOnce` +
   * `reconcile`.
   */
  readonly controlTickMs: number;
  /**
   * Бюджет остановки (мс) — сколько лестница остановки имеет права занять.
   *
   * @remarks
   * Обязан быть МЕНЬШЕ `kill_timeout` супервизора: тогда процесс выходит сам
   * и упорядоченно, а SIGKILL остаётся признаком настоящего зависания.
   */
  readonly shutdownDeadlineMs: number;

  /**
   * Boundary grace settlement-потока (мс): сколько после истечения рынка
   * ждать граничное наблюдение TWAP, прежде чем заморозить датасет.
   *
   * @remarks
   * Не задано — действует измеренный дефолт рантайма (5 с). Своего дубля
   * дефолта конфигурация приложения не заводит.
   */
  readonly settlementGraceMs: number | undefined;

  /** Пауза между Gamma-попытками одного финализируемого рынка (мс). */
  readonly enrichmentRetryMs: number | undefined;

  /** Бюджет ожидания официальной резолюции рынка (мс). */
  readonly enrichmentMaxWaitMs: number | undefined;
}

/**
 * Загружает и валидирует конфигурацию из переменных окружения.
 *
 * @returns Типизированный объект конфигурации
 * @throws {Error} Если обязательная переменная окружения не задана, задержка
 *   таймера не целое число в `1..2^31−1` либо задана удалённая переменная
 *
 * @example
 * ```typescript
 * const config = loadConfig();
 * console.log(`Writing to: ${config.outputDir}`);
 * ```
 */
export function loadConfig(): CollectorConfig {
  function optional(name: string, fallback: string): string {
    return process.env[name] ?? fallback;
  }

  function optionalNumber(name: string, fallback: number): number {
    const val = process.env[name];
    if (!val) return fallback;
    const n = Number(val);
    if (isNaN(n)) throw new Error(`Env var ${name} must be a number, got: ${val}`);
    return n;
  }

  /**
   * Читает необязательное число без значения по умолчанию.
   *
   * @remarks
   * Отличается от `optionalNumber` тем, что «не задано» остаётся `undefined`
   * и дефолт применяет сам компонент — конфигурация приложения не обязана
   * дублировать его константы.
   */
  function optionalNumberOrUndefined(name: string): number | undefined {
    const val = process.env[name];
    if (!val) return undefined;
    const n = Number(val);
    if (isNaN(n)) throw new Error(`Env var ${name} must be a number, got: ${val}`);
    return n;
  }

  /**
   * Читает необязательную ДЛИТЕЛЬНОСТЬ в миллисекундах.
   *
   * @param name - Имя переменной окружения
   * @param options - `allowZero` — допустим ли ноль (выключенное ожидание)
   * @returns Длительность либо `undefined`, если переменная не задана (или
   *   пустая строка)
   * @throws {Error} Если значение нечисловое, нефинитное, вне допустимого
   *   диапазона либо состоит из одних пробелов (`Number()` прочитал бы его как 0)
   *
   * @remarks
   * Отдельно от {@link optionalNumberOrUndefined} потому, что для тайминга
   * lifecycle «любое число» — не валидный ввод. Опечатка вида
   * `COLLECTOR_ENRICHMENT_RETRY_MS=-1` делала бы КАЖДЫЙ проход немедленно
   * due (сплошной Gamma-опрос), а `Infinity` в `enrichmentMaxWaitMs`
   * означал бы, что таймаут не наступает никогда и рынок не архивируется
   * вовсе. Обе опечатки выглядели бы как «работающая конфигурация» — падать
   * на старте честнее.
   *
   * Ноль допустим только там, где означает осмысленное «без ожидания»
   * (settlement grace рынка без settlement-фида), но не там, где превращает
   * cadence в busy loop.
   *
   * @example
   * ```typescript
   * optionalDurationMs('COLLECTOR_SETTLEMENT_GRACE_MS', { allowZero: true });
   * ```
   */
  function optionalDurationMs(
    name: string,
    options: { readonly allowZero: boolean },
  ): number | undefined {
    const val = process.env[name];
    if (!val) return undefined;
    const n = Number(val);
    // `Number('   ')` — это 0: строка из пробелов прошла бы как «ожидание
    // выключено». Пустая строка — «не задано», пробелы — опечатка.
    if (val.trim() === '' || !isTimerDelayMs(n, options)) {
      throw new Error(
        `Env var ${name} must be a finite number of milliseconds ` +
          `(integer ${options.allowZero ? '>= 0' : '> 0'} and <= ${String(MAX_TIMER_DELAY_MS)}), got: ${val}`,
      );
    }
    return n;
  }

  /**
   * Читает задержку таймера с умолчанием: тик, период сброса буферов.
   *
   * @param name - Имя переменной окружения
   * @param fallback - Значение, если переменная не задана
   * @returns Целое число миллисекунд в `1..2^31−1`
   * @throws {Error} Если значение нечисловое, дробное, не больше нуля либо
   *   больше предела таймера Node
   *
   * @remarks
   * Раньше эти значения читались как «любое число»: `Infinity` и
   * `3000000000` проходили, а таймер Node превращал их в 1 мс —
   * `COLLECTOR_CONTROL_TICK_MS=Infinity` давал PM-проход каждую миллисекунду.
   *
   * @example
   * ```typescript
   * timerMs('COLLECTOR_CONTROL_TICK_MS', 5_000);
   * ```
   */
  function timerMs(name: string, fallback: number): number {
    return optionalDurationMs(name, { allowZero: false }) ?? fallback;
  }

  /**
   * Отказывает на старте, если задана переменная, которой больше нет.
   *
   * @throws {Error} Если задана любая из удалённых переменных
   *
   * @remarks
   * `MARKET_DISCOVERY_MIN_TIME_TO_EXPIRY_HOURS`, `WS_RECONNECT_DELAY_MS` и
   * `MARKET_SCAN_PAUSE_MS` читались, но ни на что не влияли с переезда на
   * V2-рантайм: фильтр по времени до истечения заменил планировщик
   * подписок (строгий pre-open и lead-time), переподключение и
   * пересканирование ведут сами SDK и control-тик. Молча игнорировать
   * заданное оператором значение нельзя — он считает, что оно действует.
   *
   * @example
   * ```typescript
   * rejectRemovedVariables(); // MARKET_SCAN_PAUSE_MS=1000 → Error
   * ```
   */
  function rejectRemovedVariables(): void {
    const removed: Readonly<Record<string, string>> = {
      MARKET_DISCOVERY_MIN_TIME_TO_EXPIRY_HOURS:
        'acquisition timing is owned by the subscription planner (strict pre-open, lead time)',
      WS_RECONNECT_DELAY_MS: 'reconnects are handled by the SDK and stream supervision',
      MARKET_SCAN_PAUSE_MS: 'discovery runs on the control tick (COLLECTOR_CONTROL_TICK_MS)',
    };
    for (const [name, replacement] of Object.entries(removed)) {
      // Пустое значение — «не задано», как у остальных переменных.
      if (process.env[name] !== undefined && process.env[name] !== '') {
        throw new Error(`Env var ${name} is no longer supported (${replacement}); remove it from the environment`);
      }
    }
  }

  /**
   * Бюджет остановки, сверенный с таймаутом супервизора.
   *
   * @returns Бюджет в миллисекундах
   * @throws {Error} Если бюджет не меньше `COLLECTOR_KILL_TIMEOUT_MS`
   *
   * @remarks
   * Проверяется ОТНОШЕНИЕ, а не абсолютная величина: зашивать в код число
   * супервизора нельзя — сегодня pm2, завтра systemd или Docker с другим
   * таймаутом. Но само знание «мой супервизор убьёт меня через N мс» —
   * законный контракт окружения, и его достаточно, чтобы отказать на старте
   * вместо тихой поломки.
   *
   * Без этой проверки бюджет больше таймаута выключал бы механизм молча:
   * SIGKILL приходил бы посреди лестницы, и упорядоченная остановка,
   * ради которой бюджет и введён, никогда бы не отрабатывала.
   *
   * Переменная не задана (локальный запуск без супервизора) — сверять не с
   * чем, проверка пропускается.
   *
   * @example
   * ```typescript
   * // COLLECTOR_KILL_TIMEOUT_MS=60000, дефолтный бюджет 30000 → 30000
   * // COLLECTOR_SHUTDOWN_DEADLINE_MS=90000 при том же таймауте → Error
   * ```
   */
  function shutdownDeadlineMs(): number {
    const budget =
      optionalDurationMs('COLLECTOR_SHUTDOWN_DEADLINE_MS', { allowZero: false }) ?? 30_000;
    const killTimeout = optionalDurationMs('COLLECTOR_KILL_TIMEOUT_MS', { allowZero: false });
    if (killTimeout !== undefined && budget >= killTimeout) {
      throw new Error(
        `COLLECTOR_SHUTDOWN_DEADLINE_MS (${String(budget)}) must be less than ` +
          `COLLECTOR_KILL_TIMEOUT_MS (${String(killTimeout)}): otherwise the supervisor ` +
          `kills the process mid-shutdown and the ordered stop never completes`,
      );
    }
    return budget;
  }

  function parseKeywords(name: string): readonly string[] {
    const val = process.env[name];
    if (!val || val.trim() === '') return [];
    return val.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  }

  /**
   * Читает CEX конфиг: сначала ищет CEX_CONFIG_FILE (JSON файл),
   * затем CEX_CONFIG (inline JSON строка). Возвращает null если не задан.
   */
  function parseCexConfig(): string | null {
    const filePath = process.env['CEX_CONFIG_FILE'];
    if (filePath) {
      try {
        return readFileSync(filePath, 'utf-8').trim();
      } catch (err) {
        throw new Error(`Cannot read CEX_CONFIG_FILE="${filePath}": ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return process.env['CEX_CONFIG'] ?? null;
  }

  /**
   * Сжатие готовых датасетов.
   *
   * @remarks
   * По умолчанию `gzip` — как у самого recorder-а (`DEFAULT_RECORDER_CONFIG`).
   * Раньше приложение по умолчанию передавало `none`, а cleanup в этом режиме
   * удалял готовые датасеты (`.jsonl` считался незавершённым). Теперь
   * незавершённый файл — `.jsonl.part`, и `none` безопасен, но расхождение
   * умолчаний приложения и библиотеки убрано.
   */
  function parseCompression(name: string): 'none' | 'gzip' {
    const val = optional(name, 'gzip');
    if (val !== 'none' && val !== 'gzip') {
      throw new Error(`Env var ${name} must be 'none' or 'gzip', got: ${val}`);
    }
    return val;
  }

  /** Разбирает список через запятую (пустой/незаданный → []). */
  function parseList(name: string): readonly string[] {
    const val = process.env[name];
    if (!val || val.trim() === '') return [];
    return val
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
  }

  rejectRemovedVariables();

  return {
    dnsOverrideEnabled:   optional('DNS_OVERRIDE_ENABLED', 'false') === 'true',
    gammaApiBaseUrl:      optional('GAMMA_API_BASE_URL', 'https://gamma-api.polymarket.com'),
    wsUrl:                optional('POLYMARKET_WS_URL', 'wss://ws-subscriptions-clob.polymarket.com/ws/market'),
    minSpread:            optionalNumber('MARKET_DISCOVERY_MIN_SPREAD', 0.02),
    minLiquidity:         optionalNumber('MARKET_DISCOVERY_MIN_LIQUIDITY', 100),
    maxMarkets:           optionalNumber('DATA_COLLECTION_MAX_MARKETS', 10),
    requiredKeywords:     parseKeywords('MARKET_DISCOVERY_REQUIRED_KEYWORDS'),
    anyOfKeywords:        parseKeywords('MARKET_DISCOVERY_ANY_OF_KEYWORDS'),
    excludedKeywords:     parseKeywords('MARKET_DISCOVERY_EXCLUDED_KEYWORDS'),
    outputDir:            optional('DATA_COLLECTION_OUTPUT_DIR', './data/snapshots'),
    sourceSubDir:         optional('DATA_COLLECTION_SOURCE_SUBDIR', 'polymarket'),
    cexConfig:            parseCexConfig(),
    compression:          parseCompression('DATA_COLLECTION_COMPRESSION'),
    bufferSize:           optionalNumber('DATA_COLLECTION_BUFFER_SIZE', 100),
    flushIntervalMs:      timerMs('DATA_COLLECTION_FLUSH_INTERVAL_MS', 10_000),
    // Дефолты CEX-окон совпадают с дефолтами CexWindowRecorder: legacy-коллектор
    // не передавал эти параметры вовсе, и поведение записи не меняется.
    cexWindowMinutes:     optionalNumberOrUndefined('CEX_WINDOW_MINUTES'),
    cexBufferSize:        optionalNumber('CEX_BUFFER_SIZE', 200),
    cexFlushIntervalMs:   timerMs('CEX_FLUSH_INTERVAL_MS', 5_000),
    policyAssets:         parseList('COLLECTOR_POLICY_ASSETS'),
    policyDurations:      parseList('COLLECTOR_POLICY_DURATIONS'),
    discoveryWindowHours: optionalNumberOrUndefined('DISCOVERY_WINDOW_HOURS'),
    controlTickMs:        timerMs('COLLECTOR_CONTROL_TICK_MS', 5_000),
    // Через optionalDurationMs, а не optionalNumber: `Infinity` прошёл бы
    // проверку «> 0», и бюджет остановки не сработал бы НИКОГДА — механизм
    // ограничения молча выключился бы вместо того, чтобы отказать.
    shutdownDeadlineMs: shutdownDeadlineMs(),
    settlementGraceMs:    optionalDurationMs('COLLECTOR_SETTLEMENT_GRACE_MS', { allowZero: true }),
    enrichmentRetryMs:    optionalDurationMs('COLLECTOR_ENRICHMENT_RETRY_MS', { allowZero: false }),
    enrichmentMaxWaitMs:  optionalDurationMs('COLLECTOR_ENRICHMENT_MAX_WAIT_MS', { allowZero: false }),
  };
}
