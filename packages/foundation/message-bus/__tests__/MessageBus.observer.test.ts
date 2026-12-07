/**
 * Observer движка: публикация из уведомления о лимите и async-observer из
 * другого JS realm.
 *
 * @remarks
 * Два дефекта, найденные внешним ревью:
 * - BUS-01: observer уведомлялся о срабатывании лимита drain-цикла, пока
 *   `_activeDrain` ещё был записан. Его публикация (ALERT) получала Ok за
 *   enqueue и зависала в очереди до постороннего publish — этот drain очередь
 *   больше не читал.
 * - BUS-02: rejection async-observer'а глушился только для `instanceof
 *   Promise`; Promise из другого realm (`node:vm`) уходил на уровень процесса.
 */
import * as vm from 'node:vm';
import { describe, it, expect } from '@jest/globals';
import { MessageBus, createMessageBusPolicy } from '../src/index.js';
import { heartbeat, itemAdded, type TestMessage } from './testMessages.js';

describe('BUS-01: публикация из onDrainLimitExceeded доставляется', () => {
  it('ALERT доставлен без постороннего publish, очередь пуста', async () => {
    const delivered: string[] = [];
    let alertOk: boolean | undefined;
    const holder: { bus?: MessageBus<TestMessage> } = {};
    const bus = new MessageBus<TestMessage>({
      policy: createMessageBusPolicy({ queuePolicy: { maxMessagesPerDrain: 1 } }),
      observer: {
        onDrainLimitExceeded: () => {
          void holder.bus?.publish(itemAdded('ALERT')).then((result) => {
            alertOk = result.ok;
          });
        },
      },
    });
    holder.bus = bus;
    bus.subscribe('HEARTBEAT', async (message) => {
      delivered.push(`A${message.payload.seq}`);
      await bus.publish(itemAdded('B')); // петля: второе сообщение превышает лимит 1
    });
    bus.subscribe('ITEM_ADDED', (message) => {
      delivered.push(message.payload.itemId);
    });

    const result = await bus.publish(heartbeat(1));
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(result.ok).toBe(false); // лимит сработал
    expect(alertOk).toBe(true);
    expect(delivered).toEqual(['A1', 'ALERT']);
    expect(bus.getStats()).toMatchObject({ dispatching: false, queueSize: 0 });
  });
});

describe('BUS-02: async-observer из другого realm изолирован', () => {
  it('rejection Promise из node:vm не уходит на уровень процесса', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const foreign = vm.runInNewContext('(async () => { throw new Error("foreign-realm boom"); })') as () => unknown;
      const sample = foreign();
      void Promise.resolve(sample).catch(() => undefined); // сам образец не должен остаться необработанным
      expect(sample instanceof Promise).toBe(false); // именно этот случай `instanceof` пропускал
      const bus = new MessageBus<TestMessage>({ observer: { onHandlerError: foreign as never } });
      bus.subscribe('HEARTBEAT', () => {
        throw new Error('handler boom'); // → onHandlerError
      });

      const result = await bus.publish(heartbeat(1));
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(result.ok).toBe(true);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('thenable, отклоняющийся через reject, — изолирован, then вызван один раз', async () => {
    let thenCalls = 0;
    const thenable = {
      then(_resolve: unknown, reject: (reason: unknown) => void): void {
        thenCalls++;
        reject(new Error('thenable boom'));
      },
    };
    const bus = new MessageBus<TestMessage>({ observer: { onHandlerError: (() => thenable) as never } });
    bus.subscribe('HEARTBEAT', () => {
      throw new Error('handler boom');
    });

    const result = await bus.publish(heartbeat(1));
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(result.ok).toBe(true);
    expect(thenCalls).toBe(1);
  });

  it('thenable с then, бросающим синхронно, — изолирован, доставка продолжается', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      let thenCalls = 0;
      const thenable = {
        then(_resolve: unknown, _reject: unknown): void {
          thenCalls++;
          throw new Error('then boom');
        },
      };
      const bus = new MessageBus<TestMessage>({ observer: { onHandlerError: (() => thenable) as never } });
      bus.subscribe('HEARTBEAT', () => {
        throw new Error('handler boom');
      });

      const first = await bus.publish(heartbeat(1));
      const second = await bus.publish(heartbeat(2));
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(first.ok).toBe(true);
      expect(second.ok).toBe(true);
      expect(thenCalls).toBe(2); // по разу на каждое уведомление
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('thenable, асинхронно вызывающий resolve(value), получает настоящую функцию разрешения', async () => {
    // `then(undefined, onRejected)` ломал такой thenable: `resolve` был бы
    // `undefined`, и асинхронный вызов давал TypeError вне try/catch движка.
    const resolveTypes: string[] = [];
    const errors: unknown[] = [];
    const thenable = {
      then(resolve: unknown, _reject: unknown): void {
        resolveTypes.push(typeof resolve);
        setTimeout(() => {
          try {
            (resolve as (value: unknown) => void)('ok');
          } catch (error) {
            errors.push(error);
          }
        }, 0);
      },
    };
    const bus = new MessageBus<TestMessage>({ observer: { onHandlerError: (() => thenable) as never } });
    bus.subscribe('HEARTBEAT', () => {
      throw new Error('handler boom');
    });

    const result = await bus.publish(heartbeat(1));
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(result.ok).toBe(true);
    expect(resolveTypes).toEqual(['function']);
    expect(errors).toEqual([]);
  });

  it('геттер then читается ровно один раз', async () => {
    let reads = 0;
    const thenable = {
      get then(): (resolve: unknown, reject: (reason: unknown) => void) => void {
        reads++;
        return (_resolve, reject) => reject(new Error('getter thenable boom'));
      },
    };
    const bus = new MessageBus<TestMessage>({ observer: { onHandlerError: (() => thenable) as never } });
    bus.subscribe('HEARTBEAT', () => {
      throw new Error('handler boom');
    });

    const result = await bus.publish(heartbeat(1));
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(result.ok).toBe(true);
    expect(reads).toBe(1);
  });
});
