/**
 * Готовность аккаунта по health: когда `READY` снимается, к какой версии и
 * какому покрытию он привязан, что получает вызывающий после отказа цепочки.
 *
 * @remarks
 * Замечания ревью MR #124:
 *
 * ```text
 * R1  коррекция снимает READY СРАЗУ — до проверочного прохода
 * R2  дефект reconciler-а (исключение) тоже не оставляет READY
 * R3  READY привязан к версии: verifiedAccountVersion, verifiedScope и
 *     проверка актуальности непосредственно перед записью
 * R4  ограниченный scope не выдаётся за проверку всего аккаунта
 * R5  scope запроса копируется при постановке в очередь
 * R6  отказ цепочки после записанной коррекции сообщает о ней
 * ```
 *
 * Настоящие шина, проектор, `AccountHotState`, reconciler, matcher, план и
 * координатор; подменены только площадка (`FakeAccountVenueStateSource`) и
 * часы. Обёртка над настоящим reconciler-ом — только там, где нужно
 * вклиниться между его возвратом и записью health.
 */
import { describe, expect, it } from '@jest/globals';
import { AccountReconciliationVersionConflictError } from '@polymarket/account-state';
import {
  AccountReconciliationCoordinator,
  AccountReconciliationSourceError,
  type AccountReconciliationCoordinatorOptions,
  type AccountReconciliationRequestResult,
  type UnresolvedFill,
} from '../src/index.js';
import { AccountReconciliationHealthState } from '../src/health.js';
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
  venueOpenOrder,
} from './helpers/matcherFixtures.js';
import { ts } from './helpers/fixtures.js';
import { cash, reserved } from './helpers/planFixtures.js';
import { buildVenueRuntime, type VenueReconciliationRuntime } from './helpers/venueRuntime.js';

/** Площадка, совпадающая с аккаунтом «100 свободно, заявок нет». */
const CLEAN = venue({ collateral: '100' });
/** Внешняя живая заявка x на площадке: импорт + резерв 12 одной коррекцией. */
const EXTERNAL_ORDER = venue({ collateral: '100', openOrders: [venueOpenOrder({ id: 'x', price: '0.6', size: '20' })] });
/** Живая заявка, которую рантайм закоммитит сам: резерв 5. */
const LIVE = { id: 'live', price: '0.5', size: '10' } as const;
/** Площадка, видящая заявку LIVE. */
const WITH_LIVE = venue({ collateral: '100', openOrders: [venueOpenOrder(LIVE)] });

/** Аккаунт со 100 pUSD. */
async function cashAccount(): Promise<VenueReconciliationRuntime> {
  const runtime = buildVenueRuntime();
  await runtime.initializeAccount(ACCOUNT, cash('100'));
  return runtime;
}

/** Версия аккаунта; отсутствие аккаунта — дефект теста. */
function versionOf(runtime: VenueReconciliationRuntime): number {
  const account = runtime.view.getAccount(VENUE, ACCOUNT);
  if (account === undefined) throw new Error('fixture failed: account is not initialized');
  return account.version;
}

/** Что сделано и что подтверждено. */
function summary(result: AccountReconciliationRequestResult) {
  return result.ok
    ? { outcome: result.value.outcome, verified: result.value.verified, applied: result.value.appliedCorrections?.length ?? 0 }
    : { error: result.error.constructor.name, applied: result.appliedCorrections.length };
}

/**
 * Координатор над настоящим reconciler-ом рантайма с перехватом вызова.
 *
 * @param runtime - Рантайм
 * @param reconcile - Обёртка вызова настоящего reconciler-а
 * @param options - Пределы координатора
 * @returns Координатор
 */
function wrappedCoordinator(
  runtime: VenueReconciliationRuntime,
  reconcile: AccountReconciliationCoordinatorOptions['reconciler']['reconcile'],
  options: { maxConsecutiveVersionConflicts?: number } = {},
): AccountReconciliationCoordinator {
  return AccountReconciliationCoordinator.create({
    clock: runtime.clock,
    accountState: runtime.view,
    reconciler: { reconcile },
    ...options,
  });
}

describe('R1–R2. READY снимается сразу', () => {
  it('R1. READY → коррекция → DEGRADED (VERIFICATION_PENDING), пока проверочный проход ждёт площадку', async () => {
    const runtime = await cashAccount();
    runtime.source.account(ACCOUNT).setState(CLEAN);
    await runtime.coordinator.request(VENUE, ACCOUNT, 'STARTUP', SCOPE);
    expect(runtime.coordinator.health().get(VENUE, ACCOUNT).status).toBe('READY');

    runtime.source.account(ACCOUNT).setState(EXTERNAL_ORDER);
    const correctionRead = runtime.source.holdNext('getAccountState');
    const request = runtime.coordinator.request(VENUE, ACCOUNT, 'RECONNECT', SCOPE);
    await correctionRead.entered;
    // Проход только читает площадку: ничего не доказал и не опроверг.
    expect(runtime.coordinator.health().get(VENUE, ACCOUNT).status).toBe('READY');

    const verificationRead = runtime.source.holdNext('getAccountState');
    correctionRead.release();
    await verificationRead.entered;
    // Коррекция записана, проверочный проход висит на площадке: прежний READY
    // относится к версии, которой больше нет.
    expect(runtime.reconciledEvents).toHaveLength(1);
    expect(runtime.coordinator.health().get(VENUE, ACCOUNT)).toMatchObject({
      status: 'DEGRADED',
      incompleteReason: 'VERIFICATION_PENDING',
    });

    verificationRead.release();
    expect(summary(await request)).toEqual({ outcome: 'NO_OP', verified: true, applied: 1 });
    expect(runtime.coordinator.health().get(VENUE, ACCOUNT)).toMatchObject({
      status: 'READY',
      verifiedAccountVersion: versionOf(runtime),
    });
  });

  it('R2. дефект reconciler-а после READY → UNHEALTHY (RECONCILER_DEFECT), ожидающий отвергнут', async () => {
    const runtime = await cashAccount();
    runtime.source.account(ACCOUNT).setState(CLEAN);
    let explode = false;
    const coordinator = wrappedCoordinator(runtime, (venueId, accountId, scope) =>
      explode ? Promise.reject(new Error('reconciler defect')) : runtime.reconciler.reconcile(venueId, accountId, scope),
    );
    await coordinator.request(VENUE, ACCOUNT, 'STARTUP', SCOPE);
    expect(coordinator.health().get(VENUE, ACCOUNT).status).toBe('READY');

    explode = true;
    await expect(coordinator.request(VENUE, ACCOUNT, 'PERIODIC', SCOPE)).rejects.toThrow('reconciler defect');
    const health = coordinator.health().get(VENUE, ACCOUNT);
    expect(health).toMatchObject({ status: 'UNHEALTHY', failureCode: 'RECONCILER_DEFECT' });
    expect(health.failureReason).toContain('reconciler defect');
  });
});

describe('R3. READY привязан к подтверждённой версии', () => {
  it('READY пишет verifiedAccountVersion и verifiedScope прохода', async () => {
    const runtime = await cashAccount();
    runtime.source.account(ACCOUNT).setState(CLEAN);
    await runtime.coordinator.request(VENUE, ACCOUNT, 'STARTUP', SCOPE);

    const health = runtime.coordinator.health().get(VENUE, ACCOUNT);
    expect(health.status).toBe('READY');
    expect(health.verifiedAccountVersion).toBe(versionOf(runtime));
    expect(health.verifiedScope?.marketIds.map(String)).toEqual(SCOPE.marketIds.map(String));
    expect(health.verifiedScope?.assets).toEqual(SCOPE.assets);
  });

  it('живая мутация между возвратом прохода и записью health → не READY по старой версии; свежий проход подтверждает новую', async () => {
    const runtime = await cashAccount();
    runtime.source.account(ACCOUNT).setState(CLEAN);
    const passVersions: number[] = [];
    let mutate = true;
    const coordinator = wrappedCoordinator(runtime, async (venueId, accountId, scope) => {
      const pass = await runtime.reconciler.reconcile(venueId, accountId, scope);
      if (pass.ok) passVersions.push(pass.value.accountVersion);
      if (mutate) {
        mutate = false;
        // Проход уже вернул verified NO_OP на v1; живое событие успевает
        // раньше, чем координатор запишет health. Площадка видит ту же заявку.
        await runtime.commitOrder(ACCOUNT, localOrder(LIVE), reserved(cash('100'), '5'));
        runtime.source.account(ACCOUNT).setState(WITH_LIVE);
      }
      return pass;
    });

    const result = await coordinator.request(VENUE, ACCOUNT, 'STARTUP', SCOPE);

    // Первый проход подтвердил v1, но к записи health это уже не текущая
    // версия: координатор счёл это конфликтом и сделал свежий проход.
    expect(passVersions).toEqual([1, 2]);
    expect(summary(result)).toEqual({ outcome: 'NO_OP', verified: true, applied: 0 });
    expect(result.ok && result.value.accountVersion).toBe(2);
    expect(coordinator.health().get(VENUE, ACCOUNT)).toMatchObject({ status: 'READY', verifiedAccountVersion: 2 });
  });

  it('подтверждение устаревшей версии при исчерпанном пределе → Err(VersionConflict), READY не ставится', async () => {
    const runtime = await cashAccount();
    runtime.source.account(ACCOUNT).setState(CLEAN);
    const coordinator = wrappedCoordinator(
      runtime,
      async (venueId, accountId, scope) => {
        const pass = await runtime.reconciler.reconcile(venueId, accountId, scope);
        await runtime.commitOrder(ACCOUNT, localOrder(LIVE), reserved(cash('100'), '5'));
        return pass;
      },
      { maxConsecutiveVersionConflicts: 1 },
    );

    const result = await coordinator.request(VENUE, ACCOUNT, 'STARTUP', SCOPE);

    expect(!result.ok && result.error).toBeInstanceOf(AccountReconciliationVersionConflictError);
    const conflict = !result.ok ? (result.error as AccountReconciliationVersionConflictError) : undefined;
    expect([conflict?.expectedVersion, conflict?.actualVersion]).toEqual([1, 2]);
    expect(coordinator.health().get(VENUE, ACCOUNT).status).toBe('INITIALIZING');
    expect(coordinator.health().get(VENUE, ACCOUNT).verifiedAccountVersion).toBeUndefined();
  });
});

describe('R4. ограниченный scope — не проверка всего аккаунта', () => {
  it('позиция вне scope: collateral и заявки совпали, но READY нет (INCOMPLETE_SCOPE)', async () => {
    // Пример ревью: collateral 100/100, заявок нет, локально 20 UP, а UP в
    // scope не входит — баланс площадки по нему не запрошен.
    const runtime = buildVenueRuntime();
    await runtime.initializeAccount(ACCOUNT, portfolio({ available: '100', positions: [{ asset: UP, quantity: '20' }] }));
    runtime.source.account(ACCOUNT).setState(venue({ collateral: '100' }));

    const narrow = await runtime.coordinator.request(VENUE, ACCOUNT, 'STARTUP');

    expect(summary(narrow)).toEqual({ outcome: 'NO_OP', verified: false, applied: 0 });
    expect(narrow.ok && narrow.value.uncoveredPositions?.map(String)).toEqual([String(instrumentOf(UP))]);
    expect(narrow.ok && narrow.value.plan?.comparison.unverifiedAssets).toEqual([]);
    expect(runtime.coordinator.health().get(VENUE, ACCOUNT)).toMatchObject({
      status: 'DEGRADED',
      incompleteReason: 'INCOMPLETE_SCOPE',
    });
    expect(runtime.coordinator.health().get(VENUE, ACCOUNT).verifiedAccountVersion).toBeUndefined();
  });

  it('scope, покрывающий позицию: площадка без токенов — расхождение (DEFERRED), а не NO_OP', async () => {
    const runtime = buildVenueRuntime();
    await runtime.initializeAccount(ACCOUNT, portfolio({ available: '100', positions: [{ asset: UP, quantity: '20' }] }));
    runtime.source.account(ACCOUNT).setState(venue({ collateral: '100', balances: [[UP, '0'], [DOWN, '0']] }));

    const wide = await runtime.coordinator.request(VENUE, ACCOUNT, 'STARTUP', SCOPE);

    // Необъяснённая разница количества: инвентарь известен, лоты — нет.
    expect(summary(wide)).toEqual({ outcome: 'DEFERRED', verified: false, applied: 0 });
    expect(wide.ok && wide.value.plan?.deferred.map((item) => [item.mismatch.subject, item.reason])).toEqual([
      ['ASSET_QUANTITY', 'AWAITING_CONFIRMATION'],
    ]);
    expect(runtime.coordinator.health().get(VENUE, ACCOUNT)).toMatchObject({ status: 'DEGRADED', incompleteReason: 'DEFERRED' });
  });

  it('scope, покрывающий позицию: площадка подтверждает 20 UP → READY с этим покрытием', async () => {
    const runtime = buildVenueRuntime();
    await runtime.initializeAccount(ACCOUNT, portfolio({ available: '100', positions: [{ asset: UP, quantity: '20' }] }));
    runtime.source.account(ACCOUNT).setState(venue({ collateral: '100', balances: [[UP, '20'], [DOWN, '0']] }));

    const wide = await runtime.coordinator.request(VENUE, ACCOUNT, 'STARTUP', SCOPE);

    expect(summary(wide)).toEqual({ outcome: 'NO_OP', verified: true, applied: 0 });
    expect(wide.ok && wide.value.uncoveredPositions).toEqual([]);
    const health = runtime.coordinator.health().get(VENUE, ACCOUNT);
    expect(health.status).toBe('READY');
    expect(health.verifiedScope?.assets).toEqual(SCOPE.assets);
  });
});

describe('R5. scope запроса копируется при постановке в очередь', () => {
  it('вызывающий меняет свои массивы, пока запрос ждёт, — проход всё равно проверяет запрошенное', async () => {
    const runtime = await cashAccount();
    runtime.source.account(ACCOUNT).setState(CLEAN);
    const hold = runtime.source.holdNext('getAccountState');
    const first = runtime.coordinator.request(VENUE, ACCOUNT, 'STARTUP', SCOPE);
    await hold.entered;

    const marketIds = [MARKET_A, MARKET_B];
    const assets = [UP, DOWN, OTHER];
    const assetMarkets = [{ asset: OTHER, marketId: MARKET_B }];
    const second = runtime.coordinator.request(VENUE, ACCOUNT, 'MANUAL', { marketIds, assets, assetMarkets });
    // Запрос ещё в очереди: вызывающий переиспользует свои массивы.
    marketIds.pop();
    assets.splice(0, assets.length);
    assetMarkets[0]!.marketId = MARKET_A;
    hold.release();

    expect(summary(await first)).toEqual({ outcome: 'NO_OP', verified: true, applied: 0 });
    expect(summary(await second)).toEqual({ outcome: 'NO_OP', verified: true, applied: 0 });
    const queued = runtime.source.scopes[1];
    expect(queued?.marketIds.map(String)).toEqual([String(MARKET_A), String(MARKET_B)]);
    expect(queued?.assets).toEqual([UP, DOWN, OTHER]);
    expect(queued?.assetMarkets).toEqual([{ asset: OTHER, marketId: MARKET_B }]);
  });
});

describe('R6. отказ цепочки после записанной коррекции сообщает о ней', () => {
  it('коррекция записана, проверочный проход не прочитал площадку → Err(Source) с appliedCorrections', async () => {
    const runtime = await cashAccount();
    runtime.source.account(ACCOUNT).setState(EXTERNAL_ORDER);
    let calls = 0;
    const coordinator = wrappedCoordinator(runtime, (venueId, accountId, scope) => {
      calls += 1;
      if (calls === 2) runtime.source.fail('getAccountState');
      return runtime.reconciler.reconcile(venueId, accountId, scope);
    });

    const result = await coordinator.request(VENUE, ACCOUNT, 'RECONNECT', SCOPE);

    expect(summary(result)).toEqual({ error: 'AccountReconciliationSourceError', applied: 1 });
    expect(!result.ok && result.error).toBeInstanceOf(AccountReconciliationSourceError);
    expect(!result.ok && result.appliedCorrections[0]).toBe(runtime.reconciledEvents[0]);
    // Состояние действительно изменилось: заявка x импортирована.
    expect(runtime.view.getAccount(VENUE, ACCOUNT)?.openOrders().map((record) => String(record.order.id))).toEqual(['x']);
    expect(coordinator.health().get(VENUE, ACCOUNT)).toMatchObject({ status: 'UNHEALTHY', failureCode: 'SOURCE_FAILED' });
  });

  it('коррекция записана, серия конфликтов исчерпана → Err(VersionConflict) с appliedCorrections, READY нет', async () => {
    const runtime = await cashAccount();
    runtime.source.account(ACCOUNT).setState(EXTERNAL_ORDER);
    let calls = 0;
    const coordinator = wrappedCoordinator(
      runtime,
      async (venueId, accountId, scope) => {
        calls += 1;
        const pending = runtime.reconciler.reconcile(venueId, accountId, scope);
        // Проверочный проход: снимок уже снят, живое событие поднимает версию.
        if (calls === 2) await runtime.commitOrder(ACCOUNT, localOrder(LIVE), reserved(cash('100'), '17'));
        return pending;
      },
      { maxConsecutiveVersionConflicts: 1 },
    );

    const result = await coordinator.request(VENUE, ACCOUNT, 'RECONNECT', SCOPE);

    expect(summary(result)).toEqual({ error: 'AccountReconciliationVersionConflictError', applied: 1 });
    expect(!result.ok && result.appliedCorrections[0]).toBe(runtime.reconciledEvents[0]);
    expect(coordinator.health().get(VENUE, ACCOUNT)).toMatchObject({
      status: 'DEGRADED',
      incompleteReason: 'VERIFICATION_PENDING',
    });
  });

  it('отказ без записанных коррекций → appliedCorrections пуст, но есть', async () => {
    const runtime = await cashAccount();
    runtime.source.fail('getAccountState');

    const result = await runtime.coordinator.request(VENUE, ACCOUNT, 'STARTUP', SCOPE);

    expect(result.ok).toBe(false);
    expect(!result.ok && result.appliedCorrections).toEqual([]);
  });
});

describe('health хранит собственную копию списка неразобранных сделок', () => {
  const late: UnresolvedFill = { fill: fill({ id: 'late', size: '1' }), tradeStatus: 'CONFIRMED', reportedByLastPass: true };

  it('изменённый вызывающим список записанное не меняет', () => {
    const health = new AccountReconciliationHealthState();
    const fills = [late];
    health.recordUnresolvedFills(VENUE, ACCOUNT, fills);
    fills.push({ ...late, fill: fill({ id: 'other', size: '1' }) });
    expect(health.get(VENUE, ACCOUNT).unresolvedFills?.map((item) => String(item.fill.id))).toEqual(['late']);
  });

  it('список от статуса не зависит: ни успех, ни отказ его не трогают, пустой — убирает', () => {
    const health = new AccountReconciliationHealthState();
    health.recordUnresolvedFills(VENUE, ACCOUNT, [late]);
    expect(health.get(VENUE, ACCOUNT).status).toBe('INITIALIZING');
    health.recordSuccess(VENUE, ACCOUNT, { accountVersion: 7 }, ts(1_000));
    expect(health.get(VENUE, ACCOUNT)).toMatchObject({ status: 'READY', unresolvedFills: [late] });
    health.recordUnresolvedFills(VENUE, ACCOUNT, []);
    expect(health.get(VENUE, ACCOUNT)).toMatchObject({ status: 'READY', verifiedAccountVersion: 7 });
    expect(health.get(VENUE, ACCOUNT)).not.toHaveProperty('unresolvedFills');
  });
});
