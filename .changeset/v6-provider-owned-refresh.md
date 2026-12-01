---
'@ydbjs/auth': patch
---

Isolate caller cancellation from shared static and metadata token refreshes. Bound acquisition to five seconds and static background renewal to 30 seconds.
