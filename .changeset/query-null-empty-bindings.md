---
'@ydbjs/query': major
'@ydbjs/value': patch
---

Bind JavaScript `null` in YQL templates and supply parameter declarations when a type contains `Null`, `EmptyList` or `EmptyDict`. This includes empty arrays and maps. Named bindings, session queries and transaction streams use the same rule. Remove manual declarations for these parameters to avoid duplicate declarations.

Tagged SQL reserves `$ydbjs_p0`, `$ydbjs_p1`, … for generated parameters. Update any code that reads generated keys in `.parameters` or `.text`. Named parameters keep the names supplied by the caller.

Export `typeFromYdb` from `@ydbjs/value` so query preparation can format a validated protobuf type without decoding the parameter data.
`typeToString` now quotes every Struct field name, including YQL type names such as `optional` and `list`.
