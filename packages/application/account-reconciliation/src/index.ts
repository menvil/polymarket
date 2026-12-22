/**
 * `@polymarket/account-reconciliation` — authoritative-сверка торгового аккаунта.
 *
 * @remarks
 * Сравнивает локальный `AccountHotState` с фактами площадки и при
 * расхождении корректирует локальное состояние через ТУ ЖЕ canonical-шину:
 *
 * ```text
 * coordinator.request(venueId, accountId, trigger, scope)
 *         ↓  single-flight на аккаунт, coalescing, объединение scope
 * AccountReconciler                 один проход:
 *   captureAccountSnapshot          ДО первого await
 *   IAccountVenueStateSource        getAccountState(scope)
 *   matchAccountState               → ordersToLookUp
 *   getOrderState × N               только ordersToLookUp
 *   accumulateEvidence              необъяснённые разницы: этот проход + прошлые
 *   planAccountCorrection           NO_OP / CORRECTION / DEFERRED
 *         ↓ CORRECTION
 * TRADING_ACCOUNT_RECONCILED → IEventBus.publishConfirmed
 *         ↓
 * AccountStateProjector             единственный писатель, CAS + одна мутация
 *         ↓
 * AccountHotState
 *         ↓
 * координатор: свежий проверочный проход → health (READY только verified)
 * ```
 *
 * Прямых мутаций `AccountHotState`, третьей шины и отдельного reconciliation
 * bus нет: сверка видит состояние только через read-only view.
 *
 * ### Что входит
 *
 * - {@link AccountReconciler} — один проход целевой сверки через
 *   {@link IAccountVenueStateSource};
 * - {@link AccountReconciliationCoordinator} — per-account single-flight с
 *   coalescing и объединением scope, свежий проход при конфликте версий,
 *   ограниченные проверочные проходы после коррекции, health
 *   (`INITIALIZING` / `READY` / `DEGRADED` / `UNHEALTHY`);
 * - {@link matchAccountState} — чистая диагностика: локальный снимок против
 *   одного прохода площадки, класс каждого расхождения;
 * - {@link planAccountCorrection} — чистый план: что из найденного matcher-ом
 *   безопасно применить одной мутацией (payload `TRADING_ACCOUNT_RECONCILED`)
 *   и что отложить с причиной;
 * - {@link observeDiscrepancies} / {@link accumulateEvidence} — чистые правила
 *   подтверждения необъяснённой разницы несколькими независимыми проходами;
 * - типизированные ошибки с `failureCode`.
 *
 * ### Transitional — DELETE AFTER MIGRATION
 *
 * {@link TransitionalAccountReconciler} и {@link IAccountReconciliationSource}
 * — прежняя сверка через готовый локальный снимок источника. Сохранены вместе
 * с тестами до runtime checkpoint целевого пути. Координатор работает с
 * одним reconciler-ом, который выбирает composition root; fallback между
 * путями нет. Single-flight координатора — внутри одного экземпляра, поэтому
 * composition root обязан держать ОДИН координатор на аккаунт: второй
 * координатор того же аккаунта сверял бы его параллельно с первым.
 *
 * ### Чего нет
 *
 * Адаптера Polymarket, HTTP, таймеров и каденций, startup wiring,
 * персистентного health. Пакет от инфраструктуры не зависит.
 *
 * @packageDocumentation
 *
 * @example
 * ```typescript
 * const reconciler = AccountReconciler.create({
 *   source,                       // IAccountVenueStateSource
 *   eventBus,
 *   accountState: projector.state(),
 *   corrections: projector,       // исходы коррекций самого проектора
 *   metadata,
 *   collateralDecimals: 6,        // pUSD: on-chain decimals() = 6
 *   clock,                        // интервал между наблюдениями, момент границы
 * });
 * const coordinator = AccountReconciliationCoordinator.create({
 *   reconciler,
 *   accountState: projector.state(),  // актуальность версии перед READY
 *   clock,
 * });
 *
 * await coordinator.request(venueId, accountId, 'STARTUP', { marketIds: [market], assets: [up, down] });
 * coordinator.health().get(venueId, accountId).status; // → 'READY' | 'DEGRADED' | …
 * ```
 */
export type { IAccountReconciliationSource } from './IAccountReconciliationSource.js';
export type { IAccountVenueStateSource } from './IAccountVenueStateSource.js';
export type {
  AccountVenueStateScope,
  AuthoritativeAccountState,
  AuthoritativeAssetBalance,
  AuthoritativeFillMetadata,
  AuthoritativeFillState,
  AuthoritativeOpenOrderState,
  AuthoritativeOpenOrderStatus,
  AuthoritativeOrderState,
  AuthoritativeOrderStatus,
  AuthoritativeOutcomeAssetId,
  ScopeAssetMarket,
} from './AuthoritativeAccountState.js';
export {
  AccountReconciler,
  EMPTY_RECONCILIATION_SCOPE,
  type AccountReconcilerDependencies,
} from './AccountReconciler.js';
export {
  TransitionalAccountReconciler,
  type TransitionalAccountReconcilerDependencies,
} from './TransitionalAccountReconciler.js';
export type {
  AccountReconciliationCorrectionPass,
  AccountReconciliationDeferredPass,
  AccountReconciliationNoOpPass,
  AccountReconciliationOutcome,
  AccountReconciliationPass,
  AccountReconciliationPassResult,
  AccountReconciliationRequestFailure,
  AccountReconciliationRequestResult,
  AccountReconciliationSnapshotPass,
} from './reconciliationPass.js';
export {
  AccountReconciliationCoordinator,
  DEFAULT_MAX_CONSECUTIVE_VERSION_CONFLICTS,
  DEFAULT_MAX_VERIFICATION_PASSES,
  type AccountReconciliationCoordinatorOptions,
} from './AccountReconciliationCoordinator.js';
export type {
  AccountReconciliationHealth,
  AccountReconciliationHealthFailure,
  AccountReconciliationHealthStatus,
  AccountReconciliationHealthView,
  AccountReconciliationIncompleteReason,
} from './health.js';
export type { AccountReconciliationTrigger } from './trigger.js';
export type { UnresolvedFill } from './unresolvedFills.js';
export {
  matchAccountState,
  type AccountStateMatchInput,
  type AccountStateMatchResult,
} from './matchAccountState.js';
export type {
  AccountFillExplanation,
  AccountFillMismatchKind,
  AccountMismatch,
  AccountMismatchClass,
  AccountOrderFactField,
  AccountOrderMismatchKind,
  AccountStateComparison,
  AssetQuantityMismatch,
  AssetReservedMismatch,
  CollateralReservedMismatch,
  CollateralTotalMismatch,
  ExpectedAssetSplit,
  ExpectedCollateralSplit,
  FillMismatch,
  OrderMismatch,
  ReserveEvidence,
} from './accountStateComparison.js';
export {
  planAccountCorrection,
  type AccountCorrectionPlanInput,
  type AccountCorrectionPlanResult,
} from './planAccountCorrection.js';
export {
  accumulateEvidence,
  authoritativeBoundary,
  DEFAULT_PERSISTENT_DISCREPANCY_POLICY,
  isDiscrepancyConfirmed,
  isUnexplained,
  NO_DISCREPANCY_EVIDENCE,
  observeDiscrepancies,
  type DiscrepancyCandidate,
  type DiscrepancyEvidence,
  type DiscrepancyEvidenceEntry,
  type DiscrepancyObservation,
  type DiscrepancyPersistence,
  type PersistenceBlocker,
  type PersistentDiscrepancyPolicy,
  type UnexplainedMismatch,
  type VenueObservationWindow,
} from './persistentDiscrepancy.js';
export type {
  AccountCorrection,
  AccountCorrectionDeferral,
  AccountCorrectionDeferralReason,
  AccountCorrectionPlan,
} from './accountCorrectionPlan.js';
export {
  AccountStateMatchError,
  type AccountStateMatchErrorReason,
} from './errors.js';
export {
  AccountReconciliationCorrectionNotAppliedError,
  AccountReconciliationPublishError,
  AccountReconciliationSourceError,
  AccountReconciliationUnresolvedOrderError,
  AccountReconciliationValidationError,
  type AccountReconciliationError,
  type AccountReconciliationFailure,
  type AccountReconciliationFailureCode,
  type AccountReconciliationSourceOperation,
  type AccountVenueStateSourceOperation,
  type AccountReconciliationValidationReason,
} from './errors.js';
/**
 * Конфликт версий определён в `@polymarket/account-state` (CAS проверяет
 * состояние) и реэкспортируется, чтобы потребитель сверки мог распознать его
 * по классу, не завися от пакета состояния напрямую.
 */
export { AccountReconciliationVersionConflictError } from '@polymarket/account-state';
/**
 * Снимок аккаунта определён в `@polymarket/account-state` (неизменяемость его
 * записей — свойство состояния) и реэкспортируется рядом с matcher-ом, чьим
 * входом он является.
 */
export { captureAccountSnapshot, type AccountStateSnapshot } from '@polymarket/account-state';
