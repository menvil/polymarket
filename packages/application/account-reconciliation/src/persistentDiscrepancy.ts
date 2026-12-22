/**
 * Подтверждение устойчивого необъяснённого расхождения несколькими проходами.
 *
 * @remarks
 * Matcher видит один проход и о разнице без объяснения честно говорит
 * `NEEDS_FRESH_PASS`: её мог создать неатомарный набор запросов. Но если
 * НЕСКОЛЬКО независимых проходов подряд показывают одну и ту же разницу при
 * неизменном локальном состоянии, объяснять её гонкой больше нечем — депозит,
 * вывод, redeem, merge или перевод уже состоялись, и локальное количество
 * неверно.
 *
 * Модуль отвечает на один вопрос: достаточно ли свидетельств. Что с ними
 * делать, решает план; где хранить между проходами — `AccountReconciler`.
 *
 * ```text
 * observeDiscrepancies    что этот проход свидетельствует (или почему ничего)
 * accumulateEvidence      прошлые свидетельства + этот проход → новые
 * isDiscrepancyConfirmed  хватает ли их по политике
 * authoritativeBoundary   исполненное до какого момента могло войти в принятое
 * ```
 *
 * Все функции чистые и синхронные: часов и хранилища здесь нет, время и прошлые
 * свидетельства приходят аргументами.
 *
 * ### Что повторением НЕ подтверждается
 *
 * Подтвердить можно только «сколько у аккаунта сейчас» и только когда рядом нет
 * ничего, что само способно объяснить разницу:
 *
 * ```text
 * сделка в полёте                       баланс ещё изменится
 * локальная сделка, которой площадка    она учтена у нас, а отражена ли в
 *   не показала                         балансе площадки — неизвестно
 * конфликт факта или финальности        противоречие не лечится повторением
 * заявка без ответа / спорная заявка    её исполнение могло дать эту разницу
 * резерв не подтверждён                 не видно, помещаются ли обязательства
 * позиция вне scope                     её сделки в этом проходе не видны
 * рынок актива не запрошен              то же: сделки могли быть, их не спросили
 * ```
 *
 * Любая из этих причин не «откладывает» счётчик, а обнуляет его: проход,
 * который не мог свидетельствовать, рвёт последовательность.
 *
 * @example
 * ```typescript
 * const observation = observeDiscrepancies(input, comparison);
 * const evidence = accumulateEvidence(previous, observation, window, policy);
 * ```
 */
import { fillFactKey, type Fill } from '@polymarket/fill';
import { assetIdToInstrumentId, assetIdToString, accountIdToString } from '@polymarket/ids';
import { fillPrecedesBaseline } from '@polymarket/portfolio';
import { TimestampService, type Timestamp } from '@polymarket/timestamp';
import type { AccountCorrectionDeferralReason } from './accountCorrectionPlan.js';
import type {
  AccountMismatch,
  AccountStateComparison,
  AssetQuantityMismatch,
  CollateralTotalMismatch,
} from './accountStateComparison.js';
import type { AuthoritativeOrderState } from './AuthoritativeAccountState.js';
import type { AccountStateMatchInput } from './matchAccountState.js';
import { unqueriedAssets } from './reconciliationScope.js';

/**
 * Сколько независимых наблюдений и через какой интервал подтверждают расхождение.
 *
 * @remarks
 * Интервал — от конца чтения прошлого засчитанного наблюдения до начала чтения
 * следующего: два запроса подряд видят один и тот же момент площадки и второго
 * свидетельства не дают.
 */
export interface PersistentDiscrepancyPolicy {
  /** Сколько наблюдений подряд нужно; не меньше двух */
  readonly minObservations: number;
  /** Минимальный интервал между засчитанными наблюдениями, мс; больше нуля */
  readonly minIntervalMs: number;
  /**
   * Насколько часы площадки могут спешить относительно наших, мс; не меньше нуля.
   *
   * @remarks
   * Время сделки ставит площадка, время чтения — мы. На этот допуск граница
   * принятой величины отодвигается вперёд ({@link authoritativeBoundary}).
   */
  readonly maxClockSkewMs: number;
}

/**
 * Политика по умолчанию: два наблюдения не чаще раза в минуту.
 *
 * @remarks
 * ### Почему два
 *
 * Одно наблюдение неотличимо от гонки запросов. Второе, независимое, её
 * исключает: чтобы ошибиться, площадка должна дважды с интервалом показать
 * одно и то же неверное число при неизменных заявках и сделках. Третье
 * добавляет только задержку.
 *
 * ### Почему минута
 *
 * Интервал обязан быть длиннее окна, в котором исполненная сделка ещё не видна
 * в балансе (MATCHED → MINED, см. `docs/guides/polymarket-clob-balance-semantics.md`).
 * Тогда сделка, которая была в полёте при первом наблюдении, ко второму либо
 * отразится (число изменится — отсчёт заново), либо останется нефинальной в
 * `recentFills` (не засчитывается).
 *
 * ### Почему допуск часов — пять секунд
 *
 * Столько же рантайм прощает рыночным данным «из будущего» (`maxFutureSkewMs`).
 * Часы, которые синхронизируются по NTP, расходятся на доли секунды, а
 * округление времени сделки до секунды вниз ошибается в безопасную сторону —
 * сделка кажется старше. Больший допуск безопаснее, но дороже: столько времени
 * после коррекции новые сделки идут не живым путём, а через сверку.
 *
 * Ни окно площадки, ни расхождение часов не измерены: это консервативные
 * начальные значения, а не результат замера. Runtime задаёт свои через
 * `AccountReconcilerDependencies.persistence`.
 */
export const DEFAULT_PERSISTENT_DISCREPANCY_POLICY: PersistentDiscrepancyPolicy = Object.freeze({
  minObservations: 2,
  minIntervalMs: 60_000,
  maxClockSkewMs: 5_000,
});

/**
 * Проверяет политику.
 *
 * @param policy - Политика
 * @returns Замороженная копия политики
 * @throws {RangeError} Если наблюдений меньше двух или интервал не положительный —
 *   такая политика подтверждала бы расхождение одним проходом; если допуск
 *   часов отрицательный — граница легла бы раньше самого наблюдения
 *
 * @example
 * ```typescript
 * const policy = checkedPersistencePolicy({ minObservations: 3, minIntervalMs: 30_000, maxClockSkewMs: 5_000 });
 * ```
 */
export function checkedPersistencePolicy(policy: PersistentDiscrepancyPolicy): PersistentDiscrepancyPolicy {
  if (!Number.isInteger(policy.minObservations) || policy.minObservations < 2) {
    throw new RangeError(`minObservations must be an integer of at least 2, got ${String(policy.minObservations)}`);
  }
  if (!Number.isInteger(policy.minIntervalMs) || policy.minIntervalMs < 1) {
    throw new RangeError(`minIntervalMs must be a positive integer, got ${String(policy.minIntervalMs)}`);
  }
  if (!Number.isInteger(policy.maxClockSkewMs) || policy.maxClockSkewMs < 0) {
    throw new RangeError(`maxClockSkewMs must be a non-negative integer, got ${String(policy.maxClockSkewMs)}`);
  }
  return Object.freeze({
    minObservations: policy.minObservations,
    minIntervalMs: policy.minIntervalMs,
    maxClockSkewMs: policy.maxClockSkewMs,
  });
}

/** Когда читалось состояние площадки. */
export interface VenueObservationWindow {
  /** Перед запросом состояния */
  readonly startedAt: Timestamp;
  /** Сразу после ответа: позже этого момента ничего в ответ войти не могло */
  readonly completedAt: Timestamp;
}

/**
 * Необъяснённая разница текущей величины — единственное, что подтверждается повторением.
 *
 * @remarks
 * Класс и отсутствие объяснения — часть типа: иначе проверка `isUnexplained`
 * при `false` исключала бы и объяснённые разницы тех же величин.
 */
export type UnexplainedMismatch = (CollateralTotalMismatch | AssetQuantityMismatch) & {
  readonly classification: 'NEEDS_FRESH_PASS';
  readonly explainedBy?: undefined;
};

/** Необъяснённое расхождение и его идентичность. */
export interface DiscrepancyCandidate {
  /** Расхождение из `AccountStateComparison.mismatches` (тот же объект) */
  readonly mismatch: UnexplainedMismatch;
  /** Каноническая идентичность: другое расхождение или другие условия — другая строка */
  readonly identity: string;
}

/** Почему этот проход ничего не свидетельствует. */
export interface PersistenceBlocker {
  /** Причина отсрочки, которую получит расхождение */
  readonly reason: AccountCorrectionDeferralReason;
  /** Пояснение на английском, как и логи */
  readonly detail: string;
}

/** Что проход свидетельствует об устойчивых расхождениях. */
export interface DiscrepancyObservation {
  /** Необъяснённые расхождения; пусто — их нет */
  readonly candidates: readonly DiscrepancyCandidate[];
  /** Есть причина, по которой повторение ничего не доказывает */
  readonly blocker?: PersistenceBlocker;
}

/** Накопленные наблюдения одного расхождения. */
export interface DiscrepancyEvidenceEntry {
  /** Засчитанные независимые наблюдения подряд */
  readonly observations: number;
  /** Конец чтения первого наблюдения */
  readonly firstObservedAt: Timestamp;
  /** Конец чтения последнего ЗАСЧИТАННОГО наблюдения */
  readonly lastCountedAt: Timestamp;
}

/** Свидетельства аккаунта: идентичность расхождения → наблюдения. */
export type DiscrepancyEvidence = ReadonlyMap<string, DiscrepancyEvidenceEntry>;

/**
 * Свидетельства, с которыми план вправе принять необъяснённую величину.
 *
 * @remarks
 * План сам пересчитывает идентичность каждого расхождения и принимает
 * свидетельство только по точному совпадению: чужое или устаревшее ничего не
 * подтверждает.
 */
export interface DiscrepancyPersistence {
  /** Свидетельства, ВКЛЮЧАЯ проход, по которому строится план */
  readonly evidence: DiscrepancyEvidence;
  /** Политика подтверждения */
  readonly policy: PersistentDiscrepancyPolicy;
  /** Конец чтения площадки этого прохода — от него отсчитывается граница */
  readonly completedAt: Timestamp;
}

/** Свидетельств нет. */
export const NO_DISCREPANCY_EVIDENCE: DiscrepancyEvidence = new Map<string, DiscrepancyEvidenceEntry>();

/**
 * Необъяснённое ли это расхождение текущей величины.
 *
 * @param mismatch - Расхождение
 * @returns `true` для полного collateral и количества актива без объяснения
 *
 * @remarks
 * `NEEDS_FRESH_PASS` бывает и у резервов, и у заявок, но там он означает другое
 * — «решение зависит от ответа другого момента», — и повторением не лечится.
 *
 * @example
 * ```typescript
 * comparison.mismatches.filter(isUnexplained);
 * ```
 */
export function isUnexplained(mismatch: AccountMismatch): mismatch is UnexplainedMismatch {
  return (
    (mismatch.subject === 'COLLATERAL_TOTAL' || mismatch.subject === 'ASSET_QUANTITY') &&
    mismatch.classification === 'NEEDS_FRESH_PASS' &&
    mismatch.explainedBy === undefined
  );
}

/**
 * Что этот проход свидетельствует об устойчивых расхождениях.
 *
 * @param input - Вход matcher-а этого прохода
 * @param comparison - Результат `matchAccountState` по этому же входу
 * @returns Необъяснённые расхождения с идентичностью и причина, если они не
 *   засчитываются
 * @throws Не бросает
 *
 * @remarks
 * ### Идентичность
 *
 * ```text
 * площадка, аккаунт, версия аккаунта, scope
 * факты прохода: заявки площадки и исполнения со статусами
 * вид расхождения, актив, локальная величина, величина площадки
 * ```
 *
 * Величины — точные десятичные строки value objects; списки отсортированы,
 * поэтому порядок массивов входа значения не имеет. Факты берутся ВСЕ, а не
 * только «относящиеся»: деньги затрагивает любая заявка и любая сделка, а
 * лишний сброс безопаснее пропущенного.
 *
 * @example
 * ```typescript
 * const { candidates, blocker } = observeDiscrepancies(input, comparison);
 * ```
 */
export function observeDiscrepancies(
  input: AccountStateMatchInput,
  comparison: AccountStateComparison,
): DiscrepancyObservation {
  const conditions = passConditions(input);
  const candidates = comparison.mismatches.filter(isUnexplained).map((mismatch) => ({
    mismatch,
    identity: canonicalKey([
      ...conditions,
      mismatch.subject,
      mismatch.subject === 'ASSET_QUANTITY' ? assetIdToString(mismatch.asset) : mismatch.expected.currency(),
      mismatch.observed.value().toString(),
      mismatch.expected.value().toString(),
    ]),
  }));
  if (candidates.length === 0) return { candidates };
  const blocker = findBlocker(input, comparison, candidates);
  return blocker === undefined ? { candidates } : { candidates, blocker };
}

/**
 * Добавляет проход к свидетельствам.
 *
 * @param previous - Свидетельства прошлых проходов аккаунта
 * @param observation - Что свидетельствует этот проход
 * @param window - Когда читалась площадка
 * @param policy - Политика подтверждения
 * @returns Новые свидетельства: только расхождения ЭТОГО прохода
 * @throws Не бросает
 *
 * @remarks
 * ```text
 * та же идентичность, интервал выдержан      +1
 * та же идентичность, слишком рано           счётчик прежний
 * другая идентичность или новое расхождение  1
 * расхождения больше нет / проход заблокирован   свидетельства исчезают
 * ```
 *
 * Повторно поданный результат того же чтения счётчик не увеличивает: его
 * чтение началось раньше, чем закончилось засчитанное.
 *
 * @example
 * ```typescript
 * const evidence = accumulateEvidence(previous, observation, window, policy);
 * ```
 */
export function accumulateEvidence(
  previous: DiscrepancyEvidence,
  observation: DiscrepancyObservation,
  window: VenueObservationWindow,
  policy: PersistentDiscrepancyPolicy,
): DiscrepancyEvidence {
  if (observation.blocker !== undefined) return NO_DISCREPANCY_EVIDENCE;
  const next = new Map<string, DiscrepancyEvidenceEntry>();
  for (const { identity } of observation.candidates) {
    const known = previous.get(identity);
    if (known === undefined) {
      next.set(identity, { observations: 1, firstObservedAt: window.completedAt, lastCountedAt: window.completedAt });
      continue;
    }
    const elapsed = window.startedAt.toNumber() - known.lastCountedAt.toNumber();
    next.set(
      identity,
      elapsed < policy.minIntervalMs
        ? known
        : { ...known, observations: known.observations + 1, lastCountedAt: window.completedAt },
    );
  }
  return next;
}

/**
 * Подтверждено ли расхождение.
 *
 * @param evidence - Свидетельства, включая текущий проход
 * @param identity - Идентичность расхождения ТЕКУЩЕГО прохода
 * @param policy - Политика подтверждения
 * @returns `true`, если засчитанных наблюдений достаточно
 *
 * @example
 * ```typescript
 * isDiscrepancyConfirmed(evidence, candidate.identity, policy);
 * ```
 */
export function isDiscrepancyConfirmed(
  evidence: DiscrepancyEvidence,
  identity: string,
  policy: PersistentDiscrepancyPolicy,
): boolean {
  return (evidence.get(identity)?.observations ?? 0) >= policy.minObservations;
}

/**
 * Authoritative-граница: исполненное не позже неё могло войти в принятую величину.
 *
 * @param completedAt - Конец ПОДТВЕРЖДАЮЩЕГО чтения площадки, по нашим часам
 * @param policy - Политика подтверждения
 * @returns Конец чтения плюс допуск часов
 * @throws {RangeError} Если такого момента `Timestamp` не представляет (позже
 *   2286 года) — дефект часов или политики; граница раньше была бы опасной
 *
 * @remarks
 * Ошибиться границей можно в две стороны, и цена разная:
 *
 * ```text
 * граница раньше, чем надо    сделка, которая уже внутри величины, применится
 *                             второй раз: баланс неверен до следующей сверки
 * граница позже, чем надо     новую сделку живой путь отвергнет, и её разберёт
 *                             сверка: баланс верен, сделка доходит позже
 * ```
 *
 * Поэтому граница стоит с безопасной стороны — там, где в величину уже
 * заведомо ничего войти не могло. Число, одинаковое в двух наблюдениях, не
 * значит, что между ними ничего не исполнялось: покупка двух токенов и перевод
 * двух токенов наружу его не меняют.
 *
 * Время сделки ставит площадка (и округляет вниз до секунды), конец чтения —
 * наши часы; их расхождение покрывает `maxClockSkewMs`.
 *
 * @example
 * ```typescript
 * authoritativeBoundary(at(121), { ...policy, maxClockSkewMs: 5_000 }); // → at(126)
 * ```
 */
export function authoritativeBoundary(completedAt: Timestamp, policy: PersistentDiscrepancyPolicy): Timestamp {
  const boundary = TimestampService.addMs(completedAt, policy.maxClockSkewMs);
  if (!boundary.ok) throw new RangeError(`authoritative boundary is out of range: ${boundary.error.message}`);
  return boundary.value;
}

/**
 * Условия прохода — общая часть идентичности всех его расхождений.
 *
 * @param input - Вход matcher-а
 * @returns Канонические элементы идентичности
 */
function passConditions(input: AccountStateMatchInput): readonly string[] {
  const { local, venue, scope } = input;
  return [
    local.venueId,
    accountIdToString(local.accountId),
    String(local.version),
    canonicalSet(scope.marketIds.map(String)),
    canonicalSet(scope.assets.map(assetIdToString)),
    canonicalSet((scope.assetMarkets ?? []).map(({ asset, marketId }) => canonicalKey([assetIdToString(asset), String(marketId)]))),
    canonicalSet(venue.openOrders.map(orderFacts)),
    canonicalSet((input.resolvedOrders ?? []).map(orderFacts)),
    // Факты одного FillId меняться не должны, но у неразобранной сделки нет
    // локальной записи, с которой их сверил бы matcher. Ответы, которые о ней
    // расходятся, — не два наблюдения одного и того же.
    canonicalSet(venue.recentFills.map(({ fill, metadata }) => canonicalKey([fillFactKey(fill), metadata.tradeStatus]))),
  ];
}

/**
 * Однозначный ключ из упорядоченных частей.
 *
 * @param parts - Канонические строки
 * @returns Строка, по которой части восстанавливаются единственным образом
 *
 * @remarks
 * Длина перед каждой частью вместо разделителя: идентификаторы площадки —
 * произвольные строки, и разделитель, встретившийся внутри одного из них,
 * склеил бы два разных расхождения в одно.
 *
 * @example
 * ```typescript
 * canonicalKey(['ab', 'c']); // '2:ab1:c' — не равно canonicalKey(['a', 'bc'])
 * ```
 */
function canonicalKey(parts: readonly string[]): string {
  return parts.map((part) => `${part.length}:${part}`).join('');
}

/**
 * Ключ набора: порядок элементов входа значения не имеет.
 *
 * @param items - Канонические строки элементов
 * @returns Ключ отсортированного набора
 */
function canonicalSet(items: readonly string[]): string {
  return canonicalKey([...items].sort());
}

/**
 * Факты заявки площадки одной строкой.
 *
 * @param order - Состояние заявки
 * @returns Каноническая строка
 */
function orderFacts(order: AuthoritativeOrderState): string {
  return canonicalKey([
    String(order.orderId),
    assetIdToString(order.asset),
    order.side,
    order.price.value().toString(),
    order.size.value().toString(),
    order.filledSize.value().toString(),
    order.status,
    order.createdAt.toISO(),
  ]);
}

/**
 * Первая причина, по которой повторение этого прохода ничего не доказывает.
 *
 * @param input - Вход matcher-а
 * @param comparison - Результат сравнения
 * @param candidates - Необъяснённые расхождения прохода
 * @returns Причина либо `undefined`
 *
 * @remarks
 * Сначала конкретные факты (сделки, заявки), затем то, что из них следует
 * (резервы): причина, которую увидит оператор, должна называть источник, а не
 * следствие. Порядок `mismatches` канонический, поэтому ответ не зависит от
 * порядка входа.
 */
function findBlocker(
  input: AccountStateMatchInput,
  comparison: AccountStateComparison,
  candidates: readonly DiscrepancyCandidate[],
): PersistenceBlocker | undefined {
  // Сделка в полёте блокирует и тогда, когда расхождения по ней нет: локально
  // она учтена, а баланс площадки её ещё может не показывать.
  const inFlight = input.venue.recentFills
    .filter(({ metadata }) => metadata.tradeStatus !== 'CONFIRMED' && metadata.tradeStatus !== 'FAILED')
    .map(({ fill, metadata }) => `${String(fill.id)} is ${metadata.tradeStatus}`)
    .sort()[0];
  if (inFlight !== undefined) return { reason: 'FILL_IN_FLIGHT', detail: `fill ${inFlight}: the balance is still settling` };

  const unseen = unseenFill(input, candidates);
  if (unseen !== undefined) {
    return {
      reason: 'FILL_IN_FLIGHT',
      detail: `fill ${unseen} is applied locally but the venue did not report it: its effect on the balance is unknown`,
    };
  }

  // Терминальная заявка с несостоявшимся исполнением расхождением не является,
  // но её состояние площадка так и не доказала.
  const unresolved = comparison.ordersToLookUp.map(String).sort()[0];
  if (unresolved !== undefined) {
    return { reason: 'ORDER_STATE_UNKNOWN', detail: `the venue did not prove the state of order ${unresolved}` };
  }

  const ordered = [...comparison.mismatches].sort((left, right) => blockerRank(left) - blockerRank(right));
  for (const mismatch of ordered) {
    const reason = blockingReason(mismatch);
    if (reason !== undefined) {
      return { reason, detail: `${describeMismatch(mismatch)} is ${mismatch.classification}: repetition does not resolve it` };
    }
  }

  const unqueried = unqueriedAssets(input.scope).find((key) => concerns(candidates, key));
  if (unqueried !== undefined) {
    return {
      reason: 'ASSET_MARKET_NOT_QUERIED',
      detail: `trades of the market of ${unqueried} were not requested: one of them could explain the difference`,
    };
  }

  // Сделки актива вне scope в recentFills не попадают: разницу денег могла
  // дать одна из них, и тогда она объяснима, просто не этим проходом.
  if (candidates.some(({ mismatch }) => mismatch.subject === 'COLLATERAL_TOTAL')) {
    const covered = new Set(input.scope.assets.map((asset) => String(assetIdToInstrumentId(asset))));
    const uncovered = [
      ...[...input.local.portfolio.positions.keys()].map(String).filter((key) => !covered.has(key)),
      ...comparison.unverifiedAssets.map(assetIdToString),
    ].sort()[0];
    if (uncovered !== undefined) {
      return {
        reason: 'ASSET_OUT_OF_SCOPE',
        detail: `${uncovered} is outside scope: its fills could explain the collateral difference`,
      };
    }
  }
  return undefined;
}

/**
 * Могла ли сделка этого актива дать какую-то из разниц.
 *
 * @param candidates - Необъяснённые расхождения прохода
 * @param assetKey - Строка актива сделки
 * @returns `true`: деньги меняет сделка любого актива, количество — только своего
 */
function concerns(candidates: readonly DiscrepancyCandidate[], assetKey: string): boolean {
  return candidates.some(
    ({ mismatch }) => mismatch.subject === 'COLLATERAL_TOTAL' || assetIdToString(mismatch.asset) === assetKey,
  );
}

/**
 * Сделка без ответа площадки, которая могла дать какую-то из разниц.
 *
 * @param input - Вход matcher-а
 * @param candidates - Необъяснённые расхождения прохода
 * @returns `FillId` первой по строке такой сделки либо `undefined`
 */
function unseenFill(input: AccountStateMatchInput, candidates: readonly DiscrepancyCandidate[]): string | undefined {
  return unreportedFills(input)
    .filter((fill) => concerns(candidates, assetIdToString(fill.tokenId)))
    .map((fill) => String(fill.id))
    .sort()[0];
}

/**
 * Локально учтённые нефинальные сделки, о которых площадка в этом проходе молчит.
 *
 * @param input - Вход matcher-а
 * @returns Такие сделки в порядке снимка
 * @throws Не бросает
 *
 * @remarks
 * Чаще всего рынок такой сделки вне scope: `recentFills` ограничен рынками
 * scope, а деньги у аккаунта общие. Наш эффект уже в локальной величине, отражён
 * ли он у площадки — неизвестно, и принять её число значило бы стереть выручку,
 * которая ещё в пути. Финальную (`CONFIRMED`) площадка отразила — её здесь нет.
 *
 * Нет здесь и сделки, после которой количество её инструмента уже приняли у
 * площадки: принимают его, только когда рядом нет сделок в пути, то есть судьба
 * её тогда была решена. Запись при этом может остаться `APPLIED` навсегда —
 * откат `FAILED` за такой границей не применяется, — и иначе она держала бы
 * деньги аккаунта вечно, стоило рынку выйти из scope.
 *
 * @example
 * ```typescript
 * unreportedFills(input).map(({ id }) => id); // → сделки, судьба которых не видна
 * ```
 */
export function unreportedFills(input: AccountStateMatchInput): readonly Fill[] {
  const reported = new Set(input.venue.recentFills.map(({ fill }) => String(fill.id)));
  const { baseline } = input.local.portfolio;
  const replaced = (fill: Fill): boolean => {
    const instrumentId = assetIdToInstrumentId(fill.tokenId);
    return instrumentId !== undefined && fillPrecedesBaseline(baseline, instrumentId, fill.timestamp) === 'INSTRUMENT';
  };
  return input.local.fills
    .filter(({ status, fill }) => status === 'APPLIED' && !reported.has(String(fill.id)) && !replaced(fill))
    .map(({ fill }) => fill);
}

/** Порядок проверки: сделки и заявки — раньше выведенных из них резервов. */
function blockerRank(mismatch: AccountMismatch): number {
  switch (mismatch.subject) {
    case 'FILL':
      return 0;
    case 'ORDER':
      return 1;
    case 'COLLATERAL_TOTAL':
    case 'ASSET_QUANTITY':
      return 2;
    case 'COLLATERAL_RESERVED':
    case 'ASSET_RESERVED':
      return 3;
  }
}

/**
 * Причина, по которой расхождение мешает подтверждению.
 *
 * @param mismatch - Расхождение
 * @returns Причина; `undefined` — не мешает (подтверждено фактом площадки либо
 *   само необъяснённое)
 */
function blockingReason(mismatch: AccountMismatch): AccountCorrectionDeferralReason | undefined {
  if (mismatch.classification === 'CONFIRMED' || isUnexplained(mismatch)) return undefined;
  switch (mismatch.subject) {
    case 'ORDER':
      if (mismatch.classification === 'CONFLICT') return 'ORDER_CONFLICT';
      return mismatch.classification === 'NEEDS_ORDER_LOOKUP' ? 'ORDER_STATE_UNKNOWN' : 'ORDER_PROGRESS_UNEXPLAINED';
    case 'COLLATERAL_RESERVED':
    case 'ASSET_RESERVED':
      return 'RESERVE_NOT_CONFIRMED';
    case 'FILL':
    case 'COLLATERAL_TOTAL':
    case 'ASSET_QUANTITY':
      return mismatch.classification === 'IN_FLIGHT' ? 'FILL_IN_FLIGHT' : 'FILL_CONFLICT';
  }
}

/** Расхождение словами — для пояснения. */
function describeMismatch(mismatch: AccountMismatch): string {
  switch (mismatch.subject) {
    case 'ORDER':
      return `order ${String(mismatch.orderId)}`;
    case 'FILL':
      return `fill ${String(mismatch.fillId)}`;
    case 'ASSET_QUANTITY':
    case 'ASSET_RESERVED':
      return `${mismatch.subject} of ${assetIdToString(mismatch.asset)}`;
    default:
      return mismatch.subject;
  }
}
