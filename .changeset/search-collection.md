---
'@ydbjs/search': minor
---

Add `DocumentStore` for BM25 search, atomic passage replacement, version checks and optional application-provided embeddings.
Add a typed SearchCollection for exact, approximate, BM25 and hybrid retrieval, explicit schema management and transaction-aware document writes.
Inspect local definitions and live table descriptions, validate indexes by name or search mode and supply a separate query encoder for asymmetric embeddings.
Share the application's core, query and value installations through peer dependencies. Use InferId, InferInput, InferRow and SearchRecords when exposing typed library boundaries.
Pass the application SQL tag to `new SearchCollection(sql, definition)` and share a `sql.begin()` transaction with `collection.withTransaction(tx)`.
Persist vector codecs, dimensions and optional model IDs in YDB table attributes. Use createOnly or expectedVersion for conditional document writes.
A declared embedding model requires a matching table attribute. A vector index alone cannot identify the model.
Point operations, searches and writes verify the physical primary key with DescribeTable before relying on it. Grant schema read permission.
