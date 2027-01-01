---
'@ydbjs/drizzle': minor
---

Use `update(table).set(...).from(source).where(...)` with a YQL equijoin condition. Filter the source in a subquery or CTE. Each target primary key must match at most one source row. Multiple matches fail the whole statement. RETURNING projects target columns.
