---
title: Topic — Options
---

# Topic Reader/Writer Options and Methods

## Reader

- `topic`: `string | TopicReaderSource | TopicReaderSource[]`
  - `TopicReaderSource`: `{ path: string; partitionIds?: bigint[]; maxLag?: number | string | Duration; readFrom?: Date | Timestamp }`
- `consumer`: `string`
- `codecMap?`: `Map<Codec | number, CompressionCodec>` — additional decompression codecs (built-in ZSTD needs Node.js 22.15+ / 23.8+)
- `maxBufferBytes?`: `bigint` — internal buffer limit (default ~4 MB)
- `updateTokenIntervalMs?`: `number` — token refresh interval (default 60000)
- `gracefulShutdownTimeoutMs?`: `number` — force-close deadline for graceful `close()` before pending commits are dropped (default 30000)
- `recoveryWindowMs?`: `number` — terminal reconnect window; unbounded by default (reconnect forever), pass a finite ms value to bound it
- `retryOnSchemeError?`: `boolean` — retry on SCHEME_ERROR (e.g. the topic does not exist yet); off by default, enable to wait until the topic is created
- `onPartitionSessionStart?`: `(session, committedOffset, { start, end }) => Promise<void | { readOffset?, commitOffset? }>`
- `onPartitionSessionStop?`: `(session, committedOffset) => Promise<void>`
- `onCommittedOffset?`: `(session, committedOffset) => void`

Methods and behavior:

- `read({ limit?, waitMs?, signal? })`: `AsyncIterable<TopicMessage[]>`
  - `limit` caps the total messages returned by this `read()` call. `0` and `Infinity` remove the cap. A ready batch is delivered immediately. An idle `waitMs` window yields `[]` and the iterator keeps reading. Omitting `waitMs` or passing `0` uses 60 seconds.
- `commit(messages | message)`: `Promise<void>`
  - Confirms processing up to the corresponding offset per affected partition (idempotent). Ensures subsequent reads start after the committed offset. Accepts one message or an array (a batch).
  - For each partition, the first message in a call acknowledges the range from the previous v6 commit cursor through that message. After processing a consecutive batch, you can commit its last message. Gaps between subsequent entries in the same call remain separate.
  - Why: implements at‑least‑once. Commit separates “read” from “processed” and enables safe recovery.
  - Handle the promise returned by `reader.commit(batch)` to observe failures. `onCommittedOffset` reports confirmed offsets.
- `close()`: `Promise<void>`
  - Graceful shutdown: stops accepting new data, waits for pending commits with a guard timeout, and stops background tasks.
- `destroy(reason?)`: `void`
  - Immediate stop; rejects pending commits and frees resources.

## Writer

- `topic`: `string`
- `tx?`: `TX` — write within a transaction
- `producer?`: `string`
- `codec?`: `CompressionCodec`
- `maxBufferBytes?`: `bigint` — when set, triggers sending a partial batch on the factory writer.
- `maxInflightCount?`: `number` — default 1000
- `flushIntervalMs?`: `number` — default 10 ms
- `updateTokenIntervalMs?`: `number` — default 60000
- `retryConfig?(signal)`: `RetryConfig`
- `onAck?(seqNo, status?)`: `(seqNo: bigint, status?: 'skipped' | 'written' | 'writtenInTx') => void`

Methods and behavior:

- `write(payload: Uint8Array, extra?)`: `bigint`
  - Accepts the message synchronously and returns an admission-time `seqNo`. The final sequence depends on the producer watermark recovered from the server. The factory rejects new writes while a flush is pending.
  - Why `seqNo`: `producer + seqNo` on the producer ensures idempotency, deterministic acks, and per‑partition order.
- `flush()`: `Promise<bigint | undefined>`
  - Flushes buffered messages, waits for inflight confirmations, and returns the last `seqNo`. Use at checkpoints (e.g., service shutdown).
- `close()`: `Promise<void>` — graceful stop (no new messages, wait for flush, free resources).
- `destroy()`: `void` — immediate stop without delivery guarantees.

Acknowledgements:

- `onAck(seqNo, status)`: notifies about message fate. `status`:
  - `written` — written outside a transaction
  - `writtenInTx` — written in a transaction (visible after commit)
  - `skipped` — skipped (e.g., `seqNo` conflict)

Retries and resilience:

- The connection to TopicService is streaming; it reestablishes on failures per `retryConfig`. Command queue is recreated.

Transactional variants:

- `createTopicTxReader(tx, ...)` and `createTopicTxWriter(tx, ...)` are bound to a Query transaction.
  - TxReader tracks read offsets and sends `updateOffsetsInTransaction` on `tx.onCommit`.
  - TxWriter triggers `flush` on `tx.onCommit` and shuts down correctly on `tx.onRollback/onClose`.
  - These do not implement `AsyncDisposable`; no `using` needed — the transaction controls lifecycle.
