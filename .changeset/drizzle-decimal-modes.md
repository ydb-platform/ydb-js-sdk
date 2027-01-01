---
'@ydbjs/drizzle': minor
---

Use `decimal({ precision: 35, scale: 0, mode: 'bigint' })` for exact integer values with up to 35 digits. Bigint mode rejects fractional scales, values outside the declared precision and non-finite results. The default `'string'` mode supports all valid scales.
