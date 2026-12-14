---
'@ydbjs/core': patch
'@ydbjs/query': patch
---

Retire query sessions when the server sends a shutdown hint on AttachSession. With discovery enabled, prefer other nodes after a node shutdown hint until rediscovery.
