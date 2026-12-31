---
'@ydbjs/drizzle': minor
---

Use `minBy(value, key)`, `maxBy(value, key)`, `top(value, limit)` and `percentile(value, fraction)` from `@ydbjs/drizzle/core`. Ties on the minimum or maximum key select an arbitrary row. TOP preserves duplicates. Percentiles use approximate double-precision arithmetic with fractions from 0 to 1.
