/**
 * RawArchiveObservationReader — canonical file-level reader raw-архивов.
 *
 * @remarks
 * ### Место в архитектуре
 *
 * ```text
 * archive file (.jsonl / .jsonl.gz)
 *        ↓ ISnapshotReader (строки)
 * RawArchiveObservationReader (этот класс)   ← persistence/replay boundary
 *        ↓ DecodedObservation {type, ingress, payload, timingQuality}
 * Replay Source → ТОТ ЖЕ ExternalMessageBus → ТЕ ЖЕ Semantic Adapters
 * ```
 *
 * Формат определяется ПО HEADER-у (LINE 1), а не по имени файла и не по
 * форме первой data-строки — ровно ради этого header и добавлен в V2. Само
 * распознавание и декодирование живут в `@polymarket/raw-archive-format`;
 * этот класс добавляет только file/stream-механику.
 *
 * ### Что делает с legacy
 *
 * Legacy-архивы (market-файлы старого коллектора без `formatVersion` и
 * CEX-партиции вовсе без header-а) читаются ТЕМ ЖЕ вызовом и получают
 * `timingQuality: 'LEGACY_APPROXIMATE'`. Порядок строк файла сохраняется
 * строго: никакой пересортировки по vendor-timestamp, никакого выдуманного
 * `sequence`, никакой latency-модели. Файлы не переписываются и не
 * мигрируются.
 *
 * ### Что делает с неизвестной версией (fail closed)
 *
 * Legacy — это ОТСУТСТВИЕ версии, а не «любая версия, кроме нашей». Архив,
 * объявивший неизвестный `formatVersion`, {@link readObservations}
 * ОТВЕРГАЕТ исключением, а не отдаёт как legacy и не возвращает молча
 * пустую выборку: разбор чужого формата наугад подменил бы данные, а тихий
 * ноль наблюдений дал бы бэктесту «чистый» результат на пустоте.
 * {@link readFormat}/{@link readHeader} при этом продолжают работать —
 * вызывающий может узнать версию, не ловя исключение.
 *
 * ### Чего НЕ делает
 *
 * Не создаёт `ExternalMessage` и не выдаёт исторический `ingress` за
 * metadata нового replay-runtime; не планирует воспроизведение (это дело
 * будущего replay scheduler-а); не сливает несколько файлов в один поток.
 *
 * @example
 * ```typescript
 * const reader = new RawArchiveObservationReader(factory.create(filePath));
 * try {
 *   const header = await reader.readHeader(); // meta-строка либо undefined
 *   for await (const observation of reader.readObservations()) {
 *     if (observation.timingQuality === 'EXACT_INGRESS') {
 *       scheduler.enqueue(observation.ingress, observation.type, observation.payload);
 *     }
 *   }
 * } finally {
 *   await reader.close();
 * }
 * ```
 */
import {
  RAW_ARCHIVE_FORMAT_VERSION,
  decodeRawArchiveLine,
  detectRawArchiveFormat,
} from '@polymarket/raw-archive-format';
import type { DecodedObservation, RawArchiveFormat } from '@polymarket/raw-archive-format';
import type { ISnapshotReader } from './ISnapshotReader.js';

export class RawArchiveObservationReader {
  private readonly _source: ISnapshotReader;
  /** Итератор строк файла: открывается один раз и потребляется один раз. */
  private _lines: AsyncGenerator<string, void, undefined> | undefined;
  /** Определение формата по первой непустой строке — один промис на reader. */
  private _formatDetection: Promise<RawArchiveFormat> | undefined;
  /** `readObservations()` уже вызывался: потребитель строк файла один. */
  private _observationsStarted = false;
  /**
   * Первая строка, если она оказалась DATA (legacy-партиция без header-а):
   * её обязан вернуть первый же `readObservations()`, а не пропустить.
   */
  private _pendingFirstLine: string | undefined;
  private _malformedLines = 0;

  /**
   * @param source - Открытый построчный читатель файла (`SnapshotReaderFactory`)
   */
  constructor(source: ISnapshotReader) {
    this._source = source;
  }

  /** Путь читаемого файла. */
  public get filePath(): string {
    return this._source.getFilePath();
  }

  /** Число строк, которые не удалось декодировать (наблюдаемость потерь). */
  public get malformedLines(): number {
    return this._malformedLines;
  }

  /**
   * Читает объявленный формат архива (LINE 1) — идемпотентно.
   *
   * @returns Формат архива: версия, была ли meta-строка, точность тайминга
   *
   * @remarks
   * Вызывать необязательно: {@link readObservations} определит формат сам.
   * Публичен для случаев, когда решение (например, «эта партиция про
   * `binance/swap/orderbook`?») принимается ДО чтения наблюдений.
   */
  public async readFormat(): Promise<RawArchiveFormat> {
    // Один промис определения формата на reader: параллельные вызовы
    // (`readFormat()` рядом с `readHeader()`/`readObservations()`) раньше
    // каждый вычитывали СВОЮ «первую» строку общего итератора. Второй вызов
    // принимал за заголовок уже первое наблюдение, файл V2 определялся как
    // LEGACY, и наблюдения молча декодировались как `LEGACY_APPROXIMATE`.
    this._formatDetection ??= this._detectFormat();
    return this._formatDetection;
  }

  /**
   * Определяет формат по первой непустой строке (ровно один раз на reader).
   *
   * @returns Формат архива
   * @throws Ошибку чтения источника
   */
  private async _detectFormat(): Promise<RawArchiveFormat> {
    const lines = this._openLines();
    let firstLine: string | undefined;
    for (;;) {
      const next = await lines.next();
      if (next.done === true) {
        break;
      }
      if (next.value.length > 0) {
        firstLine = next.value;
        break;
      }
    }
    const format = detectRawArchiveFormat(firstLine);
    if (firstLine !== undefined && !format.headerConsumedFirstLine) {
      // Header-а нет: первая строка — уже наблюдение, отдадим её читателю
      this._pendingFirstLine = firstLine;
    }
    return format;
  }

  /**
   * Читает meta-строку архива (если она есть).
   *
   * @returns Разобранная meta-строка либо `undefined` — архив её не имеет
   *   (legacy-партиция)
   */
  public async readHeader(): Promise<Readonly<Record<string, unknown>> | undefined> {
    return (await this.readFormat()).header;
  }

  /**
   * Итерирует наблюдения архива В ФАЙЛОВОМ ПОРЯДКЕ строк.
   *
   * @returns Async-генератор прочитанных наблюдений
   * @throws {Error} Если вызван повторно на том же reader-е (строки файла
   *   читает один потребитель)
   * @throws {Error} Если архив объявил неподдерживаемый `formatVersion`:
   *   его строки имеют неизвестную структуру, и отдать их (как legacy либо
   *   как пустую выборку) значило бы подменить данные
   *
   * @remarks
   * Нечитаемые строки пропускаются и считаются в {@link malformedLines} —
   * повреждение одной строки не обрывает чтение архива, но и не выдаётся
   * за наблюдение. Порядок строк НЕ меняется.
   */
  public async *readObservations(): AsyncGenerator<DecodedObservation, void, undefined> {
    // Строки файла читает один итератор: второй потребитель молча получил бы
    // остаток чужого чтения (или ничего) вместо файла целиком.
    if (this._observationsStarted) {
      throw new Error(`readObservations() can be called only once per reader: ${this.filePath}`);
    }
    this._observationsStarted = true;
    const format = await this.readFormat();
    if (format.kind === 'UNSUPPORTED') {
      throw new Error(
        `Unsupported raw archive formatVersion ${String(format.formatVersion)} ` +
          `(this reader supports ${String(RAW_ARCHIVE_FORMAT_VERSION)}): ${this.filePath}`,
      );
    }

    const pending = this._pendingFirstLine;
    if (pending !== undefined) {
      this._pendingFirstLine = undefined;
      const observation = decodeRawArchiveLine(pending, format);
      if (observation === undefined) {
        this._malformedLines++;
      } else {
        yield observation;
      }
    }

    for await (const line of this._openLines()) {
      if (line.length === 0) {
        continue;
      }
      const observation = decodeRawArchiveLine(line, format);
      if (observation === undefined) {
        this._malformedLines++;
        continue;
      }
      yield observation;
    }
  }

  /**
   * Закрывает ресурсы нижележащего читателя.
   *
   * @returns Promise завершения закрытия
   *
   * @remarks
   * ОБЯЗАТЕЛЕН к вызову: `GzipJsonlSnapshotReader` удаляет временный файл.
   */
  public async close(): Promise<void> {
    await this._source.close();
  }

  /** Ленивый единственный итератор строк файла. */
  private _openLines(): AsyncGenerator<string, void, undefined> {
    this._lines ??= this._source.readLines();
    return this._lines;
  }
}
