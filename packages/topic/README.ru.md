# @ydbjs/topic

Читать на английском: [README.md](README.md)

Высокоуровневые, типобезопасные клиенты для YDB Topics (стриминговые очереди сообщений) на JavaScript/TypeScript. Поддерживаются эффективное потоковое чтение/запись, управление сессиями партиций, коммиты оффсетов, сжатие и транзакции.

## Переход с writer2

Импортируйте `TopicWriter` из `@ydbjs/topic` и передавайте имя производителя в `producer`.
Устаревший импорт `@ydbjs/topic/writer2` ведёт к тому же конструктору и принимает прежнее поле `producerId`.
Подтверждённый номер записи возвращает `await writer.flush()`.

## Возможности

- Потоковый reader и writer с async‑итерацией
- Хуки жизненного цикла сессий партиций и коммит оффсетов
- Подключаемые кодеки сжатия (RAW, GZIP, ZSTD; можно свои)
- Чтение/запись с привязкой к транзакциям
- Полные типы TypeScript

## Установка

```sh
npm install @ydbjs/topic
```

Требуется Node.js >= 20.19.

Карты внутренних автоматов reader и writer и правила восстановления описаны в [ARCHITECTURE.md](ARCHITECTURE.md).

## Быстрый старт

Два варианта использования:

- Через верхнеуровневый клиент `topic(driver)`
- Через фабрики (`@ydbjs/topic/reader`, `@ydbjs/topic/writer`)

### Через верхнеуровневый клиент

```ts
import { Driver } from '@ydbjs/core'
import { topic } from '@ydbjs/topic'

const driver = new Driver(process.env['YDB_CONNECTION_STRING']!)
await driver.ready()

const t = topic(driver)

// Reader
await using reader = t.createReader({
  topic: '/Root/my-topic',
  consumer: 'my-consumer',
})
for await (const batch of reader.read()) {
  for (const msg of batch) console.log(new TextDecoder().decode(msg.payload))
  await reader.commit(batch)
}

// Writer
await using writer = t.createWriter({
  topic: '/Root/my-topic',
  producer: 'my-producer',
})
writer.write(new TextEncoder().encode('Hello, YDB!'))
await writer.flush()
```

### Через фабрики

```ts
import { Driver } from '@ydbjs/core'
import { createTopicReader, createTopicTxReader } from '@ydbjs/topic/reader'
import { createTopicWriter, createTopicTxWriter } from '@ydbjs/topic/writer'

const driver = new Driver(process.env['YDB_CONNECTION_STRING']!)
await driver.ready()

await using reader = createTopicReader(driver, {
  topic: '/Root/my-topic',
  consumer: 'my-consumer',
})
await using writer = createTopicWriter(driver, {
  topic: '/Root/my-topic',
  producer: 'my-producer',
})
```

## Reader

### Опции

- `topic`: `string | TopicReaderSource | TopicReaderSource[]` — путь или источники с фильтрами
- `consumer`: `string` — имя консюмера
- `codecMap?`: `Map<Codec | number, CompressionCodec>` — свои кодеки для распаковки
- `maxBufferBytes?`: `bigint` — кредит чтения с учётом уже полученных ответов, в том числе после переподключения (по умолчанию 4 МиБ). Одно крупное сообщение может превысить этот объём.
- `updateTokenIntervalMs?`: `number` — период обновления токена (по умолчанию 60000)
- `gracefulShutdownTimeoutMs?`: `number` — дедлайн принудительного закрытия для graceful `close()`, после него ожидающие коммиты отбрасываются (по умолчанию 30000)
- `recoveryWindowMs?`: `number` — окно реконнекта; по умолчанию неограниченно (реконнект вечно, ждём сервер/топик), передайте конечное значение в мс, чтобы ограничить
- `retryOnSchemeError?`: `boolean` — ретраить SCHEME_ERROR (например, топик ещё не создан); по умолчанию выключено, включите, чтобы ждать создания топика
- `autoPartitioningSupport?`: `boolean` — заявить серверу поддержку автопартиционирования; завершённые партиции сообщают `childPartitionIds`/`adjacentPartitionIds` на своей сессии (по умолчанию выключено)
- `onPartitionSessionStart?` — настройка оффсетов при старте сессии
- `onPartitionSessionStop?` — при мягкой остановке вызывается, пока сессия ещё принимает коммиты, и ожидается до отправки ответа серверу — последний шанс закоммитить обработанное; при жёсткой остановке и завершении партиции — информационный
- `onCommittedOffset?` — уведомление о каждом серверном подтверждении коммита (ack, watermark из stop-запроса, override оффсета)

Событие диагностики `ydb:topic.reader.buffer.changed` передаёт в поле `bufferedBytes` размер ответов, которые ридер ещё не выдал целиком. Размер рассчитывает сервер. Ридер декодирует сообщения только перед выдачей через `read()`. Положительный `read({ limit })` ограничивает число сообщений за весь проход по итератору. После распаковки данные могут занимать больше памяти, чем выделенный кредит чтения.

Обычный `close()` сохраняет непрочитанный хвост. `destroy()` немедленно останавливает транспорт и таймеры ридера, отклоняет ожидающие операции и удаляет непрочитанные данные; повторно использовать ридер нельзя. Терминальные ошибки также удаляют непрочитанные данные. Ошибка декодирования возникает при чтении соответствующего сообщения.

TopicReaderSource поддерживает фильтры партиций и временные селекторы:

```ts
const source = {
  path: '/Root/my-topic',
  partitionIds: [0n, 1n],
  maxLag: '5m',
  readFrom: new Date(Date.now() - 60_000),
}
```

### Чтение и коммиты

```ts
const t = topic(driver)
await using reader = t.createReader({ topic: source, consumer: 'svc-a' })

for await (const batch of reader.read({ limit: 100, waitMs: 1000 })) {
  if (!batch.length) continue

  for (const m of batch) doSomething(m)

  await reader.commit(batch)
}
```

Всегда обрабатывайте результат `reader.commit()`. Дожидайтесь подтверждения для всей обработанной пачки. `onCommittedOffset` сообщает о подтверждённых смещениях.

Вызовы `commit()` в одном синхронном проходе объединяются и возвращают один Promise. Первый переданный в вызов offset для каждой партиции подтверждает диапазон от её курсора v6. Например, коммитьте последнее сообщение подряд обработанной пачки только после обработки всей пачки.

## Writer

### Опции

- `topic`: `string`
- `tx?`: `TX` — транзакция для записи
- `producer?`: `string` — id продюсера (по умолчанию генерируется)
- `codec?`: `CompressionCodec` — сжатие (RAW/GZIP/ZSTD или своё)
- `maxBufferBytes?`: `bigint` — явно заданный порог отправки неполной пачки у фабричного writer; жёсткий лимит памяти им не задаётся.
- `maxInflightCount?`: `number` — максимум сообщений «в полёте» (по умолчанию 1000)
- `flushIntervalMs?`: `number` — периодический флаш (по умолчанию 10 мс)
- `updateTokenIntervalMs?`: `number` — период обновления токена (по умолчанию 60000)
- `retryConfig?(signal)` — настройка ретраев соединения
- `onAck?(seqNo, status)` — колбэк подтверждений

`write()` отклоняет metadata, если сумма байтов ключей в UTF-8 и значений превышает 4096, до копирования и изменения seqNo. ACK и восстановление после reconnect освобождают бюджет payload и metadata.

### Запись

```ts
const t = topic(driver)
await using writer = t.createWriter({
  topic: '/Root/my-topic',
  producer: 'json-producer',
})

const payload = new TextEncoder().encode(JSON.stringify({ foo: 'bar', ts: Date.now() }))
writer.write(payload)
const lastSeqNo = await writer.flush()
```

`write()` принимает только `Uint8Array` — строки/объекты кодируйте самостоятельно. При RAW writer может использовать исходный `Uint8Array` вплоть до подтверждения. Не меняйте байты, пока не завершатся все записи, которым вы передали этот буфер.

`write()` фабричного writer возвращает оценку `seqNo` при приёме сообщения. После переподключения фактический номер зависит от подтверждённого сервером состояния producer. Проверяйте `onAck` или результат `flush()` с ожидающими сообщениями. Пока такой `flush()` не завершится, следующий `write()` выбросит ошибку. У `new TopicWriter(driver, { topic, producer, maxBufferBytes })` из `@ydbjs/topic` вызов `write()` возвращает `void`. Если неподтверждённые сжатые данные и метаданные превысят лимит (по умолчанию 256 МиБ), вызов выбросит ошибку. Метод `flush()` дожидается подтверждения записей, принятых до вызова, и возвращает последний подтверждённый `seqNo`.

## Транзакции

Запускайте чтение/запись внутри обработчика транзакций `@ydbjs/query` и передавайте `tx`, который он выдаёт. Не используйте `using`/явное закрытие — ресурсы управляются хуками транзакции.

- Reader: `createTopicTxReader(tx, driver, { topic, consumer })` или `t.createTxReader(tx, { ... })`. Offsets будут учтены через updateOffsetsInTransaction на коммите.
- Writer: `createTopicTxWriter(tx, driver, { topic, ... })` или `t.createTxWriter(tx, { ... })`. Writer дождётся флаша перед коммитом.

```ts
import { query } from '@ydbjs/query'
import { createTopicTxReader } from '@ydbjs/topic/reader'
import { createTopicTxWriter } from '@ydbjs/topic/writer'

const qc = query(driver)

await qc.transaction(async (tx, signal) => {
  const reader = createTopicTxReader(tx, driver, {
    topic: '/Root/my-topic',
    consumer: 'svc-a',
  })
  for await (const batch of reader.read({ signal })) {
    // обработка...
  }

  const writer = createTopicTxWriter(tx, driver, {
    topic: '/Root/my-topic',
    producer: 'p1',
  })
  writer.write(new TextEncoder().encode('message'))
  // writer дождётся flush в onCommit, ручное закрытие не требуется
})
```

Примечание: объект `tx` предоставляет слой Query; интеграция с Topic выполняется автоматически внутри клиентов.

## Свои кодеки

Reader: через `codecMap`, Writer: передайте объект `CompressionCodec`.

```ts
import { Codec } from '@ydbjs/api/topic'
import * as zlib from 'node:zlib'

const MyGzip = {
  codec: Codec.GZIP,
  compress: (p: Uint8Array) => zlib.gzipSync(p),
  decompress: (p: Uint8Array) => zlib.gunzipSync(p),
}

await using reader = createTopicReader(driver, {
  topic: '/Root/custom',
  consumer: 'c1',
  codecMap: new Map([[Codec.GZIP, MyGzip]]),
})

await using writer = createTopicWriter(driver, {
  topic: '/Root/custom',
  producer: 'p1',
  codec: MyGzip,
})
```

## Экспортируемые модули

- `@ydbjs/topic`: `topic(driver)` и типы
- `@ydbjs/topic/reader`: `createTopicReader`, `createTopicTxReader` и типы
- `@ydbjs/topic/writer`: `createTopicWriter`, `createTopicTxWriter` и типы
- `@ydbjs/topic/writer2`: устаревший импорт класса TopicWriter

## Лицензия

Apache-2.0
