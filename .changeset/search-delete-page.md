---
'@ydbjs/search': minor
---

Use `deletePage({ filter, limit }, signal)` to commit one bounded page of background cleanup at a time. `deleteWhere` still rejects over-budget groups without deleting any matches.
