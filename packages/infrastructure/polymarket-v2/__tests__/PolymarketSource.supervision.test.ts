/**
 * Надзор за непрерывностью RTDS-потоков: молчащий или штатно завершившийся
 * фид поднимается заново, а не исчезает бесследно.
 *
 * @remarks
 * Дефект, ради которого написан надзор, найден живым прогоном 2026-09-06:
 * RTDS замолчал на 64-й минуте, десять минут рынки писались без единой
 * котировки, `pmRtdsFeeds` держался равным 6, ошибок в логе — ноль. Поэтому
 * тесты проверяют не «есть ли ошибка», а «поднялся ли поток заново».
 *
 * Bus — РЕАЛЬНЫЙ `ExternalMessageBus`; fake только граница SDK.
 */
import { describe, it, expect } from '@jest/globals';
import { LiveClock } from '@polymarket/time';
import { MessageMetadataGenerator } from '@polymarket/messages';
import { ExternalMessageBus } from '@polymarket/external-message-bus';
import { PolymarketSource } from '../src/index.js';
import type { PolymarketExternalMessage } from '../src/index.js';
import { CapturingLogger, FakePolymarketClient, flushAsync } from './helpers/fakes.js';
import { TOKEN_ID_UP, createBinanceEvent, createBookEvent } from './helpers/sdkFixtures.js';

/** Порог молчания в тестах: короткий, чтобы надзор срабатывал детерминированно. */
const STALL_MS = 60;

/**
 * Период опроса watchdog при коротком пороге.
 *
 * @remarks
 * Watchdog тикает не чаще `max(1000, порог/3)` мс, поэтому при `STALL_MS = 60`
 * период равен полу — одной секунде. Тест «поток НЕ перезапускается» обязан
 * прожить дольше нескольких таких тиков, иначе он ничего не проверяет.
 */
const WATCHDOG_TICK_MS = 1_000;

/**
 * Порог молчания для теста «живой поток НЕ перезапускается».
 *
 * @remarks
 * У этого теста порог СВОЙ и большой, в отличие от остальных. Причина в
 * направлении проверки: все прочие тесты ждут срабатывания watchdog, и
 * короткий порог им только помогает, а этот доказывает ОТСУТСТВИЕ
 * срабатывания — то есть ложное срабатывание для него означает падение.
 * С порогом 60 мс на настоящих часах хватило бы паузы планировщика чуть
 * длиннее 60 мс рядом с тиком watchdog, чтобы уронить зелёный тест на CI.
 * Две секунды дают запас, которого пауза такой длины уже не перекрывает.
 *
 * Радикальнее было бы перевести тест на fake timers, но async-итератор,
 * реальный bus и промисы переподписки делают подмену часов дороже, чем
 * выигрыш; порог — тот же эффект за одну константу.
 */
const CONTINUOUS_STALL_MS = 2_000;

/** Интервал событий в тесте живого потока: заведомо чаще порога. */
const CONTINUOUS_EMIT_EVERY_MS = 100;

/**
 * Лестница переподписки в тестах: та же ФОРМА, что в production (четыре
 * ступени с плато на последней), но в сотни раз короче. Проверяется поведение
 * лестницы, а не её абсолютные величины.
 */
const BACKOFF_MS = [10, 20, 30, 40] as const;

interface Harness {
  readonly client: FakePolymarketClient;
  readonly bus: ExternalMessageBus<PolymarketExternalMessage>;
  readonly logger: CapturingLogger;
  readonly source: PolymarketSource;
  readonly received: PolymarketExternalMessage[];
}

/** Собирает источник с коротким порогом надзора. */
function createHarness(stallAfterMs = STALL_MS, reopenTimeoutMs?: number): Harness {
  const client = new FakePolymarketClient();
  const bus = new ExternalMessageBus<PolymarketExternalMessage>();
  const logger = new CapturingLogger();
  const source = new PolymarketSource({
    client,
    bus,
    metadataGenerator: new MessageMetadataGenerator({ clock: new LiveClock() }),
    logger,
    rtdsStallAfterMs: stallAfterMs,
    rtdsResubscribeBackoffMs: BACKOFF_MS,
    ...(reopenTimeoutMs === undefined ? {} : { rtdsReopenTimeoutMs: reopenTimeoutMs }),
  });
  const received: PolymarketExternalMessage[] = [];
  bus.subscribe('POLYMARKET_CRYPTO_BINANCE', (m) => void received.push(m));
  bus.subscribe('POLYMARKET_MARKET', (m) => void received.push(m));
  return { client, bus, logger, source, received };
}

/** Ждёт условие, не завися от числа микротактов. */
async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error('waitFor: условие не наступило');
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

describe('RTDS-поток, завершившийся штатно, поднимается заново', () => {
  it('сервер закрыл поток без ошибки → новая подписка тем же spec-ом', async () => {
    const { client, source, received } = createHarness();
    await source.subscribeCryptoPrices('prices.crypto.binance', ['btcusdt']);
    client.cryptoHandles[0]?.emit(createBinanceEvent());
    await flushAsync();
    expect(received).toHaveLength(1);

    // Ровно наблюдённый дефект: итератор кончился, исключения нет.
    client.cryptoHandles[0]?.endFromServer();
    await waitFor(() => client.cryptoHandles.length === 2);

    // Spec переподписки совпадает с исходным — иначе фид «поднялся» бы не тот.
    expect(client.subscribeCalls[1]).toEqual([
      { topic: 'prices.crypto.binance', symbols: ['btcusdt'] },
    ]);
    // И данные снова текут — через ТОТ ЖЕ объект подписки у владельца.
    client.cryptoHandles[1]?.emit(createBinanceEvent());
    await flushAsync();
    expect(received).toHaveLength(2);

    await source.close();
  });

  it('счётчик перезапусков и момент последнего события видны в диагностике', async () => {
    const { client, source } = createHarness();
    await source.subscribeCryptoPrices('prices.crypto.binance', ['btcusdt']);
    client.cryptoHandles[0]?.emit(createBinanceEvent());
    await flushAsync();

    expect(source.getSubscriptionHealth()).toEqual([
      expect.objectContaining({
        subscription: 'prices.crypto.binance\nbtcusdt',
        restarts: 0,
        broken: false,
      }),
    ]);
    expect(source.getSubscriptionHealth()[0]?.lastEventAtMs).toEqual(expect.any(Number));

    client.cryptoHandles[0]?.endFromServer();
    await waitFor(() => source.getSubscriptionHealth()[0]?.restarts === 1);

    await source.close();
  });
});

describe('молчащий RTDS-поток перезапускается по watchdog', () => {
  it('нет событий дольше порога → поток закрыт и поднят заново', async () => {
    const { client, source, logger } = createHarness();
    await source.subscribeCryptoPrices('prices.crypto.chainlink', ['btc/usd']);
    client.cryptoHandles[0]?.emit(createBinanceEvent());
    await flushAsync();

    // Никаких событий: транспорт «жив», но данных нет — тот самый сценарий,
    // который ref-count подписок заметить не в состоянии.
    await waitFor(() => client.cryptoHandles.length === 2);

    // Закрыт хотя бы раз: watchdog закрывает handle, а надзорный цикл ещё
    // раз retire-ит его перед reopen — контракт close() идемпотентен.
    expect(client.cryptoHandles[0]?.closeCalls).toBeGreaterThanOrEqual(1);
    expect(
      logger.entries.some(
        (e) => e.level === 'warn' && e.message.includes('went silent, restarting'),
      ),
    ).toBe(true);
    expect(source.getSubscriptionHealth()[0]?.restarts).toBe(1);

    await source.close();
  });

  it('подписка, не принёсшая НИ ОДНОГО события, тоже считается мёртвой', async () => {
    const { client, source } = createHarness();
    await source.subscribeCryptoPrices('prices.crypto.binance', ['btcusdt']);

    await waitFor(() => client.cryptoHandles.length === 2);

    await source.close();
  });

  it('поток с событиями чаще порога НЕ перезапускается', async () => {
    // Окно теста обязано ПЕРЕКРЫТЬ несколько тиков watchdog, иначе тест
    // проходит вхолостую: watchdog опрашивает состояние не чаще
    // `max(1000, порог/3)` мс, и при коротком пороге первая же проверка
    // случается позже, чем заканчивался прежний 240-мс цикл.
    const { client, source } = createHarness(CONTINUOUS_STALL_MS);
    await source.subscribeCryptoPrices('prices.crypto.binance', ['btcusdt']);

    const until = Date.now() + WATCHDOG_TICK_MS * 2 + CONTINUOUS_EMIT_EVERY_MS;
    while (Date.now() < until) {
      client.cryptoHandles[0]?.emit(createBinanceEvent());
      await new Promise<void>((resolve) => setTimeout(resolve, CONTINUOUS_EMIT_EVERY_MS));
    }
    await flushAsync();

    expect(client.cryptoHandles).toHaveLength(1);
    expect(source.getSubscriptionHealth()[0]?.restarts).toBe(0);

    await source.close();
  }, 15_000);
});

describe('надзор не мешает штатному владению подпиской', () => {
  it('close() владельца НЕ поднимает поток заново', async () => {
    const { client, source } = createHarness();
    const subscription = await source.subscribeCryptoPrices('prices.crypto.binance', ['btcusdt']);

    await subscription.close();
    await new Promise<void>((resolve) => setTimeout(resolve, STALL_MS * 3));

    expect(client.cryptoHandles).toHaveLength(1);
    expect(source.getSubscriptionHealth()).toEqual([]);

    await source.close();
  });

  it('close() источника не оставляет переподписок', async () => {
    const { client, source } = createHarness();
    await source.subscribeCryptoPrices('prices.crypto.binance', ['btcusdt']);
    await source.subscribeChainlinkTwap(60, ['btc/usd']);

    await source.close();
    await new Promise<void>((resolve) => setTimeout(resolve, STALL_MS * 3));

    expect(client.cryptoHandles).toHaveLength(1);
    expect(client.twapHandles).toHaveLength(1);
    expect(source.isClosed).toBe(true);
  });

  it('CLOB не watched: тихий рынок это норма, но подписка видна в health', async () => {
    const { client, source } = createHarness();
    await source.subscribeMarket([TOKEN_ID_UP]);
    client.marketHandles[0]?.emit(createBookEvent());
    await flushAsync();

    // Молчим дольше порога — market-подписка перезапускаться не должна.
    await new Promise<void>((resolve) => setTimeout(resolve, WATCHDOG_TICK_MS + STALL_MS * 4));

    expect(client.marketHandles).toHaveLength(1);
    // При этом она ОТСЛЕЖИВАЕТСЯ: у неё есть reopen, и после сброса общего
    // соединения она обязана подняться. Просто её тишина не считается отказом.
    expect(source.getSubscriptionHealth()).toEqual([
      expect.objectContaining({ subscription: 'market\n' + TOKEN_ID_UP, watched: false, restarts: 0 }),
    ]);

    await source.close();
  });
});

describe('сломанный фид остаётся наблюдаемым и восстанавливается', () => {
  it('после исчерпания лестницы фид broken, но ретраи ПРОДОЛЖАЮТСЯ и он оживает', async () => {
    // Ограниченное число попыток вернуло бы исходный дефект другим путём:
    // обрыв дольше суммы лестницы навсегда оставил бы контур без RTDS.
    const { client, source, logger, received } = createHarness(10_000);
    await source.subscribeCryptoPrices('prices.crypto.binance', ['btcusdt']);

    client.subscribeError = new Error('SDK transport down');
    client.cryptoHandles[0]?.endFromServer();

    await waitFor(() => source.getSubscriptionHealth()[0]?.broken === true);

    // ГЛАВНОЕ: broken виден в диагностике, а не исчезает вместе с записью.
    expect(source.getSubscriptionHealth()).toEqual([
      expect.objectContaining({ subscription: 'prices.crypto.binance\nbtcusdt', broken: true }),
    ]);
    expect(source.hasFailed).toBe(false);
    expect(
      logger.entries.some((e) => e.level === 'error' && e.message.includes('is broken')),
    ).toBe(true);

    // Сеть вернулась — фид обязан подняться сам, без вмешательства.
    const failedAttempts = client.subscribeCalls.length;
    client.subscribeError = undefined;
    await waitFor(() => client.cryptoHandles.length === 2);
    expect(client.subscribeCalls.length).toBeGreaterThan(failedAttempts);

    const health = source.getSubscriptionHealth()[0];
    expect(health?.broken).toBe(false);
    expect(health?.restarts).toBe(1);

    client.cryptoHandles[1]?.emit(createBinanceEvent());
    await flushAsync();
    expect(received.length).toBeGreaterThan(0);

    await source.close();
  });
});

describe('release владельца отменяет восстановление', () => {
  it('close() во время backoff НЕ поднимает подписку и не виснет', async () => {
    // Гонка из lifecycle: последний market-ref исчезает независимо от того,
    // переподключается ли фид прямо сейчас.
    const { client, source } = createHarness(10_000);
    const subscription = await source.subscribeCryptoPrices('prices.crypto.binance', ['btcusdt']);

    client.subscribeError = new Error('SDK transport down');
    client.cryptoHandles[0]?.endFromServer();
    // Дожидаемся, что цикл действительно ушёл в backoff.
    await waitFor(() => client.subscribeCalls.length >= 2);

    const openedBefore = client.cryptoHandles.length;
    client.subscribeError = undefined; // сеть «починилась» ровно в момент release

    const closedAt = Date.now();
    await subscription.close();

    // Ждать конец ступени backoff (10 с) close() не имеет права.
    expect(Date.now() - closedAt).toBeLessThan(1_000);
    // И ни одного нового handle: zombie-подписки не осталось.
    await new Promise<void>((resolve) => setTimeout(resolve, 300));
    expect(client.cryptoHandles).toHaveLength(openedBefore);
    expect(source.getSubscriptionHealth()).toEqual([]);

    await source.close();
  });

  it('source.close() во время backoff не ждёт ступень', async () => {
    const { client, source } = createHarness(10_000);
    await source.subscribeCryptoPrices('prices.crypto.binance', ['btcusdt']);

    client.subscribeError = new Error('SDK transport down');
    client.cryptoHandles[0]?.endFromServer();
    await waitFor(() => client.subscribeCalls.length >= 2);

    const closedAt = Date.now();
    await source.close();
    expect(Date.now() - closedAt).toBeLessThan(1_000);
    expect(source.isClosed).toBe(true);
  });
});

describe('identity здоровья = identity фида у контроллера', () => {
  it('шесть физических фидов дают шесть независимых записей', async () => {
    // Контроллер подписывается ПО ОДНОМУ символу (rtdsFeedKey = topic+symbol
    // [+window]). Ключ из одного topic склеил бы BTC и ETH, и завершение
    // одной подписки стирало бы диагностику другой.
    const { source } = createHarness(10_000);
    await source.subscribeCryptoPrices('prices.crypto.binance', ['btcusdt']);
    await source.subscribeCryptoPrices('prices.crypto.binance', ['ethusdt']);
    await source.subscribeCryptoPrices('prices.crypto.chainlink', ['btc/usd']);
    await source.subscribeCryptoPrices('prices.crypto.chainlink', ['eth/usd']);
    await source.subscribeChainlinkTwap(60, ['btc/usd']);
    await source.subscribeChainlinkTwap(60, ['eth/usd']);

    expect(source.getSubscriptionHealth().map((h) => h.subscription)).toEqual([
      'prices.crypto.binance\nbtcusdt',
      'prices.crypto.binance\nethusdt',
      'prices.crypto.chainlink\nbtc/usd',
      'prices.crypto.chainlink\neth/usd',
      'prices.crypto.chainlink.twap\nbtc/usd\n60',
      'prices.crypto.chainlink.twap\neth/usd\n60',
    ]);

    await source.close();
  });

  it('здоровье соседа переживает завершение подписки того же topic', async () => {
    const { client, source } = createHarness(10_000);
    const btc = await source.subscribeCryptoPrices('prices.crypto.binance', ['btcusdt']);
    await source.subscribeCryptoPrices('prices.crypto.binance', ['ethusdt']);
    client.cryptoHandles[1]?.emit(createBinanceEvent());
    await flushAsync();

    await btc.close();

    expect(source.getSubscriptionHealth()).toEqual([
      expect.objectContaining({ subscription: 'prices.crypto.binance\nethusdt' }),
    ]);
    expect(source.getSubscriptionHealth()[0]?.lastEventAtMs).toEqual(expect.any(Number));

    await source.close();
  });
});

describe('обрыв итератора восстановим у любой подписки', () => {
  it('исключение RTDS-итератора перезапускает ФИД, а не роняет source', async () => {
    // Порог молчания заведомо большой: закрытие старого handle должно быть
    // заслугой retire перед reopen, а не побочным эффектом watchdog.
    const { client, source, received } = createHarness(10_000);
    await source.subscribeMarket([TOKEN_ID_UP]);
    await source.subscribeCryptoPrices('prices.crypto.binance', ['btcusdt']);

    client.cryptoHandles[0]?.fail(new Error('RTDS transport connection lost'));
    await waitFor(() => client.cryptoHandles.length === 2);

    // Старое поколение закрыто ДО нового: иначе на каждой сетевой ошибке
    // копился бы висящий SDK-ресурс (fake `fail()` close() не вызывает).
    expect(client.cryptoHandles[0]?.closeCalls).toBeGreaterThanOrEqual(1);
    expect(source.hasFailed).toBe(false);
    expect(source.isClosed).toBe(false);
    expect(client.marketHandles).toHaveLength(1);
    expect(client.marketHandles[0]?.closeCalls).toBe(0);

    client.marketHandles[0]?.emit(createBookEvent());
    client.cryptoHandles[1]?.emit(createBinanceEvent());
    await flushAsync();
    expect(received).toHaveLength(2);

    await source.close();
  });

  it('CLOB, кончившийся САМ (done), переоткрывается, а не роняет источник', async () => {
    // Тишина стакана — норма, а вот конец ИТЕРАТОРА означает исчезнувшую
    // физическую подписку. Переоткрываем её из того же spec-а: владения
    // рынками это не меняет — tokenIds те же самые.
    const { client, source, received } = createHarness(10_000);
    await source.subscribeMarket([TOKEN_ID_UP]);
    client.marketHandles[0]?.emit(createBookEvent());
    await flushAsync();

    client.marketHandles[0]?.endFromServer();
    await waitFor(() => client.marketHandles.length === 2);

    expect(source.hasFailed).toBe(false);
    expect(client.subscribeCalls[1]).toEqual([{ topic: 'market', tokenIds: [TOKEN_ID_UP] }]);

    client.marketHandles[1]?.emit(createBookEvent());
    await flushAsync();
    expect(received).toHaveLength(2);

    await source.close();
  });
});

describe('release во время незавершённого reopen()', () => {
  it('handle, открывшийся ПОСЛЕ release, закрывается и не начинает качать', async () => {
    // Самая узкая гонка: ожидание backoff уже прошло, `subscribe()` ушёл в
    // сеть, и ровно в этот момент последний рынок отпускает фид. Сигнал
    // release тут уже не помогает — проверка нужна ПОСЛЕ возврата handle.
    const { client, source, received } = createHarness(10_000);
    const subscription = await source.subscribeCryptoPrices('prices.crypto.binance', ['btcusdt']);

    let releaseHold!: () => void;
    client.subscribeHold = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });
    client.cryptoHandles[0]?.endFromServer();
    // Переподписка ушла в SDK и там застряла.
    await waitFor(() => client.subscribeCalls.length === 2);

    const closing = subscription.close();
    releaseHold(); // handle открывается уже после release
    await waitFor(() => client.cryptoHandles.length === 2);

    // close() обязан завершиться, а не ждать вечно новый pump-цикл.
    const outcome = await Promise.race([
      closing.then(() => 'closed' as const),
      new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 2_000)),
    ]);
    expect(outcome).toBe('closed');

    // Поздний handle закрыт и НЕ качается: его события никуда не идут.
    expect(client.cryptoHandles[1]?.closeCalls).toBeGreaterThanOrEqual(1);
    const before = received.length;
    client.cryptoHandles[1]?.emit(createBinanceEvent());
    await flushAsync();
    expect(received).toHaveLength(before);
    expect(source.getSubscriptionHealth()).toEqual([]);

    await source.close();
  });
});

describe('штатное закрытие отказом не считается', () => {
  it('CLOB, закрытый ВЛАДЕЛЬЦЕМ, не переоткрывается', async () => {
    const { client, source } = createHarness(10_000);
    const market = await source.subscribeMarket([TOKEN_ID_UP]);
    await source.subscribeCryptoPrices('prices.crypto.binance', ['btcusdt']);

    await market.close();
    await new Promise<void>((resolve) => setTimeout(resolve, 200));

    expect(source.hasFailed).toBe(false);
    expect(client.marketHandles).toHaveLength(1);
    expect(source.getSubscriptionHealth()).toHaveLength(1); // остался только RTDS

    await source.close();
  });

  it('CLOB, закрытый вместе с source, не переоткрывается', async () => {
    const { client, source } = createHarness(10_000);
    await source.subscribeMarket([TOKEN_ID_UP]);

    await source.close();
    await new Promise<void>((resolve) => setTimeout(resolve, 200));

    expect(source.hasFailed).toBe(false);
    expect(client.marketHandles).toHaveLength(1);
    expect(client.marketHandles[0]?.closeCalls).toBeGreaterThanOrEqual(1);
  });
});

describe('диагностика не выдаёт мёртвый фид за благополучный', () => {
  it('подписка без единого события отвечает на «молчит с какого момента»', async () => {
    // Считать возраст по одному lastEventAtMs значило бы отрисовать самое
    // тревожное состояние — фид, не принёсший НИЧЕГО — как «нечего показать».
    const { client, source } = createHarness(10_000);
    const openedAt = Date.now();
    await source.subscribeCryptoPrices('prices.crypto.binance', ['btcusdt']);

    const fresh = source.getSubscriptionHealth()[0];
    expect(fresh?.lastEventAtMs).toBeUndefined();
    expect(fresh?.silentSinceMs).toBeGreaterThanOrEqual(openedAt);
    expect(fresh?.silentSinceMs).toBeLessThanOrEqual(Date.now());

    // После первого события точка отсчёта переезжает на него.
    client.cryptoHandles[0]?.emit(createBinanceEvent());
    await flushAsync();
    const withEvent = source.getSubscriptionHealth()[0];
    expect(withEvent?.silentSinceMs).toBe(withEvent?.lastEventAtMs);

    await source.close();
  });
});

describe('дубль ключа не стирает чужую диагностику', () => {
  it('закрытие одной подписки не удаляет health другой с тем же ключом', async () => {
    // Source — публичный API, дубли ключа им не запрещены. Раньше завершение
    // первой подписки удаляло запись, которую уже занимала вторая.
    const { client, source } = createHarness(10_000);
    const first = await source.subscribeCryptoPrices('prices.crypto.binance', ['btcusdt']);
    await source.subscribeCryptoPrices('prices.crypto.binance', ['btcusdt']);
    client.cryptoHandles[1]?.emit(createBinanceEvent());
    await flushAsync();

    await first.close();

    // Живая вторая подписка обязана остаться видимой — и именно ОНА,
    // что доказывает пришедшее по ней событие.
    expect(source.getSubscriptionHealth()).toHaveLength(1);
    expect(source.getSubscriptionHealth()[0]?.lastEventAtMs).toEqual(expect.any(Number));

    await source.close();
  });
});

describe('зависший reopen не держит остановку', () => {
  it('close() не ждёт неразрешимый subscribe(), поздний handle закрывается', async () => {
    // `subscribe()` SDK неотменяем: на мёртвом соединении он может не
    // разрешиться вовсе, и безусловное ожидание подвесило бы всю лестницу.
    const { client, source } = createHarness(10_000);
    const subscription = await source.subscribeCryptoPrices('prices.crypto.binance', ['btcusdt']);

    let releaseHold!: () => void;
    client.subscribeHold = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });
    client.cryptoHandles[0]?.endFromServer();
    await waitFor(() => client.subscribeCalls.length === 2);

    const closedAt = Date.now();
    const outcome = await Promise.race([
      subscription.close().then(() => 'closed' as const),
      new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 2_000)),
    ]);
    expect(outcome).toBe('closed');
    expect(Date.now() - closedAt).toBeLessThan(2_000);

    // SDK разрешился уже после остановки — handle не должен остаться жить.
    releaseHold();
    await waitFor(() => (client.cryptoHandles[1]?.closeCalls ?? 0) >= 1);

    await source.close();
  });
});

describe('переподписка, повисшая на рукопожатии, не оставляет фид молчать', () => {
  it('попытка дольше срока — неудача: повтор и broken без сброса соединения, а поздние handles закрываются', async () => {
    // `subscribe()` SDK ждёт рукопожатия общего сокета без таймаута: на сокете,
    // который принял соединение и молчит, попытка висела бы ~5 минут без
    // повтора, без broken и без строки в логе.
    const { client, logger, source, received } = createHarness(10_000, 50);
    await source.subscribeCryptoPrices('prices.crypto.binance', ['btcusdt']);
    client.cryptoHandles[0]?.emit(createBinanceEvent());
    await waitFor(() => received.length === 1);

    let releaseHold!: () => void;
    client.subscribeHold = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });
    client.cryptoHandles[0]?.endFromServer();

    // Повтор вместо бесконечного ожидания первой попытки.
    await waitFor(() => client.subscribeCalls.length >= 3);
    // Лестница пройдена — фид диагностирован как сломанный, а не «жив».
    await waitFor(() => source.getSubscriptionHealth()[0]?.broken === true);
    // Таймаут — это идущее рукопожатие SDK. Сброс в этот момент бросил бы его,
    // а позднее открытие брошенного сокета оставило бы новый ничейным. Поэтому
    // сколько бы таймаутов ни шло подряд, общее соединение не сбрасывается.
    await waitFor(() => client.subscribeCalls.length >= 5);
    expect(client.closeSubscriptionsCalls).toBe(0);
    expect(source.connectionResets).toBe(0);
    expect(logger.entries.some((entry) => entry.message === 'Polymarket subscription re-subscribe failed')).toBe(true);
    expect(logger.entries.some((entry) => entry.message.includes('is broken'))).toBe(true);

    // Соединение ожило: брошенные попытки разрешаются поздно, свежая — сразу.
    client.subscribeHold = undefined;
    releaseHold();
    await waitFor(() => source.getSubscriptionHealth()[0]?.broken === false);
    const health = source.getSubscriptionHealth()[0];
    expect(health?.restarts).toBe(1);

    // Активен ровно один новый handle; поздние закрыты и не качают.
    await waitFor(() => client.cryptoHandles.slice(1).filter((handle) => handle.closeCalls === 0).length === 1);
    const late = client.cryptoHandles.slice(1).filter((handle) => handle.closeCalls > 0);
    expect(late.length).toBeGreaterThanOrEqual(2);
    const active = client.cryptoHandles.slice(1).find((handle) => handle.closeCalls === 0);
    active?.emit(createBinanceEvent());
    await waitFor(() => received.length === 2);
    for (const handle of late) handle.emit(createBinanceEvent());
    await flushAsync();
    expect(received).toHaveLength(2);

    await source.close();
  });
});

describe('ожидание закрытия не копится с числом сообщений', () => {
  it('подписка на сигнал закрытия снимается после каждого сообщения', async () => {
    // Гонка publish с ОДНИМ долгоживущим промисом закрытия оставляла на нём
    // реакцию на каждое сообщение: память росла с трафиком, пока жива
    // подписка (~250 Б на сообщение), до лимита памяти супервизора.
    const added = { count: 0 };
    const removed = { count: 0 };
    const originalAdd = EventTarget.prototype.addEventListener;
    const originalRemove = EventTarget.prototype.removeEventListener;
    EventTarget.prototype.addEventListener = function (this: EventTarget, type: string, ...rest: unknown[]) {
      if (this instanceof AbortSignal && type === 'abort') added.count += 1;
      return (originalAdd as (...args: unknown[]) => void).call(this, type, ...rest);
    } as typeof EventTarget.prototype.addEventListener;
    EventTarget.prototype.removeEventListener = function (this: EventTarget, type: string, ...rest: unknown[]) {
      if (this instanceof AbortSignal && type === 'abort') removed.count += 1;
      return (originalRemove as (...args: unknown[]) => void).call(this, type, ...rest);
    } as typeof EventTarget.prototype.removeEventListener;
    try {
      const { client, source, received } = createHarness(10_000);
      await source.subscribeCryptoPrices('prices.crypto.binance', ['btcusdt']);
      const messages = 500;
      for (let index = 0; index < messages; index += 1) {
        client.cryptoHandles[0]?.emit(createBinanceEvent());
      }
      await waitFor(() => received.length === messages);
      await flushAsync();

      expect(added.count).toBeGreaterThanOrEqual(messages);
      // Между сообщениями ни одной висящей подписки на сигнал.
      expect(added.count - removed.count).toBe(0);
      await source.close();
    } finally {
      EventTarget.prototype.addEventListener = originalAdd;
      EventTarget.prototype.removeEventListener = originalRemove;
    }
  });
});

describe('второй уровень: сброс общего соединения', () => {
  /** Роняет фид так, чтобы он умер СНОВА, не приняв ни одного события. */
  async function killTwice(client: FakePolymarketClient): Promise<void> {
    client.cryptoHandles[0]?.endFromServer();
    await waitFor(() => client.cryptoHandles.length === 2);
    client.cryptoHandles[1]?.endFromServer();
  }

  it('повторная смерть фида сбрасывает соединение, и ВСЕ подписки поднимаются', async () => {
    // Первый уровень бессилен, когда мёртв сокет: мы бы бесконечно вешали
    // новый фид поверх нерабочего соединения.
    const { client, source } = createHarness(10_000);
    await source.subscribeMarket([TOKEN_ID_UP]);
    await source.subscribeCryptoPrices('prices.crypto.binance', ['btcusdt']);

    await killTwice(client);
    await waitFor(() => client.closeSubscriptionsCalls === 1);

    // Сброс завершает итераторы ВСЕХ подписок, и каждая поднимает себя сама —
    // включая CLOB, который иначе остался бы закрытым.
    await waitFor(() => client.marketHandles.length === 2);
    expect(source.connectionResets).toBe(1);
    expect(source.hasFailed).toBe(false);

    await source.close();
  });

  it('одно событие обнуляет счётчик — обычный всплеск НЕ эскалирует', async () => {
    const { client, source } = createHarness(10_000);
    await source.subscribeCryptoPrices('prices.crypto.binance', ['btcusdt']);

    client.cryptoHandles[0]?.endFromServer();
    await waitFor(() => client.cryptoHandles.length === 2);
    // Фид ожил — цепочка прервана.
    client.cryptoHandles[1]?.emit(createBinanceEvent());
    await flushAsync();
    client.cryptoHandles[1]?.endFromServer();
    await waitFor(() => client.cryptoHandles.length === 3);

    await new Promise<void>((resolve) => setTimeout(resolve, 200));
    expect(client.closeSubscriptionsCalls).toBe(0);
    expect(source.connectionResets).toBe(0);

    await source.close();
  });

  it('шесть фидов, умерших пачкой, дают ОДИН сброс, а не шесть', async () => {
    // Ровно наблюдённый в run-02 сценарий: замолчали все шесть разом. Без
    // single-flight и cooldown мы бы рвали соединение шесть раз подряд.
    const { client, source } = createHarness(10_000);
    await source.subscribeCryptoPrices('prices.crypto.binance', ['btcusdt']);
    await source.subscribeCryptoPrices('prices.crypto.binance', ['ethusdt']);
    await source.subscribeCryptoPrices('prices.crypto.chainlink', ['btc/usd']);
    await source.subscribeCryptoPrices('prices.crypto.chainlink', ['eth/usd']);
    await source.subscribeChainlinkTwap(60, ['btc/usd']);
    await source.subscribeChainlinkTwap(60, ['eth/usd']);
    const openedBefore = client.subscribeCalls.length;

    // Все шесть умирают, поднимаются и умирают снова, не приняв событий.
    for (const h of [...client.cryptoHandles, ...client.twapHandles]) h.endFromServer();
    await waitFor(() => client.subscribeCalls.length >= openedBefore + 6);
    for (const h of [...client.cryptoHandles, ...client.twapHandles]) h.endFromServer();

    await waitFor(() => client.closeSubscriptionsCalls >= 1);
    await new Promise<void>((resolve) => setTimeout(resolve, 300));

    expect(client.closeSubscriptionsCalls).toBe(1);
    expect(source.connectionResets).toBe(1);

    await source.close();
  }, 20_000);

  it('release во время сброса не оставляет подписку поднятой', async () => {
    const { client, source } = createHarness(10_000);
    const subscription = await source.subscribeCryptoPrices('prices.crypto.binance', ['btcusdt']);

    await killTwice(client);
    await waitFor(() => client.closeSubscriptionsCalls === 1);
    await subscription.close();

    const opened = client.cryptoHandles.length;
    await new Promise<void>((resolve) => setTimeout(resolve, 300));
    expect(client.cryptoHandles).toHaveLength(opened);
    expect(source.getSubscriptionHealth()).toEqual([]);

    await source.close();
  });
});

describe('зависший сброс соединения не парализует источник', () => {
  it('closeSubscriptions() без ответа не держит эскалацию и close()', async () => {
    // `.finally()` зависшего промиса не выполнится никогда: без ограничения
    // single-flight не снимался бы, и КАЖДАЯ следующая эскалация встала бы на
    // нём навсегда — вместе с close(), который ждёт pump-циклы.
    const { client, source } = createHarness(10_000);
    await source.subscribeCryptoPrices('prices.crypto.binance', ['btcusdt']);

    client.holdCloseSubscriptions = true;
    client.cryptoHandles[0]?.endFromServer();
    await waitFor(() => client.cryptoHandles.length === 2);
    client.cryptoHandles[1]?.endFromServer();
    await waitFor(() => client.closeSubscriptionsCalls === 1);

    // Источник обязан закрыться, несмотря на висящий vendor-вызов.
    const closedAt = Date.now();
    const outcome = await Promise.race([
      source.close().then(() => 'closed' as const),
      new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 8_000)),
    ]);
    expect(outcome).toBe('closed');
    expect(Date.now() - closedAt).toBeLessThan(8_000);
  }, 20_000);
});
