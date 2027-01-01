---
'@ydbjs/langchain': patch
---

Split `addDocuments()` and `addVectors()` by payload size as well as row count. Reject documents known to exceed the write budget before requesting embeddings.
