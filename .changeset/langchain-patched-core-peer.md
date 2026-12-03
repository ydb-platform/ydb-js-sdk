---
'@ydbjs/langchain': patch
---

Require `@langchain/core` 1.1.29 or later in the 1.x line. This minimum includes the LangChain serialization fix and permits an update to `uuid` 11.1.1, which fixes a buffer bounds check. Refresh the application lockfile to pick up the patched dependencies.
