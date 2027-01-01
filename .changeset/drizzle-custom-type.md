---
'@ydbjs/drizzle': minor
---

Use `customType()` to map application values to supported built-in YDB types. Both codecs must be synchronous and return values. Reuse the same factory when combining custom columns in UNION, INSERT SELECT and UPDATE FROM.
