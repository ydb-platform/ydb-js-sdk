---
'@ydbjs/value': minor
'@ydbjs/drizzle-adapter': patch
---

Add DyNumber and DyNumberType constructors and preserve exact decimal text in query parameters and native string results.

Drizzle DyNumber columns preserve exact text returned by the database and by remote executors.
