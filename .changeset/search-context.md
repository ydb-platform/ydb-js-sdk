---
'@ydbjs/search': minor
---

Use `DocumentStore.getChunks({ id, around, before, after, version })` to read a matched passage with its neighbors in document order. Supplying the hit version rejects context from a replaced or deleted document.
