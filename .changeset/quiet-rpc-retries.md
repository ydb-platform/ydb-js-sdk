---
'@ydbjs/retry': patch
---

Fail without retrying when grpc-js rejects an outgoing message over the client send limit. Other gRPC `RESOURCE_EXHAUSTED` responses remain retryable.
