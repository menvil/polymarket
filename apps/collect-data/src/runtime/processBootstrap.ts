/**
 * Process-level подготовка и завершение процесса коллектора.
 *
 * @remarks
 * Всё, что относится к процессу, а не к контуру сбора: обход DNS и один
 * охраняемый путь остановки по сигналу. Рантайм об этом не знает —
 * `DataCollector` остаётся чистой composition без process-специфики.
 */
import type { ILogger } from '@polymarket/logger';
import { DnsOverride } from '@polymarket/dns-override';

/**
 * Хосты, которые контур V2 действительно резолвит.
 *
 * @remarks
 * Список выведен из фактических вызовов V2-пути, а не скопирован из
 * legacy-коллектора:
 * - `gamma-api` — discovery (`listMarkets`) и enrichment (`fetchMarket`/`fetchEvent`);
 * - `clob` — REST официального SDK;
 * - `ws-subscriptions-clob` — market-подписки `PolymarketSource`;
 * - `ws-live-data` — RTDS-фиды крипто-цен.
 *
 * `data-api.polymarket.com` из legacy-списка исключён сознательно: он
 * обслуживает пользовательские позиции/сделки и в пути сбора не участвует.
 * Хосты бирж не входят в список: CCXT резолвит их системным DNS, который
 * для них не блокируется.
 */
const V2_COLLECTOR_HOSTS: readonly string[] = [
  'gamma-api.polymarket.com',
  'clob.polymarket.com',
  'ws-subscriptions-clob.polymarket.com',
  'ws-live-data.polymarket.com',
];

/** Результат подготовки процесса. */
export interface ProcessBootstrap {
  /** Снимает установленные process-level патчи. */
  readonly dispose: () => void;
}

/**
 * Применяет process-level требования до любых сетевых вызовов.
 *
 * @param options - Признак включения DNS-обхода и логгер
 * @returns Хэндл для снятия установленных патчей
 *
 * @remarks
 * DNS-обход опционален (`DNS_OVERRIDE_ENABLED`) и нужен только на машинах с
 * подменённым DNS провайдера; его отказ не мешает старту — процесс
 * продолжает с системным DNS.
 *
 * @example
 * ```typescript
 * const bootstrap = await applyProcessBootstrap({ dnsOverrideEnabled: true, logger });
 * // ... работа ...
 * bootstrap.dispose();
 * ```
 */
export async function applyProcessBootstrap(options: {
  readonly dnsOverrideEnabled: boolean;
  readonly logger: ILogger;
}): Promise<ProcessBootstrap> {
  const { dnsOverrideEnabled, logger } = options;
  if (!dnsOverrideEnabled) {
    logger.debug('DNS override disabled (DNS_OVERRIDE_ENABLED != true)');
    return { dispose: () => undefined };
  }

  const dnsOverride = new DnsOverride(logger);
  try {
    const { resolved, total } = await dnsOverride.install([...V2_COLLECTOR_HOSTS]);
    if (resolved === 0) {
      // Патч стоит, но обслуживать ему нечем: до первого удачного refresh все
      // запросы уходят в системный резолвер — там, где площадка заблокирована,
      // это означает нерабочий контур. Молчать про это нельзя: раньше
      // `install()` отчитывался об успехе и в этом случае тоже.
      logger.error('DNS override resolved no hosts; requests fall back to system DNS', {
        hosts: total,
      });
    } else if (resolved < total) {
      logger.warn('DNS override resolved only part of the hosts', { resolved, total });
    } else {
      logger.info('DNS override installed', { hosts: total });
    }
  } catch (error) {
    logger.warn('DNS override install failed, continuing with system DNS', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return {
    dispose: () => {
      dnsOverride.uninstall();
    },
  };
}

/** Что останавливать по сигналу. */
export interface ShutdownTarget {
  /** Остановка контура (идемпотентна). */
  readonly close: () => Promise<void>;
}

/**
 * Часть `process`, через которую ставятся обработчики остановки.
 *
 * @remarks
 * Выделена ради теста: подписки на сигналы проверяются на подставном
 * эмиттере, а не на настоящем процессе Jest-воркера.
 */
export type ShutdownSignalSource = Pick<NodeJS.Process, 'on' | 'off'>;

/**
 * Устанавливает единственный охраняемый путь остановки процесса.
 *
 * @param options - Цель остановки, process-хэндл, логгер и (для тестов)
 *   источник сигналов
 * @returns Promise, разрешающийся после завершения остановки
 * @throws Не бросает
 *
 * @remarks
 * Повторный сигнал НЕ запускает вторую параллельную остановку: `SIGINT`,
 * `SIGTERM` и фатальная ошибка сходятся в один путь, который выполняется
 * ровно один раз. `process.exit()` не вызывается — процесс обязан
 * завершиться сам, когда не осталось живых хэндлов; принудительный выход
 * замаскировал бы утечку таймера или незакрытый поток.
 *
 * ### Почему обработчики сигналов — `on`, а не `once`
 *
 * `once` снимает обработчик на первом сигнале, и второй такой же сигнал
 * (повторный `pm2 stop`, двойной Ctrl+C, сигнал группе процессов под
 * `npm start`) получал поведение Node по умолчанию — немедленное
 * завершение посреди остановки: буферы не сброшены, fallback-архивы
 * ожидающих рынков не записаны. Поэтому обработчики держатся, пока
 * остановка не завершена, повторные сигналы только логируются, а снимаются
 * обработчики после её конца. Отдельного режима «второй сигнал —
 * принудительный выход» нет: остановку ограничивает собственный бюджет
 * (`COLLECTOR_SHUTDOWN_DEADLINE_MS`) и `kill_timeout` супервизора.
 *
 * @example
 * ```typescript
 * const stopped = installShutdownHandlers({ target: collector, bootstrap, logger });
 * await collector.start();
 * await stopped;
 * ```
 */
export function installShutdownHandlers(options: {
  readonly target: ShutdownTarget;
  readonly bootstrap: ProcessBootstrap;
  readonly logger: ILogger;
  readonly signals?: ShutdownSignalSource;
}): Promise<void> {
  const { target, bootstrap, logger } = options;
  const signals = options.signals ?? process;
  let shutdownRun: Promise<void> | null = null;

  const shutdown = (reason: string): Promise<void> => {
    if (shutdownRun !== null) {
      logger.info('Shutdown already in progress, ignoring signal', { reason });
      return shutdownRun;
    }
    logger.info('Shutting down', { reason });
    shutdownRun = (async () => {
      try {
        await target.close();
      } catch (error) {
        logger.error('Collector close failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        bootstrap.dispose();
        logger.info('Shutdown complete');
      }
    })();
    return shutdownRun;
  };

  return new Promise<void>((resolve) => {
    const onSigint = (): void => finish('SIGINT');
    const onSigterm = (): void => finish('SIGTERM');
    const onUncaughtException = (error: Error): void => {
      logger.fatal('Uncaught exception, shutting down', { error: error.stack ?? error.message });
      process.exitCode = 1;
      finish('uncaughtException');
    };
    const onUnhandledRejection = (reason: unknown): void => {
      logger.fatal('Unhandled rejection, shutting down', {
        error: reason instanceof Error ? (reason.stack ?? reason.message) : String(reason),
      });
      process.exitCode = 1;
      finish('unhandledRejection');
    };
    let finished = false;
    const complete = (): void => {
      if (finished) return;
      finished = true;
      // Остановка завершена — защищать больше нечего: поведение по
      // умолчанию возвращается в предсказуемой точке. Для фатальных ошибок
      // это важно отдельно: работа, пережившая бюджет остановки, иначе
      // падала бы молча («Shutdown already in progress»), а процесс жил.
      signals.off('SIGINT', onSigint);
      signals.off('SIGTERM', onSigterm);
      signals.off('uncaughtException', onUncaughtException);
      signals.off('unhandledRejection', onUnhandledRejection);
      resolve();
    };
    function finish(reason: string): void {
      void shutdown(reason).then(complete, complete);
    }
    signals.on('SIGINT', onSigint);
    signals.on('SIGTERM', onSigterm);
    signals.on('uncaughtException', onUncaughtException);
    signals.on('unhandledRejection', onUnhandledRejection);
  });
}
