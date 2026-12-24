---
'@ydbjs/langchain': minor
---

Pass the application's SQL tag as `sql` to share its query pool with `YDBVectorStore`. Store operations reject calls inside SQL callbacks on that pool before requesting embeddings. Install `@ydbjs/core` and `@ydbjs/query` as peer dependencies so the application and the store use the same SDK instances.
