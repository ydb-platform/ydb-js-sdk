---
'@ydbjs/coordination': minor
---

Keep persistent session iterators responsive when a session expires or the caller cancels between iterations. Synchronous session disposal and destroy cancel pending work immediately and discard queued watch notifications. Asynchronous disposal waits for graceful shutdown.
