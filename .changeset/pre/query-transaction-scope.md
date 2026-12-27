---
'@ydbjs/query': minor
---

Expose the isolation mode used for `BeginTransaction` as `tx.isolation` on both raw transactions and SQL transaction tags.
Let integrations detect `retrySession()`, `retryTransaction()` and transaction hooks with `inQueryScope(client)` before borrowing a second session from the same client. Clients sharing a driver keep independent scopes.
