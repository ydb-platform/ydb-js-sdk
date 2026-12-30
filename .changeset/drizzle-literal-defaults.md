---
'@ydbjs/drizzle': minor
---

Declare server-side YDB literals with `.default(value)`. INSERT may omit defaulted fields, including keys. UPSERT requires explicit keys and preserves omitted columns on existing rows. Use explicit null only on nullable columns. REPLACE continues to require the full row.
