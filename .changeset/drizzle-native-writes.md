---
'@ydbjs/drizzle': minor
---

Add typed INSERT, UPSERT, REPLACE, UPDATE and DELETE. Multi-row writes require the same set of columns on every row. REPLACE requires all declared fields. UPDATE and DELETE require an explicit predicate.

INSERT and UPSERT require every primary key component. Pass `null` explicitly for a nullable key component. UPDATE rejects changes to any part of the key.
