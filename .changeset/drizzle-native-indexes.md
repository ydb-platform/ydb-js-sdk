---
'@ydbjs/drizzle': minor
---

Declare secondary, unique, covering and K-means indexes alongside YDB primary keys. Render DDL with `createTable` and `createIndex`, query an explicit index with `indexView`, and bind typed vectors to native Knn expressions. For vector indexes, use `createTable(table, { indexes: false })` followed by `createIndex(table, name)` for each declared index.
