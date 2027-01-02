# @ydbjs/topic

[![topic coverage](https://codecov.io/gh/ydb-platform/ydb-js-sdk/branch/main/graph/badge.svg?component=topic)](https://app.codecov.io/gh/ydb-platform/ydb-js-sdk/tree/main/packages/topic)

Read this in Russian: [README.ru.md](README.ru.md)

High‑level, type‑safe clients for YDB Topics (publish–subscribe message streams) in JavaScript/TypeScript. Provides efficient streaming reads and writes, partition session management, offset commits, compression, and transaction‑aware readers/writers.

## Migrating from writer2

Import `TopicWriter` from `@ydbjs/topic` and pass the producer name as `producer`.
Await `writer.flush()` for the acknowledged sequence number.

## Features

- Streaming reader and writer with async iteration
- Partition session lifecycle hooks and offset commit
- Pluggable compression codecs (RAW, GZIP, ZSTD; custom via maps)
- Transaction‑aware read/write helpers
- First‑class TypeScript types

## Installation

```sh
npm install @ydbjs/topic@alpha
```

Requires Node.js `^22.23.5 || ^24.22.3 || >=26.13.1`.

Contributing? The internal state machines are mapped in [ARCHITECTURE.md](ARCHITECTURE.md).

## Getting Started

Two ways to use the client:

- Top‑level client via `topic(driver)`
- Direct factory functions via subpath imports

### Using the top‑level client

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
  // Process messages
  for (let msg of batch) {
    console.log(new TextDecoder().decode(msg.payload))
  }
  // Commit processed offsets (see performance note below)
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

### Using direct factories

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

### Reconnects

Readers and writers wait for both the local backoff and the minimum delay requested by an overloaded server. A late response cannot shorten the pending backoff or extend `recoveryWindowMs`.

## Reader

### Options

- `topic`: `string | TopicReaderSource | TopicReaderSource[]` — topic path or detailed sources
- `consumer`: `string` — consumer name
- `codecMap?`: `Map<Codec | number, CompressionCodec>` — custom codecs for decompression (built-ins: RAW, GZIP, ZSTD)
- `maxBufferBytes?`: `bigint` — read-credit budget shared with buffered responses across reconnects (default 8 MiB); an oversized message may exceed it
- `updateTokenIntervalMs?`: `number` — auth token refresh interval (default 60000)
- `gracefulShutdownTimeoutMs?`: `number` — force-close deadline for graceful `close()` before pending commits are dropped (default 30000)
- `recoveryWindowMs?`: `number` — terminal reconnect window; unbounded by default (reconnect forever, waiting for the server/topic), pass a finite ms value to bound it
- `retryOnSchemeError?`: `boolean` — retry on SCHEME_ERROR (e.g. the topic does not exist yet); off by default, enable to wait until the topic is created
- `autoPartitioningSupport?`: `boolean` — declare autopartitioning support to the server; ended partitions expose `childPartitionIds`/`adjacentPartitionIds` on their session (off by default)
- `onPartitionSessionStart?`: hook to adjust read/commit offsets per session
- `onPartitionSessionStop?`: on a graceful stop runs while the session is still committable and is awaited before the stop response — the last chance to commit processed offsets; on a forced stop or end-of-partition it is informational
- `onCommittedOffset?`: observe every server-confirmed commit advance (commit acks, stop watermarks, offset overrides)

The `ydb:topic.reader.buffer.changed` diagnostic reports `bufferedBytes`, the server-accounted size of responses the reader has not fully delivered. The same value is available as `reader.bufferedBytes`.

Buffered messages remain encoded until `read()` selects them for delivery. `maxBufferBytes` limits server read credit, not decompressed memory or RSS; use `read({ limit })` to bound the number of messages decoded for one batch.

A clean `close()` preserves the unread tail. `destroy()` synchronously stops the reader transport and timers, rejects pending operations, and discards unread data; the reader cannot be reused. Terminal errors also discard unread data. Decoding errors surface when the affected message is read.

TopicReaderSource supports partition filters and time‑based selectors:

```ts
let source = {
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
let t = topic(driver)
await using reader = t.createReader({ topic: source, consumer: 'svc-a' })

for await (let batch of reader.read({ limit: 100, batchWindowMs: 1000 })) {
  if (!batch.length) {
    continue
  }

  // Handle messages
  for (let m of batch) {
    doSomething(m)
  }

  await reader.commit(batch)
}
```

`commit()` calls made synchronously in the same JavaScript turn are combined into one microtask batch and return the same promise. This keeps per-message concurrent processing efficient without allocating one public promise or sending one request per message. Passing the whole processed batch remains the clearest option. Awaiting every individual `commit(message)` before issuing the next one intentionally waits for a server round trip each time.

Always handle the returned promise. Ignoring it can surface a commit failure as an unhandled rejection; use `onCommittedOffset` as an observer, not as a replacement for error handling.

Commit semantics: each message acknowledges its own offset range (plus any server-side offset hole immediately preceding it — retention gaps and `readFrom` skips). A message you deliberately leave uncommitted is never covered by later commits of other messages, and the server advances the consumer offset only over gap-free acknowledged intervals — so a failed message keeps the committed offset behind it and is redelivered after a restart. Committing out of order is safe; an awaited `commit()` of a later message resolves once the earlier ones are committed too.

## Writer

### Options

- `topic`: `string`
- `tx?`: `TX` — transaction to write within
- `producer?`: `string` — producer id (auto‑generated if omitted)
- `codec?`: `CompressionCodec` — compression (default RAW; built-ins: RAW, GZIP, ZSTD)
- `maxBufferBytes?`: `bigint` — limit for unacknowledged compressed payloads plus metadata key/value bytes (default 256 MiB); JavaScript object overhead is not included
- `maxInflightCount?`: `number` — max messages in‑flight (default 1000)
- `flushIntervalMs?`: `number` — periodic flush of a partially filled batch (default 1000ms)
- `updateTokenIntervalMs?`: `number` — auth token refresh interval (default 60000)
- `gracefulShutdownTimeoutMs?`: `number` — force-close deadline for graceful `close()` (default 30000)
- `recoveryWindowMs?`: `number` — terminal reconnect window; unbounded by default (reconnect forever, waiting for the server/topic), pass a finite ms value to bound it
- `retryOnSchemeError?`: `boolean` — retry on SCHEME_ERROR (e.g. the topic does not exist yet); off by default, enable to wait until the topic is created
- `partitionId?` / `messageGroupId?` — pin/route writes (mutually exclusive)
- `onAck?(seqNo, status)`: callback on message acknowledgment

`write()` rejects metadata larger than 4096 combined UTF-8 key and value bytes before copying it or changing sequence numbers. Acknowledgments and reconnect recovery release the reserved payload and metadata bytes.

### Writing messages

```ts
let t = topic(driver)
await using writer = t.createWriter({
  topic: '/Root/my-topic',
  producer: 'json-producer',
  // Use RAW by default, or provide your own codec implementation.
  // See "Custom codecs" below for an example.
  onAck(seqNo, status) {
    console.log('ack', seqNo, status)
  },
})

let payload = new TextEncoder().encode(JSON.stringify({ foo: 'bar', ts: Date.now() }))
writer.write(payload)
let lastSeqNo = await writer.flush()
```

`write()` accepts `Uint8Array` only. Encode your own objects/strings as needed. With RAW, the writer may retain your buffer without copying it. The same unchanged buffer may be passed to multiple `write()` calls, including while earlier writes are awaiting acknowledgment. Do not change its bytes or detach its backing buffer until all writes using it are acknowledged through `onAck` or a completed `flush()` called after those writes. Metadata and timestamps are copied when `write()` accepts the message.

`flush()` waits for acknowledgments of the writes accepted before that call and returns the sequence number at that boundary. Later `write()` calls do not extend its wait. Concurrent flush calls may cover different boundaries; a terminal failure rejects any that are still pending. `close()` stops accepting writes and drains the entire queue.

`destroy(reason?)` immediately stops the transport and timers, discards pending writes, rejects outstanding flush and close operations, and releases acknowledgment callbacks and custom codecs. It stops further `onAck` calls, including the remaining acknowledgments in the current batch; the writer cannot be reused. Synchronous `using` calls `destroy()`, while `await using` drains accepted writes through `close()`.

Acknowledgment observers (`onAck` and the reader's `onCommittedOffset`) do not delay flush or commit completion. Synchronous exceptions and rejected async callbacks are logged; use an explicit application task when callback work must finish before shutdown.

## Transactions

Run topic reads/writes inside an @ydbjs/query transaction handler and pass the `tx` object that it provides. Do not use `using`/explicit close inside the transaction — TopicTxReader/Writer are wired to `tx` hooks and clean up automatically.

- Reader: `createTopicTxReader(tx, driver, { topic, consumer })` or `t.createTxReader(tx, { ... })`. The reader tracks read offsets and issues `updateOffsetsInTransaction` on commit.
- Writer: `createTopicTxWriter(tx, driver, { topic, ... })` or `t.createTxWriter(tx, { ... })`. The writer flushes before commit.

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
})
```

Note: `tx` comes from the Query layer and exposes the required hooks; Topic clients integrate with them automatically.

## Custom codecs

Reader supports custom decompression through `codecMap` and writer via a `CompressionCodec` instance.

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

## Exports

- `@ydbjs/topic`: `topic(driver)` and `TopicClient`
- `@ydbjs/topic/reader`: `createTopicReader`, `createTopicTxReader`, reader types
- `@ydbjs/topic/writer`: `createTopicWriter`, `createTopicTxWriter`, writer types including `TopicTxWriter`

## License

Apache-2.0
