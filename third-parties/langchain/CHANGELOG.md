# @ydbjs/langchain

## 0.2.1

### Patch Changes

- [#877](https://github.com/ydb-platform/ydb-js-sdk/pull/877) [`70dec01`](https://github.com/ydb-platform/ydb-js-sdk/commit/70dec01ab08e568c829cd7c906ce5c8459d82715) Thanks [@polRk](https://github.com/polRk)! - Correct public examples for retry budgets, session ownership, logger and error imports, and Drizzle prepared queries.
- Updated dependencies [[`b0198b5`](https://github.com/ydb-platform/ydb-js-sdk/commit/b0198b5915c9392668502834791ad474b7ec2b35), [`b01e25b`](https://github.com/ydb-platform/ydb-js-sdk/commit/b01e25b20bb88c0e83e2b4e7326fbde729d2098c), [`e7a175d`](https://github.com/ydb-platform/ydb-js-sdk/commit/e7a175d72c215a59dceabfb01f30dbee859b4d36), [`70dec01`](https://github.com/ydb-platform/ydb-js-sdk/commit/70dec01ab08e568c829cd7c906ce5c8459d82715), [`98da301`](https://github.com/ydb-platform/ydb-js-sdk/commit/98da301a3fb90eb6e76034403a7e0a0c618fa193), [`994997a`](https://github.com/ydb-platform/ydb-js-sdk/commit/994997aa16c7a817655be9dbc98becfa50171441)]:
  - @ydbjs/query@6.4.1
  - @ydbjs/core@6.3.3
  - @ydbjs/debug@6.0.7
  - @ydbjs/value@6.0.10

## 0.2.0

### Minor Changes

- [#774](https://github.com/ydb-platform/ydb-js-sdk/pull/774) [`2d567a9`](https://github.com/ydb-platform/ydb-js-sdk/commit/2d567a9fc00017432e36cecbf06e55a93ad9a76f) Thanks [@polRk](https://github.com/polRk)! - Pass an application-owned QueryClient to YDBVectorStore to share its Query session pool. Closing the store leaves the client and Driver available to their owner.

- [#774](https://github.com/ydb-platform/ydb-js-sdk/pull/774) [`8a9e060`](https://github.com/ydb-platform/ydb-js-sdk/commit/8a9e06020532757e15670b8d45bc60e299987ac1) Thanks [@polRk](https://github.com/polRk)! - Pass Float32Array embeddings directly to addVectors and similaritySearchVectorWithScore with the existing YDB vector encoding.

### Patch Changes

- [#832](https://github.com/ydb-platform/ydb-js-sdk/pull/832) [`ea81c22`](https://github.com/ydb-platform/ydb-js-sdk/commit/ea81c221f3aed8ab3cec15438490c1177d024565) Thanks [@polRk](https://github.com/polRk)! - Reject new document and text-search embedding requests once the store is closing. Capture the first batch of precomputed vectors and document data before awaiting table initialization.

- [#777](https://github.com/ydb-platform/ydb-js-sdk/pull/777) [`cc8a1c7`](https://github.com/ydb-platform/ydb-js-sdk/commit/cc8a1c70daec8409ad054ba871a539d3b6532f11) Thanks [@polRk](https://github.com/polRk)! - Consume the initial table drop once it succeeds. Retrying table creation or reusing the store after an explicit drop preserves rows written by other stores. An unconfirmed drop requires an explicit deletion request before initialization can resume.

- [#817](https://github.com/ydb-platform/ydb-js-sdk/pull/817) [`3fbb4e7`](https://github.com/ydb-platform/ydb-js-sdk/commit/3fbb4e7143898d19f58a1b2df9aa6c3d685d70eb) Thanks [@polRk](https://github.com/polRk)! - Refresh the v6 runtime dependencies. The SDK keeps its ES2022 compilation target for best-effort Node.js 20.19 compatibility. The affected SDK packages use Protobuf-ES 2.13, nice-grpc 2.2, and patched grpc-js 1.14.7. Telemetry uses the maintained OpenTelemetry SDK 2 line with API 1.9, and the LangChain adapter requires `@langchain/core >=1.1.29 <2` so consumers can install the patched UUID dependency. Value updates its date libraries and removes its unused decimal proposal package.

- [#771](https://github.com/ydb-platform/ydb-js-sdk/pull/771) [`2395c77`](https://github.com/ydb-platform/ydb-js-sdk/commit/2395c77af1ccff629a61777e35334a3ef2f66779) Thanks [@polRk](https://github.com/polRk)! - Validate store options before creating resources and dispose the query pool and any owned driver when populating a new store fails.

- [#784](https://github.com/ydb-platform/ydb-js-sdk/pull/784) [`b811358`](https://github.com/ydb-platform/ydb-js-sdk/commit/b811358ac4fe60d803e0100f0179007a650ecbab) Thanks [@polRk](https://github.com/polRk)! - Preserve quoted JSONPath components in metadata filters and require boolean values for deleteAll and dropExistingTable before issuing database operations. Concurrent close calls now wait for the same cleanup result.

- [#771](https://github.com/ydb-platform/ydb-js-sdk/pull/771) [`c11851f`](https://github.com/ydb-platform/ydb-js-sdk/commit/c11851f74d7ccee5b3a7f73fdd46d994e6d4121c) Thanks [@polRk](https://github.com/polRk)! - Honor LangChain indexing IDs in addDocuments and addVectors so record-manager cleanup removes the same rows that were written to YDB.
- Updated dependencies [[`06416c4`](https://github.com/ydb-platform/ydb-js-sdk/commit/06416c4d1f9d54fe4cf739199f1cf4e59dbccad4), [`75566f4`](https://github.com/ydb-platform/ydb-js-sdk/commit/75566f47aeb24521575d86b20ea365c206db5c09), [`1d46127`](https://github.com/ydb-platform/ydb-js-sdk/commit/1d4612732bef9b689d38f98ee72edefa595b2566), [`2dc3be6`](https://github.com/ydb-platform/ydb-js-sdk/commit/2dc3be68073d08cba5ca64daf46ac7db71bf6c80), [`2d41acd`](https://github.com/ydb-platform/ydb-js-sdk/commit/2d41acda71c2c26c8c41c1d3be569df3953e4a03), [`b05e20d`](https://github.com/ydb-platform/ydb-js-sdk/commit/b05e20deef60c126e76322bdc9067e345b300135), [`3fbb4e7`](https://github.com/ydb-platform/ydb-js-sdk/commit/3fbb4e7143898d19f58a1b2df9aa6c3d685d70eb), [`e8f2a8f`](https://github.com/ydb-platform/ydb-js-sdk/commit/e8f2a8fd8b2e0e7bb8333050ff6a19feb6ddb5ea), [`60ac6db`](https://github.com/ydb-platform/ydb-js-sdk/commit/60ac6db736183abae49e30500a6e9036505820b7), [`9aa00ff`](https://github.com/ydb-platform/ydb-js-sdk/commit/9aa00ff51e248428ce134d9184570fbae3f52565), [`795d98d`](https://github.com/ydb-platform/ydb-js-sdk/commit/795d98d305584857b263f359d0801cd29b5e56c7), [`2fa93e1`](https://github.com/ydb-platform/ydb-js-sdk/commit/2fa93e1c744e1fb1073b592daed3efa8de5e3b74), [`9734afe`](https://github.com/ydb-platform/ydb-js-sdk/commit/9734afe5f3bf2bcd6f3d7cba13f6d2129fa12f32), [`62c26bf`](https://github.com/ydb-platform/ydb-js-sdk/commit/62c26bf4da206d33418df01b0f1ceab60abf5148), [`1635a0a`](https://github.com/ydb-platform/ydb-js-sdk/commit/1635a0a35be8f4a38ef79cc0f770351507c5ae2a)]:
  - @ydbjs/core@6.3.2
  - @ydbjs/value@6.0.9
  - @ydbjs/query@6.4.0
  - @ydbjs/debug@6.0.6

## 0.1.0

### Minor Changes

- [#620](https://github.com/ydb-platform/ydb-js-sdk/pull/620) [`a7ba155`](https://github.com/ydb-platform/ydb-js-sdk/commit/a7ba155d94f3a3c92713c9af3a79657e0c7f0201) Thanks [@vgvoleg](https://github.com/vgvoleg)! - Initial release: `YDBVectorStore` — a LangChain.js VectorStore backed by YDB with KNN search, metadata filtering, and approximate nearest-neighbour index support.

  Registers `@ydbjs/langchain` and its version in the `x-ydb-sdk-build-info` gRPC header via `kRegisterLibrary`.

### Patch Changes

- Updated dependencies [[`f78bc01`](https://github.com/ydb-platform/ydb-js-sdk/commit/f78bc017482c2acb60a28f12c83eebd21569de63), [`692a8ee`](https://github.com/ydb-platform/ydb-js-sdk/commit/692a8ee44b0ccfc3f283f1e1b93e47449938efe3)]:
  - @ydbjs/core@6.3.1
  - @ydbjs/query@6.3.0
  - @ydbjs/value@6.0.8

## 0.1.0

### Minor Changes

- Initial release: `YDBVectorStore` — a LangChain.js VectorStore backed by YDB with KNN search support.
