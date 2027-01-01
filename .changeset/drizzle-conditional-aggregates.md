---
'@ydbjs/drizzle': minor
---

Use `countIf(condition)` and `sumIf(amount, condition)` from `@ydbjs/drizzle/core` to compute multiple filtered totals in one SELECT. Counts must fit a safe integer. Sums follow Drizzle's string representation and return null when no non-null amount matches.
