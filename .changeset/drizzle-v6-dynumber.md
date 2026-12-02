---
'@ydbjs/drizzle-adapter': patch
'@ydbjs/value': patch
---

Decode existing DyNumber columns to the exact decimal text returned by YDB. Preserve the text when remote Drizzle executors supply an SDK Primitive.
