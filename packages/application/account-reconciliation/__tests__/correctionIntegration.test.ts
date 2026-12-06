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
import { asPositionId, type AccountId, type PositionId } from '@polymarket/ids';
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
  money,
  venue,
  venueFill,
  venueOpenOrder,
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

  it('внешняя заявка и её сделка MATCHED → CONFIRMED за два прохода: прогресс заявки 5, сделка в портфеле ровно один раз', async () => {
    const runtime = buildRuntime();
    await runtime.initializeAccount(ACCOUNT, cash('100'));
    const f = fill({ id: 'f', orderId: 'x', price: '0.6', size: '5' });
    const open = venueOpenOrder({ id: 'x', price: '0.6', size: '20', filled: '5' });

    // Проход 1: сделка в полёте — заявка импортирована с прогрессом площадки,
    // деньги и позиция ждут.
    const matched = venue({ collateral: '97', balances: [[UP, '5'], [DOWN, '0']], openOrders: [open], fills: [venueFill(f, 'MATCHED')] });
    const first = planAccountCorrection(inputFrom(runtime, matched));
    if (!first.ok) throw first.error;
    expect(first.value.kind).toBe('CORRECTION');
    expect(first.value.deferred.every((item) => item.reason === 'NOT_CONFIRMED')).toBe(true);
    if (first.value.kind === 'CORRECTION') expect((await publish(runtime, first.value.correction)).ok).toBe(true);
    expect(observe(runtime).orders.map((order) => [String(order.id), order.filledSize.value().toString()])).toEqual([['x', '5']]);

    // Проход 2: сделка CONFIRMED — её 5 уже в прогрессе заявки.
    const confirmed = venue({ collateral: '97', balances: [[UP, '5'], [DOWN, '0']], openOrders: [open], fills: [venueFill(f, 'CONFIRMED')] });
    expect((await publish(runtime, correctionFor(inputFrom(runtime, confirmed)))).ok).toBe(true);

    const account = runtime.view.getAccount(VENUE, ACCOUNT);
    const x = account?.getOrder(open.orderId)?.order;
    expect([x?.status, x?.filledSize.value().toString(), x?.fillIds.map(String)]).toEqual(['PARTIALLY_FILLED', '5', ['f']]);
    expect(account?.getFill(f.id)?.status).toBe('CONFIRMED');
    expect(account?.portfolio.balance.available().value().toString()).toBe('88');
    expect(account?.portfolio.balance.reserved().value().toString()).toBe('9');
    expect(account?.getPosition(instrumentOf(UP))?.quantity.value().toString()).toBe('5');

    // Проход 3: расхождений нет.
    const again = inputFrom(runtime, confirmed);
    const comparison = matchAccountState(again);
    expect(comparison.ok && comparison.value.matches).toBe(true);
    const repeat = planAccountCorrection(again);
    expect(repeat.ok && repeat.value.kind).toBe('NO_OP');
  });

  it('FAILED исполнения живой заявки, площадка вернула её прогресс к 0: деньги, заявка и резерв откатываются одной коррекцией', async () => {
    const runtime = buildRuntime();
    await runtime.initializeAccount(ACCOUNT, cash('100'));
    const o = localOrder({ id: 'o', price: '0.6', size: '20' });
    const withReserve = reserved(cash('100'), '12');
    await runtime.commitOrder(ACCOUNT, o, withReserve);

    // Живой контур: f потребил 3 из резерва заявки.
    const f = fill({ id: 'f', orderId: 'o', price: '0.6', size: '5' });
    const filled = o.applyFill({ id: f.id, orderId: f.orderId, asset: f.tokenId, side: f.side, size: f.size, price: f.price });
    if (!filled.ok) throw filled.error;
    const after = withReserve.applyFill(f, { positionId: asPositionId('position-o') as PositionId, reservedNotional: money('3') });
    if (!after.ok) throw after.error;
    await runtime.publishLive({
      type: 'TRADING_ACCOUNT_FILL_APPLIED',
      payload: { fill: f, portfolio: after.value, order: filled.value },
      metadata: runtime.metadata.nextRoot(),
    });
    expect(observe(runtime).portfolio.balance.available().value().toString()).toBe('88');
    expect(observe(runtime).portfolio.balance.reserved().value().toString()).toBe('9');

    const failed = venue({
      collateral: '100',
      balances: [[UP, '0'], [DOWN, '0']],
      openOrders: [venueOpenOrder({ id: 'o', price: '0.6', size: '20', filled: '0' })],
      fills: [venueFill(f, 'FAILED')],
    });
    expect((await publish(runtime, correctionFor(inputFrom(runtime, failed)))).ok).toBe(true);

    const account = runtime.view.getAccount(VENUE, ACCOUNT);
    const order = account?.getOrder(o.id)?.order;
    expect([order?.status, order?.filledSize.value().toString(), order?.fillIds.map(String)]).toEqual(['OPEN', '0', []]);
    expect(account?.getFill(f.id)?.status).toBe('REVERTED');
    expect(account?.portfolio.balance.available().value().toString()).toBe('88');
    expect(account?.portfolio.balance.reserved().value().toString()).toBe('12');
    expect(account?.getPosition(instrumentOf(UP))).toBeUndefined();

    const again = matchAccountState(inputFrom(runtime, failed));
    expect(again.ok && again.value.matches).toBe(true);
  });

  /** Один проход: план; коррекция публикуется. */
  async function pass(runtime: ReconciliationRuntime, state: AuthoritativeAccountState) {
    const plan = planAccountCorrection(inputFrom(runtime, state));
    if (!plan.ok) throw plan.error;
    if (plan.value.kind === 'CORRECTION') expect((await publish(runtime, plan.value.correction)).ok).toBe(true);
    return plan.value;
  }

  /** Заявка аккаунта строкой: статус, прогресс, fillIds. */
  function orderOf(runtime: ReconciliationRuntime, id: string): [string, string, string[]] | undefined {
    const order = observe(runtime).orders.find((item) => String(item.id) === id);
    return order === undefined ? undefined : [order.status, order.filledSize.value().toString(), order.fillIds.map(String)];
  }

  /** Деньги аккаунта строкой. */
  function cashOf(runtime: ReconciliationRuntime): [string, string] {
    const { portfolio } = observe(runtime);
    return [portfolio.balance.available().value().toString(), portfolio.balance.reserved().value().toString()];
  }

  /** Внешняя x (BUY 20 @ 0.6, площадка filled 5) импортирована, пока её f — MATCHED. */
  async function externalWithMatchedFill(): Promise<ReconciliationRuntime> {
    const runtime = buildRuntime();
    await runtime.initializeAccount(ACCOUNT, cash('100'));
    const f = fill({ id: 'f', orderId: 'x', price: '0.6', size: '5' });
    await pass(
      runtime,
      venue({
        collateral: '100',
        balances: [[UP, '0'], [DOWN, '0']],
        openOrders: [venueOpenOrder({ id: 'x', price: '0.6', size: '20', filled: '5' })],
        fills: [venueFill(f, 'MATCHED')],
      }),
    );
    expect(orderOf(runtime, 'x')).toEqual(['PARTIALLY_FILLED', '5', []]);
    expect(cashOf(runtime)).toEqual(['91', '9']);
    return runtime;
  }

  it('внешняя заявка: сделка, с которой её импортировали, FAILED и площадка сняла прогресс → заявка и резерв возвращаются', async () => {
    const runtime = await externalWithMatchedFill();
    const f = fill({ id: 'f', orderId: 'x', price: '0.6', size: '5' });
    const failed = venue({
      collateral: '100',
      balances: [[UP, '0'], [DOWN, '0']],
      openOrders: [venueOpenOrder({ id: 'x', price: '0.6', size: '20', filled: '0' })],
      fills: [venueFill(f, 'FAILED')],
    });

    expect((await pass(runtime, failed)).kind).toBe('CORRECTION');
    expect(orderOf(runtime, 'x')).toEqual(['OPEN', '0', []]);
    expect(cashOf(runtime)).toEqual(['88', '12']);
    const again = matchAccountState(inputFrom(runtime, failed));
    expect(again.ok && again.value.matches).toBe(true);
  });

  it('внешняя заявка: её сделка подтвердилась вместе с новой, площадка выросла до 15 → прогресс 15, обе сделки один раз', async () => {
    const runtime = await externalWithMatchedFill();
    const f = fill({ id: 'f', orderId: 'x', price: '0.6', size: '5' });
    const g = fill({ id: 'g', orderId: 'x', price: '0.6', size: '10' });
    const grown = venue({
      collateral: '91',
      balances: [[UP, '15'], [DOWN, '0']],
      openOrders: [venueOpenOrder({ id: 'x', price: '0.6', size: '20', filled: '15' })],
      fills: [venueFill(f, 'CONFIRMED'), venueFill(g, 'CONFIRMED')],
    });

    expect((await pass(runtime, grown)).kind).toBe('CORRECTION');
    expect(orderOf(runtime, 'x')).toEqual(['PARTIALLY_FILLED', '15', ['f', 'g']]);
    expect(cashOf(runtime)).toEqual(['88', '3']);
    expect(observe(runtime).portfolio.getPosition(instrumentOf(UP))?.quantity.value().toString()).toBe('15');
    expect((await pass(runtime, grown)).kind).toBe('NO_OP');
  });

  it('внешняя заявка: f подтверждена, g в полёте (площадка 10); затем g подтверждается или FAILED — оба исхода сходятся', async () => {
    const f = fill({ id: 'f', orderId: 'x', price: '0.6', size: '5' });
    const g = fill({ id: 'g', orderId: 'x', price: '0.6', size: '5' });
    const inFlight = venue({
      collateral: '97',
      balances: [[UP, '5'], [DOWN, '0']],
      openOrders: [venueOpenOrder({ id: 'x', price: '0.6', size: '20', filled: '10' })],
      fills: [venueFill(f, 'CONFIRMED'), venueFill(g, 'MATCHED')],
    });
    const settled = async () => {
      const runtime = await externalWithMatchedFill();
      await pass(runtime, inFlight);
      expect(orderOf(runtime, 'x')).toEqual(['PARTIALLY_FILLED', '10', ['f']]);
      expect(cashOf(runtime)).toEqual(['91', '6']);
      return runtime;
    };

    const confirmed = await settled();
    const both = venue({
      collateral: '94',
      balances: [[UP, '10'], [DOWN, '0']],
      openOrders: [venueOpenOrder({ id: 'x', price: '0.6', size: '20', filled: '10' })],
      fills: [venueFill(f, 'CONFIRMED'), venueFill(g, 'CONFIRMED')],
    });
    expect((await pass(confirmed, both)).kind).toBe('CORRECTION');
    expect(orderOf(confirmed, 'x')).toEqual(['PARTIALLY_FILLED', '10', ['f', 'g']]);
    expect(cashOf(confirmed)).toEqual(['88', '6']);
    expect((await pass(confirmed, both)).kind).toBe('NO_OP');

    const failed = await settled();
    const dropped = venue({
      collateral: '97',
      balances: [[UP, '5'], [DOWN, '0']],
      openOrders: [venueOpenOrder({ id: 'x', price: '0.6', size: '20', filled: '5' })],
      fills: [venueFill(f, 'CONFIRMED'), venueFill(g, 'FAILED')],
    });
    expect((await pass(failed, dropped)).kind).toBe('CORRECTION');
    expect(orderOf(failed, 'x')).toEqual(['PARTIALLY_FILLED', '5', ['f']]);
    expect(cashOf(failed)).toEqual(['88', '9']);
    const again = matchAccountState(inputFrom(failed, dropped));
    expect(again.ok && again.value.matches).toBe(true);
  });

  /** Живая o (BUY 20 @ 0.6) с исполнением f1 5, применённым живым контуром. */
  async function liveOrderWithFill(): Promise<ReconciliationRuntime> {
    const runtime = buildRuntime();
    await runtime.initializeAccount(ACCOUNT, cash('100'));
    const o = localOrder({ id: 'o', price: '0.6', size: '20' });
    const withReserve = reserved(cash('100'), '12');
    await runtime.commitOrder(ACCOUNT, o, withReserve);
    const f1 = fill({ id: 'f1', orderId: 'o', price: '0.6', size: '5' });
    const filled = o.applyFill({ id: f1.id, orderId: f1.orderId, asset: f1.tokenId, side: f1.side, size: f1.size, price: f1.price });
    if (!filled.ok) throw filled.error;
    const after = withReserve.applyFill(f1, { positionId: asPositionId('position-o') as PositionId, reservedNotional: money('3') });
    if (!after.ok) throw after.error;
    await runtime.publishLive({
      type: 'TRADING_ACCOUNT_FILL_APPLIED',
      payload: { fill: f1, portfolio: after.value, order: filled.value },
      metadata: runtime.metadata.nextRoot(),
    });
    expect(cashOf(runtime)).toEqual(['88', '9']);
    return runtime;
  }

  it('повтор сделки: f1 FAILED, f2 той же заявки в полёте → ждём; f2 подтверждена → f1 откатан, f2 импортирован, прогресс 5', async () => {
    const runtime = await liveOrderWithFill();
    const f1 = fill({ id: 'f1', orderId: 'o', price: '0.6', size: '5' });
    const f2 = fill({ id: 'f2', orderId: 'o', price: '0.6', size: '5' });
    const open = venueOpenOrder({ id: 'o', price: '0.6', size: '20', filled: '5' });

    const waiting = await pass(runtime, venue({ collateral: '100', balances: [[UP, '0'], [DOWN, '0']], openOrders: [open], fills: [venueFill(f1, 'FAILED'), venueFill(f2, 'MATCHED')] }));
    expect(waiting.kind).toBe('DEFERRED');
    expect(cashOf(runtime)).toEqual(['88', '9']);

    const retried = venue({ collateral: '97', balances: [[UP, '5'], [DOWN, '0']], openOrders: [open], fills: [venueFill(f1, 'FAILED'), venueFill(f2, 'CONFIRMED')] });
    expect((await pass(runtime, retried)).kind).toBe('CORRECTION');
    expect(orderOf(runtime, 'o')).toEqual(['PARTIALLY_FILLED', '5', ['f2']]);
    expect(cashOf(runtime)).toEqual(['88', '9']);
    expect(observe(runtime).fills.map((record) => `${String(record.fill.id)}:${record.status}`)).toEqual(['f1:REVERTED', 'f2:CONFIRMED']);
    const again = matchAccountState(inputFrom(runtime, retried));
    expect(again.ok && again.value.matches).toBe(true);
  });

  it('площадка сначала оставила прогресс f1 после FAILED, а через проход сняла: заявка и резерв возвращаются', async () => {
    const runtime = await liveOrderWithFill();
    const f1 = fill({ id: 'f1', orderId: 'o', price: '0.6', size: '5' });

    const kept = venue({
      collateral: '100',
      balances: [[UP, '0'], [DOWN, '0']],
      openOrders: [venueOpenOrder({ id: 'o', price: '0.6', size: '20', filled: '5' })],
      fills: [venueFill(f1, 'FAILED')],
    });
    expect((await pass(runtime, kept)).kind).toBe('CORRECTION');
    expect(orderOf(runtime, 'o')).toEqual(['PARTIALLY_FILLED', '5', []]);
    expect(cashOf(runtime)).toEqual(['91', '9']);

    const dropped = venue({
      collateral: '100',
      balances: [[UP, '0'], [DOWN, '0']],
      openOrders: [venueOpenOrder({ id: 'o', price: '0.6', size: '20', filled: '0' })],
      fills: [venueFill(f1, 'FAILED')],
    });
    expect((await pass(runtime, dropped)).kind).toBe('CORRECTION');
    expect(orderOf(runtime, 'o')).toEqual(['OPEN', '0', []]);
    expect(cashOf(runtime)).toEqual(['88', '12']);
    const again = matchAccountState(inputFrom(runtime, dropped));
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
