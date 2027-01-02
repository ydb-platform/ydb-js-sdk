---
'@ydbjs/api': minor
'@ydbjs/grpc': minor
'@ydbjs/error': minor
'@ydbjs/retry': minor
'@ydbjs/auth': patch
'@ydbjs/core': patch
'@ydbjs/topic': patch
'@ydbjs/coordination': patch
---

Expose the earliest retry time on temporary YDB service errors and respect it during login, queries and stream reconnects. Explicit gRPC size limits stop automatic replay. Invalid Coordination backoffs are rejected before the session opens.
