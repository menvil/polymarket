/**
 * Общий каркас тестовых рантаймов сверки: часы, шина, проектор, metadata,
 * наблюдатель коррекций и публикация живых событий.
 *
 * @remarks
 * Оба рантайма — целевой (`venueRuntime.ts`) и transitional (`runtime.ts`) —
 * отличаются только источником и reconciler-ом. Всё остальное собирается
 * здесь, чтобы изменение проводки шины или проектора делалось в одном месте.
 *
 * Всё НАСТОЯЩЕЕ: `EventBus`, `AccountStateProjector` с critical-подписками,
 * `AccountHotState`. Время — только `PaperClock`: и metadata событий, и health
 * координатора читают одни управляемые часы.
 */
import type { ApplicationEvent, TradingAccountReconciledEvent } from '@polymarket/application-events';
import { AccountStateProjector, type AccountHotStateView } from '@polymarket/account-state';
import { EventBus } from '@polymarket/event-bus';
import type { AccountId } from '@polymarket/ids';
import { MessageMetadataGenerator } from '@polymarket/messages';
import type { Order } from '@polymarket/order';
import type { Portfolio } from '@polymarket/portfolio';
import { PaperClock } from '@polymarket/time';
import { VENUE, silentLogger } from './fixtures.js';

/** Каркас рантайма без источника и reconciler-а. */
export interface RuntimeScaffold {
  /** Настоящая шина; конкретный класс — ради `getStats()` в тестах очереди */
  readonly bus: EventBus;
  /** Настоящий проектор (тесты INT-01 его останавливают) */
  readonly projector: AccountStateProjector;
  /** Read-only проекция приватного состояния */
  readonly view: AccountHotStateView;
  /** Управляемые часы */
  readonly clock: PaperClock;
  /** Генератор metadata */
  readonly metadata: MessageMetadataGenerator;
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
 * Собирает каркас: часы, шину, запущенный проектор и наблюдатель коррекций.
 *
 * @returns Каркас с пустым приватным состоянием
 *
 * @example
 * ```typescript
 * const scaffold = buildRuntimeScaffold();
 * await scaffold.initializeAccount(accountId, portfolio);
 * ```
 */
export function buildRuntimeScaffold(): RuntimeScaffold {
  const clock = new PaperClock(new Date(1_000));
  const bus = new EventBus(silentLogger);
  const projector = AccountStateProjector.create(bus);
  projector.start();
  const metadata = new MessageMetadataGenerator({ clock });

  // Наблюдатель: НЕ critical и ничего не меняет — только считает, сколько
  // коррекций реально дошло до шины.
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
