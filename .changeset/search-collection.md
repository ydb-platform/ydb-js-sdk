---
'@ydbjs/search': minor
---

Add `DocumentStore` for BM25 search, atomic passage replacement, version checks and optional application-provided embeddings.
Add a typed SearchCollection for exact, approximate, BM25 and hybrid retrieval, explicit schema management and transaction-aware document writes.
Pass the application SQL tag to `new SearchCollection(sql, definition)` and share a `sql.begin()` transaction with `collection.withTransaction(tx)`.
