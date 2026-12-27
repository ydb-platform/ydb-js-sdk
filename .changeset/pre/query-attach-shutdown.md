---
'@ydbjs/core': patch
'@ydbjs/query': patch
---

Honor Query Service shutdown hints without cancelling in-flight requests. Retire the affected session and exclude a shutting-down node from balancing until discovery advertises it again.
Refresh discovery when the pessimized fraction reaches the configured threshold, including exactly 50% by default. Retry discovery with backoff if shutdown leaves no routable node or invalidates the entire discovery response.
