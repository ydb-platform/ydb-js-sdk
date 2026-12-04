---
'@ydbjs/value': patch
---

Preserve a decoded primitive's value when its source protobuf field is reused before re-encoding. Binary values continue to reference their original byte view.
