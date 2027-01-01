---
'@ydbjs/search': patch
---

Preserve a present JSON null when reading a required JSON column as `Optional<Json>`. Copying those records to a nullable column now keeps JSON null distinct from SQL NULL.
