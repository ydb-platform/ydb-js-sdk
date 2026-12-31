---
'@ydbjs/drizzle': minor
---

Use `insert(table).values(...).onConflictDoUpdate({ target, set })` with the full primary key and explicit non-null keys. New rows use the inserted values. Existing rows change only the literal values in `set`, including explicit nullable values. This operation does not apply automatic update hooks, SQL assignments, conditional updates or partial index predicates. Duplicate input keys fail the statement.
