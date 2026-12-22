/**
 * Сборка тестового рантайма ЦЕЛЕВОЙ сверки (`IAccountVenueStateSource`).
 *
 * @remarks
 * Всё НАСТОЯЩЕЕ, кроме площадки: шина `EventBus`, `AccountStateProjector` с
 * critical-подписками, `AccountHotState` (общий каркас `runtimeScaffold.ts`),
 * `AccountReconciler`,
 * `AccountReconciliationCoordinator`, matcher, план, доменные сущности и value
 * objects. Подменена только внешняя площадка — `FakeAccountVenueStateSource`
 * — и время (`PaperClock`: и metadata событий, и health читают одни часы).
 */
import type { ApplicationEvent, TradingAccountReconciledEvent } from '@polymarket/application-events';
import type { AccountStateProjector, AccountHotStateView } from '@polymarket/account-state';
import type { EventBus } from '@polymarket/event-bus';
import type { AccountId } from '@polymarket/ids';
import type { MessageMetadataGenerator } from '@polymarket/messages';
import type { Order } from '@polymarket/order';
import type { Portfolio } from '@polymarket/portfolio';
import type { PaperClock } from '@polymarket/time';
import {
  AccountReconciler,
  AccountReconciliationCoordinator,
  type PersistentDiscrepancyPolicy,
} from '../../src/index.js';
import { FakeAccountVenueStateSource } from './FakeAccountVenueStateSource.js';
import { buildRuntimeScaffold } from './runtimeScaffold.js';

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
 * @param options - Пределы координатора и политика подтверждения
 *   необъяснённых разниц (по умолчанию — политика пакета)
 * @returns Рантайм с пустым приватным состоянием и пустой площадкой
 */
export function buildVenueRuntime(
  { persistence, ...options }: {
    maxConsecutiveVersionConflicts?: number;
    maxVerificationPasses?: number;
    persistence?: PersistentDiscrepancyPolicy;
  } = {},
): VenueReconciliationRuntime {
  const scaffold = buildRuntimeScaffold();
  const source = new FakeAccountVenueStateSource();
  const reconciler = AccountReconciler.create({
    source,
    eventBus: scaffold.bus,
    accountState: scaffold.view,
    corrections: scaffold.projector,
    metadata: scaffold.metadata,
    collateralDecimals: 6,
    clock: scaffold.clock,
    ...(persistence === undefined ? {} : { persistence }),
  });
  const coordinator = AccountReconciliationCoordinator.create({
    reconciler,
    accountState: scaffold.view,
    clock: scaffold.clock,
    ...options,
  });
  return { ...scaffold, source, reconciler, coordinator };
}
