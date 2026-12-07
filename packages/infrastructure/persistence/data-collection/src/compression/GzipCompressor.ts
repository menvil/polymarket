/**
 * GzipCompressor — сжатие файлов через Node.js zlib.
 *
 * @remarks
 * Используется для сжатия `.jsonl` файлов в `.jsonl.gz` после завершения записи.
 * Применяет максимальный уровень сжатия (Z_BEST_COMPRESSION = 9).
 *
 * @example
 * ```typescript
 * const compressor = new GzipCompressor();
 * const gzPath = await compressor.compressFile('./data/market.jsonl');
 * // → './data/market.jsonl.gz' (оригинал удалён)
 * ```
 */
import { createReadStream, createWriteStream, unlink, rename } from 'node:fs';
import { createGzip, constants as zlibConstants } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';

const unlinkAsync = promisify(unlink);
const renameAsync = promisify(rename);

export class GzipCompressor {
  /**
   * Сжимает файл в `.gz` формат.
   *
   * @param filePath - Путь к исходному файлу
   * @param deleteOriginal - Удалить оригинал после сжатия (default: true)
   * @param destinationPath - Путь архива (default: `filePath + '.gz'`).
   *   Нужен, когда исходник — промежуточный файл с другим именем
   *   (`X.jsonl.part` → `X.jsonl.gz`)
   * @returns Путь к сжатому файлу
   *
   * @throws При ошибке чтения/записи файла
   *
   * @example
   * ```typescript
   * await compressor.compressFile('a.jsonl.part', true, 'a.jsonl.gz');
   * ```
   */
  async compressFile(filePath: string, deleteOriginal = true, destinationPath?: string): Promise<string> {
    const gzPath = destinationPath ?? `${filePath}.gz`;
    const tmpPath = `${gzPath}.tmp`;

    try {
      await pipeline(
        createReadStream(filePath),
        createGzip({ level: zlibConstants.Z_BEST_COMPRESSION }),
        createWriteStream(tmpPath, { flags: 'w' }),
      );

      await renameAsync(tmpPath, gzPath);
    } catch (err) {
      try {
        await unlinkAsync(tmpPath);
      } catch {
        // ignore cleanup failure; original .jsonl is left intact for recovery
      }
      throw err;
    }

    if (deleteOriginal) {
      await unlinkAsync(filePath);
    }

    return gzPath;
  }

  /**
   * Возвращает путь к сжатой версии файла.
   *
   * @param filePath - Путь к исходному файлу
   * @returns Путь с суффиксом `.gz`
   */
  getCompressedPath(filePath: string): string {
    return `${filePath}.gz`;
  }
}
