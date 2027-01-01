---
'@ydbjs/drizzle': minor
---

Use `$defaultFn` for client-side INSERT values and `$onUpdate` or `$onUpdateFn` for UPDATE assignments. Without another default, the update hook also fills omitted INSERT values. Hooks run synchronously when building the statement. A session retry reuses bound values, while rebuilding a statement inside a retried transaction reruns the hooks. Supply client-generated fields explicitly for UPSERT and REPLACE.
