---
'@ydbjs/drizzle': minor
---

Use `db.$count(table, filters)` and `tx.$count()` directly or as uncorrelated scalar expressions. Counts outside the JavaScript safe integer range raise a RangeError. Use GROUP BY for per-key counts.
