# @ydbjs/topic

[![codecov](https://codecov.io/gh/ydb-platform/ydb-js-sdk/graph/badge.svg?component=topic)](https://codecov.io/gh/ydb-platform/ydb-js-sdk)

Читать на английском: [README.md](README.md)

Высокоуровневые, типобезопасные клиенты для YDB Topics (стриминговые очереди сообщений) на JavaScript/TypeScript. Поддерживаются эффективное потоковое чтение/запись, управление сессиями партиций, коммиты оффсетов, сжатие и транзакции.

## Переход с writer2

Импортируйте `TopicWriter` из `@ydbjs/topic` и передавайте имя производителя в `producer`.
Подтверждённый номер записи возвращает `await writer.flush()`.

## Возможности

- Потоковый reader и writer с async‑итерацией
- Хуки жизненного цикла сессий партиций и коммит оффсетов
- Подключаемые кодеки сжатия (RAW, GZIP, ZSTD; можно свои)
- Чтение/запись с привязкой к транзакциям
- Полные типы TypeScript

## Установка

```sh
npm install @ydbjs/topic@alpha
```

Требуется Node.js `^22.23.5 || ^24.22.3 || >=26.13.1`.

Контрибьюторам: карты внутренних конечных автоматов — в [ARCHITECTURE.md](ARCHITECTURE.md).

## Быстрый старт

Два варианта использования:

- Через верхнеуровневый клиент `topic(driver)`
- Через фабрики (`@ydbjs/topic/reader`, `@ydbjs/topic/writer`)

### Через верхнеуровневый клиент

```ts
import { Driver } from '@ydbjs/core'
import { topic } from '@ydbjs/topic'

using driver = new Driver(process.env['YDB_CONNECTION_STRING']!)
await driver.ready()

let t = topic(driver)

// Reader
await using reader = t.createReader({
  topic: '/Root/my-topic',
  consumer: 'my-consumer',
})
for await (let batch of reader.read({ limit: 100, batchWindowMs: 1000 })) {
  for (let msg of batch) {
    console.log(new TextDecoder().decode(msg.payload))
  }
  await reader.commit(batch)
  break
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
import { createTopicReader } from '@ydbjs/topic/reader'
import { createTopicWriter } from '@ydbjs/topic/writer'

using driver = new Driver(process.env['YDB_CONNECTION_STRING']!)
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

### Переподключение

При перегрузке YDB может указать минимальную паузу перед повтором. Reader и writer учитывают её с момента отказа. Если локальная пауза заканчивается позже, они ждут дольше. Поздний ответ сервера не сокращает уже назначенную паузу и не продлевает `recoveryWindowMs`.

## Reader

### Опции

- `topic`: `string | TopicReaderSource | TopicReaderSource[]` — путь или источники с фильтрами
- `consumer`: `string` — имя консюмера
- `codecMap?`: `Map<Codec | number, CompressionCodec>` — свои кодеки для распаковки (встроенные: RAW, GZIP, ZSTD)
- `maxBufferBytes?`: `bigint` — бюджет чтения с учётом буферизованных ответов, сохраняемый при переподключении (по умолчанию 8 МиБ); большое сообщение может его превысить
- `updateTokenIntervalMs?`: `number` — период обновления токена (по умолчанию 60000)
- `gracefulShutdownTimeoutMs?`: `number` — дедлайн принудительного закрытия для graceful `close()`, после него ожидающие коммиты отбрасываются (по умолчанию 30000)
- `recoveryWindowMs?`: `number` — окно реконнекта; по умолчанию неограниченно (реконнект вечно, ждём сервер/топик), передайте конечное значение в мс, чтобы ограничить
- `retryOnSchemeError?`: `boolean` — ретраить SCHEME_ERROR (например, топик ещё не создан); по умолчанию выключено, включите, чтобы ждать создания топика
- `autoPartitioningSupport?`: `boolean` — заявить серверу поддержку автопартиционирования; завершённые партиции сообщают `childPartitionIds`/`adjacentPartitionIds` на своей сессии (по умолчанию выключено)
- `onPartitionSessionStart?` — настройка оффсетов при старте сессии
- `onPartitionSessionStop?` — при мягкой остановке вызывается, пока сессия ещё принимает коммиты, и ожидается до отправки ответа серверу — последний шанс закоммитить обработанное; при жёсткой остановке и завершении партиции — информационный
- `onCommittedOffset?` — уведомление о каждом серверном подтверждении коммита (ack, watermark из stop-запроса, override оффсета)

Событие диагностики `ydb:topic.reader.buffer.changed` передаёт в поле `bufferedBytes` размер ответов, которые ридер ещё не выдал целиком. Размер рассчитывает сервер. То же значение доступно через `reader.bufferedBytes`.

Сообщения остаются в закодированном виде до выдачи через `read()`. `maxBufferBytes` ограничивает кредит чтения, а не объём распакованных данных или RSS; `read({ limit })` ограничивает число сообщений, декодируемых для одного батча.

Обычный `close()` сохраняет непрочитанный хвост. `destroy()` немедленно останавливает транспорт и таймеры ридера, отклоняет ожидающие операции и удаляет непрочитанные данные; повторно использовать ридер нельзя. Терминальные ошибки также удаляют непрочитанные данные. Ошибка декодирования возникает при чтении соответствующего сообщения.

TopicReaderSource поддерживает фильтры партиций и временные селекторы:

```ts
let source = {
  path: '/Root/my-topic',
  partitionIds: [0n, 1n],
  maxLag: '5m',
  readFrom: new Date(Date.now() - 60_000),
}
```

### Чтение и коммиты

```ts
let t = topic(driver)
await using reader = t.createReader({ topic: source, consumer: 'svc-a' })

for await (let batch of reader.read({ limit: 100, batchWindowMs: 1000 })) {
  if (!batch.length) {
    continue
  }

  for (let m of batch) {
    doSomething(m)
  }

  await reader.commit(batch)

  // Вариант B: быстрый — fire‑and‑forget
  // await reader.commit(batch)
}
```

Обрабатывайте Promise, который возвращает `reader.commit()`. `onCommittedOffset` сообщает о подтверждённых смещениях.

Семантика коммита: каждое сообщение подтверждает только свой диапазон оффсетов (плюс серверную «дыру» непосредственно перед ним — retention-гэпы и пропуски `readFrom`). Сообщение, которое вы намеренно не закоммитили, не будет покрыто коммитами других сообщений, а сервер продвигает оффсет консьюмера только по непрерывно подтверждённым интервалам — упавшее сообщение удерживает committed offset позади себя и будет передоставлено после рестарта. Коммитить можно в любом порядке; `await commit()` позднего сообщения резолвится, когда закоммичены и предшествующие.

## Writer

### Опции

- `topic`: `string`
- `tx?`: `TX` — транзакция для записи
- `producer?`: `string` — id продюсера (по умолчанию генерируется)
- `codec?`: `CompressionCodec` — сжатие (RAW/GZIP/ZSTD или своё)
- `maxBufferBytes?`: `bigint` — лимит неподтверждённых payload после сжатия и байтов ключей/значений metadata (по умолчанию 256 МиБ); служебные JS-объекты в него не входят
- `maxInflightCount?`: `number` — максимум сообщений «в полёте» (по умолчанию 1000)
- `flushIntervalMs?`: `number` — периодическая отправка неполного батча (по умолчанию 1000 мс)
- `updateTokenIntervalMs?`: `number` — период обновления токена (по умолчанию 60000)
- `gracefulShutdownTimeoutMs?`: `number` — дедлайн принудительного закрытия для graceful `close()` (по умолчанию 30000)
- `recoveryWindowMs?`: `number` — окно реконнекта; по умолчанию неограниченно (реконнект вечно, ждём сервер/топик), передайте конечное значение в мс, чтобы ограничить
- `retryOnSchemeError?`: `boolean` — ретраить SCHEME_ERROR (например, топик ещё не создан); по умолчанию выключено, включите, чтобы ждать создания топика
- `partitionId?` / `messageGroupId?` — привязка/маршрутизация записи (взаимоисключающие)
- `onAck?(seqNo, status)` — колбэк подтверждений

`write()` отклоняет metadata, если сумма байтов ключей в UTF-8 и значений превышает 4096, до копирования и изменения seqNo. ACK и восстановление после reconnect освобождают бюджет payload и metadata.

### Запись

```ts
let t = topic(driver)
await using writer = t.createWriter({
  topic: '/Root/my-topic',
  producer: 'json-producer',
})

let payload = new TextEncoder().encode(JSON.stringify({ foo: 'bar', ts: Date.now() }))
writer.write(payload)
// flush() возвращает последний подтверждённый seqNo
let lastSeqNo = await writer.flush()
```

`write()` принимает только `Uint8Array` — строки и объекты кодируйте самостоятельно. При RAW writer может удерживать переданный буфер без копирования. Один неизменяемый буфер можно передать в несколько вызовов; не меняйте его байты и не отсоединяйте backing buffer до подтверждения всех записей через `onAck` или `flush()`, вызванный после этих записей. Metadata и временные метки копируются при приёме сообщения.

`flush(signal?)` ждёт записей, принятых до вызова, и возвращает seqNo этой границы. Последующие `write()` не продлевают ожидание. Отмена ожидания не отзывает принятые записи. `close(signal?)` прекращает приём новых сообщений и дожидается всей очереди.

`destroy(reason?)` немедленно останавливает транспорт и таймеры, удаляет ожидающие записи и отклоняет ожидающие flush/close. Повторно использовать writer нельзя. Синхронный `using` вызывает `destroy()`, а `await using` дожидается записей через `close()`.

Наблюдатели `onAck` и `onCommittedOffset` не задерживают завершение flush и commit. Синхронные исключения и отклонённые промисы callback записываются в лог; если работу callback нужно завершить до остановки приложения, дождитесь её отдельно.

Метод `flush()` дожидается подтверждения записей, принятых до вызова, и возвращает последний подтверждённый для них `seqNo`. Последующие вызовы `write()` не продлевают это ожидание.

## Транзакции

Запускайте чтение/запись внутри обработчика транзакций `@ydbjs/query` и передавайте `tx`, который он выдаёт. Не используйте `using`/явное закрытие — ресурсы управляются хуками транзакции.

- Reader: `createTopicTxReader(tx, driver, { topic, consumer })` или `t.createTxReader(tx, { ... })`. Offsets будут учтены через updateOffsetsInTransaction на коммите.
- Writer: `createTopicTxWriter(tx, driver, { topic, ... })` или `t.createTxWriter(tx, { ... })`. Writer дождётся флаша перед коммитом.

```ts
import { query } from '@ydbjs/query'
import { createTopicTxReader } from '@ydbjs/topic/reader'
import { createTopicTxWriter } from '@ydbjs/topic/writer'

await using qc = query(driver)

await qc.transaction({ signal: AbortSignal.timeout(10_000) }, async (tx, signal) => {
  let reader = createTopicTxReader(tx, driver, {
    topic: '/Root/my-topic',
    consumer: 'svc-a',
  })
  for await (let batch of reader.read({ limit: 100, batchWindowMs: 1000, signal })) {
    if (!batch.length) continue
    await processBatch(batch, signal)
    break
  }

  let writer = createTopicTxWriter(tx, driver, {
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

let MyGzip = {
  codec: Codec.GZIP,
  compress(payload: Uint8Array) {
    return zlib.gzipSync(payload)
  },
  decompress(payload: Uint8Array) {
    return zlib.gunzipSync(payload)
  },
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

- `@ydbjs/topic`: `topic(driver)` и `TopicClient`
- `@ydbjs/topic/reader`: `createTopicReader`, `createTopicTxReader` и типы
- `@ydbjs/topic/writer`: `createTopicWriter`, `createTopicTxWriter` и типы, включая `TopicTxWriter`

## Лицензия

Apache-2.0
