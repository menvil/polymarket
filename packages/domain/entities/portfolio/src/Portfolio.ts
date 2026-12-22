/**
 * Portfolio — агрегат портфеля трейдера
 *
 * @remarks
 * Portfolio — aggregate root, объединяющий:
 * - **Balance** (баланс): available/reserved средства через `@polymarket/value-objects/balance`
 * - **Positions** (позиции): карта `InstrumentId → Position`
 * - **TokenReservations** (резервации токенов): карта `InstrumentId → Quantity` для SELL ордеров
 *
 * ### Архитектурные решения
 *
 * **1. Balance VO вместо `cash + reservedCash`:**
 * Прежний вариант хранил `cash: Money` и `reservedCash: Money` отдельно.
 * Теперь `balance: Balance` инкапсулирует оба поля и предоставляет
 * атомарные операции через `BalanceService` (reserve/unfreezeReserved/consumeReserved).
 *
 * **2. `ReadonlyMap<InstrumentId, Position>` вместо строковых ключей:**
 * Typed ключи предотвращают ошибки при перепутывании ID разных сущностей.
 *
 * **3. `upsertPosition(position)` вместо add/update/remove:**
 * - Если позиция открыта — добавляет/обновляет в карте.
 * - Если `position.isClosed()` — удаляет из карты (позиция закрыта, хранить не нужно).
 *
 * **4. Валюация вынесена в `getTotalValue` / `getTotalUnrealizedPnL`:**
 * Оценка рыночной стоимости требует текущих котировок — внешних данных,
 * которые не являются частью доменного состояния Portfolio.
 * Это не "presentation/analytics": risk checks, margin и liquidation
 * используют те же расчёты — но они зависят от внешних цен,
 * поэтому не встраиваются в агрегат.
 *
 * **5. Immutability:**
 * Все мутирующие методы возвращают НОВЫЙ Portfolio. Исходный не изменяется.
 *
 * **6. Методы с балансом возвращают `Result`:**
 * Операции с балансом могут завершиться ошибкой (например, недостаточно средств).
 * Возврат `Result<Portfolio, InvalidBalanceError>` делает это явным на уровне типов.
 *
 * **7. Позиция — канонический `Position`, без промежуточного интерфейса:**
 * Раньше здесь жил `IPosition` — структурный контракт, позволявший подставить
 * любую реализацию. Подставлять оказалось нечего: единственным классом,
 * объявлявшим `implements IPosition`, был вырожденный `SimplePosition` из
 * этого же пакета, а `Position` совместимость держал случайно, без `implements`.
 *
 * Хуже того, интерфейс мешал: `PortfolioService` — единственный код, который
 * реально работал с позицией, — был вынужден писать `instanceof Position`,
 * потому что `IPosition` не выставлял лоты.
 *
 * Поэтому Portfolio зависит от `@polymarket/position` напрямую. Цикла нет:
 * `position` от portfolio не зависит. Заодно ушло ослабление типов —
 * `Pick<Quantity, 'value'>` заменён настоящими `Quantity`/`OutcomePrice`.
 *
 * Вернуть интерфейс стоит только если появится реальная граница подмены;
 * принцип «у сущности должен быть интерфейс» сам по себе такой границей не
 * является.
 *
 * **8. tokenBalances — токены по инструментам, доступные и зарезервированные:**
 * При размещении SELL ордера токены резервируются, чтобы предотвратить двойную
 * продажу. Симметрично USDC-резервациям для BUY ордеров.
 *
 * Хранится обе части, а не одна: раньше «доступное» ВЫЧИСЛЯЛОСЬ как
 * `position.quantity − reserved` и при отрицательном результате молча
 * зажималось в ноль — то есть нарушенный инвариант не просто не ловился, а
 * маскировался.
 *
 * ### Инвариант агрегата
 * ```
 * Position.quantity == TokenBalance.available + TokenBalance.reserved
 * ```
 *
 * Проверяется в единственной точке сборки состояния — и в мутаторах, и в
 * {@link Portfolio.create}. Второе существенно: иначе оставался бы публичный
 * вход, через который агрегат собирается сразу несогласованным.
 *
 * ### Жизненный цикл баланса
 * ```
 * reserveForOrder(amount)    →  available -= amount, reserved += amount
 * releaseReservation(amount) →  available += amount, reserved -= amount
 * applyDebit(amount)         →  reserved -= amount (списание из reserved)
 * applyCredit(amount)        →  available += amount (зачисление)
 * ```
 *
 * ### Жизненный цикл токенов (SELL ордера)
 * ```
 * reserveTokens(id, qty)  →  available -= qty, reserved += qty
 * releaseTokens(id, qty)  →  reserved -= qty, available += qty
 * ```
 *
 * ### Исполнение и его откат
 * ```
 * applyFill(fill)                    →  деньги, позиция (лот / FIFO), токены
 * revertFill(fill, positionBefore)   →  позиция = positionBefore (доказано повтором),
 *                                       деньги = −нетто-поток исполнения
 * ```
 *
 * Резервация — перекладывание, а не расход: количество позиции при ней не
 * меняется, и инвариант сохраняется.
 *
 * ### Принятие факта площадки
 * ```
 * adoptCollateralTotal(total, observedAt)   →  available = total − reserved
 * adoptInstrumentQuantity({...})            →  позиция и токены = количество площадки
 * ```
 *
 * Это не исполнения: ни лота, ни цены, ни PnL они не создают. Обе двигают
 * {@link Portfolio.baseline} — границу, до которой эффект любого исполнения
 * может быть уже учтён. Исполнение не позже границы `applyFill` и `revertFill`
 * отвергают, пока вызывающий не докажет обратное фактом площадки.
 *
 * @example
 * ```typescript
 * import { Portfolio } from './Portfolio';
 * import { Balance } from '@polymarket/value-objects/balance';
 * import { Money } from '@polymarket/value-objects/money';
 * import { asPortfolioId } from './value-objects';
 *
 * const balance = Balance.withZeroReserved(
 *   Money.of(10000, 'USDC'),
 *   accountId,
 *   venueId
 * );
 *
 * const portfolioResult = Portfolio.create({
 *   id: asPortfolioId('portfolio-abc'),
 *   accountId,
 *   balance,
 * });
 *
 * if (portfolioResult.ok) {
 *   const portfolio = portfolioResult.value;
 *   const reserveResult = portfolio.reserveForOrder(Money.of(3000, 'USDC'));
 *   if (reserveResult.ok) {
 *     const reserved = reserveResult.value;
 *     console.log(reserved.balance.available().value()); // 7000
 *     console.log(reserved.balance.reserved().value());  // 3000
 *   }
 * }
 * ```
 */

// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- внутренняя Decimal-арифметика/парсинг границы после VO-типизированного публичного API, см. docs/architecture/boundary-contract.md, Решение 1
import Decimal from 'decimal.js';
import { Quantity } from '@polymarket/value-objects';
import { Result, Ok, Err } from '@polymarket/result';
import type { InstrumentId, AccountId, SupportedCurrency } from '@polymarket/ids';
import { InvalidBalanceError } from '@polymarket/errors';
import { Balance, BalanceService, ValidateCurrencyMatch } from '@polymarket/value-objects/balance';
import type { Fill } from '@polymarket/fill';
import { Position, PositionLot, samePositionState } from '@polymarket/position';
import type { Timestamp } from '@polymarket/timestamp';
import {
  accountIdEquals,
  accountIdToString,
  assetIdToInstrumentId,
  assetIdToString,
  type AssetId,
  type PositionId,
} from '@polymarket/ids';
import { TokenBalance } from '@polymarket/value-objects/token-balance';
import { Money } from '@polymarket/value-objects/money';
import type { PortfolioId } from './value-objects/index.js';
import {
  EMPTY_PORTFOLIO_BASELINE,
  fillPrecedesBaseline,
  type InstrumentBaseline,
  type PortfolioBaseline,
} from './portfolioBaseline.js';
import { PortfolioValidationError, PortfolioOperationError } from '@polymarket/errors/portfolio';

/**
 * Параметры создания Portfolio
 */
export interface PortfolioParams {
  /** Уникальный идентификатор портфеля */
  readonly id: PortfolioId;
  /** ID аккаунта владельца */
  readonly accountId: AccountId;
  /** Начальный баланс (available + reserved) */
  readonly balance: Balance;
  /** Начальные позиции (опционально) */
  readonly positions?: ReadonlyMap<InstrumentId, Position>;
  /** Резервации outcome-токенов для открытых SELL ордеров (опционально) */
  readonly tokenBalances?: ReadonlyMap<InstrumentId, TokenBalance>;
  /** Authoritative-граница (опционально; по умолчанию ничего не принималось) */
  readonly baseline?: PortfolioBaseline;
}

/**
 * Доказательство, что исполнение не входит в принятую у площадки величину.
 *
 * @remarks
 * `PROVEN_BY_VENUE` — у вызывающего есть факт площадки, который говорит об этом
 * сам, а не через итоговые числа: например, прогресс заявки исполнения, который
 * при принятии величины ещё не вырос.
 *
 * ```text
 * исполнение настоящее                    не основание: учтённое дважды — тоже
 *                                         настоящее
 * разница с площадкой равна его эффекту   не основание: ту же разницу даёт
 *                                         перевод, а исполнение уже внутри
 * ```
 *
 * Совпадение итога с площадкой остаётся обязательной ПРОВЕРКОЙ результата, но не
 * доказательством.
 */
export type BeyondBaselineProof = 'PROVEN_BY_VENUE';

/**
 * Portfolio — immutable aggregate root
 *
 * @remarks
 * Все поля readonly. Мутирующие операции возвращают НОВЫЙ Portfolio.
 */
/**
 * Параметры применения исполнения к портфелю.
 *
 * @remarks
 * `reservedNotional` обязателен для BUY и не используется для SELL. Так
 * получается потому, что резервируются РАЗНЫЕ вещи: под покупку — деньги
 * (`reserveForOrder`), под продажу — токены (`reserveTokens`). Компилятор
 * различить эти случаи не может: сторона исполнения — значение времени
 * выполнения, а не параметр типа, поэтому отсутствие суммы на BUY даёт `Err`.
 */
export interface ApplyFillParams {
  /** Идентификатор позиции — используется, если позиция открывается впервые */
  readonly positionId: PositionId;
  /**
   * BUY: какую часть денежной резервации заявки освобождает ЭТО исполнение.
   *
   * @remarks
   * Передаётся вызывающим, а не выводится из `fill.price × fill.size`:
   * резервация создавалась по цене ЗАЯВКИ, а сделка может пройти по лучшей
   * цене. Вычислять снимаемую сумму по цене сделки значило бы оставлять на
   * резервации хвосты, которые никто потом не снимет.
   *
   * Эта сумма только СНИМАЕТСЯ с резервации (возвращается в available);
   * оплачивается фактический поток сделки — `fill.getNetCashFlow()`
   * (номинал по цене сделки + комиссия). Разница при улучшении цены остаётся
   * в available.
   *
   * Частичное исполнение снимает часть резервации; остаток остаётся под
   * неисполненным объёмом заявки.
   */
  readonly reservedNotional?: Money;
  /**
   * Нужно только исполнению не позже {@link Portfolio.baseline}.
   *
   * @remarks
   * Живой producer этого доказательства не имеет и не передаёт: у него нет
   * наблюдения площадки. Его исполнение отвергается и ждёт сверки.
   */
  readonly beyondBaseline?: BeyondBaselineProof;
}

/** Параметры отката исполнения. */
export interface RevertFillParams {
  /**
   * Нужно только исполнению не позже границы collateral.
   *
   * @remarks
   * Границу ИНСТРУМЕНТА не снимает и оно: после принятия количества позиция до
   * исполнения больше ничего не описывает.
   */
  readonly beyondBaseline?: BeyondBaselineProof;
}

/** Параметры принятия количества инструмента. */
export interface AdoptInstrumentQuantityParams {
  /** Outcome-токен */
  readonly asset: AssetId;
  /** Полное количество у площадки, включая стоящее под SELL */
  readonly quantity: Quantity;
  /**
   * Authoritative-граница: исполненное не позже неё могло войти в `quantity`.
   *
   * @remarks
   * Не раньше конца чтения площадки: более ранняя граница пропустила бы сделку,
   * которая в количестве уже есть, и та посчиталась бы второй раз.
   */
  readonly observedAt: Timestamp;
  /** Идентификатор позиции — используется, если её ещё нет */
  readonly positionId: PositionId;
  /**
   * Момент, в который токены уже ДОКАЗУЕМО были на аккаунте; по умолчанию —
   * `observedAt`. Используется, только если позиции ещё нет.
   *
   * @remarks
   * Наблюдение говорит «сейчас их столько», а подтверждённая продажа раньше
   * него — что тогда они уже были. Без этого факта позиция «открылась» бы
   * позже собственной продажи, и та легла бы в историю задним числом.
   */
  readonly heldSince?: Timestamp;
}

export class Portfolio {
  /** Уникальный идентификатор портфеля */
  public readonly id: PortfolioId;

  /** ID аккаунта владельца */
  public readonly accountId: AccountId;

  /** Баланс: available + reserved средства */
  public readonly balance: Balance;

  /** Карта открытых позиций: InstrumentId → Position */
  public readonly positions: ReadonlyMap<InstrumentId, Position>;

  /**
   * Карта токенных балансов по инструментам.
   *
   * @remarks
   * Ключ — `InstrumentId`, тот же, что в {@link positions}. Значение —
   * {@link TokenBalance}: доступная и зарезервированная части ХРАНЯТСЯ обе, а
   * не выводятся одна из другой.
   *
   * Согласованность с позициями — владение, структура и равенство количеств —
   * проверяет {@link _findInvariantViolation} в единственной точке сборки
   * состояния.
   */
  public readonly tokenBalances: ReadonlyMap<InstrumentId, TokenBalance>;

  /**
   * Authoritative-граница: до какого момента эффект исполнений мог войти в
   * принятые у площадки величины. Переживает закрытие позиции.
   */
  public readonly baseline: PortfolioBaseline;

  /**
   * Приватный конструктор — используйте Portfolio.create()
   */
  private constructor(params: PortfolioParams) {
    this.id = params.id;
    this.accountId = params.accountId;
    this.balance = params.balance;
    this.positions = params.positions
      ? new Map(params.positions)
      : new Map<InstrumentId, Position>();
    this.tokenBalances = params.tokenBalances
      ? new Map(params.tokenBalances)
      : new Map<InstrumentId, TokenBalance>();
    this.baseline = params.baseline === undefined
      ? EMPTY_PORTFOLIO_BASELINE
      : Object.freeze({
          collateralObservedAt: params.baseline.collateralObservedAt,
          instruments: new Map(
            [...params.baseline.instruments].map(([instrumentId, { observedAt, realizedPnLComplete }]) => [
              instrumentId,
              Object.freeze({ observedAt, realizedPnLComplete }),
            ]),
          ),
        });
  }

  /**
   * Создаёт Portfolio с валидацией
   *
   * @param params - Параметры создания портфеля
   * @returns Result<Portfolio, PortfolioValidationError>
   *
   * @remarks
   * Проверяет:
   * - id не пустой
   * - accountId задан
   * - balance задан
   * - у неизвестного инвентаря есть граница, и она не раньше него самого
   *
   * @example
   * ```typescript
   * const result = Portfolio.create({
   *   id: asPortfolioId('portfolio-abc'),
   *   accountId,
   *   balance: Balance.withZeroReserved(Money.of(10000, 'USDC'), accountId, venueId),
   * });
   * if (result.ok) {
   *   const portfolio = result.value;
   * }
   * ```
   */
  public static create(params: PortfolioParams): Result<Portfolio, PortfolioValidationError> {
    if (!params.id) {
      return Err(
        new PortfolioValidationError('Portfolio ID is required', {
          context: { field: 'id' },
        })
      );
    }

    if (!params.accountId) {
      return Err(
        new PortfolioValidationError('Account ID is required', {
          context: { field: 'accountId', portfolioId: params.id },
        })
      );
    }

    if (!params.balance) {
      return Err(
        new PortfolioValidationError('Balance is required', {
          context: { field: 'balance', portfolioId: params.id },
        })
      );
    }

    // Инвариант проверяется и ЗДЕСЬ, а не только в мутаторах. Иначе остаётся
    // публичный вход, через который агрегат собирается сразу несогласованным:
    // позиция на 100 при токенном балансе на 40 прошла бы, и первая же мутация
    // отвергла бы состояние, которое сама не создавала.
    const violation = Portfolio._findInvariantViolation(
      params.accountId,
      params.balance,
      params.positions ?? new Map(),
      params.tokenBalances ?? new Map(),
      params.baseline ?? EMPTY_PORTFOLIO_BASELINE,
    );
    if (violation !== undefined) {
      return Err(
        new PortfolioValidationError(violation.message, {
          context: { ...violation.context, portfolioId: params.id },
        })
      );
    }

    return Ok(new Portfolio(params));
  }

  // ────────────────────────────────────────────────────────────
  // Операции с балансом
  // ────────────────────────────────────────────────────────────

  /**
   * Резервирует средства для ордера
   *
   * @param amount - Сумма для резервирования
   * @returns Result с новым Portfolio или InvalidBalanceError
   *
   * @remarks
   * Переводит amount из available → reserved.
   * Возвращает Err если available < amount (INSUFFICIENT_FUNDS).
   *
   * @example
   * ```typescript
   * const result = portfolio.reserveForOrder(Money.of(3000, 'USDC'));
   * if (result.ok) {
   *   console.log(result.value.balance.available().value()); // available - 3000
   *   console.log(result.value.balance.reserved().value());  // reserved + 3000
   * }
   * ```
   */
  public reserveForOrder(amount: Money): Result<Portfolio, InvalidBalanceError> {
    const balanceResult = BalanceService.reserve(this.balance, amount);
    if (!balanceResult.ok) {
      return Err(balanceResult.error);
    }
    return Ok(this.withBalance(balanceResult.value));
  }

  /**
   * Освобождает зарезервированные средства (отмена ордера)
   *
   * @param amount - Сумма для разморозки
   * @returns Result с новым Portfolio или InvalidBalanceError
   *
   * @remarks
   * Переводит amount из reserved → available.
   * Возвращает Err если reserved < amount (INSUFFICIENT_RESERVED).
   *
   * @example
   * ```typescript
   * const result = portfolio.releaseReservation(Money.of(1000, 'USDC'));
   * if (result.ok) {
   *   console.log(result.value.balance.available().value()); // available + 1000
   *   console.log(result.value.balance.reserved().value());  // reserved - 1000
   * }
   * ```
   */
  public releaseReservation(amount: Money): Result<Portfolio, InvalidBalanceError> {
    const balanceResult = BalanceService.unfreezeReserved(this.balance, amount);
    if (!balanceResult.ok) {
      return Err(balanceResult.error);
    }
    return Ok(this.withBalance(balanceResult.value));
  }

  /**
   * Списывает средства из reserved (исполнение ордера)
   *
   * @param amount - Сумма для списания
   * @returns Result с новым Portfolio или InvalidBalanceError
   *
   * @remarks
   * Уменьшает reserved на amount. available не изменяется.
   * Используется при исполнении ордера (средства списаны из зарезервированных).
   * Возвращает Err если reserved < amount (INSUFFICIENT_RESERVED).
   *
   * @example
   * ```typescript
   * const result = portfolio.applyDebit(Money.of(2000, 'USDC'));
   * if (result.ok) {
   *   console.log(result.value.balance.reserved().value()); // reserved - 2000
   * }
   * ```
   */
  public applyDebit(amount: Money): Result<Portfolio, InvalidBalanceError> {
    const balanceResult = BalanceService.consumeReserved(this.balance, amount);
    if (!balanceResult.ok) {
      return Err(balanceResult.error);
    }
    return Ok(this.withBalance(balanceResult.value));
  }

  /**
   * Зачисляет средства в available (поступление)
   *
   * @param amount - Сумма для зачисления
   * @returns Result с новым Portfolio или InvalidBalanceError
   *
   * @remarks
   * Увеличивает available на amount. reserved не изменяется.
   * Используется при получении средств (profit, возврат, пополнение).
   *
   * @example
   * ```typescript
   * const result = portfolio.applyCredit(Money.of(500, 'USDC'));
   * if (result.ok) {
   *   console.log(result.value.balance.available().value()); // available + 500
   * }
   * ```
   */
  public applyCredit(amount: Money): Result<Portfolio, InvalidBalanceError> {
    const balanceResult = BalanceService.credit(this.balance, amount);
    if (!balanceResult.ok) {
      return Err(balanceResult.error);
    }
    return Ok(this.withBalance(balanceResult.value));
  }

  /**
   * Списывает средства напрямую из available (без резервации).
   *
   * @param amount - Сумма для списания
   * @returns Result с новым Portfolio или InvalidBalanceError
   *
   * @remarks
   * Используется для fills по terminal/не найденным ордерам, когда резервация
   * уже была снята (CancelOrderUseCase). Биржевое событие — источник истины.
   *
   * Если available < amount — списывает до нуля (best-effort).
   * REST-синхронизация портфолио скорректирует баланс в течение ~15 секунд.
   *
   * ```
   * applyDirectDebit(amount) → available = max(0, available - amount)
   * ```
   *
   * Best-effort касается только СУММЫ, но не валюты: сумма в другой валюте —
   * `InvalidBalanceError` (`CURRENCY_MISMATCH`) до изменения состояния. Здесь
   * стоял `Money.of(…, 'USDC')`, то есть списание любой валюты молча
   * становилось списанием USDC — а у pUSD-портфеля ломало бы инвариант
   * баланса.
   *
   * @example
   * ```typescript
   * // fill на отменённый ордер: резервация уже снята
   * const result = portfolio.applyDirectDebit(Money.of(notional, portfolio.balance.currency()));
   * ```
   */
  public applyDirectDebit(amount: Money): Result<Portfolio, InvalidBalanceError> {
    const currencyCheck = ValidateCurrencyMatch.check(amount, this.balance.currency());
    if (!currencyCheck.ok) return Err(currencyCheck.error);

    const currentAvailable = this.balance.available().value();
    const newAvailableValue = Decimal.max(new Decimal(0), currentAvailable.minus(amount.value()));
    const newAvailable = Money.of(newAvailableValue, this.balance.currency());
    const balanceResult = BalanceService.updateAvailable(this.balance, newAvailable);
    if (!balanceResult.ok) {
      return Err(balanceResult.error);
    }
    return Ok(this.withBalance(balanceResult.value));
  }

  // ────────────────────────────────────────────────────────────
  // Операции с позициями
  // ────────────────────────────────────────────────────────────

  /**
   * Добавляет или обновляет позицию в портфеле
   *
   * @param position - Позиция для upsert
   * @returns Новый Portfolio
   *
   * @remarks
   * Алгоритм:
   * - Если `position.isClosed()` — удаляет позицию из карты (закрытые не храним).
   * - Иначе — добавляет/обновляет по ключу `position.instrumentId`.
   *
   * Immutable: возвращает новый Portfolio, исходный не изменяется.
   *
   * @example
   * ```typescript
   * const updated = portfolio.upsertPosition(newPosition);
   * // Открытая позиция:
   * console.log(updated.hasPosition(instrumentId)); // true
   *
   * // Закрытая позиция удаляется из карты
   * ```
   *
   * @remarks
   * ПРИВАТНЫЙ. Раньше метод был публичным, и вызывающий строил позицию
   * снаружи, а потом отдельно двигал деньги — согласованность агрегата
   * держалась на том, что он не забудет второй шаг. Теперь единственные
   * публичные мутаторы позиций — {@link applyFill}, {@link revertFill},
   * {@link reserveTokens} и {@link releaseTokens}, и каждый собирает ПОЛНЫЙ
   * новый набор через {@link _rebalanced}.
   *
   * Возвращает КАРТУ, а не портфель: собрать портфель можно только вместе с
   * деньгами и токенными балансами.
   */
  private _upsertPosition(position: Position): ReadonlyMap<InstrumentId, Position> {
    const newPositions = new Map<InstrumentId, Position>(this.positions);

    if (position.isClosed()) {
      newPositions.delete(position.instrumentId);
    } else {
      newPositions.set(position.instrumentId, position);
    }

    return newPositions;
  }

  /**
   * Возвращает позицию по instrumentId
   *
   * @param instrumentId - Идентификатор инструмента
   * @returns Position или undefined если позиции нет
   *
   * @example
   * ```typescript
   * const position = portfolio.getPosition(instrumentId);
   * if (position) {
   *   console.log(position.instrumentId);
   * }
   * ```
   */
  public getPosition(instrumentId: InstrumentId): Position | undefined {
    return this.positions.get(instrumentId);
  }

  /**
   * Проверяет наличие открытой позиции по instrumentId
   *
   * @param instrumentId - Идентификатор инструмента
   * @returns true если позиция существует в карте
   *
   * @example
   * ```typescript
   * if (portfolio.hasPosition(instrumentId)) {
   *   const position = portfolio.getPosition(instrumentId)!;
   * }
   * ```
   */
  public hasPosition(instrumentId: InstrumentId): boolean {
    return this.positions.has(instrumentId);
  }

  /**
   * Возвращает итератор по всем открытым позициям
   *
   * @returns IterableIterator<Position> — без аллокации массива
   *
   * @remarks
   * Предпочтительнее `Array.from()` в hot-path коде.
   * Для конвертации в массив: `Array.from(portfolio.getPositions())`.
   *
   * @example
   * ```typescript
   * for (const position of portfolio.getPositions()) {
   *   console.log(position.instrumentId);
   * }
   * ```
   */
  public getPositions(): IterableIterator<Position> {
    return this.positions.values();
  }

  /**
   * Возвращает количество открытых позиций
   *
   * @returns Число позиций в карте
   *
   * @example
   * ```typescript
   * console.log(portfolio.getPositionCount()); // 3
   * ```
   */
  public getPositionCount(): number {
    return this.positions.size;
  }

  /**
   * Проверяет, пуст ли портфель (нет позиций и нулевой баланс)
   *
   * @returns true если нет позиций И баланс равен нулю
   *
   * @example
   * ```typescript
   * const empty = portfolio.isEmpty(); // true если нет позиций и баланс = 0
   * ```
   */
  public isEmpty(): boolean {
    return this.positions.size === 0 && this.balance.isZero();
  }

  /**
   * Строковое представление портфеля
   *
   * @returns Строка вида `Portfolio[id]: balance=X CURRENCY positions=N`
   *
   * @example
   * ```typescript
   * console.log(portfolio.toString());
   * // Portfolio[portfolio-abc]: balance=10000 USDC positions=2
   * ```
   */
  public toString(): string {
    return `Portfolio[${this.id}]: balance=${this.balance.total().value().toNumber()} ${this.balance.currency()} positions=${this.positions.size}`;
  }

  // ────────────────────────────────────────────────────────────
  // Операции с токенными резервациями (SELL ордера)
  // ────────────────────────────────────────────────────────────

  /**
   * Свободное количество токенов инструмента.
   *
   * @param instrumentId - Инструмент
   * @returns Доступное количество; ноль, если инструмента нет
   *
   * @remarks
   * Читает `TokenBalance.available()` — раздельно хранимую часть. Раньше это
   * значение ВЫЧИСЛЯЛОСЬ как `position.quantity − reserved` и при отрицательном
   * результате молча зажималось в ноль, то есть нарушенный инвариант
   * скрывался. Теперь нарушить его нельзя: {@link _rebalanced} проверяет
   * равенство до записи.
   */
  public availableTokens(instrumentId: InstrumentId): Quantity {
    return this.tokenBalances.get(instrumentId)?.available() ?? Quantity.of(new Decimal(0));
  }

  /**
   * Зарезервированное количество токенов инструмента.
   *
   * @param instrumentId - Инструмент
   * @returns Зарезервированное количество; ноль, если инструмента нет
   */
  public reservedTokens(instrumentId: InstrumentId): Quantity {
    return this.tokenBalances.get(instrumentId)?.reserved() ?? Quantity.of(new Decimal(0));
  }

  /**
   * Резервирует токены под SELL-заявку.
   *
   * @param instrumentId - Инструмент
   * @param qty - Количество к резервированию
   * @returns Новый согласованный портфель либо отказ
   *
   * @remarks
   * Перекладывает количество из `available` в `reserved` ВНУТРИ одного
   * `TokenBalance`. Сумма не меняется, поэтому инвариант с позицией сохраняется
   * по построению — но проверяется всё равно: дешевле проверки только молчащий
   * дефект.
   */
  public reserveTokens(
    instrumentId: InstrumentId,
    qty: Quantity,
  ): Result<Portfolio, PortfolioOperationError> {
    const amount = qty.value();
    if (amount.lte(0)) {
      return Err(new PortfolioOperationError(
        `reserveTokens: qty must be positive, got ${amount.toString()}`,
        { context: { instrumentId: String(instrumentId), qty: amount.toString() } },
      ));
    }

    const current = this.tokenBalances.get(instrumentId);
    if (current === undefined || current.available().value().lt(amount)) {
      const available = current?.available().value() ?? new Decimal(0);
      return Err(new PortfolioOperationError(
        `Insufficient token balance for SELL: available ${available.toFixed(4)}, ` +
          `required ${amount.toFixed(4)}`,
        {
          context: {
            instrumentId: String(instrumentId),
            available: available.toString(),
            required: amount.toString(),
          },
        },
      ));
    }

    const moved = TokenBalance.of(
      instrumentId,
      Quantity.of(current.available().value().minus(amount)),
      Quantity.of(current.reserved().value().plus(amount)),
      this.accountId,
      this.balance.venueId(),
    );
    return this._rebalanced(this.balance, this.positions, this._withTokenBalance(instrumentId, moved));
  }

  /**
   * Освобождает ранее зарезервированные токены.
   *
   * @param instrumentId - Инструмент
   * @param qty - Количество к освобождению
   * @returns Новый согласованный портфель либо отказ
   */
  public releaseTokens(
    instrumentId: InstrumentId,
    qty: Quantity,
  ): Result<Portfolio, PortfolioOperationError> {
    const amount = qty.value();
    if (amount.lte(0)) {
      return Err(new PortfolioOperationError(
        `releaseTokens: qty must be positive, got ${amount.toString()}`,
        { context: { instrumentId: String(instrumentId), qty: amount.toString() } },
      ));
    }

    const current = this.tokenBalances.get(instrumentId);
    const reserved = current?.reserved().value() ?? new Decimal(0);
    if (current === undefined || reserved.lt(amount)) {
      return Err(new PortfolioOperationError(
        `Cannot release token reservation: reserved ${reserved.toFixed(4)}, ` +
          `requested ${amount.toFixed(4)}`,
        {
          context: {
            instrumentId: String(instrumentId),
            reserved: reserved.toString(),
            requested: amount.toString(),
          },
        },
      ));
    }

    const moved = TokenBalance.of(
      instrumentId,
      Quantity.of(current.available().value().plus(amount)),
      Quantity.of(reserved.minus(amount)),
      this.accountId,
      this.balance.venueId(),
    );
    return this._rebalanced(this.balance, this.positions, this._withTokenBalance(instrumentId, moved));
  }

  /**
   * Применяет исполнение: деньги, позиция и токенный баланс одной операцией.
   *
   * @param fill - Canonical факт исполнения
   * @param positionId - Идентификатор позиции, если её ещё нет
   * @returns Новый согласованный портфель либо отказ
   *
   * @remarks
   * Это и есть транзакция агрегата. Раньше вызывающий делал два шага —
   * сначала `applyDebit`, потом `upsertPosition`, — и согласованность держалась
   * на том, что он не забудет второй. Забыть теперь нечего: либо меняется всё,
   * либо ничего.
   *
   * ### Это normal/local-order path
   *
   * Метод описывает исполнение заявки, ресурс под которую УЖЕ зарезервирован.
   * Обе стороны снимают свою резервацию, и в этом они симметричны:
   *
   * ```text
   * BUY   деньги  reserved −reservedNotional → available,   позиция +лот   токены available +size
   *               available −(номинал по цене сделки + комиссия)
   * SELL  деньги  available +(номинал − комиссия)          позиция −FIFO  токены reserved  −size
   * ```
   *
   * У BUY снятие резервации и оплата — разные суммы: резервация держалась по
   * цене ЗАЯВКИ, а оплачивается поток сделки (тейкер с улучшением цены платит
   * меньше). Разница остаётся в available. Так `applyFill` и `revertFill`
   * обратны по total: оба считают деньги по `fill.getNetCashFlow()`;
   * резервацию заявки откат не восстанавливает — ей владеет вызывающий.
   *
   * Резервируются РАЗНЫЕ вещи: под покупку — деньги ({@link reserveForOrder}),
   * под продажу — токены ({@link reserveTokens}). Отсюда и разные источники
   * списания, но принцип один: исполнение потребляет заранее отложенное, а не
   * лезет в свободный остаток.
   *
   * Комиссия — единственное исключение: её никто не резервировал, потому что
   * при размещении заявки ещё неизвестно, окажемся мы тейкером или мейкером.
   * Поэтому она снимается из `available`, и тоже fail-closed.
   *
   * Восстановление после сбоя (исполнение без заявки, резервация уже снята)
   * этим методом НЕ обслуживается: у него другая семантика — best-effort по
   * факту площадки, — и смешивать её с нормальным путём значит потерять
   * fail-closed там, где он нужен.
   *
   * Лоты закрывает сам `Position` по FIFO — экономика позиции принадлежит ей,
   * а не портфелю.
   *
   * Инвариант проверяется на ПОЛНОМ новом наборе (см. {@link _rebalanced}),
   * поэтому промежуточное несогласованное состояние наружу не выходит.
   *
   * ### Валюта
   *
   * Один `Portfolio` — один денежный collateral. Исполнение обязано
   * рассчитываться в валюте баланса портфеля:
   *
   * ```text
   * Portfolio pUSD + Fill settlement CURRENCY:pUSD  → применяется
   * Portfolio pUSD + Fill settlement CURRENCY:USDC  → Err до изменения состояния
   * ```
   *
   * Суммы `Fill` (комиссия, нетто-поток) переводятся в `Money` в валюте
   * портфеля только ПОСЛЕ этой проверки: без неё перевод молча выдал бы
   * USDC-исполнение за pUSD (или наоборот). Ненулевая комиссия уже в валюте
   * расчёта — это инвариант `Fill`. `reservedNotional` проверяет
   * `BalanceService.unfreezeReserved`.
   *
   * ### Комиссия
   *
   * Портфель её не считает и не конвертирует. Всё, что нужно, уже выражено
   * дельтами `Fill`: деньги берутся из {@link Fill.getNetCashFlow}, количество
   * — валовое, потому что комиссия его не трогает.
   *
   * ```text
   * BUY  тейкер   отдаём  номинал + fee    получаем ПОЛНЫЕ size шар
   * SELL тейкер   получаем номинал − fee   отдаём  ПОЛНЫЕ size шар
   * мейкер        ровно номинал            комиссии нет
   * ```
   *
   * Измерено на 2898 реальных сделках — `docs/guides/polymarket-fee-settlement.md`.
   * Расчёт вида `feeInTokens = feeUSDC / price`, живущий в старом
   * `PortfolioService`, описывает механизм, которого не существует, и сюда
   * переноситься не должен.
   *
   * ### Исполнение не позже authoritative-границы
   *
   * Отвергается ({@link baseline}): его эффект может быть уже внутри принятой
   * величины, и применить его значило бы учесть дважды. Снимает запрет только
   * `beyondBaseline: 'PROVEN_BY_VENUE'`.
   *
   * ### Продажа, задевшая инвентарь неизвестного происхождения
   *
   * Деньги и токены меняются точно, а PnL операции неизвестен (`Position.close`).
   * Если такая продажа закрыла позицию, неполноту запоминает {@link baseline}.
   */
  public applyFill(
    fill: Fill,
    params: ApplyFillParams,
  ): Result<Portfolio, PortfolioOperationError> {
    const resolved = this._fillInstrument(fill, 'applyFill');
    if (!resolved.ok) return resolved;
    const instrumentId = resolved.value;

    const early = this._precedesBaseline(fill, instrumentId, 'applyFill', params.beyondBaseline);
    if (early !== undefined) return Err(early);

    const existing = this.positions.get(instrumentId);

    if (fill.side === 'BUY') {
      // Снимается та самая резервация, что создал `reserveForOrder()` при
      // размещении заявки. Сколько именно снять, говорит вызывающий:
      // резервация создавалась по цене заявки, и по цене сделки её не
      // восстановить. Частичное исполнение снимает часть.
      if (params.reservedNotional === undefined) {
        return Err(new PortfolioOperationError(
          'applyFill: reservedNotional is required for BUY — the order reservation is released by it, ' +
            'and the reserved amount cannot be recovered from the fill price',
          { context: { fillId: String(fill.id), instrumentId: String(instrumentId) } },
        ));
      }

      // Резервация — это СКОЛЬКО ДЕНЕГ ДЕРЖАЛОСЬ под исполненный объём по
      // цене заявки, а не сколько заплачено. Тейкер с улучшением цены (лимит
      // 0.80, сделка по 0.50) платит меньше зарезервированного. Поэтому
      // снятие резервации и оплата — две операции: резервация этого объёма
      // целиком возвращается в available, а списывается фактический поток
      // самого `Fill` (номинал по цене сделки + комиссия) — тот же, что
      // вернёт `revertFill`. Раньше списывалась сама резервация: BUY 10 по
      // 0.50 из лимита 0.80 давал total 92 вместо 95, а откат — 97 вместо 100.
      const released = BalanceService.unfreezeReserved(this.balance, params.reservedNotional);
      if (!released.ok) {
        return Err(new PortfolioOperationError(
          `applyFill: cannot release reserved ${params.reservedNotional.value().toString()} ` +
            `for BUY: ${released.error.message}`,
          { context: { fillId: String(fill.id), instrumentId: String(instrumentId) } },
        ));
      }

      // Комиссию никто не резервировал: при размещении заявки ещё неизвестно,
      // окажемся мы тейкером или мейкером. Она входит в нетто-поток `Fill` и
      // списывается вместе с номиналом из available — fail-closed, без зажима
      // в ноль.
      const outflow = Money.of(fill.getNetCashFlow().amount.value().negated(), this.balance.currency());
      const money = Portfolio._debitAvailable(released.value, outflow);
      if (!money.ok) {
        return Err(new PortfolioOperationError(
          `applyFill: cannot pay ${outflow.value().toString()} for BUY: ${money.error.message}`,
          { context: { fillId: String(fill.id), instrumentId: String(instrumentId) } },
        ));
      }

      const grown = this._positionAfterFill(existing, fill, instrumentId, params.positionId, 'applyFill');
      if (!grown.ok) return grown;

      const tokens = this.tokenBalances.get(instrumentId);
      const nextTokens = TokenBalance.of(
        instrumentId,
        Quantity.of((tokens?.available().value() ?? new Decimal(0)).plus(fill.size.value())),
        tokens?.reserved() ?? Quantity.of(new Decimal(0)),
        this.accountId,
        this.balance.venueId(),
      );

      return this._rebalanced(
        money.value,
        this._upsertPosition(grown.value),
        this._withTokenBalance(instrumentId, nextTokens),
      );
    }

    // ── SELL ──────────────────────────────────────────────────────────────
    if (existing === undefined) {
      return Err(new PortfolioOperationError(
        `applyFill: SELL without an open position for ${String(instrumentId)}`,
        { context: { fillId: String(fill.id), instrumentId: String(instrumentId) } },
      ));
    }

    const tokens = this.tokenBalances.get(instrumentId);
    const reserved = tokens?.reserved().value() ?? new Decimal(0);
    if (reserved.lt(fill.size.value())) {
      return Err(new PortfolioOperationError(
        `applyFill: SELL of ${fill.size.value().toString()} exceeds reserved ` +
          `${reserved.toString()} for ${String(instrumentId)}`,
        { context: { fillId: String(fill.id), instrumentId: String(instrumentId) } },
      ));
    }

    const closed = this._positionAfterFill(existing, fill, instrumentId, existing.id, 'applyFill');
    if (!closed.ok) return closed;

    // Деньги SELL — нетто-поток самого `Fill`: номинал за вычетом комиссии.
    // Пересчитывать нечего, домен уже умеет складывать поток с комиссией.
    const inflow = Money.of(fill.getNetCashFlow().amount.value(), this.balance.currency());
    const money = BalanceService.credit(this.balance, inflow);
    if (!money.ok) {
      return Err(new PortfolioOperationError(
        `applyFill: cannot credit ${inflow.value().toString()} for SELL: ${money.error.message}`,
        { context: { fillId: String(fill.id), instrumentId: String(instrumentId) } },
      ));
    }

    const nextTokens = TokenBalance.of(
      instrumentId,
      tokens?.available() ?? Quantity.of(new Decimal(0)),
      Quantity.of(reserved.minus(fill.size.value())),
      this.accountId,
      this.balance.venueId(),
    );

    return this._rebalanced(
      money.value,
      this._upsertPosition(closed.value),
      this._withTokenBalance(instrumentId, nextTokens),
      this._baselineAfterChange(closed.value),
    );
  }

  /**
   * Точно откатывает ранее применённое исполнение: позиция возвращается в
   * состояние ДО него, деньги — на нетто-поток исполнения.
   *
   * @param fill - Тот же canonical факт, что был применён через {@link applyFill}
   * @param positionBefore - Позиция инструмента непосредственно перед
   *   применением; `undefined` — позиции не было (её открыло это исполнение)
   * @param params - Доказательство для исполнения не позже границы collateral
   * @returns Новый согласованный портфель либо отказ, если откат нельзя
   *   доказать
   * @throws Не бросает: любой отказ — `PortfolioOperationError` в `Err`,
   *   исходный портфель не меняется
   *
   * @remarks
   * ### Почему не встречная сделка
   *
   * Откат SELL встречной покупкой создал бы НОВЫЙ лот по цене продажи и
   * оставил бы реализованный PnL продажи. Настоящее состояние до продажи —
   * это лоты, которые FIFO тогда закрыл, со своими ценами входа и комиссиями.
   * Их знает только позиция ДО исполнения, поэтому её передаёт вызывающий.
   *
   * ### Откат доказывается повтором
   *
   * Переданная позиция — утверждение вызывающего, и принимать её на веру
   * нельзя: подставить можно любую. Поэтому исполнение применяется к ней ТЕМ
   * ЖЕ шагом, что и в {@link applyFill} (`_positionAfterFill`), и результат
   * обязан совпасть с текущей позицией по `samePositionState`:
   *
   * ```text
   * applyFill-шаг(positionBefore, fill) == текущая позиция   → откат точен
   * иначе                                                     → Err
   * ```
   *
   * Несовпадение означает, что после исполнения позицию меняли — например,
   * последующее исполнение того же инструмента. Тогда «позиция до» уже не
   * описывает, что вернуть, и откат отказывает, а не выдумывает историю.
   *
   * ### Деньги и токены
   *
   * ```text
   * BUY   available += номинал + комиссия     (−getNetCashFlow)
   * SELL  available −= номинал − комиссия     (getNetCashFlow), fail-closed
   * токены: количество = positionBefore.quantity, reserved не меняется,
   *         available = количество − reserved (отрицательное → Err)
   * ```
   *
   * Резервации не трогаются: какой резерв держать под живые заявки, решает
   * вызывающий отдельной операцией. Валюта, владелец, площадка и инструмент
   * проверяются так же, как в {@link applyFill}.
   *
   * ### Authoritative-граница
   *
   * ```text
   * исполнение не позже границы ИНСТРУМЕНТА   → Err всегда
   * исполнение не позже границы collateral    → Err без beyondBaseline
   * ```
   *
   * Повтор этого не заменяет: закрытая позиция в портфеле не хранится, и
   * «позиции нет» после принятого нуля неотличимо от «позиции нет» после
   * продажи — повтор вернул бы лоты, которых у площадки давно нет.
   *
   * Признак неполного realized PnL закрытых позиций откат не снимает: продажа,
   * которая его поставила, шла из неизвестного инвентаря, и он на месте.
   *
   * @example
   * ```typescript
   * const applied = portfolio.applyFill(sell, { positionId });
   * // площадка сообщила, что сделка FAILED
   * const reverted = applied.value.revertFill(sell, portfolio.getPosition(instrumentId));
   * // reverted.value.getPosition(instrumentId) — те же лоты, что до продажи
   * ```
   */
  public revertFill(
    fill: Fill,
    positionBefore: Position | undefined,
    params: RevertFillParams = {},
  ): Result<Portfolio, PortfolioOperationError> {
    const resolved = this._fillInstrument(fill, 'revertFill');
    if (!resolved.ok) return resolved;
    const instrumentId = resolved.value;
    const context = { fillId: String(fill.id), instrumentId: String(instrumentId) };

    const early = this._precedesBaseline(fill, instrumentId, 'revertFill', params.beyondBaseline);
    if (early !== undefined) return Err(early);

    if (positionBefore !== undefined && positionBefore.instrumentId !== instrumentId) {
      return Err(new PortfolioOperationError(
        `revertFill: position before is on ${String(positionBefore.instrumentId)}, fill is on ${String(instrumentId)}`,
        { context },
      ));
    }

    const current = this.positions.get(instrumentId);
    const positionId = current?.id ?? positionBefore?.id;
    if (positionId === undefined) {
      return Err(new PortfolioOperationError(
        `revertFill: no position of ${String(instrumentId)} to revert`,
        { context },
      ));
    }

    const replayed = this._positionAfterFill(positionBefore, fill, instrumentId, positionId, 'revertFill');
    if (!replayed.ok) return replayed;
    const reproduced = replayed.value.isClosed()
      ? current === undefined
      : current !== undefined && samePositionState(replayed.value, current);
    if (!reproduced) {
      return Err(new PortfolioOperationError(
        `revertFill: position of ${String(instrumentId)} changed after fill ${String(fill.id)}; ` +
          'the state before the fill cannot be proven',
        { context },
      ));
    }

    const currency = this.balance.currency();
    const netCashFlow = fill.getNetCashFlow().amount.value();
    const money = fill.side === 'BUY'
      ? BalanceService.credit(this.balance, Money.of(netCashFlow.negated(), currency))
      : Portfolio._debitAvailable(this.balance, Money.of(netCashFlow, currency));
    if (!money.ok) {
      return Err(new PortfolioOperationError(
        `revertFill: cannot return the cash flow of ${fill.side}: ${money.error.message}`,
        { context },
      ));
    }

    const tokens = this.tokenBalances.get(instrumentId);
    const reserved = tokens?.reserved().value() ?? new Decimal(0);
    const quantityBefore = positionBefore?.quantity.value() ?? new Decimal(0);
    const available = quantityBefore.minus(reserved);
    if (available.isNegative()) {
      return Err(new PortfolioOperationError(
        `revertFill: reserved tokens ${reserved.toString()} exceed quantity ${quantityBefore.toString()} ` +
          `left after the revert of ${String(instrumentId)}`,
        { context },
      ));
    }
    const nextTokens = TokenBalance.of(
      instrumentId,
      Quantity.of(available),
      Quantity.of(reserved),
      this.accountId,
      this.balance.venueId(),
    );

    const positions = new Map<InstrumentId, Position>(this.positions);
    if (positionBefore === undefined) positions.delete(instrumentId);
    else positions.set(instrumentId, positionBefore);

    return this._rebalanced(money.value, positions, this._withTokenBalance(instrumentId, nextTokens));
  }

  // ────────────────────────────────────────────────────────────
  // Принятие факта площадки
  // ────────────────────────────────────────────────────────────

  /**
   * Принимает полный collateral площадки, изменение которого не объяснено.
   *
   * @param total - Полный collateral у площадки (свободный и под BUY)
   * @param observedAt - Authoritative-граница: исполненное не позже неё могло
   *   войти в `total`; не раньше конца чтения площадки
   * @returns Портфель с этим collateral либо отказ
   * @throws Не бросает — отказы в `Err`, исходный портфель не меняется
   *
   * @remarks
   * ```text
   * total     → как у площадки
   * reserved  → не меняется: обязательства под живые заявки остаются
   * available → total − reserved; отрицательное → Err
   * ```
   *
   * Не исполнение, не доход и не вымышленный депозит: позиции, их PnL и
   * история исполнений не меняются. Граница collateral сдвигается на
   * `observedAt` — и тогда, когда сумма уже совпадает: площадка подтвердила её
   * заново.
   *
   * Сумма обязана включать все сделки, уже применённые к портфелю: времени
   * последней из них для денег портфель не хранит и устаревший снимок отличить
   * не может. Сверка это обеспечивает: любая сделка меняет версию аккаунта, а с
   * ней наблюдения начинаются заново.
   *
   * @example
   * ```typescript
   * // 100 = 70 + 30 под заявкой; площадка устойчиво сообщает 150
   * const adopted = portfolio.adoptCollateralTotal(pusd('150'), observedAt);
   * // available 120, reserved 30
   * ```
   */
  public adoptCollateralTotal(total: Money, observedAt: Timestamp): Result<Portfolio, PortfolioOperationError> {
    const currency = ValidateCurrencyMatch.check(total, this.balance.currency());
    if (!currency.ok) {
      return Err(new PortfolioOperationError(`adoptCollateralTotal: ${currency.error.message}`));
    }
    const previous = this.baseline.collateralObservedAt;
    if (previous !== undefined && observedAt.isBefore(previous)) {
      return Err(Portfolio._staleObservation('adoptCollateralTotal', 'collateral', observedAt, previous));
    }

    const reserved = this.balance.reserved().value();
    const available = total.value().minus(reserved);
    if (available.isNegative()) {
      return Err(new PortfolioOperationError(
        `adoptCollateralTotal: reserved ${reserved.toString()} exceeds the venue total ${total.value().toString()}`,
        { context: { total: total.value().toString(), reserved: reserved.toString() } },
      ));
    }
    const balance = BalanceService.updateAvailable(this.balance, Money.of(available, this.balance.currency()));
    if (!balance.ok) {
      return Err(new PortfolioOperationError(`adoptCollateralTotal: ${balance.error.message}`));
    }

    return this._rebalanced(balance.value, this.positions, this.tokenBalances, {
      ...this.baseline,
      collateralObservedAt: observedAt,
    });
  }

  /**
   * Принимает количество outcome-токена, изменение которого не объяснено.
   *
   * @param params - Токен, количество площадки, момент наблюдения и id позиции
   * @returns Портфель с этим количеством либо отказ
   * @throws Не бросает — отказы в `Err`, исходный портфель не меняется
   *
   * @remarks
   * ```text
   * позиция     Position.adoptQuantity; её нет — новая из одного неизвестного
   *             инвентаря, openedAt = heldSince, а без него observedAt
   *             (раньше её никто не видел)
   * токены      reserved не меняется, available = количество − reserved;
   *             отрицательное → Err
   * деньги      не меняются: цена этого изменения неизвестна
   * граница     инструмента → observedAt; переживает закрытие позиции
   * ```
   *
   * Количество, равное текущему, позицию не меняет — только сдвигает границу.
   *
   * @example
   * ```typescript
   * const adopted = portfolio.adoptInstrumentQuantity({ asset, quantity: ten, observedAt, positionId });
   * adopted.value.getPosition(instrumentId)?.unattributedQuantity; // разница с лотами
   * ```
   */
  public adoptInstrumentQuantity(params: AdoptInstrumentQuantityParams): Result<Portfolio, PortfolioOperationError> {
    const { asset, quantity, observedAt, positionId, heldSince = observedAt } = params;
    const instrumentId = assetIdToInstrumentId(asset);
    if (instrumentId === undefined) {
      return Err(new PortfolioOperationError(
        `adoptInstrumentQuantity: token ${assetIdToString(asset)} does not resolve to an instrument`,
      ));
    }
    const context = { instrumentId: String(instrumentId), quantity: quantity.value().toString() };
    const previous = this.baseline.instruments.get(instrumentId);
    if (previous !== undefined && observedAt.isBefore(previous.observedAt)) {
      return Err(Portfolio._staleObservation(
        'adoptInstrumentQuantity', String(instrumentId), observedAt, previous.observedAt));
    }

    const reserved = this.reservedTokens(instrumentId).value();
    const available = quantity.value().minus(reserved);
    if (available.isNegative()) {
      return Err(new PortfolioOperationError(
        `adoptInstrumentQuantity: reserved tokens ${reserved.toString()} exceed the venue quantity ` +
          `${quantity.value().toString()} of ${String(instrumentId)}`,
        { context },
      ));
    }

    const existing = this.positions.get(instrumentId);
    const baseline: PortfolioBaseline = {
      ...this.baseline,
      instruments: new Map(this.baseline.instruments).set(instrumentId, {
        observedAt,
        realizedPnLComplete: previous?.realizedPnLComplete ?? true,
      }),
    };
    if (existing === undefined && quantity.isZero()) {
      return this._rebalanced(this.balance, this.positions, this.tokenBalances, baseline);
    }

    const adopted = existing === undefined
      ? Position.create({
          id: positionId,
          accountId: this.accountId,
          instrumentId,
          asset,
          side: 'LONG',
          openedAt: heldSince,
          lots: [],
          unattributed: { quantity, observedAt },
        })
      : existing.adoptQuantity(quantity, observedAt);
    if (!adopted.ok) {
      return Err(new PortfolioOperationError(`adoptInstrumentQuantity: ${adopted.error.message}`, { context }));
    }

    return this._rebalanced(
      this.balance,
      this._upsertPosition(adopted.value),
      this._withTokenBalance(
        instrumentId,
        TokenBalance.of(
          instrumentId, Quantity.of(available), Quantity.of(reserved), this.accountId, this.balance.venueId()),
      ),
      this._baselineAfterChange(adopted.value, baseline),
    );
  }

  /**
   * Полон ли realized PnL инструмента — открытой и уже закрытых позиций.
   *
   * @param instrumentId - Инструмент
   * @returns `false`, если PnL какого-то закрытия неизвестен
   *
   * @remarks
   * Позиция, закрывшаяся с неизвестным PnL, из портфеля удаляется, и спросить
   * её саму уже нельзя. Без этого метода «позиции нет» читалось бы как «всё
   * известно».
   *
   * @example
   * ```typescript
   * // 10 лотов → площадка подтвердила 0 → позиция удалена
   * corrected.isRealizedPnLComplete(instrumentId); // false
   * ```
   */
  public isRealizedPnLComplete(instrumentId: InstrumentId): boolean {
    return (
      (this.positions.get(instrumentId)?.realizedPnLComplete ?? true) &&
      (this.baseline.instruments.get(instrumentId)?.realizedPnLComplete ?? true)
    );
  }

  // ────────────────────────────────────────────────────────────
  // Внутреннее: шаг исполнения и проверки, общие для applyFill и revertFill
  // ────────────────────────────────────────────────────────────

  /**
   * Отказ исполнению, эффект которого может быть уже в принятой величине.
   *
   * @param fill - Исполнение
   * @param instrumentId - Его инструмент
   * @param operation - Операция
   * @param proof - Доказательство вызывающего
   * @returns Ошибка либо `undefined`, если операцию можно выполнять
   *
   * @remarks
   * Доказательство снимает любую границу для применения, но для отката — только
   * границу collateral: деньги откат считает по факту исполнения, и площадка
   * может их подтвердить, а позицию он берёт из прошлого, которое принятое
   * количество отменило.
   */
  private _precedesBaseline(
    fill: Fill,
    instrumentId: InstrumentId,
    operation: 'applyFill' | 'revertFill',
    proof: BeyondBaselineProof | undefined,
  ): PortfolioOperationError | undefined {
    const boundary = fillPrecedesBaseline(this.baseline, instrumentId, fill.timestamp);
    if (boundary === undefined) return undefined;
    if (proof === 'PROVEN_BY_VENUE' && (operation === 'applyFill' || boundary === 'COLLATERAL')) return undefined;
    return new PortfolioOperationError(
      `${operation}: fill ${String(fill.id)} at ${fill.timestamp.toISO()} is not later than the authoritative ` +
        `${boundary === 'INSTRUMENT' ? `quantity of ${String(instrumentId)}` : 'collateral'} adopted from the venue; ` +
        'its effect may already be counted',
      {
        context: {
          reason: 'FILL_PRECEDES_BASELINE',
          boundary,
          fillId: String(fill.id),
          instrumentId: String(instrumentId),
        },
      },
    );
  }

  /**
   * Граница после изменения позиции: закрывшаяся с неизвестным PnL оставляет след.
   *
   * @param position - Позиция после операции
   * @param baseline - Граница, которую дополнить (по умолчанию текущая)
   * @returns Та же граница либо граница с `realizedPnLComplete: false`
   *
   * @remarks
   * Инвариант `_findInvariantViolation` гарантирует, что у позиции с неполным
   * PnL граница инструмента есть.
   */
  private _baselineAfterChange(position: Position, baseline: PortfolioBaseline = this.baseline): PortfolioBaseline {
    if (!position.isClosed() || position.realizedPnLComplete) return baseline;
    const known: InstrumentBaseline | undefined = baseline.instruments.get(position.instrumentId);
    if (known === undefined || !known.realizedPnLComplete) return baseline;
    return {
      ...baseline,
      instruments: new Map(baseline.instruments).set(position.instrumentId, { ...known, realizedPnLComplete: false }),
    };
  }

  /**
   * Отказ наблюдению старше уже принятого.
   *
   * @param operation - Операция
   * @param subject - Что принимается
   * @param observedAt - Предложенный момент
   * @param previous - Момент действующей границы
   * @returns Ошибка операции
   */
  private static _staleObservation(
    operation: string,
    subject: string,
    observedAt: Timestamp,
    previous: Timestamp,
  ): PortfolioOperationError {
    return new PortfolioOperationError(
      `${operation}: observation of ${subject} at ${observedAt.toISO()} is older than the adopted one at ${previous.toISO()}`,
      { context: { subject, observedAt: observedAt.toISO(), previous: previous.toISO() } },
    );
  }

  /**
   * Проверяет, что исполнение может относиться к этому портфелю.
   *
   * @param fill - Исполнение
   * @param operation - Имя операции для текста ошибки
   * @returns Инструмент исполнения либо отказ
   *
   * @remarks
   * Владелец и площадка проверяются ДО любых вычислений: чужое исполнение не
   * должно дойти до арифметики вовсе. Валюта расчёта — тоже до арифметики:
   * суммы `Fill` переводятся в `Money` валюты портфеля, и без этой проверки
   * перевод был бы подменой.
   */
  private _fillInstrument(
    fill: Fill,
    operation: 'applyFill' | 'revertFill',
  ): Result<InstrumentId, PortfolioOperationError> {
    if (!accountIdEquals(fill.accountId, this.accountId)) {
      return Err(new PortfolioOperationError(
        `${operation}: fill belongs to a different account`,
        {
          context: {
            fillId: String(fill.id),
            portfolioAccountId: accountIdToString(this.accountId),
            fillAccountId: accountIdToString(fill.accountId),
          },
        },
      ));
    }
    if (fill.venueId !== this.balance.venueId()) {
      return Err(new PortfolioOperationError(
        `${operation}: fill is from venue ${fill.venueId}, portfolio is on ${this.balance.venueId()}`,
        {
          context: {
            fillId: String(fill.id),
            portfolioVenueId: this.balance.venueId(),
            fillVenueId: fill.venueId,
          },
        },
      ));
    }

    const currencyError = Portfolio._settlementCurrencyError(fill, this.balance.currency(), operation);
    if (currencyError !== undefined) return Err(currencyError);

    const instrumentId = assetIdToInstrumentId(fill.tokenId);
    if (instrumentId === undefined) {
      return Err(new PortfolioOperationError(
        `${operation}: token ${assetIdToString(fill.tokenId)} does not resolve to an instrument`,
        { context: { fillId: String(fill.id) } },
      ));
    }
    return Ok(instrumentId);
  }

  /**
   * Позиция после исполнения — единственный шаг FIFO-учёта портфеля.
   *
   * @param existing - Позиция до исполнения (`undefined` — её нет)
   * @param fill - Исполнение
   * @param instrumentId - Инструмент исполнения
   * @param positionId - Идентификатор позиции, если её открывает BUY
   * @param operation - Имя операции для текста ошибки
   * @returns Позиция после исполнения (после SELL может быть закрытой) либо отказ
   *
   * @remarks
   * ```text
   * BUY   новый лот { size, price, timestamp, fee } → create / addLots
   * SELL  close(size, price, FIFO, timestamp)
   * ```
   *
   * Один шаг на два входа: {@link applyFill} применяет исполнение, а
   * {@link revertFill} повтором этого же шага доказывает, что позиция до
   * исполнения — та самая. Два независимых описания одного шага разошлись бы.
   */
  private _positionAfterFill(
    existing: Position | undefined,
    fill: Fill,
    instrumentId: InstrumentId,
    positionId: PositionId,
    operation: 'applyFill' | 'revertFill',
  ): Result<Position, PortfolioOperationError> {
    const context = { fillId: String(fill.id), instrumentId: String(instrumentId) };

    if (fill.side === 'BUY') {
      const lot = PositionLot.create({
        quantity: fill.size,
        entryPrice: fill.price,
        timestamp: fill.timestamp,
        fee: fill.fee,
      });
      const grown = existing === undefined
        ? Position.create({
            id: positionId,
            accountId: this.accountId,
            instrumentId,
            asset: fill.tokenId,
            side: 'LONG',
            openedAt: fill.timestamp,
            lots: [lot],
          })
        : existing.addLots([lot], fill.timestamp);
      if (!grown.ok) {
        return Err(new PortfolioOperationError(`${operation}: cannot grow position: ${grown.error.message}`, { context }));
      }
      return Ok(grown.value);
    }

    if (existing === undefined) {
      return Err(new PortfolioOperationError(
        `${operation}: SELL without an open position for ${String(instrumentId)}`,
        { context },
      ));
    }
    const closed = existing.close(fill.size, fill.price, 'FIFO', fill.timestamp);
    if (!closed.ok) {
      return Err(new PortfolioOperationError(`${operation}: cannot close position lots: ${closed.error.message}`, { context }));
    }
    return Ok(closed.value.position);
  }

  // ────────────────────────────────────────────────────────────
  // Внутреннее: единственная точка сборки согласованного состояния
  // ────────────────────────────────────────────────────────────

  /**
   * Собирает новый портфель, проверив инвариант агрегата.
   *
   * @param balance - Новые деньги
   * @param positions - Новые позиции
   * @param tokenBalances - Новые токенные балансы
   * @param baseline - Новая authoritative-граница (по умолчанию текущая)
   * @returns Согласованный портфель либо отказ с указанием инструмента
   *
   * @remarks
   * ГЛАВНЫЙ ИНВАРИАНТ агрегата:
   *
   * ```text
   * Position.quantity == TokenBalance.available + TokenBalance.reserved
   * ```
   *
   * Позиция говорит, СКОЛЬКО токенов у нас есть; `TokenBalance` — как это
   * количество разложено на свободное и зарезервированное. Разойтись они не
   * могут: расхождение означает либо резервацию под несуществующие токены,
   * либо потерянные токены.
   *
   * Единственная точка, где собирается новое состояние. Публичных путей,
   * меняющих одну часть без остальных, у агрегата нет — именно поэтому
   * `_upsertPosition` приватный, а отдельной замены `TokenBalance` не
   * существует вовсе.
   */
  private _rebalanced(
    balance: Balance,
    positions: ReadonlyMap<InstrumentId, Position>,
    tokenBalances: ReadonlyMap<InstrumentId, TokenBalance>,
    baseline: PortfolioBaseline = this.baseline,
  ): Result<Portfolio, PortfolioOperationError> {
    const violation = Portfolio._findInvariantViolation(
      this.accountId, balance, positions, tokenBalances, baseline);
    if (violation !== undefined) {
      return Err(new PortfolioOperationError(violation.message, { context: violation.context }));
    }

    return Ok(new Portfolio({ id: this.id, accountId: this.accountId, balance, positions, tokenBalances, baseline }));
  }

  /**
   * Первое расхождение позиции с токенным балансом, если оно есть.
   *
   * @param positions - Позиции по инструментам
   * @param tokenBalances - Токенные балансы по тем же инструментам
   * @param baseline - Authoritative-граница
   * @returns Описание нарушения либо `undefined`, если набор согласован
   *
   * @remarks
   * Единственное определение инварианта агрегата:
   *
   * ```text
   * Position.quantity == TokenBalance.available + TokenBalance.reserved
   * ```
   *
   * Проверяется по ОБЪЕДИНЕНИЮ ключей, а не по одной из карт: инструмент,
   * присутствующий только с одной стороны, — это тоже расхождение, и молча
   * пропускать его нельзя.
   *
   * Возвращается описание, а не `Result`: два вызывающих оборачивают его в
   * разные типы ошибок — {@link create} в валидационную, мутаторы в
   * операционную, — и заводить общий супертип ради этого незачем.
   */
  private static _findInvariantViolation(
    accountId: AccountId,
    balance: Balance,
    positions: ReadonlyMap<InstrumentId, Position>,
    tokenBalances: ReadonlyMap<InstrumentId, TokenBalance>,
    baseline: PortfolioBaseline,
  ): { message: string; context: Record<string, string> } | undefined {
    // Владелец денег — тот же, что владелец агрегата.
    if (!accountIdEquals(balance.accountId(), accountId)) {
      return {
        message: 'Balance belongs to a different account than the portfolio',
        context: {
          portfolioAccountId: accountIdToString(accountId),
          balanceAccountId: accountIdToString(balance.accountId()),
        },
      };
    }

    const venueId = balance.venueId();
    const instruments = new Set<InstrumentId>([...positions.keys(), ...tokenBalances.keys()]);

    for (const instrumentId of instruments) {
      const position = positions.get(instrumentId);
      const tokens = tokenBalances.get(instrumentId);

      // Инструмент существует ⟺ существуют ОБЕ половины. Односторонняя запись —
      // расхождение даже при нулевом количестве: мутаторы нормализуют ноль в
      // отсутствие ({@link _upsertPosition}, {@link _withTokenBalance}), и
      // допускать состояние, которого они не производят, значит принимать
      // набор, из которого сами же не смогли бы выйти.
      if (position === undefined || tokens === undefined) {
        return {
          message:
            `Instrument ${String(instrumentId)} is present only in ` +
            `${position === undefined ? 'tokenBalances' : 'positions'}`,
          context: {
            instrumentId: String(instrumentId),
            hasPosition: String(position !== undefined),
            hasTokenBalance: String(tokens !== undefined),
          },
        };
      }

      // Ключ карты — не метка, а утверждение об идентичности. Разойдись он с
      // самой записью, поиск по инструменту вернул бы чужой объект.
      if (position.instrumentId !== instrumentId) {
        return {
          message: `Position stored under key ${String(instrumentId)} declares ${String(position.instrumentId)}`,
          context: { key: String(instrumentId), declared: String(position.instrumentId) },
        };
      }
      if (tokens.instrumentId() !== instrumentId) {
        return {
          message: `TokenBalance stored under key ${String(instrumentId)} declares ${String(tokens.instrumentId())}`,
          context: { key: String(instrumentId), declared: String(tokens.instrumentId()) },
        };
      }

      // Владение: чужая позиция или чужой токенный баланс в нашем агрегате —
      // это перепутанный аккаунт или площадка, а не допустимое состояние.
      if (!accountIdEquals(position.accountId, accountId)) {
        return {
          message: `Position ${String(instrumentId)} belongs to a different account`,
          context: {
            instrumentId: String(instrumentId),
            portfolioAccountId: accountIdToString(accountId),
            positionAccountId: accountIdToString(position.accountId),
          },
        };
      }
      if (!accountIdEquals(tokens.accountId(), accountId)) {
        return {
          message: `TokenBalance ${String(instrumentId)} belongs to a different account`,
          context: {
            instrumentId: String(instrumentId),
            portfolioAccountId: accountIdToString(accountId),
            tokenAccountId: accountIdToString(tokens.accountId()),
          },
        };
      }
      if (tokens.venueId() !== venueId) {
        return {
          message: `TokenBalance ${String(instrumentId)} belongs to venue ${tokens.venueId()}, portfolio is on ${venueId}`,
          context: {
            instrumentId: String(instrumentId),
            portfolioVenueId: venueId,
            tokenVenueId: tokens.venueId(),
          },
        };
      }

      // Неизвестный инвентарь появляется только принятием факта площадки, и
      // граница обязана быть при нём: без неё опоздавшее исполнение учлось бы
      // второй раз, и ничто бы этого не заметило.
      if (
        (position.unattributed !== undefined || !position.realizedPnLComplete) &&
        !baseline.instruments.has(instrumentId)
      ) {
        return {
          message: `Position ${String(instrumentId)} has unattributed history but the portfolio has no baseline for it`,
          context: {
            instrumentId: String(instrumentId),
            unattributedQuantity: position.unattributedQuantity.value().toString(),
          },
        };
      }
      // Граница раньше самого неизвестного инвентаря пропустила бы исполнения
      // между ними, хотя они уже внутри принятого количества.
      const boundary = baseline.instruments.get(instrumentId)?.observedAt;
      if (position.unattributed !== undefined && boundary?.isBefore(position.unattributed.observedAt) === true) {
        return {
          message: `Position ${String(instrumentId)} has unattributed inventory observed after the portfolio baseline for it`,
          context: {
            instrumentId: String(instrumentId),
            baselineObservedAt: boundary.toISO(),
            unattributedObservedAt: position.unattributed.observedAt.toISO(),
          },
        };
      }

      const positionQty = position.quantity.value();
      const tokenTotal = tokens.total().value();

      if (!positionQty.equals(tokenTotal)) {
        return {
          message:
            `Aggregate invariant violated for ${String(instrumentId)}: position quantity ` +
            `${positionQty.toString()} != token available+reserved ${tokenTotal.toString()}`,
          context: {
            instrumentId: String(instrumentId),
            positionQuantity: positionQty.toString(),
            tokenTotal: tokenTotal.toString(),
            available: tokens.available().value().toString(),
            reserved: tokens.reserved().value().toString(),
          },
        };
      }

      // Нулевая пара — это отсутствие инструмента, а не его присутствие с
      // нулём. Иначе «инструмент известен портфелю» перестаёт быть
      // однозначным вопросом.
      if (positionQty.isZero()) {
        return {
          message: `Instrument ${String(instrumentId)} is stored with zero quantity; zero must be absence`,
          context: { instrumentId: String(instrumentId) },
        };
      }
    }

    return undefined;
  }

  /**
   * Карта токенных балансов с заменённой или удалённой записью.
   *
   * @param instrumentId - Инструмент
   * @param next - Новый баланс; нулевой удаляется
   * @returns Новая карта
   */
  private _withTokenBalance(
    instrumentId: InstrumentId,
    next: TokenBalance,
  ): ReadonlyMap<InstrumentId, TokenBalance> {
    const map = new Map<InstrumentId, TokenBalance>(this.tokenBalances);
    if (next.total().value().isZero()) map.delete(instrumentId);
    else map.set(instrumentId, next);
    return map;
  }

  /**
   * Баланс после прямого списания.
   *
   * @param amount - Сумма к списанию
   * @returns Новый баланс либо отказ
   *
   * @remarks
   * Fail-closed: нехватка средств даёт `InvalidBalanceError`, а НЕ списание
   * «до нуля». Этим отличается от {@link applyDirectDebit}, который зажимает
   * `available` в ноль намеренно — тот обслуживает восстановление по факту
   * площадки, где расхождение потом правит сверка.
   *
   * Вынесено, чтобы {@link applyFill} не собирал баланс сам — агрегат меняет
   * деньги ровно одним способом.
   *
   * Сумма в другой валюте — отказ (`CURRENCY_MISMATCH`): здесь стояло
   * `Money.of(next, balance.currency())` без проверки, то есть списание
   * USDC-суммы с pUSD-баланса прошло бы как списание pUSD.
   */
  private static _debitAvailable(
    balance: Balance,
    amount: Money,
  ): Result<Balance, InvalidBalanceError> {
    // Сумма в чужой валюте — отказ, а не списание «той же цифры» в своей.
    const currencyCheck = ValidateCurrencyMatch.check(amount, balance.currency());
    if (!currencyCheck.ok) return Err(currencyCheck.error);

    const next = balance.available().value().minus(amount.value());

    // Fail-closed. Здесь стоял `Decimal.max(0, …)`, то есть нехватка средств
    // молча превращалась в списание «до нуля» — и портфель расходился с
    // площадкой на разницу, не сообщив об этом никому.
    if (next.isNegative()) {
      return Err(new InvalidBalanceError(
        `Insufficient available funds: need ${amount.value().toString()}, ` +
          `have ${balance.available().value().toString()}`,
        {
          context: {
            required: amount.value().toString(),
            available: balance.available().value().toString(),
          },
        },
      ));
    }

    return BalanceService.updateAvailable(balance, Money.of(next, balance.currency()));
  }

  /**
   * Проверяет, что исполнение рассчитывается в валюте баланса портфеля.
   *
   * @param fill - Применяемое исполнение
   * @param currency - Валюта баланса портфеля
   * @param operation - Имя операции для текста ошибки
   * @returns `undefined`, если валюта та же, иначе ошибка операции
   *
   * @remarks
   * Расчётный актив обязан быть ДЕНЕЖНЫМ (`CURRENCY:*`) и ровно той же
   * валюты. Курса между валютами в домене нет, поэтому `CURRENCY:USDC` к
   * pUSD-портфелю не применяется, даже если оба доллара.
   *
   * @example
   * ```typescript
   * const error = Portfolio._settlementCurrencyError(fill, 'pUSD', 'applyFill');
   * if (error !== undefined) return Err(error);
   * ```
   */
  private static _settlementCurrencyError(
    fill: Fill,
    currency: SupportedCurrency,
    operation: 'applyFill' | 'revertFill',
  ): PortfolioOperationError | undefined {
    const asset = fill.settlementAssetId;
    if (asset.type === 'CURRENCY' && asset.currency === currency) return undefined;
    return new PortfolioOperationError(
      `${operation}: fill settles in ${assetIdToString(asset)}, portfolio balance is in ${currency}`,
      {
        context: {
          fillId: String(fill.id),
          settlementAssetId: assetIdToString(asset),
          portfolioCurrency: currency,
        },
      },
    );
  }

  /**
   * Портфель с заменённым балансом.
   *
   * @param balance - Новый баланс
   * @returns Новый портфель
   */
  private withBalance(balance: Balance): Portfolio {
    return new Portfolio({
      id: this.id,
      accountId: this.accountId,
      balance,
      positions: this.positions,
      tokenBalances: this.tokenBalances,
      baseline: this.baseline,
    });
  }
}
