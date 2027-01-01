---
'@ydbjs/drizzle': minor
---

Use `bytes({ mode: 'buffer' })` for Node.js Buffer parameters and results. The default `'uint8array'` mode keeps the existing Uint8Array API. Both store binary YDB String values.
