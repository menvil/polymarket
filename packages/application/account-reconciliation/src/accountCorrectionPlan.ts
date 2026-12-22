/**
 * План коррекции аккаунта — что из найденного matcher-ом можно безопасно
 * применить одной мутацией и что откладывается.
 *
 * @remarks
 * ```text
 * matchAccountState     ЧТО расходится и насколько это подтверждено
 * planAccountCorrection ЧТО из этого безопасно применить и КАК (доменными
 *                       операциями), а что отложить и почему
 * AccountStateProjector ПРИМЕНЯЕТ план под CAS одной мутацией
 * ```
 *
 * Классификацию план не повторяет: класс каждого расхождения — решение
 * matcher-а. План добавляет только то, чего matcher не решает, —
 * взаимозависимость изменений и проверку кандидата против фактов площадки.
 *
 * Сам план ничего не меняет и не публикует: `correction` — готовый payload
 * `TRADING_ACCOUNT_RECONCILED`, который публикует вызывающий.
 */
import type { TradingAccountReconciledEvent } from '@polymarket/application-events';
import type { AccountId, VenueId } from '@polymarket/ids';
import type { AccountMismatch, AccountStateComparison } from './accountStateComparison.js';
import type { UnexplainedMismatch } from './persistentDiscrepancy.js';

/**
 * Почему расхождение не исправлено этим планом.
 *
 * @remarks
 * ```text
 * NOT_CONFIRMED                 matcher классифицировал расхождение не как
 *                               CONFIRMED (IN_FLIGHT, NEEDS_*, CONFLICT,
 *                               UNDETERMINED) — план его не трогает
 * COLLATERAL_NOT_CONFIRMED      экономике исполнений нужен подтверждённый
 *                               полный collateral, а он не подтверждён
 * ASSET_NOT_CONFIRMED           актив исполнения вне scope или его количество
 *                               не подтверждено
 * ORDER_CONFLICT                исполнение относится к заявке, идентичность
 *                               которой matcher назвал конфликтной
 *                               (IDENTITY_CONFLICT): такую заявку план не
 *                               меняет, а её цене не верит
 * ORDER_STATE_UNKNOWN           исполнение относится к локально живой заявке,
 *                               состояние которой площадка не сообщила
 * FIFO_NOT_PROVABLE             пропущенное исполнение раньше уже применённых
 *                               операций того же инструмента: FIFO-лоты и
 *                               realized PnL после него без повтора истории
 *                               не доказать; либо учёт зависит от
 *                               неизвестного порядка сделок одного момента
 *                               (лоты разной цены или комиссии, закрытие и
 *                               новое открытие позиции, слишком много сделок
 *                               момента для перебора)
 * REVERT_NOT_PROVABLE           после исполнения позицию меняли — состояние
 *                               до него не доказать: по тому же активу
 *                               позже применялось живое исполнение
 *                               (appliedVersion записей) либо повтор
 *                               Portfolio.revertFill не совпал; или порядок
 *                               применения откатываемых исполнений неизвестен
 * DOMAIN_REJECTED               доменная операция отказала (нехватка лотов,
 *                               продажа без позиции, пыль, …)
 * CANDIDATE_DIVERGES            кандидат не совпал с фактами площадки — так
 *                               ловится и повторное применение экономики
 * ORDER_PROGRESS_UNEXPLAINED    исполненная часть заявки на площадке не
 *                               объясняется подтверждёнными исполнениями
 * RESERVE_NOT_CONFIRMED         живой заявке нужен резерв, а резерв её
 *                               стороны не подтверждён
 * ASSET_OUT_OF_SCOPE            SELL на активе вне scope — его токенный учёт
 *                               этим проходом не проверен: внешняя такая
 *                               заявка не импортируется, прогресс локальной
 *                               не меняется
 * ORDER_TRANSITION_UNSUPPORTED  переход заявки потребовал бы неизвестного
 *                               локального атрибута (причины REJECTED)
 * DEPENDS_ON_DEFERRED           исправление зависит от отложенного изменения
 * AWAITING_CONFIRMATION         необъяснённая разница текущей величины: одного
 *                               прохода мало, независимых наблюдений пока
 *                               меньше, чем требует политика
 * FILL_PRECEDES_BASELINE        исполнение не позже величины, которую сверка
 *                               уже приняла у площадки, и независимого факта,
 *                               что в неё оно не вошло, нет: эффект может быть
 *                               уже учтён — не применяется, не откатывается и
 *                               обработанным не считается
 * FILL_IN_FLIGHT                необъяснённая разница рядом с нефинальной
 *                               сделкой (в том числе локальной, которой
 *                               площадка в проходе не показала): баланс ещё
 *                               изменится, повторение ничего не доказывает
 * ASSET_MARKET_NOT_QUERIED      сделки рынка этого актива не запрошены
 *                               (`AccountVenueStateScope.assetMarkets`): разница
 *                               может быть обычной сделкой, а не неизвестной
 * FILL_CONFLICT                 необъяснённая разница рядом с противоречием
 *                               фактов или финальности исполнения
 * ```
 *
 * Необъяснённая разница получает и причины заявок с резервами
 * (`ORDER_*`, `RESERVE_NOT_CONFIRMED`, `ASSET_OUT_OF_SCOPE`), если именно они
 * не дают ей подтвердиться повторением.
 */
export type AccountCorrectionDeferralReason =
  | 'NOT_CONFIRMED'
  | 'COLLATERAL_NOT_CONFIRMED'
  | 'ASSET_NOT_CONFIRMED'
  | 'ORDER_CONFLICT'
  | 'ORDER_STATE_UNKNOWN'
  | 'FIFO_NOT_PROVABLE'
  | 'REVERT_NOT_PROVABLE'
  | 'DOMAIN_REJECTED'
  | 'CANDIDATE_DIVERGES'
  | 'ORDER_PROGRESS_UNEXPLAINED'
  | 'RESERVE_NOT_CONFIRMED'
  | 'ASSET_OUT_OF_SCOPE'
  | 'ORDER_TRANSITION_UNSUPPORTED'
  | 'DEPENDS_ON_DEFERRED'
  | 'AWAITING_CONFIRMATION'
  | 'FILL_PRECEDES_BASELINE'
  | 'FILL_IN_FLIGHT'
  | 'ASSET_MARKET_NOT_QUERIED'
  | 'FILL_CONFLICT';

/**
 * Отложенное расхождение и причина.
 *
 * @remarks
 * Каждое расхождение сравнения попадает в план ровно один раз: либо
 * исправлено коррекцией, либо отложено здесь.
 */
export interface AccountCorrectionDeferral {
  /** Расхождение из `AccountStateComparison.mismatches` (тот же объект) */
  readonly mismatch: AccountMismatch;
  /** Почему не исправлено */
  readonly reason: AccountCorrectionDeferralReason;
  /** Пояснение для диагностики (на английском, как и логи) */
  readonly detail: string;
}

/**
 * Коррекция к публикации — payload `TRADING_ACCOUNT_RECONCILED`.
 *
 * @remarks
 * Ровно тот тип, который принимает проектор: план не заводит собственного
 * DSL операций. Портфель — локальный портфель после доменных операций,
 * заявки и исполнения — только изменившиеся.
 */
export type AccountCorrection = TradingAccountReconciledEvent['payload'];

/** Общая часть плана. */
interface AccountCorrectionPlanBase {
  /** Площадка аккаунта */
  readonly venueId: VenueId;
  /** Аккаунт */
  readonly accountId: AccountId;
  /** Версия локального снимка — CAS коррекции */
  readonly expectedAccountVersion: number;
  /** Результат matcher-а, на котором построен план */
  readonly comparison: AccountStateComparison;
  /** Расхождения, которые этот план не исправляет, с причинами */
  readonly deferred: readonly AccountCorrectionDeferral[];
}

/**
 * Итог планирования.
 *
 * @remarks
 * ```text
 * NO_OP       расхождений нет — публиковать нечего, состояние согласовано
 * CORRECTION  есть безопасные изменения: correction — payload события;
 *             deferred — то, что осталось на следующие проходы
 * DEFERRED    расхождения есть, но безопасно применить нечего
 * ```
 *
 * @example
 * ```typescript
 * const plan = planAccountCorrection(input);
 * if (plan.ok && plan.value.kind === 'CORRECTION') {
 *   await eventBus.publishConfirmed({
 *     type: 'TRADING_ACCOUNT_RECONCILED',
 *     payload: plan.value.correction,
 *     metadata: metadata.nextRoot(),
 *   });
 * }
 * ```
 */
export type AccountCorrectionPlan =
  | (AccountCorrectionPlanBase & { readonly kind: 'NO_OP' })
  | (AccountCorrectionPlanBase & {
      readonly kind: 'CORRECTION';
      readonly correction: AccountCorrection;
      /**
       * Величины, принятые у площадки без объяснения исполнениями.
       *
       * @remarks
       * Подтверждены несколькими независимыми проходами. Происхождение
       * изменения неизвестно: сделкой, доходом или депозитом его никто не
       * называл. Пусто — коррекция целиком состоит из известных фактов.
       */
      readonly adopted: readonly UnexplainedMismatch[];
    })
  | (AccountCorrectionPlanBase & { readonly kind: 'DEFERRED' });
