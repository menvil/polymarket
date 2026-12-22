/**
 * Один проход целевой сверки: `AccountReconciler` поверх
 * `IAccountVenueStateSource`.
 *
 * @remarks
 * Настоящие шина, проектор, `AccountHotState`, matcher, план, доменные
 * сущности и value objects; подменена только площадка
 * (`FakeAccountVenueStateSource`). Проверяется связка, а не бухгалтерия:
 * бухгалтерию проверяют тесты matcher-а и плана.
 */
import { describe, expect, it } from '@jest/globals';
import { AccountReconciliationVersionConflictError } from '@polymarket/account-state';
import { CriticalHandlerError } from '@polymarket/errors/event-bus';
import { asPositionId, type PositionId } from '@polymarket/ids';
import {
  AccountReconciliationCorrectionNotAppliedError,
  AccountReconciliationSourceError,
  AccountReconciliationValidationError,
  AccountStateMatchError,
} from '../src/index.js';
import {
  ACCOUNT,
  DOWN,
  SCOPE,
  UP,
  VENUE,
  fill,
  localOrder,
  money,
  venue,
  venueFill,
  venueOpenOrder,
  venueOrder,
} from './helpers/matcherFixtures.js';
import { cash, reserved } from './helpers/planFixtures.js';
import { buildVenueRuntime, type VenueReconciliationRuntime } from './helpers/venueRuntime.js';

const O1 = { id: 'o1', price: '0.6', size: '20' } as const;
const F1 = fill({ id: 'f1', orderId: 'o1' });

/** Площадка после пропущенного исполнения f1: o1 исполнена целиком. */
const AFTER_F1 = venue({ collateral: '88', balances: [[UP, '20'], [DOWN, '0']], fills: [venueFill(F1, 'CONFIRMED')] });
/** Площадка, совпадающая с аккаунтом «100 свободно, заявок нет». */
const CLEAN = venue({ collateral: '100' });
/** Площадка с необъяснимым collateral: план отложит расхождение. */
const UNEXPLAINED = venue({ collateral: '95' });

/** Аккаунт со 100 pUSD. */
async function cashAccount(): Promise<VenueReconciliationRuntime> {
  const runtime = buildVenueRuntime();
  await runtime.initializeAccount(ACCOUNT, cash('100'));
  return runtime;
}

/** Аккаунт с живой o1 и резервом 12; исполнение f1 до рантайма не дошло. */
async function missedFill(): Promise<VenueReconciliationRuntime> {
  const runtime = await cashAccount();
  await runtime.commitOrder(ACCOUNT, localOrder(O1), reserved(cash('100'), '12'));
  runtime.source
    .account(ACCOUNT)
    .setState(AFTER_F1)
    .answerOrder(localOrder(O1).id, venueOrder({ ...O1, filled: '20', status: 'FILLED' }));
  return runtime;
}

/** Версия аккаунта. */
function versionOf(runtime: VenueReconciliationRuntime): number {
  const account = runtime.view.getAccount(VENUE, ACCOUNT);
  if (account === undefined) throw new Error('fixture failed: account is not initialized');
  return account.version;
}

describe('снимок и источник', () => {
  it('1. неинициализированный аккаунт → ACCOUNT_NOT_INITIALIZED, к площадке не ходим', async () => {
    const runtime = buildVenueRuntime();
    const pass = await runtime.reconciler.reconcile(VENUE, ACCOUNT, SCOPE);
    expect(!pass.ok && pass.error).toBeInstanceOf(AccountReconciliationValidationError);
    expect(!pass.ok && (pass.error as AccountReconciliationValidationError).reason).toBe('ACCOUNT_NOT_INITIALIZED');
    expect(runtime.source.calls).toEqual({ getAccountState: 0, getOrderState: 0 });
  });

  it('2. снимок фиксируется до первого await: живая мутация во время запроса не делает его новее', async () => {
    const runtime = await cashAccount();
    runtime.source.account(ACCOUNT).setState(CLEAN);
    const hold = runtime.source.holdNext('getAccountState');
    const passing = runtime.reconciler.reconcile(VENUE, ACCOUNT, SCOPE);
    await hold.entered;
    await runtime.commitOrder(ACCOUNT, localOrder({ id: 'live', price: '0.5', size: '10' }), reserved(cash('100'), '5'));
    hold.release();

    const pass = await passing;
    const conflict = !pass.ok ? pass.error : undefined;
    expect(conflict).toBeInstanceOf(AccountReconciliationVersionConflictError);
    expect((conflict as AccountReconciliationVersionConflictError).expectedVersion).toBe(1);
    expect((conflict as AccountReconciliationVersionConflictError).actualVersion).toBe(2);
  });

  it('3. scope передаётся источнику как есть (замороженная копия)', async () => {
    const runtime = await cashAccount();
    runtime.source.account(ACCOUNT).setState(CLEAN);
    await runtime.reconciler.reconcile(VENUE, ACCOUNT, SCOPE);
    const [scope] = runtime.source.scopes;
    expect(scope?.marketIds.map(String)).toEqual(SCOPE.marketIds.map(String));
    expect(scope?.assets).toEqual(SCOPE.assets);
    expect(Object.isFrozen(scope)).toBe(true);
  });

  it('4. NO_OP не публикует событие и подтверждает согласованность', async () => {
    const runtime = await cashAccount();
    runtime.source.account(ACCOUNT).setState(CLEAN);
    const pass = await runtime.reconciler.reconcile(VENUE, ACCOUNT, SCOPE);
    expect(pass.ok && [pass.value.outcome, pass.value.verified, pass.value.event]).toEqual(['NO_OP', true, undefined]);
    expect(runtime.reconciledEvents).toHaveLength(0);
  });

  it('5. отказ источника → SourceError, ни события, ни мутации', async () => {
    const runtime = await missedFill();
    runtime.source.fail('getAccountState');
    const before = versionOf(runtime);
    const pass = await runtime.reconciler.reconcile(VENUE, ACCOUNT, SCOPE);
    expect(!pass.ok && pass.error).toBeInstanceOf(AccountReconciliationSourceError);
    expect(!pass.ok && (pass.error as AccountReconciliationSourceError).operation).toBe('getAccountState');
    expect(versionOf(runtime)).toBe(before);
    expect(runtime.reconciledEvents).toHaveLength(0);
  });

  it('6. источник бросил вместо Err → тот же SourceError с исходным исключением', async () => {
    const runtime = await cashAccount();
    runtime.source.fail('getAccountState', 'THROW');
    const pass = await runtime.reconciler.reconcile(VENUE, ACCOUNT, SCOPE);
    const error = !pass.ok ? (pass.error as AccountReconciliationSourceError) : undefined;
    expect(error).toBeInstanceOf(AccountReconciliationSourceError);
    expect((error?.context?.['originalError'] as Error).message).toBe('fake venue: getAccountState exploded');
  });

  it('7–8. вход, противоречащий контракту, отвергается с исходной ошибкой matcher-а', async () => {
    const runtime = await cashAccount();
    // Collateral площадки в USDC, а портфель — в pUSD: курса нет.
    runtime.source.account(ACCOUNT).setState(venue({ collateral: '100', currency: 'USDC' }));
    const pass = await runtime.reconciler.reconcile(VENUE, ACCOUNT, SCOPE);
    const error = !pass.ok ? (pass.error as AccountReconciliationValidationError) : undefined;
    expect(error?.reason).toBe('AUTHORITATIVE_STATE_REJECTED');
    expect(error?.originalError).toBeInstanceOf(AccountStateMatchError);
    expect((error?.originalError as AccountStateMatchError).reason).toBe('CURRENCY_MISMATCH');
    expect(runtime.reconciledEvents).toHaveLength(0);
  });
});

describe('адресные запросы заявок', () => {
  it('9. getOrderState — только по ordersToLookUp: живая у площадки заявка не запрашивается', async () => {
    const runtime = await cashAccount();
    const o1 = localOrder(O1);
    const o2 = localOrder({ id: 'o2', price: '0.5', size: '10' });
    await runtime.commitOrder(ACCOUNT, o1, reserved(cash('100'), '12'));
    await runtime.commitOrder(ACCOUNT, o2, reserved(cash('100'), '17'));
    runtime.source.account(ACCOUNT).setState(venue({ collateral: '100', openOrders: [venueOpenOrder({ id: 'o2', price: '0.5', size: '10' })] }));

    await runtime.reconciler.reconcile(VENUE, ACCOUNT, SCOPE);
    expect(runtime.source.getOrderStateCalls.map(String)).toEqual(['o1']);
  });

  it('10. терминальная заявка с исполнением FAILED тоже запрашивается', async () => {
    const runtime = await cashAccount();
    const o = localOrder({ id: 'o', price: '0.6', size: '5' });
    const withReserve = reserved(cash('100'), '3');
    await runtime.commitOrder(ACCOUNT, o, withReserve);
    const f = fill({ id: 'f', orderId: 'o', price: '0.6', size: '5' });
    const filled = o.applyFill({ id: f.id, orderId: f.orderId, asset: f.tokenId, side: f.side, size: f.size, price: f.price });
    if (!filled.ok) throw filled.error;
    expect(filled.value.status).toBe('FILLED');
    const after = withReserve.applyFill(f, { positionId: asPositionId('position-o') as PositionId, reservedNotional: money('3') });
    if (!after.ok) throw after.error;
    await runtime.publishLive({
      type: 'TRADING_ACCOUNT_FILL_APPLIED',
      payload: { fill: f, portfolio: after.value, order: filled.value },
      metadata: runtime.metadata.nextRoot(),
    });
    runtime.source.account(ACCOUNT).setState(venue({ collateral: '100', fills: [venueFill(f, 'FAILED')] }));

    await runtime.reconciler.reconcile(VENUE, ACCOUNT, SCOPE);
    expect(runtime.source.getOrderStateCalls.map(String)).toEqual(['o']);
  });

  it('11. getOrderState → undefined: заявка не отменяется, проход DEFERRED с неразрешённой заявкой', async () => {
    const runtime = await cashAccount();
    const o1 = localOrder(O1);
    await runtime.commitOrder(ACCOUNT, o1, reserved(cash('100'), '12'));
    runtime.source.account(ACCOUNT).setState(CLEAN).answerOrder(o1.id, undefined);

    const pass = await runtime.reconciler.reconcile(VENUE, ACCOUNT, SCOPE);
    expect(pass.ok && pass.value.outcome).toBe('DEFERRED');
    expect(pass.ok && pass.value.verified).toBe(false);
    expect(pass.ok && pass.value.unresolvedOrders?.map(String)).toEqual(['o1']);
    expect(runtime.view.getAccount(VENUE, ACCOUNT)?.getOrder(o1.id)?.order.status).toBe('OPEN');
    expect(runtime.reconciledEvents).toHaveLength(0);
  });

  it('12. getOrderState(X) вернул заявку Y → ORDER_ID_MISMATCH, коррекции нет', async () => {
    const runtime = await cashAccount();
    const o1 = localOrder(O1);
    await runtime.commitOrder(ACCOUNT, o1, reserved(cash('100'), '12'));
    runtime.source.account(ACCOUNT).setState(CLEAN).answerOrder(o1.id, venueOrder({ id: 'other', status: 'CANCELED' }));

    const pass = await runtime.reconciler.reconcile(VENUE, ACCOUNT, SCOPE);
    expect(!pass.ok && (pass.error as AccountReconciliationValidationError).reason).toBe('ORDER_ID_MISMATCH');
    expect(runtime.reconciledEvents).toHaveLength(0);
  });

  it('13. отказ getOrderState → SourceError с заявкой, коррекции нет', async () => {
    const runtime = await missedFill();
    runtime.source.fail('getOrderState');
    const before = versionOf(runtime);
    const pass = await runtime.reconciler.reconcile(VENUE, ACCOUNT, SCOPE);
    const error = !pass.ok ? (pass.error as AccountReconciliationSourceError) : undefined;
    expect(error?.operation).toBe('getOrderState');
    expect(error?.context?.['orderId']).toBe('o1');
    expect(versionOf(runtime)).toBe(before);
    expect(runtime.reconciledEvents).toHaveLength(0);
  });

  it('14. поздний ответ getOrderState не входит в openOrders: отмена применяется, резерв ждёт свежего прохода', async () => {
    const runtime = await cashAccount();
    const o1 = localOrder(O1);
    await runtime.commitOrder(ACCOUNT, o1, reserved(cash('100'), '12'));
    runtime.source.account(ACCOUNT).setState(CLEAN).answerOrder(o1.id, venueOrder({ ...O1, status: 'CANCELED' }));

    const pass = await runtime.reconciler.reconcile(VENUE, ACCOUNT, SCOPE);
    expect(pass.ok && pass.value.outcome).toBe('PARTIALLY_CORRECTED');
    const account = runtime.view.getAccount(VENUE, ACCOUNT);
    expect(account?.getOrder(o1.id)?.order.status).toBe('CANCELED');
    // Резерв по ответу другого момента не подтверждён — не тронут.
    expect(account?.portfolio.balance.reserved().value().toString()).toBe('12');
    expect(pass.ok && pass.value.plan?.deferred.length).toBeGreaterThan(0);
  });
});

describe('применение коррекции', () => {
  it('15–17. CORRECTION → publishConfirmed → проектор: одна мутация, версия +1, глобальная +1', async () => {
    // Внешняя живая заявка: импорт и её резерв подтверждаются ОДНИМ проходом.
    const runtime = await cashAccount();
    runtime.source.account(ACCOUNT).setState(venue({ collateral: '100', openOrders: [venueOpenOrder({ id: 'x', price: '0.6', size: '20' })] }));
    const before = versionOf(runtime);
    const globalBefore = runtime.view.getVersion();

    const pass = await runtime.reconciler.reconcile(VENUE, ACCOUNT, SCOPE);
    expect(pass.ok && pass.value.outcome).toBe('CORRECTION_APPLIED');
    expect(pass.ok && pass.value.plan?.deferred).toEqual([]);
    // Записанная коррекция ещё ничего не подтвердила.
    expect(pass.ok && pass.value.verified).toBe(false);
    expect(pass.ok && pass.value.event).toBe(runtime.reconciledEvents[0]);
    expect(runtime.reconciledEvents[0]?.payload.expectedAccountVersion).toBe(before);
    expect(versionOf(runtime)).toBe(before + 1);
    expect(runtime.view.getVersion()).toBe(globalBefore + 1);
    const account = runtime.view.getAccount(VENUE, ACCOUNT);
    expect(account?.openOrders().map((record) => String(record.order.id))).toEqual(['x']);
    expect(account?.portfolio.balance.reserved().value().toString()).toBe('12');
  });

  it('пропущенное исполнение: экономика применена, резерв по позднему ответу ждёт свежего прохода → PARTIALLY_CORRECTED', async () => {
    const runtime = await missedFill();
    const pass = await runtime.reconciler.reconcile(VENUE, ACCOUNT, SCOPE);
    expect(pass.ok && pass.value.outcome).toBe('PARTIALLY_CORRECTED');
    expect(pass.ok && pass.value.plan?.deferred.map((item) => [item.mismatch.subject, item.reason])).toEqual([
      ['COLLATERAL_RESERVED', 'NOT_CONFIRMED'],
    ]);
    expect(runtime.view.getAccount(VENUE, ACCOUNT)?.getFill(F1.id)?.status).toBe('CONFIRMED');
  });

  it('18–19. CAS-конфликт коррекции: снимок устарел → VersionConflict, ни одного изменения от неё', async () => {
    const runtime = await missedFill();
    const hold = runtime.source.holdNext('getAccountState');
    const passing = runtime.reconciler.reconcile(VENUE, ACCOUNT, SCOPE);
    await hold.entered;
    await runtime.commitOrder(ACCOUNT, localOrder({ id: 'live', price: '0.5', size: '10' }), reserved(cash('100'), '17'));
    const afterLive = runtime.view.getAccount(VENUE, ACCOUNT);
    hold.release();

    const pass = await passing;
    expect(!pass.ok && pass.error).toBeInstanceOf(AccountReconciliationVersionConflictError);
    const account = runtime.view.getAccount(VENUE, ACCOUNT);
    expect(account?.version).toBe(afterLive?.version);
    expect(account?.portfolio).toBe(afterLive?.portfolio);
    expect(account?.getFill(F1.id)).toBeUndefined();
  });

  it('20. устаревший NO_OP успехом не признаётся', async () => {
    const runtime = await cashAccount();
    runtime.source.account(ACCOUNT).setState(CLEAN);
    const hold = runtime.source.holdNext('getAccountState');
    const passing = runtime.reconciler.reconcile(VENUE, ACCOUNT, SCOPE);
    await hold.entered;
    await runtime.commitOrder(ACCOUNT, localOrder({ id: 'live', price: '0.5', size: '10' }), reserved(cash('100'), '5'));
    hold.release();
    const pass = await passing;
    expect(!pass.ok && pass.error).toBeInstanceOf(AccountReconciliationVersionConflictError);
  });

  it('21. устаревший DEFERRED актуальным не признаётся', async () => {
    const runtime = await cashAccount();
    runtime.source.account(ACCOUNT).setState(UNEXPLAINED);
    expect((await runtime.reconciler.reconcile(VENUE, ACCOUNT, SCOPE)).ok).toBe(true);

    const hold = runtime.source.holdNext('getAccountState');
    const passing = runtime.reconciler.reconcile(VENUE, ACCOUNT, SCOPE);
    await hold.entered;
    await runtime.commitOrder(ACCOUNT, localOrder({ id: 'live', price: '0.5', size: '10' }), reserved(cash('100'), '5'));
    hold.release();
    const pass = await passing;
    expect(!pass.ok && pass.error).toBeInstanceOf(AccountReconciliationVersionConflictError);
  });

  it('22. повторная сверка согласованного состояния версию не меняет', async () => {
    const runtime = await cashAccount();
    runtime.source.account(ACCOUNT).setState(CLEAN);
    const before = versionOf(runtime);
    await runtime.reconciler.reconcile(VENUE, ACCOUNT, SCOPE);
    await runtime.reconciler.reconcile(VENUE, ACCOUNT, SCOPE);
    expect(versionOf(runtime)).toBe(before);
    expect(runtime.reconciledEvents).toHaveLength(0);
  });

  it('23. отложенные расхождения частичной коррекции не теряются', async () => {
    const runtime = await cashAccount();
    const f = fill({ id: 'f', orderId: 'x', price: '0.6', size: '5' });
    runtime.source.account(ACCOUNT).setState(
      venue({
        collateral: '100',
        openOrders: [venueOpenOrder({ id: 'x', price: '0.6', size: '20', filled: '5' })],
        fills: [venueFill(f, 'MATCHED')],
      }),
    );
    const pass = await runtime.reconciler.reconcile(VENUE, ACCOUNT, SCOPE);
    expect(pass.ok && pass.value.outcome).toBe('PARTIALLY_CORRECTED');
    const deferred = pass.ok ? pass.value.plan?.deferred ?? [] : [];
    expect(deferred.length).toBeGreaterThan(0);
    expect(deferred.every((item) => item.reason === 'NOT_CONFIRMED')).toBe(true);
  });
});

describe('INT-01: применена ли коррекция — решает проектор, а не шина', () => {
  it('проектор остановлен до отправки: шина Ok, но коррекция не применена → CORRECTION_NOT_APPLIED', async () => {
    const runtime = await missedFill();
    runtime.projector.stop();
    const before = versionOf(runtime);

    const pass = await runtime.reconciler.reconcile(VENUE, ACCOUNT, SCOPE);
    const error = !pass.ok ? pass.error : undefined;
    expect(error).toBeInstanceOf(AccountReconciliationCorrectionNotAppliedError);
    expect((error as AccountReconciliationCorrectionNotAppliedError).failureCode).toBe('CORRECTION_NOT_APPLIED');
    // Шина событие обработала (наблюдатель его видел), состояние — нет.
    expect(runtime.reconciledEvents).toHaveLength(1);
    expect(versionOf(runtime)).toBe(before);
    expect(runtime.view.getAccount(VENUE, ACCOUNT)?.getFill(F1.id)).toBeUndefined();
  });

  it('проектор записал, упал другой critical-обработчик ТОГО ЖЕ события → запись остаётся, отказ отдельно', async () => {
    const runtime = await missedFill();
    runtime.bus.subscribe(
      'TRADING_ACCOUNT_RECONCILED',
      () => {
        throw new Error('downstream consumer failed');
      },
      { critical: true },
    );
    const before = versionOf(runtime);

    const pass = await runtime.reconciler.reconcile(VENUE, ACCOUNT, SCOPE);
    expect(pass.ok && pass.value.outcome).toBe('PARTIALLY_CORRECTED');
    const failure = pass.ok ? pass.value.handlerFailure : undefined;
    expect(failure).toBeInstanceOf(CriticalHandlerError);
    expect((failure as CriticalHandlerError).context?.['messageId']).toBe(runtime.reconciledEvents[0]?.metadata.messageId);
    expect(versionOf(runtime)).toBe(before + 1);
    expect(runtime.view.getAccount(VENUE, ACCOUNT)?.getFill(F1.id)?.status).toBe('CONFIRMED');
  });
});
