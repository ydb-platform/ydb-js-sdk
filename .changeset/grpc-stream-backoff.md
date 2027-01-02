---
'@ydbjs/retry': patch
'@ydbjs/topic': patch
'@ydbjs/coordination': patch
---

Respect the server's earliest retry time on Topic and Coordination streams. Count each stream opened by the factory writer against its retry budget, even if initialization times out. Stop replaying frames explicitly rejected by gRPC for their size.
