---
'@ydbjs/drizzle': minor
---

Use `alias()` for self joins, `indexView()` as a SELECT source, and `groupBy()` and `having()` for aggregates. Reuse a flat projection as an inline subquery with `.as()` or as a YQL named expression with `db.$with()` and `db.with()`. Declare dependent expressions in order on the outer query.

Use the original expression in WHERE and JOIN predicates. Projection aliases can shadow physical column names and are rejected in these predicates, including UPDATE and DELETE.
