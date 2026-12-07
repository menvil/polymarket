/**
 * Готовые датасеты не удаляются и не перезаписываются.
 *
 * @remarks
 * Два дефекта, найденные внешним ревью:
 * - DATA-00: незавершённость определялась по расширению (`.jsonl` —
 *   незавершённый, `.jsonl.gz` — готовый). В режиме без сжатия готовый
 *   датасет тоже `.jsonl`, и `close()`/startup cleanup удаляли готовые
 *   датасеты Polymarket и CEX прошлых запусков, а CEX-cleanup — и чужие
 *   файлы во всех папках даты.
 * - DATA-02: в ночь осеннего перевода часов два разных CEX-окна получали
 *   одно имя (папка дня UTC, метки ET без смещения), и второе перезаписывало
 *   первое — в обоих режимах сжатия.
 *
 * Работа идёт только во временном каталоге.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import type { ILogger } from '@polymarket/logger';
import type { MarketId } from '@polymarket/ids';
import type { MarketMeta } from '@polymarket/ports';
import { unsafeInstrumentId } from '@polymarket/ids';
import type { RecordedExternalObservationV2 } from '@polymarket/raw-archive-format';
import { DataRecorder } from '../src/DataRecorder.js';
import { NDJSONFormatter } from '../src/formatters/NDJSONFormatter.js';
import { CexWindowRecorder } from '../src/CexWindowRecorder.js';
import { GzipCompressor } from '../src/compression/GzipCompressor.js';

/** Логгер-заглушка. */
function makeLogger(): ILogger {
  return {
    trace: jest.fn() as ILogger['trace'],
    debug: jest.fn() as ILogger['debug'],
    info: jest.fn() as ILogger['info'],
    warn: jest.fn() as ILogger['warn'],
    error: jest.fn() as ILogger['error'],
    fatal: jest.fn() as ILogger['fatal'],
    child: jest.fn<ILogger['child']>().mockReturnThis() as ILogger['child'],
  };
}

/** Все файлы под корнем (относительные пути, отсортированы). */
function listFiles(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(path.relative(root, full));
    }
  };
  walk(root);
  return out.sort();
}

let sequence = 0;
/** Наблюдение с ingress-моментом `atMs`. */
function obs(payload: unknown, atMs: number): RecordedExternalObservationV2 {
  sequence += 1;
  return {
    type: 'CEX_TRADE',
    ingress: {
      runId: 'safety',
      sequence,
      createdAtUnixSeconds: Math.floor(atMs / 1000),
      millisecondOfSecond: atMs % 1000,
      microsecondOfMillisecond: 0,
      nanosecondOfMicrosecond: 0,
    },
    payload,
  };
}

/** Meta рынка Polymarket. */
function makeMeta(marketId = 'mkt-safety'): MarketMeta {
  return {
    marketId: marketId as unknown as MarketId,
    question: 'Bitcoin Up or Down - December 6, 1:00PM-1:05PM ET',
    tokenIds: ['tok-up', 'tok-down'],
    expiresAt: { toNumber: () => 9_999_999_999, toISO: () => '2099-01-01T00:00:00.000Z' } as never,
  };
}

/** Строки партиции (с распаковкой `.gz`). */
function readLines(file: string): string[] {
  const raw = file.endsWith('.gz') ? zlib.gunzipSync(fs.readFileSync(file)).toString('utf8') : fs.readFileSync(file, 'utf8');
  return raw.trim().split('\n');
}

describe('DATA-00: готовые датасеты переживают close() и startup cleanup', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'collect-safety-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.each(['none', 'gzip'] as const)('Polymarket (%s): EXPIRED-датасет остаётся после close() и cleanup() нового экземпляра', async (compression) => {
    const config = { outputDir: dir, sourceSubDir: 'polymarket', bufferSize: 100, flushIntervalMs: 60_000, compression };
    const compressor = compression === 'gzip' ? new GzipCompressor() : null;
    const recorder = new DataRecorder(config, new NDJSONFormatter(), compressor, makeLogger());
    recorder.registerMarket(makeMeta());
    recorder.recordEvent(unsafeInstrumentId('tok-up'), { event_type: 'book', ts: 1 });
    await recorder.finalizeMarket(makeMeta().marketId, 'EXPIRED');
    const expected = compression === 'gzip' ? '.jsonl.gz' : '.jsonl';
    const completed = listFiles(dir);
    expect(completed).toHaveLength(1);
    expect(completed[0]!.endsWith(expected)).toBe(true);

    await recorder.close();
    expect(listFiles(dir)).toEqual(completed);

    const next = new DataRecorder(config, new NDJSONFormatter(), compressor, makeLogger());
    await next.cleanup();
    expect(listFiles(dir)).toEqual(completed);
    await next.close();
  });

  it('Polymarket: незавершённый (SHUTDOWN) датасет удаляется, готовые соседи — нет', async () => {
    const pmDir = path.join(dir, '2026-12-05', 'polymarket');
    fs.mkdirSync(pmDir, { recursive: true });
    fs.writeFileSync(path.join(pmDir, 'Done___0xabc.jsonl'), '{"t":"meta"}\n');
    fs.writeFileSync(path.join(pmDir, 'Crashed___0xdef.jsonl.part'), '{"t":"meta"}\n');
    const recorder = new DataRecorder(
      { outputDir: dir, sourceSubDir: 'polymarket', bufferSize: 100, flushIntervalMs: 60_000, compression: 'none' },
      new NDJSONFormatter(),
      null,
      makeLogger(),
    );
    recorder.registerMarket(makeMeta());
    recorder.recordEvent(unsafeInstrumentId('tok-up'), { event_type: 'book', ts: 1 });
    await recorder.flush();

    await recorder.close(); // текущая запись не завершена → SHUTDOWN

    expect(listFiles(dir)).toEqual([path.join('2026-12-05', 'polymarket', 'Done___0xabc.jsonl')]);
  });

  it.each(['none', 'gzip'] as const)('CEX (%s): готовая партиция и чужие файлы переживают cleanup() следующего экземпляра', async (compression) => {
    const t0 = Date.UTC(2026, 11, 6, 13, 55, 0, 0);
    let now = t0 + 90_000;
    const config = { outputDir: dir, compression, windowMinutes: 5, bufferSize: 200, flushIntervalMs: 60_000 };
    const recorder = new CexWindowRecorder(config, makeLogger(), () => now);
    recorder.start();
    now = t0 + 5 * 60_000 + 1_000;
    expect(recorder.write('binance', 'BTC/USDT', 'spot', 'trades', obs({ a: 1 }, now))).toBe('recorded');
    now = t0 + 10 * 60_000 + 1_000; // следующее окно → ротация первого
    expect(recorder.write('binance', 'BTC/USDT', 'spot', 'trades', obs({ a: 2 }, now))).toBe('recorded');
    await recorder.close();
    expect(recorder.getStats().partitionsCompleted).toBe(1);
    const completed = listFiles(dir);
    expect(completed).toHaveLength(1);

    const dateDir = completed[0]!.split(path.sep)[0]!;
    const exchangeDir = path.dirname(completed[0]!);
    const pmDataset = path.join(dateDir, 'polymarket', 'Done___0xabc.jsonl');
    const foreign = path.join(dateDir, 'foreign', 'data.jsonl');
    // Посторонний файл с тем же суффиксом, но без префикса биржи — не наш.
    const foreignPart = path.join(exchangeDir, 'manual-copy_ET.jsonl.part');
    // Чужой каталог: префикс совпадает с его же именем, но имя — не партиция.
    const foreignDirPart = path.join(dateDir, 'foreign', 'foreign_copy_ET.jsonl.part');
    // Наш оставшийся от краша staging-файл — удаляется.
    const ownStale = path.join(exchangeDir, 'binance_BTC-USDT_spot_trades_2026-December-06_0850AM-0855AM_ET.jsonl.part');
    for (const file of [pmDataset, foreign, foreignPart, foreignDirPart, ownStale]) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), 'x\n');
    }

    const next = new CexWindowRecorder(config, makeLogger(), () => now);
    await next.cleanup();
    expect(listFiles(dir)).toEqual([...completed, foreign, foreignDirPart, foreignPart, pmDataset].sort());
    await next.close();
  });
});

describe('DATA-02: окна ночи осеннего перевода часов не сталкиваются', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'collect-dst-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Пишет по одному наблюдению в окна с началом `starts` и закрывает recorder. */
  async function recordWindows(compression: 'none' | 'gzip', starts: readonly number[]): Promise<string[]> {
    let now = starts[0]! - 60_000;
    const recorder = new CexWindowRecorder(
      { outputDir: dir, compression, windowMinutes: 5, bufferSize: 200, flushIntervalMs: 60_000 },
      makeLogger(),
      () => now,
    );
    recorder.start();
    for (const [index, start] of starts.entries()) {
      now = start + 1_000;
      expect(recorder.write('binance', 'BTC/USDT', 'spot', 'trades', obs({ window: index }, now))).toBe('recorded');
    }
    // Последнее окно ротируется наблюдением следующего.
    now = starts[starts.length - 1]! + 5 * 60_000 + 1_000;
    recorder.write('binance', 'BTC/USDT', 'spot', 'trades', obs({ tail: true }, now));
    await recorder.close();
    expect(recorder.getStats().partitionsCompleted).toBe(starts.length);
    return listFiles(dir);
  }

  it.each(['none', 'gzip'] as const)('2026-11-01 05:10Z и 06:10Z (оба «01:10 AM ET») → два файла со своими данными (%s)', async (compression) => {
    const first = Date.UTC(2026, 10, 1, 5, 10);
    const second = Date.UTC(2026, 10, 1, 6, 10);
    const files = await recordWindows(compression, [first, second]);

    expect(files).toHaveLength(2);
    expect(files.some((file) => file.includes('_0110AM-0115AM_ET-0400.jsonl'))).toBe(true);
    expect(files.some((file) => file.includes('_0110AM-0115AM_ET-0500.jsonl'))).toBe(true);
    const headers = files.map((file) => JSON.parse(readLines(path.join(dir, file))[0]!) as { windowStartMs: number });
    expect(headers.map((header) => header.windowStartMs).sort()).toEqual([first, second]);
  });

  it('обычный день и весенний перевод — прежние имена без смещения', async () => {
    const files = await recordWindows('none', [Date.UTC(2026, 7, 25, 14, 0), Date.UTC(2027, 2, 14, 7, 10)]);
    expect(files.every((file) => /_ET\.jsonl$/.test(file))).toBe(true);
    expect(files.some((file) => file.endsWith('_1000AM-1005AM_ET.jsonl'))).toBe(true);
  });

  it('открыть окно поверх готовой партиции нельзя — архив не перезаписывается', async () => {
    const start = Date.UTC(2026, 7, 25, 14, 0);
    const [completed] = await recordWindows('gzip', [start]);
    const before = fs.readFileSync(path.join(dir, completed!));

    // Новый экземпляр стартует до того же окна (рестарт, сбой часов, коллизия имени).
    let now = start - 60_000;
    const recorder = new CexWindowRecorder(
      { outputDir: dir, compression: 'gzip', windowMinutes: 5, bufferSize: 200, flushIntervalMs: 60_000 },
      makeLogger(),
      () => now,
    );
    recorder.start();
    now = start + 2_000;
    expect(recorder.write('binance', 'BTC/USDT', 'spot', 'trades', obs({ again: true }, now))).toBe('failed');
    now = start + 5 * 60_000 + 1_000;
    await recorder.close();

    expect(fs.readFileSync(path.join(dir, completed!)).equals(before)).toBe(true);
  });
});
