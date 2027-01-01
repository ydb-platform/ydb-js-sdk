---
'@ydbjs/drizzle': minor
---

Use `@ydbjs/drizzle` with Drizzle ORM `1.0.0-rc.6` to run typed queries directly on YDB through SDK v7.
Open a connection with `await using db = drizzle(connectionString)` or pass `drizzle({ queryClient })` to share an existing pool.
Disposing the database leaves a borrowed client open.

- Declare tables, ordered composite primary keys, indexes and column codecs with `@ydbjs/drizzle/core`. Choose explicit modes for 64-bit integers, Decimal, bytes and time values. Number mode rejects unsafe integers. Use Temporal or ISO strings to preserve microseconds.
- Compose reads with joins, subqueries, named expressions, unions, grouping and native YDB aggregates. SELECT methods mutate their builder. Start a fresh builder for independent queries. Use the original expression in predicates and choose aliases that do not shadow sort columns.
- Pass `defineRelations()` results to `drizzle({ queryClient, relations })` for direct and many-to-many reads through `db.query` or `tx.query`. Select related rows, add computed fields and apply ordering, filters and pagination per parent in one YQL request.
- Write rows or SELECT results with INSERT, UPSERT and REPLACE. UPDATE and DELETE require an explicit predicate. Use `.returning()` on row tables to read back affected rows. Result order is unspecified and decoding can fail after a write takes effect.
- INSERT supports server defaults, sequences and client-side generators. Explicit IDs do not advance a sequence. UPSERT requires the entire key and any client-generated fields. REPLACE resets omitted columns, including columns absent from the declaration.
- Target the full primary key with `.onConflictDoNothing()` or `.onConflictDoUpdate()`. Supply non-null keys and literal update values. Duplicate keys in the batch and conflicts on other unique indexes fail the statement.
- Use the supplied `tx` throughout `db.transaction()`. The SDK can retry the entire callback, including any client-side value generators. Keep external side effects outside it.
- Run timestamped YQL migrations with `@ydbjs/drizzle/migrator`. A pending step blocks replay. Stop other runners and verify its effects before resolving it with the current token and an explicit outcome.
- Create vector indexes separately with `createTable(table, { indexes: false })` followed by `createIndex(table, name)` for each index. Full-text, vector and hybrid queries require server support.
- For read-only BM25, ANN and hybrid search over existing indexes, use `searchCollection(db, table)` from `@ydbjs/drizzle/search` with the optional `@ydbjs/search` peer starting at `7.0.0-alpha.1` and Core and Query starting at `7.0.0-alpha.2`. Each search uses an independent snapshot.
