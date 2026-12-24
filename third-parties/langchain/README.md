# @ydbjs/langchain

[![langchain coverage](https://codecov.io/gh/ydb-platform/ydb-js-sdk/branch/main/graph/badge.svg?component=langchain)](https://app.codecov.io/gh/ydb-platform/ydb-js-sdk/tree/main/third-parties/langchain)

[YDB](https://ydb.tech) integration for [LangChain.js](https://js.langchain.com) — a vector store and a retriever for native YDB searches.

## Installation

Requires Node.js `^22.23.5 || ^24.22.3 || >=26.13.1`.

```bash
npm install @ydbjs/langchain @ydbjs/core @ydbjs/query @langchain/core@^1.1.29
```

For the OpenAI example, install `@langchain/openai` and set `OPENAI_API_KEY`.

## Usage

### Retrieve documents with native YDB search

Use `YDBRetriever` to plug a search function into a LangChain pipeline. Install `@ydbjs/search`, `@ydbjs/core`, `@ydbjs/query` and `@ydbjs/value` for the [native search examples](../../packages/search/README.md).
The application owns the SQL tag and collection. Keep both open until all calls finish. The retriever runs no DDL.

For BM25, open an existing `DocumentStore` table with its text index. Give each passage a distinct ID and keep its source in metadata.

```typescript
import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'
import { DocumentStore } from '@ydbjs/search'
import { YDBRetriever } from '@ydbjs/langchain'

using driver = new Driver('grpc://localhost:2136/local')
await using sql = query(driver)
await using manuals = new DocumentStore(sql, { table: 'manuals' })

let retriever = new YDBRetriever({
  search: (text, signal) => manuals.search({ text, limit: 5 }, signal),
  document: ({ id, version, chunkIndex, text }) => ({
    id: JSON.stringify([id, version, chunkIndex]),
    pageContent: text,
    metadata: { documentId: id, version, chunkIndex },
  }),
})

let docs = await retriever.invoke('restore backup', { signal: AbortSignal.timeout(5000) })
```

For hybrid search, use a provisioned `SearchCollection` with matching text and vector index prefixes. This example assumes a string ID, a `body` field, a shared `language` prefix and the same embedding model used at ingestion.

```typescript
let hybrid = new YDBRetriever({
  search: async (text, signal) => {
    let vector = await embeddings.embedQuery(text)
    signal.throwIfAborted()
    return articles.hybrid(
      { text, vector, prefix: { language: 'en' }, fields: ['body'], limit: 5 },
      signal
    )
  },
  document: ({ id, fields }) => ({
    id,
    pageContent: fields.body,
    metadata: { language: 'en' },
  }),
})

let pipeline = hybrid.pipe((docs) => docs.map((doc) => doc.pageContent))
let passages = await pipeline.invoke('restore backup', { timeout: 5000 })
```

Bind access rules in trusted application code and select only fields allowed in LangChain callbacks and traces. The search callback receives the query string and the invocation's abort signal.
Forward the signal to the database and to providers that support cancellation. Cancellation stops waiting for the search, but a provider that ignores the signal can keep running.
The mapper preserves native order. For scored queries you can include the score explicitly in metadata. Hybrid hits carry no numeric score.

### Using a connection string

The store creates its own driver and query client. Call `await store.close()` to drain the session pool and close the driver.

```typescript
import { YDBVectorStore } from '@ydbjs/langchain'
import { OpenAIEmbeddings } from '@langchain/openai'

let store = new YDBVectorStore(new OpenAIEmbeddings(), {
  connectionString: 'grpc://localhost:2136/local',
})

await store.addDocuments([
  {
    pageContent: 'LangChain supports YDB',
    metadata: { source: 'docs' },
  },
])

let results = await store.similaritySearch('YDB vector search', 4)

console.log(results)

await store.close()
```

### Using a pre-built Driver

The store creates its own query client for the supplied driver. Close the store to drain that client’s pool, then close the driver when your application has finished with it.

```typescript
import { Driver } from '@ydbjs/core'
import { YDBVectorStore } from '@ydbjs/langchain'
import { OpenAIEmbeddings } from '@langchain/openai'

let driver = new Driver('grpc://localhost:2136/local')

await driver.ready()

let store = new YDBVectorStore(new OpenAIEmbeddings(), { driver })

await store.addDocuments([
  {
    pageContent: 'LangChain supports YDB',
    metadata: { source: 'docs' },
  },
])

let results = await store.similaritySearch('YDB vector search', 4)

console.log(results)

await store.close()
driver.close()
```

### Sharing a session pool

Choose exactly one of `connectionString`, `driver`, `sql` or `queryClient`. Only `connectionString` accepts `driverOptions`.
If the application already calls `query(driver)`, pass its SQL tag to reuse the same session pool.

```typescript
import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'
import { YDBVectorStore } from '@ydbjs/langchain'
import { OpenAIEmbeddings } from '@langchain/openai'

using driver = new Driver('grpc://localhost:2136/local')
await using sql = query(driver)
await using store = new YDBVectorStore(new OpenAIEmbeddings(), { sql })

let results = await store.similaritySearch('YDB vector search', 4)
```

If the application already manages a `QueryClient`, pass `{ queryClient }` instead.
Store operations acquire their own sessions. Run them outside `sql.do()`, `sql.begin()` and `sql.transaction()` callbacks on the same client. Calls inside those callbacks fail before requesting embeddings.
Close the store before the shared client and driver. The store's `close()` rejects new operations and waits for active operations, including document ingestion. It leaves all caller-supplied resources open.

### Static helpers

```typescript
// Create store and insert documents in one call
let store = await YDBVectorStore.fromDocuments(docs, embeddings, {
  connectionString: 'grpc://localhost:2136/local',
})
```

```typescript
// Connect to an existing table without running CREATE TABLE
let store = YDBVectorStore.fromExistingTable(embeddings, {
  driver,
  table: 'my_vectors',
})
```

With `dropExistingTable: true`, the store drops the table once before its first lazy creation. If creation fails after the drop was confirmed, the next operation retries `CREATE TABLE IF NOT EXISTS`. If the drop itself fails, subsequent operations that need the table return that error. Call `drop()` explicitly to request deletion again.

A successful `await store.drop()` consumes the initial drop option even on an unused store. The next operation creates the table if necessary, preserving any data written by another store in the meantime. Concurrent calls to `drop()` on the same store share the pending deletion. Finish outstanding reads and writes before deliberately dropping a table they use.

### Inserting documents

`addDocuments(documents, { ids })` and `addVectors(vectors, documents, { ids })` accept explicit IDs.
`options.ids` takes precedence over `Document.id`. If neither is supplied, the store generates a UUID.
The `ids` array must contain one non-empty string per document.
For example, `store.addDocuments([doc], { ids: [''] })` rejects before embedding or schema initialization.
`addVectors` also checks `options.ids` before schema initialization.
When `options.ids` is omitted, the store also validates `Document.id` before schema initialization. In `addDocuments` this happens before embedding.

```typescript
await store.addDocuments(docs, { ids: ['source-a', 'source-b'] })
await store.addVectors(vectors, docs, { ids: ['source-a', 'source-b'] })
```

Inserting the same ID replaces the document (`UPSERT`). This also applies to IDs supplied by LangChain `index()` with a `RecordManager`.

`batchSize` limits both embedding requests and YDB write batches and defaults to 32 documents.
Once `close()` starts, new text searches and non-empty document writes reject before contacting the embedding model.
`addVectors` captures the first write batch before table setup. Keep inputs for later batches intact until the returned promise settles.
Batches run sequentially and commit separately.
If a later batch fails, earlier writes remain.
Generated UUIDs stay fixed across internal write retries. Supply stable IDs when retrying a failed call, since a new call generates new UUIDs.

Embeddings must be non-empty, contain finite Float32 values, and have a consistent dimension within an ingestion call. With an index, ingestion and query vectors must match `indexVectorDimension`. Without an index, the store does not infer the dimension of existing rows; use a table with compatible embeddings when changing models.

### Metadata filtering

```typescript
// Each key-value pair becomes a JSON_VALUE predicate; multiple pairs use AND.
// Note: incompatible with indexEnabled: true.
let results = await store.similaritySearch('query', 4, {
  source: 'docs',
  lang: 'en',
})
```

Filter values are strings. Keys are relative JSON paths. `tenant.id` selects the nested `id` field of `tenant`, while `'"tenant.id"'` selects a literal field named `tenant.id`.

```typescript
await store.similaritySearch('query', 4, { 'tenant.id': 'nested-value' })
await store.similaritySearch('query', 4, { '"tenant.id"': 'literal-value' })
```

### Approximate nearest-neighbour index

```typescript
let store = new YDBVectorStore(embeddings, {
  driver,
  indexEnabled: true,
  indexVectorDimension: 1536, // length of vectors your embeddings model produces
})

await store.addDocuments(docs)
await store.createVectorIndex() // build once after the initial load
```

### Cancellation and timeouts

Pass `signal` to control cancellation for each operation. Use `AbortSignal.timeout(milliseconds)` for a time limit, or combine it with an application signal using `AbortSignal.any(...)`. Retrievers propagate the signal supplied to `invoke`, including when used inside a `RunnableSequence`.

```typescript
await store.addDocuments(docs, {
  ids,
  signal: AbortSignal.timeout(30_000),
})
let retriever = store.asRetriever({
  k: 4,
  filter: { source: 'docs' },
})
let results = await retriever.invoke('query', {
  signal: AbortSignal.any([externalSignal, AbortSignal.timeout(5_000)]),
})
```

Search methods retain the standard LangChain signatures: `similaritySearch(query, k?, filter?, callbacks?)`, `similaritySearchWithScore(query, k?, filter?, callbacks?)`, and `similaritySearchVectorWithScore(vector, k, filter?)`. For cancellable text search, pass `signal` through the retriever's `invoke` configuration. `addDocuments`, `addVectors`, and `delete` accept `signal` in their existing options; `drop` and `createVectorIndex` accept an optional `{ signal }` argument.

The signal covers the complete call: embedding, schema initialization, all batches, and query retries. The time limit starts when the signal is created; reusing the signal shares the same deadline. A cancelled operation starts no further writes. LangChain's `EmbeddingsInterface` does not accept a cancellation signal, so an already dispatched embedding request may continue running. The store stops waiting for it, and `close()` does not wait for that request after the operation is cancelled. Cancelling a YDB write does not establish whether it committed; keep document IDs stable when retrying.

Store argument and state errors use the `YDBVectorStoreError` classes. YDB, embedding-provider, and vector-value errors retain their original types.

## Search strategies

| Strategy                     | Sort order | Best match    |
| ---------------------------- | ---------- | ------------- |
| `CosineSimilarity` (default) | DESC       | highest score |
| `InnerProductSimilarity`     | DESC       | highest score |
| `CosineDistance`             | ASC        | lowest score  |
| `EuclideanDistance`          | ASC        | lowest score  |
| `ManhattanDistance`          | ASC        | lowest score  |

```typescript
import { YDBVectorStore, YDBSearchStrategy } from '@ydbjs/langchain'

let store = new YDBVectorStore(embeddings, {
  driver,
  strategy: YDBSearchStrategy.EuclideanDistance,
})
```

## License

Apache-2.0
