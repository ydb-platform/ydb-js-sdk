---
'@ydbjs/query': patch
---

Keep transaction IDs and lifecycle hooks local to each transaction. If a completion hook throws a retryable error after YDB confirms the commit, report the confirmed outcome and preserve the original error as its cause.
