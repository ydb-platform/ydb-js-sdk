---
'@ydbjs/mastra': patch
'@ydbjs/search': minor
---

Reuse validated index layouts across YDBVector queries. Reopen the store after external schema changes. The new `inspectTable` helper in `@ydbjs/search/interop` lets adapters read table attributes and validate a collection with one DescribeTable request.
