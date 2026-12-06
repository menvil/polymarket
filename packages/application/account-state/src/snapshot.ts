/**
 * Согласованный снимок одного аккаунта для сравнения с площадкой.
 *
 * @remarks
 * `AccountRuntimeStateView` — ссылка на ЖИВОЕ состояние: пока сверка ждёт
 * ответа площадки, проектор продолжает принимать события, и
 * `view.version`, `view.portfolio`, `view.orders()` меняются. Запомнить
 * версию до запросов, а заявки и исполнения прочитать после — значит
 * сравнивать с площадкой состояние, которого никогда не было.
 *
 * Снимок фиксирует всё нужное ОДНИМ синхронным участком — между чтениями не
 * может вклиниться ни одно событие (JavaScript однопоточен, а проектор
 * меняет состояние только внутри обработчика шины).
 *
 * ### Почему копировать нужно только массивы
 *
 * ```text
 * Portfolio            immutable: каждая мутация заменяет его целиком
 * Order, Fill          immutable по построению
 * AccountOrderRecord,  не меняются на месте: commit() кладёт в Map НОВУЮ запись
 * AccountFillRecord
 * orders(), fills()    новый массив на каждый вызов — копируется ещё раз и
 *                      замораживается, чтобы снимок не зависел от этой детали
 * ```
 *
 * Поэтому снимок — несколько ссылок и два замороженных массива, без глубоких
 * копий и без нового слоя хранения.
 */
import type { AccountId, VenueId } from '@polymarket/ids';
import type { Portfolio } from '@polymarket/portfolio';
import type { Timestamp } from '@polymarket/timestamp';
import type { AccountFillRecord, AccountOrderRecord } from './records.js';
import type { AccountRuntimeStateView } from './views.js';

/**
 * Неизменяемый снимок аккаунта в момент фиксации.
 *
 * @remarks
 * Все поля описывают ОДНО состояние: то, что было после мутации с номером
 * `version`. Последующие события снимок не меняют.
 *
 * @example
 * ```typescript
 * const snapshot = captureAccountSnapshot(account);
 * snapshot.version;            // версия, на которой будет основана коррекция
 * snapshot.orders.length;      // заявки той же версии
 * ```
 */
export interface AccountStateSnapshot {
  /** Площадка аккаунта */
  readonly venueId: VenueId;
  /** Аккаунт */
  readonly accountId: AccountId;
  /** Версия аккаунта на момент снимка — база optimistic concurrency */
  readonly version: number;
  /** `metadata.createdAt` последней принятой мутации */
  readonly lastMutationAt: Timestamp;
  /** Портфель той же версии */
  readonly portfolio: Portfolio;
  /** Все заявки аккаунта той же версии */
  readonly orders: readonly AccountOrderRecord[];
  /**
   * Все исполнения аккаунта той же версии.
   *
   * @remarks
   * Порядок элементов смысла не несёт: потребитель, которому нужен порядок
   * применения (откат нескольких исполнений), берёт его из
   * {@link AccountFillRecord.appliedVersion}, а не из индекса.
   */
  readonly fills: readonly AccountFillRecord[];
}

/**
 * Синхронно фиксирует версию, портфель, заявки и исполнения аккаунта.
 *
 * @param account - Живое read-only представление аккаунта
 * @returns Замороженный снимок, не зависящий от последующих мутаций
 *
 * @remarks
 * Вызывать ДО запросов к площадке, в одном синхронном участке с решением
 * «сверяем этот аккаунт». Снимок не делает глубоких копий: всё, на что он
 * ссылается, неизменяемо (см. описание модуля).
 *
 * @example
 * ```typescript
 * const account = view.getAccount(venueId, accountId);
 * if (account === undefined) return Err(notInitialized);
 * const snapshot = captureAccountSnapshot(account);
 * const venue = await source.getAccountState(venueId, accountId, scope); // живое состояние может меняться
 * if (!venue.ok) return venue;
 * matchAccountState({ local: snapshot, venue: venue.value, scope, collateralDecimals: 6 });
 * ```
 */
export function captureAccountSnapshot(account: AccountRuntimeStateView): AccountStateSnapshot {
  return Object.freeze({
    venueId: account.venueId,
    accountId: account.accountId,
    version: account.version,
    lastMutationAt: account.lastMutationAt,
    portfolio: account.portfolio,
    orders: Object.freeze([...account.orders()]),
    fills: Object.freeze([...account.fills()]),
  });
}
