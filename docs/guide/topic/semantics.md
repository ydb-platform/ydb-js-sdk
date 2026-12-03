---
title: Topic — Semantics
---

# Semantics of Topic Reader/Writer

## Reader

- Streaming model: the server sends message batches over active partition sessions.
- `read({ limit, waitMs, signal })` — async iterator of batches;
  - `limit` caps the total messages returned by this `read()` iterator.
  - `waitMs` sets the idle window. Each empty window yields `[]` and reading continues.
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

- `write(payload)` — buffer a message; returns `seqNo`.
- `flush()` — send the buffer to the server; returns last `seqNo`.
- `onAck(seqNo, status)` — write acknowledgement notifications.
- Limits: `maxBufferBytes`, `maxInflightCount`, `flushIntervalMs`.
- Stream‑level retries with configurable strategy (`retryConfig`).

## Transactions

- TxReader: tracks read offsets and sends `updateOffsetsInTransaction` on tx commit.
- TxWriter: awaits `flush` before commit (via `tx.onCommit`).
- No `using`; lifecycle managed by transaction hooks.
