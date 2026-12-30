---
'@ydbjs/drizzle': patch
---

Preserve the column encoder for predicates on subquery and CTE fields produced by `min()`, `max()` and `.mapWith(column)`. Filters on these fields now bind the same YDB type as filters on the source column.
