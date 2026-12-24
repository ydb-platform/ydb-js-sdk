---
'@ydbjs/value': patch
---

Reject incompatible List elements and declared Struct fields before encoding. This prevents values from being assigned to the wrong fields when rows have different schemas.
