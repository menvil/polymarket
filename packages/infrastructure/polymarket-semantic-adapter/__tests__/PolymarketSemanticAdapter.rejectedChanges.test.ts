/**
 * Отвергнутое изменение книги приостанавливает её публикацию.
 *
 * @remarks
 * Дефект DATA-08: при невалидном батче глубины, изменении с неизвестной
 * стороной или невалидном полном `book` книга не мутировалась, но и не
 * помечалась DESYNC. Площадка изменение применила, мы — нет, и следующая
 * корректная дельта публиковала `BOOK_DEPTH` с уровнем, которого у
 * площадки уже нет (`desyncedBookStates=0`). Matcher по best bid/ask такую
 * ошибку глубины не видит.
 */
import { describe, expect, it, beforeEach, afterEach } from '@jest/globals';
import { TOKEN_A, TOKEN_B, createHarness, publishBook, publishPriceChange, type Harness } from './support/fixtures.js';

let h: Harness;
beforeEach(() => {
  h = createHarness();
});
afterEach(() => {
  h.adapter.close();
});

/** Книга с уровнем 0.48, который площадка затем удалит. */
async function seed(tokenId: string = TOKEN_A): Promise<void> {
  await publishBook(h, {
    tokenId,
    bids: [
      { price: '0.50', size: '10' },
      { price: '0.48', size: '30' },
    ],
    asks: [{ price: '0.52', size: '7' }],
  });
}

/** Корректная дельта ask с согласованной верхушкой. */
async function validAskDelta(tokenId: string = TOKEN_A): Promise<void> {
  await publishPriceChange(h, {
    changes: [{ tokenId, side: 'SELL', price: '0.52', size: '5', bestBid: '0.50', bestAsk: '0.52' }],
  });
}

describe('отвергнутое изменение → DESYNC до следующего book', () => {
  it('невалидный уровень в батче: следующая дельта не публикует удалённый уровень', async () => {
    await seed();
    await publishPriceChange(h, {
      changes: [
        { tokenId: TOKEN_A, side: 'BUY', price: '0.48', size: '0', bestBid: '0.50', bestAsk: '0.52' },
        { tokenId: TOKEN_A, side: 'BUY', price: '0.47', size: 'garbage', bestBid: '0.50', bestAsk: '0.52' },
      ],
    });
    await validAskDelta();

    expect(h.eventsOfType('BOOK_DEPTH')).toHaveLength(1); // только опорный book
    expect(h.adapter.getStats().desyncedBookStates).toBe(1);

    await publishBook(h, { tokenId: TOKEN_A, bids: [{ price: '0.50', size: '10' }], asks: [{ price: '0.52', size: '7' }] });
    await validAskDelta();
    expect(h.adapter.getStats().desyncedBookStates).toBe(0);
    expect(h.eventsOfType('BOOK_DEPTH').at(-1)!.payload.snapshot.bids.map((level) => level.price.value().toString())).toEqual(['0.5']);
  });

  it('неизвестная сторона: остаток батча того же токена не применяется и не публикуется', async () => {
    await seed();
    await publishPriceChange(h, {
      changes: [
        { tokenId: TOKEN_A, side: 'BOTH' as unknown as 'BUY', price: '0.48', size: '0', bestBid: '0.50', bestAsk: '0.52' },
        { tokenId: TOKEN_A, side: 'BUY', price: '0.50', size: '12', bestBid: '0.50', bestAsk: '0.52' },
      ],
    });

    expect(h.eventsOfType('BOOK_DEPTH')).toHaveLength(1);
    expect(h.adapter.getStats().desyncedBookStates).toBe(1);
  });

  it('невалидный полный book: прежняя книга не живёт дальше под видом актуальной', async () => {
    await seed();
    await publishBook(h, {
      tokenId: TOKEN_A,
      bids: [
        { price: '0.50', size: '10' },
        { price: '0.45', size: 'garbage' },
      ],
      asks: [{ price: '0.52', size: '7' }],
    });
    await validAskDelta();

    expect(h.eventsOfType('BOOK_DEPTH')).toHaveLength(1);
    expect(h.adapter.getStats().desyncedBookStates).toBe(1);
  });

  it('изменение с невалидным token id приостанавливает книги рынка, независимый токен другого события работает', async () => {
    await seed(TOKEN_A);
    await seed(TOKEN_B);
    await publishPriceChange(h, {
      changes: [{ tokenId: '', side: 'BUY', price: '0.48', size: '0', bestBid: '0.50', bestAsk: '0.52' }],
    });
    expect(h.adapter.getStats().desyncedBookStates).toBe(2);

    // Полный book одного токена восстанавливает только его.
    await publishBook(h, { tokenId: TOKEN_A, bids: [{ price: '0.50', size: '10' }], asks: [{ price: '0.52', size: '7' }] });
    expect(h.adapter.getStats().desyncedBookStates).toBe(1);
  });
});

describe('счётчик desyncs считает паузы, а не отказы', () => {
  it('отвергнутый снапшот синхронной книги — одна пауза: desyncs и resyncs парные', async () => {
    await seed();
    const invalidBook = {
      tokenId: TOKEN_A,
      bids: [{ price: '0.50', size: 'garbage' }],
      asks: [{ price: '0.52', size: '7' }],
    };
    await publishBook(h, invalidBook);
    expect(h.adapter.getStats().desyncs).toBe(1);
    // Повторный отказ уже рассинхронизированной книги — та же пауза.
    await publishBook(h, invalidBook);
    expect(h.adapter.getStats().desyncs).toBe(1);

    await publishBook(h, { tokenId: TOKEN_A, bids: [{ price: '0.50', size: '10' }], asks: [{ price: '0.52', size: '7' }] });
    expect(h.adapter.getStats().resyncs).toBe(1);
    expect(h.adapter.getStats().desyncs).toBe(1);
  });

  it('невалидный первый снапшот паузой не считается: книги ещё не было', async () => {
    await publishBook(h, { tokenId: TOKEN_A, bids: [{ price: '0.50', size: 'garbage' }], asks: [] });
    expect(h.adapter.getStats().desyncs).toBe(0);
    expect(h.adapter.getStats().invalidPayloads).toBe(1);
  });

  it('два изменения с неизвестной стороной до восстановления — одна пауза, но два отказа', async () => {
    await seed();
    const unknownSide = {
      changes: [{ tokenId: TOKEN_A, side: 'BOTH' as unknown as 'BUY', price: '0.48', size: '0', bestBid: '0.50', bestAsk: '0.52' }],
    };
    await publishPriceChange(h, unknownSide);
    await publishPriceChange(h, unknownSide);
    expect(h.adapter.getStats().desyncs).toBe(1);
    expect(h.adapter.getStats().invalidPayloads).toBe(2);
  });

  it('повторные изменения с невалидным token id не пересчитывают уже приостановленные книги', async () => {
    await seed(TOKEN_A);
    await seed(TOKEN_B);
    const invalidToken = {
      changes: [{ tokenId: '', side: 'BUY' as const, price: '0.48', size: '0', bestBid: '0.50', bestAsk: '0.52' }],
    };
    await publishPriceChange(h, invalidToken);
    await publishPriceChange(h, invalidToken);
    expect(h.adapter.getStats().desyncs).toBe(2);
    expect(h.adapter.getStats().desyncedBookStates).toBe(2);
  });
});

describe('book с невалидным token id', () => {
  it('приостанавливает книги рынка: следующая дельта не публикует возможно устаревшую глубину', async () => {
    await seed(TOKEN_A);
    await seed(TOKEN_B);
    await publishBook(h, { tokenId: '', bids: [{ price: '0.40', size: '1' }], asks: [{ price: '0.60', size: '1' }] });
    expect(h.adapter.getStats().desyncedBookStates).toBe(2);
    expect(h.adapter.getStats().desyncs).toBe(2);

    const depthBefore = h.eventsOfType('BOOK_DEPTH').length;
    await validAskDelta(TOKEN_A);
    expect(h.eventsOfType('BOOK_DEPTH')).toHaveLength(depthBefore);

    // Каждая книга возвращается своим следующим валидным снапшотом.
    await publishBook(h, { tokenId: TOKEN_A, bids: [{ price: '0.50', size: '10' }], asks: [{ price: '0.52', size: '7' }] });
    expect(h.adapter.getStats().desyncedBookStates).toBe(1);
  });
});
