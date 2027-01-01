---
'@ydbjs/drizzle': minor
---

Read a full-text index via `indexView`. Use `fulltextMatch()` for keywords or `fulltextScore()` with `.matches()` and `desc(score)` for BM25 ranking. The builder rejects a structured predicate on a single integer primary key in the same full-text read because affected servers can ignore that filter.
