---
'@ydbjs/abortable': patch
'@ydbjs/coordination': patch
---

Detach all source listeners as soon as a linked signal aborts. Leadership uses this cleanup when a lease ends or its session closes.
