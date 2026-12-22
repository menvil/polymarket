/**
 * Authoritative-граница в приватном состоянии: живые события после коррекции,
 * принявшей величину площадки.
 *
 * @remarks
 * Портфель события считает producer, и посчитать его он мог ДО коррекции.
 * Поэтому каждый тест здесь нарочно приносит внешне исправный портфель:
 * отвергать его обязано состояние — по своей границе, а не по чужому слову.
 */
import { beforeEach, describe, expect, it } from '@jest/globals';
import type { Fill } from '@polymarket/fill';
import { asPositionId, type AccountId } from '@polymarket/ids';
import type { Portfolio } from '@polymarket/portfolio';
import {
  AccountFillPrecedesBaselineError,
  AccountPortfolioBaselineMismatchError,
  type AccountRuntimeStateView,
} from '../src/index.js';
import { UP_TOKEN, VENUE, fill as makeFill, money, must, order, portfolio, qty, ts, walletAccount } from './helpers/fixtures.js';
import { buildRuntime, publishErr, publishOk, type AccountRuntime } from './helpers/runtime.js';

const T0 = 1_700_000_000_000;
const UP = '100000000000000000000000000000000000000000000001' as never;
const POSITION = asPositionId('position-1')!;

/** Применяет сделку к портфелю обычным доменным путём. */
function trade(target: Portfolio, executed: Fill): Portfolio {
  if (executed.side === 'SELL') {
    return must(must(target.reserveTokens(UP, executed.size)).applyFill(executed, { positionId: POSITION }));
  }
  const notional = money(executed.getNotional().amount().value().toNumber());
  return must(must(target.reserveForOrder(notional)).applyFill(executed, { positionId: POSITION, reservedNotional: notional }));
}

/** Принимает количество UP на `seconds` секунде. */
const adoptUp = (target: Portfolio, quantity: number, seconds: number): Portfolio =>
  must(target.adoptInstrumentQuantity({ asset: UP_TOKEN, quantity: qty(quantity), observedAt: ts(T0 + seconds * 1000), positionId: POSITION }));

describe('AccountHotState: authoritative-граница', () => {
  let runtime: AccountRuntime;
  let accountId: AccountId;
  let bought: Fill;

  const account = (): AccountRuntimeStateView => runtime.view.getAccount(VENUE, accountId)!;
  const upFill = (id: string, side: 'BUY' | 'SELL', size: number, seconds: number): Fill =>
    makeFill({ id, orderId: `order-${id}`, accountId, side, size, price: 0.5, timestampMs: T0 + seconds * 1000 });
  /** Публикует коррекцию, принявшую количество UP. */
  const adopt = async (quantity: number, seconds: number): Promise<void> => {
    await publishOk(
      runtime.bus,
      runtime.events.reconciled({ accountId, expectedAccountVersion: account().version, portfolio: adoptUp(account().portfolio, quantity, seconds) }),
    );
  };

  beforeEach(async () => {
    runtime = buildRuntime();
    accountId = walletAccount();
    const { bus, events } = runtime;
    events.observeAt(T0);
    await publishOk(bus, events.initialized({ accountId, portfolio: portfolio({ accountId, available: 100 }) }));
    bought = upFill('a', 'BUY', 8, 0);
    await publishOk(bus, events.fillApplied({ fill: bought, portfolio: trade(account().portfolio, bought) }));
  });

  it('коррекция сдвигает границу одной мутацией', async () => {
    const before = account().version;
    await adopt(10, 60);

    expect(account().version).toBe(before + 1);
    expect(account().portfolio.baseline.instruments.get(UP)?.observedAt.equals(ts(T0 + 60_000))).toBe(true);
    expect(account().getPosition(UP)?.unattributedQuantity.value().toString()).toBe('2');
  });

  it('опоздавшая покупка: событие отвергнуто целиком, количество не 12, обработанной она не считается', async () => {
    const stale = account().portfolio;
    await adopt(10, 60);
    const version = account().version;
    const late = upFill('late', 'BUY', 2, 30);

    const { bus, events } = runtime;
    const error = await publishErr(bus, events.fillApplied({ fill: late, portfolio: trade(stale, late) }));

    expect(error).toBeInstanceOf(AccountFillPrecedesBaselineError);
    expect(error).toMatchObject({ action: 'APPLY', boundary: 'INSTRUMENT', fillId: late.id });
    expect(account().getFill(late.id)).toBeUndefined();
    expect(account().getPosition(UP)?.quantity.value().toString()).toBe('10');
    expect(account().version).toBe(version);
  });

  it('повтор доставки уже учтённого исполнения остаётся no-op, а не ошибкой', async () => {
    const stale = account().portfolio;
    await adopt(10, 60);
    const version = account().version;

    await publishOk(runtime.bus, runtime.events.fillApplied({ fill: bought, portfolio: stale }));
    expect(account().version).toBe(version);
  });

  it('новая покупка на портфеле ДО коррекции отвергнута: иначе она отменила бы коррекцию', async () => {
    const stale = account().portfolio;
    await adopt(10, 60);
    const next = upFill('next', 'BUY', 2, 61);
    const { bus, events } = runtime;

    const error = await publishErr(bus, events.fillApplied({ fill: next, portfolio: trade(stale, next) }));
    expect(error).toBeInstanceOf(AccountPortfolioBaselineMismatchError);
    expect(error).toMatchObject({ direction: 'REGRESSED', subject: String(UP) });

    await publishOk(bus, events.fillApplied({ fill: next, portfolio: trade(account().portfolio, next) }));
    expect(account().getPosition(UP)?.quantity.value().toString()).toBe('12');
  });

  it('заявка с портфелем до коррекции отвергнута по той же причине', async () => {
    const stale = account().portfolio;
    await adopt(10, 60);
    const error = await publishErr(
      runtime.bus,
      runtime.events.orderCommitted({ accountId, order: order({ accountId }), portfolio: stale }),
    );
    expect(error).toBeInstanceOf(AccountPortfolioBaselineMismatchError);
    expect(account().orders()).toHaveLength(0);
  });

  it('живое событие само границу не двигает', async () => {
    const next = upFill('next', 'BUY', 2, 61);
    const moved = adoptUp(trade(account().portfolio, next), 50, 90);
    const error = await publishErr(runtime.bus, runtime.events.fillApplied({ fill: next, portfolio: moved }));
    expect(error).toMatchObject({ direction: 'ADVANCED' });
  });

  it('откат исполнения раньше границы не возвращает прежнюю позицию', async () => {
    const clean = portfolio({ accountId, available: 100 });
    await adopt(5, 60);
    const version = account().version;

    const error = await publishErr(runtime.bus, runtime.events.fillReverted({ fill: bought, portfolio: clean }));
    expect(error).toBeInstanceOf(AccountFillPrecedesBaselineError);
    expect(error).toMatchObject({ action: 'REVERT' });
    expect(account().getFill(bought.id)?.status).toBe('APPLIED');
    expect(account().getPosition(UP)?.quantity.value().toString()).toBe('5');
    expect(account().version).toBe(version);
  });

  it('исполнение после границы откатывается как обычно', async () => {
    await adopt(10, 60);
    const before = account().portfolio;
    const sold = upFill('s', 'SELL', 3, 61);
    const { bus, events } = runtime;
    await publishOk(bus, events.fillApplied({ fill: sold, portfolio: trade(before, sold) }));
    await publishOk(bus, events.fillReverted({ fill: sold, portfolio: must(account().portfolio.revertFill(sold, before.getPosition(UP))) }));

    expect(account().getPosition(UP)?.quantity.value().toString()).toBe('10');
    expect(account().getFill(sold.id)?.status).toBe('REVERTED');
  });

  it('коррекция не вправе потерять границу, даже с верной версией', async () => {
    const stale = account().portfolio;
    await adopt(10, 60);
    const error = await publishErr(
      runtime.bus,
      runtime.events.reconciled({ accountId, expectedAccountVersion: account().version, portfolio: stale }),
    );
    expect(error).toMatchObject({ direction: 'REGRESSED' });
    expect(account().getPosition(UP)?.quantity.value().toString()).toBe('10');
  });

  it('CAS проверяется раньше границы: устаревший снимок — гонка, а не диагноз', async () => {
    const stale = account();
    const version = stale.version;
    const snapshot = stale.portfolio;
    await adopt(10, 60);
    const error = await publishErr(
      runtime.bus,
      runtime.events.reconciled({ accountId, expectedAccountVersion: version, portfolio: snapshot }),
    );
    expect(error).not.toBeInstanceOf(AccountPortfolioBaselineMismatchError);
    expect((error as Error).constructor.name).toBe('AccountReconciliationVersionConflictError');
  });
});
