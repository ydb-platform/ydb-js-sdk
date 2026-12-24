---
'@ydbjs/value': patch
---

Reject incompatible List elements, Dict keys and values, and declared Struct fields before encoding. This prevents positional decoding from assigning values to the wrong fields.
