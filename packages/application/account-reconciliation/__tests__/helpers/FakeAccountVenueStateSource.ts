/**
 * Управляемый fake `IAccountVenueStateSource` — внешняя площадка целевой
 * сверки.
 *
 * @remarks
 * Отвечает так, как обязан отвечать настоящий адаптер, — ПОД ЗАПРОШЕННЫЙ
 * scope: `assetBalances` — ровно активы scope (ноль явно), `recentFills` —
 * только рынки scope; `collateralBalance` и `openOrders` — на весь аккаунт.
 * Поэтому объединение scope координатором проверяется по-настоящему: matcher
 * отверг бы ответ, не совпадающий с запросом.
 *
 * Умеет: удерживать чтение (`holdNext`), отказывать (`Err`) или бросать,
 * отвечать на `getOrderState` чужой заявкой, считать вызовы и параллельность,
 * запоминать scope каждого прохода.
 */
import { accountKey } from '@polymarket/account-state';
import { assetIdToString, type AccountId, type OrderId, type VenueId } from '@polymarket/ids';
import { Err, Ok, type Result } from '@polymarket/result';
import type { Money, Quantity } from '@polymarket/value-objects';
import {
  AccountReconciliationSourceError,
  type AccountVenueStateScope,
  type AccountVenueStateSourceOperation,
  type AuthoritativeAccountState,
  type AuthoritativeFillState,
  type AuthoritativeOpenOrderState,
  type AuthoritativeOrderState,
  type AuthoritativeOutcomeAssetId,
  type IAccountVenueStateSource,
} from '../../src/index.js';
import { qty } from './matcherFixtures.js';

/** «Мир» площадки одного аккаунта. */
interface VenueWorld {
  collateral: Money | undefined;
  balances: Map<string, { readonly asset: AuthoritativeOutcomeAssetId; readonly quantity: Quantity }>;
  openOrders: readonly AuthoritativeOpenOrderState[];
  fills: readonly AuthoritativeFillState[];
  /** Ответы getOrderState по запрошенному OrderId */
  readonly orders: Map<string, AuthoritativeOrderState | undefined>;
}

/** Как отказывает метод. */
type FailureMode = 'ERR' | 'THROW';

/** Удержание одного вызова. */
export interface VenueHold {
  /** Вызов вошёл и ждёт */
  readonly entered: Promise<void>;
  /** Отпустить вызов */
  release(): void;
}

interface PendingHold {
  readonly method: AccountVenueStateSourceOperation;
  readonly account: string | undefined;
  readonly markEntered: () => void;
  readonly gate: Promise<void>;
}

/** Ручка настройки площадки одного аккаунта. */
export interface FakeVenueAccountHandle {
  /** Текущее состояние площадки (балансы и сделки фильтруются по scope запроса) */
  setState(state: AuthoritativeAccountState): FakeVenueAccountHandle;
  /** Ответ getOrderState по заявке; `undefined` — площадка не доказала состояние */
  answerOrder(orderId: OrderId, answer: AuthoritativeOrderState | undefined): FakeVenueAccountHandle;
}

/** Fake площадки для целевой сверки. */
export class FakeAccountVenueStateSource implements IAccountVenueStateSource {
  /** Сколько раз вызван каждый метод */
  public readonly calls: Record<AccountVenueStateSourceOperation, number> = {
    getAccountState: 0,
    getOrderState: 0,
  };
  /** Все запрошенные getOrderState по порядку */
  public readonly getOrderStateCalls: OrderId[] = [];
  /** Scope каждого getAccountState по порядку */
  public readonly scopes: AccountVenueStateScope[] = [];

  private readonly _worlds = new Map<string, VenueWorld>();
  private readonly _failures = new Map<AccountVenueStateSourceOperation, FailureMode>();
  private readonly _holds: PendingHold[] = [];
  private readonly _inFlight = new Map<string, number>();
  private readonly _peak = new Map<string, number>();

  /**
   * Наибольшее число одновременных вызовов метода.
   *
   * @param method - Метод
   * @param accountId - Аккаунт; без него — по всем аккаунтам
   * @returns Пик параллельности
   */
  public peakConcurrency(method: AccountVenueStateSourceOperation, accountId?: AccountId): number {
    return this._peak.get(concurrencyKey(method, accountId === undefined ? '*' : accountKey(accountId))) ?? 0;
  }

  /**
   * Настройка площадки аккаунта.
   *
   * @param accountId - Аккаунт
   * @returns Ручка настройки
   */
  public account(accountId: AccountId): FakeVenueAccountHandle {
    const world = this._world(accountId);
    const handle: FakeVenueAccountHandle = {
      setState: (state) => {
        world.collateral = state.collateralBalance;
        world.balances = new Map(state.assetBalances.map((balance) => [assetIdToString(balance.asset), balance]));
        world.openOrders = state.openOrders;
        world.fills = state.recentFills;
        return handle;
      },
      answerOrder: (orderId, answer) => {
        world.orders.set(String(orderId), answer);
        return handle;
      },
    };
    return handle;
  }

  /**
   * Заставляет метод отказывать.
   *
   * @param method - Метод
   * @param mode - `ERR` — вернуть `Err`; `THROW` — нарушить контракт и бросить
   */
  public fail(method: AccountVenueStateSourceOperation, mode: FailureMode = 'ERR'): void {
    this._failures.set(method, mode);
  }

  /**
   * Возвращает методу нормальную работу.
   *
   * @param method - Метод
   */
  public recover(method: AccountVenueStateSourceOperation): void {
    this._failures.delete(method);
  }

  /**
   * Удерживает следующий вызов метода (для аккаунта либо любого).
   *
   * @param method - Метод
   * @param accountId - Аккаунт; без него — первый вызов любого аккаунта
   * @returns Удержание
   */
  public holdNext(method: AccountVenueStateSourceOperation, accountId?: AccountId): VenueHold {
    let markEntered!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this._holds.push({
      method,
      account: accountId === undefined ? undefined : accountKey(accountId),
      markEntered,
      gate,
    });
    return { entered, release };
  }

  /** {@inheritDoc IAccountVenueStateSource.getAccountState} */
  public getAccountState(
    venueId: VenueId,
    accountId: AccountId,
    scope: AccountVenueStateScope,
  ): Promise<Result<AuthoritativeAccountState, AccountReconciliationSourceError>> {
    this.scopes.push(scope);
    return this._serve('getAccountState', venueId, accountId, undefined, (world) => {
      if (world.collateral === undefined) {
        return Err(
          new AccountReconciliationSourceError('getAccountState', venueId, accountId, 'fake venue: state is not configured'),
        );
      }
      const markets = new Set(scope.marketIds.map(String));
      return Ok({
        collateralBalance: world.collateral,
        // Ровно активы scope, ноль явно — как обязан настоящий адаптер.
        assetBalances: scope.assets.map(
          (asset) => world.balances.get(assetIdToString(asset)) ?? { asset, quantity: qty('0') },
        ),
        openOrders: world.openOrders,
        recentFills: world.fills.filter((item) => markets.has(String(item.fill.marketId))),
      });
    });
  }

  /** {@inheritDoc IAccountVenueStateSource.getOrderState} */
  public getOrderState(
    venueId: VenueId,
    accountId: AccountId,
    orderId: OrderId,
  ): Promise<Result<AuthoritativeOrderState | undefined, AccountReconciliationSourceError>> {
    this.getOrderStateCalls.push(orderId);
    return this._serve('getOrderState', venueId, accountId, orderId, (world) => Ok(world.orders.get(String(orderId))));
  }

  /**
   * Общий путь ответа: счётчики, удержание, отказ, параллельность.
   *
   * @param method - Метод
   * @param venueId - Площадка
   * @param accountId - Аккаунт
   * @param orderId - Заявка адресного запроса
   * @param respond - Ответ при нормальной работе
   * @returns Ответ метода
   */
  private async _serve<T>(
    method: AccountVenueStateSourceOperation,
    venueId: VenueId,
    accountId: AccountId,
    orderId: OrderId | undefined,
    respond: (world: VenueWorld) => Result<T, AccountReconciliationSourceError>,
  ): Promise<Result<T, AccountReconciliationSourceError>> {
    const key = accountKey(accountId);
    this.calls[method] += 1;
    this._enter(method, key);
    try {
      const holdIndex = this._holds.findIndex(
        (hold) => hold.method === method && (hold.account === undefined || hold.account === key),
      );
      if (holdIndex >= 0) {
        const [hold] = this._holds.splice(holdIndex, 1);
        hold!.markEntered();
        await hold!.gate;
      } else {
        await Promise.resolve();
      }
      const failure = this._failures.get(method);
      if (failure === 'THROW') throw new Error(`fake venue: ${method} exploded`);
      if (failure === 'ERR') {
        return Err(
          new AccountReconciliationSourceError(method, venueId, accountId, 'fake venue: HTTP 503', {
            ...(orderId === undefined ? {} : { orderId }),
          }),
        );
      }
      return respond(this._world(accountId));
    } finally {
      this._leave(method, key);
    }
  }

  private _world(accountId: AccountId): VenueWorld {
    const key = accountKey(accountId);
    let world = this._worlds.get(key);
    if (world === undefined) {
      world = { collateral: undefined, balances: new Map(), openOrders: [], fills: [], orders: new Map() };
      this._worlds.set(key, world);
    }
    return world;
  }

  private _enter(method: AccountVenueStateSourceOperation, account: string): void {
    for (const key of [concurrencyKey(method, account), concurrencyKey(method, '*')]) {
      const now = (this._inFlight.get(key) ?? 0) + 1;
      this._inFlight.set(key, now);
      this._peak.set(key, Math.max(this._peak.get(key) ?? 0, now));
    }
  }

  private _leave(method: AccountVenueStateSourceOperation, account: string): void {
    for (const key of [concurrencyKey(method, account), concurrencyKey(method, '*')]) {
      this._inFlight.set(key, (this._inFlight.get(key) ?? 1) - 1);
    }
  }
}

/**
 * Ключ счётчика параллельности.
 *
 * @param method - Метод
 * @param account - Ключ аккаунта либо `*`
 * @returns Ключ
 */
function concurrencyKey(method: AccountVenueStateSourceOperation, account: string): string {
  return `${method}\n${account}`;
}
