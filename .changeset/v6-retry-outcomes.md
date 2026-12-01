---
'@ydbjs/retry': patch
'@ydbjs/core': patch
---

Require idempotency to retry gRPC INTERNAL errors. Preserve the caller’s cancellation reason during attempts and backoff, and invoke onRetry before immediate retries.

Keep discovery retryable by marking the read-only ListEndpoints RPC idempotent.
