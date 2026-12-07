/**
 * Production-рантайм сбора сырых рыночных данных после Collector-cutover.
 *
 * @remarks
 * ### Контур
 *
 * ```text
 * PM control-plane ─┐ (discovery → universe → planner → controller → source)
 * CEX control-plane ┤ (controller → CexSource generations)
 *                   ├──► ОДИН ExternalMessageBus ──┬──► Collector (recorder + gate)
 *                   │                              └──► любой другой consumer
 *                   │                                   (semantic adapter)
 * source-ы          ┘
 * ```
 *
 * Рантайм НЕ владеет источниками и не открывает подписки сам: он выражает
 * спрос коллектора (`collector:raw`) через control-plane каждый тик. Collector
 * (recorder + `PolymarketCollectionGate`) — обычный подписчик шины, а не gate
 * перед семантикой. Semantic-конверсий, Domain-концептов и стратегий здесь
 * нет: рантайм живёт строго ДО semantic boundary.
 *
 * ### Полный жизненный цикл рынка
 *
 * ```text
 * claim collector:raw ДО открытия  (control-plane)
 *   → первое наблюдение → ACTIVE   (gate + recorder)
 *   → expiresAt → FINALIZING       (lifecycle: таймер сессии, НЕ тик)
 *   → settlement grace → seal      (lifecycle)
 *   → release collector:raw        (lifecycle)
 *   → Gamma enrichment → header    (finalizer)
 *   → .jsonl.gz → сессия снята     (finalizer)
 * ```
 *
 * Границу датасета держит ТАЙМЕР сессии, а не каденция control-цикла: тик
 * ходит раз в секунды-десятки секунд, и ждать его значило бы дописывать в
 * датасет CLOB истёкшего рынка всё это время.
 *
 * ### Порядок старта (recorder-first)
 *
 * ```text
 * startup cleanup → recorder.start() → control-loop (runOnce + reconcile)
 * ```
 *
 * Recorder подписывается на шину ДО первого control-тика: иначе первое
 * наблюдение приобретённого рынка ушло бы в шину без записи.
 *
 * ### Порядок остановки
 *
 * ```text
 * control-loop
 *   → lifecycle.runOnce            (истёкшие сессии входят в FINALIZING)
 *   → lifecycle.awaitAllSettlementCaptures  (датасеты заморожены)
 *   → finalizer.drain → finalizer.close     (официальные резолюции/fallback)
 *   → lifecycle.close              (ACTIVE → SHUTDOWN, claim-ы сняты)
 *   → cexController.close → pmController.close → PM source.close
 *   → client.closeSubscriptions → bus.drain → recorder.close → bus.close
 * ```
 *
 * Порядок продиктован данными, а не удобством: сначала доводятся до конца
 * УЖЕ начатые записи (иначе истёкший рынок остался бы без архива, а его
 * незавершённый `.jsonl` забрал бы startup cleanup), и только потом снимаются
 * физические подписки. Затем закрывается общий PM source и его shared
 * realtime, и лишь после этого очередь шины дренируется В recorder. Каждый
 * шаг best-effort.
 *
 * `pmController.close` и `client.closeSubscriptions` отсоединяемые: они ждут
 * неотменяемых вызовов SDK без срока (зависшее рукопожатие), поэтому получают
 * четверть оставшегося бюджета, после чего лестница идёт к `bus.drain` и
 * `recorder.close` без них.
 */
import type { ILogger } from '@polymarket/logger';
import type { IClock } from '@polymarket/time';
import { Timestamp } from '@polymarket/timestamp';
import type { Result } from '@polymarket/result';
import type { MessageBusDrainError, MessageBusStats } from '@polymarket/message-bus';
import type { createPublicClient } from '@polymarket/client';
import type { CexWindowRecorder, DataRecorder } from '@polymarket/data-collection';
import type { CexWindowRecorderStats } from '@polymarket/data-collection';
import type { PolymarketSource, PolymarketSubscriptionHealth } from '@polymarket/polymarket-v2';
import type { ExternalMessageRecorder } from '@polymarket/external-message-recorder';
import type {
  ExternalMessageRecorderCexStats,
  ExternalMessageRecorderStats,
} from '@polymarket/external-message-recorder';
import type {
  PolymarketControlRuntime,
  PolymarketSubscriptionDemand,
} from '@polymarket/polymarket-control-runtime';
import type {
  PolymarketSubscriptionController,
  PolymarketSubscriptionControllerStats,
} from '@polymarket/polymarket-subscription-control';
import type {
  CexSubscriptionController,
  CexSubscriptionControllerStats,
  CexSubscriptionDemand,
} from '@polymarket/cex-subscription-control';
import type {
  CollectionLifecycleListener,
  PolymarketCollectionGate,
  PolymarketCollectionGateStats,
  PolymarketCollectionLifecycle,
  PolymarketCollectionLifecycleStats,
} from '@polymarket/collector';
import type { MarketFinalizer, MarketFinalizerStats } from '@polymarket/market-finalizer';
import type { SelectedPolymarketMarket } from '@polymarket/polymarket-v2';
import type { ControlRuntimeConfig } from './DataCollectorConfig.js';
import { requireTimerDelayMs } from './DataCollectorConfig.js';

// ───────────────────────────── Порты компонентов ─────────────────────────────

/** Порт общего bus (рантайм только дренирует и закрывает его). */
export interface CollectorBus {
  drain(): Promise<Result<void, MessageBusDrainError>>;
  close(): Promise<Result<void, MessageBusDrainError>>;
  getStats(): MessageBusStats;
}

/** Порт recording-подписчика bus. */
export type CollectorRecorder = Pick<
  ExternalMessageRecorder,
  'start' | 'close' | 'getStats' | 'getCexStats'
>;

/** Порт lifecycle collection-сессий (синхронизация, границы, остановка). */
export type CollectorLifecycle = Pick<
  PolymarketCollectionLifecycle<SelectedPolymarketMarket>,
  | 'runOnce'
  | 'syncSessions'
  | 'awaitAllSettlementCaptures'
  | 'onLifecycleEvent'
  | 'getStats'
  | 'close'
>;

/** Порт post-expiry финализатора (проход, дренаж, остановка, диагностика). */
export type CollectorFinalizer = Pick<
  MarketFinalizer,
  'runOnce' | 'drain' | 'close' | 'getStats'
>;

/** Порт storage-политики Polymarket (startup cleanup). */
export type CollectorPolymarketStorage = Pick<DataRecorder, 'cleanup'>;

/** Порт storage-политики CEX-окон (startup cleanup + статистика партиций). */
export type CollectorCexStorage = Pick<CexWindowRecorder, 'cleanup' | 'getStats'>;

/** Порт общего PM-source (закрытие + health-сигнал). */
export type CollectorPolymarketSource = Pick<
  PolymarketSource,
  'close' | 'hasFailed' | 'isClosed' | 'getSubscriptionHealth' | 'connectionResets'
>;

/** Порт официального SDK-клиента в части ЕГО собственных ресурсов. */
export type CollectorPolymarketClient = Pick<
  ReturnType<typeof createPublicClient>,
  'closeSubscriptions'
>;

/** Порт control-runtime Polymarket (один детерминированный проход). */
export type CollectorPolymarketControlRuntime = Pick<PolymarketControlRuntime, 'runOnce'>;

/** Порт PM-контроллера подписок (закрытие + диагностика). */
export type CollectorPolymarketController = Pick<
  PolymarketSubscriptionController,
  'close' | 'getStats'
>;

/** Порт CEX-контроллера подписок (сверка спроса + закрытие + диагностика). */
export type CollectorCexController = Pick<
  CexSubscriptionController,
  'reconcile' | 'close' | 'getStats'
>;

/** Порт политики допуска (только диагностика — сессиями владеет recorder). */
export type CollectorGate = Pick<PolymarketCollectionGate, 'getStats'>;

/**
 * Уже собранные компоненты контура, чьим lifecycle владеет рантайм.
 */
export interface DataCollectorComponents {
  readonly bus: CollectorBus;
  readonly recorder: CollectorRecorder;
  readonly gate: CollectorGate;
  /** Жизненный цикл начатых записей (граница датасета + снятие claim-ов). */
  readonly lifecycle: CollectorLifecycle;
  /** Post-expiry финализация (Gamma → header → архив). */
  readonly finalizer: CollectorFinalizer;
  readonly polymarketStorage: CollectorPolymarketStorage;
  readonly cexStorage: CollectorCexStorage;
  /** Общий PM source (принадлежит контуру, разделён с контроллером/discovery). */
  readonly polymarketSource: CollectorPolymarketSource;
  /** SDK-клиент (его shared realtime закрывает контур). */
  readonly polymarketClient: CollectorPolymarketClient;
  readonly polymarketControlRuntime: CollectorPolymarketControlRuntime;
  readonly polymarketController: CollectorPolymarketController;
  readonly cexController: CollectorCexController;
  /** Спрос коллектора на приобретение Polymarket-рынков (`collector:raw`). */
  readonly polymarketDemands: readonly PolymarketSubscriptionDemand[];
  /** Спрос коллектора на CEX-потоки (по одному owner на биржу). */
  readonly cexDemands: readonly CexSubscriptionDemand[];
}

/** Зависимости {@link DataCollector}. */
export interface DataCollectorDependencies {
  readonly components: DataCollectorComponents;
  readonly control: ControlRuntimeConfig;
  readonly clock: IClock;
  readonly logger: ILogger;
}

// ──────────────────────────── Операционный статус ────────────────────────────

/** Состояние рантайма. */
export type DataCollectorState = 'idle' | 'starting' | 'running' | 'stopping' | 'stopped';

/** Read-only снимок операционного состояния рантайма. */
export interface DataCollectorStatus {
  readonly state: DataCollectorState;
  readonly startedAtMs: number | null;
  readonly uptimeMs: number | null;
  /** Claim-ы/подписки PM-контроллера. */
  readonly polymarket: PolymarketSubscriptionControllerStats;
  /** Claim-ы/пулы CEX-контроллера. */
  readonly cex: CexSubscriptionControllerStats;
  /** Допуски рынков к записи (universe + policy + claim). */
  readonly gate: PolymarketCollectionGateStats;
  /** Жизненный цикл записей: активные/финализируемые сессии и границы. */
  readonly collection: PolymarketCollectionLifecycleStats;
  /** Post-expiry финализация: pending/official/fallback/discard. */
  readonly finalization: MarketFinalizerStats;
  /** Маршрутизация и запись Polymarket-сообщений. */
  readonly recorder: ExternalMessageRecorderStats;
  /** Маршрутизация и запись CEX-сообщений. */
  readonly recorderCex: ExternalMessageRecorderCexStats;
  /** Завершённые/сбойные партиции CEX-окон. */
  readonly cexWindows: CexWindowRecorderStats;
  /** Очередь и ошибки обработчиков общего bus. */
  readonly bus: MessageBusStats;
  /**
   * Циклы control-тика: застрявший проход виден здесь, а не только по
   * отсутствию эффекта (циклы независимы — остальные продолжают работать).
   */
  readonly controlLanes: readonly ControlLaneStatus[];
  /**
   * Здоровье общего PM-source: терминальные флаги и живость надзираемых
   * RTDS-фидов (последнее событие, перезапуски, безнадёжно сломанные).
   */
  readonly polymarketSource: {
    readonly hasFailed: boolean;
    readonly isClosed: boolean;
    readonly feeds: readonly PolymarketSubscriptionHealth[];
    /** Сколько раз сбрасывалось общее realtime-соединение SDK. */
    readonly connectionResets: number;
  };
}

/** Один шаг остановки контура. */
interface ShutdownStep {
  readonly name: string;
  readonly run: () => Promise<void>;
  /**
   * Шаг ждёт сетевых операций SDK, у которых нет собственного срока
   * (`subscribe()` на зависшем рукопожатии), и отменить их нельзя. Такой шаг
   * получает лишь долю оставшегося бюджета ({@link DETACHED_STEP_BUDGET_DIVISOR}),
   * после чего лестница идёт дальше без него, а сам шаг доживает в фоне.
   */
  readonly detachable?: boolean;
}

/**
 * Какую долю оставшегося бюджета остановки получает отсоединяемый шаг.
 *
 * @remarks
 * Четверть: при бюджете 30 с и трети, ушедшей на ожидание проходов циклов,
 * два отсоединяемых PM-шага забирают в худшем случае ~5 + ~3.75 с, и на
 * `bus.drain` → `recorder.close` → `bus.close` остаётся больше 10 с. Без
 * ограничения зависшее приобретение рынка (`subscribeMarket()` ждёт
 * рукопожатия до ~301 с) съедало весь бюджет, и буферы recorder-а не
 * сбрасывались вовсе.
 */
const DETACHED_STEP_BUDGET_DIVISOR = 4;

/** Независимый цикл control-тика. */
export type ControlLaneName = 'polymarket' | 'cex' | 'finalization';

/** Диагностика одного цикла control-тика. */
export interface ControlLaneStatus {
  /** Имя цикла */
  readonly name: ControlLaneName;
  /** Идёт ли проход прямо сейчас */
  readonly running: boolean;
  /** Сколько длится текущий проход (мс); `null`, если прохода нет */
  readonly runningForMs: number | null;
  /** Сколько проходов завершено */
  readonly runs: number;
}

/** Состояние цикла control-тика. */
interface ControlLane {
  readonly name: ControlLaneName;
  /** Один проход цикла; ошибки шагов он поглощает и логирует сам */
  readonly run: () => Promise<void>;
  timer: ReturnType<typeof setTimeout> | null;
  inFlight: Promise<void> | null;
  /** Начало текущего прохода (epoch ms настоящих часов) */
  startedAtMs: number | null;
  runs: number;
  /** Когда о застрявшем проходе предупреждали последний раз (epoch ms) */
  lastStallWarnAtMs: number;
}

/**
 * Через сколько проход цикла считается застрявшим (мс).
 *
 * @remarks
 * Нормальный проход занимает секунды: обход каталога и приобретения,
 * сверка CEX, Gamma-запросы финализатора. Минута без завершения — повод
 * для предупреждения в логе (повторяется не чаще раза в этот же срок).
 */
const LANE_STALL_WARN_MS = 60_000;

/**
 * Рантайм сбора: владеет composition, расписанием control-цикла и остановкой.
 *
 * @example
 * ```typescript
 * const { collector } = createDataCollector({ config, logger, clock });
 * await collector.start();
 * // ...
 * await collector.close();
 * ```
 */
export class DataCollector {
  private readonly _components: DataCollectorComponents;
  private readonly _control: ControlRuntimeConfig;
  /** Бюджет остановки (мс) — см. {@link ControlRuntimeConfig.shutdownDeadlineMs}. */
  private readonly _shutdownDeadlineMs: number;
  private readonly _clock: IClock;
  private readonly _logger: ILogger;

  private _state: DataCollectorState = 'idle';
  private _startedAtMs: number | null = null;
  /** Независимые циклы control-тика (CEX — только при CEX-спросе). */
  private readonly _lanes: readonly ControlLane[];
  /** Периодическая проверка застрявших циклов. */
  private _laneMonitor: ReturnType<typeof setInterval> | null = null;
  private readonly _activeTicks = new Set<Promise<void>>();
  private _closePromise: Promise<void> | null = null;
  private _startPromise: Promise<void> | null = null;
  /** Остановку запросили — незавершённый запуск не должен перейти в `running`. */
  private _closeRequested = false;

  /**
   * Создаёт рантайм поверх уже собранных компонентов контура.
   *
   * @param deps - Зависимости (см. {@link DataCollectorDependencies})
   */
  constructor(deps: DataCollectorDependencies) {
    this._components = deps.components;
    this._control = deps.control;
    // Те же границы, что у конфигурации окружения: рантайм собирают и
    // программно (скрипты, тесты), и `Infinity` таймер Node превратил бы в 1 мс.
    requireTimerDelayMs('control.tickMs', deps.control.tickMs);
    this._shutdownDeadlineMs = requireTimerDelayMs('control.shutdownDeadlineMs', deps.control.shutdownDeadlineMs);
    this._clock = deps.clock;
    this._logger = deps.logger.child({ component: 'DataCollector' });
    const lanes: ControlLane[] = [this._lane('polymarket', async () => this._runPolymarketLane())];
    if (deps.components.cexDemands.length > 0) {
      lanes.push(this._lane('cex', async () => this._runCexLane()));
    }
    lanes.push(this._lane('finalization', async () => this._runFinalizationLane()));
    this._lanes = lanes;
  }

  /** Текущее состояние рантайма. */
  public get state(): DataCollectorState {
    return this._state;
  }

  /**
   * Поднимает контур: startup cleanup → recorder → control-loop.
   *
   * @returns Promise завершения запуска
   * @throws {Error} При повторном старте, старте после остановки либо отказе
   *   шага запуска (уже поднятые ресурсы к этому моменту закрыты)
   */
  public async start(): Promise<void> {
    if (this._state !== 'idle') {
      throw new Error(`DataCollector.start() rejected: already ${this._state}`);
    }
    this._state = 'starting';
    this._startPromise = this._start();
    return this._startPromise;
  }

  /**
   * Тело запуска (сериализовано с остановкой через `_startPromise`).
   *
   * @remarks
   * Остановка, запрошенная во время запуска, проверяется после каждого
   * ожидания до старта recorder: её бюджет уже идёт, и поздно завершившийся
   * cleanup не должен поднять контур, от которого остановка уже отказалась
   * ждать (иначе после `stopped` остался бы работающий recorder и тики).
   */
  private async _start(): Promise<void> {
    const rollback: ShutdownStep[] = [];
    try {
      // 1. Startup cleanup незавершённых артефактов прошлого запуска.
      await this._components.polymarketStorage.cleanup();
      if (this._closeRequested) return this._abortStart();
      await this._components.cexStorage.cleanup();
      if (this._closeRequested) return this._abortStart();

      // 2. Recorder-first: подписка на bus (и старт CEX-окон) раньше ingress.
      this._components.recorder.start();
      rollback.push({
        name: 'recorder.close',
        run: async () => this._components.recorder.close(),
      });
      rollback.push({
        name: 'finalizer.close',
        run: async () => this._components.finalizer.close(),
      });
      rollback.push({
        name: 'lifecycle.close',
        run: async () => this._components.lifecycle.close(),
      });

      this._startedAtMs = this._nowMs();
      this._state = 'running';
      // 3. Control-loop запускается ПОСЛЕДНИМ: первый тик открывает подписки.
      for (const lane of this._lanes) {
        this._scheduleLane(lane, 0);
      }
      this._startLaneMonitor();
      this._logger.info('Data collector started', {
        acquireLimit: this._control.acquireLimit,
        controlTickMs: this._control.tickMs,
        polymarketDemands: this._components.polymarketDemands.length,
        cexDemands: this._components.cexDemands.length,
      });
    } catch (error) {
      this._logger.error('Data collector startup failed, rolling back', {
        error: error instanceof Error ? error.message : String(error),
      });
      for (const step of rollback.reverse()) {
        await this._runStep(step);
      }
      await this._runStep({
        name: 'bus.close',
        run: async () => {
          await this._components.bus.close();
        },
      });
      this._state = 'stopped';
      throw error;
    }
  }

  /**
   * Прерывает запуск, остановку которого уже запросили.
   *
   * @returns Promise завершения отката
   *
   * @remarks
   * Recorder к этому моменту не стартовал, подписок и тиков нет: откатывать
   * нечего, кроме общей шины.
   */
  private async _abortStart(): Promise<void> {
    this._logger.warn('Data collector start aborted: shutdown was requested during startup');
    await this._runStep({
      name: 'bus.close',
      run: async () => {
        await this._components.bus.close();
      },
    });
    this._state = 'stopped';
  }

  /**
   * Останавливает контур в порядке, обратном запуску (идемпотентен).
   *
   * @returns Promise завершения остановки
   *
   * @remarks
   * Бюджет остановки отсчитывается от ЗАПРОСА остановки, а не от входа в
   * лестницу: остановка во время зависшего запуска (startup cleanup) иначе
   * ждала бы его без всякого предела.
   */
  public async close(): Promise<void> {
    if (this._closePromise !== null) {
      return this._closePromise;
    }
    if (this._state === 'idle' || this._state === 'stopped') {
      this._state = 'stopped';
      return;
    }
    this._closeRequested = true;
    this._closePromise = this._closeAfterStart(Date.now() + this._shutdownDeadlineMs);
    return this._closePromise;
  }

  /**
   * Дожидается незавершённого запуска (в пределах бюджета) и гасит контур.
   *
   * @param deadlineAtMs - Момент, когда бюджет остановки истекает (epoch ms)
   * @returns Promise завершения остановки
   */
  private async _closeAfterStart(deadlineAtMs: number): Promise<void> {
    if (this._startPromise !== null) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const outcome = await Promise.race([
        this._startPromise.then(
          () => 'started' as const,
          () => 'started' as const,
        ),
        new Promise<'deadline'>((resolve) => {
          timer = setTimeout(() => resolve('deadline'), Math.max(0, deadlineAtMs - Date.now()));
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
      if (outcome === 'deadline') {
        // Запуск завис (например, startup cleanup). Он сам откатится, когда
        // освободится: `_closeRequested` уже выставлен.
        this._logger.error('Shutdown deadline exceeded while the collector was still starting', {
          deadlineMs: this._shutdownDeadlineMs,
        });
        this._state = 'stopped';
        return;
      }
    }
    if (this._state === 'stopped') {
      return;
    }
    this._state = 'stopping';
    return this._close(deadlineAtMs);
  }

  /**
   * Возвращает read-only снимок операционного состояния.
   *
   * @returns Текущее состояние рантайма и его компонентов
   */
  public status(): DataCollectorStatus {
    const nowMs = this._nowMs();
    return {
      state: this._state,
      startedAtMs: this._startedAtMs,
      uptimeMs: this._startedAtMs === null ? null : nowMs - this._startedAtMs,
      polymarket: this._components.polymarketController.getStats(),
      cex: this._components.cexController.getStats(),
      gate: this._components.gate.getStats(),
      collection: this._components.lifecycle.getStats(),
      finalization: this._components.finalizer.getStats(),
      recorder: this._components.recorder.getStats(),
      recorderCex: this._components.recorder.getCexStats(),
      cexWindows: this._components.cexStorage.getStats(),
      bus: this._components.bus.getStats(),
      controlLanes: this._lanes.map((lane) => ({
        name: lane.name,
        running: lane.inFlight !== null,
        runningForMs: lane.startedAtMs === null ? null : Date.now() - lane.startedAtMs,
        runs: lane.runs,
      })),
      polymarketSource: {
        hasFailed: this._components.polymarketSource.hasFailed,
        isClosed: this._components.polymarketSource.isClosed,
        feeds: this._components.polymarketSource.getSubscriptionHealth(),
        connectionResets: this._components.polymarketSource.connectionResets,
      },
    };
  }

  /**
   * Выполняет по одному проходу каждого цикла control-тика (публично — для
   * детерминированных тестов).
   *
   * @returns Promise завершения всех проходов
   *
   * @remarks
   * Control-тик — это три НЕЗАВИСИМЫХ цикла, у каждого свой таймер:
   *
   * ```text
   * polymarket     pmControlRuntime.runOnce → lifecycle.runOnce
   * cex            cexController.reconcile (только при CEX-спросе)
   * finalization   finalizer.runOnce (Gamma enrichment замороженных датасетов)
   * ```
   *
   * ### Почему циклы разделены
   *
   * Раньше все шаги шли одной цепочкой, и следующий тик планировался только
   * после её конца. `catch` изолировал ОШИБКИ, но не зависание: PM-проход,
   * повисший на `subscribe()` SDK (у `connect()` нет таймаута), останавливал
   * CEX-сверку, финализатор и lifecycle — молча, без единой строки в логе.
   *
   * Каждый цикл single-flight: следующий проход не начинается, пока не
   * закончился текущий (повисший проход не плодит параллельные копии), и
   * планируется через `tickMs` после СВОЕГО завершения. Застрявший цикл виден
   * в `status().controlLanes` и в предупреждении лога.
   *
   * ### Почему lifecycle остаётся в PM-цикле
   *
   * Снос сирот в `lifecycle.runOnce` опирается на то, что PM-проход этого
   * тика дождан (claim-ы приобретений уже на месте). Граница датасета от
   * PM-цикла не зависит: истечение держит собственный таймер сессии.
   *
   * ### Момент CEX-решения
   *
   * CEX-сверка читает часы сама, непосредственно перед сверкой. Раньше она
   * получала `ranAt` PM-прохода — и делила его судьбу: CEX-решение не должно
   * зависеть от доступности Gamma и SDK Polymarket.
   *
   * Отказ любого шага не отменяет остальные.
   *
   * @example
   * ```typescript
   * await collector.start();
   * await collector.tick(); // по проходу каждого цикла
   * ```
   */
  public async tick(): Promise<void> {
    await Promise.all(this._lanes.map(async (lane) => this._runLane(lane)));
  }

  /** Проход PM-цикла: спрос на рынки, затем lifecycle (см. {@link tick}). */
  private async _runPolymarketLane(): Promise<void> {
    try {
      await this._components.polymarketControlRuntime.runOnce(this._components.polymarketDemands);
    } catch (error) {
      this._logger.error('Polymarket control tick failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    try {
      await this._components.lifecycle.runOnce();
    } catch (error) {
      this._logger.error('Collection lifecycle tick failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Проход CEX-цикла: сверка спроса по свежим часам (см. {@link tick}). */
  private async _runCexLane(): Promise<void> {
    try {
      await this._components.cexController.reconcile(this._components.cexDemands, Timestamp.now(this._clock));
    } catch (error) {
      this._logger.error('CEX reconcile tick failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Проход цикла финализации (см. {@link tick}). */
  private async _runFinalizationLane(): Promise<void> {
    try {
      await this._components.finalizer.runOnce();
    } catch (error) {
      this._logger.error('Finalization tick failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Подписывает наблюдателя на переходы collection lifecycle.
   *
   * @param listener - Слушатель переходов (`STARTED`/`FINALIZING`/`SEALED`/
   *   `COMPLETED`/`DROPPED`)
   * @returns Функция отписки
   *
   * @remarks
   * Passthrough в lifecycle: события эмитит тот, кто переход и совершает,
   * поэтому переход, уместившийся между двумя control-тиками, не теряется.
   * Нужен verification-прогонам (заморозка сэмплов ровно на границе рынка).
   *
   * @example
   * ```typescript
   * collector.onMarketLifecycle((event) => log.push(`${event.kind}:${String(event.marketId)}`));
   * ```
   */
  public onMarketLifecycle(listener: CollectionLifecycleListener): () => void {
    return this._components.lifecycle.onLifecycleEvent(listener);
  }

  /**
   * Graceful wind-down финализаций БЕЗ остановки контура.
   *
   * @returns Promise завершения дренажа
   *
   * @remarks
   * Доводит до конца уже начатые финализации: опрос Gamma продолжается
   * штатным cadence, пока не станет известен официальный итог (или не
   * исчерпается бюджет). Вызывается ПЕРЕД {@link DataCollector.close},
   * когда остановку можно себе позволить подождать; сам `close()` дренаж не
   * навязывает — он прерывает ожидание аварийным best-known путём.
   *
   * Перед дренажем истёкшие сессии переводятся в FINALIZING и их датасеты
   * замораживаются: иначе финализатор дренировал бы неполный набор.
   */
  public async drain(): Promise<void> {
    await this._runStep({
      name: 'lifecycle.runOnce',
      run: async () => this._components.lifecycle.runOnce(),
    });
    await this._runStep({
      name: 'lifecycle.awaitAllSettlementCaptures',
      run: async () => this._components.lifecycle.awaitAllSettlementCaptures(),
    });
    await this._runStep({ name: 'finalizer.drain', run: async () => this._components.finalizer.drain() });
  }

  // ───────────────────────────── Внутреннее ─────────────────────────────

  /** Текущее время в миллисекундах (`IClock` отдаёт `Date`). */
  private _nowMs(): number {
    return this._clock.now().getTime();
  }

  /**
   * Полная лестница остановки контура.
   *
   * @param deadlineAtMs - Момент истечения бюджета остановки (epoch ms),
   *   отсчитанный от запроса остановки
   * @returns Promise завершения остановки
   */
  private async _close(deadlineAtMs: number): Promise<void> {
    this._logger.info('Data collector stopping', { status: this.status() });

    for (const lane of this._lanes) {
      if (lane.timer !== null) {
        clearTimeout(lane.timer);
        lane.timer = null;
      }
    }
    if (this._laneMonitor !== null) {
      clearInterval(this._laneMonitor);
      this._laneMonitor = null;
    }
    // Бюджет включается ДО ожидания тиков: зависший control-тик — такой же
    // повод не ждать, как зависший шаг лестницы, и раньше он обходил дедлайн
    // с чёрного хода (таймер создавался уже после этого цикла).
    const startedAtMs = Date.now();
    let expired = false;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<'deadline'>((resolve) => {
      deadlineTimer = setTimeout(() => {
        expired = true;
        resolve('deadline');
      }, Math.max(0, deadlineAtMs - Date.now()));
      deadlineTimer.unref?.();
    });

    const drainTicks = (async (): Promise<void> => {
      while (this._activeTicks.size > 0) {
        await Promise.allSettled([...this._activeTicks]);
      }
    })();
    // Идущие проходы циклов ждём не дольше трети бюджета. Ждать их весь
    // бюджет значило бы при повисшем PM-проходе (subscribe() SDK без
    // таймаута) не выполнить НИ ОДНОГО шага лестницы: буферы recorder-а не
    // сброшены, fallback-архивы не записаны, а закрытие source — тот шаг,
    // который мог бы освободить повисший вызов, — так и не начат. Шаги
    // лестницы рассчитаны на работу рядом с идущими операциями: закрытие
    // компонента обрывает или пережидает их само.
    let laneGraceTimer: ReturnType<typeof setTimeout> | undefined;
    const laneGrace = new Promise<void>((resolve) => {
      laneGraceTimer = setTimeout(resolve, Math.floor(Math.max(0, deadlineAtMs - Date.now()) / 3));
      laneGraceTimer.unref?.();
    });
    await Promise.race([drainTicks, deadline, laneGrace]);
    clearTimeout(laneGraceTimer);
    const stuckLanes = this._lanes.filter((lane) => lane.inFlight !== null).map((lane) => lane.name);
    if (stuckLanes.length > 0 && !expired) {
      this._logger.warn('Control lane passes still running at shutdown; proceeding with the shutdown ladder', {
        lanes: stuckLanes,
      });
    }

    const steps: ShutdownStep[] = [
      // 1. Доводим до конца УЖЕ начатые записи. Истёкшие сессии входят в
      // FINALIZING, их датасеты замораживаются, claim-ы снимаются — только
      // после этого имеет смысл дренировать финализатор.
      { name: 'lifecycle.runOnce', run: async () => this._components.lifecycle.runOnce() },
      {
        name: 'lifecycle.awaitAllSettlementCaptures',
        run: async () => this._components.lifecycle.awaitAllSettlementCaptures(),
      },
      // ДРЕНАЖА ЗДЕСЬ НЕТ — сознательно. `finalizer.drain()` крутится, пока
      // `_pending` не опустеет, а `_pending` во время остановки РАСТЁТ: шаг 3
      // ниже (`lifecycle.close`) идёт позже, поэтому рынки, не истёкшие к
      // моменту сигнала, продолжают жить по таймерам, доходят до экспирации
      // уже во время остановки и встают в ту же очередь. Дренаж догоняет
      // движущуюся цель: замер run-02 — 26 минут, теоретический потолок
      // ~75 (дожитие 15-минутного рынка + `enrichmentMaxWaitMs`).
      //
      // Остановка обязана быть быстрой и предсказуемой, как выдернутое
      // питание: при выходе за `max_memory_restart` или при зависании ждать
      // дренажа абсурдно — нужен немедленный рестарт. Всё, что не успело
      // стать архивом, теряется осознанно: незавершённые датасеты удаляет
      // `lifecycle.close`, а остатки после жёсткого убийства — startup
      // cleanup следующего запуска. Claim-ы живут в памяти процесса, поэтому
      // залипших владельцев после смерти не остаётся.
      // 2. Финализатор закрывается: официальный итог → архив, иначе
      // deterministic fallback, иначе discard (собственная policy пакета).
      { name: 'finalizer.close', run: async () => this._components.finalizer.close() },
      // 3. Оставшиеся ACTIVE-сессии (рынок ещё не истёк) закрываются как
      // SHUTDOWN — незавершённый датасет удаляет storage; их claim-ы снимаются.
      { name: 'lifecycle.close', run: async () => this._components.lifecycle.close() },
      // 4. Снимаем спрос-владение: CEX-контроллер закрывает СВОИ источники,
      // PM-контроллер снимает claim-ы и RTDS-ссылки (source он НЕ закрывает).
      { name: 'cexController.close', run: async () => this._components.cexController.close() },
      // PM-контроллер дожидается идущих приобретений рынков, а приобретение
      // ждёт `subscribeMarket()` без срока: на зависшем рукопожатии это до
      // ~301 с, и ни закрытие source, ни `closeSubscriptions()` его не
      // прерывают. Поэтому шаг отсоединяемый: не уложился в долю бюджета —
      // лестница идёт к сбросу данных без него.
      {
        name: 'polymarketController.close',
        run: async () => this._components.polymarketController.close(),
        detachable: true,
      },
      // 5. Затем общий PM source (принадлежит контуру) и его shared realtime.
      { name: 'polymarketSource.close', run: async () => this._components.polymarketSource.close() },
      // `closeSubscriptions()` SDK ждёт идущее рукопожатие (`close()` при
      // CONNECTING дожидается его исхода) — та же причина отсоединения.
      {
        name: 'polymarketClient.closeSubscriptions',
        run: async () => this._components.polymarketClient.closeSubscriptions(),
        detachable: true,
      },
      // 6. Дренаж очереди В recorder, затем закрытие recorder и самой шины.
      {
        name: 'bus.drain',
        run: async () => {
          const drained = await this._components.bus.drain();
          if (!drained.ok) {
            throw new Error(`bus.drain rejected: ${drained.error.message}`);
          }
        },
      },
      { name: 'recorder.close', run: async () => this._components.recorder.close() },
      {
        name: 'bus.close',
        run: async () => {
          const closed = await this._components.bus.close();
          if (!closed.ok) {
            throw new Error(`bus.close rejected: ${closed.error.message}`);
          }
        },
      },
    ];

    const detachedSteps: string[] = [];
    const ladder = (async () => {
      for (const step of steps) {
        // Истёкший бюджет останавливает ЗАПУСК следующих шагов: продолжать
        // лестницу после того, как мы перестали её ждать, — чистая работа
        // в пустоту, а её шаги ходят в сеть.
        if (expired) {
          return;
        }
        if (step.detachable === true) {
          if (!(await this._runDetachableStep(step, deadlineAtMs))) {
            detachedSteps.push(step.name);
          }
        } else {
          await this._runStep(step);
        }
      }
    })();
    const outcome = await Promise.race([ladder.then(() => 'done' as const), deadline]);
    if (deadlineTimer !== undefined) {
      clearTimeout(deadlineTimer);
    }
    if (outcome === 'deadline') {
      // Ждать дальше нельзя: остановка обязана укладываться в бюджет
      // супервизора. Незакрытые ресурсы освободит выход процесса, а
      // недописанные файлы — startup cleanup следующего запуска.
      this._logger.error('Shutdown deadline exceeded, abandoning remaining steps', {
        deadlineMs: this._shutdownDeadlineMs,
      });
    }

    this._state = 'stopped';
    this._logger.info('Data collector stopped', {
      elapsedMs: Date.now() - startedAtMs,
      completedLadder: outcome === 'done',
      detachedSteps,
    });
  }

  /**
   * Выполняет отсоединяемый шаг остановки в пределах доли оставшегося бюджета.
   *
   * @param step - Шаг с `detachable: true`
   * @param deadlineAtMs - Момент истечения всего бюджета остановки (epoch ms)
   * @returns `true`, если шаг завершился в своей доле; `false`, если лестница
   *   пошла дальше без него
   *
   * @remarks
   * Доля — `остаток / {@link DETACHED_STEP_BUDGET_DIVISOR}`, считается в
   * момент начала шага. Не уложившийся шаг не отменяется (отменять нечем:
   * ждёт он неотменяемого вызова SDK) и доживает в фоне; его поздний отказ
   * поглощает {@link DataCollector._runStep}, поэтому unhandled rejection не
   * возникает. Последующие шаги рассчитаны на это: source закрывается рядом с
   * идущим приобретением, и поздно пришедшая подписка отвергается им самим.
   *
   * @example
   * ```typescript
   * const finished = await this._runDetachableStep(step, deadlineAtMs);
   * if (!finished) detachedSteps.push(step.name);
   * ```
   */
  private async _runDetachableStep(step: ShutdownStep, deadlineAtMs: number): Promise<boolean> {
    const sliceMs = Math.floor(Math.max(0, deadlineAtMs - Date.now()) / DETACHED_STEP_BUDGET_DIVISOR);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const slice = new Promise<'detached'>((resolve) => {
      timer = setTimeout(() => resolve('detached'), sliceMs);
      timer.unref?.();
    });
    const outcome = await Promise.race([this._runStep(step).then(() => 'done' as const), slice]);
    clearTimeout(timer);
    if (outcome === 'detached') {
      this._logger.warn('Shutdown step did not finish within its budget slice; continuing the ladder without it', {
        step: step.name,
        sliceMs,
      });
      return false;
    }
    return true;
  }

  /** Выполняет шаг остановки, поглощая и логируя его отказ. */
  private async _runStep(step: ShutdownStep): Promise<void> {
    try {
      await step.run();
    } catch (error) {
      this._logger.error('Shutdown step failed, continuing', {
        step: step.name,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Создаёт состояние цикла control-тика.
   *
   * @param name - Имя цикла
   * @param run - Один проход цикла
   * @returns Состояние цикла без таймера и прохода
   */
  private _lane(name: ControlLaneName, run: () => Promise<void>): ControlLane {
    return { name, run, timer: null, inFlight: null, startedAtMs: null, runs: 0, lastStallWarnAtMs: 0 };
  }

  /**
   * Запускает проход цикла либо присоединяется к идущему (single-flight).
   *
   * @param lane - Цикл
   * @returns Promise завершения прохода; не отклоняется
   */
  private async _runLane(lane: ControlLane): Promise<void> {
    if (lane.inFlight !== null) {
      return lane.inFlight;
    }
    lane.startedAtMs = Date.now();
    const running = (async (): Promise<void> => {
      try {
        await lane.run();
      } catch (error) {
        this._logger.error('Control lane pass failed', {
          lane: lane.name,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    })().finally(() => {
      lane.inFlight = null;
      lane.startedAtMs = null;
      lane.runs++;
      this._activeTicks.delete(running);
    });
    lane.inFlight = running;
    this._activeTicks.add(running);
    return running;
  }

  /**
   * Планирует следующий проход цикла (пауза ОТСЧИТЫВАЕТСЯ ПОСЛЕ завершения
   * его текущего прохода).
   *
   * @param lane - Цикл
   * @param delayMs - Пауза до прохода (мс)
   */
  private _scheduleLane(lane: ControlLane, delayMs: number): void {
    if (this._state !== 'running') {
      return;
    }
    lane.timer = setTimeout(() => {
      lane.timer = null;
      if (this._state !== 'running') {
        return;
      }
      void this._runLane(lane).finally(() => {
        this._scheduleLane(lane, this._control.tickMs);
      });
    }, delayMs);
    // Таймеры циклов СОЗНАТЕЛЬНО не `unref`-ятся: это сердцебиение рантайма,
    // и пока контур работает, оно обязано удерживать процесс живым.
    //
    // Все остальные таймеры контура (flush storage, окна CEX, expiry сессий,
    // печать статуса) `unref`-нуты — правильно, они не должны мешать
    // завершению. Но если `unref`-нуть И эти, живых хэндлов у процесса не
    // остаётся вовсе: первый тик планируется ДО того, как открыта хоть одна
    // подписка, и Node выходит с кодом 13 («unsettled top-level await»),
    // не успев его выполнить. Под `tsx` это было незаметно — его загрузчик
    // держал event loop за нас, — и проявилось только при запуске из `dist`.
    //
    // Остановке таймеры не мешают: `_close()` снимает их явно.
  }

  /**
   * Запускает периодическую проверку застрявших циклов.
   *
   * @remarks
   * Циклы независимы, поэтому повисший проход больше не останавливает
   * остальные — но и сам по себе он бы не проявился. Проверка пишет
   * предупреждение, если проход идёт дольше {@link LANE_STALL_WARN_MS}
   * (не чаще раза в этот же срок на цикл). Таймер `unref`-нут.
   */
  private _startLaneMonitor(): void {
    this._laneMonitor = setInterval(() => {
      const nowMs = Date.now();
      for (const lane of this._lanes) {
        if (lane.startedAtMs === null) continue;
        const runningForMs = nowMs - lane.startedAtMs;
        if (runningForMs < LANE_STALL_WARN_MS || nowMs - lane.lastStallWarnAtMs < LANE_STALL_WARN_MS) continue;
        lane.lastStallWarnAtMs = nowMs;
        this._logger.warn('Control lane pass is still running; other lanes continue', {
          lane: lane.name,
          runningForMs,
        });
      }
    }, Math.min(LANE_STALL_WARN_MS, this._control.tickMs));
    this._laneMonitor.unref?.();
  }
}
