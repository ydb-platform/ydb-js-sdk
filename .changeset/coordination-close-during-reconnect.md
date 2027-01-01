---
'@ydbjs/coordination': patch
---

Fix a hang in `session.close()` and async disposal when a coordination session is waiting to reconnect or for the server to accept a stream.
