/**
 * Claim-ы коллектора без записи и допуск при неполном universe.
 *
 * @remarks
 * Три дефекта, найденные внешним ревью:
 * - CTRL-01: снятие claim-а привязано к сессии записи, а сессия появляется
 *   только с первой строкой. Рынок, по которому не допущено ни одного
 *   сообщения, держал CLOB- и RTDS-подписки до рестарта процесса.
 * - CTRL-09: universe заменяется целиком на каждом обходе каталога, и
 *   неполный обход выбрасывал удерживаемый рынок — gate отбрасывал его первый
 *   снапшот книги, и датасет начинался с дельт без базы.
 * - CTRL-06: таймер истечения больше 2^31−1 мс Node превращал в 1 мс, и
 *   далёкий рынок уходил в FINALIZING сразу.
 *
 * Bus, recorder, gate, lifecycle и контроллер подписок — настоящие.
 */
import { describe, it, expect } from '@jest/globals';
import { LiveClock } from '@polymarket/time';
import { MessageMetadataGenerator } from '@polymarket/messages';
import { ExternalMessageBus } from '@polymarket/external-message-bus';
import { ExternalMessageRecorder } from '@polymarket/external-message-recorder';
import { asMarketId } from '@polymarket/ids';
import type { MarketDiscoveryEntry } from '@polymarket/ports';
import type { MarketUniverse } from '@polymarket/market-discovery';
import { COLLECTOR_RAW_OWNER_KEY, PolymarketCollectionGate, PolymarketCollectionLifecycle } from '../src/index.js';
import { CapturingLogger } from './helpers/CapturingLogger.js';
import type { ContourMessage, SubscriptionHarness } from './helpers/fixtures.js';
import {
  BASE_START_MS,
  BTC_FULL_FEEDS,
  FakePolymarketStorage,
  acquireFor,
  bookEvent,
  deferred,
  makeEntry,
  makePolicy,
  makeSubscriptionHarness,
  makeUniverse,
} from './helpers/fixtures.js';

interface Contour {
  readonly bus: ExternalMessageBus<ContourMessage>;
  readonly recorder: ExternalMessageRecorder;
  readonly gate: PolymarketCollectionGate;
  readonly lifecycle: PolymarketCollectionLifecycle;
  readonly pmStorage: FakePolymarketStorage;
  readonly subscriptions: SubscriptionHarness;
  readonly universe: MarketUniverse;
  readonly generator: MessageMetadataGenerator;
}

/** Контур сбора на одном рынке с нулевым settlement grace. */
function makeContour(entries: readonly MarketDiscoveryEntry[], settlementGraceMs = 0): Contour {
  const bus = new ExternalMessageBus<ContourMessage>();
  const logger = new CapturingLogger();
  const universe = makeUniverse(entries);
  const subscriptions = makeSubscriptionHarness();
  const gate = new PolymarketCollectionGate({
    universe,
    policy: makePolicy(['btc'], ['5m']),
    subscriptions: subscriptions.controller,
    clock: subscriptions.clock,
    logger,
  });
  const pmStorage = new FakePolymarketStorage();
  const recorder = new ExternalMessageRecorder({ bus, storage: pmStorage, logger, sessionProvider: gate.sessionProvider() });
  const lifecycle = new PolymarketCollectionLifecycle(
    { recorder, subscriptions: subscriptions.controller, clock: subscriptions.clock, logger },
    { settlementGraceMs },
  );
  return {
    bus,
    recorder,
    gate,
    lifecycle,
    pmStorage,
    subscriptions,
    universe,
    generator: new MessageMetadataGenerator({ clock: new LiveClock() }),
  };
}

/** Публикует book-событие рынка на общую шину. */
async function publishBook(contour: Contour, sourceMarketId: string): Promise<void> {
  const result = await contour.bus.publish({
    type: 'POLYMARKET_MARKET',
    payload: bookEvent(sourceMarketId),
    metadata: contour.generator.nextRoot(),
  });
  if (!result.ok) throw new Error(result.error.message);
}

/** Гасит контур. */
async function dispose(contour: Contour): Promise<void> {
  await contour.lifecycle.close();
  await contour.subscriptions.controller.close();
  await contour.bus.close();
}

/** Истечение 5-минутного рынка фикстуры. */
const EXPIRES_AT_MS = BASE_START_MS + 5 * 60_000;

describe('CTRL-01: claim рынка без единой записи снимается после истечения', () => {
  it('нет ни одного сообщения → после expiry + grace claim снят, подписка закрыта, архива нет', async () => {
    const entry = makeEntry({ id: 'btc-5m-1' });
    const contour = makeContour([entry], 5_000);
    await acquireFor(contour.subscriptions, entry, COLLECTOR_RAW_OWNER_KEY);
    contour.recorder.start();

    // До истечения + grace claim законно держится: рынок может ещё заговорить.
    contour.subscriptions.clock.set(EXPIRES_AT_MS + 4_999);
    await contour.lifecycle.runOnce();
    expect(contour.subscriptions.controller.getStats().claims).toBe(1);

    contour.subscriptions.clock.set(EXPIRES_AT_MS + 5_000);
    await contour.lifecycle.runOnce();
    expect(contour.subscriptions.controller.getStats().claims).toBe(0);
    expect(contour.subscriptions.controller.getStats().activeMarkets).toBe(0);
    expect(contour.lifecycle.getStats().silentClaimsReleased).toBe(1);
    // Датасета не было — и архива нет.
    expect(contour.pmStorage.writes).toHaveLength(0);

    // Повторный проход ничего не снимает второй раз.
    await contour.lifecycle.runOnce();
    expect(contour.lifecycle.getStats().silentClaimsReleased).toBe(1);
    await dispose(contour);
  });

  it('первая строка, пришедшая после снимка прохода, спасает claim: датасет не сносится как сирота', async () => {
    // Проход смотрит recorder в начале (`syncSessions`), а потом ждёт границ
    // других рынков. Строка, пришедшая в этом окне, не видна снимку. Снятие
    // claim-а по снимку обрекало датасет: следующий проход сносил ACTIVE-сессию
    // без claim-а через finalizeMarket(SHUTDOWN), удаляя файл.
    const entry = makeEntry({ id: 'btc-5m-1' });
    const contour = makeContour([entry]);
    await acquireFor(contour.subscriptions, entry, COLLECTOR_RAW_OWNER_KEY);
    contour.recorder.start();
    await publishBook(contour, 'btc-5m-1');

    // Recorder, чьи снимки начала прохода строку ещё не видят.
    let snapshotsBlind = true;
    const recorder = contour.recorder;
    const lagging = {
      listMarketSessions: () => (snapshotsBlind ? [] : recorder.listMarketSessions()),
      beginMarketFinalization: recorder.beginMarketFinalization.bind(recorder),
      sealMarket: recorder.sealMarket.bind(recorder),
      finalizeMarket: recorder.finalizeMarket.bind(recorder),
    };
    const subscriptions = contour.subscriptions.controller;
    const lifecycle = new PolymarketCollectionLifecycle(
      {
        recorder: lagging,
        // Снимок начала прохода сделан; к моменту сверки claim-ов строка уже есть.
        subscriptions: new Proxy(subscriptions, {
          get(target, prop, receiver) {
            if (prop === 'listSubscriptions') {
              return () => {
                snapshotsBlind = false;
                return target.listSubscriptions();
              };
            }
            const value: unknown = Reflect.get(target, prop, receiver);
            return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
          },
        }),
        clock: contour.subscriptions.clock,
        logger: new CapturingLogger(),
      },
      { settlementGraceMs: 0 },
    );

    contour.subscriptions.clock.set(EXPIRES_AT_MS + 1_000);
    await lifecycle.runOnce();
    expect(lifecycle.getStats().silentClaimsReleased).toBe(0);
    expect(subscriptions.getStats().claims).toBe(1);

    // Следующий проход видит строку уже в начале: сессия принимается
    // (claim на месте), а не сносится как сирота.
    await lifecycle.runOnce();
    expect(lifecycle.getStats().orphanSessionsDiscarded).toBe(0);
    expect(contour.pmStorage.finalized.filter((call) => call.reason === 'SHUTDOWN')).toHaveLength(0);
    expect(lifecycle.listSessions().map((session) => String(session.marketId))).toEqual(['btc-5m-1']);
    expect(lifecycle.getStats().attachedTotal).toBe(1);

    await lifecycle.close();
    await dispose(contour);
  });

  it('claim в OPENING не снимается и после истечения; завершившись, просроченное приобретение откатывается само', async () => {
    // Сверка трогает только ACTIVE: снять claim идущей транзакции значило бы
    // вмешаться в её откат. Просроченное приобретение ACTIVE не станет вовсе:
    // при коммите контроллер перепроверяет старт рынка и откатывает
    // транзакцию (`already-started`) — claim исчезает вместе с ней. Утечь может
    // только приобретение, которое не завершается никогда (нет срока у
    // `subscribeMarket()`), — это отдельная задача.
    const entry = makeEntry({ id: 'btc-5m-1' });
    const contour = makeContour([entry]);
    contour.recorder.start();
    const controller = contour.subscriptions.controller;
    contour.subscriptions.discovery.register(entry, { rtdsFeeds: BTC_FULL_FEEDS });
    const gate = deferred();
    contour.subscriptions.source.rtdsHold = gate.promise;
    const acquiring = controller.acquire(COLLECTOR_RAW_OWNER_KEY, entry);
    while (contour.subscriptions.source.rtdsCallCount === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    contour.subscriptions.clock.set(EXPIRES_AT_MS + 60_000);
    await contour.lifecycle.runOnce();
    expect(controller.listSubscriptions().map((subscription) => subscription.state)).toEqual(['OPENING']);
    expect(contour.lifecycle.getStats().silentClaimsReleased).toBe(0);

    contour.subscriptions.source.rtdsHold = undefined;
    gate.resolve();
    // Ноль claim-ов дал бы и любой другой исход — проверяем, что это именно откат.
    await expect(acquiring).resolves.toMatchObject({ status: 'rejected', reason: 'already-started' });
    expect(controller.getStats().claims).toBe(0);
    await contour.lifecycle.runOnce();
    expect(controller.getStats().claims).toBe(0);
    expect(controller.getStats().activeMarkets).toBe(0);
    expect(contour.lifecycle.getStats().silentClaimsReleased).toBe(0);
    await dispose(contour);
  });

  it('рынок с записью снимается своей границей, а не как молчащий', async () => {
    const entry = makeEntry({ id: 'btc-5m-1' });
    const contour = makeContour([entry]);
    await acquireFor(contour.subscriptions, entry, COLLECTOR_RAW_OWNER_KEY);
    contour.recorder.start();
    await publishBook(contour, 'btc-5m-1');
    contour.lifecycle.syncSessions();

    contour.subscriptions.clock.set(EXPIRES_AT_MS + 10 * 60_000);
    await contour.lifecycle.runOnce();
    await contour.lifecycle.awaitAllSettlementCaptures();
    await contour.lifecycle.runOnce();

    expect(contour.subscriptions.controller.getStats().claims).toBe(0);
    expect(contour.lifecycle.getStats().claimsReleased).toBe(1);
    expect(contour.lifecycle.getStats().silentClaimsReleased).toBe(0);
    await dispose(contour);
  });

  it('claim другого владельца того же рынка не трогается', async () => {
    const entry = makeEntry({ id: 'btc-5m-1' });
    const contour = makeContour([entry]);
    await acquireFor(contour.subscriptions, entry, COLLECTOR_RAW_OWNER_KEY);
    await acquireFor(contour.subscriptions, entry, 'strategy:A');
    contour.recorder.start();

    contour.subscriptions.clock.set(EXPIRES_AT_MS + 60_000);
    await contour.lifecycle.runOnce();

    const marketId = asMarketId('btc-5m-1');
    if (marketId === undefined) throw new Error('bad market id fixture');
    expect(contour.subscriptions.controller.getHeldMarket(COLLECTOR_RAW_OWNER_KEY, marketId)).toBeUndefined();
    expect(contour.subscriptions.controller.getHeldMarket('strategy:A', marketId)).toBeDefined();
    expect(contour.subscriptions.controller.getStats().activeMarkets).toBe(1);
    await dispose(contour);
  });
});

describe('CTRL-09: удерживаемый рынок допускается, пока universe его временно не видит', () => {
  it('первый снапшот книги при неполном universe записывается — датасет начинается с базы', async () => {
    const entry = makeEntry({ id: 'btc-5m-1' });
    const contour = makeContour([entry]);
    await acquireFor(contour.subscriptions, entry, COLLECTOR_RAW_OWNER_KEY);
    contour.recorder.start();

    const snapshot = contour.universe.getSnapshot();
    contour.universe.replace({ ...snapshot, entries: [] }); // неполный обход каталога
    await publishBook(contour, 'btc-5m-1');

    expect(contour.pmStorage.writes).toHaveLength(1);
    expect(contour.gate.getStats()).toMatchObject({ admitted: 1, admittedFromClaim: 1, ignoredUnknownMarket: 0 });
    await dispose(contour);
  });

  it('истёкший удерживаемый рынок вне universe не допускается', async () => {
    const entry = makeEntry({ id: 'btc-5m-1' });
    const contour = makeContour([entry]);
    await acquireFor(contour.subscriptions, entry, COLLECTOR_RAW_OWNER_KEY);
    contour.recorder.start();

    contour.universe.replace({ ...contour.universe.getSnapshot(), entries: [] });
    contour.subscriptions.clock.set(EXPIRES_AT_MS);
    await publishBook(contour, 'btc-5m-1');

    expect(contour.pmStorage.writes).toHaveLength(0);
    expect(contour.gate.getStats()).toMatchObject({ admitted: 0, ignoredUnknownMarket: 1 });
    await dispose(contour);
  });

  it('рынок вне universe, которого коллектор не держит, не допускается', async () => {
    const entry = makeEntry({ id: 'btc-5m-1' });
    const contour = makeContour([entry]);
    await acquireFor(contour.subscriptions, entry, 'strategy:A');
    contour.recorder.start();

    contour.universe.replace({ ...contour.universe.getSnapshot(), entries: [] });
    await publishBook(contour, 'btc-5m-1');

    expect(contour.pmStorage.writes).toHaveLength(0);
    expect(contour.gate.getStats()).toMatchObject({ admitted: 0, ignoredUnknownMarket: 1 });
    await dispose(contour);
  });
});

describe('CTRL-06: таймер истечения не переполняется', () => {
  it('рынок, истекающий через 30 дней, остаётся ACTIVE — таймер не превращается в 1 мс', async () => {
    const thirtyDaysMs = 30 * 24 * 60 * 60_000;
    const entry = makeEntry({ id: 'btc-5m-1', startsAtMs: BASE_START_MS + thirtyDaysMs });
    const contour = makeContour([entry]);
    await acquireFor(contour.subscriptions, entry, COLLECTOR_RAW_OWNER_KEY);
    contour.recorder.start();
    await publishBook(contour, 'btc-5m-1');
    contour.lifecycle.syncSessions();

    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    expect(contour.lifecycle.listSessions().map((session) => session.state)).toEqual(['ACTIVE']);
    await dispose(contour);
  });
});
