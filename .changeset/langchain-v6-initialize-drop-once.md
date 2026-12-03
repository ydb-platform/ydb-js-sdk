---
'@ydbjs/langchain': patch
---

Consume the initial table drop once it succeeds. Retrying table creation or reusing the store after an explicit drop preserves rows written by other stores. An unconfirmed drop requires an explicit deletion request before initialization can resume.
