/**
 * Параллельное определение формата и единственный потребитель строк.
 *
 * @remarks
 * Дефект DATA-09: каждый параллельный `readFormat()` вычитывал свою «первую»
 * строку общего итератора. Второй вызов принимал за заголовок первое
 * наблюдение, V2-файл определялся как LEGACY, и наблюдения молча
 * декодировались как `LEGACY_APPROXIMATE` (`malformedLines` оставался 0).
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import type { ILogger } from '@polymarket/logger';
import type { DecodedObservation } from '@polymarket/raw-archive-format';
import { RawArchiveObservationReader } from '../src/RawArchiveObservationReader.js';
import { SnapshotReaderFactory } from '../src/SnapshotReaderFactory.js';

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

/** Строка V2-наблюдения. */
function observation(sequence: number, payload: unknown): string {
  return JSON.stringify({
    type: 'CEX_TRADE',
    ingress: {
      runId: 'concurrency',
      sequence,
      createdAtUnixSeconds: 1_786_668_087,
      millisecondOfSecond: sequence,
      microsecondOfMillisecond: 0,
      nanosecondOfMicrosecond: 0,
    },
    payload,
  });
}

const HEADER = JSON.stringify({ t: 'meta', formatVersion: 2, source: 'CEX', exchangeId: 'binance' });

describe('RawArchiveObservationReader: параллельные вызовы', () => {
  let dir: string;
  let factory: SnapshotReaderFactory;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'raw-reader-'));
    factory = new SnapshotReaderFactory(makeLogger());
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Пишет V2-архив из трёх наблюдений. */
  function writeArchive(gzip: boolean): string {
    const content = `${[HEADER, observation(1, { a: 1 }), observation(2, { a: 2 }), observation(3, { a: 3 })].join('\n')}\n`;
    const filePath = path.join(dir, gzip ? 'p.jsonl.gz' : 'p.jsonl');
    fs.writeFileSync(filePath, gzip ? zlib.gzipSync(content) : content);
    return filePath;
  }

  it.each([false, true])('Promise.all(readFormat ×2) на V2 (gzip=%s): оба V2, все строки EXACT', async (gzip) => {
    const reader = new RawArchiveObservationReader(factory.create(writeArchive(gzip)));
    try {
      const [first, second] = await Promise.all([reader.readFormat(), reader.readFormat()]);
      expect(first.kind).toBe(second.kind);
      expect(first.kind).not.toBe('LEGACY');

      const observations: DecodedObservation[] = [];
      for await (const decoded of reader.readObservations()) observations.push(decoded);
      expect(observations).toHaveLength(3);
      expect(observations.map((decoded) => decoded.timingQuality)).toEqual(['EXACT_INGRESS', 'EXACT_INGRESS', 'EXACT_INGRESS']);
      expect(reader.malformedLines).toBe(0);
    } finally {
      await reader.close();
    }
  });

  it('readHeader() параллельно с первым readObservations().next(): заголовок и наблюдения V2', async () => {
    const reader = new RawArchiveObservationReader(factory.create(writeArchive(false)));
    try {
      const observations = reader.readObservations();
      const [header, first] = await Promise.all([reader.readHeader(), observations.next()]);
      expect(header).toMatchObject({ formatVersion: 2 });
      expect(first.done).toBe(false);
      if (first.done === true) return;
      expect(first.value.timingQuality).toBe('EXACT_INGRESS');
    } finally {
      await reader.close();
    }
  });

  it('второй readObservations() на том же reader-е — явная ошибка, а не пустая выборка', async () => {
    const reader = new RawArchiveObservationReader(factory.create(writeArchive(false)));
    try {
      for await (const decoded of reader.readObservations()) void decoded;
      await expect(reader.readObservations().next()).rejects.toThrow(/only once per reader/);
    } finally {
      await reader.close();
    }
  });
});
