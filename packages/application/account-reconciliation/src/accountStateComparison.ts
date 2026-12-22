/**
 * Результат сравнения локального состояния аккаунта с authoritative
 * состоянием площадки — диагностика, а не команда на мутацию.
 *
 * @remarks
 * ### Что matcher устанавливает
 *
 * ```text
 * совпадает                      расхождений нет — mismatches пуст
 * расходится и подтверждено      CONFIRMED: факт площадки авторитетен и одного
 *                                прохода достаточно, чтобы ему доверять
 * объяснимо сделками в полёте    IN_FLIGHT: разницу дают конкретные
 *                                нефинальные исполнения — не исправлять
 * нужен адресный запрос          NEEDS_ORDER_LOOKUP: локально живой заявки нет
 *                                среди открытых — нужен getOrderState
 * нужен свежий проход            NEEDS_FRESH_PASS: разница не объяснена, а
 *                                неатомарный проход мог её создать
 * противоречие фактов            CONFLICT: неизменяемые факты расходятся
 * правило неизвестно             UNDETERMINED: факты есть, но правило сравнения
 *                                нельзя восстановить (округление резервации)
 * ```
 *
 * Будущий `CorrectionPlan` (#115) может опираться только на `CONFIRMED`.
 * Остальные классы — причины НЕ исправлять по этому проходу.
 *
 * ### Почему результат — данные, а не план
 *
 * Matcher ничего не исправляет и не решает, КАК исправлять: откат,
 * перестроение позиции и политика повторов — следующий PR. Здесь только
 * ожидаемое и наблюдаемое значение, класс и свидетельства (какие заявки и
 * исполнения объясняют разницу).
 */
import type { FieldDifference } from '@polymarket/errors';
import type { AccountFillStatus } from '@polymarket/account-state';
import type { FillFactDifference, TradeStatus } from '@polymarket/fill';
import type { AccountId, AssetId, FillId, OrderId, VenueId } from '@polymarket/ids';
import type { Order } from '@polymarket/order';
import type { Money, Quantity } from '@polymarket/value-objects';
import type { AuthoritativeOrderState, AuthoritativeOutcomeAssetId } from './AuthoritativeAccountState.js';

/**
 * Класс расхождения: что из него следует для исправления.
 *
 * @remarks
 * См. таблицу в описании модуля. Классы взаимоисключающие: одно расхождение
 * — один класс.
 *
 * @example
 * ```typescript
 * const actionable = comparison.mismatches.filter((m) => m.classification === 'CONFIRMED');
 * ```
 */
export type AccountMismatchClass =
  | 'CONFIRMED'
  | 'IN_FLIGHT'
  | 'NEEDS_ORDER_LOOKUP'
  | 'NEEDS_FRESH_PASS'
  | 'CONFLICT'
  | 'UNDETERMINED';

/**
 * Исполнения, которые объясняют разницу баланса или количества.
 *
 * @remarks
 * Каждое исполнение, давшее ненулевой вклад в разницу, попадает ровно в один
 * список:
 *
 * ```text
 * inFlight     нефинальная сделка (MATCHED / MINED / RETRYING) либо локально
 *              применённое исполнение, которого нет в свежем хвосте площадки:
 *              эффект есть только на одной стороне ВРЕМЕННО
 * confirmed    площадка финальна и расходится с локальным: CONFIRMED-сделки
 *              нет локально, либо локально применённая сделка FAILED
 * conflicting  локальная финальность противоречит площадке (как
 *              FINALITY_CONFLICT в FillMismatch) либо факты исполнения с одним
 *              FillId расходятся
 * ```
 *
 * Класс объяснённого расхождения — по худшей части: есть `conflicting` —
 * `CONFLICT`; есть `inFlight` — `IN_FLIGHT`, даже рядом с `confirmed`
 * (часть разницы временная, и подтверждать сумму нельзя); только
 * `confirmed` — `CONFIRMED`. Списки отсортированы по строке `FillId`.
 */
export interface AccountFillExplanation {
  /** Временные эффекты: сделка ещё не дошла до одной из сторон */
  readonly inFlight: readonly FillId[];
  /** Финальные факты площадки, которых локальное состояние не отражает */
  readonly confirmed: readonly FillId[];
  /** Противоречия, которые нельзя исправить автоматически */
  readonly conflicting: readonly FillId[];
}

/**
 * Полный collateral площадки против локального `available + reserved`.
 *
 * @remarks
 * `expected` — `AuthoritativeAccountState.collateralBalance` (полное
 * владение), `observed` — `Balance.total()` локального портфеля. Резервации к
 * полному балансу не прибавляются. `explainedBy` есть, если разницу точно
 * объясняют известные исполнения; иначе класс — `NEEDS_FRESH_PASS`.
 */
export interface CollateralTotalMismatch {
  readonly subject: 'COLLATERAL_TOTAL';
  readonly classification: AccountMismatchClass;
  /** Полный collateral по данным площадки */
  readonly expected: Money;
  /** Локальный `available + reserved` */
  readonly observed: Money;
  /** Исполнения, точно объясняющие разницу (если объяснение найдено) */
  readonly explainedBy?: AccountFillExplanation;
}

/**
 * Свидетельства, мешающие подтвердить резерв по одному проходу.
 *
 * @remarks
 * ```text
 * unresolvedOrders  локально живые заявки, которых нет среди открытых и ответа
 *                   getOrderState по которым нет — их судьба неизвестна
 * lookedUpOrders    локально живые заявки, которых нет среди открытых, но
 *                   ответ getOrderState по ним передан: этот ответ получен
 *                   ПОСЛЕ прохода, в резерв не входит и подтвердить его не
 *                   может — нужен свежий проход
 * contestedOrders   заявки, чьё собственное расхождение не подтверждено
 *                   (NEEDS_FRESH_PASS или CONFLICT): резерв, выведенный из них,
 *                   не надёжнее самих заявок
 * ```
 *
 * Все списки отсортированы по строке `OrderId`.
 */
export interface ReserveEvidence {
  /** Локально живые заявки без ответа площадки */
  readonly unresolvedOrders: readonly OrderId[];
  /** Локально живые заявки, разрешённые поздним `getOrderState` */
  readonly lookedUpOrders: readonly OrderId[];
  /** Заявки с неподтверждённым собственным расхождением */
  readonly contestedOrders: readonly OrderId[];
}

/**
 * Резерв collateral под живые BUY против локального `Balance.reserved`.
 *
 * @remarks
 * `expected = Σ (size − filledSize) × price` по живым BUY из `openOrders`
 * прохода (весь аккаунт, включая рынки вне scope), без комиссии. Ответы
 * `getOrderState` в резерв не входят: они получены позже прохода (см.
 * {@link ReserveEvidence}).
 *
 * `ambiguousOrders` — BUY, чей точный резерв требует больше знаков, чем есть
 * у collateral площадки: правило округления неизвестно, поэтому даже точное
 * совпадение с локальным резервом — `UNDETERMINED`, а не согласие.
 *
 * Расхождение бывает и при РАВНЫХ резервах: если резерв больше полного
 * collateral площадки (проход внутренне несогласован), округление
 * неоднозначно или есть BUY из {@link ReserveEvidence}. Локальный резерв 20 из
 * заявки A и резерв прохода 20 из заявки B совпадают случайно: сравнивались
 * разные наборы заявок из разных моментов времени.
 */
export interface CollateralReservedMismatch extends ReserveEvidence {
  readonly subject: 'COLLATERAL_RESERVED';
  readonly classification: AccountMismatchClass;
  /** Резерв, выведенный из живых BUY площадки (точно, без округления) */
  readonly expected: Money;
  /** Локальный `Balance.reserved` */
  readonly observed: Money;
  /** BUY, чей резерв нельзя выразить в единицах collateral без округления */
  readonly ambiguousOrders: readonly OrderId[];
}

/**
 * Количество outcome-актива scope на площадке против локальной позиции.
 *
 * @remarks
 * `observed` — `Position.quantity` (= `TokenBalance.available + reserved` по
 * инварианту `Portfolio`), ноль, если позиции нет.
 *
 * `provenance` отделяет текущий инвентарь от истории его приобретения:
 *
 * ```text
 * EXPLAINED_BY_FILLS   разницу точно дают известные исполнения — их лоты и
 *                      цену можно взять из самих исполнений
 * UNKNOWN              исполнений, объясняющих разницу, нет: текущий инвентарь
 *                      известен, а лоты, себестоимость и PnL из одной разницы
 *                      не восстанавливаются — выдумывать их нельзя
 * ```
 */
export interface AssetQuantityMismatch {
  readonly subject: 'ASSET_QUANTITY';
  readonly asset: AuthoritativeOutcomeAssetId;
  readonly classification: AccountMismatchClass;
  /** Полное количество актива по данным площадки */
  readonly expected: Quantity;
  /** Локальное `Position.quantity` (ноль без позиции) */
  readonly observed: Quantity;
  /** Исполнения, точно объясняющие разницу (если объяснение найдено) */
  readonly explainedBy?: AccountFillExplanation;
  /** Можно ли восстановить происхождение разницы без выдумывания */
  readonly provenance: 'EXPLAINED_BY_FILLS' | 'UNKNOWN';
}

/**
 * Резерв токенов актива scope под живые SELL против локального
 * `TokenBalance.reserved`.
 *
 * @remarks
 * `expected = Σ (size − filledSize)` по живым SELL из `openOrders` прохода на
 * этом активе. Резерв больше количества актива на площадке —
 * `NEEDS_FRESH_PASS`, даже если локальный резерв с ним совпал: так бывает
 * при законной гонке чтений (баланс до покупки, заявка после), и такой
 * проход ничего не подтверждает. Так же и при равных резервах, если есть SELL
 * этого актива из {@link ReserveEvidence}: равные числа собраны из разных
 * наборов заявок.
 */
export interface AssetReservedMismatch extends ReserveEvidence {
  readonly subject: 'ASSET_RESERVED';
  readonly asset: AuthoritativeOutcomeAssetId;
  readonly classification: AccountMismatchClass;
  /** Резерв, выведенный из живых SELL площадки */
  readonly expected: Quantity;
  /** Локальный `TokenBalance.reserved` (ноль без записи) */
  readonly observed: Quantity;
}

/**
 * Поле заявки, которое знает площадка.
 *
 * @remarks
 * `asset`, `side`, `price`, `size` — неизменяемая идентичность: их
 * расхождение при одном `OrderId` — `CONFLICT`. `filledSize` и `status` —
 * состояние заявки. Локальные поля намерения (`strategyId`, `timestamp`,
 * `reason`) площадка не знает и не сравниваются вовсе.
 */
export type AccountOrderFactField = 'asset' | 'side' | 'price' | 'size' | 'filledSize' | 'status';

/**
 * Что не так с заявкой.
 *
 * @remarks
 * ```text
 * DISCOVERED            живая заявка площадки, которой нет локально — заявка
 *                       аккаунта (UI, другой процесс), не ошибка
 * NOT_LIVE_ON_VENUE     локально OPEN / PARTIALLY_FILLED, среди открытых её нет,
 *                       ответа getOrderState нет — НЕ отмена
 * PENDING_NOT_ON_VENUE  локально PENDING, площадка её не подтвердила — НЕ отмена
 * IDENTITY_CONFLICT     asset / side / price / size расходятся при одном OrderId
 * STATE_DIFFERS         filledSize или status расходятся; CONFIRMED только для
 *                       движения вперёд (PENDING → OPEN, OPEN → CANCELED),
 *                       откат локальной финальности (CANCELED → OPEN) —
 *                       NEEDS_FRESH_PASS
 * ```
 */
export type AccountOrderMismatchKind =
  | 'DISCOVERED'
  | 'NOT_LIVE_ON_VENUE'
  | 'PENDING_NOT_ON_VENUE'
  | 'IDENTITY_CONFLICT'
  | 'STATE_DIFFERS';

/**
 * Расхождение по одной заявке.
 *
 * @remarks
 * `local` — заявка из снимка (если есть), `venue` — её состояние на площадке
 * (из `openOrders` либо из переданного ответа `getOrderState`), если есть.
 * `difference` — первое расхождение фактов в форме `left = local`,
 * `right = venue`.
 */
export interface OrderMismatch {
  readonly subject: 'ORDER';
  readonly orderId: OrderId;
  readonly kind: AccountOrderMismatchKind;
  readonly classification: AccountMismatchClass;
  /** Локальная заявка, если есть */
  readonly local?: Order;
  /** Состояние заявки на площадке, если известно */
  readonly venue?: AuthoritativeOrderState;
  /** Первое расхождение фактов: left — локальное, right — площадки */
  readonly difference?: FieldDifference<AccountOrderFactField>;
}

/**
 * Что не так с исполнением.
 *
 * @remarks
 * ```text
 * DISCOVERED         сделка площадки, которой нет локально (не FAILED);
 *                    локальная заявка для неё не требуется
 * FACT_CONFLICT      один FillId, разные факты (findFillFactDifference)
 * VENUE_CONFIRMED    локально APPLIED, площадка — CONFIRMED
 * VENUE_FAILED       локально APPLIED, площадка — FAILED: эффект нужно откатить
 * FINALITY_CONFLICT  локальная финальность противоречит площадке: CONFIRMED
 *                    против FAILED или нефинальной сделки, REVERTED против
 *                    живой или подтверждённой
 * ```
 */
export type AccountFillMismatchKind =
  | 'DISCOVERED'
  | 'FACT_CONFLICT'
  | 'VENUE_CONFIRMED'
  | 'VENUE_FAILED'
  | 'FINALITY_CONFLICT';

/**
 * Расхождение по одному исполнению из `recentFills`.
 *
 * @remarks
 * Исполнение, которого нет в `recentFills`, расхождением не считается:
 * хвост ограничен, и отсутствие в нём ничего не доказывает.
 */
export interface FillMismatch {
  readonly subject: 'FILL';
  readonly fillId: FillId;
  /** Outcome-актив сделки (по факту площадки) */
  readonly asset: AssetId;
  readonly kind: AccountFillMismatchKind;
  readonly classification: AccountMismatchClass;
  /** Статус сделки на площадке */
  readonly tradeStatus: TradeStatus;
  /** Runtime-статус локальной записи, если она есть */
  readonly localStatus?: AccountFillStatus;
  /** Первое расхождение факта (только для `FACT_CONFLICT`) */
  readonly difference?: FillFactDifference;
  /**
   * Исполнение не позже authoritative-границы (`Portfolio.baseline`) — только
   * для `DISCOVERED` и `VENUE_FAILED`.
   *
   * @remarks
   * Факт подтверждён, но его эффект может быть уже внутри величины, которую
   * сверка приняла у площадки. Применить или откатить его план вправе, только
   * если matcher доказал обратное — см. `baselineEffect`. Совпадение разницы с
   * его эффектом доказательством не является.
   */
  readonly precedesBaseline?: 'INSTRUMENT' | 'COLLATERAL';
  /**
   * Чего из эффекта такого исполнения в принятой величине НЕТ. Нет поля — не
   * доказано ничего: не применять, не откатывать и обработанным не считать.
   *
   * @remarks
   * ```text
   * MISSING         ни денег, ни токенов: обычный импорт или откат
   * MONEY_ABSORBED  деньги уже внутри принятого collateral, токенов нет:
   *                 меняются только токены и лоты
   * ```
   *
   * Решение одно на обе величины и принимается один раз — в matcher-е.
   */
  readonly baselineEffect?: 'MISSING' | 'MONEY_ABSORBED';
}

/** Одно расхождение — размеченное объединение по `subject`. */
export type AccountMismatch =
  | CollateralTotalMismatch
  | CollateralReservedMismatch
  | AssetQuantityMismatch
  | AssetReservedMismatch
  | OrderMismatch
  | FillMismatch;

/**
 * Разделение collateral, которое следует из фактов площадки.
 *
 * @remarks
 * `available = total − reserved`. Если резерв больше полного баланса
 * (возможно при гонке чтений), `available` не определён.
 */
export interface ExpectedCollateralSplit {
  /** Полный collateral площадки */
  readonly total: Money;
  /** Резерв под живые BUY площадки */
  readonly reserved: Money;
  /** Свободный остаток, если резерв не больше полного баланса */
  readonly available?: Money;
}

/**
 * Разделение актива scope, которое следует из фактов площадки.
 *
 * @remarks
 * `available = quantity − reserved`; при резерве больше количества —
 * `undefined`.
 */
export interface ExpectedAssetSplit {
  readonly asset: AuthoritativeOutcomeAssetId;
  /** Полное количество на площадке */
  readonly quantity: Quantity;
  /** Резерв под живые SELL площадки */
  readonly reserved: Quantity;
  /** Свободный остаток, если резерв не больше количества */
  readonly available?: Quantity;
}

/**
 * Итог сравнения одного аккаунта.
 *
 * @remarks
 * ```text
 * matches          true ⇔ mismatches пуст: ВЫПОЛНЕННЫЕ проверки расхождений
 *                  не нашли. Это не «всё состояние совпадает»: активы вне
 *                  scope, в том числе unverifiedAssets, не сравнивались
 * expected         разделение available / reserved, следующее из площадки
 * unverifiedAssets активы живых SELL вне scope: их баланса в состоянии нет, и
 *                  токенный учёт по ним этим проходом не подтверждается
 * ordersToLookUp   заявки, для которых нужен getOrderState: живые без ответа
 *                  и терминальные, исполнение которых ждёт отката
 * mismatches       расхождения в каноническом порядке: collateral, резерв,
 *                  активы, заявки, исполнения; внутри — по строке ключа
 * ```
 *
 * Результат не зависит от порядка элементов во входных массивах.
 *
 * @example
 * ```typescript
 * const comparison = matchAccountState(input);
 * if (comparison.ok && !comparison.value.matches) {
 *   for (const mismatch of comparison.value.mismatches) log(mismatch.subject, mismatch.classification);
 * }
 * ```
 */
export interface AccountStateComparison {
  readonly venueId: VenueId;
  readonly accountId: AccountId;
  /** Версия локального снимка, с которым шло сравнение */
  readonly localVersion: number;
  /**
   * Выполненные проверки расхождений не нашли. Активы вне scope (и
   * `unverifiedAssets`) не сравнивались — их согласие этим не утверждается.
   */
  readonly matches: boolean;
  /** Разделение, которое следует из фактов площадки */
  readonly expected: {
    readonly collateral: ExpectedCollateralSplit;
    readonly assets: readonly ExpectedAssetSplit[];
  };
  /** Активы живых SELL вне scope — не сравнивались, токенный учёт по ним не подтверждён */
  readonly unverifiedAssets: readonly AuthoritativeOutcomeAssetId[];
  /** Заявки, которым нужен адресный `getOrderState` */
  readonly ordersToLookUp: readonly OrderId[];
  /** Расхождения в каноническом порядке */
  readonly mismatches: readonly AccountMismatch[];
}
