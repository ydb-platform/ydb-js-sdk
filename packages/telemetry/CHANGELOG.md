# @ydbjs/telemetry

## 7.0.0-alpha.0

### Major Changes

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Connect SDK services to `@ydbjs/grpc` and remove nice-grpc and grpc-js from the workspace. Service methods retain Promise results and AsyncIterable request/response streams, with AbortSignal cancellation and backpressure. Requires Node.js 22.15 or later supported by the SDK.

  Use `createServiceClient(service, transport)` for standalone calls. `Driver.createClient` retains discovery and node selection; `createPinnedClient` explicitly awaits endpoint pin acquisition. Configure TLS, message limits, and HTTP/2 windows through `transportOptions`. The transport does not replay RPCs or duplicate YDB balancing and retry policies.

  Call options accept plain metadata records, signals, absolute deadlines, and header/trailer/status observers. `RpcError` carries code, details, and trailing metadata; `MessageSizeError` identifies permanent local size-limit failures. Query metadata events expose the same record format. Register `addMetadataHook` before constructing Driver to add tracing headers. Credential providers supply `getToken`; Driver handles authentication and mandatory headers without middleware or interceptor adapters.

  High-level TopicWriter, TopicReader, query, and coordination operations retain their APIs. Generated API definitions remain independent of the transport at runtime. Request framing sends the header and serialized body separately, avoiding the payload copy used to prepend a gRPC frame header.

  Preserve explicit TLS server names when discovery provides no override, and avoid logging raw driver options.

  Preserve explicit gRPC endpoint ports when selecting TLS, including mixed-case URL schemes. Merge repeated case-insensitive call metadata values while keeping required driver headers authoritative over caller metadata and hooks.

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Require OpenTelemetry API 1.10 and SDK 3.x (experimental packages 0.300.x). Update application providers, processors, and exporters together; SDK 2.x providers are not compatible with API 1.10. Trace context and baggage propagation remain supported.

### Patch Changes

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Require patched Node.js releases: ^22.23.5 || ^24.22.3 || >=26.13.1. Node.js 20 and unsupported odd-numbered release lines are no longer supported.

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Refresh compatible dependency versions and remove unused runtime packages. Include the `ms` types required by the Topic reader's published declarations.

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Allow protobuf 2.x from 2.16.0 so applications can share the same runtime with the SDK. The workspace lockfile uses protobuf 2.17.0. Update telemetry to OpenTelemetry instrumentation 0.302.x and semantic conventions 1.45.x, compatible with the OpenTelemetry 3.x SDK.

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Drop the `pessimization.until` span-event attribute from the `ydb:driver.connection.pessimized` subscriber. The endpoints engine in `@ydbjs/core` no longer emits `until` (pessimization has no fixed timer), so the subscriber was writing `NaN` (`undefined / 1000`) as the attribute value under an active span. The `ATTR_YDB_DRIVER_CONNECTION_PESSIMIZATION_UNTIL` semconv constant is kept but deprecated.

  Add the `ydb.node.pile` (`ATTR_YDB_NODE_PILE`) span-event attribute to every `ydb:driver.connection.*` mapping, so bridge (2DC) traces show which pile each node belongs to alongside `ydb.node.dc`. The attribute is omitted on a non-bridge cluster (empty pile name).

- Updated dependencies [[`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25)]:
  - @ydbjs/api@7.0.0-alpha.0
  - @ydbjs/core@7.0.0-alpha.0
  - @ydbjs/error@7.0.0-alpha.0

## 6.0.2

### Patch Changes

- [#769](https://github.com/ydb-platform/ydb-js-sdk/pull/769) [`7f5c653`](https://github.com/ydb-platform/ydb-js-sdk/commit/7f5c6536e180bbcf4e92c0c85eb70373c54e1364) Thanks [@polRk](https://github.com/polRk)! - Keep the in-flight session creation count accurate when another concurrent creation fails.

- [#769](https://github.com/ydb-platform/ydb-js-sdk/pull/769) [`7d0a611`](https://github.com/ydb-platform/ydb-js-sdk/commit/7d0a611deaffa16164f4e6d0fc20e95fd7270987) Thanks [@polRk](https://github.com/polRk)! - Preserve the live and pessimized connection counts for other nodes when a retired endpoint is later removed.

- [#775](https://github.com/ydb-platform/ydb-js-sdk/pull/775) [`b7d2cfa`](https://github.com/ydb-platform/ydb-js-sdk/commit/b7d2cfa485fec57cacbb49ad6fc7fbdcf8609c72) Thanks [@polRk](https://github.com/polRk)! - Use the tracer and meter providers assigned by the OpenTelemetry SDK after registration. Preserve active pool counts and in-flight operation timing when the meter changes.

- [#775](https://github.com/ydb-platform/ydb-js-sdk/pull/775) [`5c09213`](https://github.com/ydb-platform/ydb-js-sdk/commit/5c092136a7f30acdf15d4163279024075bad109f) Thanks [@polRk](https://github.com/polRk)! - Propagate the active YDB client span to outgoing gRPC calls while retaining caller baggage.

- [#817](https://github.com/ydb-platform/ydb-js-sdk/pull/817) [`3fbb4e7`](https://github.com/ydb-platform/ydb-js-sdk/commit/3fbb4e7143898d19f58a1b2df9aa6c3d685d70eb) Thanks [@polRk](https://github.com/polRk)! - Refresh the v6 runtime dependencies. The SDK keeps its ES2022 compilation target for best-effort Node.js 20.19 compatibility. The affected SDK packages use Protobuf-ES 2.13, nice-grpc 2.2, and patched grpc-js 1.14.7. Telemetry uses the maintained OpenTelemetry SDK 2 line with API 1.9, and the LangChain adapter requires `@langchain/core >=1.1.29 <2` so consumers can install the patched UUID dependency. Value updates its date libraries and removes its unused decimal proposal package.
- Updated dependencies [[`8d41ffd`](https://github.com/ydb-platform/ydb-js-sdk/commit/8d41ffd59f33973ff0d45a2b6425a299da906b15), [`06416c4`](https://github.com/ydb-platform/ydb-js-sdk/commit/06416c4d1f9d54fe4cf739199f1cf4e59dbccad4), [`f7deca6`](https://github.com/ydb-platform/ydb-js-sdk/commit/f7deca642c6ad1db813cdb19355455b12e9877b4), [`3fbb4e7`](https://github.com/ydb-platform/ydb-js-sdk/commit/3fbb4e7143898d19f58a1b2df9aa6c3d685d70eb), [`60ac6db`](https://github.com/ydb-platform/ydb-js-sdk/commit/60ac6db736183abae49e30500a6e9036505820b7), [`9aa00ff`](https://github.com/ydb-platform/ydb-js-sdk/commit/9aa00ff51e248428ce134d9184570fbae3f52565)]:
  - @ydbjs/api@6.1.0
  - @ydbjs/core@6.3.2
  - @ydbjs/error@6.0.7

## 6.0.1

### Patch Changes

- [#611](https://github.com/ydb-platform/ydb-js-sdk/pull/611) [`2986d90`](https://github.com/ydb-platform/ydb-js-sdk/commit/2986d90e501bcffada1612ed189753588c4de981) Thanks [@polRk](https://github.com/polRk)! - Tighten `@ydbjs/core` dependency to `^6.2.0` — the new `addClientMiddleware` API used to install the W3C trace context propagation middleware is only available there. Without this bump, installs that resolved `@ydbjs/core` to `6.1.x` would fail at runtime when `register()` tries to install the middleware.

  Refresh OpenTelemetry dependencies to current versions:
  - `@opentelemetry/api` `^1.9.0` → `^1.9.1`
  - `@opentelemetry/instrumentation` `^0.57.0` → `^0.218.0`
  - `@opentelemetry/semantic-conventions` `^1.32.0` → `^1.41.1`
  - dev deps (`@opentelemetry/core`, `@opentelemetry/context-async-hooks`, `@opentelemetry/sdk-metrics`, `@opentelemetry/sdk-trace-{base,node}`) aligned at `^2.7.1`

## 6.0.0

### Major Changes

- Initial release. OpenTelemetry instrumentation for the YDB JavaScript SDK.

  The package subscribes to `node:diagnostics_channel` events published by
  `@ydbjs/core`, `@ydbjs/query`, `@ydbjs/auth`, and `@ydbjs/retry`, and
  emits OpenTelemetry **spans** and **metrics** through the SDK's standard
  `TracerProvider` and `MeterProvider`. No monkey-patching — all
  instrumentation flows through diagnostics channels. Producers use
  `tracingChannel.tracePromise`, which short-circuits when no one is
  listening, so the package is zero-cost when disabled.

  **Lifecycle.** `YdbInstrumentation` extends `InstrumentationBase`, so it
  is compatible with `registerInstrumentations()` from
  `@opentelemetry/instrumentation`. A `register()` sugar is also exported,
  plus a `@ydbjs/telemetry/register` entry for
  `node --import @ydbjs/telemetry/register`.

  **Multi-driver attribution.** Every span and every metric data point
  carries `db.namespace`, `server.address`, and `server.port` from the
  publishing driver's `DriverIdentity` (stamped at publish-time by
  `@ydbjs/core`).

  **Time units.** Diagnostics-channel payloads stay in **milliseconds**
  (Node convention — `performance.now()`, `Date.now()`); spans and metrics
  are emitted in **seconds** (OTel canonical unit). The conversion lives
  in this package; attribute keys never carry an `_ms` suffix.

  **W3C trace context propagation.** Enabling the instrumentation installs
  a gRPC client middleware (via `@ydbjs/core`'s `addClientMiddleware`) that
  calls `propagation.inject(context.active(), metadata, …)` on every
  outgoing YDB RPC. Default propagator is `traceparent` / `tracestate`;
  set a different one globally via `propagation.setGlobalPropagator`.
  `register()` must be called **before** `new Driver(...)` for the
  middleware to apply — drivers compose the chain once at construction.

  **Spans.** Wraps every leaf YDB operation with a CLIENT span carrying
  `db.system.name=ydb`, `db.operation.name=<Service>.<Method>`, and
  operation-specific attributes. Nesting follows the natural call graph:

  ```
  ydb.Transaction
  └── ydb.RunWithRetry
      └── ydb.Try
          ├── ydb.AcquireSession              (opt-in, off by default)
          ├── ydb.CreateSession               (on miss)
          ├── ydb.ExecuteQuery
          ├── ydb.BeginTransaction / Commit / Rollback
          └── ydb.DeleteSession               (background, on session close)
  ```

  Plus `ydb.Discovery` (with connection-pool point-in-time events as
  span events) and `ydb.TokenFetch` (only on real fetches — cache hits
  don't open a span).

  **Metrics.** Synchronous instruments:
  - `db.client.operation.duration` (Histogram, `s`) — every leaf CLIENT
    operation attempt, tagged with `db.operation.name`. Standard OTel
    database semantic convention.
  - `ydb.driver.connection.pessimizations` (Counter)
  - `ydb.query.session.create.duration` (Histogram)
  - `ydb.query.session.acquire.duration` (Histogram)
  - `ydb.query.session.closed` (Counter, tagged with
    `ydb.session.close.reason` ∈ `{pool_close, attach_failed,
    stream_closed, stream_error}`)
  - `ydb.query.session.acquire.failures` (Counter, tagged with
    `error.type`)
  - `ydb.auth.token.fetch.duration` (Histogram)
  - `ydb.auth.token.fetch.failures` (Counter)
  - `ydb.auth.token.refreshes` (Counter)
  - `ydb.auth.token.expirations` (Counter)
  - `ydb.retry.attempts` (Counter, tagged with `ydb.retry.outcome` ∈
    `{success, retried, non_retryable, exhausted}`)
  - `ydb.retry.duration` (Histogram, end-to-end loop including backoffs)

  Observable instruments fed by a per-`DriverIdentity` state registry:
  - `ydb.driver.connection.count` (`ObservableUpDownCounter`, tagged with
    `ydb.connection.state` ∈ `{live, pessimized}`)
  - `ydb.query.session.count` (`ObservableUpDownCounter`, tagged with
    `ydb.session.state` ∈ `{idle, acquired, creating}`)
  - `ydb.query.session.acquire.pending` (`ObservableUpDownCounter`)
  - `ydb.query.session.max` / `ydb.query.session.min` (`ObservableGauge`)

  All histograms ship with explicit bucket boundaries via OTel `advice`
  so the out-of-the-box distribution is usable without configuration —
  the SDK default (`[0, 5, 10, 25, …, 10000]`, ms-oriented) would collapse
  every `unit: 's'` recording into the first slot.

  **Configuration.** Two package-specific knobs; everything else is
  controlled at the OTel SDK level (Sampler / View / Resource / Exporter):
  - `captureQueryText` (default `false`) — include the raw YQL text as
    `db.query.text`. Off by default because query text may carry PII.
  - `emitAcquireSessionSpan` (default `false`) — emit `ydb.AcquireSession`
    spans. Off by default; warm-pool acquires are sub-ms and only add
    noise. Turn on to debug session-pool starvation.

  See `packages/telemetry/README.md` for the full attribute and metric
  catalogue, plus recipes for Sampler / View / Resource / OTLP exporter
  wiring.

  Acknowledgements: thanks to @hedgehogushka for the initial spike in
  [#601](https://github.com/ydb-platform/ydb-js-sdk/pull/601), which
  mapped out the problem space and informed the final design.
