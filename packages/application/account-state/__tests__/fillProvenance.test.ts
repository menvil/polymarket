/**
 * Провенанс исполнения: позиция до применения и версия применения в записи.
 *
 * @remarks
 * Без позиции до исполнения откат SELL не восстановит закрытые лоты: из
 * позиции ПОСЛЕ продажи полностью закрытых лотов уже не видно. Без версии
 * применения несколько откатов не упорядочить: индекс в массиве снимка
 * контрактом не является. Оба значения записываются из собственного
 * состояния аккаунта при принятии `TRADING_ACCOUNT_FILL_APPLIED`.
 */
import { describe, expect, it } from '@jest/globals';
import { assetIdToInstrumentId, type InstrumentId } from '@polymarket/ids';
import {
  DOWN_TOKEN,
  UP_TOKEN,
  fill as makeFill,
  portfolio,
  position,
  walletAccount,
} from './helpers/fixtures.js';
import { buildRuntime, publishOk } from './helpers/runtime.js';
import { accountOf } from './helpers/reconciliation.js';

function instrumentOf(asset: typeof UP_TOKEN): InstrumentId {
  const instrumentId = assetIdToInstrumentId(asset);
  if (instrumentId === undefined) throw new Error('fixture failed: asset without instrument');
  return instrumentId;
}

describe('FILL_APPLIED записывает позицию до исполнения', () => {
  it('позиция была → в записи тот же объект позиции, что лежал в портфеле до события', async () => {
    const { bus, view, events } = buildRuntime();
    const accountId = walletAccount();
    const held = position(instrumentOf(UP_TOKEN), { quantity: 40, accountId });
    const initial = portfolio({ accountId, position: held });
    events.observeAt(1_000);
    await publishOk(bus, events.initialized({ accountId, portfolio: initial }));

    const buy = makeFill({ id: 'fill-up', accountId, tokenId: UP_TOKEN, size: 10 });
    events.observeAt(2_000);
    await publishOk(bus, events.fillApplied({ fill: buy, portfolio: portfolio({ accountId, available: 9_000 }) }));

    expect(accountOf(view, accountId).getFill(buy.id)?.positionBefore).toBe(held);
  });

  it('позиции не было → провенанс пуст: позицию открыло само исполнение', async () => {
    const { bus, view, events } = buildRuntime();
    const accountId = walletAccount();
    events.observeAt(1_000);
    await publishOk(bus, events.initialized({ accountId, portfolio: portfolio({ accountId }) }));

    const buy = makeFill({ id: 'fill-down', accountId, tokenId: DOWN_TOKEN, size: 10 });
    events.observeAt(2_000);
    await publishOk(bus, events.fillApplied({ fill: buy, portfolio: portfolio({ accountId, available: 9_000 }) }));

    const record = accountOf(view, accountId).getFill(buy.id);
    expect(record?.status).toBe('APPLIED');
    expect(record?.positionBefore).toBeUndefined();
  });

  it('подтверждение переносит провенанс как есть', async () => {
    const { bus, view, events } = buildRuntime();
    const accountId = walletAccount();
    const held = position(instrumentOf(UP_TOKEN), { quantity: 40, accountId });
    events.observeAt(1_000);
    await publishOk(bus, events.initialized({ accountId, portfolio: portfolio({ accountId, position: held }) }));
    const buy = makeFill({ id: 'fill-up', accountId, tokenId: UP_TOKEN, size: 10 });
    events.observeAt(2_000);
    await publishOk(bus, events.fillApplied({ fill: buy, portfolio: portfolio({ accountId, available: 9_000 }) }));

    events.observeAt(3_000);
    await publishOk(bus, events.fillConfirmed({ fill: buy }));

    const record = accountOf(view, accountId).getFill(buy.id);
    expect(record?.status).toBe('CONFIRMED');
    expect(record?.positionBefore).toBe(held);
  });
});

describe('запись хранит версию аккаунта, на которой исполнение применено', () => {
  it('каждое FILL_APPLIED — следующая версия; venue-ось, подтверждение и откат её не меняют', async () => {
    const { bus, view, events } = buildRuntime();
    const accountId = walletAccount();
    events.observeAt(1_000);
    await publishOk(bus, events.initialized({ accountId, portfolio: portfolio({ accountId }) }));

    const first = makeFill({ id: 'fill-1', accountId, tokenId: UP_TOKEN, size: 10 });
    const second = makeFill({ id: 'fill-2', accountId, tokenId: UP_TOKEN, size: 5 });
    events.observeAt(2_000);
    await publishOk(bus, events.fillApplied({ fill: first, portfolio: portfolio({ accountId, available: 9_000 }) }));
    const afterFirst = accountOf(view, accountId).version;
    events.observeAt(3_000);
    await publishOk(bus, events.fillApplied({ fill: second, portfolio: portfolio({ accountId, available: 8_000 }) }));
    const afterSecond = accountOf(view, accountId).version;

    expect(accountOf(view, accountId).getFill(first.id)?.appliedVersion).toBe(afterFirst);
    expect(accountOf(view, accountId).getFill(second.id)?.appliedVersion).toBe(afterSecond);
    expect(afterSecond).toBe(afterFirst + 1);

    events.observeAt(4_000);
    await publishOk(bus, events.fillVenueStatus({ fill: first, venueStatus: 'MINED' }));
    events.observeAt(5_000);
    await publishOk(bus, events.fillConfirmed({ fill: first }));
    events.observeAt(6_000);
    await publishOk(bus, events.fillReverted({ fill: second, portfolio: portfolio({ accountId, available: 9_000 }), reason: 'test' }));

    const account = accountOf(view, accountId);
    expect(account.getFill(first.id)?.venueStatus).toBe('MINED');
    expect(account.getFill(first.id)?.status).toBe('CONFIRMED');
    expect(account.getFill(first.id)?.appliedVersion).toBe(afterFirst);
    expect(account.getFill(second.id)?.status).toBe('REVERTED');
    expect(account.getFill(second.id)?.appliedVersion).toBe(afterSecond);
    expect(account.version).toBe(afterSecond + 3);
  });

  it('коррекция сохраняет версию применения: APPLIED → CONFIRMED и APPLIED → REVERTED', async () => {
    const { bus, view, events } = buildRuntime();
    const accountId = walletAccount();
    events.observeAt(1_000);
    await publishOk(bus, events.initialized({ accountId, portfolio: portfolio({ accountId }) }));

    const kept = makeFill({ id: 'fill-kept', accountId, tokenId: UP_TOKEN, size: 10 });
    const failed = makeFill({ id: 'fill-failed', accountId, tokenId: DOWN_TOKEN, size: 5 });
    events.observeAt(2_000);
    await publishOk(bus, events.fillApplied({ fill: kept, portfolio: portfolio({ accountId, available: 9_000 }) }));
    const keptVersion = accountOf(view, accountId).version;
    events.observeAt(3_000);
    await publishOk(bus, events.fillApplied({ fill: failed, portfolio: portfolio({ accountId, available: 8_000 }) }));
    const failedVersion = accountOf(view, accountId).version;

    events.observeAt(4_000);
    await publishOk(
      bus,
      events.reconciled({
        accountId,
        expectedAccountVersion: failedVersion,
        portfolio: portfolio({ accountId, available: 9_000 }),
        fills: [kept],
        revertedFills: [{ fill: failed, reason: 'venue reported the trade FAILED' }],
      }),
    );

    const account = accountOf(view, accountId);
    expect(account.version).toBe(failedVersion + 1);
    expect(account.getFill(kept.id)?.status).toBe('CONFIRMED');
    expect(account.getFill(kept.id)?.appliedVersion).toBe(keptVersion);
    expect(account.getFill(failed.id)?.status).toBe('REVERTED');
    expect(account.getFill(failed.id)?.appliedVersion).toBe(failedVersion);
  });

  it('исполнение, впервые принятое коррекцией, получает версию этой коррекции', async () => {
    const { bus, view, events } = buildRuntime();
    const accountId = walletAccount();
    events.observeAt(1_000);
    await publishOk(bus, events.initialized({ accountId, portfolio: portfolio({ accountId }) }));
    const before = accountOf(view, accountId).version;

    const missed = makeFill({ id: 'fill-missed', accountId, tokenId: UP_TOKEN, size: 10 });
    events.observeAt(2_000);
    await publishOk(
      bus,
      events.reconciled({ accountId, expectedAccountVersion: before, portfolio: portfolio({ accountId, available: 9_000 }), fills: [missed] }),
    );

    const account = accountOf(view, accountId);
    expect(account.version).toBe(before + 1);
    expect(account.getFill(missed.id)?.appliedVersion).toBe(before + 1);
  });
});
