# @ydbjs/langchain

[![langchain coverage](https://codecov.io/gh/ydb-platform/ydb-js-sdk/branch/v6/graph/badge.svg?component=langchain)](https://app.codecov.io/gh/ydb-platform/ydb-js-sdk/tree/v6/third-parties/langchain)

[YDB](https://ydb.tech) integration for [LangChain.js](https://js.langchain.com) — a `VectorStore` backed by YDB with KNN search support.

## Installation

Requires Node.js `>=20.19.0`.

```bash
npm install @ydbjs/langchain @langchain/core@^1.1.29
```

For the OpenAI example, install `@langchain/openai` and set `OPENAI_API_KEY`.

## Usage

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

### Sharing a QueryClient

Use `@ydbjs/query` 6.4 or later in the v6 line for the `@ydbjs/query/client` entry point.

Pass `queryClient` to share an existing session pool across stores and application queries. The caller owns the shared client and its driver.

```typescript
import { Driver } from '@ydbjs/core'
import { QueryClient } from '@ydbjs/query/client'
import { YDBVectorStore } from '@ydbjs/langchain'
import { OpenAIEmbeddings } from '@langchain/openai'

using driver = new Driver('grpc://localhost:2136/local')
await using queryClient = new QueryClient(driver)
await using store = new YDBVectorStore(new OpenAIEmbeddings(), { queryClient })

let results = await store.similaritySearch('YDB vector search', 4)
```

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

```typescript
await store.addDocuments(docs, { ids: ['source-a', 'source-b'] })
await store.addVectors(vectors, docs, { ids: ['source-a', 'source-b'] })
```

Inserting the same ID replaces the document (`UPSERT`). This also applies to IDs supplied by LangChain `index()` with a `RecordManager`.

`addDocuments` calls the embedding model once with all input texts. `batchSize` limits the number of documents in each YDB write and defaults to 32.
Once `close()` starts, new text searches and non-empty document writes reject before contacting the embedding model.
`addVectors` captures the first write batch before table setup. Keep inputs for later batches intact until the returned promise settles.
Batches run sequentially and commit separately.
If a later batch fails, earlier writes remain.
Generated UUIDs stay fixed across internal write retries. Supply stable IDs when retrying a failed call, since a new call generates new UUIDs.

For precomputed embeddings, `addVectors` and `similaritySearchVectorWithScore` accept `number[]` and `Float32Array` vectors. Both use the same YDB String encoding of little-endian Float32 coordinates followed by the format marker. Set `indexVectorDimension` to the dimension produced by your model when enabling a vector index. Use a table with compatible embeddings when changing models.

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

await using store = new YDBVectorStore(embeddings, {
  connectionString: 'grpc://localhost:2136/local',
  strategy: YDBSearchStrategy.EuclideanDistance,
})
```

## License

Apache-2.0
