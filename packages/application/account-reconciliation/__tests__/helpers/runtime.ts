/**
 * Сборка тестового рантайма TRANSITIONAL-сверки (старый порт
 * `IAccountReconciliationSource`).
 *
 * @remarks
 * Рантайм целевой сверки через `IAccountVenueStateSource` — `venueRuntime.ts`.
 * Этот сохранён ради регрессионных тестов старого пути до его удаления.
 *
 * Всё НАСТОЯЩЕЕ, кроме источника: шина `EventBus`, `AccountStateProjector` с
 * critical-подписками (общий каркас `runtimeScaffold.ts`),
 * `TransitionalAccountReconciler`, `AccountReconciliationCoordinator`.
 * Подмена шины или проектора заглушкой доказала бы работу заглушки, а не
 * контракта «reconciler → IEventBus → projector → AccountHotState».
 */
import type { ApplicationEvent, TradingAccountReconciledEvent } from '@polymarket/application-events';
import type { AccountHotStateView } from '@polymarket/account-state';
import type { EventBus } from '@polymarket/event-bus';
import type { AccountId } from '@polymarket/ids';
import type { MessageMetadataGenerator } from '@polymarket/messages';
import type { Order } from '@polymarket/order';
import type { Portfolio } from '@polymarket/portfolio';
import type { PaperClock } from '@polymarket/time';
import {
  AccountReconciliationCoordinator,
  TransitionalAccountReconciler,
} from '../../src/index.js';
import { FakeAccountReconciliationSource } from './FakeAccountReconciliationSource.js';
import { VENUE, portfolio } from './fixtures.js';
import { buildRuntimeScaffold } from './runtimeScaffold.js';

/** Готовый рантайм сверки. */
export interface ReconciliationRuntime {
  /** Настоящая шина; конкретный класс — ради `getStats()` в тестах очереди */
  readonly bus: EventBus;
  readonly view: AccountHotStateView;
  readonly clock: PaperClock;
  readonly metadata: MessageMetadataGenerator;
  readonly source: FakeAccountReconciliationSource;
  readonly reconciler: TransitionalAccountReconciler;
  readonly coordinator: AccountReconciliationCoordinator;
  /** Все `TRADING_ACCOUNT_RECONCILED`, дошедшие до шины, по порядку */
  readonly reconciledEvents: TradingAccountReconciledEvent[];
  /** Публикует живое событие и требует успеха */
  publishLive(event: ApplicationEvent): Promise<void>;
  /** Принимает аккаунт живым `TRADING_ACCOUNT_INITIALIZED` */
  initializeAccount(accountId: AccountId, initial?: Portfolio): Promise<void>;
  /** Коммитит заявку живым `TRADING_ACCOUNT_ORDER_COMMITTED` */
  commitOrder(accountId: AccountId, order: Order, after?: Portfolio): Promise<void>;
}

/**
 * Собирает рантайм.
 *
 * @param options - Предел конфликтов версий координатора
 * @returns Рантайм с пустым приватным состоянием и пустым источником
 */
export function buildRuntime(
  options: { maxConsecutiveVersionConflicts?: number } = {},
): ReconciliationRuntime {
  const scaffold = buildRuntimeScaffold();
  const source = new FakeAccountReconciliationSource();
  const reconciler = TransitionalAccountReconciler.create({
    source,
    eventBus: scaffold.bus,
    accountState: scaffold.view,
    metadata: scaffold.metadata,
  });
  const coordinator = AccountReconciliationCoordinator.create({
    reconciler,
    accountState: scaffold.view,
    clock: scaffold.clock,
    ...options,
  });

  return {
    bus: scaffold.bus,
    view: scaffold.view,
    clock: scaffold.clock,
    metadata: scaffold.metadata,
    source,
    reconciler,
    coordinator,
    reconciledEvents: scaffold.reconciledEvents,
    publishLive: scaffold.publishLive,
    initializeAccount: (accountId, initial) =>
      scaffold.initializeAccount(accountId, initial ?? portfolio({ accountId })),
    commitOrder: (accountId, order, after) =>
      scaffold.commitOrder(accountId, order, after ?? portfolio({ accountId, available: 9_935, reserved: 65 })),
  };
}

/**
 * Версия аккаунта в приватном состоянии.
 *
 * @param view - Проекция
 * @param accountId - Аккаунт
 * @returns Версия; отсутствие аккаунта — дефект теста
 */
export function versionOf(view: AccountHotStateView, accountId: AccountId): number {
  const account = view.getAccount(VENUE, accountId);
  if (account === undefined) throw new Error('fixture failed: account is not initialized');
  return account.version;
}

/**
 * Отдаёт управление, пока не отработают все уже поставленные микротаски.
 *
 * @remarks
 * Нужна, чтобы убедиться, что «ничего не произошло» — что координатор
 * действительно НЕ запустил второй проход, а не просто не успел.
 */
export async function flushMicrotasks(): Promise<void> {
  // `setImmediate` срабатывает только после опустошения очереди микротасок.
  await new Promise<void>((resolve) => setImmediate(resolve));
}
