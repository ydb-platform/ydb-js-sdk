# @ydbjs/langchain

[YDB](https://ydb.tech) integration for [LangChain.js](https://js.langchain.com) — a `VectorStore` backed by YDB with KNN search support.

## Installation

```bash
npm install @ydbjs/langchain @langchain/core
```

## Usage

### Using a connection string

The store creates and owns the driver. Call `store.close()` when done.

```typescript
import { YDBVectorStore } from '@ydbjs/langchain'
import { OpenAIEmbeddings } from '@langchain/openai'

const store = new YDBVectorStore(new OpenAIEmbeddings(), {
  connectionString: 'grpc://localhost:2136/local',
})

await store.addDocuments([{ pageContent: 'LangChain supports YDB', metadata: { source: 'docs' } }])

const results = await store.similaritySearch('YDB vector search', 4)
console.log(results)

store.close()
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

Pass the SQL tag your application already uses to share its sessions. The store does not close a supplied tag or its underlying Driver. Wait for store operations to settle before disposing the application-owned resources.

```ts
import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'
import { YDBVectorStore } from '@ydbjs/langchain'

using driver = new Driver('grpc://localhost:2136/local')
await driver.ready()
await using sql = query(driver)
await using store = new YDBVectorStore(embeddings, { sql })

await store.addDocuments([{ id: 'one', pageContent: 'YDB', metadata: {} }])
```

With a v6 release that exports `@ydbjs/query/client`, an application can also construct its own `QueryClient` and pass `{ sql: query(client) }`. Use the `query` function from the same package installation as that client. The store uses the supplied tag to build fragments and execute queries.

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
