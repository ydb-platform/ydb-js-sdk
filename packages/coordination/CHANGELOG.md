# @ydbjs/coordination

## 7.0.0-alpha.2

### Patch Changes

- [#990](https://github.com/ydb-platform/ydb-js-sdk/pull/990) [`d19be8d`](https://github.com/ydb-platform/ydb-js-sdk/commit/d19be8d3c36204d8ad0c43576609c1e06fa3f4b4) Thanks [@polRk](https://github.com/polRk)! - Withdraw cancelled semaphore, mutex and election requests so they cannot silently acquire ownership later. Acknowledged acquisitions still return their lease. A new claim on the same session and name waits for any in-flight release.

- [#988](https://github.com/ydb-platform/ydb-js-sdk/pull/988) [`b6e7720`](https://github.com/ydb-platform/ydb-js-sdk/commit/b6e77202602f3f4954aa625d355faf4c3e891e22) Thanks [@polRk](https://github.com/polRk)! - Fix a hang in `session.close()` and async disposal when a coordination session is waiting to reconnect or for the server to accept a stream.

- [#989](https://github.com/ydb-platform/ydb-js-sdk/pull/989) [`da83c5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/da83c5cef490a84d638e67d0e29486930b15c07a) Thanks [@polRk](https://github.com/polRk)! - Expire a coordination session when its recovery window elapses during a reconnect handshake. The same deadline now covers all retry delays and handshake attempts until the server confirms the session.

## 7.0.0-alpha.1

### Patch Changes

- [#755](https://github.com/ydb-platform/ydb-js-sdk/pull/755) [`567a368`](https://github.com/ydb-platform/ydb-js-sdk/commit/567a368621ed7d322c61c1c77030ec9076bf8997) Thanks [@polRk](https://github.com/polRk)! - Export CoordinationNodeConfig and CoordinationNodeDescription from the package root so consumers can name node-operation types in their public declarations.

- [#755](https://github.com/ydb-platform/ydb-js-sdk/pull/755) [`567a368`](https://github.com/ydb-platform/ydb-js-sdk/commit/567a368621ed7d322c61c1c77030ec9076bf8997) Thanks [@polRk](https://github.com/polRk)! - Correct public examples for credentials, diagnostics, Topic and Coordination lifetimes. Document session cancellation and explicit setup without promising unsupported behavior.
- Updated dependencies [[`567a368`](https://github.com/ydb-platform/ydb-js-sdk/commit/567a368621ed7d322c61c1c77030ec9076bf8997)]:
  - @ydbjs/api@7.0.0-alpha.2
  - @ydbjs/fsm@7.0.0-alpha.1
  - @ydbjs/core@7.0.0-alpha.2
  - @ydbjs/debug@7.0.0-alpha.1
  - @ydbjs/error@7.0.0-alpha.1

## 7.0.0-alpha.0

### Major Changes

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Connect SDK services to `@ydbjs/grpc` and remove nice-grpc and grpc-js from the workspace. Service methods retain Promise results and AsyncIterable request/response streams, with AbortSignal cancellation and backpressure. Requires Node.js 22.15 or later supported by the SDK.

  Use `createServiceClient(service, transport)` for standalone calls. `Driver.createClient` retains discovery and node selection; `createPinnedClient` explicitly awaits endpoint pin acquisition. Configure TLS, message limits, and HTTP/2 windows through `transportOptions`. The transport does not replay RPCs or duplicate YDB balancing and retry policies.

  Call options accept plain metadata records, signals, absolute deadlines, and header/trailer/status observers. `RpcError` carries code, details, and trailing metadata; `MessageSizeError` identifies permanent local size-limit failures. Query metadata events expose the same record format. Register `addMetadataHook` before constructing Driver to add tracing headers. Credential providers supply `getToken`; Driver handles authentication and mandatory headers without middleware or interceptor adapters.

  High-level TopicWriter, TopicReader, query, and coordination operations retain their APIs. Generated API definitions remain independent of the transport at runtime. Request framing sends the header and serialized body separately, avoiding the payload copy used to prepend a gRPC frame header.

  Preserve explicit TLS server names when discovery provides no override, and avoid logging raw driver options.

  Preserve explicit gRPC endpoint ports when selecting TLS, including mixed-case URL schemes. Merge repeated case-insensitive call metadata values while keeping required driver headers authoritative over caller metadata and hooks.

### Patch Changes

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Stop coordination sessions immediately on destroy, clear pending watch notifications and timers, and reject further operations. Support synchronous disposal while preserving graceful close and async disposal through SessionStop acknowledgment. Preserve acknowledged semaphore ownership when only the acquisition's caller signal is cancelled; return its lease for explicit release or disposal.

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Require patched Node.js releases: ^22.23.5 || ^24.22.3 || >=26.13.1. Node.js 20 and unsupported odd-numbered release lines are no longer supported.

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Upgrade protobuf to 2.16.0 to reduce temporary allocations during serialization and parsing.

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Refresh compatible dependency versions and remove unused runtime packages. Include the `ms` types required by the Topic reader's published declarations.

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Allow protobuf 2.x from 2.16.0 so applications can share the same runtime with the SDK. The workspace lockfile uses protobuf 2.17.0. Update telemetry to OpenTelemetry instrumentation 0.302.x and semantic conventions 1.45.x, compatible with the OpenTelemetry 3.x SDK.
- Updated dependencies [[`23ff0a7`](https://github.com/ydb-platform/ydb-js-sdk/commit/23ff0a74e65fa0b70f04ef0768299e285c989c0d), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`23ff0a7`](https://github.com/ydb-platform/ydb-js-sdk/commit/23ff0a74e65fa0b70f04ef0768299e285c989c0d), [`23ff0a7`](https://github.com/ydb-platform/ydb-js-sdk/commit/23ff0a74e65fa0b70f04ef0768299e285c989c0d), [`23ff0a7`](https://github.com/ydb-platform/ydb-js-sdk/commit/23ff0a74e65fa0b70f04ef0768299e285c989c0d), [`23ff0a7`](https://github.com/ydb-platform/ydb-js-sdk/commit/23ff0a74e65fa0b70f04ef0768299e285c989c0d), [`23ff0a7`](https://github.com/ydb-platform/ydb-js-sdk/commit/23ff0a74e65fa0b70f04ef0768299e285c989c0d), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`23ff0a7`](https://github.com/ydb-platform/ydb-js-sdk/commit/23ff0a74e65fa0b70f04ef0768299e285c989c0d), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25)]:
  - @ydbjs/abortable@7.0.0-alpha.0
  - @ydbjs/api@7.0.0-alpha.0
  - @ydbjs/core@7.0.0-alpha.0
  - @ydbjs/fsm@7.0.0-alpha.0
  - @ydbjs/grpc@7.0.0-alpha.0
  - @ydbjs/error@7.0.0-alpha.0
  - @ydbjs/debug@7.0.0-alpha.0

## 6.3.0

### Minor Changes

- [#769](https://github.com/ydb-platform/ydb-js-sdk/pull/769) [`d7f5237`](https://github.com/ydb-platform/ydb-js-sdk/commit/d7f52376f3e1dc74eb78907c44eb55efb9ba5f7e) Thanks [@polRk](https://github.com/polRk)! - Emit the session termination reason on a leadership signal when its coordination session closes or expires. Expose that session lifetime as Semaphore.sessionSignal.

- [#764](https://github.com/ydb-platform/ydb-js-sdk/pull/764) [`cea478d`](https://github.com/ydb-platform/ydb-js-sdk/commit/cea478d0e08bdb862794742bbcd449fa7a3bf640) Thanks [@polRk](https://github.com/polRk)! - Keep persistent session iterators responsive when a session expires or the caller cancels between iterations. Synchronous session disposal and destroy cancel pending work immediately and discard queued watch notifications. Asynchronous disposal waits for graceful shutdown.

### Patch Changes

- [#769](https://github.com/ydb-platform/ydb-js-sdk/pull/769) [`71462c2`](https://github.com/ydb-platform/ydb-js-sdk/commit/71462c2b85c224877607ab521900833f457a23c8) Thanks [@polRk](https://github.com/polRk)! - Wake an idle semaphore watch when its caller cancels, keep existing observation active when a replacement is already cancelled, and preserve ownership handles when release or resignation was cancelled before it started.

- [#769](https://github.com/ydb-platform/ydb-js-sdk/pull/769) [`671b893`](https://github.com/ydb-platform/ydb-js-sdk/commit/671b893de9a4d40a41131cc7ddb7bd833c148869) Thanks [@polRk](https://github.com/polRk)! - Detach all source listeners as soon as a linked signal aborts. Leadership uses this cleanup when a lease ends or its session closes.

- [#817](https://github.com/ydb-platform/ydb-js-sdk/pull/817) [`3fbb4e7`](https://github.com/ydb-platform/ydb-js-sdk/commit/3fbb4e7143898d19f58a1b2df9aa6c3d685d70eb) Thanks [@polRk](https://github.com/polRk)! - Refresh the v6 runtime dependencies. The SDK keeps its ES2022 compilation target for best-effort Node.js 20.19 compatibility. The affected SDK packages use Protobuf-ES 2.13, nice-grpc 2.2, and patched grpc-js 1.14.7. Telemetry uses the maintained OpenTelemetry SDK 2 line with API 1.9, and the LangChain adapter requires `@langchain/core >=1.1.29 <2` so consumers can install the patched UUID dependency. Value updates its date libraries and removes its unused decimal proposal package.

- [#821](https://github.com/ydb-platform/ydb-js-sdk/pull/821) [`a2fc8c7`](https://github.com/ydb-platform/ydb-js-sdk/commit/a2fc8c71468a1173f3ca7ef98114e3347cfb9cef) Thanks [@polRk](https://github.com/polRk)! - Allow an optional signal in `abortable(signal, promise)`. Passing `undefined` returns the supplied promise directly. Credentials providers and graceful shutdown use the same cancellation behavior.
- Updated dependencies [[`8d41ffd`](https://github.com/ydb-platform/ydb-js-sdk/commit/8d41ffd59f33973ff0d45a2b6425a299da906b15), [`acfa4e2`](https://github.com/ydb-platform/ydb-js-sdk/commit/acfa4e273a24a72ddb65fe853cca59c911e8f95b), [`671b893`](https://github.com/ydb-platform/ydb-js-sdk/commit/671b893de9a4d40a41131cc7ddb7bd833c148869), [`06416c4`](https://github.com/ydb-platform/ydb-js-sdk/commit/06416c4d1f9d54fe4cf739199f1cf4e59dbccad4), [`57edba4`](https://github.com/ydb-platform/ydb-js-sdk/commit/57edba47b20da505b4a8783593e9a20d9261150a), [`f7deca6`](https://github.com/ydb-platform/ydb-js-sdk/commit/f7deca642c6ad1db813cdb19355455b12e9877b4), [`1d46127`](https://github.com/ydb-platform/ydb-js-sdk/commit/1d4612732bef9b689d38f98ee72edefa595b2566), [`3fbb4e7`](https://github.com/ydb-platform/ydb-js-sdk/commit/3fbb4e7143898d19f58a1b2df9aa6c3d685d70eb), [`a2fc8c7`](https://github.com/ydb-platform/ydb-js-sdk/commit/a2fc8c71468a1173f3ca7ef98114e3347cfb9cef), [`60ac6db`](https://github.com/ydb-platform/ydb-js-sdk/commit/60ac6db736183abae49e30500a6e9036505820b7), [`9aa00ff`](https://github.com/ydb-platform/ydb-js-sdk/commit/9aa00ff51e248428ce134d9184570fbae3f52565)]:
  - @ydbjs/api@6.1.0
  - @ydbjs/abortable@6.2.0
  - @ydbjs/fsm@6.2.0
  - @ydbjs/core@6.3.2
  - @ydbjs/debug@6.0.6
  - @ydbjs/error@6.0.7
  - @ydbjs/retry@6.3.1

## 6.2.1

### Patch Changes

- [#623](https://github.com/ydb-platform/ydb-js-sdk/pull/623) [`f78bc01`](https://github.com/ydb-platform/ydb-js-sdk/commit/f78bc017482c2acb60a28f12c83eebd21569de63) Thanks [@polRk](https://github.com/polRk)! - Bump `@bufbuild/protobuf` from `2.10.1` to `2.12.0`.

- Updated dependencies [[`f78bc01`](https://github.com/ydb-platform/ydb-js-sdk/commit/f78bc017482c2acb60a28f12c83eebd21569de63)]:
  - @ydbjs/api@6.0.7
  - @ydbjs/core@6.3.1
  - @ydbjs/error@6.0.6

## 6.2.0

### Minor Changes

- [#578](https://github.com/ydb-platform/ydb-js-sdk/pull/578) [`96137cb`](https://github.com/ydb-platform/ydb-js-sdk/commit/96137cb138718902e83cc2539e8320492f9bdbf0) Thanks [@polRk](https://github.com/polRk)! - Refactor coordination session architecture and signal contracts
  - Clean up file structure: delete dead files (session-stream, session-utils), merge node-runtime into node.ts, move try-acquire to errors.ts, move transport FSM into session-state.ts
  - Fix signal ownership: session owns its own AbortController (not delegated to transport), lease owns its own AbortController (not linked to session)
  - Add typed error classes: SessionClosedError, SessionExpiredError, LeaseReleasedError, LeaderChangedError, ObservationEndedError — all exported for instanceof checks
  - Simplify Lease: single #releasePromise pattern, delegates release to Semaphore.release()
  - Simplify Mutex: Lock is now a type alias for Lease (was empty subclass)
  - Simplify Election: accepts Semaphore directly (no longer knows about transport)
  - Move client to SessionTransport constructor (was passed on every connect)
  - Remove emit_error effect (redundant with mark_expired)
  - Remove waitReady proxy from SessionRuntime (use transport.waitReady directly)
  - Use Promise.withResolvers throughout (project convention)
  - Add integration tests for session lifecycle, lease signals, and user signal cancellation
  - Add e2e tests for race conditions, misuse scenarios, and typed error contracts

## 6.1.0

### Minor Changes

- [#566](https://github.com/ydb-platform/ydb-js-sdk/pull/566) [`db52b29`](https://github.com/ydb-platform/ydb-js-sdk/commit/db52b293438265970beb90bea5d423c7afa82ad7) Thanks [@polRk](https://github.com/polRk)! - Add coordination package with distributed semaphores support
  - Implement coordination node management (create, alter, drop, describe)
  - Add distributed semaphores with acquire/release operations
  - Support automatic session lifecycle with keep-alive and reconnection
  - Provide `watch()` method with AsyncIterable for semaphore monitoring
  - Include automatic session recreation on session expiring
  - Add examples for leader election, service discovery, and configuration publication

### Patch Changes

- Updated dependencies [[`9f0f297`](https://github.com/ydb-platform/ydb-js-sdk/commit/9f0f29766a83626f649580611cc676dea9f89d38)]:
  - @ydbjs/fsm@6.1.0
