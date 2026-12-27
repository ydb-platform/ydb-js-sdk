---
'@ydbjs/drizzle-adapter': major
---

Pass a `Driver`, a `QueryClient` or a connection string directly to `drizzle(source, { schema })`. The existing `drizzle({ connectionString, schema })` form remains available. Use `await db.$client.close()` to drain the pool and close the driver created by the adapter. A supplied driver or query client stays open. Install `@ydbjs/core` and `@ydbjs/query` as peer dependencies to share the same SDK instances.

Remove the remote callback and custom executor inputs, `YdbDriver.fromCallback()`, and the public `YdbRemoteCallback`, `YdbExecutor` and `YdbTransactionalExecutor` types. Replace `drizzle(new YdbDriver(driver))` with `drizzle(driver)`. Pass a shared `QueryClient` to both `query()` and `drizzle()` to reuse its pool. Reject truncated result sets to avoid reporting incomplete results.

`YdbDriver.client` now returns the underlying QueryClient and is read-only. Replace assignments of a tagged SQLClient with constructor injection. Use `db.transaction()` for Drizzle transactions previously established through a tagged client's `sql.begin()`. Starting an independent Drizzle operation inside `sql.do()` or `sql.begin()` on the same client is rejected. Standalone statements read current parameter types and values on each attempt.

Retry the whole Drizzle transaction on eligible statement failures, preserve the terminal Drizzle error, and require an explicit `idempotent: true` to replay after an uncertain outcome, including for read-only transactions. Drizzle renders JavaScript `null` in generated queries as the YQL constant `NULL` and binds the remaining values as named parameters.
