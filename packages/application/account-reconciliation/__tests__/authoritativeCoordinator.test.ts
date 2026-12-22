/**
 * Координатор поверх целевой сверки: health, параллельность, scope,
 * проверочные проходы, подтверждённая доставка и сквозные сценарии.
 *
 * @remarks
 * Настоящие шина, проектор, `AccountHotState`, reconciler, координатор,
 * matcher, план, доменные сущности и value objects; подменены только
 * площадка (`FakeAccountVenueStateSource`) и время (`PaperClock`).
 */
import { describe, expect, it } from '@jest/globals';
import type { TradingAccountReconciledEvent } from '@polymarket/application-events';
import { AccountReconciliationVersionConflictError } from '@polymarket/account-state';
import type { AccountId } from '@polymarket/ids';
import {
  AccountReconciliationCoordinator,
  AccountReconciliationPublishError,
  type AccountReconciliationPassResult,
  type AccountVenueStateScope,
} from '../src/index.js';
import { SECOND_WALLET, portfolio as walletPortfolio, walletAccount } from './helpers/fixtures.js';
import {
  ACCOUNT,
  DOWN,
  MARKET_A,
  MARKET_B,
  OTHER,
  SCOPE,
  UP,
  VENUE,
  fill,
  instrumentOf,
  localOrder,
  portfolio,
  venue,
  venueFill,
  venueOpenOrder,
  venueOrder,
} from './helpers/matcherFixtures.js';
import { cash, reserved } from './helpers/planFixtures.js';
import { flushMicrotasks } from './helpers/runtime.js';
import { buildVenueRuntime, type VenueReconciliationRuntime } from './helpers/venueRuntime.js';

const O1 = { id: 'o1', price: '0.6', size: '20' } as const;
const F1 = fill({ id: 'f1', orderId: 'o1' });
const AFTER_F1 = venue({ collateral: '88', balances: [[UP, '20'], [DOWN, '0']], fills: [venueFill(F1, 'CONFIRMED')] });
const CLEAN = venue({ collateral: '100' });
const UNEXPLAINED = venue({ collateral: '95' });
const WIDE_SCOPE: AccountVenueStateScope = { marketIds: [MARKET_A, MARKET_B], assets: [UP, DOWN, OTHER] };

type Options = Parameters<typeof buildVenueRuntime>[0];

/** Аккаунт со 100 pUSD. */
async function cashAccount(options?: Options): Promise<VenueReconciliationRuntime> {
  const runtime = buildVenueRuntime(options);
  await runtime.initializeAccount(ACCOUNT, cash('100'));
  return runtime;
}

/** Живая o1 с резервом 12; исполнение f1 пропущено. */
async function missedFill(options?: Options): Promise<VenueReconciliationRuntime> {
  const runtime = await cashAccount(options);
  await runtime.commitOrder(ACCOUNT, localOrder(O1), reserved(cash('100'), '12'));
  runtime.source
    .account(ACCOUNT)
    .setState(AFTER_F1)
    .answerOrder(localOrder(O1).id, venueOrder({ ...O1, filled: '20', status: 'FILLED' }));
  return runtime;
}

/** Живая o1 с резервом 12; площадка её отменила. */
async function canceledOrder(options?: Options): Promise<VenueReconciliationRuntime> {
  const runtime = await cashAccount(options);
  await runtime.commitOrder(ACCOUNT, localOrder(O1), reserved(cash('100'), '12'));
  runtime.source.account(ACCOUNT).setState(CLEAN).answerOrder(localOrder(O1).id, venueOrder({ ...O1, status: 'CANCELED' }));
  return runtime;
}

/** Health аккаунта. */
function healthOf(runtime: VenueReconciliationRuntime, accountId: AccountId = ACCOUNT) {
  return runtime.coordinator.health().get(VENUE, accountId);
}

/** Исход: что сделано и что подтверждено. */
function summary(result: AccountReconciliationPassResult) {
  return result.ok
    ? { outcome: result.value.outcome, verified: result.value.verified, applied: result.value.appliedCorrections?.length ?? 0 }
    : { error: result.error.constructor.name };
}

describe('сквозные сценарии', () => {
  it('пропущенный приватный fill → REST → план → подтверждённая доставка → коррекция → проверка → READY', async () => {
    const runtime = await missedFill();
    const result = await runtime.coordinator.request(VENUE, ACCOUNT, 'RECONNECT', SCOPE);

    expect(summary(result)).toEqual({ outcome: 'NO_OP', verified: true, applied: 1 });
    expect(runtime.source.calls.getAccountState).toBe(2);
    expect(healthOf(runtime).status).toBe('READY');
    const account = runtime.view.getAccount(VENUE, ACCOUNT);
    expect(account?.getFill(F1.id)?.status).toBe('CONFIRMED');
    expect(account?.portfolio.balance.available().value().toString()).toBe('88');
    expect(account?.portfolio.balance.reserved().value().toString()).toBe('0');
  });

  it('живая заявка пропала из openOrders → CANCELED → коррекция заявки → свежий проход → резерв → проверка → READY', async () => {
    const runtime = await canceledOrder();
    const result = await runtime.coordinator.request(VENUE, ACCOUNT, 'STARTUP', SCOPE);

    expect(summary(result)).toEqual({ outcome: 'NO_OP', verified: true, applied: 2 });
    expect(runtime.source.calls).toEqual({ getAccountState: 3, getOrderState: 1 });
    const [orderFix, reserveFix] = runtime.reconciledEvents;
    expect(orderFix?.payload.orders.map((order) => order.status)).toEqual(['CANCELED']);
    expect(orderFix?.payload.portfolio.balance.reserved().value().toString()).toBe('12');
    expect(reserveFix?.payload.orders).toEqual([]);
    expect(reserveFix?.payload.portfolio.balance.reserved().value().toString()).toBe('0');
    expect(healthOf(runtime).status).toBe('READY');
  });

  it('снимок → REST заблокирован → живая мутация → устаревшая коррекция отвергнута → свежий снимок → согласованный исход', async () => {
    const runtime = await missedFill();
    const hold = runtime.source.holdNext('getAccountState');
    const requesting = runtime.coordinator.request(VENUE, ACCOUNT, 'RECONNECT', SCOPE);
    await hold.entered;
    // Живой WS: новая заявка o2 (резерв +5); площадка тоже её знает.
    const o2 = localOrder({ id: 'o2', price: '0.5', size: '10' });
    await runtime.commitOrder(ACCOUNT, o2, reserved(cash('100'), '17'));
    runtime.source.account(ACCOUNT).setState(
      venue({
        collateral: '88',
        balances: [[UP, '20'], [DOWN, '0']],
        openOrders: [venueOpenOrder({ id: 'o2', price: '0.5', size: '10' })],
        fills: [venueFill(F1, 'CONFIRMED')],
      }),
    );
    hold.release();

    const result = await requesting;
    expect(summary(result)).toEqual({ outcome: 'NO_OP', verified: true, applied: 1 });
    // Первая коррекция основана на версии до мутации и отвергнута CAS.
    const [stale, fresh] = runtime.reconciledEvents;
    expect(fresh?.payload.expectedAccountVersion).toBe((stale?.payload.expectedAccountVersion ?? 0) + 1);
    const account = runtime.view.getAccount(VENUE, ACCOUNT);
    expect(account?.getOrder(o2.id)?.order.status).toBe('OPEN');
    expect(account?.portfolio.balance.reserved().value().toString()).toBe('5');
    expect(healthOf(runtime).status).toBe('READY');
  });

  it('40. устойчивое необъяснённое расхождение → DEFERRED: ни мутации, ни READY, ни бесконечных повторов', async () => {
    const runtime = await cashAccount();
    runtime.source.account(ACCOUNT).setState(UNEXPLAINED);
    const version = runtime.view.getAccount(VENUE, ACCOUNT)?.version;

    const first = await runtime.coordinator.request(VENUE, ACCOUNT, 'PERIODIC', SCOPE);
    expect(summary(first)).toEqual({ outcome: 'DEFERRED', verified: false, applied: 0 });
    expect(runtime.source.calls.getAccountState).toBe(1);
    expect(runtime.reconciledEvents).toHaveLength(0);
    expect(runtime.view.getAccount(VENUE, ACCOUNT)?.version).toBe(version);
    expect(healthOf(runtime)).toMatchObject({ status: 'DEGRADED', incompleteReason: 'DEFERRED', deferralReasons: ['AWAITING_CONFIRMATION'] });

    await runtime.coordinator.request(VENUE, ACCOUNT, 'PERIODIC', SCOPE);
    expect(runtime.source.calls.getAccountState).toBe(2);
  });
});

describe('19/24. свежие проходы', () => {
  it('19. CAS-конфликт → полностью свежий проход: новый снимок, новый запрос к площадке, новая версия в коррекции', async () => {
    const runtime = await missedFill();
    const hold = runtime.source.holdNext('getAccountState');
    const requesting = runtime.coordinator.request(VENUE, ACCOUNT, 'RECONNECT', SCOPE);
    await hold.entered;
    await runtime.commitOrder(ACCOUNT, localOrder({ id: 'o2', price: '0.5', size: '10' }), reserved(cash('100'), '17'));
    runtime.source.account(ACCOUNT).setState(
      venue({
        collateral: '88',
        balances: [[UP, '20'], [DOWN, '0']],
        openOrders: [venueOpenOrder({ id: 'o2', price: '0.5', size: '10' })],
        fills: [venueFill(F1, 'CONFIRMED')],
      }),
    );
    hold.release();
    await requesting;

    // Отвергнутая коррекция основана на версии 2, свежая — на 3; площадка
    // запрошена заново, а не переиспользована.
    expect(runtime.reconciledEvents.map((event) => event.payload.expectedAccountVersion)).toEqual([2, 3]);
    expect(runtime.source.calls.getAccountState).toBeGreaterThanOrEqual(3);
  });

  it('24. после коррекции состояние проверяется свежим проходом на НОВОЙ версии', async () => {
    const runtime = await missedFill();
    const versions: number[] = [];
    const reconcile = runtime.reconciler.reconcile.bind(runtime.reconciler);
    const coordinator = AccountReconciliationCoordinator.create({
      clock: runtime.clock,
      accountState: runtime.view,
      reconciler: {
        reconcile: (venueId, accountId, scope) => {
          versions.push(runtime.view.getAccount(venueId, accountId)?.version ?? -1);
          return reconcile(venueId, accountId, scope);
        },
      },
    });
    const result = await coordinator.request(VENUE, ACCOUNT, 'RECONNECT', SCOPE);
    expect(summary(result)).toEqual({ outcome: 'NO_OP', verified: true, applied: 1 });
    expect(versions).toEqual([2, 3]);
  });
});

describe('health', () => {
  it('25. актуальный NO_OP с полным покрытием → READY', async () => {
    const runtime = await cashAccount();
    runtime.source.account(ACCOUNT).setState(CLEAN);
    await runtime.coordinator.request(VENUE, ACCOUNT, 'STARTUP', SCOPE);
    expect(healthOf(runtime)).toMatchObject({ status: 'READY', lastSuccessAt: expect.anything() });
  });

  it('26. DEFERRED не даёт READY', async () => {
    const runtime = await cashAccount();
    runtime.source.account(ACCOUNT).setState(UNEXPLAINED);
    await runtime.coordinator.request(VENUE, ACCOUNT, 'STARTUP', SCOPE);
    expect(healthOf(runtime).status).toBe('DEGRADED');
    expect(healthOf(runtime).lastSuccessAt).toBeUndefined();
  });

  it('27. коррекция с отложенными расхождениями не даёт READY', async () => {
    // Внешняя заявка импортируется, её сделка ещё MATCHED — в полёте.
    const runtime = await cashAccount();
    const f = fill({ id: 'f', orderId: 'x', price: '0.6', size: '5' });
    runtime.source.account(ACCOUNT).setState(
      venue({
        collateral: '100',
        openOrders: [venueOpenOrder({ id: 'x', price: '0.6', size: '20', filled: '5' })],
        fills: [venueFill(f, 'MATCHED')],
      }),
    );
    const result = await runtime.coordinator.request(VENUE, ACCOUNT, 'STARTUP', SCOPE);
    expect(result.ok && result.value.appliedCorrections?.length).toBe(1);
    expect(result.ok && result.value.outcome).toBe('DEFERRED');
    expect(healthOf(runtime)).toMatchObject({ status: 'DEGRADED', incompleteReason: 'DEFERRED' });
  });

  it('28. коррекция без проверочного прохода READY не даёт; следующий проход подтверждает', async () => {
    const runtime = await missedFill({ maxVerificationPasses: 0 });
    const result = await runtime.coordinator.request(VENUE, ACCOUNT, 'RECONNECT', SCOPE);
    expect(result.ok && result.value.outcome).toBe('PARTIALLY_CORRECTED');
    expect(healthOf(runtime)).toMatchObject({ status: 'DEGRADED', incompleteReason: 'VERIFICATION_PENDING' });

    await runtime.coordinator.request(VENUE, ACCOUNT, 'MANUAL', SCOPE);
    expect(healthOf(runtime).status).toBe('READY');
  });

  it('29. актив живой SELL и позиция вне scope учитываются: без них READY нет, со scope, который их покрывает, — есть', async () => {
    const holding = portfolio({ available: '100', positions: [{ asset: OTHER, quantity: '10', reserved: '5' }] });
    const runtime = buildVenueRuntime();
    await runtime.initializeAccount(ACCOUNT, holding);
    const sell = localOrder({ id: 's', asset: OTHER, side: 'SELL', price: '0.5', size: '5' });
    await runtime.commitOrder(ACCOUNT, sell, holding);
    runtime.source.account(ACCOUNT).setState(
      venue({
        collateral: '100',
        balances: [[UP, '0'], [DOWN, '0'], [OTHER, '10']],
        openOrders: [venueOpenOrder({ id: 's', asset: OTHER, side: 'SELL', price: '0.5', size: '5' })],
      }),
    );

    const narrow = await runtime.coordinator.request(VENUE, ACCOUNT, 'STARTUP', SCOPE);
    expect(summary(narrow)).toEqual({ outcome: 'NO_OP', verified: false, applied: 0 });
    expect(narrow.ok && narrow.value.plan?.comparison.unverifiedAssets).toEqual([OTHER]);
    // Под SELL лежат токены: позиция OTHER тоже вне scope — это и есть
    // неполное покрытие, а не подтверждение аккаунта.
    expect(narrow.ok && narrow.value.uncoveredPositions?.map(String)).toEqual([String(instrumentOf(OTHER))]);
    expect(healthOf(runtime)).toMatchObject({ status: 'DEGRADED', incompleteReason: 'INCOMPLETE_SCOPE' });

    const wide = await runtime.coordinator.request(VENUE, ACCOUNT, 'MANUAL', WIDE_SCOPE);
    expect(summary(wide)).toEqual({ outcome: 'NO_OP', verified: true, applied: 0 });
    expect(healthOf(runtime).status).toBe('READY');
  });

  it('30–32. READY → новое расхождение → не READY → расхождение устранено → снова READY', async () => {
    const runtime = await cashAccount();
    runtime.source.account(ACCOUNT).setState(CLEAN);
    await runtime.coordinator.request(VENUE, ACCOUNT, 'STARTUP', SCOPE);
    expect(healthOf(runtime).status).toBe('READY');

    runtime.source.account(ACCOUNT).setState(UNEXPLAINED);
    await runtime.coordinator.request(VENUE, ACCOUNT, 'PERIODIC', SCOPE);
    expect(healthOf(runtime).status).toBe('DEGRADED');

    runtime.source.account(ACCOUNT).setState(CLEAN);
    await runtime.coordinator.request(VENUE, ACCOUNT, 'PERIODIC', SCOPE);
    expect(healthOf(runtime).status).toBe('READY');
    expect(healthOf(runtime).incompleteReason).toBeUndefined();
    expect(healthOf(runtime).deferralReasons).toBeUndefined();
  });

  it('31/38. CAS-повторы ограничены; исчерпанные конфликты у READY аккаунта — не успех: DEGRADED, lastSuccessAt не двигается', async () => {
    const runtime = await cashAccount({ maxConsecutiveVersionConflicts: 2 });
    runtime.source.account(ACCOUNT).setState(CLEAN);
    await runtime.coordinator.request(VENUE, ACCOUNT, 'STARTUP', SCOPE);
    const lastSuccessAt = healthOf(runtime).lastSuccessAt;
    runtime.clock.tick(60_000);

    const first = runtime.source.holdNext('getAccountState');
    const requesting = runtime.coordinator.request(VENUE, ACCOUNT, 'PERIODIC', SCOPE);
    await first.entered;
    await runtime.commitOrder(ACCOUNT, localOrder({ id: 'a', price: '0.5', size: '10' }), reserved(cash('100'), '5'));
    const second = runtime.source.holdNext('getAccountState');
    first.release();
    await second.entered;
    await runtime.commitOrder(ACCOUNT, localOrder({ id: 'b', price: '0.5', size: '10' }), reserved(cash('100'), '10'));
    second.release();

    const result = await requesting;
    expect(!result.ok && result.error).toBeInstanceOf(AccountReconciliationVersionConflictError);
    expect(runtime.source.calls.getAccountState).toBe(3);
    expect(healthOf(runtime)).toMatchObject({ status: 'DEGRADED', incompleteReason: 'VERSION_CONFLICTS_EXHAUSTED' });
    expect(healthOf(runtime).lastSuccessAt).toBe(lastSuccessAt);
  });

  it('33. неполная сверка не обновляет lastSuccessAt, а ставит lastIncompleteAt', async () => {
    const runtime = await cashAccount();
    runtime.source.account(ACCOUNT).setState(CLEAN);
    await runtime.coordinator.request(VENUE, ACCOUNT, 'STARTUP', SCOPE);
    const lastSuccessAt = healthOf(runtime).lastSuccessAt;
    runtime.clock.tick(60_000);

    runtime.source.account(ACCOUNT).setState(UNEXPLAINED);
    await runtime.coordinator.request(VENUE, ACCOUNT, 'PERIODIC', SCOPE);
    expect(healthOf(runtime).lastSuccessAt).toBe(lastSuccessAt);
    expect(healthOf(runtime).lastIncompleteAt?.toNumber()).toBe((lastSuccessAt?.toNumber() ?? 0) + 60_000);
  });

  it('34. health разных аккаунтов независим', async () => {
    const runtime = await cashAccount();
    const second = walletAccount(SECOND_WALLET);
    await runtime.initializeAccount(second, walletPortfolio({ accountId: second }));
    runtime.source.account(ACCOUNT).setState(UNEXPLAINED);
    await runtime.coordinator.request(VENUE, ACCOUNT, 'STARTUP', SCOPE);
    expect(healthOf(runtime, ACCOUNT).status).toBe('DEGRADED');
    expect(healthOf(runtime, second).status).toBe('INITIALIZING');
  });

  it('INT-01: проектор остановлен — шина Ok, но аккаунт не READY и версия не изменилась', async () => {
    const runtime = await missedFill();
    runtime.projector.stop();
    const version = runtime.view.getAccount(VENUE, ACCOUNT)?.version;
    const result = await runtime.coordinator.request(VENUE, ACCOUNT, 'RECONNECT', SCOPE);
    expect(result.ok).toBe(false);
    expect(healthOf(runtime)).toMatchObject({ status: 'UNHEALTHY', failureCode: 'CORRECTION_NOT_APPLIED' });
    expect(runtime.view.getAccount(VENUE, ACCOUNT)?.version).toBe(version);
  });

  it('INT-01: проектор записал, упал соседний обработчик — запись не повторяется, отказ записан отдельно', async () => {
    const runtime = await missedFill();
    runtime.bus.subscribe(
      'TRADING_ACCOUNT_RECONCILED',
      () => {
        throw new Error('downstream consumer failed');
      },
      { critical: true },
    );
    const result = await runtime.coordinator.request(VENUE, ACCOUNT, 'RECONNECT', SCOPE);
    expect(summary(result)).toEqual({ outcome: 'NO_OP', verified: true, applied: 1 });
    expect(result.ok && result.value.handlerFailures?.length).toBe(1);
    // Коррекция опубликована и записана ровно один раз.
    expect(runtime.reconciledEvents).toHaveLength(1);
    expect(runtime.view.getAccount(VENUE, ACCOUNT)?.getFill(F1.id)?.status).toBe('CONFIRMED');
    expect(healthOf(runtime).lastHandlerFailureReason).toContain('downstream consumer failed');
    expect(healthOf(runtime).status).toBe('READY');
  });
});

describe('параллельность и жизненный цикл', () => {
  it('35/42. 10 запросов одного аккаунта: ни одного параллельного прохода, все ожидающие получают исход', async () => {
    const runtime = await cashAccount();
    runtime.source.account(ACCOUNT).setState(CLEAN);
    const hold = runtime.source.holdNext('getAccountState');
    const first = runtime.coordinator.request(VENUE, ACCOUNT, 'STARTUP', SCOPE);
    await hold.entered;
    const rest = Array.from({ length: 9 }, () => runtime.coordinator.request(VENUE, ACCOUNT, 'PERIODIC', SCOPE));
    hold.release();

    const results = await Promise.all([first, ...rest]);
    expect(results.every((result) => result.ok && result.value.outcome === 'NO_OP')).toBe(true);
    expect(runtime.source.peakConcurrency('getAccountState', ACCOUNT)).toBe(1);
    expect(runtime.source.calls.getAccountState).toBe(2);
  });

  it('36. разные аккаунты сверяются одновременно', async () => {
    const runtime = await cashAccount();
    const second = walletAccount(SECOND_WALLET);
    // Тот же collateral, что у площадки (pUSD): иначе B отвергнет matcher, и
    // тест проверял бы отказ, а не параллельную сверку.
    await runtime.initializeAccount(second, portfolio({ accountId: second, available: '100' }));
    runtime.source.account(ACCOUNT).setState(CLEAN);
    runtime.source.account(second).setState(UNEXPLAINED);
    const holdA = runtime.source.holdNext('getAccountState', ACCOUNT);
    const holdB = runtime.source.holdNext('getAccountState', second);
    const requestA = runtime.coordinator.request(VENUE, ACCOUNT, 'STARTUP', SCOPE);
    const requestB = runtime.coordinator.request(VENUE, second, 'STARTUP', SCOPE);
    await Promise.all([holdA.entered, holdB.entered]);
    expect(runtime.source.peakConcurrency('getAccountState')).toBe(2);
    holdA.release();
    holdB.release();
    const [resultA, resultB] = await Promise.all([requestA, requestB]);
    expect(summary(resultA)).toEqual({ outcome: 'NO_OP', verified: true, applied: 0 });
    expect(summary(resultB)).toEqual({ outcome: 'DEFERRED', verified: false, applied: 0 });
    expect(healthOf(runtime, ACCOUNT).status).toBe('READY');
    expect(healthOf(runtime, second)).toMatchObject({ status: 'DEGRADED', incompleteReason: 'DEFERRED' });
  });

  it('37. запросы, объединённые в один проход, не теряют scope; повтор после конфликта сохраняет scope перенесённых', async () => {
    const runtime = await cashAccount();
    runtime.source.account(ACCOUNT).setState(CLEAN);
    const linkA = { asset: UP, marketId: MARKET_A };
    const linkB = { asset: OTHER, marketId: MARKET_B };
    const narrowB: AccountVenueStateScope = { marketIds: [MARKET_B], assets: [OTHER], assetMarkets: [linkB] };
    const narrowA: AccountVenueStateScope = { marketIds: [MARKET_A], assets: [UP], assetMarkets: [linkA] };

    const hold = runtime.source.holdNext('getAccountState');
    const first = runtime.coordinator.request(VENUE, ACCOUNT, 'STARTUP', { marketIds: [], assets: [] });
    await hold.entered;
    const second = runtime.coordinator.request(VENUE, ACCOUNT, 'PERIODIC', narrowB);
    const third = runtime.coordinator.request(VENUE, ACCOUNT, 'PERIODIC', narrowA);
    hold.release();
    await Promise.all([first, second, third]);

    const merged = runtime.source.scopes[1];
    expect(merged?.marketIds.map(String).sort()).toEqual([String(MARKET_A), String(MARKET_B)].sort());
    expect(merged?.assets).toEqual([OTHER, UP]);
    expect(merged?.assetMarkets).toEqual([linkB, linkA]);
    expect(runtime.source.scopes[0]).not.toHaveProperty('assetMarkets');

    // Конфликт: свежий проход того же запроса — с его scope и scope новых запросов.
    const racing = runtime.source.holdNext('getAccountState');
    const fourth = runtime.coordinator.request(VENUE, ACCOUNT, 'PERIODIC', narrowA);
    await racing.entered;
    await runtime.commitOrder(ACCOUNT, localOrder({ id: 'live', price: '0.5', size: '10' }), reserved(cash('100'), '5'));
    runtime.source.account(ACCOUNT).setState(
      venue({ collateral: '100', openOrders: [venueOpenOrder({ id: 'live', price: '0.5', size: '10' })] }),
    );
    const fifth = runtime.coordinator.request(VENUE, ACCOUNT, 'PERIODIC', narrowB);
    racing.release();
    await Promise.all([fourth, fifth]);
    const retried = runtime.source.scopes.at(-1);
    expect(retried?.marketIds.map(String).sort()).toEqual([String(MARKET_A), String(MARKET_B)].sort());
    expect(retried?.assets).toEqual([UP, OTHER]);
    expect(retried?.assetMarkets).toEqual([linkA, linkB]);
  });

  it('37. запросы назвали разные рынки одного актива: противоречие отвергнуто, а не решено молча', async () => {
    const runtime = await cashAccount();
    runtime.source.account(ACCOUNT).setState(CLEAN);
    const linked = (marketId: typeof MARKET_A): AccountVenueStateScope => ({ marketIds: [marketId], assets: [UP], assetMarkets: [{ asset: UP, marketId }] });

    const hold = runtime.source.holdNext('getAccountState');
    const first = runtime.coordinator.request(VENUE, ACCOUNT, 'STARTUP', linked(MARKET_A));
    await hold.entered;
    const second = runtime.coordinator.request(VENUE, ACCOUNT, 'PERIODIC', linked(MARKET_A));
    const third = runtime.coordinator.request(VENUE, ACCOUNT, 'PERIODIC', linked(MARKET_B));
    hold.release();
    expect((await first).ok).toBe(true);
    const [, rejected] = await Promise.all([second, third]);
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.error.message).toContain('links asset');
    expect(healthOf(runtime)).toMatchObject({ status: 'UNHEALTHY' });
  });

  it('39. проверочные проходы ограничены: предел исчерпан → DEGRADED, а не бесконечный цикл', async () => {
    const runtime = await canceledOrder({ maxVerificationPasses: 1 });
    const result = await runtime.coordinator.request(VENUE, ACCOUNT, 'STARTUP', SCOPE);
    expect(summary(result)).toEqual({ outcome: 'CORRECTION_APPLIED', verified: false, applied: 2 });
    expect(runtime.source.calls.getAccountState).toBe(2);
    expect(healthOf(runtime)).toMatchObject({ status: 'DEGRADED', incompleteReason: 'VERIFICATION_PENDING' });
  });

  it('41. исключение reconciler-а не оставляет аккаунт занятым', async () => {
    const runtime = await cashAccount();
    runtime.source.account(ACCOUNT).setState(CLEAN);
    let explode = true;
    const coordinator = AccountReconciliationCoordinator.create({
      clock: runtime.clock,
      accountState: runtime.view,
      reconciler: {
        reconcile: (venueId, accountId, scope) => {
          if (explode) {
            explode = false;
            return Promise.reject(new Error('reconciler defect'));
          }
          return runtime.reconciler.reconcile(venueId, accountId, scope);
        },
      },
    });
    await expect(coordinator.request(VENUE, ACCOUNT, 'STARTUP', SCOPE)).rejects.toThrow('reconciler defect');
    const next = await coordinator.request(VENUE, ACCOUNT, 'MANUAL', SCOPE);
    expect(next.ok && next.value.outcome).toBe('NO_OP');
  });
});

describe('43. подтверждённая доставка через целевой путь', () => {
  /** Удерживает drain non-critical наблюдателем первого подходящего события. */
  function holdDrain(runtime: VenueReconciliationRuntime, accountId: AccountId) {
    let markEntered!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let used = false;
    runtime.bus.subscribe('TRADING_ACCOUNT_INITIALIZED', async (event) => {
      if (used || String((event.payload as { accountId: AccountId }).accountId) !== String(accountId)) return;
      used = true;
      markEntered();
      await gate;
    });
    return { entered, release };
  }

  it('коррекция не резолвится и аккаунт не READY, пока её событие не обработано', async () => {
    const runtime = await missedFill();
    const other = walletAccount(SECOND_WALLET);
    const hold = holdDrain(runtime, other);
    const init = runtime.bus.publish({
      type: 'TRADING_ACCOUNT_INITIALIZED',
      payload: { venueId: VENUE, accountId: other, portfolio: walletPortfolio({ accountId: other }) },
      metadata: runtime.metadata.nextRoot(),
    });
    await hold.entered;

    let settled = false;
    const requesting = runtime.coordinator.request(VENUE, ACCOUNT, 'RECONNECT', SCOPE).then((result) => {
      settled = true;
      return result;
    });
    await flushMicrotasks();
    expect(settled).toBe(false);
    expect(healthOf(runtime).status).toBe('INITIALIZING');
    expect(runtime.view.getAccount(VENUE, ACCOUNT)?.getFill(F1.id)).toBeUndefined();

    hold.release();
    await init;
    const result = await requesting;
    expect(summary(result)).toEqual({ outcome: 'NO_OP', verified: true, applied: 1 });
    expect(healthOf(runtime).status).toBe('READY');
  });

  it('ошибка СЛЕДУЮЩЕГО события не превращает уже применённую коррекцию в отказ', async () => {
    const runtime = await missedFill();
    const other = walletAccount(SECOND_WALLET);
    // Пока шина разносит НАШУ коррекцию, в ту же очередь встаёт следующее
    // событие — устаревшая коррекция неинициализированного аккаунта; его
    // critical-обработчик (проектор) упадёт уже после нашего события.
    let stale: TradingAccountReconciledEvent | undefined;
    runtime.bus.subscribe('TRADING_ACCOUNT_RECONCILED', (event) => {
      if (stale !== undefined || String((event as TradingAccountReconciledEvent).payload.accountId) !== String(ACCOUNT)) return;
      stale = {
        type: 'TRADING_ACCOUNT_RECONCILED',
        payload: {
          venueId: VENUE,
          accountId: other,
          expectedAccountVersion: 99,
          portfolio: walletPortfolio({ accountId: other, available: 1 }),
          orders: [],
          fills: [],
          revertedFills: [],
        },
        metadata: runtime.metadata.nextRoot(),
      };
      // Реентрантная публикация не ждёт drain — только ставит в очередь.
      void runtime.bus.publish(stale);
    });

    const pass = await runtime.reconciler.reconcile(VENUE, ACCOUNT, SCOPE);
    // Следующее событие действительно упало в проекторе — после нашего.
    expect(stale && runtime.projector.correctionResult(stale.metadata.messageId)?.status).toBe('REJECTED');
    expect(pass.ok && pass.value.outcome).toBe('PARTIALLY_CORRECTED');
    expect(pass.ok && 'handlerFailure' in pass.value).toBe(false);
    expect(runtime.view.getAccount(VENUE, ACCOUNT)?.getFill(F1.id)?.status).toBe('CONFIRMED');
  });

  it('отказ чужого события в backlog не приписывается нашей коррекции, и она не применяется позже', async () => {
    const runtime = await missedFill();
    const other = walletAccount(SECOND_WALLET);
    const hold = holdDrain(runtime, other);
    const init = runtime.bus.publish({
      type: 'TRADING_ACCOUNT_INITIALIZED',
      payload: { venueId: VENUE, accountId: other, portfolio: walletPortfolio({ accountId: other }) },
      metadata: runtime.metadata.nextRoot(),
    });
    await hold.entered;
    // Устаревшая коррекция ДРУГОГО аккаунта в backlog — упадёт VersionConflict.
    const stale: TradingAccountReconciledEvent = {
      type: 'TRADING_ACCOUNT_RECONCILED',
      payload: {
        venueId: VENUE,
        accountId: other,
        expectedAccountVersion: 99,
        portfolio: walletPortfolio({ accountId: other, available: 1 }),
        orders: [],
        fills: [],
        revertedFills: [],
      },
      metadata: runtime.metadata.nextRoot(),
    };
    const staleDelivery = runtime.bus.publish(stale);
    const version = runtime.view.getAccount(VENUE, ACCOUNT)?.version;
    const requesting = runtime.reconciler.reconcile(VENUE, ACCOUNT, SCOPE);
    await flushMicrotasks();

    hold.release();
    await Promise.all([init, staleDelivery]);
    const pass = await requesting;
    expect(!pass.ok && pass.error).toBeInstanceOf(AccountReconciliationPublishError);
    expect(!pass.ok && pass.error).not.toBeInstanceOf(AccountReconciliationVersionConflictError);
    await flushMicrotasks();
    expect(runtime.view.getAccount(VENUE, ACCOUNT)?.version).toBe(version);
    expect(runtime.view.getAccount(VENUE, ACCOUNT)?.getFill(F1.id)).toBeUndefined();
  });
});
