# @ydbjs/topic

## 6.2.0

### Minor Changes

- [#761](https://github.com/ydb-platform/ydb-js-sdk/pull/761) [`e219948`](https://github.com/ydb-platform/ydb-js-sdk/commit/e219948b0dbed0b7059646d4ad43ac22fc3e4723) Thanks [@polRk](https://github.com/polRk)! - Use the same Topic writer for delivery, flush and reconnects. The deprecated `@ydbjs/topic/writer2` entry aliases `TopicWriter` from `@ydbjs/topic` and accepts `producerId`. The experimental XState `WriterMachine` export is removed.

- [#761](https://github.com/ydb-platform/ydb-js-sdk/pull/761) [`6c0b28c`](https://github.com/ydb-platform/ydb-js-sdk/commit/6c0b28cd1d69ef76d245d76a14f4b2e611f7f775) Thanks [@polRk](https://github.com/polRk)! - Resume pending commits across reader reconnects. Stop transactional delivery before staging consumer offsets and reject unresolved gaps instead of acknowledging skipped data.

### Patch Changes

- [#769](https://github.com/ydb-platform/ydb-js-sdk/pull/769) [`5d04b16`](https://github.com/ydb-platform/ydb-js-sdk/commit/5d04b165d273d008b4eabac9cef912274f943e3c) Thanks [@polRk](https://github.com/polRk)! - Avoid repeatedly scanning acknowledged-range candidates when a batch of sparse offsets is committed while previous acknowledgments are pending.

- [#817](https://github.com/ydb-platform/ydb-js-sdk/pull/817) [`3fbb4e7`](https://github.com/ydb-platform/ydb-js-sdk/commit/3fbb4e7143898d19f58a1b2df9aa6c3d685d70eb) Thanks [@polRk](https://github.com/polRk)! - Refresh the v6 runtime dependencies. The SDK keeps its ES2022 compilation target for best-effort Node.js 20.19 compatibility. The affected SDK packages use Protobuf-ES 2.13, nice-grpc 2.2, and patched grpc-js 1.14.7. Telemetry uses the maintained OpenTelemetry SDK 2 line with API 1.9, and the LangChain adapter requires `@langchain/core >=1.1.29 <2` so consumers can install the patched UUID dependency. Value updates its date libraries and removes its unused decimal proposal package.

- [#821](https://github.com/ydb-platform/ydb-js-sdk/pull/821) [`a2fc8c7`](https://github.com/ydb-platform/ydb-js-sdk/commit/a2fc8c71468a1173f3ca7ef98114e3347cfb9cef) Thanks [@polRk](https://github.com/polRk)! - Allow an optional signal in `abortable(signal, promise)`. Passing `undefined` returns the supplied promise directly. Credentials providers and graceful shutdown use the same cancellation behavior.
- Updated dependencies [[`8d41ffd`](https://github.com/ydb-platform/ydb-js-sdk/commit/8d41ffd59f33973ff0d45a2b6425a299da906b15), [`acfa4e2`](https://github.com/ydb-platform/ydb-js-sdk/commit/acfa4e273a24a72ddb65fe853cca59c911e8f95b), [`671b893`](https://github.com/ydb-platform/ydb-js-sdk/commit/671b893de9a4d40a41131cc7ddb7bd833c148869), [`06416c4`](https://github.com/ydb-platform/ydb-js-sdk/commit/06416c4d1f9d54fe4cf739199f1cf4e59dbccad4), [`75566f4`](https://github.com/ydb-platform/ydb-js-sdk/commit/75566f47aeb24521575d86b20ea365c206db5c09), [`57edba4`](https://github.com/ydb-platform/ydb-js-sdk/commit/57edba47b20da505b4a8783593e9a20d9261150a), [`f7deca6`](https://github.com/ydb-platform/ydb-js-sdk/commit/f7deca642c6ad1db813cdb19355455b12e9877b4), [`1d46127`](https://github.com/ydb-platform/ydb-js-sdk/commit/1d4612732bef9b689d38f98ee72edefa595b2566), [`3fbb4e7`](https://github.com/ydb-platform/ydb-js-sdk/commit/3fbb4e7143898d19f58a1b2df9aa6c3d685d70eb), [`a2fc8c7`](https://github.com/ydb-platform/ydb-js-sdk/commit/a2fc8c71468a1173f3ca7ef98114e3347cfb9cef), [`e8f2a8f`](https://github.com/ydb-platform/ydb-js-sdk/commit/e8f2a8fd8b2e0e7bb8333050ff6a19feb6ddb5ea), [`60ac6db`](https://github.com/ydb-platform/ydb-js-sdk/commit/60ac6db736183abae49e30500a6e9036505820b7), [`9aa00ff`](https://github.com/ydb-platform/ydb-js-sdk/commit/9aa00ff51e248428ce134d9184570fbae3f52565), [`2fa93e1`](https://github.com/ydb-platform/ydb-js-sdk/commit/2fa93e1c744e1fb1073b592daed3efa8de5e3b74), [`9734afe`](https://github.com/ydb-platform/ydb-js-sdk/commit/9734afe5f3bf2bcd6f3d7cba13f6d2129fa12f32), [`62c26bf`](https://github.com/ydb-platform/ydb-js-sdk/commit/62c26bf4da206d33418df01b0f1ceab60abf5148), [`1635a0a`](https://github.com/ydb-platform/ydb-js-sdk/commit/1635a0a35be8f4a38ef79cc0f770351507c5ae2a)]:
  - @ydbjs/api@6.1.0
  - @ydbjs/abortable@6.2.0
  - @ydbjs/fsm@6.2.0
  - @ydbjs/core@6.3.2
  - @ydbjs/value@6.0.9
  - @ydbjs/debug@6.0.6
  - @ydbjs/error@6.0.7
  - @ydbjs/retry@6.3.1

## 6.1.4

### Patch Changes

- [#623](https://github.com/ydb-platform/ydb-js-sdk/pull/623) [`f78bc01`](https://github.com/ydb-platform/ydb-js-sdk/commit/f78bc017482c2acb60a28f12c83eebd21569de63) Thanks [@polRk](https://github.com/polRk)! - Bump `@bufbuild/protobuf` from `2.10.1` to `2.12.0`.

- Updated dependencies [[`f78bc01`](https://github.com/ydb-platform/ydb-js-sdk/commit/f78bc017482c2acb60a28f12c83eebd21569de63)]:
  - @ydbjs/api@6.0.7
  - @ydbjs/core@6.3.1
  - @ydbjs/error@6.0.6
  - @ydbjs/value@6.0.8

## 6.1.3

### Patch Changes

- [#603](https://github.com/ydb-platform/ydb-js-sdk/pull/603) [`8d40d0d`](https://github.com/ydb-platform/ydb-js-sdk/commit/8d40d0d1bb5908e011adba7372cdf64639fc8234) Thanks [@copilot-swe-agent](https://github.com/apps/copilot-swe-agent)! - Preserve `createdAt`, `writtenAt`, and `metadataItems` on `TopicMessage` when constructed from options. Previously the constructor dropped these fields, so messages produced by readers always exposed them as `undefined`.

- Updated dependencies [[`efa7adf`](https://github.com/ydb-platform/ydb-js-sdk/commit/efa7adf9e1346388a4358f3e1bf8a8ac5c85419b), [`fa32650`](https://github.com/ydb-platform/ydb-js-sdk/commit/fa32650b5393052e5802126f114355b9d3720448), [`b8b5ef5`](https://github.com/ydb-platform/ydb-js-sdk/commit/b8b5ef56b600cec4261680a5b211f4c2dd81259f), [`17d1020`](https://github.com/ydb-platform/ydb-js-sdk/commit/17d10200b0dbd1dd0d48041bf377f91dc1a15d75)]:
  - @ydbjs/core@6.2.0
  - @ydbjs/retry@6.3.0

## 6.1.2

### Patch Changes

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

- Updated dependencies [[`9123c13`](https://github.com/ydb-platform/ydb-js-sdk/commit/9123c13199871cb994ce146ccc2e83c2edf10399)]:
  - @ydbjs/retry@6.1.0

## 6.1.1

### Patch Changes

- [#554](https://github.com/ydb-platform/ydb-js-sdk/pull/554) [`85b2ea0`](https://github.com/ydb-platform/ydb-js-sdk/commit/85b2ea05092e96943ccc2ed2fe1164d67345a910) Thanks [@polRk](https://github.com/polRk)! - Fix commit hanging indefinitely when there's a gap between committedOffset and first available message offset (e.g., due to retention policy deleting old messages).

## 6.1.0

### Minor Changes

- [#545](https://github.com/ydb-platform/ydb-js-sdk/pull/545) [`4a8ebba`](https://github.com/ydb-platform/ydb-js-sdk/commit/4a8ebba603527b10a9ffa9f1f7be244a99c72451) Thanks [@polRk](https://github.com/polRk)! - Fix seqNo renumbering bug in both writer implementations and simplify TopicWriter API.

  **Bug fix:**
  - Fixed issue where messages written before session initialization were not renumbered after receiving `lastSeqNo` from server. Previously, auto-generated seqNo started from 0 and were not updated when server provided actual `lastSeqNo`, causing seqNo conflicts. Now messages are properly renumbered to continue from server's `lastSeqNo + 1`.
  - Fixed in both `writer` (legacy) and `writer2` implementations

  **API changes:**
  - `TopicWriter.write()` no longer returns sequence number (now returns `void`) to simplify API and prevent confusion about temporary vs final seqNo values

  **Migration guide:**
  - If you were storing seqNo from `write()` return value, use `flush()` instead to get final seqNo:

    ```typescript
    // Before
    let seqNo = writer.write(data)

    // After
    writer.write(data)
    let lastSeqNo = await writer.flush() // Get final seqNo
    ```

  - User-provided seqNo (via `extra.seqNo`) remain final and unchanged - no migration needed for this case.

### Patch Changes

- [#547](https://github.com/ydb-platform/ydb-js-sdk/pull/547) [`a0f39b6`](https://github.com/ydb-platform/ydb-js-sdk/commit/a0f39b6e3cf974feb1345c9f6eeca25d82ed1aeb) Thanks [@polRk](https://github.com/polRk)! - Fix memory leaks in topic reader implementation.
  - Fixed memory leaks in AsyncPriorityQueue by properly clearing items and resetting state
  - Improved abort signal handling to prevent memory accumulation from composite signals
  - Enhanced resource cleanup in TopicReader and TopicTxReader destroy methods
  - Added proper disposal of outgoing queue and message buffers
  - Added both sync and async disposal support with proper cleanup
  - Added memory leak test to prevent regressions

## 6.0.7

### Patch Changes

- Fix discovery client undefined check

- Updated dependencies []:
  - @ydbjs/core@6.0.7

## 6.0.6

### Patch Changes

- Fix memory leaks in Driver class

- Updated dependencies []:
  - @ydbjs/core@6.0.6

## 6.0.5

### Patch Changes

- Reduce npm package size by limiting published files to dist, README.md, and CHANGELOG.md only
- Updated dependencies
  - @ydbjs/api@6.0.5
  - @ydbjs/core@6.0.5
  - @ydbjs/debug@6.0.5
  - @ydbjs/error@6.0.5
  - @ydbjs/retry@6.0.5
  - @ydbjs/value@6.0.5

## 6.0.4

### Patch Changes

- cb0db2f: Update dependencies
- Updated dependencies [cb0db2f]
  - @ydbjs/debug@6.0.4
  - @ydbjs/error@6.0.4
  - @ydbjs/retry@6.0.4
  - @ydbjs/value@6.0.4
  - @ydbjs/core@6.0.4
  - @ydbjs/api@6.0.4

## 6.0.3

### Patch Changes

- Fix access to tx in topic reader
  - @ydbjs/api@6.0.3
  - @ydbjs/core@6.0.3
  - @ydbjs/debug@6.0.3
  - @ydbjs/error@6.0.3
  - @ydbjs/retry@6.0.3
  - @ydbjs/value@6.0.3

## 6.0.2

### Patch Changes

- @ydbjs/api@6.0.2
- @ydbjs/core@6.0.2
- @ydbjs/debug@6.0.2
- @ydbjs/error@6.0.2
- @ydbjs/retry@6.0.2
- @ydbjs/value@6.0.2

## 6.0.1

### Patch Changes

- Update topic tx reader/client client constructor. Remove disposable features for tx clients.
  - @ydbjs/api@6.0.1
  - @ydbjs/core@6.0.1
  - @ydbjs/debug@6.0.1
  - @ydbjs/error@6.0.1
  - @ydbjs/retry@6.0.1
  - @ydbjs/value@6.0.1
