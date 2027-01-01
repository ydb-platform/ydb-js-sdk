---
'@ydbjs/mastra': minor
---

Pass a connection string or an existing Driver, QueryClient or SQL tag. Use await using to drain store operations and release only resources created by YDBVector.
Register YDBVector as a Mastra vector store with durable index definitions, exact dense retrieval, metadata filters, ID updates and bounded group writes.
Use YDB for Mastra SemanticRecall and Workspace vector search over application-managed files. Replace each complete file with `deleteFilter` and remove deleted paths explicitly. Apply thread, resource and skill scope filters to JSON metadata before selecting the nearest rows. Declare `metadataFields` only for keys that need dedicated columns.
Reject updates and deletions by ID if a managed table has a different primary key.
