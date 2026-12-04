---
'@ydbjs/api': major
---

Update the generated protobuf definitions for discovery, Query, Scheme and Table. The new schema adds transaction modes, affected-row and timestamp fields, index variants and discovery snapshot hashes.

Use `create(schema, init)` to populate default fields when constructing messages. Code that builds complete typed message literals or exhaustively matches a changed union may need updating.
