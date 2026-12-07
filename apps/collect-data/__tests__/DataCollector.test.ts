/**
 * Рантайм сбора после Collector-cutover: порядок запуска/остановки, control-тик
 * (спрос через control-plane), откат и операционный статус.
 *
 * @remarks
 * Компоненты — узкие fakes; проверяется РАНТАЙМ, а не поведение контроллеров.
 */
import { describe, it, expect } from '@jest/globals';
import { DataCollector } from '../src/runtime/DataCollector.js';
import type { ControlRuntimeConfig } from '../src/runtime/DataCollectorConfig.js';
import { CapturingLogger, FakeClock, makeFakeContour } from './helpers/fakes.js';

const CONTROL: ControlRuntimeConfig = {
  acquireLimit: 20,
  tickMs: 5_000,
  // Короткий бюджет: тест на зависший шаг иначе стоил бы 10 секунд.
  shutdownDeadlineMs: 500,
};

function makeCollector(options: { readonly cex?: boolean } = {}) {
  const contour = makeFakeContour(options);
  const collector = new DataCollector({
    components: contour.components,
    control: CONTROL,
    clock: new FakeClock(),
    logger: new CapturingLogger(),
  });
  return { contour, collector };
}

describe('DataCollector.start() — порядок запуска (recorder-first)', () => {
  it('cleanup → recorder.start ДО первого control-тика', async () => {
    const { contour, collector } = makeCollector();
    await collector.start();
    // Даём запланированному тику (delay 0) выполниться.
    await collector.tick();

    const order = contour.log.calls;
    expect(order.indexOf('polymarketStorage.cleanup')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('cexStorage.cleanup')).toBeGreaterThanOrEqual(0);
    // recorder.start строго ПОСЛЕ cleanup и строго ДО любого runOnce.
    expect(contour.log.orderOf('recorder.start')).toBeGreaterThan(
      contour.log.orderOf('polymarketStorage.cleanup'),
    );
    expect(contour.log.orderOf('recorder.start')).toBeLessThan(
      contour.log.orderOf('pmControlRuntime.runOnce'),
    );
    expect(collector.state).toBe('running');

    await collector.close();
  });

  it('повторный start() отклоняется', async () => {
    const { collector } = makeCollector();
    await collector.start();
    await expect(collector.start()).rejects.toThrow('already');
    await collector.close();
  });

  it('отказ recorder.start откатывает контур (bus закрыт) и отклоняет start()', async () => {
    const { contour, collector } = makeCollector();
    contour.recorder.startFailure = new Error('recorder boom');

    await expect(collector.start()).rejects.toThrow('recorder boom');

    // Шаг, бросивший ошибку, в rollback не попал (LIFO-откат добавляется ПОСЛЕ
    // успеха шага), но контур не остаётся «поднятым»: bus закрыт, а с ним
    // сняты любые подписки, которые recorder успел оформить до отказа.
    expect(contour.log.calls).toContain('bus.close');
    expect(collector.state).toBe('stopped');
    // Тик не планировался: до control-loop дело не дошло.
    expect(contour.log.calls).not.toContain('pmControlRuntime.runOnce');
  });
});

describe('DataCollector.tick() — спрос через control-plane', () => {
  it('один тик = runOnce(PM demands) + reconcile(CEX demands)', async () => {
    const { contour, collector } = makeCollector({ cex: true });
    await collector.start();
    await collector.tick();

    expect(contour.polymarketControlRuntime.demandsSeen.length).toBeGreaterThanOrEqual(1);
    expect(contour.polymarketControlRuntime.demandsSeen[0]?.[0]?.ownerKey).toBe('collector:raw');
    expect(contour.cexController.demandsSeen.length).toBeGreaterThanOrEqual(1);
    expect(contour.cexController.demandsSeen[0]?.[0]?.ownerKey).toBe('collector:raw:binance');
    // runOnce перед reconcile в одном тике.
    expect(contour.log.orderOf('pmControlRuntime.runOnce')).toBeLessThan(
      contour.log.orderOf('cexController.reconcile'),
    );

    await collector.close();
  });

  it('без CEX-спроса reconcile НЕ вызывается', async () => {
    const { contour, collector } = makeCollector({ cex: false });
    await collector.start();
    await collector.tick();

    expect(contour.polymarketControlRuntime.demandsSeen.length).toBeGreaterThanOrEqual(1);
    expect(contour.cexController.demandsSeen).toHaveLength(0);
    expect(contour.log.calls).not.toContain('cexController.reconcile');

    await collector.close();
  });

  it('CEX-сверка читает часы сама — не ждёт и не наследует момент PM-прохода', async () => {
    // CEX-решение не должно делить судьбу Gamma и SDK Polymarket: циклы
    // независимы, и CEX берёт свежие показания часов прямо перед сверкой.
    const { contour, collector } = makeCollector({ cex: true });
    await collector.start();
    await collector.tick();

    expect(contour.cexController.momentsSeen.length).toBeGreaterThanOrEqual(1);
    expect(contour.cexController.momentsSeen[0]?.toNumber()).toBe(Date.parse('2026-09-01T18:00:00.000Z'));

    await collector.close();
  });

  it('если PM-проход отказал, CEX-сверка идёт по свежим часам', async () => {
    const { contour, collector } = makeCollector({ cex: true });
    contour.polymarketControlRuntime.runFailure = new Error('gamma down');
    await collector.start();
    await collector.tick();

    // Единого момента тика нет — CEX-решение не должно зависеть от Gamma.
    expect(contour.cexController.demandsSeen.length).toBeGreaterThanOrEqual(1);
    expect(contour.cexController.momentsSeen[0]?.toNumber()).toBe(
      Date.parse('2026-09-01T18:00:00.000Z'),
    );

    await collector.close();
  });

  it('тик синхронизирует lifecycle и делает проход финализатора', async () => {
    const { contour, collector } = makeCollector({ cex: true });
    await collector.start();
    contour.log.clear();
    await collector.tick();

    expect(contour.lifecycle.runOnceCalls).toBeGreaterThanOrEqual(1);
    expect(contour.finalizer.runOnceCalls).toBeGreaterThanOrEqual(1);
    // Lifecycle — в PM-цикле, строго ПОСЛЕ его прохода: снос сирот опирается
    // на то, что claim-ы приобретений этого тика уже на месте.
    expect(contour.log.orderOf('pmControlRuntime.runOnce')).toBeLessThan(
      contour.log.orderOf('lifecycle.runOnce'),
    );

    await collector.close();
  });

  it('отказ lifecycle.runOnce не отменяет проход финализатора', async () => {
    const { contour, collector } = makeCollector({ cex: false });
    await collector.start();
    contour.lifecycle.runOnceFailure = new Error('lifecycle boom');

    await collector.tick();

    expect(contour.finalizer.runOnceCalls).toBeGreaterThanOrEqual(1);
    await collector.close();
  });

  it('отказ runOnce не роняет тик (best-effort)', async () => {
    const { contour, collector } = makeCollector();
    contour.polymarketControlRuntime.runFailure = new Error('gamma down');
    await collector.start();

    await expect(collector.tick()).resolves.toBeUndefined();
    expect(collector.state).toBe('running');

    await collector.close();
  });
});

describe('DataCollector.close() — лестница остановки', () => {
  it('порядок: lifecycle/finalizer → controllers → source → client → drain → recorder → bus.close', async () => {
    const { contour, collector } = makeCollector({ cex: true });
    await collector.start();
    await collector.close();

    const order = [
      // Сначала доводятся до конца УЖЕ начатые записи…
      'lifecycle.runOnce',
      'lifecycle.awaitAllSettlementCaptures',
      'finalizer.close',
      'lifecycle.close',
      // …и только потом снимаются физические подписки.
      'cexController.close',
      'polymarketController.close',
      'polymarketSource.close',
      'polymarketClient.closeSubscriptions',
      'bus.drain',
      'recorder.close',
      'bus.close',
    ];
    for (let i = 0; i < order.length - 1; i++) {
      expect(contour.log.orderOf(order[i]!)).toBeLessThan(contour.log.orderOf(order[i + 1]!));
    }
    expect(collector.state).toBe('stopped');
  });

  it('НЕ дренирует финализатор: остановка не ждёт дожития рынков', async () => {
    // `drain()` крутится, пока `_pending` не опустеет, а во время остановки
    // он РАСТЁТ: активные рынки доходят до экспирации уже после сигнала и
    // встают в ту же очередь. Замер run-02 — 26 минут при `kill_timeout`
    // 180 с. Остановка обязана быть быстрой, как выдернутое питание;
    // недоархивированное теряется осознанно и подметается startup cleanup.
    const { contour, collector } = makeCollector();
    await collector.start();
    await collector.close();

    expect(contour.log.calls).not.toContain('finalizer.drain');
    // Финализатор при этом ЗАКРЫВАЕТСЯ — иначе остались бы его таймеры.
    expect(contour.log.calls).toContain('finalizer.close');
  });

  it('укладывается в бюджет остановки, даже если шаг завис', async () => {
    // Зависший vendor не имеет права задержать остановку: супервизор
    // перезапускает процесс и по выходу за память, и по зависанию.
    const { contour, collector } = makeCollector();
    await collector.start();
    contour.polymarketSource.holdClose();

    const startedAt = Date.now();
    await collector.close();

    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(collector.state).toBe('stopped');
  });

  it('приобретение, повисшее в subscribeMarket(), не лишает recorder сброса буферов', async () => {
    // PM-контроллер дожидается идущих приобретений, а `subscribeMarket()` на
    // зависшем рукопожатии ждёт до ~301 с. Без доли бюджета шаг съедал всю
    // остановку: bus.drain и recorder.close не выполнялись вовсе.
    const { contour, collector } = makeCollector();
    await collector.start();
    contour.polymarketController.holdClose = true;

    const startedAt = Date.now();
    await collector.close();

    // Главная проверка — recorder закрыт; время — с запасом на планировщик CI,
    // как в соседних тестах бюджета.
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(contour.log.calls).toContain('polymarketSource.close');
    expect(contour.log.calls).toContain('bus.drain');
    expect(contour.recorder.closeCalls).toBe(1);
    expect(contour.log.calls).toContain('bus.close');
    expect(collector.state).toBe('stopped');
  });

  it('closeSubscriptions(), ждущий зависшее рукопожатие, не лишает recorder сброса буферов', async () => {
    const { contour, collector } = makeCollector();
    await collector.start();
    contour.polymarketClient.holdCloseSubscriptions = true;

    await collector.close();

    expect(contour.log.calls).toContain('bus.drain');
    expect(contour.recorder.closeCalls).toBe(1);
    expect(contour.log.calls).toContain('bus.close');
  });

  it('идемпотентна: повторный close() возвращает тот же результат', async () => {
    const { contour, collector } = makeCollector();
    await collector.start();
    await collector.close();
    await collector.close();
    // Лестница отработала РОВНО один раз.
    expect(contour.recorder.closeCalls).toBe(1);
    expect(contour.polymarketSource.closeCalls).toBe(1);
  });

  it('best-effort: отказ одного шага не отменяет остальные', async () => {
    const { contour, collector } = makeCollector();
    await collector.start();
    contour.bus.drainFailure = { message: 'drain boom' } as never;

    await collector.close();

    // Несмотря на отказ drain, recorder и bus всё равно закрыты.
    expect(contour.recorder.closeCalls).toBe(1);
    expect(contour.log.calls).toContain('bus.close');
    expect(collector.state).toBe('stopped');
  });

  it('close() до start() — no-op', async () => {
    const { contour, collector } = makeCollector();
    await collector.close();
    expect(contour.log.calls).toHaveLength(0);
    expect(collector.state).toBe('stopped');
  });
});

describe('DataCollector — гонка запуска и остановки', () => {
  it('close(), пришедший во время start(), прерывает подъём: recorder и тики не стартуют', async () => {
    const { contour, collector } = makeCollector();
    const starting = collector.start();
    const closing = collector.close();
    await Promise.all([starting, closing]);

    expect(collector.state).toBe('stopped');
    // Остановку запросили до старта recorder — поднимать контур, чтобы тут же
    // его гасить, незачем: откатывается только общая шина.
    expect(contour.recorder.startCalls).toBe(0);
    expect(contour.log.calls).toContain('bus.close');
    expect(contour.log.calls).not.toContain('pmControlRuntime.runOnce');
  });

  it('бюджет остановки идёт от запроса: зависший startup cleanup не держит close()', async () => {
    // RUN-02: раньше close() ждал запуск без предела, а таймер бюджета
    // создавался только в лестнице — после того, как запуск закончится.
    const { contour, collector } = makeCollector();
    let releaseCleanup!: () => void;
    contour.polymarketStorage.cleanupHold = new Promise<void>((resolve) => {
      releaseCleanup = resolve;
    });
    const starting = collector.start();

    const startedAt = Date.now();
    await collector.close();
    expect(Date.now() - startedAt).toBeLessThan(2_000); // бюджет 500 мс
    expect(collector.state).toBe('stopped');

    // Cleanup освободился ПОСЛЕ остановки: контур не должен подняться.
    releaseCleanup();
    await starting;
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    expect(collector.state).toBe('stopped');
    expect(contour.recorder.startCalls).toBe(0);
    // После запроса остановки запуск не делает больше никакой работы.
    expect(contour.cexStorage.cleanupCalls).toBe(0);
    expect(contour.log.calls).not.toContain('pmControlRuntime.runOnce');
  });
});

describe('циклы control-тика независимы (CTRL-05)', () => {
  it('зависший PM-проход не останавливает CEX-сверку и финализатор', async () => {
    // Раньше все шаги шли одной цепочкой, и повисший PM-проход (subscribe()
    // SDK без таймаута) останавливал всё остальное молча.
    const contour = makeFakeContour({ cex: true });
    const collector = new DataCollector({
      components: contour.components,
      control: { ...CONTROL, tickMs: 10 },
      clock: new FakeClock(),
      logger: new CapturingLogger(),
    });
    contour.polymarketControlRuntime.hold = true;
    await collector.start();
    await new Promise<void>((resolve) => setTimeout(resolve, 200));

    // PM-цикл single-flight: повисший проход не плодит параллельные копии.
    expect(contour.polymarketControlRuntime.demandsSeen).toHaveLength(1);
    // Lifecycle — в PM-цикле и ждёт его, а CEX и финализатор работают.
    expect(contour.lifecycle.runOnceCalls).toBe(0);
    expect(contour.cexController.demandsSeen.length).toBeGreaterThanOrEqual(3);
    expect(contour.finalizer.runOnceCalls).toBeGreaterThanOrEqual(3);

    const lanes = collector.status().controlLanes;
    expect(lanes.map((lane) => lane.name)).toEqual(['polymarket', 'cex', 'finalization']);
    expect(lanes[0]?.running).toBe(true);
    expect(lanes[0]?.runningForMs).toBeGreaterThanOrEqual(100);
    expect(lanes[0]?.runs).toBe(0);
    expect(lanes[2]?.runs).toBeGreaterThanOrEqual(3);

    const startedAt = Date.now();
    await collector.close();
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  });

  it('остановка при повисшем PM-проходе всё равно проходит лестницу: буферы сбрасываются', async () => {
    // Ждать повисший проход весь бюджет значило бы не выполнить ни одного
    // шага: recorder не закрыт (буферы не сброшены), source не закрыт.
    const { contour, collector } = makeCollector();
    contour.polymarketControlRuntime.hold = true;
    await collector.start();
    await new Promise<void>((resolve) => setTimeout(resolve, 20));

    const startedAt = Date.now();
    await collector.close();
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(contour.recorder.closeCalls).toBe(1);
    expect(contour.log.calls).toContain('polymarketSource.close');
    expect(contour.log.calls).toContain('bus.close');
  });

  it('ручной tick() присоединяется к идущему проходу, а не запускает второй', async () => {
    const { contour, collector } = makeCollector();
    contour.polymarketControlRuntime.hold = true;
    await collector.start();
    const first = collector.tick();
    const second = collector.tick();
    await new Promise<void>((resolve) => setTimeout(resolve, 20));

    expect(contour.polymarketControlRuntime.demandsSeen).toHaveLength(1);
    await collector.close();
    void first.catch(() => undefined);
    void second.catch(() => undefined);
  });
});

describe('DataCollector.status()', () => {
  it('снимок собран из getStats компонентов', async () => {
    const { collector } = makeCollector({ cex: true });
    await collector.start();

    const status = collector.status();
    expect(status.state).toBe('running');
    expect(status.uptimeMs).not.toBeNull();
    expect(status.polymarket.activeMarkets).toBe(0);
    expect(status.cex.desiredPools).toBe(0);
    expect(status.gate.admitted).toBe(0);
    expect(status.recorder.recordsWritten).toBe(0);
    expect(status.polymarketSource.isClosed).toBe(false);

    await collector.close();
  });

  it('снимок несёт lifecycle и finalization — их читает реальный прогон', async () => {
    const { collector } = makeCollector();
    await collector.start();

    const status = collector.status();
    // Жизненный цикл записей: сколько пишется и сколько финализируется.
    expect(status.collection).toMatchObject({
      activeSessions: 0,
      finalizingSessions: 0,
      sealedTotal: 0,
      claimsReleased: 0,
      finalizationFailures: 0,
    });
    // Резолюция: pending/official/fallback/discard и отказы архива.
    expect(status.finalization).toMatchObject({
      pendingFinalizations: 0,
      officialFinalizations: 0,
      fallbackFinalizations: 0,
      discardedUnresolvable: 0,
      archiveFailures: 0,
    });

    await collector.close();
  });
});

describe('DataCollector.drain() — wind-down финализаций без остановки контура', () => {
  it('замораживает истёкшие датасеты и дренирует финализатор, контур остаётся running', async () => {
    const { contour, collector } = makeCollector();
    await collector.start();

    await collector.drain();

    expect(contour.log.orderOf('lifecycle.runOnce')).toBeLessThan(
      contour.log.orderOf('lifecycle.awaitAllSettlementCaptures'),
    );
    expect(contour.log.orderOf('lifecycle.awaitAllSettlementCaptures')).toBeLessThan(
      contour.log.orderOf('finalizer.drain'),
    );
    expect(contour.finalizer.drainCalls).toBe(1);
    // Дренаж НЕ останавливает контур: сбор продолжается.
    expect(collector.state).toBe('running');
    expect(contour.lifecycle.closeCalls).toBe(0);

    await collector.close();
  });
});

describe('бюджет остановки покрывает и зависший control-тик', () => {
  it('close() не ждёт вечно, если тик застрял до начала лестницы', async () => {
    // Ожидание `_activeTicks` идёт ПЕРЕД лестницей. Пока таймер бюджета
    // создавался после него, зависший тик обходил весь механизм с чёрного
    // хода: остановка вставала до того, как дедлайн вообще начинал считать.
    const { contour, collector } = makeCollector();
    await collector.start();
    contour.polymarketControlRuntime.hold = true;
    const stuck = collector.tick();

    const startedAt = Date.now();
    await collector.close();

    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(collector.state).toBe('stopped');
    void stuck.catch(() => undefined);
  });
});

describe('истёкший бюджет прекращает лестницу', () => {
  it('шаг, отпущенный ПОСЛЕ дедлайна, не тянет за собой остальные', async () => {
    // Продолжать лестницу после того, как мы перестали её ждать, — работа в
    // пустоту, и её шаги ходят в сеть.
    const { contour, collector } = makeCollector();
    await collector.start();
    contour.polymarketSource.delayCloseMs = 900; // бюджет 500 мс

    await collector.close();
    // close() вернулся по дедлайну, но задержанный шаг ещё выполняется —
    // ждём дольше него, иначе ассерт проверял бы «ещё не успело», а не
    // «прекращено».
    await new Promise<void>((resolve) => setTimeout(resolve, 700));

    expect(contour.log.calls).toContain('polymarketSource.close');
    expect(contour.log.calls).not.toContain('bus.close');
    expect(collector.state).toBe('stopped');
  });
});
