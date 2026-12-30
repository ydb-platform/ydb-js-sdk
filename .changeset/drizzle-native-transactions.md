---
'@ydbjs/drizzle': minor
---

Run Drizzle reads and writes in `db.transaction(async (tx) => …)`. The SDK can retry the entire callback. Use the supplied transaction for every statement and keep external side effects outside the callback.
