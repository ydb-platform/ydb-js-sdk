---
'@ydbjs/drizzle': minor
---

Use `fulltextIndex()` for a native YDB relevance or plain index. Declare the Utf8 field last, after any prefix columns. Prefix indexes require server support. Use `createIndex()` to build the index on a populated table.
