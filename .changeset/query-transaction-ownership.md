---
'@ydbjs/query': minor
---

Keep each client's enclosing SQL session or transaction visible across nested callbacks on other clients.
Expose `@ydbjs/query/interop` for packages that borrow an existing client or transaction.
Use `acquireQueryClient` with a connection string, driver, query client or SQL tag. Closing the handle releases only the resources created for that integration.
Add `QueryClient.ownsTransaction(tx)` so helpers can reject transactions from a different client, even when both clients share a driver.
