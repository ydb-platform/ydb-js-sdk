# @ydbjs/langchain

## 0.3.0-alpha.2

### Minor Changes

- [#884](https://github.com/ydb-platform/ydb-js-sdk/pull/884) [`6a15430`](https://github.com/ydb-platform/ydb-js-sdk/commit/6a15430994031047772446563121fd2ce1f6478f) Thanks [@polRk](https://github.com/polRk)! - Use YDB Search for vector storage, indexing and retrieval. Build a BM25 index with `createFullTextIndex()`, use full-text or hybrid retrieval through `asRetriever()`, or read an existing table with `YDBRetriever` without creating a store. Full-text retrieval needs no embedding provider. Use the standard LangChain `mmr` mode to diversify up to 256 candidates in YDB without transferring their vectors to LangChain.

  Remove `dropExistingTable`. Use `await store.drop()` for explicit deletion. Only a nonempty write provisions a table. New tables use required columns and record the vector dimension and optional `embeddingModel` in table attributes. Search, writes and deletion by ID require permission to describe the table. The mapped ID must be the entire primary key. Omit `embeddingModel` for external tables without a stored model ID.

  Metadata filters keep comparing JSON scalars as text. Use enumerable string keys and string values. Hidden properties, symbols and accessors now fail before embedding.

  Capture each batch's text and metadata before requesting embeddings. Use distinct IDs across each write call and at most 4,096 results per search. A batch can contain up to 4,096 rows and 8 MiB of estimated payload. LangChain cleanup can delete more than 4,096 IDs in a single transaction.

  Reject blank queries, mismatched metadata counts in `fromTexts()` and invalid index settings before requesting embeddings. Indexed stores opened with `fromExistingTable()` also check the stored vector layout before calling the embedding provider.

### Patch Changes

- [#930](https://github.com/ydb-platform/ydb-js-sdk/pull/930) [`3e3ceb2`](https://github.com/ydb-platform/ydb-js-sdk/commit/3e3ceb2fb66dcc0bf8f3d2282b83b1e93346b0ff) Thanks [@polRk](https://github.com/polRk)! - Split `addDocuments()` and `addVectors()` by payload size as well as row count. Reject documents known to exceed the write budget before requesting embeddings.

- [#961](https://github.com/ydb-platform/ydb-js-sdk/pull/961) [`0f1e8b8`](https://github.com/ydb-platform/ydb-js-sdk/commit/0f1e8b8f37088c606ec23ffb977b25ad1eb8e50b) Thanks [@polRk](https://github.com/polRk)! - Read SQL `NULL` and JSON `null` metadata as an empty LangChain metadata object in existing tables. Keep nested nulls intact, reject malformed documents and continue creating required metadata columns.

- [#755](https://github.com/ydb-platform/ydb-js-sdk/pull/755) [`567a368`](https://github.com/ydb-platform/ydb-js-sdk/commit/567a368621ed7d322c61c1c77030ec9076bf8997) Thanks [@polRk](https://github.com/polRk)! - Correct public examples for credentials, diagnostics, Topic and Coordination lifetimes. Document session cancellation and explicit setup without promising unsupported behavior.
- Updated dependencies [[`d1865fd`](https://github.com/ydb-platform/ydb-js-sdk/commit/d1865fd8d96df692bf370329d9d96101e2a4d88f), [`50787ba`](https://github.com/ydb-platform/ydb-js-sdk/commit/50787bae56a902406a8706468fc6b1a9c3259b93), [`34dcb87`](https://github.com/ydb-platform/ydb-js-sdk/commit/34dcb87b27f33a2113ac73fbfda296e90e426d23), [`d3d6d21`](https://github.com/ydb-platform/ydb-js-sdk/commit/d3d6d2133fdf1972726da76e8044d9aee99b8490), [`50787ba`](https://github.com/ydb-platform/ydb-js-sdk/commit/50787bae56a902406a8706468fc6b1a9c3259b93), [`7b702ba`](https://github.com/ydb-platform/ydb-js-sdk/commit/7b702ba0db05601650fb7174a29441ebda8fd0ef), [`698baae`](https://github.com/ydb-platform/ydb-js-sdk/commit/698baae6a7ce395c57a7d4c89d2d0959815f350b), [`92f08d6`](https://github.com/ydb-platform/ydb-js-sdk/commit/92f08d6e838b4fab2259a3d1acdd9c406f1bb5a5), [`7c2fc0b`](https://github.com/ydb-platform/ydb-js-sdk/commit/7c2fc0b0cc067f5baa910aa935a76ed90fa5db9f), [`2555f8a`](https://github.com/ydb-platform/ydb-js-sdk/commit/2555f8ae8126cbb1adf770e530b0bf6a96b801e5), [`de6cfc3`](https://github.com/ydb-platform/ydb-js-sdk/commit/de6cfc324cf867679ef6c3388eecb84c2b770acf), [`04fe484`](https://github.com/ydb-platform/ydb-js-sdk/commit/04fe4841f10f2abc851c859d0d39d0c9a8a93376), [`2b670fa`](https://github.com/ydb-platform/ydb-js-sdk/commit/2b670fae48d796a2309321197ccf2ae8c6d00809), [`d4c58aa`](https://github.com/ydb-platform/ydb-js-sdk/commit/d4c58aaff980539d765382222f5c8367490d1c41), [`e09fd3d`](https://github.com/ydb-platform/ydb-js-sdk/commit/e09fd3d41c7f8a6ff2e702cb97b126e8d5f702f5), [`c334d5b`](https://github.com/ydb-platform/ydb-js-sdk/commit/c334d5b099025e4167ac4e7301b8bd85ea433b6d), [`cf447c8`](https://github.com/ydb-platform/ydb-js-sdk/commit/cf447c8ade43bd2bef18b18ec775722c443da18b), [`567a368`](https://github.com/ydb-platform/ydb-js-sdk/commit/567a368621ed7d322c61c1c77030ec9076bf8997)]:
  - @ydbjs/search@7.0.0-alpha.1
  - @ydbjs/query@7.0.0-alpha.2
  - @ydbjs/core@7.0.0-alpha.2
  - @ydbjs/debug@7.0.0-alpha.1

## 0.3.0-alpha.1

### Minor Changes

- [#750](https://github.com/ydb-platform/ydb-js-sdk/pull/750) [`52bd280`](https://github.com/ydb-platform/ydb-js-sdk/commit/52bd280b1085f7efbb372c0f10d152c134578b96) Thanks [@polRk](https://github.com/polRk)! - Propagate caller cancellation through LangChain retrievers, writes and schema operations, covering embedding and query batches. Search methods retain the native LangChain signatures; pass a signal through retriever.invoke() for cancellable text search. Use AbortSignal.timeout() when a time limit is needed and reject work after the underlying QueryClient closes.

  Drain this store's active operations before releasing owned resources. Shared table initialization remains active while another caller needs it, and an uncertain destructive initialization is never repeated implicitly.

- [#888](https://github.com/ydb-platform/ydb-js-sdk/pull/888) [`733f62a`](https://github.com/ydb-platform/ydb-js-sdk/commit/733f62a1798a839bd51475c50d3d0e1b361bf927) Thanks [@polRk](https://github.com/polRk)! - Pass the application's SQL tag as `sql` to share its query pool with `YDBVectorStore`. Store operations reject calls inside SQL callbacks on that pool before requesting embeddings. Install `@ydbjs/core` and `@ydbjs/query` as peer dependencies so the application and the store use the same SDK instances.

### Patch Changes

- Updated dependencies [[`c9e91de`](https://github.com/ydb-platform/ydb-js-sdk/commit/c9e91de4b2c9164b06ad2fdedf33c8061d251186), [`39a1b38`](https://github.com/ydb-platform/ydb-js-sdk/commit/39a1b38ed1f940e16183b20300e8e9d3e4472c05), [`2244bd8`](https://github.com/ydb-platform/ydb-js-sdk/commit/2244bd869b45d30ce73665dd4f49deb7746a672d), [`6d1d16a`](https://github.com/ydb-platform/ydb-js-sdk/commit/6d1d16a5fd44b4460b3545768def039799157534), [`48a9ace`](https://github.com/ydb-platform/ydb-js-sdk/commit/48a9ace2eb391bd59cc8357dbb60f6f76bb8f851), [`ad1664e`](https://github.com/ydb-platform/ydb-js-sdk/commit/ad1664e92bc4a4dc5fe8842a5648231494334147), [`4551c96`](https://github.com/ydb-platform/ydb-js-sdk/commit/4551c96db31f524ac35dd8d24eed79f3ddf2f875), [`322ad37`](https://github.com/ydb-platform/ydb-js-sdk/commit/322ad379676ae7692be15686b09eaed9900139d5), [`5100ee9`](https://github.com/ydb-platform/ydb-js-sdk/commit/5100ee9758fd3897224777a847bc8b5d42034380)]:
  - @ydbjs/abortable@7.0.0-alpha.1
  - @ydbjs/core@7.0.0-alpha.1
  - @ydbjs/query@7.0.0-alpha.1
  - @ydbjs/value@7.0.0-alpha.1

## 0.3.0-alpha.0

### Minor Changes

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Pass `queryClient` to `YDBVectorStore` to share an existing session pool. The store borrows the supplied client and driver. With a supplied driver it owns the pool, and with a connection string it owns both resources.

  Run vector queries through QueryClient with named parameters. Searches can retry after a lost response without repeating schema changes or embedding requests. An indexed search with a metadata filter fails before lazy table initialization, including when `dropExistingTable` is set.

  Failed store factories release resources they own and preserve the original population error if cleanup also fails. The YDBVectorStoreQueryClientConfig type describes the application-owned client configuration.

  Concurrent close calls wait for the same cleanup result.

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Honor explicit document IDs used by LangChain indexing, validate destructive delete options and vector dimensions, and reject invalid search scores. Bound embedding memory by processing and committing one batch at a time, and use the shared Float32 vector value encoding. Accept typed-array views for precomputed vectors and require Node.js 22.15 or a supported newer release.

### Patch Changes

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Require `@langchain/core` 1.1.29 or later in the 1.x line. This minimum includes the LangChain serialization fix and permits an update to `uuid` 11.1.1, which fixes a buffer bounds check. Refresh the application lockfile to pick up the patched dependencies.

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Require patched Node.js releases: ^22.23.5 || ^24.22.3 || >=26.13.1. Node.js 20 and unsupported odd-numbered release lines are no longer supported.

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Infer tagged parameters through fromJs so JSON objects with type-like fields are bound as data. Reject malformed explicit Value bindings before executing the query. Escape backslashes as well as backticks in quoted identifiers.

  Use default YQL string escaping in Drizzle inline values and DDL builders, and in LangChain filter paths. Preserve backslashes before escaping quotes so data cannot terminate generated SQL literals.

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Export the raw QueryClient class from the package root with retrySession(options, callback) and retryTransaction(options, callback) as its execution entry points. Options may be omitted, but the callback is always last. Each callback receives an executor and the current attempt's cancellation signal; execute() and stream() belong to that executor. The root client has no execute(), do(), transaction() or stream() methods. Retry policy belongs to the callback, while statement signal and timeout options can cap individual operations within the callback budget.

  Rename the callable tagged client type to SQLClient and migrate the Drizzle and LangChain integrations. query(driver) and query(client) provide the convenient tagged API, preserving sql.do(), sql.begin(), sql.transaction(), result shapes and repeat-await behavior over the same execution engine and pool.

  Streaming is available only from executors inside SDK-owned retry callbacks. The SDK owns retry boundaries and revokes streams when their callback ends.

  Keep tagged query bindings stable across retries; raw retry callbacks may build new parameters on each attempt, while each statement encodes its inputs before consumption. Revoke executors and unfinished streams when their callback ends, and prevent replay after a confirmed commit. Separate stream cancellation from session loss and preserve caller cancellation reasons. Expose beforeCommit for precommit work while retaining onCommit for transactional Topic compatibility.

  Reject commit-hook registration after preparation starts, and observe all started hooks even when another hook throws synchronously.

  Return object rows with null prototypes from execute(), stream() and the tagged SQL facade, including raw-mode rows. Array-mode rows and raw protobuf cells keep their respective representations.

- Updated dependencies [[`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`2cdfacc`](https://github.com/ydb-platform/ydb-js-sdk/commit/2cdfacc4bdd7b67a3dc070c9a3a85726f14d2d45)]:
  - @ydbjs/core@7.0.0-alpha.0
  - @ydbjs/value@7.0.0-alpha.0
  - @ydbjs/query@7.0.0-alpha.0
  - @ydbjs/debug@7.0.0-alpha.0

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
