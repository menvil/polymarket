/**
 * Приватное оперативное состояние торговых аккаунтов.
 *
 * @remarks
 * Строится ТОЛЬКО из canonical `TRADING_ACCOUNT_*` событий. Ни источников, ни
 * вендорских DTO, ни wall-clock здесь нет: повтор той же последовательности
 * событий даёт то же состояние.
 *
 * ```text
 * AccountHotState
 * ├── accounts
 * │   └── VenueId
 * │       └── accountIdToString(AccountId)
 * │           └── AccountRuntimeState
 * │                 ├── portfolio   деньги + позиции + резервации
 * │                 ├── orders      OrderId → AccountOrderRecord
 * │                 └── fills       FillId  → AccountFillRecord
 * └── version        принятые мутации по ВСЕМ аккаунтам
 * ```
 *
 * ### Две оси у исполнения
 *
 * ```text
 * status       APPLIED → CONFIRMED | REVERTED   что сделали МЫ с деньгами
 * venueStatus  MATCHED → MINED → CONFIRMED      что говорит ПЛОЩАДКА
 *                     ↘ RETRYING ↘ FAILED       (canonical TradeStatus)
 * ```
 *
 * Схлопнуть их в одну нельзя: `MATCHED` — матчер Polymarket, `MINED` — блок
 * Polygon, это утверждения о разных системах. А `REVERTED` — наше действие,
 * которое может не иметь венного двойника вовсе (сверка откатит исполнение,
 * которого на площадке не было).
 *
 * ### Навигация — производные представления, а не хранимое состояние
 *
 * ```text
 * orders / fills          единственный источник истины
 *      ↓ scan + filter
 * ordersForInstrument / fillsForInstrument / fillsForOrder
 * ```
 *
 * Вторичные индексы намеренно НЕ хранятся. Хранимый индекс — это mutable
 * derived state, который обязан обновляться синхронно с каноническими
 * коллекциями в каждой мутации; на ожидаемом сейчас масштабе заявок и
 * исполнений линейный проход по `Map` дешевле этой обязанности. Публичный
 * контракт навигации от решения не зависит: {@link AccountRuntimeStateView}
 * описывает результат, а не способ его получить, поэтому внутренний индекс
 * можно завести позже, когда профилирование покажет необходимость.
 *
 * ### Экономика считается ВЫШЕ, а не здесь
 *
 * Ни резерваций, ни FIFO, ни BUY/SELL-учёта, ни допустимости перехода заявки
 * в этом модуле нет и быть не должно. Всё это посчитано producer'ом ДО
 * публикации события, и payload несёт готовые immutable snapshot'ы. Состояние
 * их ПРОВЕРЯЕТ и МАТЕРИАЛИЗУЕТ — вторая реализация экономики рядом с первой
 * неизбежно с ней разошлась бы.
 *
 * ### Validation-first, mutation-second
 *
 * Каждый метод сначала полностью валидирует событие и только потом мутирует.
 * Отвергнутое событие не оставляет за собой НИЧЕГО: ни портфеля, ни записи,
 * ни изменения версий, ни `lastMutationAt`. Частичная мутация — уже пойманный
 * в этом проекте класс дефекта, и повторять его нельзя.
 *
 * ### Три исхода вместо двух
 *
 * ```text
 * новый факт / законное обновление   применить, version += 1
 * точный дубликат доставки           no-op, версии не меняются
 * та же идентичность, другой факт     Err, состояние не меняется
 * ```
 *
 * Дубликат — нормальная доставка, а не ошибка. Но применить его нельзя: он
 * несёт УСТАРЕВШИЙ портфель, и слепое применение откатило бы состояние назад.
 * Исключение — инициализация аккаунта: это ownership-событие, и его повтор
 * является нарушением lifecycle.
 *
 * ### Authoritative-коррекция — batch под CAS
 *
 * `TRADING_ACCOUNT_RECONCILED` — не live-событие, а коррекция по снимку
 * authoritative-источника: портфель, заявки и исполнения одним событием. Для
 * неё действуют два дополнительных правила:
 *
 * ```text
 * CAS        account.version === expectedAccountVersion, иначе отказ без мутации
 * одна запись  весь снимок валидируется целиком → ОДИН commit → version += 1
 * ```
 *
 * Снимок строится запросами к источнику, пока живой контур продолжает менять
 * аккаунт; устаревший снимок откатил бы изменения, которых не видел. А
 * частично применённая коррекция оставила бы состояние, которого не было ни у
 * нас, ни у площадки.
 *
 * ### Хранение — на время жизни рантайма
 *
 * Заявок и исполнений на порядки меньше, чем публичных обновлений стакана,
 * поэтому окон, `maxAge`, `maxCount` и компакции здесь нет. Долговременная
 * история появится вместе с персистентностью исполнения и аккаунта — вводить
 * её раньше значило бы угадывать политику под несуществующую нагрузку.
 */
import {
  accountIdEquals,
  accountIdToString,
  assetIdToInstrumentId,
  assetIdToString,
  AssetIdHelpers,
  embeddedVenueId,
  type AccountId,
  type FillId,
  type InstrumentId,
  type OrderId,
  type VenueId,
} from '@polymarket/ids';
import {
  classifyTradeStatusObservation,
  findFillFactDifference,
  type Fill,
  type TradeStatus,
} from '@polymarket/fill';
import {
  findOrderIdentityDifference,
  sameOrderState,
  OPEN_ORDER_STATUSES,
  type Order,
} from '@polymarket/order';
import {
  fillPrecedesBaseline,
  findBaselineDifference,
  samePortfolioState,
  type Portfolio,
  type PortfolioBaselineDifference,
} from '@polymarket/portfolio';
import type { Position } from '@polymarket/position';
import { Err, Ok, type Result } from '@polymarket/result';
import type { Timestamp } from '@polymarket/timestamp';
import {
  AccountAlreadyInitializedError,
  AccountFillIdentityConflictError,
  AccountFillNotFoundError,
  AccountFillOrderLinkError,
  AccountFillPrecedesBaselineError,
  AccountFillTransitionError,
  AccountIdentityMismatchError,
  AccountInstrumentResolutionError,
  AccountNotInitializedError,
  AccountOrderAccountMissingError,
  AccountOrderIdentityConflictError,
  AccountFillTerminalVenueStatusConflictError,
  AccountPortfolioBaselineMismatchError,
  AccountPortfolioIdentityMismatchError,
  AccountReconciliationDuplicateEntryError,
  AccountReconciliationVersionConflictError,
  type AccountFillAction,
  type AccountStateError,
} from './errors.js';
import { accountKey } from './identity.js';
import { classifyFillTransition } from './records.js';
import type { AccountFillRecord, AccountOrderRecord } from './records.js';
import type {
  AccountHotStateView,
  AccountRuntimeStateView,
  TradingAccountIdentity,
} from './views.js';

/**
 * Изменения одной принятой мутации, вычисленные ДО записи.
 *
 * @remarks
 * Существует затем, чтобы между «проверить» и «записать» не оставалось ни
 * одной операции, способной отказать: всё, что могло не пройти, уже прошло.
 *
 * Заявки и исполнения — СПИСКИ, а не одиночные поля: live-событие меняет не
 * больше одной записи каждого вида, а authoritative-коррекция — сколько
 * угодно. Одна форма на оба случая означает один путь записи и одно
 * приращение версии на событие, а не на запись: вызвать `commit()` в цикле по
 * заявкам коррекции было бы нельзя по построению.
 */
interface PendingMutation {
  /** Post-commit портфель; `undefined` — портфель не меняется (подтверждение) */
  readonly portfolio?: Portfolio;
  /** Post-commit заявки; отсутствие — заявки этим событием не менялись */
  readonly orders?: readonly Order[];
  /**
   * Записи исполнений целиком; отсутствие — исполнений событие не касается.
   *
   * @remarks
   * Новое исполнение и смена его runtime-статуса записываются одинаково:
   * навигация — производное представление поверх `_fills`, поэтому «вставка»
   * и «переход» отличаются только содержимым записи, а не работой с
   * состоянием.
   */
  readonly fills?: readonly AccountFillRecord[];
}

/**
 * Исполнение, которое коррекция откатывает.
 *
 * @remarks
 * Экономика отката уже внутри портфеля коррекции (`Portfolio.revertFill`);
 * здесь — только факт и причина для записи.
 */
export interface AccountFillRevert {
  /** Тот же canonical факт, что был применён */
  readonly fill: Fill;
  /** Причина отката для диагностики (попадает в `revertReason`) */
  readonly reason: string;
}

/**
 * Authoritative-коррекция аккаунта — payload `TRADING_ACCOUNT_RECONCILED`.
 *
 * @remarks
 * Своя структура, а не тип события: состояние не зависит от формы envelope и
 * получает от проектора только domain-данные, как и во всех остальных
 * методах.
 */
export interface AccountCorrection {
  /** Площадка аккаунта */
  readonly venueId: VenueId;
  /** Аккаунт */
  readonly accountId: AccountId;
  /** Версия аккаунта, на которой основан снимок (CAS) */
  readonly expectedAccountVersion: number;
  /** Портфель после коррекции; принимается целиком */
  readonly portfolio: Portfolio;
  /** Заявки после коррекции; upsert */
  readonly orders: readonly Order[];
  /** Исполнения, существование которых подтвердил источник; upsert */
  readonly fills: readonly Fill[];
  /** Применённые исполнения, которые площадка назвала `FAILED`: APPLIED → REVERTED */
  readonly revertedFills: readonly AccountFillRevert[];
}

/**
 * Состояние одного торгового аккаунта.
 *
 * @remarks
 * Класс НЕ экспортируется из пакета: наружу выходит только
 * {@link AccountRuntimeStateView}. Иначе правило «единственный писатель —
 * проектор» осталось бы комментарием.
 *
 * Позиции и деньги живут в `_portfolio` и только там. Параллельных
 * `positions`/`balance`/`tokenBalances` у аккаунта нет — см. `views.ts`.
 */
class AccountRuntimeState implements AccountRuntimeStateView {
  private readonly _orders = new Map<OrderId, AccountOrderRecord>();
  private readonly _fills = new Map<FillId, AccountFillRecord>();
  private _portfolio: Portfolio;
  private _version: number;
  private _lastMutationAt: Timestamp;

  /**
   * @param venueId - Площадка аккаунта
   * @param accountId - Аккаунт в том виде, в каком он принят
   * @param portfolio - Портфель на момент инициализации
   * @param initializedAt - `metadata.createdAt` события инициализации
   *
   * @remarks
   * Инициализация — это уже ПЕРВАЯ принятая мутация, поэтому версия
   * начинается с 1: «аккаунт есть» — само по себе изменение состояния.
   */
  constructor(
    public readonly venueId: VenueId,
    public readonly accountId: AccountId,
    portfolio: Portfolio,
    initializedAt: Timestamp,
  ) {
    this._portfolio = portfolio;
    this._version = 1;
    this._lastMutationAt = initializedAt;
  }

  /** {@inheritDoc AccountRuntimeStateView.portfolio} */
  public get portfolio(): Portfolio {
    return this._portfolio;
  }

  /** {@inheritDoc AccountRuntimeStateView.version} */
  public get version(): number {
    return this._version;
  }

  /** {@inheritDoc AccountRuntimeStateView.lastMutationAt} */
  public get lastMutationAt(): Timestamp {
    return this._lastMutationAt;
  }

  /** {@inheritDoc AccountRuntimeStateView.getOrder} */
  public getOrder(orderId: OrderId): AccountOrderRecord | undefined {
    return this._orders.get(orderId);
  }

  /** {@inheritDoc AccountRuntimeStateView.orders} */
  public orders(): readonly AccountOrderRecord[] {
    return [...this._orders.values()];
  }

  /** {@inheritDoc AccountRuntimeStateView.openOrders} */
  public openOrders(): readonly AccountOrderRecord[] {
    return this.orders().filter((record) => OPEN_ORDER_STATUSES.has(record.order.status));
  }

  /** {@inheritDoc AccountRuntimeStateView.ordersForInstrument} */
  public ordersForInstrument(instrumentId: InstrumentId): readonly AccountOrderRecord[] {
    return this.orders().filter(
      (record) => assetIdToInstrumentId(record.order.asset) === instrumentId,
    );
  }

  /** {@inheritDoc AccountRuntimeStateView.getFill} */
  public getFill(fillId: FillId): AccountFillRecord | undefined {
    return this._fills.get(fillId);
  }

  /** {@inheritDoc AccountRuntimeStateView.fills} */
  public fills(): readonly AccountFillRecord[] {
    return [...this._fills.values()];
  }

  /** {@inheritDoc AccountRuntimeStateView.fillsForOrder} */
  public fillsForOrder(orderId: OrderId): readonly AccountFillRecord[] {
    return this.fills().filter((record) => record.fill.orderId === orderId);
  }

  /** {@inheritDoc AccountRuntimeStateView.fillsForInstrument} */
  public fillsForInstrument(instrumentId: InstrumentId): readonly AccountFillRecord[] {
    return this.fills().filter(
      (record) => assetIdToInstrumentId(record.fill.tokenId) === instrumentId,
    );
  }

  /** {@inheritDoc AccountRuntimeStateView.getPosition} */
  public getPosition(instrumentId: InstrumentId): Position | undefined {
    return this._portfolio.getPosition(instrumentId);
  }

  /**
   * Применяет уже проверенные изменения одной мутацией.
   *
   * @param mutation - Изменения, вычисленные на этапе валидации
   * @param at - `metadata.createdAt` принятого события
   *
   * @remarks
   * Единственное место, где состояние аккаунта меняется. Ни одна операция
   * внутри не может отказать — всё проверено вызывающим, — поэтому
   * «наполовину применённого» события не бывает.
   *
   * Версия растёт РОВНО на единицу за ОДНУ принятую canonical-мутацию,
   * сколько бы её частей — портфель, заявки, исполнения — она ни затронула:
   * считается принятое событие, а не число изменённых структур. Коррекция,
   * исправившая портфель, четыре заявки и пятнадцать исполнений, — это одна
   * мутация, а не двадцать.
   *
   * Запись по ключу, уже присутствующему в `Map`, сохраняет его позицию: порядок
   * перечисления остаётся порядком ПЕРВОГО принятия записи. Контрактом этот
   * порядок не является — порядок применения исполнений несёт сама запись
   * ({@link AccountFillRecord.appliedVersion}).
   */
  public commit(mutation: PendingMutation, at: Timestamp): void {
    if (mutation.portfolio !== undefined) {
      this._portfolio = mutation.portfolio;
    }

    for (const order of mutation.orders ?? []) {
      this._orders.set(order.id, { order, updatedAt: at });
    }

    for (const record of mutation.fills ?? []) {
      this._fills.set(record.fill.id, record);
    }

    this._version += 1;
    this._lastMutationAt = at;
  }
}

/**
 * Приватное состояние всех торговых аккаунтов рантайма.
 *
 * @remarks
 * Класс НЕ экспортируется из пакета — см. `index.ts`. Единственный вход в
 * него снаружи — `AccountStateProjector`.
 *
 * @example
 * ```typescript
 * const state = new AccountHotState();
 * const applied = state.initializeAccount(venueId, accountId, portfolio, createdAt);
 * if (isErr(applied)) throw applied.error;
 * state.getAccount(venueId, accountId)?.version; // → 1
 * ```
 */
export class AccountHotState implements AccountHotStateView {
  private readonly _accounts = new Map<VenueId, Map<string, AccountRuntimeState>>();
  private _version = 0;

  /** {@inheritDoc AccountHotStateView.getVersion} */
  public getVersion(): number {
    return this._version;
  }

  /** {@inheritDoc AccountHotStateView.getAccount} */
  public getAccount(venueId: VenueId, accountId: AccountId): AccountRuntimeStateView | undefined {
    return this._resolve(venueId, accountId);
  }

  /** {@inheritDoc AccountHotStateView.accountIdentities} */
  public accountIdentities(): readonly TradingAccountIdentity[] {
    const identities: TradingAccountIdentity[] = [];
    for (const accounts of this._accounts.values()) {
      for (const account of accounts.values()) {
        identities.push({ venueId: account.venueId, accountId: account.accountId });
      }
    }
    return identities;
  }

  /**
   * Принимает аккаунт к работе — единственный способ создать его состояние.
   *
   * @param venueId - Площадка аккаунта
   * @param accountId - Аккаунт
   * @param portfolio - Портфель на момент принятия
   * @param at - `metadata.createdAt` события
   * @returns `Ok(void)` при успехе, иначе первая непройденная проверка
   *
   * @remarks
   * Проверяется, в этом порядке:
   *
   * ```text
   * 1. аккаунт ещё не инициализирован
   * 2. встроенная в AccountId площадка совпадает с payload (если она есть)
   * 3. portfolio.accountId          совпадает с accountId
   * 4. portfolio.balance.accountId() совпадает с accountId
   * 5. portfolio.balance.venueId()   совпадает с venueId
   * ```
   *
   * Пункт 2 не применяется к WALLET-аккаунту: встроенной площадки у него нет
   * вовсе, и её отсутствие — норма, а не расхождение.
   *
   * @example
   * ```typescript
   * const applied = state.initializeAccount(venueId, accountId, portfolio, createdAt);
   * ```
   */
  public initializeAccount(
    venueId: VenueId,
    accountId: AccountId,
    portfolio: Portfolio,
    at: Timestamp,
  ): Result<void, AccountStateError> {
    const existing = this._resolve(venueId, accountId);
    if (existing !== undefined) {
      return Err(new AccountAlreadyInitializedError(venueId, accountId, existing.version));
    }

    const embedded = embeddedVenueId(accountId);
    if (embedded !== undefined && embedded !== venueId) {
      return Err(
        new AccountIdentityMismatchError(
          'VENUE_BOUND_ACCOUNT',
          venueId,
          accountId,
          venueId,
          embedded,
        ),
      );
    }

    const portfolioIdentity = validatePortfolioIdentity(venueId, accountId, portfolio);
    if (portfolioIdentity !== undefined) return Err(portfolioIdentity);

    const account = new AccountRuntimeState(venueId, accountId, portfolio, at);
    let byAccount = this._accounts.get(venueId);
    if (byAccount === undefined) {
      byAccount = new Map<string, AccountRuntimeState>();
      this._accounts.set(venueId, byAccount);
    }
    byAccount.set(accountKey(accountId), account);
    this._version += 1;
    return Ok(undefined);
  }

  /**
   * Материализует итоговую заявку вместе с итоговым портфелем.
   *
   * @param venueId - Площадка аккаунта
   * @param accountId - Аккаунт-владелец
   * @param order - Post-commit заявка
   * @param portfolio - Post-commit портфель
   * @param at - `metadata.createdAt` события
   * @returns `Ok(void)` при успехе или при дубликате, иначе первая непройденная проверка
   *
   * @remarks
   * Допустимость перехода самой заявки НЕ проверяется: этим владеет producer,
   * а событие несёт уже зафиксированный итог. Здесь проверяется
   * СОГЛАСОВАННОСТЬ — что заявка принадлежит этому аккаунту, что она не
   * подменена другой под тем же идентификатором и что её актив связывается с
   * инструментом.
   *
   * Точный дубликат (та же заявка в том же состоянии) — no-op: портфель из
   * него УСТАРЕВШИЙ, и применение откатило бы состояние назад.
   *
   * @example
   * ```typescript
   * state.commitOrder(venueId, accountId, partiallyFilled, portfolioAfter, createdAt);
   * ```
   */
  public commitOrder(
    venueId: VenueId,
    accountId: AccountId,
    order: Order,
    portfolio: Portfolio,
    at: Timestamp,
  ): Result<void, AccountStateError> {
    const account = this._resolve(venueId, accountId);
    if (account === undefined) {
      return Err(new AccountNotInitializedError(venueId, accountId, 'ORDER_COMMITTED'));
    }

    const portfolioIdentity = validatePortfolioIdentity(venueId, accountId, portfolio);
    if (portfolioIdentity !== undefined) return Err(portfolioIdentity);

    const portfolioCurrency = validatePortfolioCurrency(venueId, accountId, account.portfolio, portfolio);
    if (portfolioCurrency !== undefined) return Err(portfolioCurrency);

    const owner = validateOrderOwner(venueId, accountId, order);
    if (owner !== undefined) return Err(owner);

    // Значение не используется дальше: инструмент вычисляется на чтении.
    // Проверка остаётся — заявка, которую нельзя связать с рынком, не должна
    // попадать в состояние.
    if (assetIdToInstrumentId(order.asset) === undefined) {
      return Err(
        new AccountInstrumentResolutionError(
          'ORDER_ASSET',
          venueId,
          accountId,
          assetIdToString(order.asset),
        ),
      );
    }

    const stored = account.getOrder(order.id);
    if (stored !== undefined) {
      const difference = findOrderIdentityDifference(stored.order, order);
      if (difference !== undefined) {
        return Err(
          new AccountOrderIdentityConflictError(venueId, accountId, order.id, difference),
        );
      }
      // Точный дубликат: применять нечего, а портфель события устарел.
      if (sameOrderState(stored.order, order)) return Ok(undefined);
    }

    // После различения дубликата: устаревший портфель повтора не применяется и
    // проверки не требует.
    const baseline = validateBaseline(account, portfolio);
    if (baseline !== undefined) return Err(baseline);

    account.commit({ portfolio, orders: [order] }, at);
    this._version += 1;
    return Ok(undefined);
  }

  /**
   * Материализует применённое исполнение вместе с итоговым портфелем.
   *
   * @param fill - Canonical факт исполнения (несёт venue и аккаунт)
   * @param portfolio - Post-commit портфель
   * @param order - Post-commit заявка, если она изменилась тем же событием
   * @param at - `metadata.createdAt` события
   * @returns `Ok(void)` при успехе или при дубликате, иначе первая непройденная проверка
   *
   * @remarks
   * Экономика исполнения здесь НЕ считается: комиссия, движение денег и
   * изменение позиции уже учтены в `portfolio`.
   *
   * Исполнение, заявка и портфель обновляются ОДНОЙ принятой мутацией: иначе
   * состояние на мгновение показало бы исполнение без соответствующего
   * `filledSize` — ровно в тот момент, когда по нему принимается решение.
   *
   * Запись получает {@link AccountFillRecord.positionBefore} — позицию
   * инструмента из текущего портфеля аккаунта до этой мутации: по ней
   * сверка позже сможет точно откатить исполнение, — и
   * {@link AccountFillRecord.appliedVersion} — версию аккаунта, которую
   * производит эта мутация: по ней сверка откатывает несколько исполнений
   * в обратном порядке применения.
   *
   * ### Исполнение не позже authoritative-границы
   *
   * Отвергается ({@link AccountFillPrecedesBaselineError}) и НЕ записывается:
   * сверка уже приняла величину площадки, и эффект этого исполнения может быть
   * внутри неё. Известный `FillId` проверяется раньше — повтор доставки
   * учтённого исполнения остаётся no-op.
   *
   * @example
   * ```typescript
   * state.applyFill(fill, portfolioAfter, orderAfter, createdAt);
   * ```
   */
  public applyFill(
    fill: Fill,
    portfolio: Portfolio,
    order: Order | undefined,
    at: Timestamp,
  ): Result<void, AccountStateError> {
    const prepared = this._prepareFillEconomicEvent(fill, portfolio, order, 'APPLY');
    if (!prepared.ok) return prepared;

    const account = prepared.value;
    // Тот же FillId с тем же фактом (расхождение уже отвергнуто выше) — это
    // дубликат доставки: портфель и заявка в нём УСТАРЕВШИЕ, применять их
    // нельзя, иначе повторный старый event откатил бы состояние назад.
    if (account.getFill(fill.id) !== undefined) return Ok(undefined);

    // Новое исполнение не позже authoritative-границы: его эффект может быть
    // уже внутри принятой величины. Портфель события здесь не спасает — его
    // посчитал producer, у которого доказательства обратного нет.
    const early = validateFillBeyondBaseline(account, fill, 'APPLY');
    if (early !== undefined) return Err(early);
    const baseline = validateBaseline(account, portfolio);
    if (baseline !== undefined) return Err(baseline);

    // FIFO-провенанс: позиция ДО исполнения — собственное состояние аккаунта,
    // а не расчёт. Без неё откат SELL не восстановит закрытые лоты.
    // Инструмент разрешим: это проверено в `_prepareFillEconomicEvent`.
    const instrumentId = assetIdToInstrumentId(fill.tokenId);
    const positionBefore = instrumentId === undefined ? undefined : account.portfolio.getPosition(instrumentId);

    account.commit(
      {
        portfolio,
        ...(order === undefined ? {} : { orders: [order] }),
        fills: [
          {
            fill,
            status: 'APPLIED',
            appliedAt: at,
            // commit() увеличивает версию ровно на единицу: это версия этой мутации.
            appliedVersion: account.version + 1,
            ...(positionBefore === undefined ? {} : { positionBefore }),
          },
        ],
      },
      at,
    );
    this._version += 1;
    return Ok(undefined);
  }

  /**
   * Отмечает исполнение финальным.
   *
   * @param fill - Тот же canonical факт, что был применён
   * @param at - `metadata.createdAt` события
   * @returns `Ok(void)` при успехе или при дубликате, иначе первая непройденная проверка
   *
   * @remarks
   * Ни портфель, ни заявка НЕ меняются: экономика применена раньше, а
   * подтверждение относится только к уверенности в факте. Именно поэтому
   * payload события их и не несёт.
   *
   * Подтверждение неизвестного исполнения отвергается: угадать пропущенный
   * экономический эффект нельзя.
   *
   * @example
   * ```typescript
   * state.confirmFill(fill, createdAt);
   * ```
   */
  public confirmFill(fill: Fill, at: Timestamp): Result<void, AccountStateError> {
    const stored = this._resolveStoredFill(fill, 'CONFIRM');
    if (!stored.ok) return stored;

    const { account, record } = stored.value;
    switch (classifyFillTransition(record.status, 'CONFIRMED')) {
      case 'DUPLICATE':
        return Ok(undefined);
      case 'CONFLICT':
        return Err(
          new AccountFillTransitionError(
            account.venueId,
            account.accountId,
            fill.id,
            record.status,
            'CONFIRMED',
          ),
        );
      case 'ACCEPT':
        break;
    }

    account.commit({ fills: [{ ...record, status: 'CONFIRMED', confirmedAt: at }] }, at);
    this._version += 1;
    return Ok(undefined);
  }

  /**
   * Записывает статус, о котором сообщила площадка.
   *
   * @param fill - Тот же canonical факт, что был применён
   * @param venueStatus - Статус из наблюдения площадки
   * @param at - `metadata.createdAt` события
   * @returns `Ok(void)` при успехе или при дубликате, иначе непройденная проверка
   *
   * @remarks
   * Ни портфель, ни заявка, ни runtime-статус НЕ меняются: это вторая,
   * независимая ось. `MATCHED` говорит, что исполнение сматчил матчер
   * Polymarket; `MINED` — что расчётная транзакция попала в блок Polygon. Оба
   * наблюдения оставляют деньги ровно там, где они уже есть.
   *
   * Именно поэтому событие отдельное: `MINED` и `RETRYING` не имеют
   * экономических двойников, и без него они бы просто терялись.
   *
   * ### Порядок доставки против порядка на площадке
   *
   * Площадка назад не ходит, но СООБЩЕНИЯ приходят не по порядку, и различать
   * это обязательно:
   *
   * ```text
   * current == incoming                      повтор            no-op
   * терминальный → нетерминальный            запоздавшее старое no-op
   * CONFIRMED ↔ FAILED                       два исхода         Err
   * нетерминальный → любой                   принять
   * ```
   *
   * `MINED` после `CONFIRMED` — это не «сделка перестала быть подтверждённой»,
   * а наблюдение, сделанное РАНЬШЕ и доехавшее позже. Отвергать его нельзя:
   * подписки проектора `critical`, и одно запоздавшее сообщение превращалось
   * бы в аварийный отказ торгового контура.
   *
   * Единственное, что задержкой не объясняется, — два РАЗНЫХ терминальных
   * исхода у одной сделки.
   *
   * @example
   * ```typescript
   * state.observeFillVenueStatus(fill, 'MINED', createdAt);
   * ```
   */
  public observeFillVenueStatus(
    fill: Fill,
    venueStatus: TradeStatus,
    at: Timestamp,
  ): Result<void, AccountStateError> {
    const stored = this._resolveStoredFill(fill, 'OBSERVE_VENUE_STATUS');
    if (!stored.ok) return stored;

    const { account, record } = stored.value;
    const current = record.venueStatus;

    // Само правило живёт в домене: оно выводится из контракта `TradeStatus` и
    // одинаково для любого наблюдателя. Здесь остаётся только то, что домену
    // знать неоткуда, — чем обернуть каждый исход в ЭТОМ состоянии.
    if (current !== undefined) {
      switch (classifyTradeStatusObservation(current, venueStatus)) {
        case 'DUPLICATE':
        case 'STALE':
          // Состояние не меняется: либо повтор доставки, либо наблюдение,
          // сделанное раньше и доехавшее позже. Записанный терминальный исход
          // затирать промежуточным нечем.
          return Ok(undefined);

        case 'CONFLICT':
          return Err(
            new AccountFillTerminalVenueStatusConflictError(
              account.venueId,
              account.accountId,
              fill.id,
              current,
              venueStatus,
            ),
          );

        case 'ACCEPT':
          break;
      }
    }

    account.commit({ fills: [{ ...record, venueStatus, venueStatusAt: at }] }, at);
    this._version += 1;
    return Ok(undefined);
  }

  /**
   * Откатывает ранее применённое исполнение.
   *
   * @param fill - Тот же canonical факт, что был применён
   * @param portfolio - Портфель ПОСЛЕ отката, посчитанный upstream-ом
   * @param order - Заявка после отката, если она изменилась
   * @param reason - Причина отката для диагностики
   * @param at - `metadata.createdAt` события
   * @returns `Ok(void)` при успехе или при дубликате, иначе первая непройденная проверка
   *
   * @remarks
   * Реверс здесь НЕ считается — payload несёт уже пересчитанное состояние.
   *
   * `CONFIRMED → REVERTED` отвергается: финальность на то и финальность.
   * Повторный откат уже откаченного исполнения — no-op, и `revertReason`
   * остаётся тем, который проставил ПЕРВЫЙ принятый откат: повторная
   * доставка не переписывает историю.
   *
   * @example
   * ```typescript
   * state.revertFill(fill, portfolioAfterRevert, orderAfterRevert, 'venue FAILED', createdAt);
   * ```
   */
  public revertFill(
    fill: Fill,
    portfolio: Portfolio,
    order: Order | undefined,
    reason: string,
    at: Timestamp,
  ): Result<void, AccountStateError> {
    const prepared = this._prepareFillEconomicEvent(fill, portfolio, order, 'REVERT');
    if (!prepared.ok) return prepared;

    const account = prepared.value;
    const record = account.getFill(fill.id);
    if (record === undefined) {
      return Err(
        new AccountFillNotFoundError(account.venueId, account.accountId, fill.id, 'REVERT'),
      );
    }
    switch (classifyFillTransition(record.status, 'REVERTED')) {
      case 'DUPLICATE':
        return Ok(undefined);
      case 'CONFLICT':
        return Err(
          new AccountFillTransitionError(
            account.venueId,
            account.accountId,
            fill.id,
            record.status,
            'REVERTED',
          ),
        );
      case 'ACCEPT':
        break;
    }

    // Откат исполнения, после которого сверка приняла величину площадки,
    // вернул бы состояние, которого больше нет.
    const early = validateFillBeyondBaseline(account, fill, 'REVERT');
    if (early !== undefined) return Err(early);
    const baseline = validateBaseline(account, portfolio);
    if (baseline !== undefined) return Err(baseline);

    account.commit(
      {
        portfolio,
        ...(order === undefined ? {} : { orders: [order] }),
        fills: [{ ...record, status: 'REVERTED', revertedAt: at, revertReason: reason }],
      },
      at,
    );
    this._version += 1;
    return Ok(undefined);
  }

  /**
   * Применяет authoritative-коррекцию аккаунта одной мутацией.
   *
   * @param correction - Снимок источника и версия, на которой он основан
   * @param at - `metadata.createdAt` события коррекции
   * @returns `Ok(void)` при применении или no-op, иначе первая непройденная проверка
   *
   * @remarks
   * ### Алгоритм
   *
   * ```text
   * 1. аккаунт существует
   * 2. CAS: account.version === expectedAccountVersion
   * 3. портфель принадлежит этому аккаунту на этой площадке и не теряет
   *    authoritative-границу (`Portfolio.baseline`)
   * 4. каждая заявка — владелец, инструмент, неизменяемая идентичность
   * 5. каждое исполнение — владелец, площадка, инструмент, факт, переход
   *    (подтверждённые → CONFIRMED, откатываемые → REVERTED)
   *        ↓ (ни одной записи в Map до этого места)
   * 6. ничего не изменилось → Ok, версии и lastMutationAt не трогаются
   * 7. иначе ОДИН commit → account.version += 1, global version += 1
   * ```
   *
   * Шаги 4–5 строят полный список изменений, не касаясь состояния: первая же
   * ошибка возвращается до записи, и частично применённой коррекции не
   * бывает.
   *
   * ### CAS идёт ДО проверки содержимого
   *
   * Устаревший снимок описывает аккаунт, которого уже нет, поэтому оценивать
   * его содержимое относительно текущего состояния бессмысленно: расхождение,
   * найденное в нём, может оказаться просто следствием того изменения,
   * которого снимок не видел. Конфликт версий — нормальная гонка
   * ({@link AccountReconciliationVersionConflictError}), и отвечать на неё
   * нужно свежим чтением, а не диагнозом снимка.
   *
   * ### Семантика по сущностям
   *
   * ```text
   * Portfolio  принимается целиком; тот же по samePortfolioState — не меняется
   * Order      нет локально → вставить; та же идентичность и состояние → no-op;
   *            та же идентичность, другое состояние → заменить;
   *            другая идентичность под тем же OrderId → Err
   * Fill       нет локально → CONFIRMED (appliedAt = confirmedAt = at,
   *            appliedVersion = версия этой коррекции);
   *            APPLIED → CONFIRMED (appliedAt и appliedVersion сохраняются);
   *            CONFIRMED → no-op;
   *            REVERTED → Err; другой факт под тем же FillId → Err
   * Revert     APPLIED → REVERTED (revertedAt = at, revertReason из коррекции,
   *            appliedVersion сохраняется);
   *            REVERTED → no-op; CONFIRMED → Err; нет локально → Err;
   *            тот же FillId в обоих списках → Err
   * ```
   *
   * Экономику отката здесь не считают, как и экономику исполнения: она уже
   * внутри портфеля коррекции (`Portfolio.revertFill`).
   *
   * Заявки и исполнения, которых нет в коррекции, остаются в состоянии: это
   * upsert, а не замена истории. Venue-ось исполнения (`venueStatus`,
   * `venueStatusAt`) переносится как есть — коррекция её ни стирает, ни
   * придумывает.
   *
   * Переход заявки здесь, как и в `commitOrder`, НЕ проверяется: коррекция —
   * граница исправления, и живой FSM `Order` она не повторяет.
   *
   * @example
   * ```typescript
   * const applied = state.reconcileAccount(
   *   { venueId, accountId, expectedAccountVersion: 5, portfolio, orders, fills, revertedFills: [] },
   *   createdAt,
   * );
   * ```
   */
  public reconcileAccount(
    correction: AccountCorrection,
    at: Timestamp,
  ): Result<void, AccountStateError> {
    const { venueId, accountId, expectedAccountVersion, portfolio } = correction;

    const account = this._resolve(venueId, accountId);
    if (account === undefined) {
      return Err(new AccountNotInitializedError(venueId, accountId, 'ACCOUNT_RECONCILED'));
    }

    if (account.version !== expectedAccountVersion) {
      return Err(
        new AccountReconciliationVersionConflictError(
          venueId,
          accountId,
          expectedAccountVersion,
          account.version,
        ),
      );
    }

    const portfolioIdentity = validatePortfolioIdentity(venueId, accountId, portfolio);
    if (portfolioIdentity !== undefined) return Err(portfolioIdentity);

    // Сверка исправляет суммы, но не валюту: портфель другой валюты — это
    // смена collateral аккаунта, а не коррекция, и молча она не проходит.
    const portfolioCurrency = validatePortfolioCurrency(venueId, accountId, account.portfolio, portfolio);
    if (portfolioCurrency !== undefined) return Err(portfolioCurrency);

    // Сверка вправе сдвинуть authoritative-границу вперёд, но не потерять её.
    const baseline = validateBaseline(account, portfolio, 'REGRESSED');
    if (baseline !== undefined) return Err(baseline);

    const orders = prepareReconciledOrders(account, correction.orders);
    if (!orders.ok) return orders;

    const fills = prepareReconciledFills(account, correction.fills, portfolio, at);
    if (!fills.ok) return fills;

    const reverted = prepareRevertedFills(account, correction, at);
    if (!reverted.ok) return reverted;

    const changedFills = [...fills.value, ...reverted.value];
    const portfolioChanged = !samePortfolioState(account.portfolio, portfolio);
    if (!portfolioChanged && orders.value.length === 0 && changedFills.length === 0) {
      // Снимок совпал с состоянием: мутации нет, и версии это обязаны
      // показывать. Успех сверки — забота её собственного health, а не
      // приватного состояния.
      return Ok(undefined);
    }

    account.commit(
      {
        ...(portfolioChanged ? { portfolio } : {}),
        orders: orders.value,
        fills: changedFills,
      },
      at,
    );
    this._version += 1;
    return Ok(undefined);
  }

  /**
   * Находит состояние аккаунта по паре «площадка + аккаунт».
   *
   * @param venueId - Площадка
   * @param accountId - Аккаунт
   * @returns Состояние либо `undefined`
   *
   * @remarks
   * Ключ второго уровня — canonical строка, поэтому два эквивалентных
   * `AccountId`, собранных в разных местах, находят один и тот же аккаунт.
   */
  private _resolve(venueId: VenueId, accountId: AccountId): AccountRuntimeState | undefined {
    return this._accounts.get(venueId)?.get(accountKey(accountId));
  }

  /**
   * Общая валидация событий, несущих экономику исполнения.
   *
   * @param fill - Canonical факт исполнения
   * @param portfolio - Post-commit портфель
   * @param order - Post-commit заявка, если она есть
   * @param action - Какое событие обрабатывается (для текста ошибки)
   * @returns Разрешённый аккаунт либо первая непройденная проверка
   *
   * @remarks
   * `TRADING_ACCOUNT_FILL_APPLIED` и `TRADING_ACCOUNT_FILL_REVERTED`
   * проверяются одинаково: оба несут `Fill` + `Portfolio` + опциональную
   * заявку и оба обязаны быть согласованы внутри себя. Различаются они только
   * тем, что делают с найденной записью.
   *
   * Проверки идут ДО различения «новый факт / дубликат / конфликт»: событие,
   * несогласованное внутри себя, остаётся дефектом producer'а независимо от
   * того, видели мы это исполнение раньше или нет.
   */
  private _prepareFillEconomicEvent(
    fill: Fill,
    portfolio: Portfolio,
    order: Order | undefined,
    action: Extract<AccountFillAction, 'APPLY' | 'REVERT'>,
  ): Result<AccountRuntimeState, AccountStateError> {
    const venueId = fill.venueId;
    const accountId = fill.accountId;

    const account = this._resolve(venueId, accountId);
    if (account === undefined) {
      return Err(
        new AccountNotInitializedError(
          venueId,
          accountId,
          action === 'APPLY' ? 'FILL_APPLIED' : 'FILL_REVERTED',
        ),
      );
    }

    const portfolioIdentity = validatePortfolioIdentity(venueId, accountId, portfolio);
    if (portfolioIdentity !== undefined) return Err(portfolioIdentity);

    const portfolioCurrency = validatePortfolioCurrency(venueId, accountId, account.portfolio, portfolio);
    if (portfolioCurrency !== undefined) return Err(portfolioCurrency);

    // Исполнение в чужой валюте не могло честно дать этот портфель:
    // `Portfolio.applyFill` его отвергает, значит событие несогласовано.
    const settlementCurrency = validateFillSettlementCurrency(venueId, accountId, fill, portfolio);
    if (settlementCurrency !== undefined) return Err(settlementCurrency);

    // Значение не используется дальше: инструмент вычисляется на чтении.
    // Проверка остаётся — исполнение, которое нельзя связать с рынком, не
    // должно попадать в состояние.
    if (assetIdToInstrumentId(fill.tokenId) === undefined) {
      return Err(
        new AccountInstrumentResolutionError(
          'FILL_TOKEN',
          venueId,
          accountId,
          assetIdToString(fill.tokenId),
        ),
      );
    }

    if (order !== undefined) {
      const link = validateFillOrderLink(venueId, accountId, fill, order);
      if (link !== undefined) return Err(link);

      // Отдельно инструмент заявки НЕ проверяется: `validateFillOrderLink`
      // уже доказал `order.asset === fill.tokenId`, а его разрешимость
      // проверена выше. Второй вызов `assetIdToInstrumentId` дал бы
      // недостижимую ветку отказа и второе место, где живёт одно решение.
      const storedOrder = account.getOrder(order.id);
      if (storedOrder !== undefined) {
        const difference = findOrderIdentityDifference(storedOrder.order, order);
        if (difference !== undefined) {
          return Err(
            new AccountOrderIdentityConflictError(venueId, accountId, order.id, difference),
          );
        }
      }
    }

    const storedFill = account.getFill(fill.id);
    if (storedFill !== undefined) {
      const difference = findFillFactDifference(storedFill.fill, fill);
      if (difference !== undefined) {
        return Err(
          new AccountFillIdentityConflictError(venueId, accountId, fill.id, action, difference),
        );
      }
    }

    return Ok(account);
  }

  /**
   * Находит уже сохранённую запись исполнения и сверяет факт.
   *
   * @param fill - Canonical факт из события
   * @param action - Какое событие обрабатывается
   * @returns Аккаунт и запись либо первая непройденная проверка
   *
   * @remarks
   * Используется подтверждением и наблюдением статуса площадки: ни то, ни
   * другое не несёт портфеля или заявки, поэтому валидация короче — аккаунт,
   * наличие записи, совпадение факта.
   */
  private _resolveStoredFill(
    fill: Fill,
    action: Extract<AccountFillAction, 'CONFIRM' | 'OBSERVE_VENUE_STATUS'>,
  ): Result<{ account: AccountRuntimeState; record: AccountFillRecord }, AccountStateError> {
    const venueId = fill.venueId;
    const accountId = fill.accountId;

    const account = this._resolve(venueId, accountId);
    if (account === undefined) {
      return Err(
        new AccountNotInitializedError(
          venueId,
          accountId,
          action === 'CONFIRM' ? 'FILL_CONFIRMED' : 'FILL_VENUE_STATUS_OBSERVED',
        ),
      );
    }

    const record = account.getFill(fill.id);
    if (record === undefined) {
      return Err(new AccountFillNotFoundError(venueId, accountId, fill.id, action));
    }

    const difference = findFillFactDifference(record.fill, fill);
    if (difference !== undefined) {
      return Err(
        new AccountFillIdentityConflictError(venueId, accountId, fill.id, action, difference),
      );
    }

    return Ok({ account, record });
  }
}

/**
 * Проверяет заявки коррекции и отбирает те, что меняют состояние.
 *
 * @param account - Аккаунт, к которому применяется коррекция
 * @param orders - Authoritative-заявки из события
 * @returns Заявки для записи (новые и изменившиеся) либо первая ошибка
 *
 * @remarks
 * Состояние НЕ трогается: результат — список, который запишет единственный
 * `commit()`. Проверки для каждой заявки — те же, что у `commitOrder`:
 * владелец, разрешимость инструмента, неизменяемая идентичность.
 */
function prepareReconciledOrders(
  account: AccountRuntimeState,
  orders: readonly Order[],
): Result<readonly Order[], AccountStateError> {
  const { venueId, accountId } = account;
  const seen = new Set<OrderId>();
  const changed: Order[] = [];

  for (const order of orders) {
    if (seen.has(order.id)) {
      return Err(new AccountReconciliationDuplicateEntryError('ORDER', venueId, accountId, order.id));
    }
    seen.add(order.id);

    const owner = validateOrderOwner(venueId, accountId, order);
    if (owner !== undefined) return Err(owner);

    if (assetIdToInstrumentId(order.asset) === undefined) {
      return Err(
        new AccountInstrumentResolutionError(
          'ORDER_ASSET',
          venueId,
          accountId,
          assetIdToString(order.asset),
        ),
      );
    }

    const stored = account.getOrder(order.id);
    if (stored !== undefined) {
      const difference = findOrderIdentityDifference(stored.order, order);
      if (difference !== undefined) {
        return Err(new AccountOrderIdentityConflictError(venueId, accountId, order.id, difference));
      }
      // Источник подтвердил то, что уже известно: записывать нечего.
      if (sameOrderState(stored.order, order)) continue;
    }

    changed.push(order);
  }

  return Ok(changed);
}

/**
 * Проверяет исполнения коррекции и строит их итоговые записи.
 *
 * @param account - Аккаунт, к которому применяется коррекция
 * @param fills - Исполнения, существование которых подтвердил источник
 * @param portfolio - Портфель коррекции (его валюта уже сверена с валютой
 *   аккаунта)
 * @param at - `metadata.createdAt` коррекции
 * @returns Записи для записи (новые и перешедшие в CONFIRMED) либо первая ошибка
 *
 * @remarks
 * Коррекция работает с осью РАНТАЙМА (`APPLIED/CONFIRMED/REVERTED`), а не с
 * venue-осью (`TradeStatus`). Присутствие исполнения в этом списке означает,
 * что сделка на площадке финальна, — на нашей оси это подтверждение:
 *
 * ```text
 * нет локально   → { status: CONFIRMED, appliedAt: at, confirmedAt: at,
 *                    appliedVersion: версия этой коррекции }
 * APPLIED        → CONFIRMED, appliedAt и appliedVersion исходные, confirmedAt = at
 * CONFIRMED      → no-op
 * REVERTED       → AccountFillTransitionError (REVERTED → CONFIRMED)
 * ```
 *
 * Переход вычисляет тот же `classifyFillTransition`, что и у live
 * `FILL_CONFIRMED`: у двух входов в `CONFIRMED` одно правило. Владелец,
 * площадка, инструмент и валюта расчёта проверяются
 * {@link validateCorrectionFill} — так же, как у откатываемых исполнений.
 */
function prepareReconciledFills(
  account: AccountRuntimeState,
  fills: readonly Fill[],
  portfolio: Portfolio,
  at: Timestamp,
): Result<readonly AccountFillRecord[], AccountStateError> {
  const { venueId, accountId } = account;
  const seen = new Set<FillId>();
  const changed: AccountFillRecord[] = [];

  for (const fill of fills) {
    if (seen.has(fill.id)) {
      return Err(new AccountReconciliationDuplicateEntryError('FILL', venueId, accountId, fill.id));
    }
    seen.add(fill.id);

    const invalid = validateCorrectionFill(account, fill, portfolio);
    if (invalid !== undefined) return Err(invalid);

    const stored = account.getFill(fill.id);
    if (stored === undefined) {
      // Промежуточного APPLIED нет: экономика уже внутри портфеля коррекции,
      // и симулировать для неё живой жизненный цикл незачем.
      // Версия — та, которую произведёт commit() этой коррекции.
      changed.push({ fill, status: 'CONFIRMED', appliedAt: at, appliedVersion: account.version + 1, confirmedAt: at });
      continue;
    }

    const difference = findFillFactDifference(stored.fill, fill);
    if (difference !== undefined) {
      return Err(
        new AccountFillIdentityConflictError(venueId, accountId, fill.id, 'RECONCILE', difference),
      );
    }

    switch (classifyFillTransition(stored.status, 'CONFIRMED')) {
      case 'DUPLICATE':
        continue;
      case 'CONFLICT':
        return Err(
          new AccountFillTransitionError(venueId, accountId, fill.id, stored.status, 'CONFIRMED'),
        );
      case 'ACCEPT':
        // `...stored` переносит appliedAt, appliedVersion, провенанс и venue-ось как есть.
        changed.push({ ...stored, status: 'CONFIRMED', confirmedAt: at });
        break;
    }
  }

  return Ok(changed);
}

/**
 * Проверяет откатываемые исполнения коррекции и строит их итоговые записи.
 *
 * @param account - Аккаунт, к которому применяется коррекция
 * @param correction - Коррекция целиком: откаты и список подтверждённых
 *   (тот же `FillId` в обоих списках — противоречие)
 * @param at - `metadata.createdAt` коррекции
 * @returns Записи, перешедшие в REVERTED, либо первая ошибка
 *
 * @remarks
 * ```text
 * нет локально   → AccountFillNotFoundError: откатывать нечего
 * APPLIED        → REVERTED, revertedAt = at, revertReason из коррекции
 * REVERTED       → no-op (причина первого отката сохраняется)
 * CONFIRMED      → AccountFillTransitionError: финальность не откатывается
 * ```
 *
 * Тот же `classifyFillTransition`, что у live `FILL_REVERTED`, и те же
 * проверки владельца, инструмента и валюты, что у подтверждённых
 * исполнений коррекции.
 */
function prepareRevertedFills(
  account: AccountRuntimeState,
  correction: AccountCorrection,
  at: Timestamp,
): Result<readonly AccountFillRecord[], AccountStateError> {
  const { venueId, accountId } = account;
  const seen = new Set<FillId>(correction.fills.map((fill) => fill.id));
  const changed: AccountFillRecord[] = [];

  for (const { fill, reason } of correction.revertedFills) {
    if (seen.has(fill.id)) {
      return Err(new AccountReconciliationDuplicateEntryError('FILL', venueId, accountId, fill.id));
    }
    seen.add(fill.id);

    const invalid = validateCorrectionFill(account, fill, correction.portfolio);
    if (invalid !== undefined) return Err(invalid);

    const stored = account.getFill(fill.id);
    if (stored === undefined) {
      return Err(new AccountFillNotFoundError(venueId, accountId, fill.id, 'RECONCILE'));
    }

    const difference = findFillFactDifference(stored.fill, fill);
    if (difference !== undefined) {
      return Err(
        new AccountFillIdentityConflictError(venueId, accountId, fill.id, 'RECONCILE', difference),
      );
    }

    switch (classifyFillTransition(stored.status, 'REVERTED')) {
      case 'DUPLICATE':
        continue;
      case 'CONFLICT':
        return Err(
          new AccountFillTransitionError(venueId, accountId, fill.id, stored.status, 'REVERTED'),
        );
      case 'ACCEPT':
        changed.push({ ...stored, status: 'REVERTED', revertedAt: at, revertReason: reason });
        break;
    }
  }

  return Ok(changed);
}

/**
 * Проверки исполнения коррекции, не зависящие от его перехода.
 *
 * @param account - Аккаунт, к которому применяется коррекция
 * @param fill - Исполнение из коррекции
 * @param portfolio - Портфель коррекции
 * @returns Первая ошибка либо `undefined`
 *
 * @remarks
 * У live-событий владельца задаёт сам `Fill`. Коррекция же адресует аккаунт
 * полями payload, и каждое исполнение обязано им соответствовать. Валюта
 * расчёта сверяется с портфелем коррекции тем же
 * `validateFillSettlementCurrency`, что и у live `FILL_APPLIED`/
 * `FILL_REVERTED`: иначе USDC-исполнение вошло бы в pUSD-аккаунт через
 * сверку в обход инварианта валюты.
 */
function validateCorrectionFill(
  account: AccountRuntimeState,
  fill: Fill,
  portfolio: Portfolio,
): AccountStateError | undefined {
  const { venueId, accountId } = account;
  if (fill.venueId !== venueId) {
    return new AccountIdentityMismatchError('FILL_VENUE', venueId, accountId, venueId, fill.venueId);
  }
  if (!accountIdEquals(fill.accountId, accountId)) {
    return new AccountIdentityMismatchError(
      'FILL_ACCOUNT',
      venueId,
      accountId,
      accountIdToString(accountId),
      accountIdToString(fill.accountId),
    );
  }
  if (assetIdToInstrumentId(fill.tokenId) === undefined) {
    return new AccountInstrumentResolutionError(
      'FILL_TOKEN',
      venueId,
      accountId,
      assetIdToString(fill.tokenId),
    );
  }
  return validateFillSettlementCurrency(venueId, accountId, fill, portfolio);
}

/**
 * Сверяет идентичность портфеля с идентичностью аккаунта.
 *
 * @param venueId - Площадка владельца
 * @param accountId - Аккаунт владельца
 * @param portfolio - Портфель из события
 * @returns Ошибку при первом расхождении либо `undefined`
 *
 * @remarks
 * Проверяются все три места, где идентичность продублирована:
 * `portfolio.accountId`, `portfolio.balance.accountId()` и
 * `portfolio.balance.venueId()`. Проверять только первое недостаточно —
 * `Balance` хранит собственную пару, и агрегат с правильным владельцем может
 * нести баланс чужой площадки.
 */
function validatePortfolioIdentity(
  venueId: VenueId,
  accountId: AccountId,
  portfolio: Portfolio,
): AccountPortfolioIdentityMismatchError | undefined {
  const expected = accountIdToString(accountId);

  if (!accountIdEquals(portfolio.accountId, accountId)) {
    return new AccountPortfolioIdentityMismatchError(
      'accountId',
      venueId,
      accountId,
      expected,
      accountIdToString(portfolio.accountId),
    );
  }

  const balanceAccountId = portfolio.balance.accountId();
  if (!accountIdEquals(balanceAccountId, accountId)) {
    return new AccountPortfolioIdentityMismatchError(
      'balanceAccountId',
      venueId,
      accountId,
      expected,
      accountIdToString(balanceAccountId),
    );
  }

  const balanceVenueId = portfolio.balance.venueId();
  if (balanceVenueId !== venueId) {
    return new AccountPortfolioIdentityMismatchError(
      'balanceVenueId',
      venueId,
      accountId,
      venueId,
      balanceVenueId,
    );
  }

  return undefined;
}

/**
 * Сверяет валюту нового портфеля с валютой аккаунта.
 *
 * @param venueId - Площадка владельца
 * @param accountId - Аккаунт владельца
 * @param current - Текущий портфель аккаунта (задаёт его валюту)
 * @param next - Портфель из события
 * @returns `undefined`, если валюта та же, иначе ошибка
 *
 * @remarks
 * Один аккаунт — один денежный collateral: валюту задал портфель
 * инициализации, и ни заявка, ни исполнение, ни сверка её не меняют.
 * pUSD-аккаунт, получивший USDC-портфель, иначе молча стал бы другим
 * счётом — с теми же цифрами в другом токене.
 *
 * @example
 * ```typescript
 * const mismatch = validatePortfolioCurrency(venueId, accountId, account.portfolio, portfolio);
 * if (mismatch !== undefined) return Err(mismatch);
 * ```
 */
function validatePortfolioCurrency(
  venueId: VenueId,
  accountId: AccountId,
  current: Portfolio,
  next: Portfolio,
): AccountPortfolioIdentityMismatchError | undefined {
  const expected = current.balance.currency();
  const actual = next.balance.currency();
  if (actual === expected) return undefined;
  return new AccountPortfolioIdentityMismatchError('balanceCurrency', venueId, accountId, expected, actual);
}

/**
 * Живое исполнение обязано быть позже authoritative-границы аккаунта.
 *
 * @param account - Аккаунт
 * @param fill - Исполнение
 * @param action - Что с ним делают
 * @returns Ошибка либо `undefined`, если исполнение позже всех границ
 *
 * @remarks
 * Граница берётся из ТЕКУЩЕГО портфеля аккаунта, а не из портфеля события:
 * producer мог посчитать его ещё до коррекции.
 *
 * @example
 * ```typescript
 * const early = validateFillBeyondBaseline(account, fill, 'APPLY');
 * if (early !== undefined) return Err(early);
 * ```
 */
function validateFillBeyondBaseline(
  account: AccountRuntimeState,
  fill: Fill,
  action: Extract<AccountFillAction, 'APPLY' | 'REVERT'>,
): AccountFillPrecedesBaselineError | undefined {
  const instrumentId = assetIdToInstrumentId(fill.tokenId);
  if (instrumentId === undefined) return undefined; // уже отвергнуто _prepareFillEconomicEvent
  const boundary = fillPrecedesBaseline(account.portfolio.baseline, instrumentId, fill.timestamp);
  if (boundary === undefined) return undefined;
  return new AccountFillPrecedesBaselineError(account.venueId, account.accountId, fill.id, action, boundary);
}

/**
 * Портфель, который предлагают записать, знает authoritative-границу аккаунта.
 *
 * @param account - Аккаунт
 * @param next - Предложенный портфель
 * @param forbidden - Какое отличие недопустимо; по умолчанию любое (живое событие)
 * @returns Ошибка либо `undefined`
 *
 * @remarks
 * Живое событие CAS не несёт, поэтому портфель, посчитанный до коррекции,
 * иначе молча её отменил бы. Границу двигает только сверка.
 *
 * @example
 * ```typescript
 * const mismatch = validateBaseline(account, portfolio);
 * if (mismatch !== undefined) return Err(mismatch);
 * ```
 */
function validateBaseline(
  account: AccountRuntimeState,
  next: Portfolio,
  forbidden?: PortfolioBaselineDifference['direction'],
): AccountPortfolioBaselineMismatchError | undefined {
  const difference = findBaselineDifference(account.portfolio.baseline, next.baseline, forbidden);
  if (difference === undefined) return undefined;
  return new AccountPortfolioBaselineMismatchError(
    account.venueId,
    account.accountId,
    difference.subject,
    difference.direction,
  );
}

/**
 * Сверяет валюту расчёта исполнения с валютой портфеля события.
 *
 * @param venueId - Площадка владельца
 * @param accountId - Аккаунт владельца
 * @param fill - Исполнение события
 * @param portfolio - Портфель события
 * @returns `undefined`, если исполнение рассчитывается в валюте портфеля, иначе ошибка
 *
 * @remarks
 * Экономику здесь не считают, но пару «исполнение + портфель» хранят вместе.
 * Пара, где `Fill` рассчитан в USDC, а портфель в pUSD, не может быть
 * результатом `Portfolio.applyFill` (тот её отвергает) — значит, это дефект
 * producer'а, и в состояние он не попадает.
 *
 * @example
 * ```typescript
 * const mismatch = validateFillSettlementCurrency(venueId, accountId, fill, portfolio);
 * if (mismatch !== undefined) return Err(mismatch);
 * ```
 */
function validateFillSettlementCurrency(
  venueId: VenueId,
  accountId: AccountId,
  fill: Fill,
  portfolio: Portfolio,
): AccountPortfolioIdentityMismatchError | undefined {
  const settlement = fill.settlementAssetId;
  const actual = portfolio.balance.currency();
  if (settlement.type === 'CURRENCY' && settlement.currency === actual) return undefined;
  const expected = settlement.type === 'CURRENCY' ? settlement.currency : assetIdToString(settlement);
  return new AccountPortfolioIdentityMismatchError('balanceCurrency', venueId, accountId, expected, actual);
}

/**
 * Сверяет владельца заявки с владельцем из payload.
 *
 * @param venueId - Площадка владельца
 * @param accountId - Аккаунт владельца
 * @param order - Заявка из события
 * @returns Ошибку либо `undefined`
 *
 * @remarks
 * Для нового торгового рантайма `order.accountId` обязателен: без владельца
 * нельзя ни отнести заявку к аккаунту, ни запретить отмену чужой. Сам
 * `Order` держит поле опциональным ради старых снапшотов — это отдельный
 * будущий cleanup домена, и ослаблять из-за него контракт приватного
 * состояния незачем.
 */
function validateOrderOwner(
  venueId: VenueId,
  accountId: AccountId,
  order: Order,
): AccountOrderAccountMissingError | AccountIdentityMismatchError | undefined {
  const owner = order.accountId;
  if (owner === undefined) {
    return new AccountOrderAccountMissingError(venueId, accountId, order.id);
  }
  if (!accountIdEquals(owner, accountId)) {
    return new AccountIdentityMismatchError(
      'ORDER_ACCOUNT',
      venueId,
      accountId,
      accountIdToString(accountId),
      accountIdToString(owner),
    );
  }
  return undefined;
}

/**
 * Сверяет связь заявки и исполнения внутри одного события.
 *
 * @param venueId - Площадка владельца
 * @param accountId - Аккаунт владельца
 * @param fill - Исполнение из события
 * @param order - Заявка из того же события
 * @returns Ошибку при первом расхождении либо `undefined`
 *
 * @remarks
 * Событие атомарно, поэтому либо оба факта относятся к одной сделке, либо
 * событие отвергается целиком. Частично применить его нельзя — в этом и
 * состоит смысл атомарности.
 */
function validateFillOrderLink(
  venueId: VenueId,
  accountId: AccountId,
  fill: Fill,
  order: Order,
): AccountStateError | undefined {
  const owner = order.accountId;
  if (owner === undefined) {
    return new AccountOrderAccountMissingError(venueId, accountId, order.id);
  }
  if (!accountIdEquals(owner, fill.accountId)) {
    return new AccountIdentityMismatchError(
      'FILL_ORDER_ACCOUNT',
      venueId,
      accountId,
      accountIdToString(fill.accountId),
      accountIdToString(owner),
    );
  }
  if (order.id !== fill.orderId) {
    return new AccountFillOrderLinkError(
      'orderId',
      venueId,
      accountId,
      fill.id,
      fill.orderId,
      order.id,
    );
  }
  if (!AssetIdHelpers.equals(order.asset, fill.tokenId)) {
    return new AccountFillOrderLinkError(
      'asset',
      venueId,
      accountId,
      fill.id,
      assetIdToString(fill.tokenId),
      assetIdToString(order.asset),
    );
  }
  return undefined;
}
