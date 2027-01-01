---
'@ydbjs/langchain': minor
---

Use YDB Search for vector storage, indexing and retrieval. Build a BM25 index with `createFullTextIndex()`, use full-text or hybrid retrieval through `asRetriever()`, or read an existing table with `YDBRetriever` without creating a store. Full-text retrieval needs no embedding provider. Use the standard LangChain `mmr` mode to diversify up to 256 candidates in YDB without transferring their vectors to LangChain.

Remove `dropExistingTable`. Use `await store.drop()` for explicit deletion. Only a nonempty write provisions a table. New tables use required columns and record the vector dimension and optional `embeddingModel` in table attributes. Search, writes and deletion by ID require permission to describe the table. The mapped ID must be the entire primary key. Omit `embeddingModel` for external tables without a stored model ID.

Metadata filters keep comparing JSON scalars as text. Use enumerable string keys and string values. Hidden properties, symbols and accessors now fail before embedding.

Capture each batch's text and metadata before requesting embeddings. Use distinct IDs across each write call and at most 4,096 results per search. A batch can contain up to 4,096 rows and 8 MiB of estimated payload. LangChain cleanup can delete more than 4,096 IDs in a single transaction.

Reject blank queries, mismatched metadata counts in `fromTexts()` and invalid index settings before requesting embeddings. Indexed stores opened with `fromExistingTable()` also check the stored vector layout before calling the embedding provider.
