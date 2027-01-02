---
'@ydbjs/retry': patch
'@ydbjs/topic': patch
'@ydbjs/coordination': patch
---

Respect the server's earliest retry time on Topic and Coordination streams. A late rejection can postpone a reconnect without shortening the existing backoff or extending the recovery window. Stop replaying frames explicitly rejected by gRPC for their size.
