---
'@ydbjs/retry': patch
'@ydbjs/topic': patch
---

Stop automatic retries when gRPC explicitly rejects an oversized request or response. Topic streams use the same classification and still reconnect on temporary overload.
