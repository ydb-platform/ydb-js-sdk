# @ydbjs/mastra

Register `YDBVector` in Mastra to persist dense vectors and JSON metadata in YDB. Use `createYDBSearchTool` separately to expose a text query to an agent, including BM25 and hybrid searches.

```sh
npm install @ydbjs/mastra @ydbjs/search @ydbjs/core @ydbjs/query @ydbjs/value @mastra/core@^1.91.0 zod@^4
```

## Run the examples

Run the [vector store](../../examples/mastra/src/vector.ts), [search tool](../../examples/mastra/src/tool.ts), [semantic memory](../../examples/mastra/src/memory.ts) and [Workspace search](../../examples/mastra/src/workspace.ts) against a test database with schema write access. They create and drop a uniquely named table and need no external model or API key. From a repository checkout with dependencies installed, run

```sh
npm run build -- --filter=@ydbjs/examples-mastra...
YDB_CONNECTION_STRING=grpc://localhost:2136/local npm start --workspace=examples/mastra
```

## Store and retrieve vectors

```ts
import { Mastra } from '@mastra/core/mastra'
import { YDBVector } from '@ydbjs/mastra'

await using ydb = new YDBVector({
  id: 'knowledge',
  connectionString: 'grpc://localhost:2136/local',
})
let mastra = new Mastra({ vectors: { ydb } })
let store = mastra.getVector('ydb')
let indexName = 'guides'

await store.createIndex({ indexName, dimension: 2, metric: 'cosine', metadataFields: ['source'] })
await store.upsert({
  indexName,
  ids: ['p1', 'p2'],
  vectors: [
    [1, 0],
    [0, 1],
  ],
  metadata: [
    { source: 'manual', text: 'Take a snapshot.' },
    { source: 'manual', text: 'Restore a backup.' },
  ],
})
let hits = await store.query({
  indexName,
  queryVector: [0, 1],
  topK: 5,
  filter: { source: 'manual' },
})
```

If your application already has a driver, pass it directly.

```ts
import { Driver } from '@ydbjs/core'

using driver = new Driver(connectionString)
await using store = new YDBVector({ id: 'knowledge', driver })
```

Pass exactly one connection source. Keep the store open while Mastra uses it. At shutdown, `await using` or `await store.close()` stops new calls, waits for accepted operations and releases resources in the following order.

| Option             | Resources closed by the store                                                        |
| ------------------ | ------------------------------------------------------------------------------------ |
| `connectionString` | Its own query pool, then its driver. Optional `driverOptions` configure this driver. |
| `driver`           | Its own query pool. The caller retains the driver.                                   |
| `queryClient`      | None. The caller owns the shared pool and driver.                                    |
| `sql`              | None. The store borrows the pool behind the application's SQL tag.                   |

Call vector store methods outside SQL callbacks.

Use the same store ID and index name to reopen data in another process. Keep model version and preprocessing consistent. Store IDs and index names accept 1–100 ASCII letters, digits, underscores or hyphens. Use separate stores or indexes for separate access scopes. Never let a model choose the index, mutation scope or table name.

Each logical Mastra index maps to a row table. `store.tableName(indexName)` gives the physical name for native access with `SearchCollection`.
The table has a Utf8 key `id`, a packed Float32 vector in `embedding`, JSON `metadata`, and required Utf8 columns `meta_<field>` for explicit `metadataFields`. Keep those columns consistent with metadata in native writes.
The store ID, dimension, metric and field names persist in a table attribute with a 4,096-byte limit.
The adapter performs exact KNN search, which may scan the table. Creating a logical index does not build an ANN tree.

Keep a `YDBVector` instance open across searches. Each instance caches up to 128 recently used index layouts. It never caches hits.
`createIndex()` verifies and caches the layout. Without initialization, the first `query()` for an index loads and checks it with one `DescribeTable` request. Concurrent queries share that lookup. A warm query needs only `ExecuteQuery` under normal operation.
Writes, schema inspection and ownership checks before deletion still read current table metadata. `deleteIndex()` evicts the local entry even if the outcome is uncertain.
Coordinate schema changes across clients. After another process replaces a table or changes its attributes, reopen the store before searching again. A cached metric can otherwise silently change the ranking.

- `createIndex` checks the existing layout. Omit `metadataFields` to reuse an existing set of required columns. An explicit list, including `[]`, must match the stored layout.
- `listIndexes()` enumerates managed tables in this store. `describeIndex({ indexName })` includes an exact count. `deleteIndex({ indexName })` drops the managed table and all its data. Coordinate schema changes with other writers. The ownership check and drop are separate RPCs. Use `disableInit: true` or `MASTRA_DISABLE_STORAGE_INIT=true` to validate existing tables without DDL and disallow dropping them.
- Use up to 4096 records per write, within the search batch budget. Supply stable string IDs for retryable ingestion. Omitted IDs are generated once per call. After a lost commit response inspect the records before resubmitting. Optional `signal` is part of each request.
- `query` requires a dense vector. The default `topK` is 10. Scores use cosine similarity, inner product or `1 / (1 + distance)` for Euclidean distance. Higher scores rank first. An optional `minScore` is exclusive. Set `includeVector: true` to fetch coordinates.
- `updateVector({ indexName, id, update })` changes the supplied vector or replaces the full metadata object on an existing row. `deleteVector` accepts an ID. `deleteVectors` accepts IDs or a nonempty filter.
- Set `maxGroupRows` from 1 to 4096 to enable atomic application deletes by filter and atomic source replacement. For example, pass `deleteFilter: { source: 'manual' }` in the same upsert as a complete new batch. All replacement rows must match this equality group. A conflicting ID outside the group or a union of old and new IDs over budget aborts the operation.

## Use Mastra Memory

The [Memory example](../../examples/mastra/src/memory.ts) uses `@mastra/memory` with local embeddings and an in-memory message store. It checks that a closer vector owned by another user cannot hide the matching message, then waits for deletion to finish.
Run it with `npm run memory --workspace=examples/mastra` after setting `YDB_CONNECTION_STRING`.

Pass `YDBVector` as `vector` to Mastra Memory alongside your embedder. Memory still needs its own message storage.
Mastra Memory's `metadataIndexes` are optional hints. YDB can filter these JSON fields without creating physical indexes or requiring every message to have a resource ID.
`SemanticRecall` applies the thread or resource scope and your metadata filter in YDB before selecting the nearest hits.

```ts
import { SemanticRecall } from '@mastra/core/processors'
import { YDBVector } from '@ydbjs/mastra'

await using vector = new YDBVector({ id: 'memory', connectionString })

let recall = new SemanticRecall({
  vector,
  storage: memoryStorage,
  embedder,
  scope: 'thread',
  filter: { project: 'docs' },
})
```

Use the same processor for input and output and keep the vector store open while the agent runs.
When using `@mastra/memory`, wait for `await memory.settled()` before closing the store so that background cleanup can finish.

Reserve `memory_messages` (1536 dimensions), `memory_messages_<dimension>` (other dimensions) and `memory_observations_<dimension>` for Memory.
On these indexes, `deleteVectors` with exactly `{ thread_id: threadId }` or, for messages only, `{ message_id: { $in: ids } }` runs paged cleanup regardless of `maxGroupRows`.
The adapter checks the stored dimension and commits up to 256 rows at a time, using one signal across pages (120 seconds if omitted).
A failure or cancellation can leave committed pages and an uncertain last page. The adapter warns with the confirmed row count and rethrows. Memory can catch background errors, so `settled()` alone does not confirm deletion.
To finish interrupted cleanup, stop writes to the affected scope and repeat the same filter through `deleteVectors`.

## Search application-managed files with Workspace

Use Workspace for vector search over a dedicated YDB index. The application owns the list of files, prepares chunks and updates the index on confirmed file changes.
Run the [Workspace example](../../examples/mastra/src/workspace.ts) with `npm run workspace --workspace=examples/mastra` to replace a two-chunk file with one chunk and remove it.

Keep `autoIndexPaths`, `workspace.index()` and `workspace.rebuildSearchIndex()` off this index. [Mastra auto-indexing](https://mastra.ai/docs/sandbox/search) can skip unreadable files and retain deleted ones. It also removes old chunks before embedding their replacements.
Create a dedicated index with `metadataFields: ['sourceFile']`. If a previous Workspace index lacks that column, populate a fresh index from the original files and switch `searchIndexName` after verification.
Keep manual documents, Skills and local BM25 indexing separate. The tool configuration below exposes only search to the agent. The application still has write access through the store.

```ts
import { WORKSPACE_TOOLS, Workspace } from '@mastra/core/workspace'
import { YDBVector } from '@ydbjs/mastra'

await using store = new YDBVector({ id: 'knowledge', connectionString, maxGroupRows: 128 })
let indexName = 'files'

await store.createIndex({ indexName, dimension, metadataFields: ['sourceFile'], signal })

let workspace = new Workspace({
  filesystem,
  vectorStore: store,
  searchIndexName: indexName,
  embedder,
  tools: {
    enabled: false,
    [WORKSPACE_TOOLS.SEARCH.SEARCH]: { enabled: true },
  },
})

try {
  let hits = await workspace.search('restore a backup', { mode: 'vector', topK: 5 })

  for (let hit of hits) {
    console.log(hit.metadata?.['sourceFile'], hit.content)
  }
} finally {
  await workspace.destroy()
}
```

Use the same model for queries and chunks. For each file, compute all embeddings first, then replace the entire file in one call. Supply `sourceFile` and `text` even for a single chunk.

```ts
await store.upsert({
  indexName,
  deleteFilter: { sourceFile },
  ids: chunks.map((_, i) => JSON.stringify([sourceFile, i])),
  metadata: chunks.map((text) => ({ sourceFile, text })),
  vectors,
  signal,
})
```

Keep a stable relative path and process events in order for each file. A failed read or embedding leaves the old rows intact.
The union of old and new IDs must fit `maxGroupRows`, and the new rows must fit the 8 MiB Search budget. Splitting a replacement into several calls would discard earlier chunks.
When a file is deleted or a successful read yields no chunks, call `await store.deleteVectors({ indexName, filter: { sourceFile }, signal })`. For a rename, index the new path before deleting the old path. These two writes commit independently.
A failed directory scan cannot establish which files disappeared. If changes can happen outside the application, reconcile against a complete listing or a durable change feed.
Filesystem changes and YDB writes commit separately. If a write is interrupted, check the stored rows and retry with the latest file state.

## Metadata filters

Workspace vector search uses `skillScope: { $exists: false }` to exclude scoped documents before `topK`. Unset top-level metadata properties are omitted on write. JSON `null` counts as present.
Filters support string equality, `$eq`, `$ne`, `$in`, `$exists`, `$and`, `$or` and `$not` on top-level keys. Keys start with an ASCII letter followed by up to 62 letters, digits or underscores.
String comparisons on declared `metadataFields` use the required columns. Other keys use strict JSON comparisons. The string `'1'` does not match a number or array. A missing key fails equality and satisfies `$ne`.
For `deleteVectors`, JSON fields support only positive string equality and `$in` under `$and` or `$or`. Negative deletion predicates require declared fields. Deletion by `$exists` is disabled.
`upsert` with `deleteFilter` requires a flat equality group of declared `metadataFields`.
Unsupported predicates fail. Sparse vectors, metadata-only queries and updates by filter are unsupported.

## Search a document store

Use the application's SQL tag and a provisioned document store. Register the tool in the agent's `tools` object.

```ts
import { createYDBSearchTool } from '@ydbjs/mastra'
import { DocumentStore } from '@ydbjs/search'

await using manuals = new DocumentStore(sql, { table: 'manuals' })

let tools = {
  searchManuals: createYDBSearchTool({
    id: 'search-manuals',
    description: 'Find relevant passages in product manuals.',
    search: (text, signal) => manuals.search({ text, limit: 5 }, signal),
    passage: ({ id, text }) => ({ id, text }),
    metadata: ({ chunkIndex, version }) => ({ chunkIndex, version }),
  }),
}
```

The default document search uses BM25. With an embedding model, choose `mode: 'knn'` for exact vector search. After building the vector index, you can also choose `'ann'` or `'hybrid'`.

## Search an application collection

Suppose each translation in a `SearchCollection` has a `body` field and a composite key `['language', 'articleId']`.
Both the text and vector indexes use `language` as a prefix.
The application fixes the language, so the tool can return just the article number as a string. The embedding function belongs to the application.

```ts
let searchArticles = createYDBSearchTool({
  id: 'search-articles',
  description: 'Find related English articles.',
  maxQueryLength: 1024,
  search: async (text, signal) => {
    let vector = await embedQuery(text, signal)
    signal.throwIfAborted()
    return articles.hybrid(
      {
        text,
        vector,
        prefix: { language: 'en' },
        fields: ['body'],
        limit: 5,
      },
      signal
    )
  },
  passage: ({ key, fields }) => ({ id: String(key.articleId), text: fields.body }),
})
```

Bind authorization and data scope in the application before retrieval. An index prefix alone does not enforce access control.
The query must be nonblank, well-formed Unicode. The default limit is 4096 UTF-16 code units, including whitespace. Mastra reports invalid tool input as a validation error.
The tool returns only the mapped ID and text, plus explicitly selected scalar metadata. A failed projection produces a generic error before Mastra can include rejected values in a model prompt. It preserves order and never synthesizes a score.
Keep the collection open for the agent's lifetime. Forward the signal to the encoder and search so they stop work when the agent cancels. Search failures propagate to the caller.
