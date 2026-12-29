# @ydbjs/retry

## 7.0.0-alpha.1

### Patch Changes

- [#754](https://github.com/ydb-platform/ydb-js-sdk/pull/754) [`2244bd8`](https://github.com/ydb-platform/ydb-js-sdk/commit/2244bd869b45d30ce73665dd4f49deb7746a672d) Thanks [@polRk](https://github.com/polRk)! - Align SQLClient.identifier() with the string-only identifier builder. Correct public examples for parameter binding, result sets, transactions and Value conversion.
- Updated dependencies [[`c9e91de`](https://github.com/ydb-platform/ydb-js-sdk/commit/c9e91de4b2c9164b06ad2fdedf33c8061d251186), [`4df1952`](https://github.com/ydb-platform/ydb-js-sdk/commit/4df1952d7a7bbf054bdd5c55b9835c44a7b43d6f)]:
  - @ydbjs/abortable@7.0.0-alpha.1
  - @ydbjs/api@7.0.0-alpha.1

## 7.0.0-alpha.0

### Major Changes

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Connect SDK services to `@ydbjs/grpc` and remove nice-grpc and grpc-js from the workspace. Service methods retain Promise results and AsyncIterable request/response streams, with AbortSignal cancellation and backpressure. Requires Node.js 22.15 or later supported by the SDK.

  Use `createServiceClient(service, transport)` for standalone calls. `Driver.createClient` retains discovery and node selection; `createPinnedClient` explicitly awaits endpoint pin acquisition. Configure TLS, message limits, and HTTP/2 windows through `transportOptions`. The transport does not replay RPCs or duplicate YDB balancing and retry policies.

  Call options accept plain metadata records, signals, absolute deadlines, and header/trailer/status observers. `RpcError` carries code, details, and trailing metadata; `MessageSizeError` identifies permanent local size-limit failures. Query metadata events expose the same record format. Register `addMetadataHook` before constructing Driver to add tracing headers. Credential providers supply `getToken`; Driver handles authentication and mandatory headers without middleware or interceptor adapters.

  High-level TopicWriter, TopicReader, query, and coordination operations retain their APIs. Generated API definitions remain independent of the transport at runtime. Request framing sends the header and serialized body separately, avoiding the payload copy used to prepend a gRPC frame header.

  Preserve explicit TLS server names when discovery provides no override, and avoid logging raw driver options.

  Preserve explicit gRPC endpoint ports when selecting TLS, including mixed-case URL schemes. Merge repeated case-insensitive call metadata values while keeping required driver headers authoritative over caller metadata and hooks.

### Patch Changes

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Require patched Node.js releases: ^22.23.5 || ^24.22.3 || >=26.13.1. Node.js 20 and unsupported odd-numbered release lines are no longer supported.

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Report failed completion hooks after a confirmed commit as TransactionCompletionError, with committed=true and the original cause. Preserve this terminal classification across enclosing SDK retriers instead of exposing a retryable database error for an already committed transaction.

  Release SDK resources when cancellation interrupts application cleanup hooks. Preserve confirmed commit information on cancellation, and wrap retryable database errors used as cancellation reasons in AbortError with the original cause so enclosing callbacks cannot replay them.

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Distinguish local protocol failures and HTTP/2 transport failures from server gRPC statuses. Stop retrying deterministic message-size and encoding failures ([#586](https://github.com/ydb-platform/ydb-js-sdk/issues/586)), and require idempotency before retrying ambiguous INTERNAL statuses or transport overload resets. Preserve the caller's cancellation reason and notify retry observers for attempts without backoff.
- Updated dependencies [[`23ff0a7`](https://github.com/ydb-platform/ydb-js-sdk/commit/23ff0a74e65fa0b70f04ef0768299e285c989c0d), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`23ff0a7`](https://github.com/ydb-platform/ydb-js-sdk/commit/23ff0a74e65fa0b70f04ef0768299e285c989c0d), [`23ff0a7`](https://github.com/ydb-platform/ydb-js-sdk/commit/23ff0a74e65fa0b70f04ef0768299e285c989c0d), [`23ff0a7`](https://github.com/ydb-platform/ydb-js-sdk/commit/23ff0a74e65fa0b70f04ef0768299e285c989c0d), [`23ff0a7`](https://github.com/ydb-platform/ydb-js-sdk/commit/23ff0a74e65fa0b70f04ef0768299e285c989c0d), [`23ff0a7`](https://github.com/ydb-platform/ydb-js-sdk/commit/23ff0a74e65fa0b70f04ef0768299e285c989c0d), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`23ff0a7`](https://github.com/ydb-platform/ydb-js-sdk/commit/23ff0a74e65fa0b70f04ef0768299e285c989c0d), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25)]:
  - @ydbjs/abortable@7.0.0-alpha.0
  - @ydbjs/api@7.0.0-alpha.0
  - @ydbjs/grpc@7.0.0-alpha.0
  - @ydbjs/error@7.0.0-alpha.0
  - @ydbjs/debug@7.0.0-alpha.0

## 6.3.1

### Patch Changes

- [#817](https://github.com/ydb-platform/ydb-js-sdk/pull/817) [`3fbb4e7`](https://github.com/ydb-platform/ydb-js-sdk/commit/3fbb4e7143898d19f58a1b2df9aa6c3d685d70eb) Thanks [@polRk](https://github.com/polRk)! - Refresh the v6 runtime dependencies. The SDK keeps its ES2022 compilation target for best-effort Node.js 20.19 compatibility. The affected SDK packages use Protobuf-ES 2.13, nice-grpc 2.2, and patched grpc-js 1.14.7. Telemetry uses the maintained OpenTelemetry SDK 2 line with API 1.9, and the LangChain adapter requires `@langchain/core >=1.1.29 <2` so consumers can install the patched UUID dependency. Value updates its date libraries and removes its unused decimal proposal package.

- [#766](https://github.com/ydb-platform/ydb-js-sdk/pull/766) [`60ac6db`](https://github.com/ydb-platform/ydb-js-sdk/commit/60ac6db736183abae49e30500a6e9036505820b7) Thanks [@polRk](https://github.com/polRk)! - Require idempotency to retry gRPC INTERNAL errors. Preserve the caller’s cancellation reason during attempts and backoff, and invoke onRetry before immediate retries.

  Keep discovery retryable by marking the read-only ListEndpoints RPC idempotent.

- Updated dependencies [[`8d41ffd`](https://github.com/ydb-platform/ydb-js-sdk/commit/8d41ffd59f33973ff0d45a2b6425a299da906b15), [`acfa4e2`](https://github.com/ydb-platform/ydb-js-sdk/commit/acfa4e273a24a72ddb65fe853cca59c911e8f95b), [`671b893`](https://github.com/ydb-platform/ydb-js-sdk/commit/671b893de9a4d40a41131cc7ddb7bd833c148869), [`f7deca6`](https://github.com/ydb-platform/ydb-js-sdk/commit/f7deca642c6ad1db813cdb19355455b12e9877b4), [`1d46127`](https://github.com/ydb-platform/ydb-js-sdk/commit/1d4612732bef9b689d38f98ee72edefa595b2566), [`3fbb4e7`](https://github.com/ydb-platform/ydb-js-sdk/commit/3fbb4e7143898d19f58a1b2df9aa6c3d685d70eb), [`a2fc8c7`](https://github.com/ydb-platform/ydb-js-sdk/commit/a2fc8c71468a1173f3ca7ef98114e3347cfb9cef)]:
  - @ydbjs/api@6.1.0
  - @ydbjs/abortable@6.2.0
  - @ydbjs/debug@6.0.6
  - @ydbjs/error@6.0.7

## 6.3.0

### Minor Changes

- [#599](https://github.com/ydb-platform/ydb-js-sdk/pull/599) [`b8b5ef5`](https://github.com/ydb-platform/ydb-js-sdk/commit/b8b5ef56b600cec4261680a5b211f4c2dd81259f) Thanks [@polRk](https://github.com/polRk)! - Publish retry-loop and per-attempt events on `node:diagnostics_channel`.

  New channels:
  - `tracing:ydb:retry.run` — span around the whole retry loop. Context: `{ idempotent }`.
  - `tracing:ydb:retry.attempt` — span around each attempt (numbered from 1). Context: `{ attempt, idempotent }`.
  - `ydb:retry.exhausted` — publish event when the loop exits without success. Payload: `{ attempts, totalDuration, lastError }`.

  Every consumer of `retry()` (driver discovery, query execution, transactions, auth token refresh) now produces a unified retry-span hierarchy automatically — no per-callsite imports needed.

  Channel names and payload fields are part of the public API. See `packages/retry/README.md` for the full table and a warning about safe subscribers.

- [#609](https://github.com/ydb-platform/ydb-js-sdk/pull/609) [`17d1020`](https://github.com/ydb-platform/ydb-js-sdk/commit/17d10200b0dbd1dd0d48041bf377f91dc1a15d75) Thanks [@polRk](https://github.com/polRk)! - OpenTelemetry metrics pipeline, semantic-convention cleanup, a `DeleteSession` span, and W3C trace context propagation in `@ydbjs/core`.

  `@ydbjs/telemetry`:
  - Attribute / event / metric constants are split across `src/semconv/{common,spans,events,metrics}.ts`. The old `src/attributes.ts` is gone; unused `ATTR_YDB_POOL_*` keys (`max_size`, `creating`, `live_sessions`) were dead and have been removed.
  - Connection-pool event names are now component-scoped: `ydb.pool.connection.*` → `ydb.driver.connection.*`. Same for `ATTR_YDB_POOL_*` → `ATTR_YDB_DRIVER_CONNECTION_*` (used as `addEvent` attributes).
  - `db.operation.name` carries a service prefix (`Query.ExecuteQuery`, `Query.BeginTransaction`, `Discovery.ListEndpoints`, ...) so traces stay unambiguous if the Table service is instrumented alongside Query later.
  - Time values: `node:diagnostics_channel` payloads stay in milliseconds (Node convention — `performance.now()` and `Date.now()` units). The OTel mapping divides by 1000 when assigning to attributes / metric data points, whose semantic unit is seconds. Attribute keys no longer carry the `_ms` suffix (e.g. `ydb.retry.backoff`, `ydb.discovery.duration`).
  - A new `ydb.DeleteSession` span (channel `tracing:ydb:query.session.delete`) wraps the per-session `DeleteSession` RPC, with `db.operation.name="Query.DeleteSession"`, `ydb.session.id`, `ydb.node.id`, `ydb.session.close.reason`, `ydb.session.uptime`.
  - Metrics pipeline (first cut) registers the following synchronous instruments via the package's OTel `Meter`:
    - `db.client.operation.duration` (Histogram, `s`) — emitted on every leaf CLIENT tracing channel, tagged with `db.operation.name`. Standard OTel database metric so off-the-shelf dashboards work out of the box.
    - `ydb.driver.connection.pessimizations` (Counter)
    - `ydb.query.session.create.duration` / `ydb.query.session.acquire.duration` (Histogram)
    - `ydb.query.session.closed` (Counter, tagged with `ydb.session.close.reason`)
    - `ydb.auth.token.fetch.duration` (Histogram), `ydb.auth.token.fetch.failures` (Counter), `ydb.auth.token.expirations` (Counter)
    - `ydb.retry.attempts` (Counter, tagged with `ydb.retry.outcome`), `ydb.retry.duration` (Histogram, end-to-end including backoffs)
  - Two observable instruments are also emitted, fed by an internal per-`DriverIdentity` state registry that subscribes to existing lifecycle events:
    - `ydb.driver.connection.count` (`ObservableUpDownCounter`, tagged with `ydb.connection.state` ∈ `{live, pessimized}`)
    - `ydb.query.session.count` (`ObservableUpDownCounter`, total only — state breakdown is a follow-up that needs `session.acquired/released` events from `@ydbjs/query`)
  - W3C trace context propagation: `register()` installs a gRPC client middleware (via `@ydbjs/core`'s new `addClientMiddleware`) that calls `propagation.inject(context.active(), metadata, …)` on every outgoing YDB RPC. Always on while the instrumentation is enabled — without an OTel SDK the global propagator is a no-op. Must be called before `new Driver(...)` for the middleware to apply.

  `@ydbjs/query`:
  - `SessionPool` accepts a new `minSize?: number` option (default `0`) — reported as `ydb.query.session.min` once that observable is wired up. No eager session pre-warm is performed today; the option exists for parity with other YDB SDKs and for future warm-up logic.
  - `ydb:query.session.pool.opened` payload now includes `minSize`.
  - `Session.close()` accepts a `SessionCloseReason` (`pool_close` | `attach_failed` | `stream_closed` | `stream_error`). The `DeleteSession` RPC is now published via `tracingChannel('tracing:ydb:query.session.delete')` so subscribers see a span around each background delete, with the reason on the context.
  - Session uptime is tracked on the `Session` itself (`readonly createdAt`) instead of in a parallel `WeakMap` inside the pool.

  `@ydbjs/retry`:
  - New `ydb:retry.attempt.completed` event published after every attempt, with `{ attempt, idempotent, outcome }` where `outcome` is `'success' | 'retried' | 'non_retryable' | 'exhausted'`. Feeds the `ydb.retry.attempts` counter.
  - `tracing:ydb:retry.run` context now carries an `outcome` field (set by the runner before resolve / throw) so subscribers can tag end-to-end retry duration histograms by outcome.

  `@ydbjs/core`:
  - `ydb:driver.connection.unpessimized` payload field is `duration` (ms).
  - New `addClientMiddleware(mw)` API — appends a `ClientMiddleware` to a
    process-global registry that `Driver` composes into its gRPC client chain
    at construction time. Returns a `Disposable` for cleanup. Used by
    `@ydbjs/telemetry` to install W3C trace context propagation without
    pulling OTel packages into `@ydbjs/core`. Drivers constructed before the
    registration do not pick up the new middleware — call before
    `new Driver(...)`.

### Patch Changes

- [#599](https://github.com/ydb-platform/ydb-js-sdk/pull/599) [`fa32650`](https://github.com/ydb-platform/ydb-js-sdk/commit/fa32650b5393052e5802126f114355b9d3720448) Thanks [@polRk](https://github.com/polRk)! - Follow-ups to the `node:diagnostics_channel` instrumentation:

  `@ydbjs/query` — new tracing channels around transaction control RPCs:
  - `tracing:ydb:query.begin` — `BeginTransaction`. Context: `{ sessionId, nodeId, isolation }`.
  - `tracing:ydb:query.commit` — `CommitTransaction`. Context: `{ sessionId, nodeId, txId }`.
  - `tracing:ydb:query.rollback` — `RollbackTransaction`. Context: `{ sessionId, nodeId, txId }`. Fire-and-forget — `start` always fires, `asyncEnd` may land after the surrounding `query.transaction.error`.

  `tracing:ydb:query.execute` is reserved for `ExecuteQuery` RPCs only; subscribers building per-statement metrics should not expect `query.execute` events for begin/commit/rollback.

  Bug fixes:
  - `@ydbjs/query` — releasing a checked-out session after `pool.close()` no longer publishes `ydb:session.closed` twice. The eviction listener is detached before `session.close()` fires its abort.
  - `@ydbjs/core` — `Driver.close()` now cancels in-flight discovery and rejects pending `ready()` waiters. `ydb:driver.ready` / `ydb:driver.failed` no longer fire after `ydb:driver.closed`.
  - `@ydbjs/core` — `pool.pessimize()` only publishes `ydb:pool.connection.pessimized` (and calls the `onPessimize` hook) on the active→pessimized transition. Repeated pessimize calls that just refresh the timeout are now silent, so subscribers reconstructing pool state from delta events don't see phantom transitions.

  Documentation contract clarifications (no behavior change, but subscribers built from the previous wording were wrong):
  - `@ydbjs/retry` — `tracing:ydb:retry.attempt.error` fires for **every** failed attempt, including the final non-retried one. The README previously implied it fires only for attempts that will be retried.
  - `@ydbjs/auth` — the `provider` field is an open string set (custom `CredentialsProvider` implementations may contribute new values), not an enum. Subscribers should treat it as a label rather than write exhaustive switches.

## 6.2.0

### Minor Changes

- [`c6b7f26`](https://github.com/ydb-platform/ydb-js-sdk/commit/c6b7f266959f27e10effc7d94771e1a64ab79cfa) Thanks [@polRk](https://github.com/polRk)! - Fix memory leak in retry loop caused by `AbortSignal.any()`

  `AbortSignal.any()` registers event listeners on all source signals but never removes them, leading to a listener leak on every retry attempt. Replace it with `linkSignals` from `@ydbjs/abortable@^6.1.0`, which uses `Symbol.dispose` to clean up listeners immediately after each attempt via `using`.

  Additional correctness fixes in the same loop:
  - Fix order of `ctx.error` / `ctx.attempt` updates so error is recorded before incrementing attempt counter
  - Rename local `retry` variable to `willRetry` to avoid shadowing the outer function name
  - Pass the composed `signal` (instead of raw `cfg.signal`) to `setTimeout` so abort is properly respected during the inter-attempt delay
  - Fix oxlint directive from `disable` to `disable-next-line` to suppress only the intended line

## 6.1.1

### Patch Changes

- [#568](https://github.com/ydb-platform/ydb-js-sdk/pull/568) [`fbf2c6b`](https://github.com/ydb-platform/ydb-js-sdk/commit/fbf2c6bbd4b04da8d34d4e76c5d36b4dffb68dd9) Thanks [@DanilTezin](https://github.com/DanilTezin)! - Fix TimeoutOverflowWarning caused by unbounded exponential backoff. Replace `exponential(ms)` with `backoff(base, max)` which caps the delay via `Math.min(2^attempt * base, max)`, preventing `Infinity` from being passed to `setTimeout`.

## 6.1.0

### Minor Changes

- [#560](https://github.com/ydb-platform/ydb-js-sdk/pull/560) [`9123c13`](https://github.com/ydb-platform/ydb-js-sdk/commit/9123c13199871cb994ce146ccc2e83c2edf10399) Thanks [@polRk](https://github.com/polRk)! - Fix topic reader/writer disconnecting after Discovery.listEndpoints

  When the driver refreshed its endpoint pool on a periodic discovery round,
  it closed and recreated gRPC channels for all known nodes. This caused active
  bidirectional streams (topic reader / writer) to receive a `CANCELLED` gRPC
  status, which was not treated as a retryable error — so the streams terminated
  instead of reconnecting.

  Changes:
  - **`@ydbjs/retry`**: added `isRetryableStreamError` and `defaultStreamRetryConfig`.
    Long-lived streaming RPCs should reconnect on `CANCELLED` and `UNAVAILABLE`
    in addition to the errors already handled by `isRetryableError`, because for
    streams those codes indicate a transport interruption rather than a semantic
    cancellation.
  - **`@ydbjs/topic`**: reader (`_consume_stream`) and both writers (`writer`,
    `writer2`) now use `isRetryableStreamError` / `defaultStreamRetryConfig` so
    they transparently reconnect after a discovery-triggered channel replacement.
    Fixed a zombie-reader bug where `read()` would block forever if the retry
    budget was exhausted: the reader is now destroyed on unrecoverable stream
    errors so pending `read()` calls are unblocked immediately.

## 6.0.5

### Patch Changes

- Reduce npm package size by limiting published files to dist, README.md, and CHANGELOG.md only
- Updated dependencies
  - @ydbjs/abortable@6.0.5
  - @ydbjs/api@6.0.5
  - @ydbjs/debug@6.0.5
  - @ydbjs/error@6.0.5

## 6.0.4

### Patch Changes

- cb0db2f: Update dependencies
- Updated dependencies [cb0db2f]
  - @ydbjs/debug@6.0.4
  - @ydbjs/error@6.0.4
  - @ydbjs/api@6.0.4
  - @ydbjs/abortable@6.0.4

## 6.0.3

### Patch Changes

- @ydbjs/abortable@6.0.3
- @ydbjs/api@6.0.3
- @ydbjs/debug@6.0.3
- @ydbjs/error@6.0.3

## 6.0.2

### Patch Changes

- @ydbjs/abortable@6.0.2
- @ydbjs/api@6.0.2
- @ydbjs/debug@6.0.2
- @ydbjs/error@6.0.2

## 6.0.1

### Patch Changes

- @ydbjs/abortable@6.0.1
- @ydbjs/api@6.0.1
- @ydbjs/debug@6.0.1
- @ydbjs/error@6.0.1
