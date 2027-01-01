---
'@ydbjs/query': major
'@ydbjs/api': major
---

Query v7 always sends YQL v1. Remove `.syntax(...)` from tagged queries and the `syntax` option from statement calls. The public Query API syntax enum now contains only `UNSPECIFIED` and `YQL_V1`.
