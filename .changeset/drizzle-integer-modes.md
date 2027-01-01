---
'@ydbjs/drizzle': minor
---

Choose `mode: 'number'`, `'string'` or the default `'bigint'` on `int64`, `uint64` and `bigserial`. Number mode rejects unsafe integers on input and output. String mode uses canonical decimal integers and preserves the full YDB range. A decoding error from RETURNING can occur after a write has taken effect.
