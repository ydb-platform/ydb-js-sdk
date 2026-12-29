---
title: Topic — Semantics
---

# Semantics of Topic Reader/Writer

## Reader

- Streaming model: the server sends message batches over active partition sessions.
- `read({ limit, batchWindowMs, signal })` — async iterator of batches;
  - `limit` — max messages per iteration (no limit by default).
  - `batchWindowMs` — max time to accumulate a batch before yielding; empty batch on an idle topic.
  - `signal` — cancel waiting/reading.
- Commits: `commit(batch|msg)` — acknowledge processing on the server.
- Hooks:
  - `onPartitionSessionStart(session, committedOffset, { start, end })` — adjust `readOffset`/`commitOffset`.
  - `onPartitionSessionStop(session, committedOffset)` — finalize/commit.
  - `onCommittedOffset(session, committedOffset)` — ack notifications.

Buffering:

- `maxBufferBytes` sets server read credit in encoded bytes. The SDK refunds each response after its final message is consumed or discarded. Decoded payloads can use more memory.
- `codecMap` controls payload decompression.

Resilience:

- On disconnect, the reader retains unconfirmed ranges for each topic and partition. After the new `StartPartitionSession` handshake it resends those ranges; pending `commit()` calls continue waiting for confirmation.
- Set `recoveryWindowMs` to bound recovery time. The default is unbounded. Enable `retryOnSchemeError` when the reader should wait for a missing topic to be created.

## Writer

- `write(payload)` — buffer a message; returns `void`. The final `seqNo` arrives via `flush()` or `onAck`.
- `flush()` — send the buffer to the server; returns the last acknowledged `seqNo`.
- `onAck(seqNo, status)` — write acknowledgement notifications.
- Limits: `maxBufferBytes`, `maxInflightCount`, `flushIntervalMs`.
- Stream‑level transparent reconnect (exponential backoff + jitter); unbounded by default (retries forever, waiting for the server/topic), bounded by `recoveryWindowMs` when set.

## Transactions

- TxReader: tracks read offsets and sends `updateOffsetsInTransaction` on tx commit.
- TxWriter: drains accepted writes through `close(signal)` before commit (via `tx.onCommit`).
- Transaction hooks own cleanup. Do not use `using` or close the reader/writer inside the transaction callback; commit still needs them.
