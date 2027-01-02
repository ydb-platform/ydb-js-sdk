---
'@ydbjs/retry': minor
---

Use randomized backoff after failures, with separate counters for overload, session recovery and other transient errors. The first overload retry waits 300–599 ms without a server hint. A server minimum can extend the wait. Custom strategies keep their start-to-start timing.
