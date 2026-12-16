---
'@ydbjs/query': minor
---

Add `QueryClient.ownsTransaction(tx)` so helpers can reject transactions from a different client, even when both clients share a driver.
