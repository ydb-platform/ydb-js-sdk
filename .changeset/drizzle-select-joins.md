---
'@ydbjs/drizzle': minor
---

Use `rightJoin()`, `fullJoin()` and `crossJoin()` with YDB SELECT queries. Outer joins propagate nullability to the entire unmatched side, including earlier joins. A nested selection needs a non-nullable source column to distinguish an absent row from a row of nulls.
