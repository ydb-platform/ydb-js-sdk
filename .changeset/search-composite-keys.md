---
'@ydbjs/search': minor
---

Declare an ordered `primaryKey` from required fields for every collection. Move the former top-level `id` into `fields` and use `primaryKey: ['id']` for a single ID. Use `defineCollection()` for reusable definitions and `keyOf(row)` to extract a key from a record. Search hits expose `hit.key` for both scalar and composite keys. DocumentStore keeps `hit.id`. Record operations, group writes, projections and MMR use every key component.

BM25 rejects filters on a single integer primary key because YDB can silently drop them (KIKIMR-28605). Hybrid candidate filters reject `in` on the leading key column. Use `$or` with equality predicates in that case.
