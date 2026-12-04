# @ydbjs/api

## 6.1.0

### Minor Changes

- [#835](https://github.com/ydb-platform/ydb-js-sdk/pull/835) [`f7deca6`](https://github.com/ydb-platform/ydb-js-sdk/commit/f7deca642c6ad1db813cdb19355455b12e9877b4) Thanks [@polRk](https://github.com/polRk)! - Refresh the generated YDB protocol bindings. Discovery exposes snapshot hashes and pile state, Query exposes affected-row statistics and commit timestamps, and Topic exposes deduplication settings.

  Some applications using raw TypeScript message types need source changes. Complete message literals now require new fields, such as `ListEndpointsRequest.snapshotHash`. Use `create(ListEndpointsRequestSchema, { database })` to fill protocol defaults. Exhaustive switches over transaction modes and other expanded oneofs need cases for the new alternatives.

  The generator now declares optional fields with an explicit `| undefined`. With `exactOptionalPropertyTypes`, a function accepting an existing message as `{ dataCenterNum?: number }` must also accept `undefined` or narrow the field before passing it on.

### Patch Changes

- [#820](https://github.com/ydb-platform/ydb-js-sdk/pull/820) [`8d41ffd`](https://github.com/ydb-platform/ydb-js-sdk/commit/8d41ffd59f33973ff0d45a2b6425a299da906b15) Thanks [@polRk](https://github.com/polRk)! - Install the protobuf and gRPC generator tools from their own lockfile when running `npm run generate` in the SDK repository.

- [#817](https://github.com/ydb-platform/ydb-js-sdk/pull/817) [`3fbb4e7`](https://github.com/ydb-platform/ydb-js-sdk/commit/3fbb4e7143898d19f58a1b2df9aa6c3d685d70eb) Thanks [@polRk](https://github.com/polRk)! - Refresh the v6 runtime dependencies. The SDK keeps its ES2022 compilation target for best-effort Node.js 20.19 compatibility. The affected SDK packages use Protobuf-ES 2.13, nice-grpc 2.2, and patched grpc-js 1.14.7. Telemetry uses the maintained OpenTelemetry SDK 2 line with API 1.9, and the LangChain adapter requires `@langchain/core >=1.1.29 <2` so consumers can install the patched UUID dependency. Value updates its date libraries and removes its unused decimal proposal package.

## 6.0.7

### Patch Changes

- [#623](https://github.com/ydb-platform/ydb-js-sdk/pull/623) [`f78bc01`](https://github.com/ydb-platform/ydb-js-sdk/commit/f78bc017482c2acb60a28f12c83eebd21569de63) Thanks [@polRk](https://github.com/polRk)! - Bump `@bufbuild/protobuf` from `2.10.1` to `2.12.0`.

## 6.0.6

### Patch Changes

- [#559](https://github.com/ydb-platform/ydb-js-sdk/pull/559) [`ff96fe6`](https://github.com/ydb-platform/ydb-js-sdk/commit/ff96fe6a731269be1d093f60970a0b926c103076) Thanks [@vgvoleg](https://github.com/vgvoleg)! - Sync latest protospecs

## 6.0.5

### Patch Changes

- Reduce npm package size by limiting published files to dist, README.md, and CHANGELOG.md only

## 6.0.4

### Patch Changes

- cb0db2f: Update dependencies

## 6.0.3

## 6.0.2

## 6.0.1
