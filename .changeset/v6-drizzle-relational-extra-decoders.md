---
'@ydbjs/drizzle-adapter': patch
---

Apply Drizzle's `mapWith()` decoder to SQL extras returned by relational `findMany()` and `findFirst()` queries. SQL NULL continues to be returned as null.
