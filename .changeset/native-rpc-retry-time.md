---
'@ydbjs/grpc': minor
'@ydbjs/error': minor
'@ydbjs/retry': minor
'@ydbjs/auth': patch
'@ydbjs/core': patch
'@ydbjs/topic': patch
'@ydbjs/coordination': patch
---

Decode standard Google RPC retry information directly on `RpcError` and respect it during discovery, login, queries and stream reconnects. Check dynamic attempt budgets against the latest failure before waiting. Explicit gRPC size limits stop automatic replay. Invalid Coordination backoffs are rejected before the session opens.
