---
'@ydbjs/fsm': patch
---

Deprecate lifecycle methods on the runtime passed to effect handlers. Use terminal transitions for graceful completion and the owning machine for ingestion and shutdown.
