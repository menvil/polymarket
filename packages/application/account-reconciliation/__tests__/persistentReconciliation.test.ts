/**
 * Устойчивые расхождения — сквозной путь: координатор, reconciler, настоящие
 * `EventBus`, `AccountStateProjector` и `AccountHotState`.
 *
 * @remarks
 * Подменены только площадка и часы. Номера в названиях — сценарии
 * спецификации MR #125. Интервал между проходами задаётся явно: свидетельством
 * считается не «второй вызов», а второе НЕЗАВИСИМОЕ наблюдение.
 */
import { beforeEach, describe, expect, it } from '@jest/globals';
import {
  AccountFillPrecedesBaselineError,
  type AccountRuntimeStateView,
} from '@polymarket/account-state';
import type { Fill } from '@polymarket/fill';
import type { AccountId } from '@polymarket/ids';
import type { Portfolio } from '@polymarket/portfolio';
import {
  AccountReconciliationVersionConflictError,
  type AccountReconciliationHealth,
  type AccountReconciliationRequestResult,
  type AccountVenueStateScope,
  type AuthoritativeAccountState,
} from '../src/index.js';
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
  ts,
  venue,
  venueFill,
  venueOpenOrder,
} from './helpers/matcherFixtures.js';
import { OBSERVED_FROM } from './helpers/persistence.js';
import { afterFill, reserved } from './helpers/planFixtures.js';
import { walletAccount } from './helpers/fixtures.js';
import { buildVenueRuntime, type VenueReconciliationRuntime } from './helpers/venueRuntime.js';

const MINUTE = 60_000;
const UP_ID = instrumentOf(UP);

let runtime: VenueReconciliationRuntime;

/** 8 лотов UP и 100 pUSD. */
const eight = (): Portfolio => portfolio({ available: '100', positions: [{ asset: UP, quantity: '8' }] });
const ups = (quantity: string, collateral = '100', more: Partial<Parameters<typeof venue>[0]> = {}): AuthoritativeAccountState =>
  venue({ collateral, balances: [[UP, quantity], [DOWN, '0']], ...more });

const account = (owner: AccountId = ACCOUNT): AccountRuntimeStateView => {
  const found = runtime.view.getAccount(VENUE, owner);
  if (found === undefined) throw new Error('fixture failed: account is not initialized');
  return found;
};
const health = (owner: AccountId = ACCOUNT): AccountReconciliationHealth => runtime.coordinator.health().get(VENUE, owner);
const world = (state: AuthoritativeAccountState, owner: AccountId = ACCOUNT): void => {
  runtime.source.account(owner).setState(state);
};
const wait = (ms: number): void => runtime.clock.tick(ms);

/** Сверка через координатор. */
const reconcile = (scope: AccountVenueStateScope = SCOPE, owner: AccountId = ACCOUNT): Promise<AccountReconciliationRequestResult> =>
  runtime.coordinator.request(VENUE, owner, 'PERIODIC', scope);

/** Причины отложенного последнего прохода. */
const deferral = (): readonly string[] => health().deferralReasons ?? [];

/** Живая сделка на `ms` после начала наблюдений. */
const trade = (id: string, side: 'BUY' | 'SELL', size: string, price: string, ms: number): Fill =>
  fill({ id, side, size, price, at: OBSERVED_FROM + ms });

/** Живой `TRADING_ACCOUNT_FILL_APPLIED` с портфелем, посчитанным producer-ом. */
const applyLive = (executed: Fill, after: Portfolio) =>
  runtime.bus.publish({ type: 'TRADING_ACCOUNT_FILL_APPLIED', payload: { fill: executed, portfolio: after }, metadata: runtime.metadata.nextRoot() });

beforeEach(async () => {
  runtime = buildVenueRuntime();
  runtime.clock.setTime(new Date(OBSERVED_FROM));
  await runtime.initializeAccount(ACCOUNT, eight());
});

describe('от первого расхождения до READY', () => {
  it('38–41. DEGRADED → подтверждение → одна атомарная коррекция → проверочный проход → READY → NO_OP', async () => {
    world(ups('10', '150'));
    const version = account().version;

    await reconcile();
    expect(health()).toMatchObject({ status: 'DEGRADED', incompleteReason: 'DEFERRED', deferralReasons: ['AWAITING_CONFIRMATION'] });
    expect(account().version).toBe(version);
    expect(runtime.source.calls.getAccountState).toBe(1);

    wait(2 * MINUTE);
    const second = await reconcile();
    // Деньги и токены — ОДНА мутация; затем отдельное чтение площадки.
    expect(account().version).toBe(version + 1);
    expect(runtime.reconciledEvents).toHaveLength(1);
    expect(runtime.source.calls.getAccountState).toBe(3);
    expect(account().portfolio.balance.total().value().toString()).toBe('150');
    expect(account().getPosition(UP_ID)?.quantity.value().toString()).toBe('10');
    expect(second.ok && second.value.outcome).toBe('NO_OP');
    expect(health()).toMatchObject({ status: 'READY', verifiedAccountVersion: version + 1 });

    wait(2 * MINUTE);
    const third = await reconcile();
    expect(third.ok && third.value.outcome).toBe('NO_OP');
    expect(account().version).toBe(version + 1);
    expect(runtime.reconciledEvents).toHaveLength(1);
  });

  it('коррекция записана, а проверочный проход ещё идёт — DEGRADED, не READY', async () => {
    world(ups('10'));
    await reconcile();
    wait(2 * MINUTE);
    // Первое чтение — подтверждающее, второе — проверочное.
    const first = runtime.source.holdNext('getAccountState');
    const requesting = reconcile();
    await first.entered;
    const verification = runtime.source.holdNext('getAccountState');
    first.release();
    await verification.entered;

    expect(account().getPosition(UP_ID)?.quantity.value().toString()).toBe('10');
    expect(health().status).toBe('DEGRADED');
    verification.release();
    await requesting;
    expect(health().status).toBe('READY');
  });

  it('42/46. неизвестное происхождение видно в следующем снимке аккаунта', async () => {
    world(ups('10'));
    await reconcile();
    wait(2 * MINUTE);
    await reconcile();

    const position = account().getPosition(UP_ID);
    expect(position?.costBasisStatus).toBe('PARTIAL');
    expect(position?.unattributedQuantity.value().toString()).toBe('2');
    expect(position?.averageEntryPrice).toBeUndefined();
    // READY — про текущие величины, а не про полноту истории.
    expect(health().status).toBe('READY');
  });

  it('48. устойчивая разница не порождает запросов: один вызов — одно чтение, пока нечего проверять', async () => {
    world(ups('10'));
    for (let index = 1; index <= 5; index += 1) {
      await reconcile();
      expect(runtime.source.calls.getAccountState).toBe(index);
      wait(5_000);
    }
    expect(runtime.reconciledEvents).toHaveLength(0);
  });
});

describe('что прерывает последовательность', () => {
  beforeEach(async () => {
    world(ups('10'));
    await reconcile();
    wait(2 * MINUTE);
  });

  /** Следующий обычный проход — снова ПЕРВОЕ наблюдение. */
  async function expectRestarted(): Promise<void> {
    await reconcile();
    expect(deferral()).toEqual(['AWAITING_CONFIRMATION']);
    expect(runtime.reconciledEvents).toHaveLength(0);
    wait(2 * MINUTE);
    await reconcile();
    expect(runtime.reconciledEvents).toHaveLength(1);
  }

  it('контроль: без помех этот же проход подтверждает', async () => {
    await reconcile();
    expect(runtime.reconciledEvents).toHaveLength(1);
  });

  it('4. величина изменилась', async () => {
    world(ups('11'));
    await expectRestarted();
  });

  it('5. расхождение исчезло и вернулось', async () => {
    world(ups('8'));
    await reconcile();
    expect(health().status).toBe('READY');
    world(ups('10'));
    wait(2 * MINUTE);
    await expectRestarted();
  });

  it('6. живая мутация аккаунта, даже не про этот актив', async () => {
    await runtime.commitOrder(ACCOUNT, localOrder({ id: 'o', price: '0.5', size: '10' }), reserved(eight(), '5'));
    world(ups('10', '100', { openOrders: [venueOpenOrder({ id: 'o', price: '0.5', size: '10' })] }));
    await expectRestarted();
  });

  it('7. другой scope', async () => {
    await reconcile({ marketIds: [MARKET_A], assets: [UP], assetMarkets: [{ asset: UP, marketId: MARKET_A }] });
    expect(runtime.reconciledEvents).toHaveLength(0);
    expect(deferral()).toEqual(['AWAITING_CONFIRMATION']);
  });

  it.each(['ERR', 'THROW'] as const)('8. отказ площадки (%s)', async (mode) => {
    runtime.source.fail('getAccountState', mode);
    await reconcile();
    expect(health().status).toBe('UNHEALTHY');
    runtime.source.recover('getAccountState');
    await expectRestarted();
  });

  it('9. конфликт версии во время прохода', async () => {
    const hold = runtime.source.holdNext('getAccountState');
    const passing = runtime.reconciler.reconcile(VENUE, ACCOUNT, SCOPE);
    await hold.entered;
    await runtime.commitOrder(ACCOUNT, localOrder({ id: 'o', price: '0.5', size: '10' }), reserved(eight(), '5'));
    world(ups('10', '100', { openOrders: [venueOpenOrder({ id: 'o', price: '0.5', size: '10' })] }));
    hold.release();
    const passed = await passing;
    expect(!passed.ok && passed.error).toBeInstanceOf(AccountReconciliationVersionConflictError);
    expect(runtime.reconciledEvents).toHaveLength(1); // опубликована и отвергнута CAS
    expect(account().getPosition(UP_ID)?.quantity.value().toString()).toBe('8');

    wait(2 * MINUTE);
    await reconcile();
    expect(deferral()).toEqual(['AWAITING_CONFIRMATION']);
    expect(runtime.reconciledEvents).toHaveLength(1);
  });

  it('13. рядом появилась сделка в полёте', async () => {
    world(ups('10', '100', { fills: [venueFill(trade('m', 'BUY', '2', '0.5', 0), 'MATCHED')] }));
    await reconcile();
    expect(runtime.reconciledEvents).toHaveLength(0);
    world(ups('10'));
    wait(2 * MINUTE);
    await expectRestarted();
  });
});

describe('границы подтверждения', () => {
  it('3. два прохода подряд — одно наблюдение', async () => {
    world(ups('10'));
    await reconcile();
    wait(MINUTE - 1);
    await reconcile();
    expect(runtime.reconciledEvents).toHaveLength(0);
    wait(1);
    await reconcile();
    expect(runtime.reconciledEvents).toHaveLength(1);
  });

  it('политика — параметр: три наблюдения', async () => {
    runtime = buildVenueRuntime({ persistence: { minObservations: 3, minIntervalMs: 1_000 } });
    runtime.clock.setTime(new Date(OBSERVED_FROM));
    await runtime.initializeAccount(ACCOUNT, eight());
    world(ups('10'));
    for (const expected of [0, 0, 1]) {
      await reconcile();
      expect(runtime.reconciledEvents).toHaveLength(expected);
      wait(1_000);
    }
  });

  it('12. аккаунты независимы: наблюдения одного другому не засчитываются', async () => {
    const other = walletAccount('0xabcdefabcdefabcdefabcdefabcdefabcdefabcd');
    await runtime.initializeAccount(other, portfolio({ accountId: other, available: '100' }));
    world(ups('10'));
    world(venue({ collateral: '150' }), other);

    await reconcile();
    wait(2 * MINUTE);
    await reconcile(SCOPE, other);
    expect(runtime.reconciledEvents).toHaveLength(0);
    await reconcile();
    expect(runtime.reconciledEvents).toHaveLength(1);
    expect(account(other).portfolio.balance.total().value().toString()).toBe('100');
  });

  it('15. заявка без ответа площадки отменённой не считается', async () => {
    await runtime.commitOrder(ACCOUNT, localOrder({ id: 'o', price: '0.5', size: '10' }), reserved(eight(), '5'));
    world(ups('10'));
    for (let index = 0; index < 4; index += 1) {
      await reconcile();
      wait(2 * MINUTE);
    }
    expect(runtime.reconciledEvents).toHaveLength(0);
    expect(account().orders().map(({ order }) => order.status)).toEqual(['OPEN']);
    expect(account().portfolio.balance.reserved().value().toString()).toBe('5');
    expect(deferral()).toContain('ORDER_STATE_UNKNOWN');
  });

  it('49. позиция вне scope: количество в scope исправлено, но READY нет, и деньги не тронуты', async () => {
    runtime = buildVenueRuntime();
    runtime.clock.setTime(new Date(OBSERVED_FROM));
    await runtime.initializeAccount(
      ACCOUNT,
      portfolio({ available: '100', positions: [{ asset: UP, quantity: '8' }, { asset: OTHER, quantity: '5' }] }),
    );
    world(ups('10'));
    await reconcile();
    wait(2 * MINUTE);
    await reconcile();
    expect(account().getPosition(UP_ID)?.quantity.value().toString()).toBe('10');
    expect(account().getPosition(instrumentOf(OTHER))?.quantity.value().toString()).toBe('5');
    expect(health()).toMatchObject({ status: 'DEGRADED', incompleteReason: 'INCOMPLETE_SCOPE' });

    world(ups('10', '150'));
    for (let index = 0; index < 3; index += 1) {
      wait(2 * MINUTE);
      await reconcile();
    }
    expect(account().portfolio.balance.total().value().toString()).toBe('100');
    expect(deferral()).toEqual(['ASSET_OUT_OF_SCOPE']);
  });
});

describe('гонки и доставка', () => {
  beforeEach(async () => {
    world(ups('10'));
    await reconcile();
    wait(2 * MINUTE);
  });

  it('43. аккаунт изменился между подтверждением и применением: CAS отвергает, принятое не записано', async () => {
    const hold = runtime.source.holdNext('getAccountState');
    const passing = runtime.reconciler.reconcile(VENUE, ACCOUNT, SCOPE);
    await hold.entered;
    const bought = trade('b', 'BUY', '1', '0.5', 2 * MINUTE);
    expect((await applyLive(bought, afterFill(eight(), bought))).ok).toBe(true);
    hold.release();

    expect((await passing).ok).toBe(false);
    expect(account().getPosition(UP_ID)?.quantity.value().toString()).toBe('9');
    expect(account().portfolio.baseline.instruments.size).toBe(0);
  });

  it('44. повторная доставка коррекции состояние не меняет', async () => {
    await reconcile();
    const version = account().version;
    const [event] = runtime.reconciledEvents;
    await runtime.bus.publish(event!);
    expect(account().version).toBe(version);
    expect(account().getPosition(UP_ID)?.quantity.value().toString()).toBe('10');
  });

  it('45. проектор не записал коррекцию: это отказ, а не успех', async () => {
    runtime.projector.stop();
    const result = await reconcile();
    expect(result.ok).toBe(false);
    expect(health().status).toBe('UNHEALTHY');
    expect(account().getPosition(UP_ID)?.quantity.value().toString()).toBe('8');

    // Отказ прервал последовательность: прежние наблюдения не переносятся.
    runtime.projector.start();
    wait(2 * MINUTE);
    await reconcile();
    expect(deferral()).toEqual(['AWAITING_CONFIRMATION']);
    expect(account().getPosition(UP_ID)?.quantity.value().toString()).toBe('8');
    wait(2 * MINUTE);
    await reconcile();
    expect(account().getPosition(UP_ID)?.quantity.value().toString()).toBe('10');
  });
});

describe('7. жизнь после коррекции', () => {
  beforeEach(async () => {
    world(ups('10'));
    await reconcile();
    wait(2 * MINUTE);
    await reconcile();
    expect(health().status).toBe('READY');
  });

  it('22/24. живая покупка и живая продажа из смешанного инвентаря; сверка согласна', async () => {
    const bought = trade('b', 'BUY', '4', '0.5', 3 * MINUTE);
    expect((await applyLive(bought, afterFill(account().portfolio, bought))).ok).toBe(true);
    expect(account().getPosition(UP_ID)?.attributedQuantity.value().toString()).toBe('12');

    const sold = trade('s', 'SELL', '5', '0.9', 4 * MINUTE);
    expect((await applyLive(sold, afterFill(account().portfolio, sold))).ok).toBe(true);
    const position = account().getPosition(UP_ID);
    // 4 токена куплены уже после наблюдения — их себестоимость известна.
    expect(position?.quantity.value().toString()).toBe('9');
    expect(position?.attributedQuantity.value().toString()).toBe('4');
    expect(position?.realizedPnLComplete).toBe(false);

    world(ups('9', '102.5', { fills: [venueFill(bought, 'CONFIRMED'), venueFill(sold, 'CONFIRMED')] }));
    wait(5 * MINUTE);
    await reconcile();
    expect(health().status).toBe('READY');
  });

  it('27. живая продажа ВСЕЙ смешанной позиции: итог инструмента неполон и после закрытия; её FAILED возвращает смешанную позицию', async () => {
    const sold = trade('all', 'SELL', '10', '0.9', 3 * MINUTE);
    const held = account().getPosition(UP_ID);
    expect((await applyLive(sold, afterFill(account().portfolio, sold))).ok).toBe(true);
    expect(account().getPosition(UP_ID)).toBeUndefined();
    expect(account().portfolio.balance.total().value().toString()).toBe('109');
    expect(account().portfolio.isRealizedPnLComplete(UP_ID)).toBe(false);

    // Площадка не провела сделку: деньги и токены прежние.
    world(ups('10', '100', { fills: [venueFill(sold, 'FAILED')] }));
    wait(5 * MINUTE);
    await reconcile();
    const restored = account().getPosition(UP_ID);
    expect(restored?.attributedQuantity.equals(held!.attributedQuantity)).toBe(true);
    expect(restored?.unattributedQuantity.value().toString()).toBe('2');
    expect(account().portfolio.balance.total().value().toString()).toBe('100');
    expect(account().getFill(sold.id)?.status).toBe('REVERTED');
    expect(health().status).toBe('READY');
  });

  it('28. живая опоздавшая покупка отвергнута; величины совпали — READY, а сделка видна неразобранной', async () => {
    const late = trade('late', 'BUY', '2', '0.5', MINUTE / 2);
    const published = await applyLive(late, afterFill(eight(), late));
    expect(published.ok).toBe(false);
    if (!published.ok) {
      expect((published.error as { context?: { originalError?: unknown } }).context?.originalError).toBeInstanceOf(AccountFillPrecedesBaselineError);
    }
    expect(account().getPosition(UP_ID)?.quantity.value().toString()).toBe('10');

    world(ups('10', '100', { fills: [venueFill(late, 'CONFIRMED')] }));
    for (let index = 0; index < 3; index += 1) {
      wait(2 * MINUTE);
      await reconcile();
    }
    expect(account().getPosition(UP_ID)?.quantity.value().toString()).toBe('10');
    // Не применена и обработанной не помечена — но и READY не держит вечно.
    expect(account().getFill(late.id)).toBeUndefined();
    expect(health()).toMatchObject({ status: 'READY', unresolvedFills: [late.id] });

    // Подтверждение без неё список очищает: он про последнюю сверку.
    world(ups('10'));
    await reconcile();
    expect(health().status).toBe('READY');
    expect(health()).not.toHaveProperty('unresolvedFills');
  });

  it('неразобранная сделка не прячет настоящего расхождения рядом', async () => {
    const late = trade('late', 'BUY', '2', '0.5', MINUTE / 2);
    world(ups('10', '150', { fills: [venueFill(late, 'CONFIRMED')] }));
    wait(MINUTE);
    await reconcile();
    expect(health()).toMatchObject({ status: 'DEGRADED', incompleteReason: 'DEFERRED' });
    expect([...deferral()].sort()).toEqual(['AWAITING_CONFIRMATION', 'FILL_PRECEDES_BASELINE']);
  });

  it('сделка сразу после коррекции — обычная живая: ни округление времени до секунды, ни спешащие часы её не отвергают', async () => {
    // Коррекция записана на 120-й секунде наших часов; площадка датирует
    // сделку 100-й: её часы отстают на 20 секунд.
    const next = trade('next', 'BUY', '2', '0.5', 100_000);
    expect((await applyLive(next, afterFill(account().portfolio, next))).ok).toBe(true);
    expect(account().getPosition(UP_ID)?.quantity.value().toString()).toBe('12');
    expect(account().getPosition(UP_ID)?.attributedQuantity.value().toString()).toBe('10');

    world(ups('12', '99', { fills: [venueFill(next, 'CONFIRMED')] }));
    wait(MINUTE);
    await reconcile();
    expect(health().status).toBe('READY');
  });

  it('отвергнутая живая сделка, которой в принятой величине НЕ было, доходит через сверку — с ценой и один раз', async () => {
    // Исполнена до границы, а в баланс площадки попала уже после подтверждения.
    const edge = trade('edge', 'BUY', '2', '0.5', MINUTE / 2);
    // Producer не может даже посчитать портфель: домен отвергает раньше шины.
    expect(() => afterFill(account().portfolio, edge)).toThrow('may already be counted');

    world(ups('12', '99', { fills: [venueFill(edge, 'CONFIRMED')] }));
    wait(MINUTE);
    await reconcile();
    const position = account().getPosition(UP_ID);
    expect(position?.quantity.value().toString()).toBe('12');
    expect(position?.attributedQuantity.value().toString()).toBe('10');
    expect(account().getFill(edge.id)?.status).toBe('CONFIRMED');
    expect(health().status).toBe('READY');
  });

  it('второе принятие сдвигает границу дальше', async () => {
    world(ups('7'));
    wait(MINUTE);
    await reconcile();
    wait(2 * MINUTE);
    await reconcile();
    expect(account().getPosition(UP_ID)?.unattributedQuantity.value().toString()).toBe('7');
    expect(account().portfolio.baseline.instruments.get(UP_ID)?.observedAt.equals(ts(OBSERVED_FROM + 4 * MINUTE))).toBe(true);
    expect(health().status).toBe('READY');
  });
});

describe('рынки вне scope и сделки в пути', () => {
  const start = async (from: Portfolio): Promise<void> => {
    runtime = buildVenueRuntime();
    runtime.clock.setTime(new Date(OBSERVED_FROM));
    await runtime.initializeAccount(ACCOUNT, from);
  };
  /** Два наблюдения с интервалом политики. */
  const twice = async (scope: AccountVenueStateScope = SCOPE): Promise<void> => {
    await reconcile(scope);
    wait(2 * MINUTE);
    await reconcile(scope);
  };
  const WIDE: AccountVenueStateScope = {
    marketIds: [MARKET_A, MARKET_B],
    assets: [UP, DOWN, OTHER],
    assetMarkets: [...SCOPE.assetMarkets!, { asset: OTHER, marketId: MARKET_B }],
  };
  const elsewhere = (id: string, side: 'BUY' | 'SELL', price: string, ms: number): Fill =>
    fill({ id, side, size: '10', price, asset: OTHER, market: MARKET_B, at: OBSERVED_FROM + ms });

  it('рынок добавлен в scope после принятия денег: его старые сделки READY не держат', async () => {
    await start(portfolio({ available: '100' }));
    world(ups('0', '101')); // купил и продал на рынке B: +1, а рынок не запрошен
    await twice();
    expect(account().portfolio.balance.total().value().toString()).toBe('101');

    const bought = elsewhere('b', 'BUY', '0.5', -9 * MINUTE);
    const sold = elsewhere('s', 'SELL', '0.6', -8 * MINUTE);
    const wide = (fills: readonly Fill[]): AuthoritativeAccountState =>
      venue({ collateral: '101', balances: [[UP, '0'], [DOWN, '0'], [OTHER, '0']], fills: fills.map((item) => venueFill(item, 'CONFIRMED')) });
    world(wide([bought, sold]));
    await reconcile(WIDE);
    expect(health()).toMatchObject({ status: 'READY', unresolvedFills: [bought.id, sold.id] });
    expect(account().portfolio.balance.total().value().toString()).toBe('101');
  });

  it('…но если баланс актива такой сделки не запрошен, READY нет: совпало не всё', async () => {
    await start(portfolio({ available: '100' }));
    world(ups('0', '95'));
    await twice();
    world(ups('0', '95', { fills: [venueFill(elsewhere('b', 'BUY', '0.5', -9 * MINUTE), 'CONFIRMED')] }));
    await reconcile({ ...SCOPE, marketIds: [MARKET_A, MARKET_B] });
    expect(health()).toMatchObject({ status: 'DEGRADED', deferralReasons: ['FILL_PRECEDES_BASELINE'] });
  });

  it('настоящая покупка ложится в позицию, которую открыла сама коррекция', async () => {
    await start(portfolio({ available: '100' }));
    world(ups('10'));
    await twice();
    const bought = trade('b', 'BUY', '2', '0.5', MINUTE / 2);
    world(ups('12', '99', { fills: [venueFill(bought, 'CONFIRMED')] }));
    wait(MINUTE);
    await reconcile();
    expect(account().getPosition(UP_ID)?.quantity.value().toString()).toBe('12');
    expect(account().getPosition(UP_ID)?.attributedQuantity.value().toString()).toBe('2');
    expect(health().status).toBe('READY');
  });

  it('выручка в пути с рынка вне scope: депозит рядом её не стирает', async () => {
    const held = portfolio({ available: '100', positions: [{ asset: OTHER, quantity: '10' }] });
    await start(held);
    const sold = elsewhere('s', 'SELL', '0.9', 1_000);
    expect((await applyLive(sold, afterFill(held, sold))).ok).toBe(true);

    world(ups('0', '150')); // депозит 50, а 9 ещё не дошли
    for (let index = 0; index < 3; index += 1) {
      wait(2 * MINUTE);
      await reconcile();
    }
    expect(account().portfolio.balance.total().value().toString()).toBe('109');
    expect(health()).toMatchObject({ status: 'DEGRADED', deferralReasons: ['FILL_IN_FLIGHT'] });

    // Дошли: сделка финальна, и депозит подтверждается ровно на 50.
    await runtime.bus.publish({ type: 'TRADING_ACCOUNT_FILL_CONFIRMED', payload: { fill: sold }, metadata: runtime.metadata.nextRoot() });
    world(ups('0', '159'));
    await twice();
    expect(account().portfolio.balance.total().value().toString()).toBe('159');
    expect(health().status).toBe('READY');
  });

  it('пропущенная покупка на незапрошенном рынке не становится инвентарём без цены', async () => {
    await start(portfolio({ available: '100' }));
    world(venue({ collateral: '95', balances: [[UP, '10']] }));
    await twice({ marketIds: [], assets: [UP] });
    expect(account().getPosition(UP_ID)).toBeUndefined();
    expect(deferral()).toEqual(['ASSET_MARKET_NOT_QUERIED']);

    // Рынок запрошен — и видна настоящая сделка с ценой.
    world(ups('10', '95', { fills: [venueFill(trade('b', 'BUY', '10', '0.5', -MINUTE), 'CONFIRMED')] }));
    await reconcile();
    expect(account().getPosition(UP_ID)?.averageEntryPrice?.value().toString()).toBe('0.5');
    expect(health().status).toBe('READY');
  });

  it('перевод совпал размером с отвергнутой покупкой: количество сходится, покупка не «доказывается»', async () => {
    await start(eight());
    world(ups('10'));
    await twice();
    const late = trade('late', 'BUY', '2', '0.5', -MINUTE);
    world(ups('12', '100', { fills: [venueFill(late, 'CONFIRMED')] }));
    wait(MINUTE);
    await twice();
    expect(account().getPosition(UP_ID)?.quantity.value().toString()).toBe('12');
    expect(account().getPosition(UP_ID)?.attributedQuantity.value().toString()).toBe('8');
    expect(account().getFill(late.id)).toBeUndefined();
    expect(health()).toMatchObject({ status: 'READY', unresolvedFills: [late.id] });
  });
});

describe('неразобранная старая сделка не портит следующие', () => {
  it('старые покупка и продажа нового рынка видны всегда; пропущенная потом сделка всё равно импортируется', async () => {
    runtime = buildVenueRuntime();
    runtime.clock.setTime(new Date(OBSERVED_FROM));
    await runtime.initializeAccount(ACCOUNT, portfolio({ available: '100' }));
    const old = [trade('b', 'BUY', '10', '0.5', -9 * MINUTE), trade('s', 'SELL', '10', '0.6', -8 * MINUTE)];
    // Рынок ещё не запрошен: видны только деньги.
    const blind: AccountVenueStateScope = { marketIds: [], assets: [] };
    world(venue({ collateral: '101', balances: [] }));
    await reconcile(blind);
    wait(2 * MINUTE);
    await reconcile(blind);

    world(ups('0', '101', { fills: old.map((item) => venueFill(item, 'CONFIRMED')) }));
    await reconcile();
    expect(health()).toMatchObject({ status: 'READY', unresolvedFills: old.map(({ id }) => id) });

    const live = trade('n', 'BUY', '3', '0.5', 3 * MINUTE);
    expect((await applyLive(live, afterFill(account().portfolio, live))).ok).toBe(true);
    const missed = trade('m', 'BUY', '2', '0.5', 4 * MINUTE);
    world(ups('5', '98.5', { fills: [...old, live, missed].map((item) => venueFill(item, 'CONFIRMED')) }));
    wait(3 * MINUTE);
    await reconcile();
    expect(account().getPosition(UP_ID)?.averageEntryPrice?.value().toString()).toBe('0.5');
    expect(account().getPosition(UP_ID)?.quantity.value().toString()).toBe('5');
    expect(health()).toMatchObject({ status: 'READY', unresolvedFills: old.map(({ id }) => id) });
  });

  it('отвергнутая живая сделка своей заявки и депозит: прогресс заявки её доказывает, аккаунт сходится', async () => {
    runtime = buildVenueRuntime();
    runtime.clock.setTime(new Date(OBSERVED_FROM));
    const order = { id: 'o', price: '0.5', size: '10' };
    await runtime.initializeAccount(ACCOUNT, eight());
    await runtime.commitOrder(ACCOUNT, localOrder(order), reserved(eight(), '5'));
    world(ups('10', '100', { openOrders: [venueOpenOrder(order)] }));
    await reconcile();
    wait(2 * MINUTE);
    await reconcile();
    expect(health().status).toBe('READY');

    const own = fill({ id: 'own', orderId: 'o', side: 'BUY', size: '2', price: '0.5', at: OBSERVED_FROM + MINUTE / 2 });
    world(ups('12', '149', { openOrders: [venueOpenOrder({ ...order, filled: '2' })], fills: [venueFill(own, 'CONFIRMED')] }));
    wait(MINUTE);
    await reconcile();
    expect(health().status).toBe('DEGRADED');
    wait(2 * MINUTE);
    await reconcile();
    const { portfolio: settled } = account();
    expect(settled.balance.total().value().toString()).toBe('149');
    expect(settled.balance.reserved().value().toString()).toBe('4');
    expect(account().getPosition(UP_ID)?.quantity.value().toString()).toBe('12');
    expect(account().getPosition(UP_ID)?.attributedQuantity.value().toString()).toBe('10');
    expect(health().status).toBe('READY');
    expect(health()).not.toHaveProperty('unresolvedFills');
  });
});
