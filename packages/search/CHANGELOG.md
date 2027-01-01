# @ydbjs/search

## 7.0.0-alpha.1

### Minor Changes

- [#962](https://github.com/ydb-platform/ydb-js-sdk/pull/962) [`d1865fd`](https://github.com/ydb-platform/ydb-js-sdk/commit/d1865fd8d96df692bf370329d9d96101e2a4d88f) Thanks [@polRk](https://github.com/polRk)! - Reuse validated index layouts across YDBVector queries. Reopen the store after external schema changes. The new `inspectTable` helper in `@ydbjs/search/interop` lets adapters read table attributes and validate a collection with one DescribeTable request.

- [#929](https://github.com/ydb-platform/ydb-js-sdk/pull/929) [`34dcb87`](https://github.com/ydb-platform/ydb-js-sdk/commit/34dcb87b27f33a2113ac73fbfda296e90e426d23) Thanks [@polRk](https://github.com/polRk)! - Expose the Search write limits and field size estimates through `@ydbjs/search/interop` so integrations can plan batches before requesting embeddings.

- [#874](https://github.com/ydb-platform/ydb-js-sdk/pull/874) [`d3d6d21`](https://github.com/ydb-platform/ydb-js-sdk/commit/d3d6d2133fdf1972726da76e8044d9aee99b8490) Thanks [@polRk](https://github.com/polRk)! - Add `DocumentStore` for BM25 search, atomic passage replacement, version checks and optional application-provided embeddings.
  Add a typed SearchCollection for exact, approximate, BM25 and hybrid retrieval, explicit schema management and transaction-aware document writes.
  Inspect local definitions and live table descriptions, validate indexes by name or search mode and supply a separate query encoder for asymmetric embeddings.
  Share the application's core, query and value installations through peer dependencies. Use InferId, InferInput, InferRow and SearchRecords when exposing typed library boundaries.
  Pass the application SQL tag to `new SearchCollection(sql, definition)` and share a `sql.begin()` transaction with `collection.withTransaction(tx)`.
  Persist vector codecs, dimensions and optional model IDs in YDB table attributes. Use createOnly or expectedVersion for conditional document writes.
  A declared embedding model requires a matching table attribute. A vector index alone cannot identify the model.
  Point operations, searches and writes verify the physical primary key with DescribeTable before relying on it. Grant schema read permission.

- [#891](https://github.com/ydb-platform/ydb-js-sdk/pull/891) [`50787ba`](https://github.com/ydb-platform/ydb-js-sdk/commit/50787bae56a902406a8706468fc6b1a9c3259b93) Thanks [@polRk](https://github.com/polRk)! - Map logical fields, primary keys and indexes to existing YDB names. Filter JSON metadata by nested member paths and string equality. Use `create({ ifNotExists: true })` for lazy table creation without changing an existing schema.
  Use `collection.table` and `collection.where(filter, { alias })` in SQL templates. Search and custom queries share the same predicate compiler.
  Use `metadata: { thread_id: id, skillScope: { exists: false } }` to match a JSON string and require a missing member. Use `textEquals` for scalar text comparison and `jsonFilter` for early validation.
  Use `prepareUpsert` to validate and snapshot a batch before table setup.

- [#894](https://github.com/ydb-platform/ydb-js-sdk/pull/894) [`7b702ba`](https://github.com/ydb-platform/ydb-js-sdk/commit/7b702ba0db05601650fb7174a29441ebda8fd0ef) Thanks [@polRk](https://github.com/polRk)! - Declare an ordered `primaryKey` from required fields for every collection. Move the former top-level `id` into `fields` and use `primaryKey: ['id']` for a single ID. Use `defineCollection()` for reusable definitions and `keyOf(row)` to extract a key from a record. Search hits expose `hit.key` for both scalar and composite keys. DocumentStore keeps `hit.id`. Record operations, group writes, projections and MMR use every key component.

  BM25 rejects filters on a single integer primary key because YDB can silently drop them (KIKIMR-28605). Hybrid candidate filters reject `in` on the leading key column. Use `$or` with equality predicates in that case.

- [#910](https://github.com/ydb-platform/ydb-js-sdk/pull/910) [`698baae`](https://github.com/ydb-platform/ydb-js-sdk/commit/698baae6a7ce395c57a7d4c89d2d0959815f350b) Thanks [@polRk](https://github.com/polRk)! - Use `DocumentStore.getChunks({ id, around, before, after, version })` to read a matched passage with its neighbors in document order. Supplying the hit version rejects context from a replaced or deleted document.

- [#911](https://github.com/ydb-platform/ydb-js-sdk/pull/911) [`92f08d6`](https://github.com/ydb-platform/ydb-js-sdk/commit/92f08d6e838b4fab2259a3d1acdd9c406f1bb5a5) Thanks [@polRk](https://github.com/polRk)! - Use `deletePage({ filter, limit }, signal)` to commit one bounded page of background cleanup at a time. `deleteWhere` still rejects over-budget groups without deleting any matches.

- [#897](https://github.com/ydb-platform/ydb-js-sdk/pull/897) [`7c2fc0b`](https://github.com/ydb-platform/ydb-js-sdk/commit/7c2fc0b0cc067f5baa910aa935a76ed90fa5db9f) Thanks [@polRk](https://github.com/polRk)! - DocumentStore uses `(documentId, chunkIndex)` as its primary key and reads and removes passages through SearchCollection. The document API keeps string IDs. Tables created with the earlier synthetic key require a new table and reingestion.

- [#882](https://github.com/ydb-platform/ydb-js-sdk/pull/882) [`04fe484`](https://github.com/ydb-platform/ydb-js-sdk/commit/04fe4841f10f2abc851c859d0d39d0c9a8a93376) Thanks [@polRk](https://github.com/polRk)! - Project fields in get, count filtered rows as bigint and patch an existing record. Delete or replace a bounded group atomically, including inside a caller-owned transaction.
  Require serializable isolation and verify the actual primary key before group writes.
  Patch by the complete primary key, including on an external table opened without prior validation.

- [#896](https://github.com/ydb-platform/ydb-js-sdk/pull/896) [`2b670fa`](https://github.com/ydb-platform/ydb-js-sdk/commit/2b670fae48d796a2309321197ccf2ae8c6d00809) Thanks [@polRk](https://github.com/polRk)! - Read an ordered primary key prefix or interval with `getRange({ filter, limit, fields })` on a collection or transaction. `deleteWhere` now checks its row budget in YDB and returns the count without transferring matching keys to the client.

- [#912](https://github.com/ydb-platform/ydb-js-sdk/pull/912) [`d4c58aa`](https://github.com/ydb-platform/ydb-js-sdk/commit/d4c58aaff980539d765382222f5c8367490d1c41) Thanks [@polRk](https://github.com/polRk)! - Check primary key types, projected columns and the vectors used by each operation without requiring a separate validate() call.

- [#895](https://github.com/ydb-platform/ydb-js-sdk/pull/895) [`e09fd3d`](https://github.com/ydb-platform/ydb-js-sdk/commit/e09fd3d41c7f8a6ff2e702cb97b126e8d5f702f5) Thanks [@polRk](https://github.com/polRk)! - Create and search an index via `collection.indexes.name.create(signal)` and `collection.indexes.name.search(request, signal)`. Each handle exposes its declaration and infers the query, prefix and projection from the collection schema.

- [#883](https://github.com/ydb-platform/ydb-js-sdk/pull/883) [`cf447c8`](https://github.com/ydb-platform/ydb-js-sdk/commit/cf447c8ade43bd2bef18b18ec775722c443da18b) Thanks [@polRk](https://github.com/polRk)! - Diversify KNN, ANN and hybrid results with `mmr: { fetchK, lambda }` in one YQL query. Only requested fields of selected hits are returned. Use `rerank` with an application-provided scorer after retrieval.

### Patch Changes

- [#972](https://github.com/ydb-platform/ydb-js-sdk/pull/972) [`2555f8a`](https://github.com/ydb-platform/ydb-js-sdk/commit/2555f8ae8126cbb1adf770e530b0bf6a96b801e5) Thanks [@polRk](https://github.com/polRk)! - Check the indexes required by DocumentStore ANN and hybrid searches before calling the embedding provider. Reuse the cached table description and allow a later search to retry after an index becomes ready.

- [#928](https://github.com/ydb-platform/ydb-js-sdk/pull/928) [`de6cfc3`](https://github.com/ydb-platform/ydb-js-sdk/commit/de6cfc324cf867679ef6c3388eecb84c2b770acf) Thanks [@polRk](https://github.com/polRk)! - Preserve a present JSON null when reading a required JSON column as `Optional<Json>`. Copying those records to a nullable column now keeps JSON null distinct from SQL NULL.

- [#960](https://github.com/ydb-platform/ydb-js-sdk/pull/960) [`c334d5b`](https://github.com/ydb-platform/ydb-js-sdk/commit/c334d5b099025e4167ac4e7301b8bd85ea433b6d) Thanks [@polRk](https://github.com/polRk)! - Check the physical types of filter fields, index prefixes and written columns before running queries. Reject incompatible passage tables before embedding, replacing or deleting documents.
- Updated dependencies [[`50787ba`](https://github.com/ydb-platform/ydb-js-sdk/commit/50787bae56a902406a8706468fc6b1a9c3259b93), [`567a368`](https://github.com/ydb-platform/ydb-js-sdk/commit/567a368621ed7d322c61c1c77030ec9076bf8997)]:
  - @ydbjs/query@7.0.0-alpha.2
  - @ydbjs/api@7.0.0-alpha.2
  - @ydbjs/core@7.0.0-alpha.2
  - @ydbjs/error@7.0.0-alpha.1
