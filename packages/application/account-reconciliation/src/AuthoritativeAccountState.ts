/**
 * Authoritative ТЕКУЩЕЕ состояние аккаунта на площадке: факты площадки, а не
 * готовое локальное состояние.
 *
 * @remarks
 * ### Две дороги к одному состоянию
 *
 * ```text
 * private/live события            быстрый realtime-путь → provisional состояние
 * authoritative состояние venue   источник истины о ТЕКУЩЕМ состоянии аккаунта
 * AccountHotState                 наше лучшее текущее представление аккаунта
 * ```
 *
 * Состояние, выведенное из событий, обязано СОЙТИСЬ к authoritative
 * состоянию площадки. События — быстрый путь и источник provenance, но не
 * окончательная истина: если площадка authoritative сообщает, что сейчас
 * аккаунт держит, открыл или исполнил другое, побеждает площадка.
 *
 * ### Происхождение изменений сверке не нужно
 *
 * Аккаунт мог изменить наш рантайм, человек через UI площадки, другой
 * процесс, claim/redeem, merge, внешний перевод, коррекция площадки, упавшая
 * или откатившаяся сделка, reorg. Доказывать, кто и почему, не требуется:
 * заявка или исполнение в этом состоянии принадлежат АККАУНТУ, даже если наш
 * рантайм их не инициировал. `AccountHotState` моделирует аккаунт, а не
 * только нашего бота.
 *
 * Поэтому ни в одном DTO нет оси происхождения (`MANUAL`/`BOT`/`EXTERNAL`):
 * площадка не даёт её доказательства, а выдуманный origin был бы ложным
 * фактом. Исполнение не обязано ссылаться на локально созданную заявку.
 *
 * ### Только то, что нужно текущему торговому контуру
 *
 * Полная история аккаунта Polymarket НЕ синхронизируется. Рантайм обычно
 * торгует на 1–4 рынках (чаще на одном) и совершает на каждом десятки
 * операций, а не тысячи. Поэтому состояние запрашивается в пределах
 * {@link AccountVenueStateScope}, который задаёт вызывающий:
 *
 * ```text
 * collateralBalance   на весь аккаунт       текущая правда
 * assetBalances       в пределах scope      текущая правда
 * openOrders          на весь аккаунт       текущая правда
 * recentFills         в пределах scope      ограниченное свежее свидетельство
 * ```
 *
 * Сканирования позиций за всю жизнь аккаунта, сканирования всех исполнений и
 * зависимости от полноты account-wide листинга позиций нет: текущее владение
 * известными токенами спрашивается адресно.
 *
 * ```text
 * CURRENT STATE TRUTH       collateral + asset balances + open orders
 * RECOVERY / PROVENANCE     recent fills
 * ```
 *
 * ### Это НЕ `Portfolio`
 *
 * Площадка знает факты: collateral, балансы outcome-токенов, открытые
 * заявки, сделки и их on-chain статус. Нашу бухгалтерию она не знает:
 *
 * ```text
 * available / reserved      локальная форма представления: резервация под
 *                           открытые заявки
 * FIFO-лоты позиции         локальная provenance исполнений
 * strategyId, decisionId,   локальные поля намерения и заявки
 * intentId, reason
 * ```
 *
 * Адаптер, обязанный отдать `Portfolio`, был бы вынужден всё это выдумать.
 * Перевести факты площадки в локальную бухгалтерию — работа будущего
 * reconciler-а:
 *
 * ```text
 * collateralBalance        ↔  Balance.available + Balance.reserved
 * assetBalance.quantity    ↔  Position.quantity
 *                          ↔  TokenBalance.available + TokenBalance.reserved
 * открытые BUY             →  reserved cash
 * открытые SELL            →  reserved tokens
 * recent fill + status     ↔  AccountFillRecord
 * ```
 *
 * Все поля — canonical value objects и идентификаторы. Никаких REST-DTO,
 * vendor-строк статусов и чисел с плавающей точкой: перевод формата площадки
 * в эти типы — обязанность Infrastructure-адаптера.
 */
import type { AssetId, MarketId, OrderId } from '@polymarket/ids';
import type { ExecutionMetadata, Fill, TradeStatus } from '@polymarket/fill';
import type { OrderStatus } from '@polymarket/order';
import type { Money, OutcomePrice, Quantity, Side } from '@polymarket/value-objects';
import type { Timestamp } from '@polymarket/timestamp';

/**
 * Outcome-актив состояния площадки — любой вариант `AssetId`, кроме
 * `CURRENCY`.
 *
 * @remarks
 * Заявки, балансы активов и scope относятся только к outcome-токенам:
 * collateral — это `AuthoritativeAccountState.collateralBalance` (`Money`), а
 * не баланс актива, не актив заявки и не количество токенов. Тип запрещает
 * `CURRENCY` на этапе компиляции, поэтому, например, USDC нельзя ни положить в
 * `AccountVenueStateScope.assets`, ни получить в `assetBalances` как
 * `Quantity` без валюты.
 *
 * Canonical `AssetId` не меняется — это сужение на границе application.
 * Состав закреплён тестом (`OUTCOME_TOKEN | POLYMARKET_CTF_TOKEN`): новый
 * вариант `AssetId` не станет outcome-активом площадки молча.
 *
 * Адаптер, получивший числовой `tokenId`, сужает результат
 * `asPolymarketCtfToken` canonical-guard-ом `isPolymarketCtfToken`.
 *
 * @example
 * ```typescript
 * const asset = asPolymarketCtfToken(raw.tokenId);
 * if (asset === undefined || !isPolymarketCtfToken(asset)) return Err(mappingError);
 * const outcome: AuthoritativeOutcomeAssetId = asset;
 * ```
 */
export type AuthoritativeOutcomeAssetId = Exclude<AssetId, { readonly type: 'CURRENCY' }>;

/**
 * Статус заявки, который площадка способна подтвердить.
 *
 * @remarks
 * `PENDING` исключён: это локальный жизненный цикл ДО authoritative-приёма
 * заявки площадкой. Площадка не может сообщить «я твою заявку ещё не видела»
 * — для неё такой заявки просто нет.
 *
 * Если vendor-статус нельзя ОДНОЗНАЧНО привести к одному из этих значений,
 * адаптер возвращает `Err` (fail closed). Угадывать запрещено — в частности,
 * «неизвестный статус → `OPEN`», как делал legacy-маппер: угаданный `OPEN`
 * держал бы резервацию под заявкой, которой на площадке, возможно, уже нет.
 *
 * Состав типа закреплён тестом: новый статус в `OrderStatus` не станет
 * authoritative молча — тест сломается и потребует решения, локальный он или
 * подтверждаемый площадкой.
 *
 * @example
 * ```typescript
 * const status: AuthoritativeOrderStatus = 'PARTIALLY_FILLED';
 * // const pending: AuthoritativeOrderStatus = 'PENDING'; // ошибка компиляции
 * ```
 */
export type AuthoritativeOrderStatus = Exclude<OrderStatus, 'PENDING'>;

/**
 * Статус ЖИВОЙ заявки — той, что может стоять в
 * `AuthoritativeAccountState.openOrders`.
 *
 * @remarks
 * Терминальные `FILLED`/`CANCELED`/`REJECTED`/`EXPIRED` в список открытых
 * заявок не попадают на этапе компиляции: заявка, которую площадка называет
 * терминальной, ничего не резервирует, и её место — в ответе
 * `getOrderState`, а не среди живых.
 *
 * @example
 * ```typescript
 * const status: AuthoritativeOpenOrderStatus = 'OPEN';
 * // const filled: AuthoritativeOpenOrderStatus = 'FILLED'; // ошибка компиляции
 * ```
 */
export type AuthoritativeOpenOrderStatus = Extract<AuthoritativeOrderStatus, 'OPEN' | 'PARTIALLY_FILLED'>;

/**
 * Заявка аккаунта так, как её видит площадка, — в любом authoritative
 * статусе, включая терминальный.
 *
 * @remarks
 * Это ответ `getOrderState`: адресный запрос обязан уметь вернуть и
 * `FILLED`/`CANCELED`/`REJECTED`/`EXPIRED`. Для списка живых заявок — более
 * узкий {@link AuthoritativeOpenOrderState}.
 *
 * ### Почему не canonical `Order`
 *
 * Неизменяемая идентичность `Order` (`findOrderIdentityDifference`) включает
 * поля, которых площадка не знает. Адаптер, вынужденный собрать `Order`,
 * поставил бы `strategyId: undefined` там, где локально стоит автор заявки, —
 * и canonical-сравнение дало бы ложный конфликт идентичности на каждой
 * заявке, выставленной стратегией.
 *
 * Поэтому здесь ТОЛЬКО факты, которыми владеет площадка. Намеренно
 * отсутствуют:
 *
 * ```text
 * strategyId, decisionId,  локальное намерение и его автор
 * intentId
 * reason, metadata         локальное объяснение и служебные данные
 * fillIds                  локальная связь; исполнения площадки — в
 *                          AuthoritativeAccountState.recentFills
 * accountId                состояние уже адресовано паре venueId + accountId
 * ```
 *
 * ### `createdAt` — время площадки, а не локальное
 *
 * У локальной заявки `Order.timestamp` — момент создания рантаймом, у
 * площадки `createdAt` — момент приёма. Это разные факты, и matcher их НЕ
 * сравнивает. Но для заявки, которой локально нет (UI, другой процесс),
 * другого времени создания не существует: при импорте именно `createdAt`
 * становится `Order.timestamp`, и выдумывать его не приходится.
 *
 * ### Заявка, которой локально нет, — заявка аккаунта
 *
 * Открытая заявка, которую наш рантайм никогда не создавал (UI площадки,
 * другой процесс), — не ошибка сверки: она резервирует деньги или токены
 * аккаунта так же, как наша. Ни одно поле не требует локального владения.
 *
 * ### Инварианты, которые обязан соблюсти адаптер
 *
 * - `filledSize ≤ size`;
 * - `status` согласован с исполнением: `OPEN` — ничего не исполнено,
 *   `PARTIALLY_FILLED` — исполнено частично, `FILLED` — `filledSize == size`;
 * - `price` и `size` — исходные лимитные параметры заявки, а не цена или
 *   объём какого-то исполнения.
 *
 * Нарушение — противоречие источника: адаптер возвращает `Err`, а не
 * «исправляет» ответ площадки.
 *
 * @example
 * ```typescript
 * const venueOrder: AuthoritativeOrderState = {
 *   orderId,
 *   asset: yesToken,
 *   side: 'SELL',
 *   price: OutcomePrice.of(new Decimal('0.61')),
 *   size: Quantity.of(new Decimal('5')),
 *   filledSize: Quantity.of(new Decimal('0')),
 *   status: 'OPEN',
 *   createdAt: Timestamp.of(new Decimal(1_700_000_000_000)),
 * };
 * ```
 */
export interface AuthoritativeOrderState {
  /** Идентификатор заявки на площадке */
  readonly orderId: OrderId;
  /** Outcome-актив заявки (`CURRENCY` запрещён типом) */
  readonly asset: AuthoritativeOutcomeAssetId;
  /** Сторона заявки */
  readonly side: Side;
  /** Лимитная цена заявки */
  readonly price: OutcomePrice;
  /** Исходный объём заявки */
  readonly size: Quantity;
  /** Исполненная часть объёма по данным площадки */
  readonly filledSize: Quantity;
  /** Статус, подтверждаемый площадкой ({@link AuthoritativeOrderStatus}) */
  readonly status: AuthoritativeOrderStatus;
  /** Момент приёма заявки площадкой (не локальный `Order.timestamp`) */
  readonly createdAt: Timestamp;
}

/**
 * Живая заявка аккаунта на площадке — элемент
 * `AuthoritativeAccountState.openOrders`.
 *
 * @remarks
 * Те же факты, что у {@link AuthoritativeOrderState}, но статус сужен до
 * {@link AuthoritativeOpenOrderStatus}: терминальная заявка в списке открытых
 * не компилируется. Обратное присваивание разрешено — живая заявка является
 * частным случаем состояния заявки.
 *
 * @example
 * ```typescript
 * const live: AuthoritativeOpenOrderState = { ...venueOrder, status: 'PARTIALLY_FILLED' };
 * const any: AuthoritativeOrderState = live; // ок
 * ```
 */
export interface AuthoritativeOpenOrderState extends AuthoritativeOrderState {
  /** Только `OPEN` или `PARTIALLY_FILLED` */
  readonly status: AuthoritativeOpenOrderStatus;
}

/**
 * Пределы, в которых вызывающий запрашивает состояние аккаунта на площадке.
 *
 * @remarks
 * Scope задаёт вызывающий (будущий runtime), а не источник: какие рынки сейчас
 * важны торговому контуру, источник не решает. Обычно это 1–4 бинарных рынка
 * и их outcome-токены:
 *
 * ```text
 * marketIds   A, B, C, D
 * assets      A.UP, A.DOWN, B.UP, B.DOWN, C.UP, C.DOWN, D.UP, D.DOWN
 * ```
 *
 * - `assets` — outcome-активы, текущий баланс которых нужен. Источник обязан
 *   вернуть по КАЖДОМУ ровно одну запись в
 *   {@link AuthoritativeAccountState.assetBalances}, нулевую — явно. Это
 *   множество: дубликат в нём — дефект вызывающего;
 * - `marketIds` — рынки, чьи свежие исполнения нужны в
 *   {@link AuthoritativeAccountState.recentFills}. Для Polymarket `MarketId` —
 *   это `conditionId`, canonical-идентичность рынка в маршрутизации.
 *
 * - `assetMarkets` — на каком рынке торгуется актив. Источнику это не нужно,
 *   это нужно сверке: сделки приходят по РЫНКАМ, а балансы — по АКТИВАМ, и
 *   без связи не видно, что сделки какого-то актива вообще не запрошены.
 *
 * `collateralBalance` и `openOrders` от scope не зависят: это состояние всего
 * аккаунта. Живая SELL-заявка на активе вне `assets` видна, но токенный учёт
 * этого актива по ней не корректируется — см. политику заявок вне scope в
 * {@link AuthoritativeAccountState}.
 *
 * Рынок остаётся в scope, пока он нужен текущему торговому или учётному
 * состоянию; когда он перестаёт быть релевантным, его активы можно убрать —
 * решает будущий runtime wiring, а не источник.
 *
 * Settlement (резолюция рынка) сам collateral НЕ начисляет: до redeem
 * выигрышные токены остаются балансом outcome-актива этого рынка. В
 * account-wide `collateralBalance` попадает только выплата по redeem. Поэтому
 * активы рынка, которые аккаунт ещё держит, остаются в scope, пока эти
 * балансы важны (обычно до redeem); убирать их стоит, когда балансы нулевые
 * (redeem, merge, продажа) или учётно не нужны. После redeem выплата видна в
 * `collateralBalance`, и читать историю старого рынка ради неё не нужно.
 *
 * Лимита числа исполнений здесь нет и не будет: глубина `recentFills` —
 * деталь адаптера, а не application-контракта.
 *
 * @example
 * ```typescript
 * const scope: AccountVenueStateScope = {
 *   marketIds: [marketA],
 *   assets: [marketAUp, marketADown],
 *   assetMarkets: [
 *     { asset: marketAUp, marketId: marketA },
 *     { asset: marketADown, marketId: marketA },
 *   ],
 * };
 * const state = await source.getAccountState(venueId, accountId, scope);
 * ```
 */
export interface AccountVenueStateScope {
  /** Рынки, чьи свежие исполнения нужны в `recentFills` */
  readonly marketIds: readonly MarketId[];
  /** Outcome-активы, чей текущий баланс нужен в `assetBalances` (без дубликатов) */
  readonly assets: readonly AuthoritativeOutcomeAssetId[];
  /**
   * Рынок каждого актива — основание принять необъяснённую разницу.
   *
   * @remarks
   * Разница по активу считается необъяснённой, только если сделки его рынка
   * запрошены: иначе её могла дать сделка, которой в ответе нет, и принятое
   * «неизвестное происхождение» стёрло бы настоящую цену. Актив без записи
   * здесь либо с рынком не из `marketIds` сверяется как обычно, но устойчивая
   * разница по нему не принимается (`ASSET_MARKET_NOT_QUERIED`).
   *
   * Поле необязательно, чтобы актив можно было держать в scope ради одного
   * баланса (токены старого рынка до redeem). Каждый актив — не более одной
   * записи, и только из `assets`.
   */
  readonly assetMarkets?: readonly ScopeAssetMarket[];
}

/**
 * Рынок, на котором торгуется актив scope.
 *
 * @example
 * ```typescript
 * const link: ScopeAssetMarket = { asset: marketAUp, marketId: marketA };
 * ```
 */
export interface ScopeAssetMarket {
  /** Актив из `AccountVenueStateScope.assets` */
  readonly asset: AuthoritativeOutcomeAssetId;
  /** Его рынок */
  readonly marketId: MarketId;
}

/**
 * Текущий баланс одного outcome-актива на площадке.
 *
 * @remarks
 * ### `quantity` — authoritative текущий инвентарь
 *
 * Полное количество актива, которое аккаунт держит СЕЙЧАС по данным
 * площадки. Площадка не знает, какая его часть локально зарезервирована
 * под открытые SELL, поэтому оно сравнивается с `Position.quantity` и с суммой
 * `TokenBalance.available + TokenBalance.reserved`, но НИКОГДА — с одним
 * `TokenBalance.available`. Если локальная позиция говорит другое, сверка в
 * итоге приводит локальный инвентарь к этому количеству.
 *
 * Нулевой баланс — такая же запись, а не её отсутствие: каждый актив scope
 * представлен явно.
 *
 * ### Полное владение, а не доступный остаток
 *
 * `quantity` — ВСЁ количество актива на аккаунте, включая токены, которые
 * стоят под открытыми SELL-заявками, а не «сколько сейчас можно продать».
 * Открытая заявка токены с аккаунта не снимает; поэтому:
 *
 * ```text
 * quantity  ↔  TokenBalance.available + TokenBalance.reserved   (сравнивать так)
 * quantity  ↔  TokenBalance.available                           (НИКОГДА)
 * ```
 *
 * Резервацию SELL к `quantity` не прибавляют и из него повторно не вычитают:
 * её выводит matcher из `openOrders` (`size − filledSize` по активу).
 *
 * ### Authoritative — по данным площадки, обновлённым перед чтением
 *
 * Архитектурное решение: authoritative-источник состояния аккаунта — API
 * площадки, а не независимая on-chain проверка. Для Polymarket `quantity` —
 * баланс CLOB, принудительно обновлённый из блокчейна перед чтением
 * (`updateBalanceAllowance`), а не кэш без обновления: известен случай, когда
 * токены завершившегося MINT уже были у аккаунта, а необновлённый баланс CLOB
 * их не показывал. Адаптер, который не может получить надёжное значение
 * (отказ обновления, непонятный ответ), возвращает `Err`, а не ноль и не
 * меньшее из значений.
 *
 * ### Текущий инвентарь ≠ accounting provenance
 *
 * FIFO-лоты — НЕ состояние площадки: она не знает, какие исполнения
 * образовали позицию. Поэтому запрещены ОБА искажения:
 *
 * ```text
 * баланс + чья-то средняя цена → синтетический единственный лот    выдуманная provenance
 * лоты восстановить нельзя     → оставить неверное количество      выдуманный инвентарь
 * ```
 *
 * Правда о текущем инвентаре важнее полноты provenance. Пример: площадка
 * говорит 10, известные локальные лоты объясняют 8 — текущий инвентарь
 * всё равно 10, а provenance двух единиц требует отдельного представления.
 * Его форма — задача будущего рефакторинга `Position`; требование к нему:
 * неполная FIFO-provenance не может заставлять рантайм делать вид, что
 * инвентарь меньше настоящего.
 *
 * Поля `lots` здесь нет и не будет.
 *
 * @example
 * ```typescript
 * const balances: readonly AuthoritativeAssetBalance[] = [
 *   { asset: yesToken, quantity: Quantity.of(new Decimal('5')) },
 *   { asset: noToken, quantity: Quantity.of(new Decimal('0')) }, // ноль — явно
 * ];
 * ```
 */
export interface AuthoritativeAssetBalance {
  /** Outcome-актив из `AccountVenueStateScope.assets` (`CURRENCY` запрещён типом) */
  readonly asset: AuthoritativeOutcomeAssetId;
  /** Полное текущее количество актива на аккаунте (с токенами под открытыми SELL) — authoritative инвентарь */
  readonly quantity: Quantity;
}

/**
 * Метаданные authoritative-исполнения: canonical `ExecutionMetadata` с
 * ОБЯЗАТЕЛЬНЫМ статусом сделки на площадке.
 *
 * @remarks
 * В `ExecutionMetadata` `tradeStatus` необязателен: живой поток бывает и у
 * площадки без on-chain расчётов. Для authoritative-состояния Polymarket его
 * отсутствие означало бы потерю факта, без которого сверка не может решать:
 * сделка, которая есть в ответе площадки, ещё не обязательно финальна.
 *
 * Своих полей сверх canonical `ExecutionMetadata` здесь нет — в частности,
 * никакого origin/initiator. Vendor-статус, которого нет в `TradeStatus` (или
 * пустой), — `Err` адаптера, а не исполнение без статуса и не «ближайший
 * похожий» статус.
 *
 * @example
 * ```typescript
 * const metadata: AuthoritativeFillMetadata = { tradeStatus: 'MATCHED', liquidity: 'TAKER' };
 * ```
 */
export interface AuthoritativeFillMetadata extends ExecutionMetadata {
  /** Статус сделки на площадке — обязателен */
  readonly tradeStatus: TradeStatus;
}

/**
 * Исполнение аккаунта так, как его видит площадка: canonical `Fill` + статус
 * сделки на площадке.
 *
 * @remarks
 * ### Жизненный цикл сделки на площадке
 *
 * Присутствие сделки в ответе площадки НЕ означает финальности:
 *
 * ```text
 * MATCHED    матчинг наблюдался; годится для быстрого восстановления, НЕ финальность
 * MINED      расчётная транзакция продвигается в сети; НЕ финальность
 * CONFIRMED  authoritative финальное подтверждение
 * RETRYING   не разрешено; НЕ финальность
 * FAILED     площадка говорит: исполнение не выжило
 * ```
 *
 * Правило «сделка есть в ответе → `AccountFillStatus.CONFIRMED`» поэтому
 * запрещено. Это отдельная ось от рантаймовой:
 *
 * ```text
 * TradeStatus        MATCHED / MINED / RETRYING / CONFIRMED / FAILED   что говорит площадка
 * AccountFillStatus  APPLIED / CONFIRMED / REVERTED                    что сделал рантайм
 * ```
 *
 * Здесь — только первая, без потери информации.
 *
 * ### `FAILED` обязан уметь победить provisional-состояние
 *
 * ```text
 * WS: MATCHED → локальный fill APPLIED → Position увеличена
 * позже площадка: сделка FAILED, текущая позиция без неё
 * ```
 *
 * Оставить позицию навсегда увеличенной и просто стать `UNHEALTHY` нельзя:
 * задача сверки — вернуть `AccountHotState` к текущему состоянию площадки
 * (откат, перестроение или коррекция — решает будущий reconciler).
 *
 * ### Свежее свидетельство, а не история и не правда об инвентаре
 *
 * Исполнения приходят в `AuthoritativeAccountState.recentFills` — ограниченном
 * свежем хвосте сделок аккаунта на рынках scope. Они нужны, чтобы
 * восстановить пропущенное WS-исполнение, сохранить настоящую provenance,
 * обновить `tradeStatus` и понять недавнее изменение позиции. Текущий
 * инвентарь они НЕ задают — его задаёт `assetBalances`.
 *
 * ### Исполнение без локальной заявки — исполнение аккаунта
 *
 * `fill.orderId` не обязан ссылаться на заявку, созданную нашим рантаймом:
 * сделка из UI площадки или другого процесса — реальная активность аккаунта.
 * `fill.venueId` и `fill.accountId` совпадают с парой запроса.
 *
 * ### Идентичность исполнения
 *
 * Одна и та же сделка площадки, увиденная приватным WS и REST-ом, обязана
 * дать ОДИН И ТОТ ЖЕ canonical `Fill` (`FillId` и факт по
 * `findFillFactDifference`): иначе одна сделка стала бы двумя исполнениями.
 * Поэтому адаптер строит `Fill` тем же canonical-правилом, что и живой поток
 * (`FillMapper`: taker/maker, `maker_orders`, cross-outcome, составной
 * `FillId` при нескольких наших maker-заявках), а не вторым независимым
 * маппером. Одна сделка может дать НЕСКОЛЬКО исполнений — у всех один
 * `tradeStatus`, потому что статус принадлежит сделке.
 *
 * Владение maker-заявкой определяется по НАШЕЙ записи в списке maker-заявок
 * сделки, а не по полям верхнего уровня: в cross-outcome сделке они
 * принадлежат тейкеру.
 *
 * @example
 * ```typescript
 * const venueFill: AuthoritativeFillState = {
 *   fill,
 *   metadata: { tradeStatus: 'CONFIRMED', liquidity: 'TAKER', venueTradeId },
 * };
 * ```
 */
export interface AuthoritativeFillState {
  /** Canonical факт исполнения — та же идентичность, что у приватного потока */
  readonly fill: Fill;
  /** Метаданные исполнения с обязательным `tradeStatus` */
  readonly metadata: AuthoritativeFillMetadata;
}

/**
 * Authoritative текущее состояние аккаунта на площадке за один проход сверки
 * в пределах {@link AccountVenueStateScope}.
 *
 * @remarks
 * ### Это НЕ снимок транзакции базы данных
 *
 * Будущий адаптер получит collateral, балансы активов, заявки и сделки РАЗНЫМИ
 * запросами, и площадка не гарантирует, что они описывают один момент.
 * Контракт означает один проход наблюдения сверки, и адаптер обязан:
 *
 * - получить каждый нужный набор ОДИН раз за проход и сохранить как есть;
 * - не возвращать частично успешное состояние: отказ любого набора — `Err`
 *   всего прохода;
 * - fail closed при schema drift, оборванной пагинации и ошибке маппинга:
 *   короткий список неотличим от «этого нет на площадке», а непонятая запись
 *   аккаунта — дефект маппинга, а не «чужая запись».
 *
 * ### `collateralBalance` — на весь аккаунт, полное владение
 *
 * Текущее collateral-владение ВСЕГО аккаунта, которое сообщает площадка, — от
 * scope не зависит. Это ПОЛНАЯ сумма, включая деньги под открытыми
 * BUY-заявками: заявка их с аккаунта не снимает (у Polymarket это следует из
 * `maxOrderSize = balance − Σ(openOrderSize − filledAmount)` и подписи «without
 * taking custody of your funds»). Депозит, вывод, выплата после claim/redeem, продажа вне
 * нашего рантайма — следующий проход просто увидит новое значение; причина
 * изменения сверке не нужна.
 *
 * Это НЕ `Balance.available` и НЕ `Balance.reserved`: резервация — наша форма
 * представления. Будущая сверка построит
 *
 * ```text
 * local total collateral = Balance.available + Balance.reserved
 * ```
 *
 * приведёт его к `collateralBalance`, а разделение выведет из authoritative
 * открытых BUY (`reserved = (size − filledSize) × price`). Полей
 * `availableCollateral`/`reservedCollateral` здесь нет сознательно.
 *
 * ```text
 * collateralBalance 100 pUSD; открыты BUY A (30 pUSD) и BUY B (20 pUSD)
 * → reserved 50, available 50, total 100        (выводит matcher)
 * → НЕ available 100 + reserved 50 = 150        (двойной учёт)
 * ```
 *
 * Комиссии в резервации открытой заявки нет: стоящая в книге заявка
 * исполняется как maker, а мейкеры комиссию не платят. Требует ли площадка
 * запаса под комиссию при выставлении marketable BUY — не документировано.
 *
 * ### Сделки в полёте: ни в балансе, ни в открытых заявках
 *
 * Балансы — состояние токенов на адресе, заявки — книга площадки. Исполнение
 * увеличивает `filledSize` заявки СРАЗУ при матчинге, а баланс меняется
 * только когда сделка попадает в блок. Между ними сумма сделки не видна ни
 * как резервация, ни как изменение баланса:
 *
 * ```text
 * баланс 100; BUY 50 @ 0.60 (резервация 30); исполнено 20 (12 pUSD), MATCHED
 * → openOrders: remaining 30 → reserved 18
 * → collateralBalance: всё ещё 100 (сделка не замайнена)
 * → локально после FILL_APPLIED: total 88 — расхождение 12 = сделка в полёте
 * ```
 *
 * Такое расхождение — не повод «поправить» total до 100. Его объясняют
 * нефинальные исполнения `recentFills` (только рынков scope); сделка вне
 * scope невидима, и тогда решение — свежий проход, а не коррекция.
 *
 * ### `assetBalances` — в пределах scope, полностью и без лишнего
 *
 * ```text
 * set(assetBalances.asset) == set(scope.assets)
 * ```
 *
 * По каждому активу scope — ровно одна запись, нулевой баланс — явной записью;
 * дубликатов и активов вне scope нет. Отсутствие строки НЕ означает ноль:
 * детерминированному matcher-у нужна полная и однозначная картина. Нарушение —
 * `Err` адаптера.
 *
 * ### `openOrders` — текущие живые заявки всего аккаунта
 *
 * Только `OPEN`/`PARTIALLY_FILLED` (тип {@link AuthoritativeOpenOrderState} не
 * пропускает терминальные), включая заявки, которые наш рантайм не создавал.
 * Это небольшой набор текущего состояния, а не история заявок. Он не
 * ограничивается scope: collateral общий на аккаунт, и любая живая BUY
 * резервирует его часть. Локально открытая заявка, которой здесь нет,
 * разрешается адресным `getOrderState`.
 *
 * ### Политика заявок вне scope
 *
 * `openOrders` — на весь аккаунт, `assetBalances` — только по scope. Поэтому
 * живая заявка может стоять на активе, баланса которого в состоянии нет
 * (например, SELL, выставленная вручную на другом рынке). Правило:
 *
 * ```text
 * BUY  вне scope   резервирует account-wide collateral: (size − filledSize) × price
 *                  — учитывается полностью, баланс актива для этого не нужен
 * SELL вне scope   резервирует токены актива, чьего баланса здесь нет
 *                  → токенный учёт этого актива (Position, TokenBalance, его
 *                    reserved) по этому проходу НЕ корректируется
 * ```
 *
 * Токенный учёт корректируется только для активов scope — там известны и
 * баланс, и все SELL-резервации, и инвариант
 * `Position.quantity == TokenBalance.available + TokenBalance.reserved`
 * сохраняется. Чтобы учесть SELL вне scope, вызывающий расширяет scope этим
 * активом и повторяет проход. Источник scope сам НЕ расширяет:
 * `set(assetBalances.asset) == set(scope.assets)` остаётся точным.
 *
 * ### `recentFills` — ограниченное свежее свидетельство
 *
 * Сделки аккаунта на рынках `scope.marketIds` со статусом площадки, включая
 * нефинальные и `FAILED` и инициированные не нами. Это:
 *
 * - НЕ полная история аккаунта и НЕ ledger от genesis;
 * - НЕ доказательство того, что какого-то старого исполнения никогда не было;
 * - свидетельство для восстановления пропущенного WS-исполнения, сохранения
 *   provenance, обновления `tradeStatus` и понимания недавнего изменения
 *   позиции.
 *
 * Текущий баланс сильнее `recentFills`:
 *
 * ```text
 * local Position = 10, venue asset balance = 7, recentFills без SELL −3
 * → НЕ «исполнение не найдено — оставить 10»
 * → текущий инвентарь в итоге 7; provenance этих −3 просто неизвестна
 * ```
 *
 * Глубина хвоста — деталь адаптера; число исполнений в контракт не входит.
 *
 * @example
 * ```typescript
 * const result = await source.getAccountState(venueId, accountId, {
 *   marketIds: [market],
 *   assets: [yesToken, noToken],
 * });
 * if (result.ok) {
 *   const { collateralBalance, assetBalances, openOrders, recentFills } = result.value;
 *   // assetBalances: ровно YES и NO, ноль — явно
 * }
 * ```
 */
export interface AuthoritativeAccountState {
  /** Полное collateral-владение всего аккаунта по данным площадки, с деньгами под открытыми BUY (НЕ `available`) */
  readonly collateralBalance: Money;
  /** Текущие балансы ровно активов scope — по одной записи на актив, ноль явно */
  readonly assetBalances: readonly AuthoritativeAssetBalance[];
  /** Живые заявки всего аккаунта на площадке, кто бы их ни создал */
  readonly openOrders: readonly AuthoritativeOpenOrderState[];
  /** Ограниченный свежий хвост сделок на рынках scope со статусом площадки */
  readonly recentFills: readonly AuthoritativeFillState[];
}
