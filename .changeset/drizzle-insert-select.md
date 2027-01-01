---
'@ydbjs/drizzle': minor
---

Use `.select(query)` or `.select(qb => ...)` on INSERT, UPSERT and REPLACE to write a flat query result in one YDB statement. Match result keys to the target schema. Supply client-generated fields explicitly. Server defaults still apply to omitted INSERT columns.
