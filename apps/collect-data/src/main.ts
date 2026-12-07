/**
 * Точка входа production-коллектора рыночных данных.
 *
 * @remarks
 * Тонкий bootstrap: загрузить конфигурацию → создать логгер/часы →
 * применить process-требования → собрать контур → установить обработку
 * сигналов → запустить. Ни рыночного состояния, ни WS-обработчиков, ни
 * очередей обогащения, ни ротации файлов здесь нет — всем этим владеют
 * компоненты контура (см. `runtime/`).
 *
 * ```text
 * loadConfig → logger/clock → processBootstrap → createDataCollector
 *            → installShutdownHandlers → collector.start()
 * ```
 *
 * ### Запуск
 *
 * ```bash
 * # Dev (hot-reload):
 * npm run dev
 *
 * # Production (после npm run build):
 * npm start
 * ```
 */
import { ColorConsoleLogger, LogLevel } from '@polymarket/logger';
import { LiveClock } from '@polymarket/time';
import type { PolymarketSubscriptionHealth } from '@polymarket/polymarket-v2';
import { loadConfig } from './config.js';
import {
  applyProcessBootstrap,
  createDataCollector,
  installShutdownHandlers,
  toDataCollectorConfig,
} from './runtime/index.js';

const LOG_LEVELS: Record<string, LogLevel> = {
  TRACE: LogLevel.TRACE,
  DEBUG: LogLevel.DEBUG,
  INFO: LogLevel.INFO,
  WARN: LogLevel.WARN,
  ERROR: LogLevel.ERROR,
  FATAL: LogLevel.FATAL,
};

const config = loadConfig();
const clock = new LiveClock();
const logger = new ColorConsoleLogger(
  clock,
  LOG_LEVELS[process.env['LOG_LEVEL'] ?? 'INFO'] ?? LogLevel.INFO,
);

// Конверсия валидирует внешнюю конфигурацию (в т.ч. `cex-config.json`) и
// падает на невалидной. Без этого перехвата отказ ушёл бы в stderr голым
// stack trace-ом мимо логгера — в production-логах его было бы не найти.
let runtimeConfig;
try {
  runtimeConfig = toDataCollectorConfig(config);
} catch (error) {
  logger.fatal('Invalid collector configuration', {
    error: error instanceof Error ? (error.stack ?? error.message) : String(error),
  });
  process.exit(1);
}

logger.info('Starting Polymarket data collector', {
  outputDir: runtimeConfig.outputDir,
  sourceSubDir: runtimeConfig.polymarket.sourceSubDir,
  compression: runtimeConfig.polymarket.compression,
  acquireLimit: runtimeConfig.control.acquireLimit,
  controlTickMs: runtimeConfig.control.tickMs,
  policyFamily: runtimeConfig.polymarketPolicy.family,
  policyAssets: runtimeConfig.polymarketPolicy.assets ?? [],
  cexExchanges: runtimeConfig.cex.exchanges.map((exchange) => exchange.exchangeId),
});

const bootstrap = await applyProcessBootstrap({
  dnsOverrideEnabled: config.dnsOverrideEnabled,
  logger,
});

const { collector } = createDataCollector({ config: runtimeConfig, logger, clock });

// Единственный охраняемый путь остановки устанавливается ДО start(): отказ
// запуска и сигнал во время него сходятся в тот же shutdown.
const stopped = installShutdownHandlers({ target: collector, bootstrap, logger });

/**
 * Возвращает наибольшее время молчания среди надзираемых RTDS-фидов, в
 * секундах.
 *
 * @remarks
 * Один агрегат вместо строки на фид: в operational-логе важно «сколько времени
 * самый тихий поток молчит», а не имена всех потоков.
 *
 * Отсчёт идёт от `silentSinceMs`, а НЕ от `lastEventAtMs`: подписка, не
 * принёсшая ни одного события, — самое тревожное состояние из возможных, и
 * считать её «нечего показать» значило бы повторить исходный дефект, где
 * мёртвый фид выглядел благополучно. У такой подписки отсчёт идёт от старта
 * потока — ровно как у watchdog.
 *
 * `null` означает единственное: надзираемых подписок нет вовсе (контур ещё не
 * поднялся или уже остановлен). Это НЕ то же самое, что `0`.
 *
 * @param feeds - Снимок здоровья подписок из `PolymarketSource`
 * @returns Секунды молчания самого тихого фида или `null`
 *
 * @example
 * ```typescript
 * // подписка есть, событий ещё не было → возраст от старта потока, не null
 * rtdsSilenceSeconds([{ subscription: 'prices.crypto.binance\nbtcusdt',
 *   silentSinceMs: Date.now() - 12_000, restarts: 0, broken: false }]); // → 12
 * ```
 */
function rtdsSilenceSeconds(feeds: readonly PolymarketSubscriptionHealth[]): number | null {
  // ТОЛЬКО наблюдаемые: тихий CLOB — норма, и включать его в этот агрегат
  // значило бы выдавать спокойный рынок за аварию.
  const watched = feeds.filter((feed) => feed.watched);
  if (watched.length === 0) {
    return null;
  }
  const now = Date.now();
  return Math.max(...watched.map((feed) => Math.round((now - feed.silentSinceMs) / 1_000)));
}

// Периодический operational-снимок: одна строка вместо набора таймеров.
const statusInterval = setInterval(() => {
  const status = collector.status();
  const memory = process.memoryUsage();
  logger.info('Collector status', {
    uptimeMin: status.uptimeMs === null ? null : Math.round(status.uptimeMs / 60_000),
    pmActiveMarkets: status.polymarket.activeMarkets,
    pmClaims: status.polymarket.claims,
    pmRtdsFeeds: status.polymarket.rtdsFeeds.length,
    // ЖИВОСТЬ, а не желаемое состояние: rtdsFeeds — ref-count спроса, он
    // держался равным 6 всё то время, пока RTDS молчал (qualification run-01).
    pmRtdsSilentSec: rtdsSilenceSeconds(status.polymarketSource.feeds),
    // Перезапуски и broken считаем по ВСЕМ подпискам, включая CLOB: тишина
    // стакана законна, а вот его смерть — нет.
    pmFeedRestarts: status.polymarketSource.feeds.reduce((sum, f) => sum + f.restarts, 0),
    pmFeedBroken: status.polymarketSource.feeds.filter((f) => f.broken).length,
    pmConnResets: status.polymarketSource.connectionResets,
    admitted: status.gate.admitted,
    // Допуски по записи claim-а: рынка не было в universe (неполный обход каталога).
    admittedFromClaim: status.gate.admittedFromClaim,
    ignoredUnknown: status.gate.ignoredUnknownMarket,
    ignoredByPolicy: status.gate.ignoredByPolicy,
    ignoredNotHeld: status.gate.ignoredNotHeldByCollector,
    // Жизненный цикл записей: сколько пишется, сколько за границей датасета.
    activeSessions: status.collection.activeSessions,
    finalizingSessions: status.collection.finalizingSessions,
    sealed: status.collection.sealedTotal,
    claimsReleased: status.collection.claimsReleased,
    // Claim-ы истёкших рынков без единой записи: иначе держали бы подписки до рестарта.
    silentClaimsReleased: status.collection.silentClaimsReleased,
    orphansDiscarded: status.collection.orphanSessionsDiscarded,
    lifecycleFailures: status.collection.finalizationFailures,
    // Резолюция: чем закончились истёкшие рынки.
    pendingFinalizations: status.finalization.pendingFinalizations,
    archived: status.finalization.archivedTotal,
    official: status.finalization.officialFinalizations,
    fallback: status.finalization.fallbackFinalizations,
    discarded: status.finalization.discardedUnresolvable,
    archiveFailures: status.finalization.archiveFailures,
    cexDesiredPools: status.cex.desiredPools,
    cexPhysicalPools: status.cex.physicalPools,
    cexFailedPools: status.cex.failedPools,
    recordsWritten: status.recorder.recordsWritten,
    cexRecords: status.recorderCex.cexRecordsAccepted,
    cexPartitions: status.cexWindows.partitionsCompleted,
    busQueue: status.bus.queueSize,
    pmSourceFailed: status.polymarketSource.hasFailed,
    rssMb: Math.round(memory.rss / (1024 * 1024)),
    heapUsedMb: Math.round(memory.heapUsed / (1024 * 1024)),
  });
}, 60_000);
statusInterval.unref();

let started = false;
let failed = false;
const starting = collector.start();
try {
  // Остановка может прийти во время запуска: тогда запуск прерывается (или
  // её бюджет истекает, пока он висит), и ждать его дальше незачем — иначе
  // процесс писал бы «running» уже после «Shutdown complete» или стоял бы на
  // зависшем startup cleanup.
  const first = await Promise.race([
    starting.then(() => 'started' as const),
    stopped.then(() => 'stopped' as const),
  ]);
  started = first === 'started' && collector.state === 'running';
  if (!started) {
    // Поздний отказ прерванного запуска — уже не повод для FATAL.
    void starting.catch(() => undefined);
  }
} catch (error) {
  // start() уже откатил всё, что успел поднять, — держать процесс живым
  // нечем и незачем; зарегистрированные обработчики сигналов event loop
  // не удерживают, поэтому процесс завершится сам.
  logger.fatal('Data collector failed to start', {
    error: error instanceof Error ? (error.stack ?? error.message) : String(error),
  });
  process.exitCode = 1;
  failed = true;
  clearInterval(statusInterval);
  bootstrap.dispose();
}

if (!failed) {
  if (started) {
    logger.info('Collector running. Press Ctrl+C to stop.');
  }
  // Остановка, прервавшая запуск, уже идёт или закончилась — дождаться её.
  await stopped;
  clearInterval(statusInterval);
}
