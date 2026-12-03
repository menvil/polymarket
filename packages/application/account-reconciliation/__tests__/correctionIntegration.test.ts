/**
 * Сквозная коррекция: пропущенное приватное событие → факты площадки →
 * matcher → план → canonical-событие → существующий проектор → состояние.
 *
 * @remarks
 * Новой оркестрации здесь нет и не должно быть: тест сам делает то, что
 * сделает будущий проход сверки, — снимок, план, `publishConfirmed`. Шина,
 * проектор и `AccountHotState` — настоящие, те же, что у живого контура.
 *
 * ```text
 * AccountHotState (init, ORDER_COMMITTED)
 *         ↓  FILL_APPLIED по f1 потерян
 * AuthoritativeAccountState (collateral 88, UP 20, o1 исполнена, f1 CONFIRMED)
 *         ↓  matchAccountState → planAccountCorrection
 * TRADING_ACCOUNT_RECONCILED
 *         ↓  AccountStateProjector (CAS + один commit)
 * AccountHotState исправлен → повторный matcher: расхождений нет
 * ```
 */
import { describe, expect, it } from '@jest/globals';
import type { TradingAccountReconciledEvent } from '@polymarket/application-events';
import { AccountReconciliationVersionConflictError, captureAccountSnapshot } from '@polymarket/account-state';
import { CriticalHandlerError } from '@polymarket/errors/event-bus';
import type { AccountId } from '@polymarket/ids';
import type { Order } from '@polymarket/order';
import { samePositionState } from '@polymarket/position';
import {
  matchAccountState,
  planAccountCorrection,
  type AccountCorrection,
  type AccountStateMatchInput,
  type AuthoritativeAccountState,
} from '../src/index.js';
import { SECOND_WALLET, portfolio as usdcPortfolio, walletAccount } from './helpers/fixtures.js';
import {
  ACCOUNT,
  DOWN,
  UP,
  VENUE,
  fill,
  instrumentOf,
  localOrder,
  venue,
  venueFill,
  venueOrder,
  SCOPE,
} from './helpers/matcherFixtures.js';
import { afterFill, cash, history, reserved } from './helpers/planFixtures.js';
import { buildRuntime, type ReconciliationRuntime } from './helpers/runtime.js';

const O1 = { id: 'o1', price: '0.6', size: '20' } as const;
const F1 = fill({ id: 'f1', orderId: 'o1' });

/** Площадка после пропущенного исполнения f1: o1 исполнена целиком. */
const VENUE_AFTER_F1: AuthoritativeAccountState = venue({
  collateral: '88',
  balances: [[UP, '20'], [DOWN, '0']],
  fills: [venueFill(F1, 'CONFIRMED')],
});

/** Ответ getOrderState по o1, которой нет среди открытых. */
const O1_FILLED = venueOrder({ ...O1, filled: '20', status: 'FILLED' });

/**
 * Аккаунт с живой заявкой o1 и резервом под неё; исполнение f1 до рантайма
 * не дошло.
 */
async function accountWithMissedFill(): Promise<ReconciliationRuntime & { readonly o1: Order }> {
  const runtime = buildRuntime();
  await runtime.initializeAccount(ACCOUNT, cash('100'));
  const o1 = localOrder(O1);
  await runtime.commitOrder(ACCOUNT, o1, reserved(cash('100'), '12'));
  // FILL_APPLIED(f1) потерян: приватный WS переподключался.
  return { ...runtime, o1 };
}

/** Вход планирования из ТЕКУЩЕГО состояния аккаунта. */
function inputFrom(
  runtime: ReconciliationRuntime,
  venueState: AuthoritativeAccountState,
  overrides: Partial<AccountStateMatchInput> = {},
): AccountStateMatchInput {
  const account = runtime.view.getAccount(VENUE, ACCOUNT);
  if (account === undefined) throw new Error('fixture failed: account is not initialized');
  return { local: captureAccountSnapshot(account), venue: venueState, scope: SCOPE, collateralDecimals: 6, ...overrides };
}

/** Коррекция плана; план обязан быть `CORRECTION`. */
function correctionFor(value: AccountStateMatchInput): AccountCorrection {
  const plan = planAccountCorrection(value);
  if (!plan.ok) throw plan.error;
  if (plan.value.kind !== 'CORRECTION') throw new Error(`expected CORRECTION, got ${plan.value.kind}`);
  return plan.value.correction;
}

/** Публикует коррекцию так, как это сделает проход сверки. */
async function publish(runtime: ReconciliationRuntime, correction: AccountCorrection) {
  const event: TradingAccountReconciledEvent = {
    type: 'TRADING_ACCOUNT_RECONCILED',
    payload: correction,
    metadata: runtime.metadata.nextRoot(),
  };
  return runtime.bus.publishConfirmed(event);
}

/** Исходная ошибка состояния из отказа critical-подписки. */
function stateError(error: unknown): unknown {
  return error instanceof CriticalHandlerError ? error.context?.['originalError'] : error;
}

/** Всё наблюдаемое состояние аккаунта. */
function observe(runtime: ReconciliationRuntime, accountId: AccountId = ACCOUNT) {
  const account = runtime.view.getAccount(VENUE, accountId);
  if (account === undefined) throw new Error('fixture failed: account is not initialized');
  return {
    version: account.version,
    globalVersion: runtime.view.getVersion(),
    lastMutationAtMs: account.lastMutationAt.toNumber(),
    portfolio: account.portfolio,
    orders: account.orders().map((record) => record.order),
    fills: account.fills().map((record) => record),
  };
}

describe('сквозная коррекция пропущенного приватного события', () => {
  it('пропущенный FILL_APPLIED → план → проектор → состояние совпадает с площадкой, повторный matcher чист', async () => {
    const runtime = await accountWithMissedFill();
    expect(observe(runtime).version).toBe(2);

    // Первый проход: o1 нет среди открытых — сначала нужен getOrderState.
    const blind = planAccountCorrection(inputFrom(runtime, VENUE_AFTER_F1));
    if (!blind.ok) throw blind.error;
    expect(blind.value.kind).toBe('DEFERRED');
    expect(blind.value.comparison.ordersToLookUp.map(String)).toEqual(['o1']);

    // Ответ getOrderState — и план становится коррекцией.
    const correction = correctionFor(inputFrom(runtime, VENUE_AFTER_F1, { resolvedOrders: [O1_FILLED] }));
    const published = await publish(runtime, correction);
    expect(published.ok).toBe(true);

    const account = runtime.view.getAccount(VENUE, ACCOUNT);
    expect(account?.version).toBe(3);
    expect(account?.portfolio.balance.available().value().toString()).toBe('88');
    expect(account?.portfolio.balance.reserved().value().toString()).toBe('0');
    expect(account?.getPosition(instrumentOf(UP))?.quantity.value().toString()).toBe('20');
    expect(account?.getOrder(runtime.o1.id)?.order.status).toBe('FILLED');
    const record = account?.getFill(F1.id);
    expect(record?.status).toBe('CONFIRMED');
    expect(record?.fill).toBe(F1);

    // Повторная сверка того же состояния площадки: расхождений нет.
    const again = inputFrom(runtime, VENUE_AFTER_F1);
    const comparison = matchAccountState(again);
    expect(comparison.ok && comparison.value.matches).toBe(true);
    const repeat = planAccountCorrection(again);
    expect(repeat.ok && repeat.value.kind).toBe('NO_OP');
  });

  it('FAILED после живого FILL_APPLIED SELL: провенанс записан состоянием, план восстанавливает FIFO-лоты, повторный matcher чист', async () => {
    const runtime = buildRuntime();
    const b1 = fill({ id: 'b1', price: '0.4', size: '10', fee: '0.1', at: 1_700_000_050_000 });
    const b2 = fill({ id: 'b2', price: '0.6', size: '10', at: 1_700_000_060_000 });
    const holding = history(cash('100'), [
      { fill: b1, status: 'CONFIRMED' },
      { fill: b2, status: 'CONFIRMED' },
    ]).portfolio;
    await runtime.initializeAccount(ACCOUNT, holding);
    const positionBefore = holding.getPosition(instrumentOf(UP));

    // Живой контур применил продажу; площадка потом сообщила FAILED.
    const s1 = fill({ id: 's1', orderId: 'manual-sell', side: 'SELL', price: '0.7', size: '15', fee: '0.2', at: 1_700_000_080_000 });
    await runtime.publishLive({
      type: 'TRADING_ACCOUNT_FILL_APPLIED',
      payload: { fill: s1, portfolio: afterFill(holding, s1) },
      metadata: runtime.metadata.nextRoot(),
    });
    expect(runtime.view.getAccount(VENUE, ACCOUNT)?.getFill(s1.id)?.positionBefore).toBe(positionBefore);

    const venueState = venue({ collateral: '89.9', balances: [[UP, '20'], [DOWN, '0']], fills: [venueFill(s1, 'FAILED')] });
    const correction = correctionFor(inputFrom(runtime, venueState));
    expect((await publish(runtime, correction)).ok).toBe(true);

    const account = runtime.view.getAccount(VENUE, ACCOUNT);
    expect(account?.getFill(s1.id)?.status).toBe('REVERTED');
    expect(account?.getFill(s1.id)?.revertReason).toBe('venue reported the trade FAILED');
    expect(account?.portfolio.balance.available().value().toString()).toBe('89.9');
    const restored = account?.getPosition(instrumentOf(UP));
    expect(restored !== undefined && positionBefore !== undefined && samePositionState(restored, positionBefore)).toBe(true);

    const again = matchAccountState(inputFrom(runtime, venueState));
    expect(again.ok && again.value.matches).toBe(true);
  });

  it('29. успешная коррекция — ровно одна мутация: версия аккаунта и глобальная +1', async () => {
    const runtime = await accountWithMissedFill();
    const before = observe(runtime);

    const published = await publish(runtime, correctionFor(inputFrom(runtime, VENUE_AFTER_F1, { resolvedOrders: [O1_FILLED] })));

    expect(published.ok).toBe(true);
    const after = observe(runtime);
    expect(after.version).toBe(before.version + 1);
    expect(after.globalVersion).toBe(before.globalVersion + 1);
  });

  it('30. повторная публикация той же коррекции не меняет ничего: CAS — версия уже другая', async () => {
    const runtime = await accountWithMissedFill();
    const correction = correctionFor(inputFrom(runtime, VENUE_AFTER_F1, { resolvedOrders: [O1_FILLED] }));
    expect((await publish(runtime, correction)).ok).toBe(true);
    const corrected = observe(runtime);

    const repeated = await publish(runtime, correction);

    expect(repeated.ok).toBe(false);
    if (!repeated.ok) expect(stateError(repeated.error)).toBeInstanceOf(AccountReconciliationVersionConflictError);
    expect(observe(runtime)).toEqual(corrected);
  });

  it('28. CAS-конфликт: живое событие после снимка → коррекция отвергнута целиком, ноль изменений от неё', async () => {
    const runtime = await accountWithMissedFill();
    const correction = correctionFor(inputFrom(runtime, VENUE_AFTER_F1, { resolvedOrders: [O1_FILLED] }));

    // Живой контур успел изменить аккаунт после снимка.
    const o2 = localOrder({ id: 'o2', price: '0.5', size: '10' });
    await runtime.commitOrder(ACCOUNT, o2, reserved(cash('100'), '17'));
    const afterLive = observe(runtime);

    const published = await publish(runtime, correction);

    expect(published.ok).toBe(false);
    if (!published.ok) expect(stateError(published.error)).toBeInstanceOf(AccountReconciliationVersionConflictError);
    expect(observe(runtime)).toEqual(afterLive);
    expect(runtime.view.getAccount(VENUE, ACCOUNT)?.getFill(F1.id)).toBeUndefined();
  });

  it('27. ошибка в одном изменении коррекции → нет ни портфеля, ни заявок, ни исполнений, ни версии', async () => {
    const runtime = await accountWithMissedFill();
    const correction = correctionFor(inputFrom(runtime, VENUE_AFTER_F1, { resolvedOrders: [O1_FILLED] }));
    const before = observe(runtime);

    // Та же коррекция плюс откат исполнения, которого локально нет.
    const published = await publish(runtime, {
      ...correction,
      revertedFills: [{ fill: fill({ id: 'f-unknown' }), reason: 'venue reported the trade FAILED' }],
    });

    expect(published.ok).toBe(false);
    expect(observe(runtime)).toEqual(before);
  });

  it('33. коррекция одного аккаунта не трогает другой; исполнение чужого аккаунта — отказ входа', async () => {
    const runtime = await accountWithMissedFill();
    const other = walletAccount(SECOND_WALLET);
    await runtime.initializeAccount(other, usdcPortfolio({ accountId: other }));
    const otherBefore = observe(runtime, other);

    expect((await publish(runtime, correctionFor(inputFrom(runtime, VENUE_AFTER_F1, { resolvedOrders: [O1_FILLED] })))).ok).toBe(true);

    const otherAfter = observe(runtime, other);
    expect(otherAfter.version).toBe(otherBefore.version);
    expect(otherAfter.portfolio).toBe(otherBefore.portfolio);
    expect(otherAfter.lastMutationAtMs).toBe(otherBefore.lastMutationAtMs);

    const foreign = planAccountCorrection(
      inputFrom(runtime, venue({ collateral: '88', fills: [venueFill(fill({ id: 'f-foreign' }), 'CONFIRMED')] }), {
        local: { ...inputFrom(runtime, VENUE_AFTER_F1).local, accountId: other },
      }),
    );
    expect(foreign.ok).toBe(false);
    if (!foreign.ok) expect(foreign.error.reason).toBe('FILL_ACCOUNT_MISMATCH');
  });
});
