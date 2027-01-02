---
"@ydbjs/error": minor
"@ydbjs/core": patch
"@ydbjs/coordination": patch
"@ydbjs/retry": patch
"@ydbjs/topic": patch
---

Honor the server's minimum retry delay for temporary gRPC resource exhaustion, including Topic and Coordination reconnects. Keep the original gRPC error and expose its YDB issue code through `getRpcRetryInfo`. Stop replaying requests rejected by explicit gRPC send or receive size limits.
