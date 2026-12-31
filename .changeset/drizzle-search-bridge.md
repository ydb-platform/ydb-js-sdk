---
'@ydbjs/drizzle': minor
---

Use `searchCollection(db, table)` from `@ydbjs/drizzle/search` for full-text, ANN and hybrid reads over existing Drizzle indexes. Install the optional `@ydbjs/search` peer and a matching Query package with `compileFragment`. The reader borrows the database client and uses independent snapshots. It maps native text, integer, boolean and double fields and vector indexes. Use non-null text or native 32/64-bit integer keys. Write data and manage indexes with Drizzle.
