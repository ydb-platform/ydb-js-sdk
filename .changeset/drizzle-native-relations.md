---
'@ydbjs/drizzle': minor
---

Pass Drizzle v2 `defineRelations()` results to `drizzle(connectionString, { relations })` or `drizzle({ queryClient, relations })` and use `db.query` or `tx.query`. A single YQL request selects direct one-to-one and one-to-many relations, with nested projections, filters and per-parent pagination. Junction tables, reversed filters, extras and filtering or sorting across relations are unsupported.
