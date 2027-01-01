---
'@ydbjs/drizzle': minor
---

Use `.returning()` or `.returning({ id: table.id })` on INSERT, UPSERT, REPLACE, UPDATE and DELETE against YDB row tables. The mutation returns decoded rows in one request. The order of returned rows is unspecified. Writes without RETURNING still resolve to void.
