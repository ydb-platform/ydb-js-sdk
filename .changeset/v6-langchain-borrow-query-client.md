---
'@ydbjs/langchain': minor
---

Pass an application-owned QueryClient to YDBVectorStore to share its Query session pool. Closing the store leaves the client and Driver available to their owner.
