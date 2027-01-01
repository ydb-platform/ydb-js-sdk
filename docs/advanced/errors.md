---
title: Error Handling
---

# Error Handling

This guide outlines error classes and handling patterns used by the SDK.

## Error classes

- `YDBError` — server-side YDB error with `code` and `issues`.
- `CommitError` — error during commit. Inspect its cause and `retryable(idempotent)` before retrying.
- `TransactionCompletionError` from `@ydbjs/error` — YDB confirmed the commit and a completion hook failed. The original error is in `cause`. Replaying the transaction would repeat work already committed.
- `RpcError` from `@ydbjs/grpc` — transport error with `code`, `details`, and `metadata` (e.g., `UNAVAILABLE`).

### Coordination errors (`@ydbjs/coordination`)

- `SessionClosedError` — session was closed gracefully or destroyed.
- `SessionExpiredError` — the client could not restore the session within its recovery window. Server-side cleanup may still be pending.
- `LeaseReleasedError` — semaphore lease was released (found in `lease.signal.reason`).
- `LeaderChangedError` — leader changed during `observe()` (found in `LeaderState.signal.reason`).
- `ObservationEndedError` — the `observe()` iterator finished.
- `TryAcquireMissError` — non-blocking acquire found no available tokens (internal).

Use `instanceof` for SDK error classes and `isServiceError` from `@ydbjs/error` for gRPC status errors.

```ts
import { YDBError, isServiceError } from '@ydbjs/error'

try {
  await sql`SELECT * FROM t`
} catch (e) {
  if (e instanceof YDBError) {
    console.error('YDB code:', e.code)
  } else if (isServiceError(e)) {
    console.error('gRPC code:', e.code, e.details)
  }
  throw e
}
```

## Query stats for diagnostics

```ts
import { StatsMode } from '@ydbjs/api/query'

const q = sql`SELECT * FROM t`.withStats(StatsMode.FULL)
q.on('stats', (s) => console.log('cpu(us)=', s.queryPhaseStats?.cpuTimeUs))
await q
```

## Timeouts and cancellations

Compose `AbortSignal` across the stack. Prefer per-call `.timeout(ms)` and provide external `signal` when orchestrating multiple operations.

## Logging and debugging

Enable debug logs to trace failures: `DEBUG=ydbjs:*`. See Advanced → Debug Logging.

## Retries

Use `.idempotent(true)` for safe single-call retries and ensure business logic can be replayed. See Advanced → Retries.
