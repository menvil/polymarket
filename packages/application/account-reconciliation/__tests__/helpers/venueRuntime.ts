/**
 * Сборка тестового рантайма ЦЕЛЕВОЙ сверки (`IAccountVenueStateSource`).
 *
 * @remarks
 * Всё НАСТОЯЩЕЕ, кроме площадки: шина `EventBus`, `AccountStateProjector` с
 * critical-подписками, `AccountHotState`, `AccountReconciler`,
 * `AccountReconciliationCoordinator`, matcher, план, доменные сущности и value
 * objects. Подменена только внешняя площадка — `FakeAccountVenueStateSource`
 * — и время (`PaperClock`: и metadata событий, и health читают одни часы).
 */
import type { ApplicationEvent, TradingAccountReconciledEvent } from '@polymarket/application-events';
import { AccountStateProjector, type AccountHotStateView } from '@polymarket/account-state';
import { EventBus } from '@polymarket/event-bus';
import type { AccountId } from '@polymarket/ids';
import { MessageMetadataGenerator } from '@polymarket/messages';
import type { Order } from '@polymarket/order';
import type { Portfolio } from '@polymarket/portfolio';
import { PaperClock } from '@polymarket/time';
import { AccountReconciler, AccountReconciliationCoordinator } from '../../src/index.js';
import { FakeAccountVenueStateSource } from './FakeAccountVenueStateSource.js';
import { VENUE, silentLogger } from './fixtures.js';

/** Готовый рантайм целевой сверки. */
export interface VenueReconciliationRuntime {
  /** Настоящая шина */
  readonly bus: EventBus;
  /** Настоящий проектор (тесты INT-01 его останавливают) */
  readonly projector: AccountStateProjector;
  /** Read-only проекция приватного состояния */
  readonly view: AccountHotStateView;
  /** Управляемые часы */
  readonly clock: PaperClock;
  /** Генератор metadata */
  readonly metadata: MessageMetadataGenerator;
  /** Fake площадки */
  readonly source: FakeAccountVenueStateSource;
  /** Целевой reconciler */
  readonly reconciler: AccountReconciler;
  /** Координатор поверх целевого reconciler-а */
  readonly coordinator: AccountReconciliationCoordinator;
  /** Все `TRADING_ACCOUNT_RECONCILED`, дошедшие до шины, по порядку */
  readonly reconciledEvents: TradingAccountReconciledEvent[];
  /** Публикует живое событие и требует успеха */
  publishLive(event: ApplicationEvent): Promise<void>;
  /** Принимает аккаунт живым `TRADING_ACCOUNT_INITIALIZED` */
  initializeAccount(accountId: AccountId, initial: Portfolio): Promise<void>;
  /** Коммитит заявку живым `TRADING_ACCOUNT_ORDER_COMMITTED` */
  commitOrder(accountId: AccountId, order: Order, after: Portfolio): Promise<void>;
}

/**
 * Собирает рантайм целевой сверки.
 *
 * @param options - Пределы координатора
 * @returns Рантайм с пустым приватным состоянием и пустой площадкой
 */
export function buildVenueRuntime(
  options: { maxConsecutiveVersionConflicts?: number; maxVerificationPasses?: number } = {},
): VenueReconciliationRuntime {
  const clock = new PaperClock(new Date(1_000));
  const bus = new EventBus(silentLogger);
  const projector = AccountStateProjector.create(bus);
  projector.start();
  const metadata = new MessageMetadataGenerator({ clock });
  const source = new FakeAccountVenueStateSource();
  const reconciler = AccountReconciler.create({
    source,
    eventBus: bus,
    accountState: projector.state(),
    corrections: projector,
    metadata,
    collateralDecimals: 6,
  });
  const coordinator = AccountReconciliationCoordinator.create({ reconciler, clock, ...options });

  // Наблюдатель: НЕ critical и ничего не меняет — только считает коррекции.
  const reconciledEvents: TradingAccountReconciledEvent[] = [];
  bus.subscribe('TRADING_ACCOUNT_RECONCILED', (event) => {
    reconciledEvents.push(event as TradingAccountReconciledEvent);
  });

  const publishLive = async (event: ApplicationEvent): Promise<void> => {
    const published = await bus.publish(event);
    if (!published.ok) throw new Error(`expected Ok for ${event.type}, got ${String(published.error)}`);
  };

  return {
    bus,
    projector,
    view: projector.state(),
    clock,
    metadata,
    source,
    reconciler,
    coordinator,
    reconciledEvents,
    publishLive,
    initializeAccount: (accountId, initial) =>
      publishLive({
        type: 'TRADING_ACCOUNT_INITIALIZED',
        payload: { venueId: VENUE, accountId, portfolio: initial },
        metadata: metadata.nextRoot(),
      }),
    commitOrder: (accountId, order, after) =>
      publishLive({
        type: 'TRADING_ACCOUNT_ORDER_COMMITTED',
        payload: { venueId: VENUE, accountId, order, portfolio: after },
        metadata: metadata.nextRoot(),
      }),
  };
}
