---
'@ydbjs/langchain': minor
---

Use YDB Search for vector storage, indexing and retrieval. Build a BM25 index with `createFullTextIndex()`, use full-text or hybrid retrieval through `asRetriever()`, or read an existing table with `YDBRetriever` without creating a store. Full-text retrieval needs no embedding provider. Use the standard LangChain `mmr` mode to diversify a bounded set of vector results.

Search cannot trigger a pending `dropExistingTable` initialization. New tables use required columns. Existing tables are not migrated. Use one vector dimension per store, distinct IDs per write batch and at most 4,096 results per search. A batch can contain up to 4,096 rows and 8 MiB of estimated payload.
