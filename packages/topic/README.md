# @ydbjs/topic

[![topic coverage](https://codecov.io/gh/ydb-platform/ydb-js-sdk/branch/v6/graph/badge.svg?component=topic)](https://app.codecov.io/gh/ydb-platform/ydb-js-sdk/tree/v6/packages/topic)

Read this in Russian: [README.ru.md](README.ru.md)

High‑level, type‑safe clients for YDB Topics (publish–subscribe message streams) in JavaScript/TypeScript. Provides efficient streaming reads and writes, partition session management, offset commits, compression, and transaction‑aware readers/writers.

## Migrating from writer2

Import `TopicWriter` from `@ydbjs/topic` and pass the producer name as `producer`.
The deprecated `@ydbjs/topic/writer2` entry resolves to the same constructor and accepts the legacy `producerId` option.
Await `writer.flush()` for the acknowledged sequence number.

## Features

- Streaming reader and writer with async iteration
- Partition session lifecycle hooks and offset commit
- Pluggable compression codecs (RAW, GZIP, ZSTD; custom via maps)
- Transaction‑aware read/write helpers
- First‑class TypeScript types

## Installation

```sh
npm install @ydbjs/topic
```

Requires Node.js >= 20.19.

Contributing? The internal state machines are mapped in [ARCHITECTURE.md](ARCHITECTURE.md).

Readers and writers respect YDB’s minimum retry delay on transient gRPC overloads. A longer local backoff still applies. The recovery window bounds the whole reconnect sequence. Writers cannot replay a frame rejected for exceeding a gRPC message size limit, even with a custom retry policy.

## Getting Started

Two ways to use the client:

- Top‑level client via `topic(driver)`
- Direct factory functions via subpath imports

### Using the top‑level client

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
  // Process messages
  for (const msg of batch) console.log(new TextDecoder().decode(msg.payload))
  // Commit processed offsets (see performance note below)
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

### Using direct factories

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

### Options

- `topic`: `string | TopicReaderSource | TopicReaderSource[]` — topic path or detailed sources
- `consumer`: `string` — consumer name
- `codecMap?`: `Map<Codec | number, CompressionCodec>` — custom codecs for decompression
- `maxBufferBytes?`: `bigint` — read-credit budget shared with buffered responses across reconnects (default 4 MiB); an oversized message may exceed it
- `updateTokenIntervalMs?`: `number` — auth token refresh interval (default 60000)
- `gracefulShutdownTimeoutMs?`: `number` — force-close deadline for graceful `close()` before pending commits are dropped (default 30000)
- `recoveryWindowMs?`: `number` — terminal reconnect window; unbounded by default (reconnect forever, waiting for the server/topic), pass a finite ms value to bound it
- `retryOnSchemeError?`: `boolean` — retry on SCHEME_ERROR (e.g. the topic does not exist yet); off by default, enable to wait until the topic is created
- `autoPartitioningSupport?`: `boolean` — declare autopartitioning support to the server; ended partitions expose `childPartitionIds`/`adjacentPartitionIds` on their session (off by default)
- `onPartitionSessionStart?`: hook to adjust read/commit offsets per session
- `onPartitionSessionStop?`: on a graceful stop runs while the session is still committable and is awaited before the stop response — the last chance to commit processed offsets; on a forced stop or end-of-partition it is informational
- `onCommittedOffset?`: observe every server-confirmed commit advance (commit acks, stop watermarks, offset overrides)

The `ydb:topic.reader.buffer.changed` diagnostic reports `bufferedBytes`, the server-accounted size of responses the reader has not fully delivered. Buffered messages remain encoded until `read()` selects them for delivery. A positive `read({ limit })` caps the number of messages delivered across the entire iterator. Decoded payloads can exceed the read-credit budget.

A clean `close()` preserves the unread tail. `destroy()` synchronously stops the reader transport and timers, rejects pending operations, and discards unread data; the reader cannot be reused. Terminal errors also discard unread data. Decoding errors surface when the affected message is read.

TopicReaderSource supports partition filters and time‑based selectors:

```ts
const source = {
  path: '/Root/my-topic',
  partitionIds: [0n, 1n],
  // Skip messages older than 5 minutes
  maxLag: '5m', // number (ms), ms‑string, or Duration
  // Start from a timestamp
  readFrom: new Date(Date.now() - 60_000),
}
```

### Reading and committing

```ts
const t = topic(driver)
await using reader = t.createReader({ topic: source, consumer: 'svc-a' })

for await (const batch of reader.read({ limit: 100, waitMs: 1000 })) {
  if (!batch.length) continue // periodic empty batches when no data

  // Handle messages
  for (const m of batch) doSomething(m)

  await reader.commit(batch)
}
```

Always handle the promise returned by `reader.commit()`. Commit the processed batch together. `onCommittedOffset` observes confirmed offsets.

`commit()` calls made synchronously in the same JavaScript turn are combined into one microtask batch and return the same promise. The first supplied message for each partition extends the v6 commit cursor through its offset. Committing only the last message of a consecutive batch therefore acknowledges earlier messages in that batch.

## Writer

### Options

- `topic`: `string`
- `tx?`: `TX` — transaction to write within
- `producer?`: `string` — producer id (auto‑generated if omitted)
- `codec?`: `CompressionCodec` — compression (default RAW; built‑ins: RAW, GZIP, ZSTD)
- `maxBufferBytes?`: `bigint` — when set on the factory writer, triggers sending a partial batch as the threshold is reached. The factory can admit more data while earlier writes are awaiting acknowledgment.
- `maxInflightCount?`: `number` — max messages in‑flight (default 1000)
- `flushIntervalMs?`: `number` — periodic flush tick (default 10ms)
- `updateTokenIntervalMs?`: `number` — auth token refresh interval (default 60000)
- `retryConfig?(signal)`: tune connection retry strategy. The budget counts each opened stream, including streams whose initialization times out. Waiting for the driver to become ready does not consume a stream attempt.
- `onAck?(seqNo, status)`: callback on message acknowledgment

`write()` rejects metadata larger than 4096 combined UTF-8 key and value bytes before copying it or changing sequence numbers. Acknowledgments and reconnect recovery release the reserved payload and metadata bytes.

### Writing messages

```ts
import { Codec } from '@ydbjs/api/topic'

const t = topic(driver)
await using writer = t.createWriter({
  topic: '/Root/my-topic',
  producer: 'json-producer',
  // Use RAW by default, or provide your own codec implementation.
  // See "Custom codecs" below for an example.
  onAck(seqNo, status) {
    console.log('ack', seqNo, status)
  },
})

const payload = new TextEncoder().encode(JSON.stringify({ foo: 'bar', ts: Date.now() }))
writer.write(payload)
const lastSeqNo = await writer.flush()
```

`write()` accepts `Uint8Array` only. Encode your own objects/strings as needed. With RAW, the writer may retain your buffer without copying it. The same unchanged buffer may be passed to multiple `write()` calls, including while earlier writes are awaiting acknowledgment. Do not change its bytes or detach its backing buffer until all writes using it are acknowledged through `onAck` or a completed `flush()` called after those writes. Metadata and timestamps are copied when `write()` accepts the message.

The factory writer returns an admission-time `seqNo` from `write()`. The server watermark can change the number after a producer reconnects; use `onAck` or a flush of pending messages to observe confirmation. A write during a pending factory flush throws. With `new TopicWriter(driver, { topic, producer, maxBufferBytes })` from `@ydbjs/topic`, `write()` returns `void` and throws if the unacknowledged compressed payload and metadata would exceed the byte limit (default 256 MiB). Its `flush()` waits for the writes accepted before the call and returns the last confirmed `seqNo`.

## Transactions

Run topic reads/writes inside an @ydbjs/query transaction handler and pass the `tx` object that it provides. Do not use `using`/explicit close inside the transaction — TopicTxReader/Writer are wired to `tx` hooks and clean up automatically.

- Reader: `createTopicTxReader(tx, driver, { topic, consumer })` or `t.createTxReader(tx, { ... })`. The reader tracks read offsets and issues `updateOffsetsInTransaction` on commit.
- Writer: `createTopicTxWriter(tx, driver, { topic, ... })` or `t.createTxWriter(tx, { ... })`. The writer flushes before commit.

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
    // process batch...
  }

  const writer = createTopicTxWriter(tx, driver, {
    topic: '/Root/my-topic',
    producer: 'p1',
  })
  writer.write(new TextEncoder().encode('message'))
  // writer waits for flush on tx.onCommit; no manual close required
})
```

Note: `tx` comes from the Query layer and exposes the required hooks; Topic clients integrate with them automatically.

## Custom codecs

Reader supports custom decompression through `codecMap` and writer via a `CompressionCodec` instance.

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

## Exports

- `@ydbjs/topic`: `topic(driver)` and types
- `@ydbjs/topic/reader`: `createTopicReader`, `createTopicTxReader`, reader types
- `@ydbjs/topic/writer`: `createTopicWriter`, `createTopicTxWriter`, writer types
- `@ydbjs/topic/writer2`: deprecated alias for the TopicWriter constructor

## License

Apache-2.0
