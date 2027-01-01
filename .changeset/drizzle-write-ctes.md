---
'@ydbjs/drizzle': minor
---

Use `db.with(...)` and `tx.with(...)` for INSERT, UPSERT, REPLACE, UPDATE and DELETE. Declare named queries in dependency order on the outer write. A predicate can refer to their results through a SELECT.
