# @ydbjs/grpc

## 7.0.0-alpha.0

### Minor Changes

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`23ff0a7`](https://github.com/ydb-platform/ydb-js-sdk/commit/23ff0a74e65fa0b70f04ef0768299e285c989c0d) Thanks [@github-actions](https://github.com/apps/github-actions)! - Allow request serializers to return a readonly array of byte segments. Send the segments as one gRPC message without combining them into a new buffer, validate their total size before writing, and respect HTTP/2 backpressure between segments.

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`23ff0a7`](https://github.com/ydb-platform/ydb-js-sdk/commit/23ff0a74e65fa0b70f04ef0768299e285c989c0d) Thanks [@github-actions](https://github.com/apps/github-actions)! - Add a standalone HTTP/2 gRPC client with Promise unary calls, AsyncIterable streams, deadlines, cancellation, metadata, TLS, backpressure, GOAWAY handling, and bounded framing. Request headers and bodies are written separately without an extra payload copy.

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`23ff0a7`](https://github.com/ydb-platform/ydb-js-sdk/commit/23ff0a74e65fa0b70f04ef0768299e285c989c0d) Thanks [@github-actions](https://github.com/apps/github-actions)! - Add a typed HTTP/2 gRPC server with Promise and AsyncIterable handlers, cancellation, deadlines, metadata, TLS, and backpressure. Synchronous disposal cancels active calls; explicit close drains accepted calls. Invalid response metadata fails only its RPC, and deadlines reset incomplete response messages instead of sending malformed gRPC responses.

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Distinguish local protocol failures and HTTP/2 transport failures from server gRPC statuses. Stop retrying deterministic message-size and encoding failures ([#586](https://github.com/ydb-platform/ydb-js-sdk/issues/586)), and require idempotency before retrying ambiguous INTERNAL statuses or transport overload resets. Preserve the caller's cancellation reason and notify retry observers for attempts without backoff.

### Patch Changes

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`23ff0a7`](https://github.com/ydb-platform/ydb-js-sdk/commit/23ff0a74e65fa0b70f04ef0768299e285c989c0d) Thanks [@github-actions](https://github.com/apps/github-actions)! - Stop processing response trailers when a header observer closes or disposes the client. Report cancellation once and do not invoke trailer observers after shutdown.

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`23ff0a7`](https://github.com/ydb-platform/ydb-js-sdk/commit/23ff0a74e65fa0b70f04ef0768299e285c989c0d) Thanks [@github-actions](https://github.com/apps/github-actions)! - Preserve completed responses before malformed frame errors and after terminal trailers followed by HTTP/2 resets. Preserve repeated text trailer values. Reject service definitions with the reserved `close` method name and timer settings above Node's maximum delay.

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`23ff0a7`](https://github.com/ydb-platform/ydb-js-sdk/commit/23ff0a74e65fa0b70f04ef0768299e285c989c0d) Thanks [@github-actions](https://github.com/apps/github-actions)! - Terminate server connections through their owned sockets during immediate shutdown. Avoid destroying the same HTTP/2 session again while a peer cancellation is already closing it.

  Classify synthetic CANCEL during socket loss as UNAVAILABLE even before the runtime marks the HTTP/2 session destroyed. Preserve a server CANCEL on a healthy connection draining after graceful GOAWAY.

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Require patched Node.js releases: ^22.23.5 || ^24.22.3 || >=26.13.1. Node.js 20 and unsupported odd-numbered release lines are no longer supported.
- Updated dependencies [[`23ff0a7`](https://github.com/ydb-platform/ydb-js-sdk/commit/23ff0a74e65fa0b70f04ef0768299e285c989c0d), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25)]:
  - @ydbjs/abortable@7.0.0-alpha.0
