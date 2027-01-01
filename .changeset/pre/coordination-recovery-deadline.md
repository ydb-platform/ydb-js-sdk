---
'@ydbjs/coordination': patch
---

Expire a coordination session when its recovery window elapses during a reconnect handshake. The same deadline now covers all retry delays and handshake attempts until the server confirms the session.
