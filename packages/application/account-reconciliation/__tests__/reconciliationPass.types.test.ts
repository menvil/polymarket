/**
 * Контракт исхода прохода на уровне типов: какие сочетания `outcome`,
 * `verified` и `event` допустимы.
 *
 * @remarks
 * Главные проверки — на этапе компиляции: `tsc --noEmit` включает
 * `__tests__`, а ts-jest компилирует файл перед запуском. Если union снова
 * станет плоским (`verified: boolean` рядом с любым `outcome`), лишний
 * `@ts-expect-error` сломает компиляцию.
 */
import { describe, expect, it } from '@jest/globals';
import type { TradingAccountReconciledEvent } from '@polymarket/application-events';
import type { AccountReconciliationPass, AccountReconciliationRequestResult } from '../src/index.js';

/** Событие-заглушка: типам содержимое не важно. */
const EVENT = {} as TradingAccountReconciledEvent;

describe('AccountReconciliationPass — discriminated union', () => {
  it('допустимые сочетания компилируются', () => {
    const passes: AccountReconciliationPass[] = [
      { outcome: 'NO_OP', verified: true, accountVersion: 1 },
      { outcome: 'NO_OP', verified: false, accountVersion: 1 },
      { outcome: 'DEFERRED', verified: false, accountVersion: 1 },
      { outcome: 'CORRECTION_APPLIED', verified: false, accountVersion: 2, event: EVENT },
      { outcome: 'PARTIALLY_CORRECTED', verified: false, accountVersion: 2, event: EVENT, handlerFailure: new Error('x') },
      { outcome: 'SNAPSHOT_APPLIED', verified: true, accountVersion: 2, event: EVENT },
    ];
    expect(passes).toHaveLength(6);
  });

  it('коррекция не бывает verified, у прохода без публикации нет event', () => {
    const forbidden = [
      // @ts-expect-error — записанная коррекция ничего не подтверждает
      { outcome: 'CORRECTION_APPLIED', verified: true, accountVersion: 2, event: EVENT } satisfies AccountReconciliationPass,
      // @ts-expect-error — частичная коррекция тоже
      { outcome: 'PARTIALLY_CORRECTED', verified: true, accountVersion: 2, event: EVENT } satisfies AccountReconciliationPass,
      // @ts-expect-error — DEFERRED ничего не подтверждает
      { outcome: 'DEFERRED', verified: true, accountVersion: 1 } satisfies AccountReconciliationPass,
      // @ts-expect-error — NO_OP ничего не публикует
      { outcome: 'NO_OP', verified: true, accountVersion: 1, event: EVENT } satisfies AccountReconciliationPass,
      // @ts-expect-error — коррекция без опубликованного события
      { outcome: 'CORRECTION_APPLIED', verified: false, accountVersion: 2 } satisfies AccountReconciliationPass,
      // @ts-expect-error — исход без версии
      { outcome: 'NO_OP', verified: true } satisfies AccountReconciliationPass,
    ];
    expect(forbidden).toHaveLength(6);
  });

  it('отказ запроса координатора всегда несёт appliedCorrections', () => {
    // @ts-expect-error — без appliedCorrections отказ не собирается
    const missing: AccountReconciliationRequestResult = { ok: false, error: {} as never };
    const present: AccountReconciliationRequestResult = { ok: false, error: {} as never, appliedCorrections: [] };
    expect([missing.ok, present.ok]).toEqual([false, false]);
  });
});
