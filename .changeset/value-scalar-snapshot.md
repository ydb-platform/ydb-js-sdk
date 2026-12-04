---
'@ydbjs/value': patch
---

Re-encode primitive values using the scalar captured during decoding, even when the caller reuses the source protobuf message. Binary values continue to use their original byte views.
