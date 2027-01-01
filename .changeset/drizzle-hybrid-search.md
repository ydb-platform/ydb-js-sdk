---
'@ydbjs/drizzle': minor
---

Use `hybridRank()` as the sole ordering expression with a LIMIT on a base table. Provide the text and vector candidate counts explicitly. YDB combines BM25 and nearest-neighbor results using reciprocal rank fusion. The server must support HybridRank.
