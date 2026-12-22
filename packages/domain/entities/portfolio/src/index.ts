/**
 * @polymarket/portfolio — Portfolio aggregate package
 *
 * @remarks
 * Предоставляет aggregate root Portfolio для системы предсказательных рынков.
 *
 * ### Архитектура:
 * - **Portfolio** — aggregate root: balance + positions
 * - **PortfolioId** — branded type для идентификатора
 * - **PortfolioErrors** — PortfolioValidationError, PortfolioOperationError
 * - **getTotalValue / getTotalUnrealizedPnL** — оценка стоимости (требуют внешних цен)
 * - **samePortfolioState** — canonical-равенство полного состояния агрегата
 *
 * @example
 * ```typescript
 * import {
 *   Portfolio,
 *   asPortfolioId,
 *   PortfolioValidationError,
 *   getTotalValue,
 * } from '@polymarket/portfolio';
 *
 * const result = Portfolio.create({
 *   id: asPortfolioId('portfolio-abc'),
 *   accountId,
 *   balance: Balance.withZeroReserved(Money.of(10000, 'USDC'), accountId, venueId),
 * });
 *
 * if (result.ok) {
 *   const portfolio = result.value;
 *   const reserveResult = portfolio.reserveForOrder(Money.of(3000, 'USDC'));
 * }
 * ```
 *
 * @packageDocumentation
 */

// Aggregate
export { Portfolio } from './Portfolio.js';
export type {
  AdoptInstrumentQuantityParams,
  ApplyFillParams,
  BeyondBaselineProof,
  PortfolioParams,
  RevertFillParams,
} from './Portfolio.js';

// Authoritative-граница
export {
  EMPTY_PORTFOLIO_BASELINE,
  fillPrecedesBaseline,
  findBaselineDifference,
  samePortfolioBaseline,
  type InstrumentBaseline,
  type PortfolioBaseline,
  type PortfolioBaselineDifference,
} from './portfolioBaseline.js';

// Сравнение состояния (для сверки и no-op детекции)
export { samePortfolioState } from './portfolioState.js';

// Value Objects
export { type PortfolioId, parsePortfolioId, asPortfolioId } from './value-objects/index.js';

// Errors (re-export из @polymarket/errors/portfolio)
export { PortfolioValidationError, PortfolioOperationError } from '@polymarket/errors/portfolio';

// Valuation
export {
  getTotalValue,
  getTotalUnrealizedPnL,
  getTotalAttributedUnrealizedPnL,
  type PriceProvider,
} from './services/PortfolioValuationService.js';
