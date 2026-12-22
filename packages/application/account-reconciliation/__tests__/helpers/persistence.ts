/**
 * Свидетельства повторных проходов для чистых тестов.
 *
 * @remarks
 * Собираются НАСТОЯЩИМИ функциями пакета — `matchAccountState` →
 * `observeDiscrepancies` → `accumulateEvidence`, — а не руками: свидетельство,
 * нарисованное тестом, доказывало бы, что план верит нарисованному.
 */
import type { Timestamp } from '@polymarket/timestamp';
import {
  accumulateEvidence,
  DEFAULT_PERSISTENT_DISCREPANCY_POLICY,
  matchAccountState,
  NO_DISCREPANCY_EVIDENCE,
  observeDiscrepancies,
  type AccountCorrectionPlanInput,
  type AccountStateMatchInput,
  type DiscrepancyEvidence,
  type DiscrepancyObservation,
  type PersistentDiscrepancyPolicy,
} from '../../src/index.js';
import { must, ts } from './matcherFixtures.js';

/** Начало времени чистых тестов — позже всех сделок фикстур. */
export const OBSERVED_FROM = 1_700_001_000_000;

/** Момент `seconds` секунд после {@link OBSERVED_FROM}. */
export const at = (seconds: number): Timestamp => ts(OBSERVED_FROM + seconds * 1000);

/** Что проход по этому входу свидетельствует. */
export function observe(input: AccountStateMatchInput): DiscrepancyObservation {
  return observeDiscrepancies(input, must(matchAccountState(input)));
}

/**
 * Свидетельства после прохода, занявшего ровно секунду.
 *
 * @param previous - Свидетельства до прохода
 * @param input - Вход прохода
 * @param startsAt - Секунда начала чтения площадки
 * @param policy - Политика
 * @returns Новые свидетельства
 */
export function pass(
  previous: DiscrepancyEvidence,
  input: AccountStateMatchInput,
  startsAt: number,
  policy: PersistentDiscrepancyPolicy = DEFAULT_PERSISTENT_DISCREPANCY_POLICY,
): DiscrepancyEvidence {
  return accumulateEvidence(previous, observe(input), { startedAt: at(startsAt), completedAt: at(startsAt + 1) }, policy);
}

/**
 * Вход плана, подтверждённый двумя независимыми проходами.
 *
 * @param input - Вход matcher-а
 * @param observedAt - Момент границы, секунды от {@link OBSERVED_FROM}
 * @returns Вход плана с зрелыми свидетельствами
 */
export function confirmed(input: AccountStateMatchInput, observedAt = 121): AccountCorrectionPlanInput {
  const evidence = pass(pass(NO_DISCREPANCY_EVIDENCE, input, 0), input, 120);
  return { ...input, persistence: { evidence, policy: DEFAULT_PERSISTENT_DISCREPANCY_POLICY, observedAt: at(observedAt) } };
}
