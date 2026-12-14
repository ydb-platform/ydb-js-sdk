---
'@ydbjs/core': patch
'@ydbjs/query': patch
---

Honor Query Service shutdown hints without cancelling in-flight requests. Retire the affected session and exclude a shutting-down node from balancing until discovery advertises it again.
