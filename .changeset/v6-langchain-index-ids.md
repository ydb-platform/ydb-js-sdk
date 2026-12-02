---
'@ydbjs/langchain': patch
---

Honor LangChain indexing IDs in addDocuments and addVectors so record-manager cleanup removes the same rows that were written to YDB.
