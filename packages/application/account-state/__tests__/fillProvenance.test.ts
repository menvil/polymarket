/**
 * FIFO-провенанс исполнения: позиция до применения в записи.
 *
 * @remarks
 * Без неё откат SELL не восстановит закрытые лоты: из позиции ПОСЛЕ продажи
 * полностью закрытых лотов уже не видно. Записывается из собственного
 * портфеля аккаунта при принятии `TRADING_ACCOUNT_FILL_APPLIED`.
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
