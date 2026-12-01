---
'@ydbjs/query': minor
'@ydbjs/abortable': patch
---

Import QueryClient from `@ydbjs/query/client` to execute or stream queries within retry-scoped session and transaction callbacks on the v6 transport. The root entry point retains the tagged SQL API.

Observe an already-started promise when its caller cancels before the wait begins.
