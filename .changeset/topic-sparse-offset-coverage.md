---
'@ydbjs/topic': patch
---

Avoid repeatedly scanning acknowledged-range candidates when a batch of sparse offsets is committed while previous acknowledgments are pending.
