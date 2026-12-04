# @ydbjs/fsm

## 6.2.0

### Minor Changes

- [#761](https://github.com/ydb-platform/ydb-js-sdk/pull/761) [`acfa4e2`](https://github.com/ydb-platform/ydb-js-sdk/commit/acfa4e273a24a72ddb65fe853cca59c911e8f95b) Thanks [@polRk](https://github.com/polRk)! - Add cancellable queue reads and terminal transitions to the FSM runtime while preserving the v6 effect handle. Provide promise capabilities through withResolvers on all supported runtimes.

### Patch Changes

- [#831](https://github.com/ydb-platform/ydb-js-sdk/pull/831) [`57edba4`](https://github.com/ydb-platform/ydb-js-sdk/commit/57edba47b20da505b4a8783593e9a20d9261150a) Thanks [@polRk](https://github.com/polRk)! - Deprecate lifecycle methods on the runtime passed to effect handlers. Use terminal transitions for graceful completion and the owning machine for ingestion and shutdown.
- Updated dependencies [[`acfa4e2`](https://github.com/ydb-platform/ydb-js-sdk/commit/acfa4e273a24a72ddb65fe853cca59c911e8f95b), [`671b893`](https://github.com/ydb-platform/ydb-js-sdk/commit/671b893de9a4d40a41131cc7ddb7bd833c148869), [`1d46127`](https://github.com/ydb-platform/ydb-js-sdk/commit/1d4612732bef9b689d38f98ee72edefa595b2566), [`a2fc8c7`](https://github.com/ydb-platform/ydb-js-sdk/commit/a2fc8c71468a1173f3ca7ef98114e3347cfb9cef)]:
  - @ydbjs/abortable@6.2.0

## 6.1.1

### Patch Changes

- [`85df091`](https://github.com/ydb-platform/ydb-js-sdk/commit/85df0919b73532791c479fa8c2b397bfc8b8bab8) Thanks [@polRk](https://github.com/polRk)! - Fix memory leak in event ingestion caused by `AbortSignal.any()`

  `AbortSignal.any()` registers event listeners on all source signals but never removes them, leading to a listener leak every time an event source is ingested. Replace it with `linkSignals` from `@ydbjs/abortable@^6.1.0`, which uses `Symbol.dispose` to clean up listeners when the ingestion task completes.

  Additional improvements:
  - Use `combined.signal` instead of `combined` directly for abort checks (correct API usage)
  - Separate abort signal checks from internal state checks for better readability and clearer control flow

## 6.1.0

### Minor Changes

- [#566](https://github.com/ydb-platform/ydb-js-sdk/pull/566) [`9f0f297`](https://github.com/ydb-platform/ydb-js-sdk/commit/9f0f29766a83626f649580611cc676dea9f89d38) Thanks [@polRk](https://github.com/polRk)! - Add new `@ydbjs/fsm` runtime package for async-first finite state machines in YDB JS SDK.
  - Introduce reusable runtime with single-writer event processing
  - Support typed transitions and effect handler maps
  - Add async source ingestion and runtime output as `AsyncIterable`
  - Add lifecycle controls: `close` (graceful) and `destroy` (hard shutdown)
  - Add package tests, design document, and runnable example in `examples/fsm`
