---
'@ydbjs/langchain': patch
---

Reject new document and text-search embedding requests once the store is closing. Capture the first batch of precomputed vectors and document data before awaiting table initialization.
