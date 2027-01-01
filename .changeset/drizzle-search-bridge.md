---
'@ydbjs/drizzle': minor
---

Use `searchCollection(db, table)` from `@ydbjs/drizzle/search` for full-text, ANN and hybrid reads over existing Drizzle indexes. Install the optional `@ydbjs/search` peer starting at `7.0.0-alpha.1` with `@ydbjs/core` and `@ydbjs/query` starting at `7.0.0-alpha.2`. The reader borrows the database client and uses independent snapshots. Write data and manage indexes with Drizzle.

Search infers the index name, prefix, filters and projected fields from the table. Use non-null text or native 32/64-bit integer keys. BM25 filters exclude the selected text and prefix columns and a single integer primary key.
