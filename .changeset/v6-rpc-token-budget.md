---
'@ydbjs/core': patch
---

Apply the configured token acquisition timeout to the credentials middleware before sending an RPC. Keep the original call cancellation budget after authorization and prevent a late token from dispatching an expired request.
