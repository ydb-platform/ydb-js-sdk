# @ydbjs/mastra

Expose an existing YDB search to a Mastra agent with `createYDBSearchTool`.
The tool accepts only `{ text: string }` and returns ranked passages. For vector storage, use the native YDB collection API. This package implements the Mastra tool interface.

```sh
npm install @ydbjs/mastra @ydbjs/search @ydbjs/core @ydbjs/query @ydbjs/value @mastra/core@^1.91.0 zod@^4
```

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

For a `SearchCollection` with a `body` field and text and vector indexes prefixed by `language`, keep the prefix and result limit in application code. The embedding function belongs to the application.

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
  passage: ({ id, fields }) => ({ id: String(id), text: fields.body }),
})
```

Bind authorization and data scope in the application before retrieval. An index prefix alone does not enforce access control.
The query must be nonblank, well-formed Unicode. The default limit is 4096 UTF-16 code units, including whitespace. Mastra reports invalid tool input as a validation error.
The tool returns only the mapped ID and text, plus explicitly selected scalar metadata. A failed projection produces a generic error before Mastra can include rejected values in a model prompt. It preserves order and never synthesizes a score.
Keep the collection open for the agent's lifetime. Forward the signal to the encoder and search so they stop work when the agent cancels. Search failures propagate to the caller.
