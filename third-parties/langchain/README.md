# @ydbjs/langchain

[YDB](https://ydb.tech) integration for [LangChain.js](https://js.langchain.com) — a `VectorStore` backed by YDB with KNN search support.

## Installation

```bash
npm install @ydbjs/langchain @langchain/core
```

## Usage

### Using a connection string

The store creates and owns the driver. Call `await store.close()` when done.

```typescript
import { YDBVectorStore } from '@ydbjs/langchain'
import { OpenAIEmbeddings } from '@langchain/openai'

const store = new YDBVectorStore(new OpenAIEmbeddings(), {
  connectionString: 'grpc://localhost:2136/local',
})

await store.addDocuments([{ pageContent: 'LangChain supports YDB', metadata: { source: 'docs' } }])

const results = await store.similaritySearch('YDB vector search', 4)
console.log(results)

await store.close()
```

### Using a pre-built Driver

Pass your own `Driver` instance — its lifecycle is yours to manage.

```typescript
import { Driver } from '@ydbjs/core'
import { YDBVectorStore } from '@ydbjs/langchain'
import { OpenAIEmbeddings } from '@langchain/openai'

const driver = new Driver('grpc://localhost:2136/local')
await driver.ready()

const store = new YDBVectorStore(new OpenAIEmbeddings(), { driver })

await store.addDocuments([{ pageContent: 'LangChain supports YDB', metadata: { source: 'docs' } }])

const results = await store.similaritySearch('YDB vector search', 4)
console.log(results)

await store.close()
driver.close()
```

### Static helpers

```typescript
// Create store and insert documents in one call
const store = await YDBVectorStore.fromDocuments(docs, embeddings, {
  connectionString: 'grpc://localhost:2136/local',
})

// Connect to an existing table without running CREATE TABLE
const store = YDBVectorStore.fromExistingTable(embeddings, {
  driver,
  table: 'my_vectors',
})
```

With `dropExistingTable: true`, the store drops the table once before its first lazy creation. If creation fails after the drop was confirmed, the next operation retries `CREATE TABLE IF NOT EXISTS`. If the drop itself fails, subsequent operations that need the table return that error; call `drop()` explicitly to request deletion again.

A successful `await store.drop()` consumes the initial drop option even on an unused store. The next operation creates the table if necessary, preserving any data written by another store in the meantime. Concurrent calls to `drop()` on the same store share the pending deletion. Finish outstanding reads and writes before deliberately dropping a table they use.

### Metadata filtering

```typescript
// Each key-value pair becomes a JSON_VALUE predicate; multiple pairs use AND.
// Note: incompatible with indexEnabled: true.
const results = await store.similaritySearch('query', 4, {
  source: 'docs',
  lang: 'en',
})
```

### Approximate nearest-neighbour index

```typescript
const store = new YDBVectorStore(embeddings, {
  driver,
  indexEnabled: true,
  indexVectorDimension: 1536, // length of vectors your embeddings model produces
})

await store.addDocuments(docs)
await store.createVectorIndex() // build once after the initial load
```

Pass stable IDs when ingestion may be retried. Each batch commits separately. Earlier batches can remain in YDB when a later batch fails. Both `addDocuments(docs, { ids })` and `addVectors(vectors, docs, { ids })` use the supplied IDs in input order. Without the option they use each `Document.id` and generate a UUID for documents without one.

For precomputed embeddings, `addVectors` and `similaritySearchVectorWithScore` accept regular number arrays and `Float32Array` views. The stored YDB String remains little-endian Float32 coordinates followed by the format marker. No table migration is needed. The v6 `batchSize` applies to database writes; `addDocuments` calls the embedding model once with the complete input.

### Share a Query session pool

Use `@ydbjs/query` 6.4 or later in the v6 line to pass an application-owned `QueryClient`. The store uses its existing sessions. Closing the store leaves the client and Driver open for their owner.

```ts
import { Driver } from '@ydbjs/core'
import { QueryClient } from '@ydbjs/query/client'
import { YDBVectorStore } from '@ydbjs/langchain'

using driver = new Driver('grpc://localhost:2136/local')
await using queryClient = new QueryClient(driver)
await using store = new YDBVectorStore(embeddings, { queryClient })
await store.addDocuments([{ id: 'one', pageContent: 'YDB', metadata: {} }])
```

With `{ driver }`, the store creates and closes its own QueryClient. With `{ connectionString }`, it also owns the Driver.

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

const store = new YDBVectorStore(embeddings, {
  driver,
  strategy: YDBSearchStrategy.EuclideanDistance,
})
```

## License

Apache-2.0
