---
'@ydbjs/abortable': minor
'@ydbjs/auth': patch
'@ydbjs/coordination': patch
'@ydbjs/topic': patch
---

Allow an optional signal in `abortable(signal, promise)`. Passing `undefined` returns the supplied promise directly. Credentials providers and graceful shutdown use the same cancellation behavior.
