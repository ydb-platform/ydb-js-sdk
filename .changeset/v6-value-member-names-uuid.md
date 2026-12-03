---
'@ydbjs/value': patch
---

Quote struct member names when rendering YQL types so tagged queries can bind records with spaces and punctuation in their field names. Preserve both UUID words if the application reuses the source protobuf message after decoding it.
