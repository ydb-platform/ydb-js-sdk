---
'@ydbjs/api': minor
'@ydbjs/retry': minor
'@ydbjs/core': patch
'@ydbjs/auth': patch
---

Respect the server's minimum wait for transient gRPC resource exhaustion, including during login and transaction retries. The original error keeps its gRPC status and details. A recognized YDB issue and delay are available through `@ydbjs/retry/grpc` and retry diagnostics.
