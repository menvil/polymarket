/**
 * Обработчики сигналов остановки процесса.
 *
 * @remarks
 * Дефект RUN-01: обработчики стояли через `process.once`, и второй такой же
 * сигнал во время остановки (повторный `pm2 stop`, двойной Ctrl+C) получал
 * поведение Node по умолчанию — процесс умирал посреди `close()`, не сбросив
 * буферы. Сигналы проверяются на подставном эмиттере: у настоящего процесса
 * Jest-воркера сигналы трогать нельзя.
 */
import { EventEmitter } from 'node:events';
import { describe, it, expect } from '@jest/globals';
import { installShutdownHandlers, type ShutdownSignalSource } from '../src/runtime/processBootstrap.js';
import { CapturingLogger } from './helpers/fakes.js';

/** Подставной процесс: эмиттер с теми же `on`/`off`. */
function fakeProcess(): EventEmitter & ShutdownSignalSource {
  return new EventEmitter() as EventEmitter & ShutdownSignalSource;
}

/** Остановка, которую тест отпускает вручную. */
function heldClose(): { readonly close: () => Promise<void>; readonly finish: () => void; readonly calls: () => number } {
  let calls = 0;
  let finish!: () => void;
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  return {
    close: async () => {
      calls += 1;
      await done;
    },
    finish: () => finish(),
    calls: () => calls,
  };
}

describe('installShutdownHandlers', () => {
  it.each([
    ['SIGTERM', 'SIGTERM'],
    ['SIGINT', 'SIGINT'],
    ['SIGTERM', 'SIGINT'],
  ])('%s, затем %s во время остановки — один close, обработчики на месте до конца', async (first, second) => {
    const signals = fakeProcess();
    const target = heldClose();
    let disposed = 0;
    const logger = new CapturingLogger();
    const stopped = installShutdownHandlers({ target, bootstrap: { dispose: () => void (disposed += 1) }, logger, signals });

    signals.emit(first);
    await Promise.resolve();
    // Остановка идёт: обработчик второго сигнала обязан остаться, иначе
    // сигнал получит поведение по умолчанию и убьёт процесс.
    expect(signals.listenerCount('SIGTERM')).toBe(1);
    expect(signals.listenerCount('SIGINT')).toBe(1);
    signals.emit(second);
    expect(logger.lines.some((line) => line.message === 'Shutdown already in progress, ignoring signal')).toBe(true);

    target.finish();
    await stopped;
    expect(target.calls()).toBe(1);
    expect(disposed).toBe(1);
    // После конца остановки обработчики сняты — поведение по умолчанию возвращено,
    // в том числе для фатальных ошибок работы, пережившей бюджет остановки.
    expect(signals.listenerCount('SIGTERM')).toBe(0);
    expect(signals.listenerCount('SIGINT')).toBe(0);
    expect(signals.listenerCount('uncaughtException')).toBe(0);
    expect(signals.listenerCount('unhandledRejection')).toBe(0);
  });

  it('отказ close() всё равно завершает остановку и снимает обработчики', async () => {
    const signals = fakeProcess();
    const logger = new CapturingLogger();
    const stopped = installShutdownHandlers({
      target: { close: async () => Promise.reject(new Error('boom')) },
      bootstrap: { dispose: () => undefined },
      logger,
      signals,
    });
    signals.emit('SIGTERM');
    await stopped;
    expect(logger.lines.some((line) => line.message === 'Collector close failed')).toBe(true);
    expect(signals.listenerCount('SIGTERM')).toBe(0);
  });
});
