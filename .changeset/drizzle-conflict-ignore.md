---
'@ydbjs/drizzle': minor
---

Use `insert(table).values(...).onConflictDoNothing({ target })` with the full primary key. Supply explicit non-null key values. YDB filters existing keys in one statement and RETURNING includes only inserted rows. Duplicate keys within the input batch and conflicts on other unique indexes fail the statement.
