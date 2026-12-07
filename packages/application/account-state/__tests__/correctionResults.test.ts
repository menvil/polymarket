/**
 * Исход коррекции по `messageId` — то, что записал сам проектор.
 *
 * @remarks
 * Подтверждение шины говорит «обработчики отработали», а не «проектор
 * записал». Сверка решает, применена ли коррекция, только по этому исходу —
 * поэтому он проверяется на настоящей шине и настоящем проекторе.
 */
import { describe, expect, it } from '@jest/globals';
import { unsafeMessageId } from '@polymarket/ids';
import {
  AccountReconciliationVersionConflictError,
  MAX_REMEMBERED_CORRECTION_RESULTS,
} from '../src/index.js';
import { portfolio } from './helpers/fixtures.js';
import { publishErr, publishOk } from './helpers/runtime.js';
import { accountOf, seedAccount } from './helpers/reconciliation.js';

describe('AccountStateProjector.correctionResult', () => {
  it('изменившая состояние коррекция → APPLIED с новой версией аккаунта', async () => {
    const { bus, view, events, projector, accountId } = await seedAccount();
    events.observeAt(10_000);
    const event = events.reconciled({
      accountId,
      expectedAccountVersion: 5,
      portfolio: portfolio({ accountId, available: 8_000, reserved: 740 }),
    });
    await publishOk(bus, event);

    expect(projector.correctionResult(event.metadata.messageId)).toEqual({ status: 'APPLIED', accountVersion: 6 });
    expect(accountOf(view, accountId).version).toBe(6);
  });

  it('коррекция, совпавшая с состоянием (no-op) → UNCHANGED с текущей версией', async () => {
    const { bus, events, projector, accountId } = await seedAccount();
    events.observeAt(10_000);
    const event = events.reconciled({
      accountId,
      expectedAccountVersion: 5,
      portfolio: portfolio({ accountId, available: 9_000, reserved: 740 }),
    });
    await publishOk(bus, event);

    expect(projector.correctionResult(event.metadata.messageId)).toEqual({ status: 'UNCHANGED', accountVersion: 5 });
  });

  it('отвергнутая коррекция → REJECTED с исходной ошибкой состояния', async () => {
    const { bus, view, events, projector, accountId } = await seedAccount();
    events.observeAt(10_000);
    const event = events.reconciled({
      accountId,
      expectedAccountVersion: 4,
      portfolio: portfolio({ accountId, available: 8_000, reserved: 740 }),
    });
    await publishErr(bus, event);

    const result = projector.correctionResult(event.metadata.messageId);
    expect(result?.status).toBe('REJECTED');
    expect(result?.status === 'REJECTED' && result.error).toBeInstanceOf(AccountReconciliationVersionConflictError);
    expect(accountOf(view, accountId).version).toBe(5);
  });

  it('остановленный проектор исхода не записывает: шина Ok, исхода нет', async () => {
    const { bus, view, events, projector, accountId } = await seedAccount();
    projector.stop();
    events.observeAt(10_000);
    const event = events.reconciled({
      accountId,
      expectedAccountVersion: 5,
      portfolio: portfolio({ accountId, available: 8_000, reserved: 740 }),
    });
    await publishOk(bus, event);

    expect(projector.correctionResult(event.metadata.messageId)).toBeUndefined();
    expect(accountOf(view, accountId).version).toBe(5);
  });

  it('повторная доставка записанной коррекции: без второго применения и без REJECTED поверх APPLIED', async () => {
    const { bus, view, events, projector, accountId } = await seedAccount();
    events.observeAt(10_000);
    const event = events.reconciled({
      accountId,
      expectedAccountVersion: 5,
      portfolio: portfolio({ accountId, available: 8_000, reserved: 740 }),
    });
    await publishOk(bus, event);
    const globalVersion = view.getVersion();

    // Тот же messageId ещё раз: CAS отверг бы его (версия уже 6), но это
    // не новая коррекция, а повтор записанной.
    await publishOk(bus, event);

    expect(projector.correctionResult(event.metadata.messageId)).toEqual({ status: 'APPLIED', accountVersion: 6 });
    expect(accountOf(view, accountId).version).toBe(6);
    expect(view.getVersion()).toBe(globalVersion);
  });

  it('повторная доставка отвергнутой коррекции: исход прежний, состояние не тронуто', async () => {
    const { bus, view, events, projector, accountId } = await seedAccount();
    events.observeAt(10_000);
    const event = events.reconciled({
      accountId,
      expectedAccountVersion: 4,
      portfolio: portfolio({ accountId, available: 8_000, reserved: 740 }),
    });
    await publishErr(bus, event);
    const first = projector.correctionResult(event.metadata.messageId);

    await publishOk(bus, event);

    expect(projector.correctionResult(event.metadata.messageId)).toBe(first);
    expect(accountOf(view, accountId).version).toBe(5);
  });

  it('у неизвестного messageId исхода нет', async () => {
    const { projector } = await seedAccount();
    expect(projector.correctionResult(unsafeMessageId('never-published'))).toBeUndefined();
  });

  it(`помнит не больше ${MAX_REMEMBERED_CORRECTION_RESULTS} исходов: самые старые вытесняются`, async () => {
    const { bus, events, projector, accountId } = await seedAccount();
    const sent = [];
    for (let index = 0; index <= MAX_REMEMBERED_CORRECTION_RESULTS; index += 1) {
      events.observeAt(10_000 + index);
      const event = events.reconciled({
        accountId,
        expectedAccountVersion: 5,
        portfolio: portfolio({ accountId, available: 9_000, reserved: 740 }),
      });
      await publishOk(bus, event);
      sent.push(event.metadata.messageId);
    }

    expect(projector.correctionResult(sent[0]!)).toBeUndefined();
    expect(projector.correctionResult(sent[1]!)?.status).toBe('UNCHANGED');
    expect(projector.correctionResult(sent.at(-1)!)?.status).toBe('UNCHANGED');
  });
});
