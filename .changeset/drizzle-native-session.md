---
'@ydbjs/drizzle': minor
---

Introduce a standalone YDB dialect for Drizzle ORM 1.0.0-rc.6. Use `drizzle(connectionString)` to own a driver and pool, or `drizzle({ queryClient })` to reuse an application pool. Execute Drizzle SQL fragments with bound parameters and dispose the database with `await using` or `close()`.
