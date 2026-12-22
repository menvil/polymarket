/**
 * TRANSITIONAL — один проход сверки через старый порт
 * `IAccountReconciliationSource`. DELETE AFTER MIGRATION.
 *
 * @remarks
 * ### Почему он ещё здесь
 *
 * Целевая сверка — {@link AccountReconciler} поверх
 * `IAccountVenueStateSource` (факты площадки → matcher → план → коррекция).
 * Этот класс — прежняя реализация, которая берёт у источника ГОТОВЫЙ
 * локальный снимок (`Portfolio` + `Order` + `Fill`) и публикует его целиком.
 * Он сохранён вместе с тестами до runtime checkpoint нового пути и будет
 * удалён отдельной задачей. Логика прохода не менялась; публикация и защита
 * чтений вынесены в общий `correctionDelivery.ts`, чтобы гарантии доставки
 * у двух путей не разошлись.
 *
 * Один координатор обслуживает ровно один reconciler, который выбирает
 * composition root: два пути сверки одного аккаунта одновременно не работают,
 * и runtime-fallback со старого пути на новый (или обратно) нет.
 *
 * ```text
 * reconcile(venueId, accountId)
 *         ↓
 * прочитать локальный аккаунт: version → expectedAccountVersion,
 *                              локально открытые заявки
 *         ↓
 * source.getPortfolio ┐
 * source.getOpenOrders├ параллельно; любой отказ → Err, события НЕТ
 * source.getFills     ┘
 *         ↓
 * локально открытые, которых нет среди открытых у источника
 *         → source.getOrder(orderId) для каждой
 *           найдена   → её настоящее состояние идёт в снимок
 *           undefined → Err(UnresolvedOrder), события НЕТ
 *         ↓
 * TRADING_ACCOUNT_RECONCILED(expectedAccountVersion, portfolio, orders, fills)
 *         ↓
 * IEventBus → AccountStateProjector → AccountHotState
 * ```
 *
 * ### Почему reconciler не пишет в состояние
 *
 * Единственный писатель `AccountHotState` — `AccountStateProjector`. Сверка
 * получает только read-only `AccountHotStateView` и публикует canonical-
 * событие в ту же шину, что и живой контур. Третьей шины, отдельного
 * reconciliation bus и прямой мутации нет: иначе у состояния стало бы два
 * писателя, и порядок их эффектов не определялся бы ничем.
 *
 * ### Почему версия читается ДО запросов
 *
 * Снимок строится несколькими запросами к источнику, пока живой контур
 * продолжает менять аккаунт. Запомненная версия уходит в событие как
 * `expectedAccountVersion`, и состояние применит коррекцию, только если
 * аккаунт за это время не изменился (CAS). Заранее здесь конфликт не
 * проверяется: решение принимается в одном месте — там, где версия и
 * меняется.
 *
 * ### Почему отсутствие среди открытых требует `getOrder`
 *
 * «Заявки нет в списке открытых» не говорит, что с ней стало: отменена,
 * исполнена, отвергнута, истекла или источник временно её не вернул. Поэтому
 * её настоящее состояние спрашивается отдельно, а ответ «не знаю» не
 * интерпретируется вовсе — снимок неполон, и коррекция не публикуется.
 *
 * ### Валидация — не здесь
 *
 * Владелец, инструмент, идентичность и переходы проверяет `AccountHotState`
 * при применении события. Здесь — только то, без чего снимок не собрать:
 * существование аккаунта и то, что `getOrder(X)` вернул именно `X`.
 */
import type { AccountHotStateView } from '@polymarket/account-state';
import type { IEventBus } from '@polymarket/event-bus';
import type { AccountId, OrderId, VenueId } from '@polymarket/ids';
import type { MessageMetadataGenerator } from '@polymarket/messages';
import type { Order } from '@polymarket/order';
import { Err, Ok, type Result } from '@polymarket/result';
import { guardSourceRead, publishCorrection } from './correctionDelivery.js';
import {
  AccountReconciliationUnresolvedOrderError,
  AccountReconciliationValidationError,
  type AccountReconciliationError,
} from './errors.js';
import type { IAccountReconciliationSource } from './IAccountReconciliationSource.js';
import type { AccountReconciliationPassResult } from './reconciliationPass.js';

/**
 * Зависимости transitional reconciler'а.
 *
 * @remarks
 * `accountState` — только view: мутирующего API у сверки нет по построению.
 */
export interface TransitionalAccountReconcilerDependencies {
  /** Authoritative-источник состояния аккаунта */
  readonly source: IAccountReconciliationSource;
  /**
   * Canonical-шина — та же, по которой идут живые события аккаунта.
   *
   * @remarks
   * Коррекция публикуется через `publishConfirmed()`: сверка — внешняя
   * request/response-граница, и её исход обязан относиться к её событию.
   * Поэтому reconcile() нельзя вызывать с `await` из handler'а шины.
   */
  readonly eventBus: IEventBus;
  /** Read-only проекция приватного состояния */
  readonly accountState: AccountHotStateView;
  /**
   * Генератор canonical metadata рантайма.
   *
   * @remarks
   * `metadata.createdAt` события коррекции — момент её публикации, то есть
   * момент применения к локальному рантайму. Часы берутся из генератора, а
   * не из `Date.now()`.
   */
  readonly metadata: MessageMetadataGenerator;
}

/**
 * TRANSITIONAL: выполняет один проход сверки через `IAccountReconciliationSource`.
 *
 * @remarks
 * Успех — `SNAPSHOT_APPLIED`: ИМЕННО опубликованное событие прошло critical-
 * обработчики шины без отказа. Различать «применил» и «no-op» старой сверке
 * не нужно: полный снимок источника и есть истина, поэтому проход
 * `verified`. Это legacy-подтверждение УРОВНЯ ШИНЫ
 * (`IEventBus.publishConfirmed()`), а не исход проектора: если проектор
 * остановлен или не подписан, шина тоже вернёт `Ok`. Целевой
 * `AccountReconciler` решает по исходу самого проектора; transitional-путь
 * эту семантику сохраняет без изменений до удаления.
 *
 * `accountVersion` исхода — версия аккаунта сразу после подтверждения шины;
 * координатор ещё раз сверяет её с текущей перед `READY`.
 *
 * Не планирует проходы, не повторяет их и не ведёт health — этим владеет
 * {@link AccountReconciliationCoordinator}.
 *
 * @example
 * ```typescript
 * const reconciler = TransitionalAccountReconciler.create({ source, eventBus, accountState, metadata });
 * const pass = await reconciler.reconcile(venueId, accountId);
 * if (!pass.ok && pass.error instanceof AccountReconciliationVersionConflictError) {
 *   // снимок устарел — нужен свежий проход, а не повтор этого
 * }
 * ```
 */
export class TransitionalAccountReconciler {
  private constructor(private readonly _deps: TransitionalAccountReconcilerDependencies) {}

  /**
   * Создаёт reconciler.
   *
   * @param deps - Источник, шина, read-only состояние и генератор metadata
   * @returns Готовый reconciler
   *
   * @example
   * ```typescript
   * const reconciler = TransitionalAccountReconciler.create({ source, eventBus, accountState, metadata });
   * ```
   */
  public static create(deps: TransitionalAccountReconcilerDependencies): TransitionalAccountReconciler {
    return new TransitionalAccountReconciler(deps);
  }

  /**
   * Выполняет один проход сверки аккаунта.
   *
   * @param venueId - Площадка аккаунта
   * @param accountId - Аккаунт
   * @returns `Ok(SNAPSHOT_APPLIED)` с опубликованным событием либо отказ прохода
   *
   * @remarks
   * Никогда не бросает: отказ источника, исключение адаптера или шины
   * возвращаются как `Err`. Исходы относятся к ЭТОМУ событию коррекции:
   *
   * ```text
   * Ok                 оно прошло critical-обработчики; состояние приняло
   *                    коррекцию или no-op
   * Err(VersionConflict) именно оно получило CAS-конфликт
   * Err(Validation)    именно оно отвергнуто состоянием (CORRECTION_REJECTED)
   *                    либо снимок не собран (аккаунт не принят, ответ getOrder
   *                    противоречит вопросу) — тогда события нет
   * Err(Source / UnresolvedOrder) снимок не получен — события нет
   * Err(Publish)       событие не подтверждено: шина его не приняла либо упал
   *                    уже стоявший backlog, и событие в очередь не попало
   * ```
   *
   * Применение этого события после `Err` невозможно: `publishConfirmed()` не
   * ставит его в очередь, если backlog упал, а в собственном drain событие
   * обрабатывается первым.
   *
   * @example
   * ```typescript
   * const pass = await reconciler.reconcile(venueId, accountId);
   * ```
   */
  public async reconcile(
    venueId: VenueId,
    accountId: AccountId,
  ): Promise<AccountReconciliationPassResult> {
    // Версия и локально открытые заявки читаются ОДНИМ синхронным участком:
    // между ними не может вклиниться живое событие, и оба значения описывают
    // одно и то же состояние аккаунта.
    const account = this._deps.accountState.getAccount(venueId, accountId);
    if (account === undefined) {
      return Err(
        new AccountReconciliationValidationError(
          'ACCOUNT_NOT_INITIALIZED',
          venueId,
          accountId,
          'account is not initialized in the private account state',
        ),
      );
    }
    const expectedAccountVersion = account.version;
    const localOpenOrderIds = account.openOrders().map((record) => record.order.id);

    const { source } = this._deps;
    const [portfolio, openOrders, fills] = await Promise.all([
      guardSourceRead('getPortfolio', venueId, accountId, () => source.getPortfolio(venueId, accountId)),
      guardSourceRead('getOpenOrders', venueId, accountId, () => source.getOpenOrders(venueId, accountId)),
      guardSourceRead('getFills', venueId, accountId, () => source.getFills(venueId, accountId)),
    ]);
    if (!portfolio.ok) return portfolio;
    if (!openOrders.ok) return openOrders;
    if (!fills.ok) return fills;

    const orders = await this._resolveOrders(
      venueId,
      accountId,
      localOpenOrderIds,
      openOrders.value,
    );
    if (!orders.ok) return orders;

    const delivered = await publishCorrection(this._deps, {
      venueId,
      accountId,
      expectedAccountVersion,
      portfolio: portfolio.value,
      orders: orders.value,
      fills: fills.value,
      // Старый источник сообщает только существующие исполнения: откатов в
      // его снимке нет. Откаты строит `planAccountCorrection`.
      revertedFills: [],
    });
    if (!delivered.ok) return delivered;
    // Legacy: версия сразу после подтверждения шины, а не исход проектора.
    // Если её уже нет к записи health, координатор сочтёт это конфликтом.
    const accountVersion = this._deps.accountState.getAccount(venueId, accountId)?.version ?? expectedAccountVersion;
    return Ok({ outcome: 'SNAPSHOT_APPLIED', verified: true, accountVersion, event: delivered.value });
  }

  /**
   * Собирает authoritative-состояние заявок снимка.
   *
   * @param venueId - Площадка аккаунта
   * @param accountId - Аккаунт
   * @param localOpenOrderIds - Заявки, открытые локально на момент чтения версии
   * @param openOrders - Заявки, открытые у источника
   * @returns Открытые заявки источника плюс настоящее состояние недостающих
   *
   * @remarks
   * «Открытая» локально — ровно `OPEN_ORDER_STATUSES` из `@polymarket/order`
   * (через `AccountRuntimeStateView.openOrders()`), без собственного списка
   * статусов: `PENDING` входит, потому что под него уже зарезервированы
   * деньги или токены.
   *
   * Все недостающие заявки спрашиваются параллельно. Отказ чтения и ответ,
   * противоречащий вопросу, возвращаются сразу; неизвестные источнику заявки
   * собираются все, чтобы отказ называл каждую.
   */
  private async _resolveOrders(
    venueId: VenueId,
    accountId: AccountId,
    localOpenOrderIds: readonly OrderId[],
    openOrders: readonly Order[],
  ): Promise<Result<readonly Order[], AccountReconciliationError>> {
    const authoritativeOpen = new Set<OrderId>(openOrders.map((order) => order.id));
    const missing = localOpenOrderIds.filter((orderId) => !authoritativeOpen.has(orderId));
    if (missing.length === 0) return Ok(openOrders);

    const { source } = this._deps;
    const answers = await Promise.all(
      missing.map((orderId) =>
        guardSourceRead(
          'getOrder',
          venueId,
          accountId,
          () => source.getOrder(venueId, accountId, orderId),
          orderId,
        ),
      ),
    );

    const resolved: Order[] = [...openOrders];
    const unresolved: OrderId[] = [];
    for (const [index, answer] of answers.entries()) {
      const orderId = missing[index];
      if (!answer.ok) return answer;

      const order = answer.value;
      if (order === undefined) {
        // Не угадываем: «источник не знает» не означает ни отмены, ни
        // исполнения.
        unresolved.push(orderId);
        continue;
      }
      if (order.id !== orderId) {
        return Err(
          new AccountReconciliationValidationError(
            'ORDER_ID_MISMATCH',
            venueId,
            accountId,
            `getOrder(${orderId}) returned order ${order.id}`,
          ),
        );
      }
      resolved.push(order);
    }

    if (unresolved.length > 0) {
      return Err(new AccountReconciliationUnresolvedOrderError(venueId, accountId, unresolved));
    }
    return Ok(resolved);
  }
}
