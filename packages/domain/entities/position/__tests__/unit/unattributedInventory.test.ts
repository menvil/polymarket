/**
 * Инвентарь неизвестного происхождения: принятие количества площадки и всё,
 * что с позицией происходит ПОСЛЕ него.
 *
 * @remarks
 * Проверяется одно правило с разных сторон: позиция может не знать, откуда
 * токены и сколько они стоили, но не имеет права это скрыть. Поэтому у
 * каждого «неизвестно» есть проверка, что оно не превратилось в ноль.
 */
import { describe, expect, it } from '@jest/globals';
import { FeeService, OutcomePrice, OutcomePriceService, QuantityService, type Quantity } from '@polymarket/value-objects';
import { TimestampService, type Timestamp } from '@polymarket/timestamp';
import { AssetIdHelpers, asInstrumentId, asPositionId, parseAccountId } from '@polymarket/ids';
import { Position, type CloseResult, type PositionParams } from '../../src/Position.js';
import { PositionLot } from '../../src/core/PositionLot.js';
import { computeMixedClose } from '../../src/algorithms/lot-closing.js';
import { samePositionState } from '../../src/positionState.js';

/** Разворачивает `Result` фикстуры: отказ здесь — дефект самого теста. */
function must<T>(result: { ok: boolean; value?: T; error?: unknown }): T {
  if (!result.ok) throw new Error(`fixture failed: ${String(result.error)}`);
  return result.value as T;
}

const T0 = 1_700_000_000_000;
const at = (seconds: number): Timestamp => must(TimestampService.create(T0 + seconds * 1000));
const qty = (value: number | string): Quantity => must(QuantityService.create(value));
const price = (value: number | string): OutcomePrice => must(OutcomePriceService.create(value));

/** Лот `quantity @ entryPrice`, купленный на `seconds` секунде. */
const lot = (quantity: number, entryPrice: number, seconds: number, fee?: number): PositionLot =>
  PositionLot.create({
    quantity: qty(quantity),
    entryPrice: price(entryPrice),
    timestamp: at(seconds),
    ...(fee === undefined ? {} : { fee: must(FeeService.create(AssetIdHelpers.USDC, fee)) }),
  });

/** Позиция LONG, открытая на нулевой секунде. */
const position = (overrides: Partial<PositionParams> = {}): Position =>
  must(
    Position.create({
      id: asPositionId('position-1')!,
      accountId: parseAccountId('venue:POLYMARKET:account-1')!,
      instrumentId: asInstrumentId('instrument-up')!,
      asset: AssetIdHelpers.USDC,
      side: 'LONG',
      openedAt: at(0),
      lots: [lot(8, 0.5, 0)],
      ...overrides,
    }),
  );

/** Лоты в виде «количество @ цена». */
const lots = (target: Position): string[] =>
  target.lots.map((item) => `${item.quantity.value().toString()} @ ${item.entryPrice.value().toString()}`);

/** Количества: всего = известное + неизвестное. */
const split = (target: Position): [string, string, string] => [
  target.quantity.value().toString(),
  target.attributedQuantity.value().toString(),
  target.unattributedQuantity.value().toString(),
];

/** Закрывает часть позиции по FIFO. */
const sell = (target: Position, quantity: number, closePrice: number, seconds: number): CloseResult =>
  must(target.close(qty(quantity), price(closePrice), 'FIFO', at(seconds)));

describe('Position: инвентарь неизвестного происхождения', () => {
  describe('создание', () => {
    it('позиция из одного неизвестного инвентаря открыта, но её себестоимость неизвестна', () => {
      const unknown = position({ lots: [], unattributed: { quantity: qty(10), observedAt: at(0) } });

      expect(split(unknown)).toEqual(['10', '0', '10']);
      expect(unknown.isOpen()).toBe(true);
      expect(unknown.isClosed()).toBe(false);
      expect(unknown.getStatus()).toBe('OPEN');
      expect(unknown.costBasisStatus).toBe('UNKNOWN');
      expect(unknown.averageEntryPrice).toBeUndefined();
      expect(unknown.attributedAverageEntryPrice).toBeUndefined();
    });

    it('нулевой неизвестный инвентарь — это его отсутствие, а не запись', () => {
      const result = Position.create({ ...position(), unattributed: { quantity: qty(0), observedAt: at(0) } });
      expect(result.ok).toBe(false);
    });

    it('наблюдение раньше открытия позиции описывает не её', () => {
      const result = Position.create({ ...position({ openedAt: at(5), lots: [lot(8, 0.5, 5)] }), unattributed: { quantity: qty(1), observedAt: at(4) } });
      expect(result.ok).toBe(false);
    });

    it('openedQuantity покрывает и неизвестную часть', () => {
      const params = { ...position(), unattributed: { quantity: qty(2), observedAt: at(1) } };
      expect(Position.create({ ...params, openedQuantity: qty(9) }).ok).toBe(false);
      expect(Position.create({ ...params, openedQuantity: qty(10) }).ok).toBe(true);
    });
  });

  describe('adoptQuantity()', () => {
    it('рост: известные лоты целы, разница — неизвестного происхождения, цена не выдумана', () => {
      const adopted = must(position().adoptQuantity(qty(10), at(5)));

      expect(split(adopted)).toEqual(['10', '8', '2']);
      expect(lots(adopted)).toEqual(['8 @ 0.5']);
      expect(adopted.costBasisStatus).toBe('PARTIAL');
      expect(adopted.averageEntryPrice).toBeUndefined();
      expect(adopted.attributedAverageEntryPrice?.value().toString()).toBe('0.5');
      expect(adopted.openedQuantity.value().toString()).toBe('10');
      // Ничего не закрывалось — PnL прошлых закрытий по-прежнему полон.
      expect(adopted.realizedPnLComplete).toBe(true);
    });

    it('уменьшение: какие токены ушли — неизвестно, поэтому лоты НЕ срезаются ни с головы, ни с хвоста', () => {
      const before = position({ lots: [lot(4, 0.2, 0), lot(6, 0.8, 1)] });
      const adopted = must(before.adoptQuantity(qty(7), at(5)));

      expect(split(adopted)).toEqual(['7', '0', '7']);
      expect(adopted.costBasisStatus).toBe('UNKNOWN');
      expect(adopted.realizedPnLComplete).toBe(false);
    });

    it('рост уже неизвестного: добавляется к нему же, граница сдвигается к новому наблюдению', () => {
      const grown = must(must(position().adoptQuantity(qty(10), at(5))).adoptQuantity(qty(13), at(9)));

      expect(split(grown)).toEqual(['13', '8', '5']);
      expect(grown.unattributed?.observedAt.equals(at(9))).toBe(true);
    });

    it('уменьшение смешанного: неизвестно, ушли известные или неизвестные', () => {
      const shrunk = must(must(position().adoptQuantity(qty(10), at(5))).adoptQuantity(qty(9), at(9)));

      expect(split(shrunk)).toEqual(['9', '0', '9']);
      expect(shrunk.realizedPnLComplete).toBe(false);
    });

    it('ноль закрывает позицию: лотов нет, PnL прошлого не стёрт и не дополнен', () => {
      const traded = sell(position(), 3, 0.6, 1).position; // +0.3
      const gone = must(traded.adoptQuantity(qty(0), at(5)));

      expect(gone.isClosed()).toBe(true);
      expect(gone.lots).toHaveLength(0);
      expect(gone.unattributed).toBeUndefined();
      expect(gone.realizedPnL.value().toString()).toBe('0.3');
      expect(gone.realizedPnLComplete).toBe(false);
      expect(gone.getTotalPnL(price(0.6))).toBeUndefined();
    });

    it('то же количество — та же позиция', () => {
      const before = position();
      expect(must(before.adoptQuantity(qty(8), at(5)))).toBe(before);
    });

    it('updatedAt — время последней СДЕЛКИ — не меняется: на нём держится доказательство FIFO', () => {
      const traded = sell(position(), 3, 0.6, 1).position;
      expect(must(traded.adoptQuantity(qty(9), at(5))).updatedAt.equals(at(1))).toBe(true);
    });

    it('наблюдение раньше последней сделки её состояния не описывает', () => {
      const traded = sell(position(), 3, 0.6, 7).position;
      expect(traded.adoptQuantity(qty(9), at(5)).ok).toBe(false);
      // Старше прошлого принятия — тоже: updatedAt его не помнит.
      const adopted = must(position().adoptQuantity(qty(12), at(30)));
      expect(adopted.adoptQuantity(qty(11), at(20)).ok).toBe(false);
      expect(adopted.adoptQuantity(qty(11), at(30)).ok).toBe(true);
    });
  });

  describe('покупка после принятия', () => {
    it('создаёт настоящий лот с ценой и комиссией, неизвестное остаётся неизвестным', () => {
      const adopted = must(position().adoptQuantity(qty(10), at(5)));
      const bought = must(adopted.addLots([lot(5, 0.7, 6, 0.01)], at(6)));

      expect(split(bought)).toEqual(['15', '13', '2']);
      expect(lots(bought)).toEqual(['8 @ 0.5', '5 @ 0.7']);
      expect(bought.lots[1]?.fee?.equals(must(FeeService.create(AssetIdHelpers.USDC, 0.01)))).toBe(true);
      expect(bought.costBasisStatus).toBe('PARTIAL');
      expect(bought.averageEntryPrice).toBeUndefined();
    });
  });

  describe('продажа после принятия', () => {
    it('из полностью неизвестного: количество точно, PnL неизвестен — не ноль', () => {
      const unknown = position({ lots: [], unattributed: { quantity: qty(10), observedAt: at(0) } });
      const closed = sell(unknown, 4, 0.9, 5);

      expect(split(closed.position)).toEqual(['6', '0', '6']);
      expect(closed.realizedPnL).toBeUndefined();
      expect(closed.closedLots).toHaveLength(0);
      expect(closed.position.realizedPnLComplete).toBe(false);
      expect(closed.position.realizedPnL.isZero()).toBe(true); // доказуемая часть, и она помечена неполной
    });

    it('из смешанного: что продано первым — неизвестно, остаток теряет известную себестоимость', () => {
      const mixed = must(position().adoptQuantity(qty(10), at(5)));
      const closed = sell(mixed, 3, 0.6, 6);

      expect(split(closed.position)).toEqual(['7', '0', '7']);
      expect(closed.realizedPnL).toBeUndefined();
      expect(closed.position.costBasisStatus).toBe('UNKNOWN');
      // Граница неизвестного — прежнее наблюдение: продажа о происхождении ничего не сообщила.
      expect(closed.position.unattributed?.observedAt.equals(at(5))).toBe(true);
    });

    it('весь старый пул распродан: PnL его лотов доказуем, но PnL операции — нет', () => {
      const mixed = must(position().adoptQuantity(qty(10), at(5)));
      const closed = sell(mixed, 10, 0.6, 6);

      expect(closed.position.isClosed()).toBe(true);
      expect(closed.realizedPnL).toBeUndefined();
      expect(closed.position.realizedPnL.value().toString()).toBe('0.8'); // 8 × 0.1
      expect(closed.position.realizedPnLComplete).toBe(false);
      expect(closed.closedLots).toHaveLength(1);
    });

    it('покупка ПОСЛЕ наблюдения заведомо новее: пул распродан — себестоимость остатка снова известна', () => {
      const mixed = must(position().adoptQuantity(qty(10), at(5)));
      const bought = must(mixed.addLots([lot(5, 0.7, 6)], at(6)));
      const closed = sell(bought, 12, 0.8, 7);

      expect(lots(closed.position)).toEqual(['3 @ 0.7']);
      expect(closed.position.costBasisStatus).toBe('COMPLETE');
      expect(closed.position.averageEntryPrice?.value().toString()).toBe('0.7');
      // 8 × 0.3 + 2 × 0.1; ещё 2 проданных токена — неизвестной стоимости.
      expect(closed.position.realizedPnL.value().toString()).toBe('2.6');
      expect(closed.position.realizedPnLComplete).toBe(false);
      // Следующая продажа уже точна сама по себе, а накопленный итог неполон навсегда.
      const next = sell(closed.position, 1, 0.9, 8);
      expect(next.realizedPnL?.value().toString()).toBe('0.2');
      expect(next.position.realizedPnLComplete).toBe(false);
    });

    it('частичная продажа пула новые лоты не трогает', () => {
      const mixed = must(position().adoptQuantity(qty(10), at(5)));
      const bought = must(mixed.addLots([lot(5, 0.7, 6)], at(6)));
      const closed = sell(bought, 4, 0.8, 7);

      expect(split(closed.position)).toEqual(['11', '5', '6']);
      expect(lots(closed.position)).toEqual(['5 @ 0.7']);
    });

    it('лот РОВНО в момент наблюдения остаётся в пуле: раньше он или позже — неизвестно', () => {
      const mixed = must(position().adoptQuantity(qty(10), at(5)));
      const bought = must(mixed.addLots([lot(5, 0.7, 5)], at(5)));

      expect(split(sell(bought, 1, 0.8, 7).position)).toEqual(['14', '0', '14']);
    });

    it('LIFO: сначала новые лоты, PnL точен, пока не дошли до пула', () => {
      const mixed = must(position().adoptQuantity(qty(10), at(5)));
      const bought = must(mixed.addLots([lot(5, 0.7, 6)], at(6)));

      const newest = must(bought.close(qty(5), price(0.8), 'LIFO', at(7)));
      expect(newest.realizedPnL?.value().toString()).toBe('0.5');
      expect(split(newest.position)).toEqual(['10', '8', '2']);
      expect(newest.position.realizedPnLComplete).toBe(true);

      const deeper = must(bought.close(qty(6), price(0.8), 'LIFO', at(7)));
      expect(deeper.realizedPnL).toBeUndefined();
      expect(deeper.position.realizedPnL.value().toString()).toBe('0.5');
      expect(split(deeper.position)).toEqual(['9', '0', '9']);
    });

    it('больше, чем есть, не продаётся: предел — известное вместе с неизвестным', () => {
      const mixed = must(position().adoptQuantity(qty(10), at(5)));
      expect(mixed.close(qty(11), price(0.6), 'FIFO', at(6)).ok).toBe(false);
      expect(mixed.close(qty(10), price(0.6), 'FIFO', at(6)).ok).toBe(true);
      expect(mixed.close(qty(0), price(0.6), 'FIFO', at(6)).ok).toBe(false);
    });

    it('SHORT: знак доказуемого PnL обратный', () => {
      const closed = must(
        computeMixedClose({
          lots: [lot(8, 0.5, 0)],
          unattributed: { quantity: qty(2), observedAt: at(5) },
          side: 'SHORT',
          closeQuantity: qty(10),
          closePrice: price(0.6),
          strategy: 'FIFO',
        }),
      );
      expect(closed.provenRealizedPnL.toString()).toBe('-0.8');
      expect(closed.pnlUnknown).toBe(true);
      expect(closed.remainingUnattributed.isZero()).toBe(true);
    });
  });

  describe('неизвестная себестоимость не становится нулём', () => {
    const mixed = (): Position => must(position().adoptQuantity(qty(10), at(5)));

    it('unrealized и total PnL — undefined, известная часть доступна отдельно', () => {
      expect(mixed().getUnrealizedPnL(price(0.6))).toBeUndefined();
      expect(mixed().getTotalPnL(price(0.6))).toBeUndefined();
      expect(mixed().getAttributedUnrealizedPnL(price(0.6)).value().toString()).toBe('0.8');
    });

    it('JSON: null вместо цены и явные признаки неполноты', () => {
      const json = must(mixed().adoptQuantity(qty(7), at(9))).toJSON();
      expect(json).toMatchObject({
        quantity: '7',
        attributedQuantity: '0',
        unattributedQuantity: '7',
        unattributedObservedAt: at(9).toNumber(),
        averageEntryPrice: null,
        costBasisStatus: 'UNKNOWN',
        realizedPnLComplete: false,
      });
    });

    it('toString называет цену неизвестной', () => {
      expect(mixed().toString()).toContain('@ unknown');
      expect(position().toString()).toContain('@ 0.5');
    });

    it('у обычной и закрытой обычной позиции всё известно, как раньше', () => {
      const closed = sell(position(), 8, 0.6, 1);
      expect(closed.realizedPnL?.value().toString()).toBe('0.8');
      expect(closed.position.costBasisStatus).toBe('COMPLETE');
      expect(closed.position.realizedPnLComplete).toBe(true);
      expect(closed.position.averageEntryPrice).toBe(OutcomePrice.MIN);
      expect(closed.position.getTotalPnL(price(0.6))?.value().toString()).toBe('0.8');
    });
  });

  describe('samePositionState()', () => {
    it('10 лотами и 10 без происхождения — разные состояния', () => {
      const known = position({ lots: [lot(10, 0.5, 0)] });
      const unknown = position({ lots: [], unattributed: { quantity: qty(10), observedAt: at(0) } });
      expect(samePositionState(known, unknown)).toBe(false);
    });

    it('различает количество, момент наблюдения и полноту PnL', () => {
      const base = { unattributed: { quantity: qty(2), observedAt: at(5) }, openedQuantity: qty(20) };
      expect(samePositionState(position(base), position(base))).toBe(true);
      expect(samePositionState(position(base), position({ ...base, unattributed: { quantity: qty(3), observedAt: at(5) } }))).toBe(false);
      expect(samePositionState(position(base), position({ ...base, unattributed: { quantity: qty(2), observedAt: at(6) } }))).toBe(false);
      expect(samePositionState(position(base), position({ ...base, realizedPnLComplete: false }))).toBe(false);
    });
  });
});
