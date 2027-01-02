---
'@ydbjs/api': minor
'@ydbjs/retry': minor
'@ydbjs/core': patch
'@ydbjs/auth': patch
---

Respect the server's minimum wait for transient gRPC resource exhaustion, including during login and transaction retries. The original error keeps its gRPC status and details. The driver preserves the earliest retry time across discovery rounds. `@ydbjs/retry/grpc` exposes the YDB issue code and earliest retry time.
