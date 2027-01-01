---
'@ydbjs/search': patch
---

Check the indexes required by DocumentStore ANN and hybrid searches before calling the embedding provider. Reuse the cached table description and allow a later search to retry after an index becomes ready.
