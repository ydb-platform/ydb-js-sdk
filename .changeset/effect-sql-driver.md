---
'@ydbjs/effect': minor
---

Provide Effect 4's `SqlClient` through a YDB layer. Run parameterized YQL, stream rows, reserve sessions and use `withTransaction` on a new or existing YDB query pool.
Templates, `sql.unsafe` and reserved connections use `$ydbjs_p0`, `$ydbjs_p1`, … for positional parameters.
