# Архитектура: Сбор и воспроизведение рыночных данных

## Проблема

Для бектестинга стратегий и отладки нужна возможность:

1. Записывать сырые WS-события Polymarket в реальном времени
2. Читать сохранённые снапшоты для воспроизведения в бектесте

## Решение

Три режима работы системы:

```
LIVE TRADING:   WS → Adapters → Handlers → Strategy   (без записи)
COLLECTION:     WS → [Recorder] → Adapters → Handlers  (запись + торговля)
BACKTEST:       Disk → SnapshotReader → Adapters → Handlers → MockExchangeClient
```

Один и тот же application layer (`BookUpdateHandler`, `ProcessFillUseCase`, `IStrategy`)
работает во всех трёх режимах без изменений.

## Компоненты

### `IMarketDataRecorder` (@polymarket/ports)

Порт для записи сырых данных. Определяет интерфейс, которому должна соответствовать
любая реализация рекордера.

```typescript
interface IMarketDataRecorder {
  registerMarket(meta: MarketMeta): void;
  recordEvent(tokenId: InstrumentId, rawEvent: unknown): void;  // синхронный, never throws
  finalizeMarket(marketId: MarketId, reason: 'EXPIRED' | 'SHUTDOWN'): Promise<void>;
  flush(): Promise<void>;
  close(): Promise<void>;
  isEnabled(): boolean;
}
```

**Ключевые гарантии:**

- `recordEvent` синхронный и никогда не бросает — не блокирует trading path
- Событие записывается ДО доменной обработки (сохраняется raw wire-формат)

### `DataRecorder` (@polymarket/data-collection)

Реализует `IMarketDataRecorder`. Хранит state в памяти, сбрасывает на диск периодически.

**Структура файлов:**

```
outputDir/
  2024-01-15/
    Will Bitcoin reach $100k?___0xabc123.jsonl
    Will Bitcoin reach $100k?___0xabc123.jsonl.gz  (после финализации)
```

**Формат записи:** NDJSON (один JSON-объект на строку):

```json
{"_t":1705312000000,"_type":"META","marketId":"0xabc","question":"..."}
{"_t":1705312001000,"_type":"EVENT","event":{...raw WS DTO...}}
```

**Конфигурация:**

```typescript
interface DataRecorderConfig {
  outputDir: string;
  bufferSize?: number;       // default 100 событий
  flushIntervalMs?: number;  // default 10_000 ms
  compression?: 'none' | 'gzip';  // default 'gzip' (DEFAULT_RECORDER_CONFIG)
}
```

### `MarketDataFeedAdapter` (hook)

Рекордер подключается как опциональная зависимость:

```typescript
const adapter = new MarketDataFeedAdapter(wsEmitter, bookHandler, logger, recorder);
```

Внутри обработчика snapshot:

```typescript
// Сначала пишем raw — до любой доменной обработки
this._recorder?.recordEvent(dto.asset_id, dto);
// Затем стандартная обработка
const bids = this._convertLevels(dto.bids);
await this._bookHandler.handleSnapshot(...);
```

### `SnapshotReader` (@polymarket/snapshot-readers)

Пакет для чтения сохранённых снапшотов:

- `JsonlSnapshotReader` — читает `.jsonl` файлы построчно (memory-efficient)
- `GzipJsonlSnapshotReader` — декомпрессирует во временный файл, делегирует `JsonlSnapshotReader`
- `SnapshotReaderFactory` — автоматически выбирает reader по расширению файла
- `SnapshotScanner` — сканирует директорию с фильтрацией по дате/marketId

```typescript
const scanner = new SnapshotScanner('/data/snapshots');
const result = await scanner.scan({
  fromDate: '2024-01-01',
  toDate:   '2024-01-31',
  marketId: '0xabc123',
});

const reader = SnapshotReaderFactory.create(result.files[0].filePath);
for await (const line of reader.readLines()) {
  const event = JSON.parse(line);
  // обработка...
}
await reader.close();
```

## Graceful Shutdown: алгоритм очистки

### Проблема

При Ctrl+C (SIGINT) незавершённые `.jsonl.part` файлы текущей сессии должны быть удалены
(неполные данные бесполезны для бектеста). Ранее `DataRecorder.close()` вызывал
`stream.destroy()` без ожидания закрытия файловых дескрипторов, после чего сразу
запускал `cleanup()`. Это создавало race condition: `unlink()` срабатывал до того,
как ОС полностью освобождала fd.

### Решение (аналог CexFileRotator)

`DataRecorder.close()` теперь использует тот же паттерн что и `CexFileRotator.close()`:

1. `stream.destroy()` + ожидание события `'close'` (или 5-секундный таймаут)
2. Только после закрытия всех fd → `cleanup()` (disk-scan + `unlink()`)

```typescript
// Ждём реального закрытия FD перед disk-scan
await Promise.all(writersSnapshot.map((writer) =>
  Promise.race([
    new Promise<void>((resolve) => {
      writer.stream!.once('close', () => resolve());
      writer.stream!.destroy();
    }),
    new Promise<void>((resolve) => setTimeout(resolve, 5_000)),
  ])
));
// Теперь safe: все FD освобождены, unlink() гарантированно работает
await this.cleanup();
```

`cleanup()` — тот же код, что и при startup: сканирует date-директории и удаляет
staging-файлы `.jsonl.part`. Готовые `.jsonl` и `.jsonl.gz` не затрагиваются (см.
раздел «Промежуточный `.part` и готовые имена»).

## Почему такое решение?

1. **Optional dependency**: рекордер необязателен — система работает без него.
   При добавлении рекордера не меняется ни одна строка бизнес-логики.

2. **Raw events**: записываем данные ДО преобразования в domain objects.
   Это позволяет воспроизводить оригинальный wire-формат и менять парсинг при бектесте.

3. **fire-and-forget**: `recordEvent` синхронный и никогда не бросает.
   Ошибки I/O буферизуются внутри рекордера — не прерывают trading path.

4. **Separation of concerns**: `data-collection` и `snapshot-readers` — разные пакеты.
   Запись не зависит от чтения, и наоборот.

## Дальнейшие шаги

- [ ] `packages/infrastructure/backtesting/` — `MockExchangeClient`, `BacktestEngine`
- [ ] `apps/collector/` — standalone сервис сбора данных (CollectorService)

## Промежуточный `.part` и готовые имена

Пишущийся файл датасета — `X.jsonl.part`. Готовое имя публикуется атомарно при
завершении: `rename` в `X.jsonl` (без сжатия) либо сжатие во временный файл и
`rename` в `X.jsonl.gz`. Готовые `.jsonl`/`.jsonl.gz` и остатки прежних версий
cleanup не трогает. Что именно сканируется:

- **PM** (`DataRecorder.cleanup()`, при старте и в `close()`): только каталог
  источника `{date}/{sourceSubDir}` (по умолчанию `{date}/polymarket`), а без
  `sourceSubDir` — сама date-директория. Другие подкаталоги не сканируются, и
  `.part`, оставшийся в них, переживёт cleanup;
- **CEX** (`CexWindowRecorder.cleanup()`, при старте): каталоги бирж
  `{date}/{exchange}`, и только свои файлы — полное имя партиции этой биржи
  `{exchange}_{symbol}_{marketType}_{orderbook|trades}_{дата ET}_{окно}_ET[±HHMM].jsonl.part`.
  `CexWindowRecorder.close()` каталоги не сканирует: он удаляет `.part` лишь своих
  открытых в памяти окон.

Два исключения, на которые нельзя закладываться как на «чужое не трогается»:

- PM-cleanup удаляет **любой** файл с суффиксом `.jsonl.part` в сканируемом
  каталоге, в том числе посторонний, — суффикс зарезервирован за staging-файлами;
- legacy-папка `outputDir/.incomplete/` (от старой версии коллектора) очищается
  целиком, независимо от суффиксов, и удаляется.

Поэтому `outputDir` принадлежит одному сборщику: второй процесс в той же
директории потерял бы свои пишущиеся `.part` при старте первого.

**Почему так.** Раньше незавершённость определялась по расширению (`.jsonl` —
незавершённый, `.jsonl.gz` — готовый). В режиме без сжатия готовый датасет
тоже `.jsonl`, и одно расширение значило сразу «готовый формат» и «очистить»:
`close()` и startup cleanup удаляли готовые датасеты прошлых запусков, а
CEX-cleanup — ещё и датасеты Polymarket и чужие файлы во всех папках даты.

**Перезапись.** CEX-окно не открывается поверх готовой партиции того же имени
(`'failed'` + error в лог). Имена окон ночи осеннего перевода часов, чьё начало
в Eastern Time повторяется, несут смещение (`…_ET-0400.jsonl`, `…_ET-0500.jsonl`):
папка дня — UTC, метки — ET без смещения, и два разных окна раньше получали
одно имя.
