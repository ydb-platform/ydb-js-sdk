# @ydbjs/search

Search YDB row tables by vector similarity, full-text relevance or a combination of both.
The alpha targets the [YDB main build exercised in CI](../../.github/workflows/search.yml).
Search sends typed parameters through Query v7 and requires YDB to support implicit parameter types.
The [catalog](../../examples/search/src/catalog.ts) builds a vector index with `products.indexes.embeddingByCategory.create()`, searches it and reranks the candidates with `knn`.
The [knowledge base](../../examples/search/src/knowledge.ts) uses a composite key to keep translations of the same article separate in BM25 and hybrid search.
The TypeScript examples create uniquely named tables and remove them on exit.

Install compatible versions of `@ydbjs/core`, `@ydbjs/query`, `@ydbjs/value` and `@ydbjs/search` together. The first three are peer dependencies. An adapter that accepts the application's SQL tag and Value classes must share those package instances. If a valid tag or type is rejected, check for duplicate installations with `npm ls @ydbjs/core @ydbjs/query @ydbjs/value`.

## Search documents

Use `DocumentStore` for a dedicated table of documents with string IDs and JSON metadata. Use `SearchCollection` below for business columns, custom indexes, ready-made vectors, filters and writes inside an application transaction.

```ts
import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'
import { DocumentStore } from '@ydbjs/search'

using driver = new Driver('grpc://localhost:2136/local')
await using sql = query(driver)
await using manuals = new DocumentStore(sql, { table: 'manuals' })
let signal = AbortSignal.timeout(120_000)

// Provision once. Each DDL statement can finish independently.
await manuals.create(signal)

let id = 'manual-42'
let first = await manuals.add(
  { id, text: 'Restore a backup.', metadata: { language: 'en' } },
  signal
)
let hits = await manuals.search({ text: 'restore backup', limit: 5 }, signal)
await manuals.add(
  { id, chunks: ['Take a snapshot.', 'Restore a snapshot.'], expectedVersion: first.version },
  signal
)
let current = await manuals.get(id, signal)
await manuals.delete(id, signal)
```

The [document example](../../examples/search/src/documents.ts) uses BM25 without an embedding model. `create()` creates the table and the text index. A failed second statement can leave the table in place.
Supply either one non-empty `text` or an ordered array of non-empty `chunks`. The application chooses boundaries. A document must fit in one batch (up to 4,096 passages and 8 MiB of estimated payload including vectors).
Each passage is one row keyed by `(documentId Utf8, chunkIndex Uint32)`. Passage numbers start at zero. Each row carries the document version, passage count, text and a copy of the metadata.
The API accepts a string document ID. `get` reads the first passage and the remaining key range in one snapshot, fetching metadata once and skipping embeddings. Shortening a document removes its obsolete range in the same transaction as the write.
Tables keyed by a synthetic `id` are incompatible. To keep documents from an experimental table, load them into a new table with `add`. Opening a table never rewrites its schema.
`search` returns passages in rank order. Several can share the same document `id`. Each includes a zero-based `chunkIndex`, `text`, `metadata`, `version` and a score when available. `get` returns the ordered chunks or `undefined`. `delete` removes the entire current document by ID and returns whether it existed.
`add` replaces the whole document including metadata and deletes obsolete passages in one serializable transaction. The content version includes ordered chunks, serialized metadata (including key order), model name and dimensions. Repeating identical input returns `changed: false`. Restoring identical content restores its version.
Pass `createOnly: true` to insert a new document or `expectedVersion: previous.version` to replace the exact content you read. A conflict throws `DocumentConflictError`. Omit both options to allow replacement. Explicit `undefined` is invalid. After an uncertain commit, read the current document before retrying.
Use `expectedVersion` when a document was read earlier, for example when saving an edit made in a form. The write transaction compares that version with the current document before changing any passages.
Embedding runs outside the transaction. The store checks for edits made during embedding even when the caller supplied no version.

### Read context around a search hit

```ts
let [hit] = await manuals.search({ text: 'restore', limit: 1 }, signal)
if (hit) {
  let passages = await manuals.getChunks(
    { id: hit.id, around: hit.chunkIndex, before: 2, after: 2, version: hit.version },
    signal
  )
  let context = passages.map(({ text }) => text).join('\n')
}
```

The result contains `{ chunkIndex, text }` rows in document order, including the center. Both neighbor counts default to zero. The window stops at the document boundaries.
Pass the version to reject a replaced or deleted document with `DocumentConflictError`. Without it the method reads the current version. Missing documents or out-of-range centers return an empty array.
The read uses a single snapshot, without requesting embeddings or loading metadata.

### Supply embeddings

```ts
await using guides = new DocumentStore(sql, {
  table: 'guides',
  embedding: {
    model: 'my-model-v1',
    dimensions: 384,
    embed: (texts, signal) => myModel.embedDocuments(texts, signal),
    embedQuery: (text, signal) => myModel.embedQuery(text, signal),
  },
})
await guides.create(signal)
await guides.add({ id: 'guide', text: 'Restore a snapshot.' }, signal)
let nearest = await guides.search({ mode: 'knn', text: 'recover data', limit: 5 }, signal)
```

For asymmetric models use `embed` for documents and `embedQuery` for queries. Omit `embedQuery` to encode a query with `embed([text], signal)`. A single passage always goes through `embed`. BM25 never invokes either encoder.
Use one model and dimension per table. Return one finite, nonzero float vector per text in order and honor the signal. Unchanged documents skip the model call. Embedding runs outside the transaction and holds no session. A concurrent change during embedding raises `DocumentConflictError`.
The default mode stays `fulltext`. Exact cosine search (`knn`) needs no vector index. After loading representative documents, call `await guides.createVectorIndex(signal)` once to enable `ann` and `hybrid`. The same index build precautions below apply.

Before calling `embedQuery` or its `embed` fallback, `search()` checks the indexes required for the selected mode. ANN requires `semantic`. Hybrid requires both `semantic` and `lexical`. Missing, incompatible or unready indexes stop the request before the model call. The next search can retry the check.
Successful checks reuse the cached table description. After external schema changes, call `validate({ mode })` or reopen the store. A schema change during embedding can still make the query fail.

At startup, call `await guides.validate(signal)` for the default BM25 mode or `await guides.validate({ mode: 'hybrid' }, signal)` for both indexes. Mode `knn` checks the table alone and `ann` requires only the vector index. Validation checks schema and index readiness without calling the model. A document store configured with embeddings requires its model ID, vector format and dimensions to match the table attribute written by `create()`, even without an ANN index.
Use a stable model ID including the model revision. Two providers reporting the same ID and dimension cannot be distinguished.

## Open a collection

```ts
import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'
import { SearchCollection, defineCollection } from '@ydbjs/search'
import { Uint64Type, Utf8Type } from '@ydbjs/value/primitive'
import { Float32Vector } from '@ydbjs/value/vector'

using driver = new Driver('grpc://localhost:2136/local')
await using sql = query(driver)
await using docs = new SearchCollection(sql, {
  table: 'docs',
  primaryKey: ['id'],
  fields: {
    id: new Uint64Type(),
    title: new Utf8Type(),
    language: new Utf8Type(),
    embedding: { vector: Float32Vector, dimensions: 3 },
  },
  indexes: {
    titles: { kind: 'fulltext', field: 'title' },
    nearby: { kind: 'vector', field: 'embedding', similarity: 'cosine' },
  },
})
```

Construction checks the definition locally.
Use a row table. Declare all columns in `fields` and list the key columns in `primaryKey` in YDB key order.
Declared scalar types and nullability must match, and packed vectors require non-nullable `String` columns.
`validate()` checks the full read and write contract, including undeclared required columns without defaults. For read-only access, project just the fields you need. A required field must have a non-null value in every returned row.
The collection shares the session pool behind `sql`. `await using` drains accepted work and `using` cancels it. Both reject subsequent operations and leave `sql` usable.
Supply an optional final `AbortSignal` to bound the operation, including retries.

### Use a composite primary key

Two tenants can store the same document number. Use both columns to identify a document.

```ts
let definition = defineCollection({
  table: 'documents',
  primaryKey: ['tenantId', 'documentId'],

  fields: {
    tenantId: new Utf8Type(),
    documentId: new Uint64Type(),
    title: new Utf8Type(),
    embedding: { vector: Float32Vector, dimensions: 3 },
  },

  indexes: {
    embeddingByTenant: {
      kind: 'vector',
      field: 'embedding',
      prefix: ['tenantId'],
      similarity: 'cosine',
    },
  },
})

await using documents = new SearchCollection(sql, definition)
let key = { tenantId: 'west', documentId: 42n }

await documents.patch(key, { title: 'Restore a backup' }, signal)
let [row] = await documents.get([key], { fields: ['title'] }, signal)
let hits = await documents.indexes.embeddingByTenant.search(
  { prefix: { tenantId: key.tenantId }, vector: [1, 0, 0], fields: ['title'], limit: 5 },
  signal
)
```

The example assumes the table and index already exist. See [provisioning](#provision-a-new-table) for setup.
Use required Utf8, Int32, Uint32, Int64 or Uint64 fields. Each key column appears exactly once. Use `defineCollection()` to validate and freeze a reusable definition locally. It preserves key order and index names without an `as const` assertion.
`InferId`, `InferRow` and `InferInput` accept both `typeof definition` and `typeof documents`.
`documents.primaryKey` lists the logical column names. `columns` can map each one to a physical name.
`upsert`, `import` and `get` use flat records. The projection above returns `tenantId`, `documentId` and `title`.
Each search hit carries the entire key in `hit.key`. Pass it directly to `patch`, or use `get([hit.key])` and `delete([hit.key])`. A key object must contain exactly the named key columns.
For a single named key such as `primaryKey: ['sku']`, use `get(['A42'])`. The row has a `sku` field and the hit has a scalar `key`.
Use `documents.keyOf(row)` for a full or projected row. For example, `documents.get(rows.map(documents.keyOf))` reloads the full records in input order.
The primary key identifies a row. A prefix selects an index partition for the search. Enforce access permissions in application code.

### Map an existing table

Use `columns` for physical column names and `name` on an index for its physical name.
Unmapped fields and indexes keep their logical names.
In this example, the table has a primary key called `doc_id`, a text column called `doc_text` and an index called `doc_text_bm25`.

```ts
import { JsonType } from '@ydbjs/value/primitive'

let signal = AbortSignal.timeout(5000)

await using articles = new SearchCollection(sql, {
  table: 'articles',
  primaryKey: ['id'],

  fields: {
    id: new Utf8Type(),
    body: new Utf8Type(),
    metadata: new JsonType(),
  },

  columns: { id: 'doc_id', body: 'doc_text' },
  indexes: {
    lexical: { kind: 'fulltext', field: 'body', name: 'doc_text_bm25' },
  },
})

await articles.validate({ indexes: ['lexical'] }, signal)

let matches = await articles.indexes.lexical.search(
  {
    text: 'backup',
    filter: { metadata: { 'tenant.id': 'docs' } },
    fields: ['body'],
    limit: 5,
  },
  signal
)
```

Use logical names for filters, projections, writes, validation and `articles.indexes.lexical.create(signal)`.
Read `matches[0]?.key` and `matches[0]?.fields.body` in the application.
`describe()` returns the physical names reported by YDB.

### Reuse a filter in YQL

Use the same filter object for Search methods and a custom query.
For example, to list articles in a thread, join the mapped collection above with a table of document permissions.
The permission check belongs in the application query.

```ts
let filter = {
  metadata: {
    thread_id: threadId,
    skillScope: { exists: false },
  },
}

let [visible] = await sql`
  SELECT d.doc_id AS id, d.doc_text AS body
  FROM ${articles.table} AS d
  INNER JOIN access_list AS a ON a.document_id = d.doc_id
  WHERE a.user_id = ${userId}
    AND ${articles.where(filter, { alias: 'd' })}
  ORDER BY d.doc_id
  LIMIT 5
`.signal(signal)
```

`articles.table` is the quoted table identifier. Use `articles.definition.table` for the path string.
`articles.where(filter)` returns a parenthesized Query `Fragment` without the `WHERE` keyword.
Both work locally, including inside `sql.begin()`. The enclosing SQL or transaction tag binds the values and runs the query.
Use logical names in `filter`. The optional `alias` qualifies each mapped column. Write physical names in the rest of the SQL.
Pass filter objects directly to Search methods. A fragment belongs in a SQL template.
The [SQL integration example](../../examples/search/src/sql.ts) reuses the same price filter for `knn` and a join with local inventory.

### Share a collection with an integration

For portable vector data use one row per passage with a stable `Utf8` key, text, a packed vector, JSON metadata and typed columns for searchable attributes. Preserve original passage IDs and map each source namespace to a separate table or a collision-free key. Restrict reads and writes to the authorized scope in application code. Grouping by an index prefix does not protect operations by ID.
Let the application own the collection and SQL tag. A borrowing library should use the existing collection for the duration of a request and leave disposal to the application. This keeps the same data available to native code when the framework changes.

```ts
import type { InferId, InferInput, InferRow } from '@ydbjs/search'
import type { TX } from '@ydbjs/query'

type ArticleId = InferId<typeof docs> // bigint
type ArticleInput = InferInput<typeof docs>
type Article = InferRow<typeof docs> // embedding is Float32Array

export function bindArticles(collection: typeof docs, tx: TX) {
  return collection.withTransaction(tx)
}
```

The inferred return type is a public `SearchRecords` handle for record operations in that transaction attempt.

## Provision a new table

Run schema changes once in the application’s provisioning step.
Load representative vectors before building a k-means index. Building on an empty table can leave one cluster and the tree does not retrain on each write.
Use a server with consistent vector index builds enabled or pause writers during the build.
The [vector index guide](https://ydb.tech/docs/en/dev/vector-indexes?version=main) explains how to choose training data and when to rebuild.

```ts
await docs.create(signal)
await docs.import(source, { batchSize: 128 }, signal)
await docs.indexes.titles.create(signal)
await docs.indexes.nearby.create(signal)
await docs.validate(signal)
```

Each index exposes its frozen `definition`, `create(signal)` and `search(request, signal)`. A vector index takes an ANN request, a full-text index takes a BM25 request. The handle already selects the index, so omit `index`.
A full-text prefix cannot include the entire primary key. It may include part of a composite key.
`createIndex(name, signal)` remains available for dynamic selection. Handles share the collection's lifetime and do not open another pool.

To allow an existing table during initial setup, use `await docs.create({ ifNotExists: true }, signal)`.
This leaves an existing table and its attributes untouched and skips index creation. The vector layout must be compatible.
If the first batch must pass validation before schema setup, call `let write = docs.prepareUpsert(records)` before `create()`, then `await write(signal)` after it.
Preparation checks and copies the batch locally. Keep the collection open until the write finishes.
Call `await docs.validate({ indexes: [] }, signal)` to check the table before loading data.

Each DDL statement is independent. Cancellation stops waiting and the server may finish the build.
After a lost response, inspect the table and index state before retrying DDL. There is no background polling or automatic drop.

## Check an existing table

Read `docs.definition` locally for declared fields, vector dimensions and indexes. This snapshot has no connection to server state.
Use `await docs.describe(signal)` to inspect the actual table after a lost DDL response or a validation error. It returns the primary key, physical columns, index keys and status, reported vector settings and common analyzer settings, even if they differ from the declaration. Unavailable settings and unsupported column types are `null`. Unknown index status stays `unknown`. A missing index in this snapshot does not prove that a pending operation stopped.

```ts
let actual = await docs.describe(signal)
let nearby = actual.indexes.find((index) => index.name === 'nearby')
if (nearby?.kind === 'vector') {
  console.log(nearby.status, nearby.vector.dimensions)
}
await docs.validate({ indexes: ['titles'] }, signal)
```

Call `await docs.validate(signal)` at startup before serving traffic, after deploying a changed definition, or to confirm that provisioning finished.
It reads `DescribeTable` once per attempt and checks the primary key, column types and nullability, required extra columns, index readiness, key order, vector settings and BM25 analyzer.
By default every declared index must be ready. Pass `{ indexes: ['titles'] }` to check only that index or `{ indexes: [] }` to check just the table. Both still check all declared columns and the write contract.
On failure, inspect the named column or index and the underlying YDB error. Fix the mismatch or wait for the pending build before checking again.
No data is sampled. A successful check does not establish vector quality, concurrent build consistency or whether HybridRank is enabled.
When creating a vector table, Search records each physical vector column's codec, dimensions and optional `model` ID in a versioned table attribute. The serialized layout must fit in 4,096 bytes.
KNN, ANN and hybrid search check the vector used for scoring even when it is omitted from the result. Projections, patches and index builds check the vectors they use. A full write checks every declared vector. These checks use the same table description as the primary key check.
`await docs.validateVectors(signal)` checks the vector layout without requiring an index or checking the nullability of unrelated columns. A mismatch throws. For application tables created outside Search, a vector index can confirm format and dimensions. Without either source of information, the method returns `false`. A declared `model` always requires a matching table attribute.
The first point lookup, filtered count, write or search checks the order, physical names and primitive types of the primary key with `DescribeTable` unless creation or validation has already confirmed it. Grant schema read permission. The collection caches a successful check and uses the caller's session inside a transaction.
Search checks the primitive types of filter fields, index prefixes and written columns, including fields omitted from the result. A plain `count()` and the synchronous `where()` SQL fragment builder do not inspect the schema.
Group mutations check the table again in each transaction attempt. DocumentStore checks the passage schema before embedding or writing a document and before deleting one. These checks do not require a search index.
Reads check the returned column types and reject SQL NULL in required fields. A nullable column on an external table can still be read when its actual value is present. Use `validate()` for a stricter check of the entire schema, including nullability.
`patch` and `delete` also send explicit key columns to YDB. Key columns cannot be patched.
Reopen the collection or run `validate()` after replacing the table or changing its schema. Coordinate DDL with writers. A schema check cannot protect against a concurrent table replacement.

## Write records

The complete primary key must be unique within each batch. Individual components may repeat.
For [full-text indexes](https://ydb.tech/docs/en/dev/fulltext-indexes?version=main#relevance), integer IDs map directly to document IDs. With a Utf8 key, YDB main manages an extra row ID and unique index. Keep using your own string IDs for writes, lookups and deletes.
Supply every field, including explicit `null` for absent `OptionalType` values. For `Optional<Json>`, JavaScript `null` means SQL `NULL` and `new Json('null')` means a present JSON null. Lookups and search hits preserve this distinction. Other JSON values decode to native JavaScript values.
Keep exact numeric IDs in typed columns because JSON uses JavaScript number precision.

```ts
let article = { id: 1n, title: 'Query retries', language: 'en', embedding: [1, 0, 0] }
await docs.upsert([article], signal)
```

One `upsert` writes one atomic batch. The alpha accepts at most 4,096 rows and budgets 8 MiB per batch, counting UTF-8 text, packed bytes and 16 bytes per field. Server limits still apply.
Adapters that derive a collection from table attributes can call `inspectTable(client, table, signal)` from `@ydbjs/search/interop`. Read `snapshot.attributes`, then use `snapshot.open(definition)` for that same table. The returned collection borrows the client and validates the declaration against the same snapshot. Discard the snapshot after opening the collection and repeat the inspection after schema changes.

Adapters can import `fieldBytes`, `float32VectorBytes`, `maxBatchBytes`, `maxBatchRows` and `maxVectorDimensions` from `@ydbjs/search/interop` to plan batches before requesting embeddings.
Count each column once. Pass serialized JSON as a string and use `float32VectorBytes(dimensions)` for a pending Float32 embedding. Both functions include field overhead.
`import` pulls a sync or async iterable once, committing batches sequentially. IDs must be unique within each batch.
On failure, `SearchImportError.completed` counts acknowledged records. The last write may have committed even if the caller cancelled. Do not blindly replay a write over concurrent updates.
Pass the same signal to producers that perform their own I/O.
For a large [knowledge base](../../examples/search/src/knowledge.ts), feed pages from an async generator into `import` to avoid loading the entire corpus into memory.
The import waits for each batch acknowledgement before continuing. Disposing the collection can stop the import while other application queries keep using the same pool.

### Read a primary key range

For a collection keyed by `['language', 'articleId']` as in the [knowledge base example](../../examples/search/src/knowledge.ts), read the next page in one language using the last article number you saw.

```ts
let page = await articles.getRange(
  {
    filter: { language: 'ru', articleId: { gt: 100n, lte: 200n } },
    fields: ['title'],
    limit: 20,
  },
  signal
)
```

A range starts with the first key column. Supply equality for consecutive key columns and optionally bound the last one with `gt` or `gte` and `lt` or `lte`. For example, `{ language: 'ru' }` selects the whole prefix. A condition on `articleId` alone would skip a key column and is rejected.
For a single `id` key, use `filter: { id: { gte: 100n, lt: 200n } }`.
Rows are ordered by the full primary key before applying the required `limit` (1–4,096). As with `get`, keys are always present and omitting `fields` includes all columns, even vectors. Pass `fields: []` for keys only.
Separate calls can observe different snapshots. Use `articles.withTransaction(tx).getRange(...)` to read pages in the same transaction.

### Read and change groups

```ts
let titles = await docs.get([1n, 2n], { fields: ['title'] }, signal)
let total = await docs.count({ filter: { language: 'en' } }, signal)
await docs.patch(1n, { title: 'Updated guide' }, signal)
```

`get` returns flat rows and always includes every key column. Without `fields` it reads all columns including vectors. `count(signal)` counts the whole collection and returns a bigint. `patch` changes the supplied columns of an existing row only. An absent key stays absent. Use explicit null to clear a nullable field. The primary key is immutable.

To refresh passages, declare a required source column and use one replacement per source. Compute embeddings before calling the method.

```ts
let previous = await passages.replaceWhere(
  {
    filter: { source: 'manual-42' },
    records: nextPassages,
    maxRows: 100,
  },
  signal
)

let removed = await passages.deleteWhere(
  {
    filter: { source: 'retired-manual' },
    maxRows: 100,
  },
  signal
)
```

Both methods require `serializableReadWrite` or `strictSerializableReadWrite` and check the entire primary key through `DescribeTable` on the same lease before reading keys.
Both methods return the number of previously matching rows. Each selects at most `maxRows + 1` keys in the transaction. A scan can still examine many rows.
Set `maxRows` from 1 to 4,096. For replacement the budget covers the union of old and new IDs.
`deleteWhere` checks the budget in YDB and returns only a count. An over-budget delete changes no rows, even if the caller catches the error and commits.
`deleteWhere` requires a nonempty filter. `replaceWhere` accepts equality on one or more required string, integer or boolean fields and can scope a group by a component of a composite key. Each incoming record must match all of them. Existing IDs outside the group are rejected. Supply one nonempty complete batch. Use `deleteWhere` to remove a group entirely.
Scope all operations in trusted code. A filter may still match the whole table. After a lost commit response inspect the group before deciding whether to retry.

### Clean up in pages

Use `deleteWhere` when the entire deletion must fit one transaction. For background cleanup, `deletePage` commits up to `limit` matching rows per call and returns the count.

```ts
let filter = { source: 'retired-manual' }
let limit = 256
let removed = 0

do {
  removed = await passages.deletePage({ filter, limit }, signal)
} while (removed === limit)
```

A page requires a nonempty filter and a limit of 1–4,096. Previously committed pages stay deleted if a later call fails. An interrupted call can have an unknown outcome. Recheck the remaining rows before retrying.
Use a stable filter and one deadline. Concurrent writes can introduce new matches. The operation has no cursor or ordering guarantee and is unavailable on `withTransaction(tx)`.

## Combine search records and application SQL

Pass the transaction tag from `sql.begin()` to `docs.withTransaction(tx)` for `get`, `getRange`, `count`, `patch`, `delete`, `upsert`, `deleteWhere` and `replaceWhere`.
The [catalog example](../../examples/search/src/catalog.ts) updates a price and adds a product in the same transaction.
The outer callback owns commit and may run again, so prepare external inputs before entering it.

```ts
await sql.begin({ signal }, async (tx) => {
  let records = docs.withTransaction(tx)
  await tx`UPDATE ${docs.table} SET language = ${'en'} WHERE ${docs.where({ language: 'eng' })}`
  await records.upsert([article])
})
```

Standalone operations that access YDB reject calls inside SQL and raw QueryClient callbacks or transaction hooks on the same client to prevent an independent commit or a wait on the session already in use. Independent clients sharing a driver remain independent.

## Choose a search

```ts
let hits = await docs.knn(
  {
    field: 'embedding',
    vector: [1, 0, 0],
    similarity: 'cosine',
    filter: { language: 'en', $or: [{ title: 'Query retries' }, { title: 'Sessions' }] },
    fields: ['title'],
    limit: 10,
  },
  signal
)
```

Omit `index` when exactly one index of that kind is declared. For hybrid search, the collection can infer a single pair with matching prefix fields.

```ts
let matches = await docs.hybrid({ text: 'query retries', vector: [1, 0, 0], limit: 10 }, signal)
let titles = await docs.hybrid(
  {
    text: 'query retries',
    vector: [1, 0, 0],
    indexes: { text: 'titles', vector: 'nearby' },
    candidates: { text: 100, vector: 200 },
    fusion: { kind: 'rrf', weights: { text: 1, vector: 2 } },
    fields: ['title'],
    limit: 10,
  },
  signal
)
```

- `knn` ranks matching rows exactly. Use `filter: { id: { in: candidateIds } }` to rerank a non-empty list of ANN candidates. For composite keys use `filter: { $or: candidates.map(hit => hit.key) }` on a non-empty candidate list. Independent `in` lists would also match combinations missing from the list. Separate search calls can observe different snapshots.
- `ann` searches a named vector index. Bind every declared prefix column by equality. An approximate search can miss neighbors or return fewer hits.
- `fulltext` uses BM25 with standard tokenization and lowercase normalization by default. A prefixed index computes statistics separately per group.
- `hybrid` uses native reciprocal rank fusion. Both indexes must have the same prefix fields. Each branch admits up to its own `candidates` count (1–65,536, default 10 × `limit` per branch). Weights default to 1 each and affect ranking, not admission to the pool. The optional `candidateFilter` runs after fusion, before the final limit.

For cosine, normalize Float32 embeddings before writing and querying. [YDB multiplies the squared norms in Float32](https://github.com/ydb-platform/ydb/blob/d58ee70f72b6a011c65ad573a17ea94ba2929b9d/ydb/library/yql/udfs/common/knn/knn-distance.h#L322-L333).
The package accepts squared norms from 2⁻⁶² through 2⁶³ for cosine queries and writes to declared cosine indexes. Exact cosine search excludes unsafe stored vectors. Check existing data before building cosine indexes, including rows written by other clients.

The alpha uses [FulltextScore](https://ydb.tech/docs/en/yql/reference/builtins/fulltext?version=main) on a relevance index. All search terms must match by default. The collection uses the standard tokenizer and an explicit lowercase filter, without the stop-word removal of the standard analyzer preset.
For a single integer primary key, Search rejects BM25 filters on that key before sending a query. YDB can silently ignore such a predicate (KIKIMR-28605). This includes nested conditions and, conservatively, `in`. Other columns remain filterable.
For hybrid search, use `candidateFilter: { $or: [{ id: 1n }, { id: 2n }] }` in place of `in` on the first primary key column. Equality and ranges remain available. Bind any index prefix columns through `prefix`.
Logical groups in `filter` apply to other columns. For example, `text: 'query retries'` with `filter: { $or: [{ category: 'sdk' }, { category: 'operations' }] }` still requires both terms.
For [HybridRank](https://ydb.tech/docs/en/yql/reference/syntax/select/hybrid_search?version=main), a row can also qualify through the vector branch alone.

### Filter rows and JSON members

Adjacent fields and JSON members combine with `AND`. Use `$and`, `$or` and `$not` to group conditions.
For scalar columns, use `in` and `ne` for membership and inequality, and `gt`, `gte`, `lt` and `lte` for ranges.
Use `null` and `{ ne: null }` to test nullable non-JSON scalar columns explicitly. Other comparisons follow YQL null semantics.

For a `JsonType` or `OptionalType<JsonType>` field, specify a nonempty object keyed by relative paths.

| Filter                                               | Matches                                                                                                                        |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `{ metadata: { 'tenant.id': '1' } }`                 | The nested member is the JSON string `"1"`. Numbers and arrays do not match.                                                   |
| `{ metadata: { 'tenant.id': { textEquals: '1' } } }` | The scalar compares as text under YDB's lax `JSON_VALUE` rules, including implicit array unwrapping. Both `"1"` and `1` match. |
| `{ metadata: { skillScope: { exists: false } } }`    | The member is absent. JSON `null` counts as present.                                                                           |

Use `'"tenant.id"'` to select a single key containing a dot.
Paths accept only member names separated by dots, including quoted names. Wildcards, array subscripts, unknown escapes and methods are rejected.
For a literal key containing quotes or backslashes, use `JSON.stringify(key)` as the path. Quote the key `'"jsonPath"'` when filtering it alongside a string member named `eq` or `stringEquals` to avoid ambiguity with the old predicate shape.
For early validation before requesting an embedding, import `jsonFilter` from `@ydbjs/search` and use `filter: { metadata: jsonFilter({ thread_id: threadId }) }`.

### Read search results

Search returns up to `limit` hits (1–4,096) in best-first order, with `key` and selected `fields`. Vector and text searches also return the raw `score`. Lower distances and higher similarities or BM25 scores rank first.
The default projection omits vectors. Pass `fields: []` for keys and available scores only. For conditional projections use `fields: includeVector ? ['embedding'] as const : undefined` and check `'embedding' in hit.fields` before reading the vector.
Select only the fields you need because the result is materialized in memory.
`get(keys)` returns full records in input order, omitting duplicates and missing keys. Both `get` and `delete` accept up to 4,096 keys.

## Diversify or rerank a short list

Use `mmr` with `knn`, `ann` or `hybrid` to select diverse results in YDB. Set `limit <= mmr.fetchK <= 256`.
The original search determines the candidate pool. Hybrid search fuses both branches first and applies any `candidateFilter` before selecting up to `fetchK` candidates. Its default budget per branch is 10 × `fetchK`.
MMR picks the highest query cosine first, then balances query cosine against the largest cosine with a previous selection. Use nonzero vectors. The default `lambda` is 0.5. Set it to 0 for diversity after the first result or 1 for pure query cosine. Ties within the pool favor the smaller primary key in the declared column order.
One snapshot query returns the selected fields in MMR order. Candidate vectors stay in YDB unless explicitly projected. Vector hits retain their original score. Hybrid hits have no score.
The [standalone YQL example](../../examples/search/mmr.yql) shows the same selection on a fixed pool.

```ts
import { rerank } from '@ydbjs/search'

let diverse = await docs.knn(
  {
    field: 'embedding',
    similarity: 'cosine',
    vector,
    fields: ['title'],
    limit: 12,
    mmr: { fetchK: 40, lambda: 0.6 },
  },
  signal
)

let results = await rerank(
  diverse,
  {
    query: 'restore backup',
    getText: (hit) => hit.fields.title,
    score: scoreTexts,
    limit: 5,
  },
  signal
)
```

Use `rerank` to score up to 256 materialized hits with an application function outside the database session. Apply access restrictions before passing passages to any external scorer.
Supply `scoreTexts(query, texts, signal)` as an async function returning one finite number per input text in order. Higher values rank first, with ties preserving input order. For an empty list the scorer is skipped. Provider failures propagate. Cancellation stops waiting and the scorer must honor the signal to stop its own work.
Each result contains `{ hit, rerankScore }`. Hybrid hits still have no native numeric score. To rerank BM25 or hybrid hits directly, skip MMR and select only the text fields you need. With `DocumentStore`, use `getText: (hit) => hit.text`.

The [ranking example](../../examples/search/src/ranking.ts) uses a local term scorer and a temporary YDB table.
