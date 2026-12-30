---
'@ydbjs/drizzle': minor
---

Declare typed tables with `@ydbjs/drizzle/core`. Column encoders preserve YDB parameter types, including unsigned integers and microsecond timestamps.

Use the third argument of `ydbTable` to declare an ordered composite key with `(t) => [primaryKey({ columns: [t.tenantId, t.id] })]`. Table-level keys preserve each column's nullability. The table's `$inferInsert` requires all key fields even when a value can be null.
