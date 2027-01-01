---
'@ydbjs/search': minor
---

Project fields in get, count filtered rows as bigint and patch an existing record. Delete or replace a bounded group atomically, including inside a caller-owned transaction.
Require serializable isolation and verify the actual primary key before group writes.
Patch by the complete primary key, including on an external table opened without prior validation.
