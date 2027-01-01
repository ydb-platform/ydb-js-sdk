---
'@ydbjs/search': minor
---

DocumentStore uses `(documentId, chunkIndex)` as its primary key and reads and removes passages through SearchCollection. The document API keeps string IDs. Tables created with the earlier synthetic key require a new table and reingestion.
