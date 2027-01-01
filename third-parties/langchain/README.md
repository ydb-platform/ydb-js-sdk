# @ydbjs/langchain

[![langchain coverage](https://codecov.io/gh/ydb-platform/ydb-js-sdk/branch/main/graph/badge.svg?component=langchain)](https://app.codecov.io/gh/ydb-platform/ydb-js-sdk/tree/main/third-parties/langchain)

[YDB](https://ydb.tech) stores LangChain documents, metadata and embeddings in one row table.
Use `YDBVectorStore` to write and search documents, or `YDBRetriever` to read an existing table from a separate service.
Both use `SearchCollection` from `@ydbjs/search` internally. Applications import the adapters from `@ydbjs/langchain`.

## Installation

Requires Node.js `^22.23.5 || ^24.22.3 || >=26.13.1`.

```bash
npm install @ydbjs/langchain@alpha @ydbjs/core@alpha @ydbjs/query@alpha @langchain/core@^1.1.29
```

For the OpenAI examples, install `@langchain/openai` and set `OPENAI_API_KEY`.
The [local retrieval example](../../examples/langchain/retrieval.js) uses deterministic vectors and requires no API key.

## Quick Start

The store creates the table on the first nonempty write. Searches, deletions and index builds require an existing table. Exact vector search works without an index.

```typescript
import { OpenAIEmbeddings } from '@langchain/openai'
import { YDBVectorStore } from '@ydbjs/langchain'

let connectionString = 'grpc://localhost:2136/local'
let embeddings = new OpenAIEmbeddings({ model: 'text-embedding-3-small' })

await using store = new YDBVectorStore(embeddings, {
  connectionString,
  table: 'search/knowledge',
})

await store.addDocuments([
  { id: 'backup', pageContent: 'Recover from backup', metadata: { source: 'manual' } },
  { id: 'snapshot', pageContent: 'Restore a snapshot', metadata: { source: 'faq' } },
])

let retriever = store.asRetriever({ k: 2 })
let docs = await retriever.invoke('restore data', { timeout: 5000 })

console.log(docs.map((doc) => doc.pageContent))
```

`invoke()` returns LangChain `Document[]` in YDB rank order, with the original IDs, text and metadata.
Keep the store open while its retrievers are in use.

### Table paths

Pass a table path in `table`. A leading `/` makes the path absolute. YDB resolves relative paths from the database in `connectionString`.
For example, with `grpc://localhost:2136/local`, both `search/knowledge` and `/local/search/knowledge` refer to the same table.
If you pass `driver`, `queryClient` or `sql`, relative paths use that connection's database.

## Choose a search mode

| Search             | From a store                                                      | Standalone `mode` | Required index      | Metadata filter |
| ------------------ | ----------------------------------------------------------------- | ----------------- | ------------------- | --------------- |
| Exact vector       | `asRetriever()` with the default store settings                   | `knn`             | None                | Yes             |
| Approximate vector | `asRetriever()` with `indexEnabled: true`                         | `ann`             | Vector              | No              |
| BM25               | `asRetriever({ searchType: 'fulltext' })`                         | `fulltext`        | Full-text relevance | Yes             |
| Hybrid             | `asRetriever({ searchType: 'hybrid' })` with `indexEnabled: true` | `hybrid`          | Both                | No              |

The standalone retriever returns at most `k` documents, with a default of 4 and a range of 1–4,096.
Hybrid search combines BM25 and vector ranks in YDB using reciprocal rank fusion. Hybrid results have no numeric score.
Check that your YDB deployment supports full-text relevance indexes and `HybridRank` before using those modes.

### Build indexes once

Open the same table with the embedding model used for ingestion.
Load a representative set of documents before building the vector index. The index does not retrain on each write.
Use a server with consistent vector index builds enabled or pause writers during the build.

```typescript
await using indexed = new YDBVectorStore(embeddings, {
  connectionString,
  table: 'search/knowledge',
  indexEnabled: true,
  indexVectorDimension: 1536,
})

let signal = AbortSignal.timeout(120_000)

await indexed.createFullTextIndex({ signal })
await indexed.createVectorIndex({ signal })

let lexical = indexed.asRetriever({
  searchType: 'fulltext',
  filter: { source: 'manual' },
  k: 5,
})

let hybrid = indexed.asRetriever({ searchType: 'hybrid', k: 5 })

let matches = await lexical.invoke('backup', { timeout: 5000 })
let passages = await hybrid.invoke('recover from backup', { timeout: 5000 })
```

For BM25 alone, call `createFullTextIndex()` on an ordinary store. BM25 never invokes the embedding provider.
Index builds are independent operations. If a timeout interrupts a build, check the index state before retrying.

| Store option             | Default                            | Purpose                              |
| ------------------------ | ---------------------------------- | ------------------------------------ |
| `fullTextIndexName`      | `langchain_fulltext_index`         | BM25 index on the document text      |
| `indexName`              | `langchain_vector_index`           | Vector index on the packed embedding |
| `indexVectorDimension`   | Required with `indexEnabled: true` | Number of coordinates per embedding  |
| `indexConfigLevels`      | `2`                                | Tree depth                           |
| `indexConfigClusters`    | `128`                              | Clusters per level                   |
| `indexTreeSearchTopSize` | `1`                                | Search breadth at query time         |

### Read an existing table

`YDBRetriever` is read-only. It runs no schema setup and requires an existing LangChain table with the indexes needed for the chosen mode.
A service using only BM25 can run without an embedding model.

```typescript
import { YDBRetriever } from '@ydbjs/langchain'

await using retriever = new YDBRetriever({
  connectionString: 'grpc://localhost:2136/local',
  table: '/local/search/knowledge',
  mode: 'fulltext',
  filter: { source: 'manual' },
  k: 5,
})

let pipeline = retriever.pipe((docs) => docs.map((doc) => doc.pageContent))
let passages = await pipeline.invoke('backup', { timeout: 5000 })
```

For `knn`, `ann` and `hybrid`, pass `embeddings` with an `embedQuery` method.
Use the original embedding model, vector strategy and index names. Set `columnMap` if the table uses custom physical names.

```typescript
await using reader = new YDBRetriever({
  connectionString,
  table: 'search/knowledge',
  mode: 'hybrid',
  embeddings,
  k: 5,
})

let hits = await reader.invoke('restore a snapshot', { timeout: 5000 })
```

## Driver Lifecycle

Pass exactly one source to the store or standalone retriever.
Use `await using` or call `await store.close()` or `await retriever.close()` at shutdown.

| Source                 | Resources released by the adapter                                  |
| ---------------------- | ------------------------------------------------------------------ |
| `connectionString`     | Its pool, then its driver. Only this form accepts `driverOptions`. |
| `driver`               | Its pool. The application owns the driver.                         |
| `sql` or `queryClient` | None. The application owns the shared pool and driver.             |

If the application already calls `query(driver)`, pass its SQL tag to reuse the same pool.

```typescript
import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'

using driver = new Driver('grpc://localhost:2136/local')
await using sql = query(driver)
await using store = new YDBVectorStore(embeddings, { sql, table: 'search/knowledge' })

await store.similaritySearch('recover data', 4)
```

Run adapter operations outside `sql.do()`, `sql.begin()` and `sql.transaction()` callbacks on the same client. They acquire their own sessions.
Close the adapter before closing shared resources. The store rejects new operations during shutdown and waits for active operations, including ingestion.

## Static Helpers

`YDBVectorStore.fromDocuments(docs, embeddings, { connectionString })` creates a store and inserts the documents.
Use `YDBVectorStore.fromExistingTable(embeddings, { connectionString, table: 'search/knowledge' })` to skip table creation in a service that also needs to write documents.

When a function owns the store through `await using`, await `invoke()` before leaving the scope.

```typescript
async function search(question: string) {
  await using store = YDBVectorStore.fromExistingTable(embeddings, {
    connectionString,
    table: 'search/knowledge',
  })

  return await store.asRetriever().invoke(question)
}
```

## Inserting Documents

```typescript
await store.addDocuments(docs, { ids: ['source-a', 'source-b'] })
await store.addVectors(vectors, docs, { ids: ['source-a', 'source-b'] })
```

`options.ids` takes precedence over `Document.id`. If neither is supplied, the store generates a UUID.
Supply one non-empty string per document. IDs must be unique across each call to `addDocuments()` or `addVectors()`, regardless of `batchSize`.
Inserting an existing ID replaces the row, including when LangChain `index()` supplies the ID through a `RecordManager`.
Invalid IDs fail before embedding or schema initialization.
For `fromTexts()`, pass one metadata object for all texts or an array with one entry per text.

`batchSize` limits both embedding requests and write batches. It defaults to 32 documents.
Both `addDocuments()` and `addVectors()` split writes automatically at 4,096 rows or 8 MiB of estimated payload, including IDs, text, serialized metadata and packed vectors.
When the dimension is unknown, the first request reserves space for the largest supported vector per document. Subsequent requests use the actual dimension.
A document that cannot fit on its own fails before embedding. If it fits only with a smaller vector, the store embeds it alone and checks the actual size before writing.
`addDocuments()` captures text and serializes metadata for the current batch before requesting embeddings. Invalid JSON fails the batch before calling the model.
Keep inputs for later batches intact until the promise settles. Batches commit sequentially and independently.
If a later batch fails, earlier writes remain. Generated IDs stay fixed during internal retries. Supply stable IDs when retrying a failed call.

Use finite vectors of the same dimension and one model per table. Cosine search requires nonzero vectors.
With an index, ingestion and query vectors must match `indexVectorDimension`.

### Check model and dimension

New tables store the vector format and dimension from the first batch in YDB table attributes.
To distinguish models of equal dimension, set `embeddingModel` to a stable model ID including its revision when creating the table. Supply the same ID when reopening the store or using a vector mode in `YDBRetriever`.
Search, writes and deletion by ID require permission to read the schema. The adapter checks the mapped single-column primary key with `DescribeTable` and verifies the vector layout for vector operations.
An indexed store opened with `fromExistingTable()` checks the stored layout before requesting embeddings. Without a configured dimension, the adapter needs the first vector to check the layout.
For an external table without the vector attribute, omit `embeddingModel`. The adapter can verify dimensions from a vector index, but only a matching attribute can verify the model ID.
Reopen the adapter if another process replaces the table.

## Similarity Search

Text queries must contain at least one non-whitespace character.

```typescript
let docs = await store.similaritySearch('restore data', 4)
let scored = await store.similaritySearchWithScore('restore data', 4)
let vectorResults = await store.similaritySearchVectorWithScore(queryVector, 4)
```

The two methods ending in `WithScore` return `[Document, score][]`.
With `k: 0`, these similarity methods return an empty array without requesting embeddings or accessing the table.

### Diversify vector results with MMR

Use LangChain's standard `mmr` mode when the nearest documents repeat the same information.
YDB selects candidates using the configured vector metric and balances query relevance against similarity to previous selections using cosine similarity in the same query.

```typescript
let retriever = store.asRetriever({
  searchType: 'mmr',
  k: 4,
  searchKwargs: { fetchK: 20, lambda: 0.3 },
})

let passages = await retriever.invoke('restore data')
```

Set `fetchK` between `k` and 256. The default is the larger of 20 and `k`.
Set `lambda` between 0 for diversity and 1 for relevance. The default is 0.5.
Use nonzero vectors. Only selected documents travel back to LangChain.

## Metadata Filtering

Exact vector and full-text searches compare JSON scalars as text. A filter such as `{ revision: '1' }` matches both the number `1` and the string `"1"`. Multiple conditions use `AND`.
Use `tenant.id` for a nested field or `'"tenant.id"'` for a single key containing a dot.
Use a plain object with enumerable string keys and string values. Accessors, hidden properties, symbols, wildcards, array subscripts and methods are rejected.

```typescript
let results = await store.similaritySearch('backup', 4, {
  source: 'manual',
  'tenant.id': 'docs',
})
```

Vector searches with `indexEnabled: true` use ANN and reject metadata filters. A full-text retriever on the same store can still use a filter.

## Cancellation and Timeouts

```typescript
let signal = AbortSignal.any([externalSignal, AbortSignal.timeout(5000)])
let docs = await retriever.invoke('restore data', { signal })
```

Pass `signal` to `addDocuments`, `addVectors`, `delete`, `drop`, `createFullTextIndex` and `createVectorIndex` in their options.
Retrievers use the signal supplied to `invoke`, including inside a `RunnableSequence`.
Reusing one signal shares its deadline across calls.
Cancellation stops the adapter from waiting for embeddings. A provider that ignores cancellation may keep running.
A cancelled write may have committed. Check the stored data before repeating a write that could overwrite concurrent edits.

Store argument and state errors use the `YDBVectorStoreError` classes. YDB and embedding-provider errors retain their own types.

## Search Strategies

| Strategy                     | Sort order | Best match    |
| ---------------------------- | ---------- | ------------- |
| `CosineSimilarity` (default) | DESC       | highest score |
| `InnerProductSimilarity`     | DESC       | highest score |
| `CosineDistance`             | ASC        | lowest score  |
| `EuclideanDistance`          | ASC        | lowest score  |
| `ManhattanDistance`          | ASC        | lowest score  |

```typescript
import { YDBSearchStrategy } from '@ydbjs/langchain'

await using distances = new YDBVectorStore(embeddings, {
  connectionString,
  strategy: YDBSearchStrategy.EuclideanDistance,
})
```

## Column Name Overrides

The default table is `langchain_vectors`. New tables have four `NOT NULL` columns, a primary key `id` of type `Utf8`, `document` of type `Utf8`, `embedding` of type `String` and `metadata` of type `Json`.
The adapter reads existing tables without migrating them. A document needs a non-empty ID and a non-null text value.
If the metadata column contains SQL `NULL` or the JSON literal `null`, LangChain returns `metadata: {}`. Null members inside an object are preserved. Other top-level JSON values must be objects.
Writes still require object metadata. Omit metadata to store an empty object.
Use `columnMap` to select the corresponding physical columns.

```typescript
await using store = YDBVectorStore.fromExistingTable(embeddings, {
  connectionString,
  table: 'search/my_vectors',
  columnMap: {
    id: 'doc_id',
    document: 'doc_text',
    embedding: 'doc_vec',
    metadata: 'doc_meta',
  },
})
```

## Deleting Documents

For large ID lists, `delete({ ids })` sends batches of up to 4,096 IDs in one transaction with a shared cancellation signal.
This also applies to incremental cleanup in LangChain. YDB transaction limits still apply.
New document writes, stale ID deletion and `RecordManager` updates are separate operations.

`store.delete({ ids: ['backup'] })` removes specific documents. An empty ID array alone issues no queries.
`store.delete({ deleteAll: true })` removes all rows. `store.drop()` removes the entire table and its indexes.
Wait for outstanding reads and writes to finish before dropping a table.

The store never drops a table automatically. The removed `dropExistingTable` option raises a configuration error.
Call `await store.drop()` explicitly to remove the table.
Concurrent `drop()` calls share one deletion. The next write can provision a new table. Rebuild any indexes needed for retrieval.
After an uncertain drop, check the table state. The store propagates the error until you explicitly retry the drop or open another instance.

## Examples

From a repository checkout with dependencies installed, run the local retrieval example against a test database with permission to create tables and indexes.
It creates a temporary table, compares BM25, ANN and hybrid results, then drops the table.

```bash
npm run build -- --filter=@ydbjs/examples-langchain...
YDB_CONNECTION_STRING=grpc://localhost:2136/local npm run retrieval --workspace=examples/langchain
```

The [OpenAI example](../../examples/langchain/index.js) uses `OPENAI_API_KEY` and drops its example tables. Run it only on a test database.

## License

Apache-2.0
