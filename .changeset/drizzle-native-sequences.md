---
'@ydbjs/drizzle': minor
---

Use `smallserial()`, `serial()` and `bigserial()` to generate signed IDs in YDB and read them with `.returning()`. BigSerial values are bigint. Explicit IDs do not advance a YDB sequence. Verify the next sequence value after importing data and before enabling generated writes. UPSERT still requires an explicit primary key.
