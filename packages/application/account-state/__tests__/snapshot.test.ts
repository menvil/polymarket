/**
 * `captureAccountSnapshot` — один согласованный снимок аккаунта.
 *
 * @remarks
 * `AccountRuntimeStateView` — ссылка на живое состояние. Сверка фиксирует
 * снимок ДО запросов к площадке, а живой контур тем временем продолжает
 * принимать события. Снимок обязан остаться тем, что было на его версии.
 */
import { describe, expect, it } from '@jest/globals';
import { captureAccountSnapshot } from '../src/index.js';
import { VENUE, fill as makeFill, must, order, portfolio, walletAccount, withFill } from './helpers/fixtures.js';
import { buildRuntime, publishOk } from './helpers/runtime.js';

describe('22. снимок согласован с зафиксированной версией', () => {
  it('последующие события не меняют ни версию, ни портфель, ни заявки, ни исполнения снимка', async () => {
    const { bus, view, events } = buildRuntime();
    const accountId = walletAccount();
    events.observeAt(1_000);
    await publishOk(bus, events.initialized({ accountId, portfolio: portfolio({ accountId, available: 9_350, reserved: 650 }) }));
    const open = must(order({ accountId }).accept());
    events.observeAt(2_000);
    await publishOk(bus, events.orderCommitted({ accountId, order: open, portfolio: portfolio({ accountId, available: 9_350, reserved: 650 }) }));

    const account = view.getAccount(VENUE, accountId);
    if (account === undefined) throw new Error('account is not initialized');
    const snapshot = captureAccountSnapshot(account);
    const portfolioBefore = snapshot.portfolio;

    // Живой контур продолжает работу, пока сверка ждёт площадку.
    const fill = makeFill({ accountId, orderId: open.id, size: 40 });
    events.observeAt(3_000);
    await publishOk(
      bus,
      events.fillApplied({
        fill,
        portfolio: portfolio({ accountId, available: 9_350, reserved: 390 }),
        order: withFill(open, { id: fill.id, size: 40 }),
      }),
    );

    // Живое представление ушло вперёд…
    expect(account.version).toBe(3);
    expect(account.fills()).toHaveLength(1);
    expect(account.getOrder(open.id)?.order.status).toBe('PARTIALLY_FILLED');

    // …а снимок описывает версию 2 целиком.
    expect(snapshot.version).toBe(2);
    expect(snapshot.portfolio).toBe(portfolioBefore);
    expect(snapshot.portfolio.balance.reserved().value().toString()).toBe('650');
    expect(snapshot.fills).toEqual([]);
    expect(snapshot.orders.map((record) => record.order.status)).toEqual(['OPEN']);
    expect(snapshot.lastMutationAt.toNumber()).toBe(2_000);
  });

  it('снимок заморожен: его массивы нельзя изменить по ошибке', async () => {
    const { bus, view, events } = buildRuntime();
    const accountId = walletAccount();
    events.observeAt(1_000);
    await publishOk(bus, events.initialized({ accountId, portfolio: portfolio({ accountId }) }));
    const account = view.getAccount(VENUE, accountId);
    if (account === undefined) throw new Error('account is not initialized');

    const snapshot = captureAccountSnapshot(account);

    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.orders)).toBe(true);
    expect(Object.isFrozen(snapshot.fills)).toBe(true);
    expect(snapshot.orders).not.toBe(account.orders());
  });
});
