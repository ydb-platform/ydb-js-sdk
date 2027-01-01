---
'@ydbjs/search': minor
---

Read an ordered primary key prefix or interval with `getRange({ filter, limit, fields })` on a collection or transaction. `deleteWhere` now checks its row budget in YDB and returns the count without transferring matching keys to the client.
