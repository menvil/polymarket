/**
 * Перевод исхода шины в исход прохода (stub-шина) — для обоих reconciler-ов.
 *
 * @remarks
 * Здесь проверяется только классификация: что reconciler делает с каждым
 * исходом `publishConfirmed()`. Шина — stub, всё остальное настоящее:
 * приватное состояние наполнено живыми событиями по отдельной шине, источник
 * — fake. Поведение настоящей шины — в `confirmedDelivery.test.ts`.
 *
 * Пути решают по-разному: transitional — по ответу шины для своего события,
 * целевой `AccountReconciler` — по исходу проектора для своего `messageId`
 * (ответ шины говорит только, обработано ли событие). Поэтому у целевого
 * пути свой набор случаев: stub-шина до проектора событие не доносит, и
 * исход проектора задаётся stub-представлением.
 */
import { describe, expect, it } from '@jest/globals';
import type { ApplicationEvent } from '@polymarket/application-events';
import {
  AccountNotInitializedError,
  type AccountCorrectionApplication,
  type AccountCorrectionResultView,
} from '@polymarket/account-state';
import { CriticalHandlerError, QueueOverflowError } from '@polymarket/errors/event-bus';
import type { IEventBus } from '@polymarket/event-bus';
import type { MessageId } from '@polymarket/ids';
import type { MessageMetadataGenerator } from '@polymarket/messages';
import { Err, Ok } from '@polymarket/result';
import {
  AccountReconciler,
  TransitionalAccountReconciler,
  AccountReconciliationCoordinator,
  AccountReconciliationCorrectionNotAppliedError,
  AccountReconciliationPublishError,
  AccountReconciliationValidationError,
  AccountReconciliationVersionConflictError,
  DEFAULT_MAX_VERIFICATION_PASSES,
} from '../src/index.js';
import { VENUE, portfolio, walletAccount } from './helpers/fixtures.js';
import { ACCOUNT, SCOPE, venue, venueOpenOrder } from './helpers/matcherFixtures.js';
import { cash } from './helpers/planFixtures.js';
import { buildRuntime } from './helpers/runtime.js';
import { buildVenueRuntime } from './helpers/venueRuntime.js';

/**
 * Шина, отвечающая на `publishConfirmed` заданным образом.
 *
 * @param publishConfirmed - Что вернуть (или бросить) на подтверждённую публикацию
 * @returns `IEventBus`, у которого настоящий только `publishConfirmed`
 *
 * @remarks
 * Обычный `publish` бросает: reconciler обязан публиковать коррекцию ТОЛЬКО
 * подтверждённым путём, и тест, прошедший через `publish`, должен упасть.
 */
function stubBus(
  publishConfirmed: (event: ApplicationEvent) => ReturnType<IEventBus['publishConfirmed']>,
): IEventBus {
  return {
    publish: () => {
      throw new Error('reconciler must not use plain publish(): corrections go through publishConfirmed()');
    },
    publishConfirmed,
    publishAll: () => Promise.resolve(Ok(undefined)),
    subscribe: () => () => undefined,
  };
}

/**
 * Рантайм с принятым аккаунтом и reconciler поверх stub-шины.
 *
 * @param bus - Шина для публикации коррекции
 * @returns Reconciler, координатор и аккаунт
 */
async function setup(bus: IEventBus) {
  const runtime = buildRuntime();
  const accountId = walletAccount();
  await runtime.initializeAccount(accountId);
  runtime.source.account(accountId).setPortfolio(portfolio({ accountId }));
  const reconciler = TransitionalAccountReconciler.create({
    source: runtime.source,
    eventBus: bus,
    accountState: runtime.view,
    metadata: runtime.metadata,
  });
  const coordinator = AccountReconciliationCoordinator.create({ reconciler, accountState: runtime.view, clock: runtime.clock });
  return { runtime, accountId, reconciler, coordinator };
}

describe('исход публикации (TRANSITIONAL)', () => {
  it('переполнение очереди → PublishError, health UNHEALTHY PUBLISH_FAILED', async () => {
    const overflow = new QueueOverflowError('EventBus queue overflow (1): cannot enqueue x');
    const { accountId, coordinator } = await setup(stubBus(() => Promise.resolve(Err(overflow))));

    const result = await coordinator.request(VENUE, accountId, 'STARTUP');

    const error = !result.ok ? result.error : undefined;
    expect(error).toBeInstanceOf(AccountReconciliationPublishError);
    expect((error as AccountReconciliationPublishError).originalError).toBe(overflow);
    const health = coordinator.health().get(VENUE, accountId);
    expect(health.status).toBe('UNHEALTHY');
    expect(health.failureCode).toBe('PUBLISH_FAILED');
  });

  it('исключение из publish не выходит наружу → PublishError', async () => {
    const boom = new Error('bus invariant violated');
    const { accountId, reconciler } = await setup(stubBus(() => Promise.reject(boom)));

    const pass = await reconciler.reconcile(VENUE, accountId);

    const error = !pass.ok ? pass.error : undefined;
    expect(error).toBeInstanceOf(AccountReconciliationPublishError);
    expect((error as AccountReconciliationPublishError).originalError).toBe(boom);
  });

  it('critical-ошибка на ДРУГОМ событии drain’а — не отказ состояния, а PublishError', async () => {
    const foreign = new CriticalHandlerError('Critical handler failed', {
      context: {
        eventType: 'TRADING_ACCOUNT_ORDER_COMMITTED',
        messageId: 'foreign-message',
        originalError: new Error('x'),
      },
    });
    const { accountId, reconciler } = await setup(stubBus(() => Promise.resolve(Err(foreign))));

    const pass = await reconciler.reconcile(VENUE, accountId);

    expect(!pass.ok && pass.error).toBeInstanceOf(AccountReconciliationPublishError);
  });

  it.each([
    ['конфликт версий', () => new AccountReconciliationVersionConflictError(VENUE, walletAccount(), 1, 2)],
    ['отказ состояния', () => new Error('order identity conflict')],
  ])(
    'чужой TRADING_ACCOUNT_RECONCILED (%s) в нашем drain’е — PublishError, а не наш диагноз',
    async (_kind, makeOriginal) => {
      // Коррекция другого аккаунта отвергнута в drain'е, которым владеет наша
      // публикация: тип тот же, identity сообщения — чужая.
      const foreign = new CriticalHandlerError('Critical handler failed', {
        context: {
          eventType: 'TRADING_ACCOUNT_RECONCILED',
          messageId: 'another-reconciliation',
          originalError: makeOriginal(),
        },
      });
      const { accountId, reconciler } = await setup(stubBus(() => Promise.resolve(Err(foreign))));

      const pass = await reconciler.reconcile(VENUE, accountId);

      expect(!pass.ok && pass.error).toBeInstanceOf(AccountReconciliationPublishError);
      expect(!pass.ok && (pass.error as AccountReconciliationPublishError).originalError).toBe(foreign);
    },
  );

  it('конфликт версий НАШЕГО события распознаётся по КЛАССУ, а не по тексту', async () => {
    // Сообщение нарочно не содержит ничего похожего на «stale»/«version».
    const conflict = new AccountReconciliationVersionConflictError(VENUE, walletAccount(), 1, 2);
    Object.defineProperty(conflict, 'message', { value: 'something unrelated' });
    const { accountId, reconciler } = await setup(
      stubBus((event) =>
        Promise.resolve(
          Err(
            new CriticalHandlerError('Critical handler failed', {
              context: {
                eventType: event.type,
                messageId: event.metadata.messageId,
                originalError: conflict,
              },
            }),
          ),
        ),
      ),
    );

    const pass = await reconciler.reconcile(VENUE, accountId);

    expect(!pass.ok && pass.error).toBe(conflict);
  });
});

/**
 * Исходы проектора, которые задаёт тест: по `messageId` опубликованного события.
 *
 * @remarks
 * Stub-шина событие до проектора не доносит, поэтому исход проектора для
 * ЭТОГО события тест задаёт сам — так проверяется именно классификация
 * целевого пути, а не работа проектора (её проверяют `correctionResults` и
 * `authoritativePass`).
 */
class StubCorrections implements AccountCorrectionResultView {
  private readonly _results = new Map<string, AccountCorrectionApplication>();

  /** Задаёт исход для события. */
  public set(messageId: MessageId, application: AccountCorrectionApplication): void {
    this._results.set(String(messageId), application);
  }

  /** {@inheritDoc AccountCorrectionResultView.correctionResult} */
  public correctionResult(messageId: MessageId): AccountCorrectionApplication | undefined {
    return this._results.get(String(messageId));
  }
}

/**
 * Целевой reconciler поверх stub-шины: аккаунт 100 pUSD, на площадке внешняя
 * живая заявка — план строит коррекцию.
 *
 * @param bus - Шина для публикации коррекции
 * @param options - Исходы проектора и генератор metadata вместо настоящего
 * @returns Reconciler, координатор и рантайм
 */
async function setupTarget(
  bus: IEventBus,
  options: { corrections?: AccountCorrectionResultView; metadata?: MessageMetadataGenerator } = {},
) {
  const runtime = buildVenueRuntime();
  await runtime.initializeAccount(ACCOUNT, cash('100'));
  runtime.source
    .account(ACCOUNT)
    .setState(venue({ collateral: '100', openOrders: [venueOpenOrder({ id: 'x', price: '0.6', size: '20' })] }));
  const reconciler = AccountReconciler.create({
    source: runtime.source,
    eventBus: bus,
    accountState: runtime.view,
    corrections: options.corrections ?? runtime.projector,
    metadata: options.metadata ?? runtime.metadata,
    collateralDecimals: 6,
    clock: runtime.clock,
  });
  const coordinator = AccountReconciliationCoordinator.create({ reconciler, accountState: runtime.view, clock: runtime.clock });
  return { runtime, reconciler, coordinator };
}

/**
 * Critical-отказ шины для заданного события.
 *
 * @param event - Событие, обработчик которого упал
 * @param originalError - Что бросил обработчик
 * @returns `CriticalHandlerError` с identity этого события
 */
function criticalFor(event: ApplicationEvent, originalError: unknown): CriticalHandlerError {
  return new CriticalHandlerError('Critical handler failed', {
    context: { eventType: event.type, messageId: event.metadata.messageId, originalError },
  });
}

describe('исход публикации (целевой AccountReconciler: решает проектор)', () => {
  it('переполнение очереди, исхода проектора нет → PublishError, health UNHEALTHY PUBLISH_FAILED', async () => {
    const overflow = new QueueOverflowError('EventBus queue overflow (1): cannot enqueue x');
    const { coordinator } = await setupTarget(stubBus(() => Promise.resolve(Err(overflow))));

    const result = await coordinator.request(VENUE, ACCOUNT, 'STARTUP', SCOPE);

    const error = !result.ok ? result.error : undefined;
    expect(error).toBeInstanceOf(AccountReconciliationPublishError);
    expect((error as AccountReconciliationPublishError).originalError).toBe(overflow);
    expect(coordinator.health().get(VENUE, ACCOUNT)).toMatchObject({ status: 'UNHEALTHY', failureCode: 'PUBLISH_FAILED' });
  });

  it('исключение из publishConfirmed не выходит наружу → PublishError', async () => {
    const boom = new Error('bus invariant violated');
    const { reconciler } = await setupTarget(stubBus(() => Promise.reject(boom)));

    const pass = await reconciler.reconcile(VENUE, ACCOUNT, SCOPE);

    const error = !pass.ok ? pass.error : undefined;
    expect(error).toBeInstanceOf(AccountReconciliationPublishError);
    expect((error as AccountReconciliationPublishError).originalError).toBe(boom);
  });

  it('сборка metadata бросила → PublishError, публикации нет', async () => {
    const boom = new Error('clock is broken');
    let published = 0;
    const metadata = {
      nextRoot: () => {
        throw boom;
      },
    } as unknown as MessageMetadataGenerator;
    const { reconciler } = await setupTarget(
      stubBus(() => {
        published += 1;
        return Promise.resolve(Ok(undefined));
      }),
      { metadata },
    );

    const pass = await reconciler.reconcile(VENUE, ACCOUNT, SCOPE);

    expect(!pass.ok && (pass.error as AccountReconciliationPublishError).originalError).toBe(boom);
    expect(published).toBe(0);
  });

  it('critical-ошибка ДРУГОГО события drain’а, исхода проектора нет → PublishError', async () => {
    const foreign = new CriticalHandlerError('Critical handler failed', {
      context: { eventType: 'TRADING_ACCOUNT_RECONCILED', messageId: 'another-reconciliation', originalError: new Error('x') },
    });
    const { reconciler } = await setupTarget(stubBus(() => Promise.resolve(Err(foreign))));

    const pass = await reconciler.reconcile(VENUE, ACCOUNT, SCOPE);

    expect(!pass.ok && (pass.error as AccountReconciliationPublishError).originalError).toBe(foreign);
  });

  it('шина Ok, исхода проектора нет → CorrectionNotApplied, health UNHEALTHY CORRECTION_NOT_APPLIED', async () => {
    const { coordinator } = await setupTarget(stubBus(() => Promise.resolve(Ok(undefined))));

    const result = await coordinator.request(VENUE, ACCOUNT, 'STARTUP', SCOPE);

    expect(!result.ok && result.error).toBeInstanceOf(AccountReconciliationCorrectionNotAppliedError);
    expect(coordinator.health().get(VENUE, ACCOUNT)).toMatchObject({
      status: 'UNHEALTHY',
      failureCode: 'CORRECTION_NOT_APPLIED',
    });
  });

  it('проектор: REJECTED конфликтом версий → конфликт распознаётся по КЛАССУ, а не по тексту', async () => {
    const corrections = new StubCorrections();
    const conflict = new AccountReconciliationVersionConflictError(VENUE, ACCOUNT, 1, 2);
    Object.defineProperty(conflict, 'message', { value: 'something unrelated' });
    const { reconciler } = await setupTarget(
      stubBus((event) => {
        corrections.set(event.metadata.messageId, { status: 'REJECTED', error: conflict });
        return Promise.resolve(Err(criticalFor(event, conflict)));
      }),
      { corrections },
    );

    const pass = await reconciler.reconcile(VENUE, ACCOUNT, SCOPE);

    expect(!pass.ok && pass.error).toBe(conflict);
  });

  it('проектор: REJECTED иначе → CORRECTION_REJECTED с исходной ошибкой состояния', async () => {
    const corrections = new StubCorrections();
    const stateError = new AccountNotInitializedError(VENUE, ACCOUNT, 'ACCOUNT_RECONCILED');
    const { reconciler } = await setupTarget(
      stubBus((event) => {
        corrections.set(event.metadata.messageId, { status: 'REJECTED', error: stateError });
        return Promise.resolve(Err(criticalFor(event, stateError)));
      }),
      { corrections },
    );

    const pass = await reconciler.reconcile(VENUE, ACCOUNT, SCOPE);

    const error = !pass.ok ? (pass.error as AccountReconciliationValidationError) : undefined;
    expect(error).toBeInstanceOf(AccountReconciliationValidationError);
    expect(error?.reason).toBe('CORRECTION_REJECTED');
    expect(error?.originalError).toBe(stateError);
  });

  it('проектор: APPLIED, шина Err от соседнего обработчика → коррекция записана, отказ соседа — в handlerFailures', async () => {
    const corrections = new StubCorrections();
    const downstream = new Error('downstream consumer failed');
    let publishes = 0;
    const { coordinator } = await setupTarget(
      stubBus((event) => {
        publishes += 1;
        corrections.set(event.metadata.messageId, { status: 'APPLIED', accountVersion: 2 });
        return Promise.resolve(Err(criticalFor(event, downstream)));
      }),
      { corrections },
    );

    const result = await coordinator.request(VENUE, ACCOUNT, 'STARTUP', SCOPE);

    // Stub-проектор состояние не меняет, поэтому каждый проверочный проход
    // снова находит расхождение (1 + DEFAULT_MAX_VERIFICATION_PASSES
    // публикаций). Важно другое: КАЖДАЯ коррекция признана записанной, а
    // отказ соседа не превращён в отказ прохода.
    expect(publishes).toBe(1 + DEFAULT_MAX_VERIFICATION_PASSES);
    expect(result.ok && result.value.outcome).toBe('CORRECTION_APPLIED');
    expect(result.ok && result.value.appliedCorrections?.length).toBe(publishes);
    expect(result.ok && result.value.handlerFailures?.length).toBe(publishes);
    const health = coordinator.health().get(VENUE, ACCOUNT);
    expect(health).toMatchObject({ status: 'DEGRADED', incompleteReason: 'VERIFICATION_PENDING' });
    expect(health.lastHandlerFailureReason).toContain('downstream consumer failed');
  });
});
