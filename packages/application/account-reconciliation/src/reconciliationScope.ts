/**
 * Операции над scope прохода: копия, объединение, покрытие рынками.
 *
 * @remarks
 * Общие для координатора и reconciler-а: поле, забытое в одной из копий, молча
 * исчезало бы по дороге к площадке.
 */
import { assetIdToString } from '@polymarket/ids';
import type { AccountVenueStateScope, ScopeAssetMarket } from './AuthoritativeAccountState.js';

/**
 * Неизменяемая копия scope.
 *
 * @param scope - Scope, переданный вызывающим
 * @returns Замороженная копия: вызывающий не может поменять scope, пока запрос
 *   ждёт очереди или идёт проход
 *
 * @example
 * ```typescript
 * const requested = freezeScope(scope);
 * ```
 */
export function freezeScope(scope: AccountVenueStateScope): AccountVenueStateScope {
  return Object.freeze({
    marketIds: Object.freeze([...scope.marketIds]),
    assets: Object.freeze([...scope.assets]),
    ...(scope.assetMarkets === undefined
      ? {}
      : { assetMarkets: Object.freeze(scope.assetMarkets.map(({ asset, marketId }) => Object.freeze({ asset, marketId }))) }),
  });
}

/**
 * Объединяет scope запросов, которые обслужит один проход.
 *
 * @param scopes - Scope каждого ожидающего запроса
 * @returns Замороженный scope: каждый рынок, актив и связь ровно один раз, в
 *   порядке первого появления
 *
 * @remarks
 * Ключи — те же, что у matcher-а: `String(marketId)` и `assetIdToString`.
 * Повтор в scope matcher отвергает (`INVALID_SCOPE`), поэтому объединение
 * обязано их убирать. Две РАЗНЫЕ связи одного актива сохраняются обе: это
 * противоречие запросов, и решать его молча нельзя — matcher его отвергнет.
 *
 * @example
 * ```typescript
 * mergeScopes(waiters.map((waiter) => waiter.scope));
 * ```
 */
export function mergeScopes(scopes: readonly AccountVenueStateScope[]): AccountVenueStateScope {
  const marketIds = new Map<string, AccountVenueStateScope['marketIds'][number]>();
  const assets = new Map<string, AccountVenueStateScope['assets'][number]>();
  const links = new Map<string, Map<string, ScopeAssetMarket>>();
  for (const scope of scopes) {
    for (const marketId of scope.marketIds) {
      if (!marketIds.has(String(marketId))) marketIds.set(String(marketId), marketId);
    }
    for (const asset of scope.assets) {
      const key = assetIdToString(asset);
      if (!assets.has(key)) assets.set(key, asset);
    }
    for (const link of scope.assetMarkets ?? []) {
      const key = assetIdToString(link.asset);
      const known = links.get(key) ?? new Map<string, ScopeAssetMarket>();
      if (!known.has(String(link.marketId))) known.set(String(link.marketId), link);
      links.set(key, known);
    }
  }
  const assetMarkets = [...links.values()].flatMap((known) => [...known.values()]);
  return freezeScope({
    marketIds: [...marketIds.values()],
    assets: [...assets.values()],
    ...(assetMarkets.length === 0 ? {} : { assetMarkets }),
  });
}

/**
 * Активы scope, сделки рынка которых этим проходом не запрошены.
 *
 * @param scope - Scope прохода
 * @returns Строки активов без известного рынка либо с рынком не из `marketIds`,
 *   по возрастанию
 *
 * @remarks
 * Рынок, которого вызывающий не назвал, приравнен к не запрошенному: выдать
 * отсутствие сделок за их отсутствие на площадке — ровно та ошибка, от которой
 * защищает связь.
 *
 * @example
 * ```typescript
 * unqueriedAssets({ marketIds: [], assets: [up] }); // → [assetIdToString(up)]
 * ```
 */
export function unqueriedAssets(scope: AccountVenueStateScope): readonly string[] {
  const queried = new Set(scope.marketIds.map(String));
  const covered = new Set(
    (scope.assetMarkets ?? []).filter(({ marketId }) => queried.has(String(marketId))).map(({ asset }) => assetIdToString(asset)),
  );
  return scope.assets.map(assetIdToString).filter((key) => !covered.has(key)).sort();
}
