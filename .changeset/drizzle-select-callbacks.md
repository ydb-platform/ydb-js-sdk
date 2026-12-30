---
'@ydbjs/drizzle': minor
---

Use typed selection callbacks in `where`, `having`, `groupBy`, `orderBy` and join conditions. Predicate callbacks refer to the underlying expressions, so a projected alias cannot silently redirect a filter.
