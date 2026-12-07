/**
 * Закрытие source из обработчика, синхронно запущенного публикацией.
 *
 * @remarks
 * Дефект DATA-07: `_publish` ставил слушатель abort ПОСЛЕ вызова
 * `bus.publish()`. Шина синхронно запускала обработчик, тот без единого yield
 * вызывал `close()` этого source, abort случался до установки слушателя и
 * проходил незамеченным: source ждал publish, publish — обработчик,
 * обработчик — `close()`. Контракт source прямо разрешает обработчику
 * ждать `close()`.
 */
import { describe, it, expect } from '@jest/globals';
import { MessageMetadataGenerator } from '@polymarket/messages';
import { ExternalMessageBus } from '@polymarket/external-message-bus';
import { LiveClock } from '@polymarket/time';
import type { CcxtRawOrderBook, CexExternalMessage } from '../src/index.js';
import { CexSource } from '../src/index.js';
import { CapturingLogger, FakeExchangeFactory, waitUntil } from './helpers/fakes.js';

const SYMBOL = 'BTC/USDT:USDT';

function rawOb(): CcxtRawOrderBook {
  return {
    symbol: SYMBOL, timestamp: 1_756_000_000_000, datetime: '2026-08-24T00:00:00.000Z', nonce: 1,
    bids: [[100, 1]], asks: [[101, 1]],
  } as CcxtRawOrderBook;
}

async function scenario(yieldFirst: boolean): Promise<{ closed: boolean; running: boolean; dispatching: boolean }> {
  const bus = new ExternalMessageBus<CexExternalMessage>();
  const factory = new FakeExchangeFactory({ watchOrderBook: true });
  const source = new CexSource({
    config: {
      exchangeId: 'testex', marketType: 'swap', symbols: [SYMBOL],
      watchOrderbook: true, watchTrades: false, orderbookDepth: 10,
      initialBackoffMs: 5, maxBackoffMs: 20,
    },
    bus,
    metadataGenerator: new MessageMetadataGenerator({ clock: new LiveClock() }),
    logger: new CapturingLogger(),
    exchangeFactory: factory.create,
    random: () => 0.5,
  });
  let closed = false;
  bus.subscribe('CEX_ORDERBOOK', async () => {
    if (yieldFirst) await Promise.resolve();
    await source.close();
    closed = true;
  });
  source.start();
  await waitUntil(() => factory.instances.length === 1 && factory.latest.obFeed(SYMBOL).hasWaiter);
  factory.latest.obFeed(SYMBOL).push(rawOb());
  // Ждём сами проверяемые состояния, а не фиксированную паузу: на загруженном
  // runner-е 150 мс могло не хватить. Взаимная блокировка — это таймаут.
  await waitUntil(() => closed && !source.isRunning && !bus.getStats().dispatching, 3_000);
  return { closed, running: source.isRunning, dispatching: bus.getStats().dispatching };
}

describe('close() из обработчика публикации', () => {
  it('обработчик без yield закрывает source — без взаимной блокировки', async () => {
    const r = await scenario(false);
    expect(r).toEqual({ closed: true, running: false, dispatching: false });
  });

  it('обработчик с yield перед close() — тоже штатно', async () => {
    const r = await scenario(true);
    expect(r).toEqual({ closed: true, running: false, dispatching: false });
  });
});
