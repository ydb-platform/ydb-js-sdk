# @ydbjs/coordination

## 6.3.1

### Patch Changes

- [#853](https://github.com/ydb-platform/ydb-js-sdk/pull/853) [`a102b1f`](https://github.com/ydb-platform/ydb-js-sdk/commit/a102b1fe41cb1c9e2f8c6ad656c5a296de5c23fc) Thanks [@polRk](https://github.com/polRk)! - Clarify how to observe the elected owner’s data and updates published to the semaphore.

- [#877](https://github.com/ydb-platform/ydb-js-sdk/pull/877) [`70dec01`](https://github.com/ydb-platform/ydb-js-sdk/commit/70dec01ab08e568c829cd7c906ce5c8459d82715) Thanks [@polRk](https://github.com/polRk)! - Correct public examples for retry budgets, session ownership, logger and error imports, and Drizzle prepared queries.
- Updated dependencies [[`49090cb`](https://github.com/ydb-platform/ydb-js-sdk/commit/49090cb4e2d318bca5309da16003ffd657b03cf0), [`70dec01`](https://github.com/ydb-platform/ydb-js-sdk/commit/70dec01ab08e568c829cd7c906ce5c8459d82715)]:
  - @ydbjs/abortable@6.2.1
  - @ydbjs/core@6.3.3
  - @ydbjs/retry@6.3.3
  - @ydbjs/debug@6.0.7
  - @ydbjs/error@6.0.8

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
