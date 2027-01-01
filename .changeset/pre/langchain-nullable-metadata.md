---
'@ydbjs/langchain': patch
---

Read SQL `NULL` and JSON `null` metadata as an empty LangChain metadata object in existing tables. Keep nested nulls intact, reject malformed documents and continue creating required metadata columns.
