/**
 * Индекс победителя по заголовку датасета, строгие цены Gamma и терминальный
 * дедлайн официального пути.
 *
 * @remarks
 * Три дефекта, найденные внешним ревью:
 * - DATA-04: `outcomeIndex` считался по свежему ответу Gamma, который
 *   опускает исход без CLOB-токена. При заголовке `[Up@111, Down@222]` и
 *   ответе без tokenId у Up победитель Down получал индекс 0 — то есть Up в
 *   заголовке того же файла; на пути TWAP-fallback корректный датасет
 *   удалялся.
 * - DATA-05: любая непустая строка считалась ценой — `'NaN'` уходил в архив
 *   как official `priceToBeat`, мусор вытеснял корректное значение.
 * - DATA-06: после дедлайна готовый официальный итог с постоянным отказом
 *   записи header-а оставался pending навсегда: Gamma опрашивалась на
 *   каждом тике, `drain()` не завершался.
 */
import { describe, it, expect } from '@jest/globals';
import type { CollectionHeaderFinalization } from '@polymarket/collector';
import { extractCryptoFinalization } from '@polymarket/polymarket-v2';
import type { PolymarketGammaMarket } from '@polymarket/polymarket-v2';
import {
  BTC_TWAP_FEEDS,
  BTC_TWAP_SETTLEMENT,
  CID_A,
  armGamma,
  createFinalizerHarness,
  createFreshGammaEvent,
  createFreshGammaMarket,
  openMarket,
} from './helpers/fakes.js';

const EXPIRE_ADVANCE_MS = 70 * 60_000 + 1_000;
const MAX_WAIT_MS = 15 * 60_000;
const MARKET_START_MS = Date.parse('2026-08-19T12:10:00.000Z');
const MARKET_END_MS = Date.parse('2026-08-19T13:10:00.000Z');

/** Строка записанного TWAP-наблюдения. */
function twapLine(timestampMs: number, value: string): string {
  return JSON.stringify({
    topic: 'prices.crypto.chainlink.twap',
    type: 'update',
    timestamp: timestampMs + 1_895,
    payload: { symbol: 'btc/usd', timestamp: timestampMs, value, windowSeconds: 60 },
  });
}

/** Записанный TWAP-ряд, дающий Up. */
function upSeries(): string[] {
  return [
    twapLine(MARKET_START_MS - 1_000, '78440.0'),
    twapLine(MARKET_START_MS, '78449.05813530705395712'),
    twapLine(MARKET_END_MS - 1_000, '78500.0'),
    twapLine(MARKET_END_MS, '78501.123456789012345678'),
    twapLine(MARKET_END_MS + 1_000, '78501.123456789012345678'),
  ];
}

/** Свежий Market, у которого Up потерял tokenId (vendor: tokenId nullable). */
function freshWithUpTokenMissing(
  overrides: { uma?: string | null; yes?: string; no?: string } = {},
): PolymarketGammaMarket {
  const base = createFreshGammaMarket({
    umaResolutionStatus: overrides.uma === undefined ? 'resolved' : overrides.uma,
    yesPrice: overrides.yes ?? '0',
    noPrice: overrides.no ?? '1',
  }) as unknown as { outcomes: { yes: Record<string, unknown> } };
  base.outcomes.yes = { ...base.outcomes.yes, tokenId: null };
  return base as unknown as PolymarketGammaMarket;
}

/** Последний записанный header: canonical исходы и раздел финализации. */
function lastHeader(recorder: { lastHeader(): Record<string, unknown> | undefined }): {
  outcomes: Array<{ index: number; label: string; instrumentId: string }>;
  finalization: CollectionHeaderFinalization;
} {
  const header = recorder.lastHeader();
  if (header === undefined) throw new Error('no header written');
  return header as never;
}

/** Инвариант: индекс победителя указывает на его же инструмент в заголовке файла. */
function expectIndexMatchesHeader(header: ReturnType<typeof lastHeader>): void {
  const winning = header.finalization.winning;
  if (winning === undefined) throw new Error('no winner');
  expect(header.outcomes[winning.outcomeIndex]?.instrumentId).toBe(winning.instrumentId);
}

describe('DATA-04: outcomeIndex указывает в заголовок датасета', () => {
  it('у Up нет tokenId в ответе Gamma → победитель Down получает индекс 1, как в заголовке', async () => {
    const harness = createFinalizerHarness();
    const { recorder, gamma, clock, finalizer } = harness;
    armGamma(gamma, freshWithUpTokenMissing(), createFreshGammaEvent({ priceToBeat: 2, finalPrice: 1 }));
    openMarket(harness);
    clock.advance(EXPIRE_ADVANCE_MS);
    await finalizer.runOnce();

    expect(recorder.finalizations).toEqual([`${CID_A}:EXPIRED`]);
    const header = lastHeader(recorder);
    // Цены 1/0 неполны (у Up цены нет) — победителя даёт формула серии по
    // официальным priceToBeat/finalPrice, а индекс — заголовок.
    expect(header.finalization.winning).toMatchObject({ label: 'Down', instrumentId: '222', outcomeIndex: 1, exact: true });
    expect(header.finalization.outcomes?.map((outcome) => outcome.instrumentId)).toEqual(['111', '222']);
    expectIndexMatchesHeader(header);
  });

  it('у Up нет tokenId и официальных цен серии нет → победителя нет, рынок ждёт', async () => {
    const harness = createFinalizerHarness();
    const { recorder, gamma, clock, finalizer } = harness;
    armGamma(gamma, freshWithUpTokenMissing(), createFreshGammaEvent());
    openMarket(harness);
    clock.advance(EXPIRE_ADVANCE_MS);
    await finalizer.runOnce();

    expect(recorder.finalizations).toEqual([]);
    expect(finalizer.getStats().pendingFinalizations).toBe(1);
  });

  it('TWAP-fallback находит Up по заголовку, а не удаляет датасет', async () => {
    const harness = createFinalizerHarness({ enrichmentMaxWaitMs: MAX_WAIT_MS });
    const { recorder, gamma, clock, finalizer } = harness;
    armGamma(gamma, freshWithUpTokenMissing({ uma: null, yes: '0.5', no: '0.5' }), createFreshGammaEvent());
    recorder.sealedPayloadLines = upSeries();
    openMarket(harness, { rtdsFeeds: BTC_TWAP_FEEDS, settlement: BTC_TWAP_SETTLEMENT });
    clock.advance(EXPIRE_ADVANCE_MS);
    await finalizer.runOnce();
    clock.advance(MAX_WAIT_MS + 1_000);
    await finalizer.runOnce();

    expect(recorder.finalizations).toEqual([`${CID_A}:EXPIRED`]);
    expect(finalizer.getStats().discardedUnresolvable).toBe(0);
    const header = lastHeader(recorder);
    expect(header.finalization.winning).toMatchObject({ label: 'Up', instrumentId: '111', outcomeIndex: 0, source: 'recorded-twap' });
    expectIndexMatchesHeader(header);
  });

  it('исход ответа Gamma, которого нет в заголовке, победителем не становится', async () => {
    const harness = createFinalizerHarness();
    const { recorder, gamma, clock, finalizer } = harness;
    const fresh = createFreshGammaMarket({ yesPrice: '1', noPrice: '0' }) as unknown as {
      outcomes: { yes: Record<string, unknown> };
    };
    fresh.outcomes.yes = { ...fresh.outcomes.yes, tokenId: '999' }; // чужой инструмент
    armGamma(gamma, fresh as unknown as PolymarketGammaMarket, createFreshGammaEvent());
    openMarket(harness);
    clock.advance(EXPIRE_ADVANCE_MS);
    await finalizer.runOnce();

    expect(recorder.finalizations).toEqual([]);
  });
});

describe('DATA-05: цена Gamma принимается только в строгом десятичном формате', () => {
  it.each(['NaN', 'Infinity', '-Infinity', 'unknown', '0x10', '1,5', ' ', ''])('%j → не цена', (raw) => {
    expect(extractCryptoFinalization({ priceToBeat: raw, finalPrice: raw })).toEqual({});
  });

  it.each(['78449.05813530705395712', '-1.5', '1e-7', '42'])('%j сохраняется побайтно', (raw) => {
    expect(extractCryptoFinalization({ priceToBeat: raw })).toEqual({ priceToBeat: raw });
  });

  it('priceToBeat "NaN" не становится official — рынок ждёт валидного значения', async () => {
    const harness = createFinalizerHarness();
    const { recorder, gamma, clock, finalizer } = harness;
    armGamma(gamma, createFreshGammaMarket(), createFreshGammaEvent({ priceToBeatRaw: 'NaN', finalPrice: 2 }));
    recorder.sealedPayloadLines = upSeries();
    openMarket(harness, { rtdsFeeds: BTC_TWAP_FEEDS, settlement: BTC_TWAP_SETTLEMENT });
    clock.advance(EXPIRE_ADVANCE_MS);
    await finalizer.runOnce();

    expect(recorder.finalizations).toEqual([]);
    const header = lastHeader(recorder);
    expect(header.finalization.status).toBe('pending');
    expect(header.finalization.crypto?.priceToBeat).toBeUndefined();
  });

  it('мусор следующей попытки не вытесняет полученное ранее корректное значение', async () => {
    const harness = createFinalizerHarness({ enrichmentMaxWaitMs: MAX_WAIT_MS });
    const { recorder, gamma, clock, finalizer } = harness;
    const unresolved = createFreshGammaMarket({ closed: false, umaResolutionStatus: null, yesPrice: '0.5', noPrice: '0.5' });
    armGamma(gamma, unresolved, createFreshGammaEvent({ priceToBeat: 78449.05813530706 }));
    recorder.sealedPayloadLines = upSeries();
    openMarket(harness, { rtdsFeeds: BTC_TWAP_FEEDS, settlement: BTC_TWAP_SETTLEMENT });
    clock.advance(EXPIRE_ADVANCE_MS);
    await finalizer.runOnce();

    armGamma(gamma, unresolved, createFreshGammaEvent({ priceToBeatRaw: 'garbage', finalPrice: 78501.12 }));
    clock.advance(30_000);
    await finalizer.runOnce();

    // Обе официальные цены известны — формула серии даёт победителя сразу.
    expect(recorder.finalizations).toEqual([`${CID_A}:EXPIRED`]);
    const header = lastHeader(recorder);
    expect(header.finalization.crypto?.priceToBeat).toBe('78449.05813530706');
    expect(header.finalization.provenance?.resolution).toBe('official');
  });
});

describe('DATA-06: официальный путь соблюдает терминальный дедлайн', () => {
  it.each([
    ['updateMarketMeta → false', (r: { metaUpdateResult: boolean; metaUpdateError: unknown }) => void (r.metaUpdateResult = false)],
    ['updateMarketMeta → throw', (r: { metaUpdateResult: boolean; metaUpdateError: unknown }) => void (r.metaUpdateError = new Error('EIO'))],
  ])('%s после дедлайна → archive-failed, Gamma больше не опрашивается', async (_name, breakRecorder) => {
    const harness = createFinalizerHarness({ enrichmentMaxWaitMs: MAX_WAIT_MS });
    const { recorder, gamma, clock, finalizer } = harness;
    armGamma(gamma, createFreshGammaMarket(), createFreshGammaEvent({ priceToBeat: 1, finalPrice: 2 }));
    openMarket(harness);
    breakRecorder(recorder);

    clock.advance(EXPIRE_ADVANCE_MS);
    await finalizer.runOnce(); // до дедлайна отказ header-а откладывает архив
    expect(finalizer.getStats()).toMatchObject({ pendingFinalizations: 1, archiveFailures: 0 });

    clock.advance(MAX_WAIT_MS + 1_000);
    await finalizer.runOnce();
    expect(finalizer.getStats()).toMatchObject({ archiveFailures: 1, archivedTotal: 0 });
    expect(recorder.finalizations).toEqual([]);

    const fetches = gamma.fetchMarketCalls.length;
    await finalizer.runOnce();
    await finalizer.runOnce();
    expect(gamma.fetchMarketCalls).toHaveLength(fetches);
  });

  it('drain() завершается сам, когда официальный архив терминально не удался', async () => {
    const harness = createFinalizerHarness({ enrichmentMaxWaitMs: MAX_WAIT_MS, drainPollMs: 1 });
    const { recorder, gamma, clock, finalizer } = harness;
    armGamma(gamma, createFreshGammaMarket(), createFreshGammaEvent({ priceToBeat: 1, finalPrice: 2 }));
    openMarket(harness);
    recorder.metaUpdateResult = false;
    clock.advance(EXPIRE_ADVANCE_MS);
    await finalizer.runOnce();
    clock.advance(MAX_WAIT_MS + 1_000);

    const outcome = await Promise.race([
      finalizer.drain().then(() => 'drained' as const),
      new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 1_000)),
    ]);
    expect(outcome).toBe('drained');
    expect(finalizer.getStats().archiveFailures).toBe(1);
    await finalizer.close();
  });
});
