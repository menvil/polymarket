/**
 * Источник времени metadata в композиции коллектора.
 *
 * @remarks
 * Дефект CTRL-07: композиция при ЛЮБЫХ инъецированных часах ставила
 * `LiveHighResolutionClock`, а генератор metadata при наличии такого
 * источника `clock` не читает. С PaperClock на 2020 год lifecycle жил в 2020,
 * а `createdAt` сообщений — в настоящем времени.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from '@jest/globals';
import type { IHighResolutionClock } from '@polymarket/messages';
import { createDataCollector, type ContourPolymarketClient } from '../src/runtime/createDataCollector.js';
import { toDataCollectorConfig } from '../src/runtime/DataCollectorConfig.js';
import { loadConfig } from '../src/config.js';
import { CapturingLogger, FakeClock } from './helpers/fakes.js';

const PAPER_MS = Date.parse('2020-03-01T04:05:06.000Z');

describe('createDataCollector — время metadata', () => {
  const dirs: string[] = [];

  afterEach(() => {
    delete process.env['DATA_COLLECTION_OUTPUT_DIR'];
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function compose(highResolutionClock?: IHighResolutionClock | null) {
    const dir = mkdtempSync(path.join(tmpdir(), 'collector-clock-'));
    dirs.push(dir);
    process.env['DATA_COLLECTION_OUTPUT_DIR'] = dir;
    return createDataCollector({
      config: toDataCollectorConfig(loadConfig()),
      logger: new CapturingLogger(),
      clock: new FakeClock(PAPER_MS), // часы, застывшие в 2020 году
      // Клиент не вызывается при сборке: подписки открывает только тик.
      client: {} as ContourPolymarketClient,
      ...(highResolutionClock !== undefined ? { highResolutionClock } : {}),
    });
  }

  it('highResolutionClock: null — metadata живёт по инъецированным часам', () => {
    const { metadataGenerator } = compose(null);
    expect(metadataGenerator.nextRoot().createdAt.toNumber()).toBe(PAPER_MS);
  });

  it('инъецированный high-resolution источник используется как есть', () => {
    const paperNs = BigInt(PAPER_MS) * 1_000_000n + 123_456n;
    const { metadataGenerator } = compose({ nowEpochNanoseconds: () => paperNs });
    const metadata = metadataGenerator.nextRoot();
    expect(metadata.createdAt.toNumber()).toBe(PAPER_MS);
    // Миллисекунды совпадают и у `clock`; доказывает источник только
    // субмиллисекундная часть, которой у `clock` нет.
    expect(metadata.microsecondOfMillisecond).toBe(123);
    expect(metadata.nanosecondOfMicrosecond).toBe(456);
  });

  it('по умолчанию — live-источник (production без изменений)', () => {
    const { metadataGenerator } = compose();
    const before = Date.now();
    const createdAtMs = metadataGenerator.nextRoot().createdAt.toNumber();
    // Живое время, а не застывшие часы 2020 года: сверка с `Date.now()`, а не
    // с календарной датой, чтобы тест не зависел от даты прогона.
    expect(createdAtMs).toBeGreaterThanOrEqual(before - 1_000);
    expect(createdAtMs).toBeLessThanOrEqual(Date.now() + 1_000);
  });
});
