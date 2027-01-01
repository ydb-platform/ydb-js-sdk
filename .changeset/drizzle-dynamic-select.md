---
'@ydbjs/drizzle': minor
---

SELECT methods now modify the same builder, including when a caller ignores the return value. Start a fresh select for each independent query. Use `.$dynamic()` for reusable helpers that replace clauses. Repeating `.where()` in dynamic mode replaces the filter and `.where(undefined)` clears it. Combine predicates explicitly with `and()` or `or()`.
