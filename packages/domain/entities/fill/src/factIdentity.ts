/**
 * Сравнение исполнений: `Fill` целиком неизменяем, поэтому меняться ему нечем.
 *
 * @remarks
 * В отличие от заявки, у исполнения нет «изменяемой части»: `Fill` — это
 * зафиксированный факт сделки, и ВСЕ его поля входят в идентичность. Отсюда
 * всего два случая по одному `FillId`:
 *
 * ```text
 * тот же факт      то же исполнение, полученное повторно
 * другой факт      ДРУГОЕ исполнение под чужим идентификатором
 * ```
 *
 * Третьего («законное обновление») быть не может: цена, размер или сторона
 * исполнения не «уточняются». Что делать с каждым исходом — решает
 * потребитель: приватное состояние считает первый дубликатом доставки, а
 * второй конфликтом, но само это решение здесь не зашито.
 *
 * ### Почему это живёт в домене
 *
 * «Что делает два `Fill` одним фактом исполнения» — знание об исполнении, а
 * не о конкретном потребителе. Сверка с площадкой, приватное состояние и
 * восстановление после разрыва задают один и тот же вопрос, и три
 * независимых ответа на него разошлись бы.
 *
 * ### Почему не `JSON.stringify` и не сравнение по ссылке
 *
 * `Fill` пересобирается на каждом входе (из WS-наблюдения, из REST-сверки,
 * из архива), поэтому по ссылке равными два экземпляра одного факта не
 * бывают. `JSON.stringify` же зависит от внутреннего представления `Decimal`
 * внутри `OutcomePrice`/`Quantity`/`Fee` и от порядка полей `AssetId` — то
 * есть даёт и ложные расхождения, и ложные совпадения.
 */
import { AssetIdHelpers, accountIdEquals, accountIdToString, assetIdToString } from '@polymarket/ids';
import type { FieldDifference } from '@polymarket/errors';
import type { Fill } from './Fill.js';
import { SideService } from '@polymarket/value-objects';

/** Поле факта исполнения, по которому нашлось расхождение. */
export type FillFactField =
  | 'id'
  | 'orderId'
  | 'accountId'
  | 'venueId'
  | 'marketId'
  | 'tokenId'
  | 'settlementAssetId'
  | 'price'
  | 'size'
  | 'side'
  | 'timestamp'
  | 'fee';

/**
 * Первое найденное расхождение факта исполнения.
 *
 * @remarks
 * Общая форма `FieldDifference` — та же, что у идентичности заявки и у
 * структуры рынка. Почему пара значений называется нейтрально и кто называет
 * роли, объяснено там же.
 */
export type FillFactDifference = FieldDifference<FillFactField>;

/** Как сравнивается и записывается одно поле факта. */
interface FillFactRule {
  /** Canonical-равенство поля */
  readonly same: (left: Fill, right: Fill) => boolean;
  /** Точная каноническая строка поля: равна у равных значений и только у них */
  readonly key: (fill: Fill) => string;
  /** Как показать поле человеку; по умолчанию — `key` */
  readonly shown?: (fill: Fill) => string;
}

/**
 * Правила всех полей факта — единственный их перечень.
 *
 * @remarks
 * По нему работают и сравнение двух исполнений, и канонический ключ одного:
 * второй список полей рядом рано или поздно разошёлся бы с первым. Полноту
 * проверяет компилятор — тип требует правило для каждого `FillFactField`.
 *
 * Порядок — от самых дешёвых сравнений (строковые идентификаторы) к более
 * дорогим (`Decimal` внутри value objects): подавляющее большинство расхождений
 * ловится первыми же.
 */
const FILL_FACT_RULES: { readonly [Field in FillFactField]: FillFactRule } = {
  id: { same: (left, right) => left.id === right.id, key: (fill) => fill.id },
  orderId: { same: (left, right) => left.orderId === right.orderId, key: (fill) => fill.orderId },
  // accountId — объект, а не строка: сравнивается canonical-равенством.
  accountId: {
    same: (left, right) => accountIdEquals(left.accountId, right.accountId),
    key: (fill) => accountIdToString(fill.accountId),
  },
  venueId: { same: (left, right) => left.venueId === right.venueId, key: (fill) => fill.venueId },
  marketId: { same: (left, right) => left.marketId === right.marketId, key: (fill) => fill.marketId },
  tokenId: {
    same: (left, right) => AssetIdHelpers.equals(left.tokenId, right.tokenId),
    key: (fill) => assetIdToString(fill.tokenId),
  },
  settlementAssetId: {
    same: (left, right) => AssetIdHelpers.equals(left.settlementAssetId, right.settlementAssetId),
    key: (fill) => assetIdToString(fill.settlementAssetId),
  },
  side: { same: (left, right) => SideService.equals(left.side, right.side), key: (fill) => fill.side },
  price: { same: (left, right) => left.price.equals(right.price), key: (fill) => fill.price.value().toString() },
  size: { same: (left, right) => left.size.equals(right.size), key: (fill) => fill.size.value().toString() },
  // Timestamp — целые миллисекунды, поэтому ISO записывает его без потерь.
  timestamp: { same: (left, right) => left.timestamp.equals(right.timestamp), key: (fill) => fill.timestamp.toISO() },
  // Fee.equals сравнивает и актив комиссии, и её величину — комиссия «та же
  // сумма, но в другом активе» фактом того же исполнения не является.
  fee: {
    same: (left, right) => left.fee.equals(right.fee),
    key: (fill) => `${fill.fee.quantity.amount().value().toString()} ${assetIdToString(fill.fee.asset)}`,
    shown: (fill) => fill.fee.toString(),
  },
};

/** Поля факта в порядке проверки. */
const FILL_FACT_FIELDS = Object.keys(FILL_FACT_RULES) as readonly FillFactField[];

/**
 * Ищет расхождение неизменяемого факта двух исполнений.
 *
 * @param left - Первое исполнение
 * @param right - Второе исполнение
 * @returns Первое расхождение либо `undefined`, если факты идентичны
 *
 * @remarks
 * Поля, их порядок и равенства — в {@link FILL_FACT_RULES}.
 *
 * @example
 * ```typescript
 * const difference = findFillFactDifference(stored, incoming);
 * if (difference !== undefined) {
 *   logger.warn(`fill ${stored.id} differs on ${difference.field}`);
 * }
 * ```
 */
export function findFillFactDifference(
  left: Fill,
  right: Fill,
): FillFactDifference | undefined {
  for (const field of FILL_FACT_FIELDS) {
    const rule = FILL_FACT_RULES[field];
    if (rule.same(left, right)) continue;
    const shown = rule.shown ?? rule.key;
    return { field, left: shown(left), right: shown(right) };
  }
  return undefined;
}

/**
 * Канонический ключ факта исполнения.
 *
 * @param fill - Исполнение
 * @returns Строка, равная у исполнений с одним фактом и разная, если
 *   `findFillFactDifference` находит расхождение
 *
 * @remarks
 * Для тех, кто хранит факт не ради самого исполнения, а чтобы узнать «это всё
 * ещё он же»: например, сверка сравнивает ответы площадки между проходами.
 * Собственный перечень полей ей не нужен — и забыть в нём `orderId` или актив
 * комиссии негде.
 *
 * Перед каждой частью стоит её длина: идентификаторы площадки — произвольные
 * строки, и разделитель внутри одного из них склеил бы два разных факта в один.
 *
 * @example
 * ```typescript
 * fillFactKey(first) === fillFactKey(second); // то же, что sameFillFact(first, second)
 * ```
 */
export function fillFactKey(fill: Fill): string {
  return FILL_FACT_FIELDS.map((field) => {
    const part = FILL_FACT_RULES[field].key(fill);
    return `${part.length}:${part}`;
  }).join('');
}

/**
 * Исполнения описывают один и тот же факт сделки.
 *
 * @param a - Первое исполнение
 * @param b - Второе исполнение
 * @returns `true`, если совпали ВСЕ поля обоих `Fill`
 *
 * @remarks
 * Тот же `FillId` с тем же фактом означает повторно полученное исполнение;
 * тот же `FillId` с другим фактом — другое исполнение под чужим
 * идентификатором. Реакцию выбирает потребитель.
 *
 * @example
 * ```typescript
 * if (sameFillFact(stored, incoming)) return; // уже знаем этот факт
 * ```
 */
export function sameFillFact(a: Fill, b: Fill): boolean {
  return findFillFactDifference(a, b) === undefined;
}
