---
'@ydbjs/drizzle': minor
---

Use `uuid().defaultRandom()` to generate a client-side UUIDv4 per omitted INSERT value. Use `.defaultNow()` on Date, Date32, Datetime, Datetime64, Timestamp and Timestamp64 to evaluate UTC time in YDB when the INSERT executes. These helpers apply only to Drizzle inserts and leave the table definition unchanged.
