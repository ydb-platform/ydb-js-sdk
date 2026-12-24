# @ydbjs/abortable

## 6.2.1

### Patch Changes

- [#848](https://github.com/ydb-platform/ydb-js-sdk/pull/848) [`49090cb`](https://github.com/ydb-platform/ydb-js-sdk/commit/49090cb4e2d318bca5309da16003ffd657b03cf0) Thanks [@polRk](https://github.com/polRk)! - Honor caller cancellation when another listener stops propagation of the abort event.

## 6.2.0

### Minor Changes

- [#761](https://github.com/ydb-platform/ydb-js-sdk/pull/761) [`acfa4e2`](https://github.com/ydb-platform/ydb-js-sdk/commit/acfa4e273a24a72ddb65fe853cca59c911e8f95b) Thanks [@polRk](https://github.com/polRk)! - Add cancellable queue reads and terminal transitions to the FSM runtime while preserving the v6 effect handle. Provide promise capabilities through withResolvers on all supported runtimes.

- [#821](https://github.com/ydb-platform/ydb-js-sdk/pull/821) [`a2fc8c7`](https://github.com/ydb-platform/ydb-js-sdk/commit/a2fc8c71468a1173f3ca7ef98114e3347cfb9cef) Thanks [@polRk](https://github.com/polRk)! - Allow an optional signal in `abortable(signal, promise)`. Passing `undefined` returns the supplied promise directly. Credentials providers and graceful shutdown use the same cancellation behavior.

### Patch Changes

- [#769](https://github.com/ydb-platform/ydb-js-sdk/pull/769) [`671b893`](https://github.com/ydb-platform/ydb-js-sdk/commit/671b893de9a4d40a41131cc7ddb7bd833c148869) Thanks [@polRk](https://github.com/polRk)! - Detach all source listeners as soon as a linked signal aborts. Leadership uses this cleanup when a lease ends or its session closes.

- [#761](https://github.com/ydb-platform/ydb-js-sdk/pull/761) [`1d46127`](https://github.com/ydb-platform/ydb-js-sdk/commit/1d4612732bef9b689d38f98ee72edefa595b2566) Thanks [@polRk](https://github.com/polRk)! - Import QueryClient from `@ydbjs/query/client` to execute or stream queries within retry-scoped session and transaction callbacks on the v6 transport. The root entry point retains the tagged SQL API.

  Observe an already-started promise when its caller cancels before the wait begins.

## 6.1.0

### Minor Changes

- [#571](https://github.com/ydb-platform/ydb-js-sdk/pull/571) [`e01a6ca`](https://github.com/ydb-platform/ydb-js-sdk/commit/e01a6cac50aaf211022038215d5c0a606a84892e) Thanks [@polRk](https://github.com/polRk)! - Add linkSignals utility and simplify abortable implementation
  - Add new `linkSignals` function to combine multiple AbortSignal instances
  - Simplify abortable implementation to use native AbortSignal API
  - Improve type safety and reduce code complexity
  - Add comprehensive tests for signal linking and cleanup

## 6.0.5

### Patch Changes

- Reduce npm package size by limiting published files to dist, README.md, and CHANGELOG.md only

## 6.0.4

## 6.0.3

## 6.0.2

## 6.0.1
