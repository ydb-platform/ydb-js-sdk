---
'@ydbjs/coordination': patch
---

Wake an idle semaphore watch when its caller cancels, keep existing observation active when a replacement is already cancelled, and preserve ownership handles when release or resignation was cancelled before it started.
