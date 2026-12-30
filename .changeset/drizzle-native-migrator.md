---
'@ydbjs/drizzle': minor
---

Run YQL migrations from timestamped Drizzle v1 folders with `migrate` from `@ydbjs/drizzle/migrator`. The history is append-only. A pending step blocks automatic replay. Stop all previous runners and verify the actual database state before resolving it with the current token and an explicit outcome.
