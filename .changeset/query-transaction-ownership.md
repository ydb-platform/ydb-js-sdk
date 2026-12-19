---
'@ydbjs/query': minor
---

Keep each client's enclosing SQL session or transaction visible across nested callbacks on other clients.
Expose `@ydbjs/query/interop` for packages that borrow the client and transaction behind SQL tags.
Add `QueryClient.ownsTransaction(tx)` so helpers can reject transactions from a different client, even when both clients share a driver.
