# @ydbjs/query

[![query coverage](https://codecov.io/gh/ydb-platform/ydb-js-sdk/branch/v6/graph/badge.svg?component=query)](https://app.codecov.io/gh/ydb-platform/ydb-js-sdk/tree/v6/packages/query)

Read this in Russian: [README.ru.md](README.ru.md)

The `@ydbjs/query` package provides a tagged template API and a raw SQL client for executing YQL queries and managing transactions in YDB. Calling `query(client)` gives the raw client and SQL tag the same session pool and retry engine.

## Features

- Tagged template syntax for YQL queries
- Plain SQL execution and streaming inside explicit retry callbacks
- Type-safe, automatic parameter binding (including complex/nested types)
- Transaction helpers with isolation and idempotency options
- Multiple result sets and streaming support
- Query statistics and diagnostics
- Full TypeScript support

## Installation

```sh
npm install @ydbjs/core @ydbjs/query
```

## How It Works

- **Tagged Queries**: `query(driver)` returns a tagged template function with automatic parameter binding and transaction helpers.
- **Raw SQL Client**: `new QueryClient(driver)` exposes `retrySession(options, callback)` and `retryTransaction(options, callback)`. Options may be omitted; the callback is always last. It receives a session or transaction executor and the current attempt's cancellation signal. `query(client)` adds the tagged interface to that client's pool and lifecycle.
- **Session Pool**: Sessions are automatically pooled and reused between queries and transactions (default pool size: 50). Configure with `query(driver, { poolOptions: { maxSize: 100 } })`.
- **Sessions & Transactions**: Sessions and transactions are managed automatically. You can run single queries or group multiple queries in a transaction with `begin`/`transaction`.
- **Parameter binding.** Template interpolations, `.parameter()` (also `.param()`) and the parameter object for `execute()` or `stream()` all accept JavaScript values. The SDK infers their YDB types. Use an SDK Value when the query needs a specific YDB type.
- **Type Safety**: All values are converted using `@ydbjs/value` (see its docs for details). Complex/nested types and arrays are handled automatically.
- **Result Sets**: YDB supports multiple result sets per query. Tagged queries return row arrays; raw execution also provides the column schemas and execution summary in `QueryResult`.
- **Query Statistics**: Use `.withStats()` or `.stats()` to access execution statistics.

## Usage

### Plain SQL and streaming

Import the raw `QueryClient` class from `@ydbjs/query/client`. Its execution entry points are `retrySession(options, callback)` and `retryTransaction(options, callback)`, or `retrySession(callback)` and `retryTransaction(callback)` with default options. The callback is always the last argument. The client also owns `close()`, `destroy()` and structured disposal. Each callback receives `(session, signal)` for one attempt. The executor accepts SQL text unchanged, a named parameter object, and statement options. Use explicit YQL `DECLARE` statements when the database does not enable implicit parameter types.

The root `@ydbjs/query` entry point retains the callable `QueryClient` type. `query(driver)` and `query(client)` provide the convenient tagged API, including `sql.do()`, `sql.begin()` and `sql.transaction()`. `query(client)` shares the raw client's pool and lifecycle.

`client.driver` exposes the driver passed to the constructor. The caller owns the driver and closes it after all clients that share it.

`retrySession()` and `retryTransaction()` can run your callback more than once. Choose inputs that must stay the same, such as an order ID or a computed embedding, before entering the callback. Build the parameter object from those inputs inside each attempt.
If the callback reads a mutable object, it sees the current contents on each attempt. A fresh parameter object can still reference the same `Buffer`. If another caller can modify it, make a private copy with `Buffer.from(input)` before starting the retry and use that copy on every attempt.

A standalone tagged query encodes its text, settings and parameters once when execution starts, before waiting for a session. Automatic retries reuse those private bytes and attach the current session ID. Every retry sends the original text, types and values, even if the caller later changes a `Buffer`, mutates a `Value`, or replaces a binding on the query handle. Inside `sql.do()` or `sql.begin()`, the entire application callback can run again and construct a new statement.

```ts
import { query } from '@ydbjs/query'
import { QueryClient } from '@ydbjs/query/client'

type Row = { id: bigint }

await using client = new QueryClient(driver)

let text = 'SELECT $id AS id;'
let id = 42n
let signal = AbortSignal.timeout(30_000)

let result = await client.retrySession({ signal, idempotent: true }, (session) => {
  return session.execute<[Row]>(text, { id }, { timeout: 5000 })
})

console.log(result.resultSets[0].rows[0]?.id)
console.log(result.resultSets[0].columns, result.resultSets[0].truncated)

let sql = query(client)

let [rows] = await sql<[Row]>`SELECT ${id} AS id`
```

`session.execute()` returns a `QueryResult<T>` object with `resultSets`, `stats` and `metadata` after collecting the response. Each result set contains `rows`, `columns` and `truncated`; empty result sets retain their position and column schema. Tagged SQL returns an array of row arrays, without the result-set objects; statistics and metadata remain available through the query handle's methods and events.

The type argument is a tuple of row types: `<[Row]>` for one result set or `<[FirstRow, SecondRow]>` for two. Each tuple entry is the type of one row in that result set. The declared types are not runtime validation of the database schema.

`session.stream<Row>()` returns response parts and is available only inside a retry callback. The raw `QueryClient` from `@ydbjs/query/client` has no `execute()`, `stream()`, `do()` or `transaction()` methods. A scoped stream retains only the current response parts, transport buffers and result schemas. Its memory use depends on part size, row size and concurrent operations, rather than the total result size. `responsePartLimitBytes` is a server-side packing target, not a strict JavaScript heap limit. `summary` becomes available only after successful full consumption.

The SDK owns the retry loop for every streaming operation. A stream does not independently replay rows; its failure reaches the surrounding retrier, which repeats the complete callback when allowed. Statement options reject `retry`, `idempotent` and `onRetry`: these belong to the callback. A failed attempt closes its streams before releasing its session. Unconsumed streams reject the callback, and executors or streams retained outside the callback cannot start further work. An early `break` cancels the RPC; a callback scope requires full consumption to succeed. `return()`, `cancel()` and async disposal also stop a pending `next()`.

```ts
let total = await client.retrySession(
  { signal, idempotent: true, retry: { budget: 3 } },
  async (session) => {
    let total = 0n

    for await (let part of session.stream<Row>(text, { id })) {
      for (let row of part.rows) {
        total += row.id
      }
    }

    return total
  }
)
```

The accumulator belongs to an attempt. External effects performed by the callback can repeat even when the SQL statement is read-only. `idempotent: false` does not disable retries for definite-abort statuses: the entire callback must be safe to restart. `retrySession()` reuses a session for the attempt but does not make its statements atomic. Use `retryTransaction()` when a group of database writes must roll back together. The SDK does not resume an arbitrary `ExecuteQuery` at the last delivered row. Caller cancellation ends the retry budget and does not establish whether a write committed.

Callback options own `signal`, `timeout`, `retry`, `idempotent` and `onRetry`. The second callback argument is the current attempt's signal; pass it to application work that needs to stop when the attempt is cancelled. Statements may add a `signal` or `timeout` cap within the callback's remaining budget, but cannot replace its retry policy. Transaction isolation belongs to `retryTransaction()` options; statement isolation is available only in `retrySession()`.

```ts
let result = await client.retryTransaction(
  { signal, isolation: 'snapshotReadOnly', idempotent: true },
  (tx) => {
    return tx.execute<[Row]>(text, { id })
  }
)
```

`retryTransaction()` retries the complete transaction callback when the failure policy permits it. `beforeCommit()` runs before the commit RPC, including transactional Topic preparation; the historical `onCommit()` spelling remains as a compatibility alias. `onClose()` runs during completion cleanup, and a failure there never replays a confirmed commit. Its `committed: false` argument means that commit was not confirmed; it does not prove rollback when the outcome is unknown. The original uncertain commit error is preserved even when rollback returns `NOT_FOUND`.

Commit hooks must be registered before preparation starts. A hook may execute statements, but registering another commit hook from it throws instead of silently skipping that work.

A failed completion hook after confirmed commit rejects with `TransactionCompletionError` (`committed: true`), exported by `@ydbjs/query/client`. Its `cause` preserves the original hook error. With the default retry policy, a confirmed commit stays terminal even if its completion hook failed with a retryable error.

Caller cancellation stops waiting for application hooks even when they ignore their signal; rollback RPC cleanup uses a separate bounded budget. Cancellation after an observed successful commit also returns `TransactionCompletionError`. Other cancellation reasons retain their identity unless the reason itself is a retryable database or session error: those are wrapped in an `AbortError` with the original reason as `cause`, so an enclosing retry callback cannot mistake cancellation for a database failure.

### Ownership and retry boundaries

The raw client makes callback replay explicit for both buffered and streaming queries. The tagged API supplies query handles over the same execution engine. Collect buffered results and consume each stream inside the callback that owns the session or transaction. If a callback is retried after delivering rows to application code, its next attempt starts a new query. Make external writes idempotent or keep them outside the retry boundary.

### Examples

After building the workspace, run the [raw-client and tagged-query example](../../examples/query-clients/src/demo.ts) against a local YDB instance:

```sh
export YDB_CONNECTION_STRING='grpc://localhost:2136/local'
node examples/query-clients/dist/demo.js
```

The [streaming example](../../examples/query-clients/src/memory.ts) consumes response parts inside `retrySession()` and checks row count, payload length and an ID checksum. The first argument is the number of 64 KiB rows. The second is the pause in milliseconds after each part.

```sh
node --expose-gc --max-old-space-size=128 examples/query-clients/dist/memory.js 16 1
```

### Quick Start

```ts
import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'

const driver = new Driver('grpc://localhost:2136/local')
await driver.ready()

const sql = query(driver)
const resultSets = await sql`SELECT 1 + 1 AS sum`
console.log(resultSets) // [ [ { sum: 2 } ] ]
```

### Parameterized Queries

The SQL tag replaces interpolated values with placeholders (`$p0`, `$p1`, …) and sends each value and its YDB type in the request's parameter map. In v6, the SQL tag generates a `DECLARE` statement for each bound parameter.

```ts
const userId = 42n
const userName = 'Alice'
await sql`
  SELECT * FROM users
  WHERE id = ${userId} AND name = ${userName}
`
```

#### Named parameters

For a placeholder already present in the SQL text, bind its value by name. When mixing named parameters with interpolation, use descriptive names such as `$id`. Interpolations, including those inside fragments, share the generated names `$p0`, `$p1`, and so on. Calling `.parameter('p0', value)` replaces the binding for every occurrence of `$p0` in the statement.

```ts
let id = 42n

let column = sql.fragment`${10} AS quantity`
await sql`SELECT $id AS id, ${column}`.parameter('id', id)
```

On YDB 25.3, bind an absent value as a typed Optional, for example `new Optional(null, new Int32Type())`. The server rejects the standalone `Null` type inferred from JavaScript `null`. Use a typed `List<T>` for an empty list with a known element type.

#### Explicit parameter types

The SDK infers `Int64` for a JavaScript `bigint`. To pass an unsigned integer above the `Int64` maximum, use `Uint64` explicitly.

```ts
import { Uint64 } from '@ydbjs/value/primitive'

let id = new Uint64(2n ** 63n)

await sql`SELECT ${id} AS id`
```

#### Arrays, Structs, and Table Parameters

```ts
const users = [
  { id: 1, name: 'Alice' },
  { id: 2, name: 'Bob' },
]
await sql`INSERT INTO users SELECT * FROM AS_TABLE(${users})`
```

### Transactions

```ts
// Serializable read-write transaction (default)
const result = await sql.begin(async (tx) => {
  await tx`UPDATE users SET active = false WHERE last_login < CurrentUtcTimestamp() - Interval('P1Y')`
  return await tx`SELECT * FROM users WHERE active = false`
})

// With isolation and idempotency options
await sql.begin({ isolation: 'snapshotReadOnly', idempotent: true }, async (tx) => {
  return await tx`SELECT COUNT(*) FROM users`
})
```

A tagged transaction invokes its pre-commit hooks after the transaction callback returns. Use the captured `tx` tag for SQL that must roll back with the transaction, including queries issued by helpers. The outer `sql` tag in that hook can commit a separate statement.

```ts
await sql.transaction(async (tx) => {
  tx.onCommit(async () => {
    await tx`UPSERT INTO audit (id) VALUES (${42n})`
  })
})
```

### Advanced: Multiple Result Sets, Streaming, and Events

```ts
import { StatsMode } from '@ydbjs/api/query'

type UserRow = { id: bigint }
type CountRow = { count: bigint }

let [users, counts] = await sql<[UserRow, CountRow]>`
  SELECT id FROM users;
  SELECT COUNT(*) AS count FROM users;
`

console.log(users[0]?.id, counts[0]?.count)

let result = await client.retrySession((session) =>
  session.execute<[UserRow, CountRow]>('SELECT id FROM users; SELECT COUNT(*) AS count FROM users;')
)

console.log(result.resultSets[0].rows[0]?.id, result.resultSets[1].rows[0]?.count)
console.log(result.resultSets[0].columns, result.stats, result.metadata)

// Listen for query statistics and retries
const q = sql`SELECT * FROM users`.withStats(StatsMode.FULL)
q.on('stats', (stats) => console.log('Query stats:', stats))
q.on('retry', (ctx) => console.log('Retrying:', ctx))
await q
```

### Error Handling

```ts
import { YDBError } from '@ydbjs/error'
try {
  await sql`SELECT * FROM non_existent_table`
} catch (e) {
  if (e instanceof YDBError) {
    console.error('YDB Error:', e.message)
  }
}
```

### Query Options and Chaining

```ts
import { StatsMode } from '@ydbjs/api/query'
await sql`SELECT * FROM users`
  .isolation('onlineReadOnly', { allowInconsistentReads: true })
  .idempotent(true)
  .timeout(5000)
  .withStats(StatsMode.FULL)
```

Inside `sql.begin()` or `sql.transaction()`, set isolation and idempotency on the transaction. A statement can still set a shorter timeout and request its own query statistics.

### Value Conversion and Type Safety

The SDK converts JavaScript values to YDB parameters, including plain objects to `Struct`. [Type mappings](../value/README.md#infer-types-from-javascript)

```ts
let meta = { foo: 'bar' }

await sql`SELECT * FROM users WHERE meta = ${meta}`
```

## Query Statistics

You can enable and access query execution statistics:

```ts
import { StatsMode } from '@ydbjs/api/query'
const q = sql`SELECT * FROM users`.withStats(StatsMode.FULL)
await q
console.log(q.stats())
```

## Identifiers and Unsafe Fragments

- Use identifiers for dynamic table/column names:

```ts
// As a method on the client
await sql`SELECT * FROM ${sql.identifier('users')}`

// Or import from the package if needed
import { identifier } from '@ydbjs/query'
await sql`SELECT * FROM ${identifier('users')}`
```

- Use unsafe only for trusted SQL fragments (never with user input):

```ts
import { unsafe } from '@ydbjs/query'
await sql`SELECT * FROM users ${unsafe('ORDER BY created_at DESC')}`
```

`identifier()` quotes one identifier and escapes backslashes and backticks. The application must still decide which table or column a caller is allowed to select.

Template interpolation and named parameters send values separately from SQL text. Fields named `type` or `encode` in a JSON object are ordinary data fields. SQL text, `unsafe()` fragments and `join()` string separators must come from trusted code. The application controls permissions, tenant filters and access to individual rows. JavaScript getters, proxies and custom Value implementations can execute code during conversion.

## Closing a client

`close()` stops accepting new query and transaction executions, waits for accepted work and its session cleanup, and releases the client's session pool. Queries and transactions already in progress may finish their retries and commit. `await using` calls `close()`.

```ts
import { query } from '@ydbjs/query'
import { QueryClient } from '@ydbjs/query/client'

let client = new QueryClient(driver)
let sql = query(client)
let statement = sql`SELECT 1 AS id`.execute()
await client.close()
let result = await statement
```

`destroy()` immediately cancels the client's pending queries, transactions and session work, clears its pool, and prevents further execution. `using` calls `destroy()`. It does not start rollback or DeleteSession RPCs; cancelling the attach streams leaves server cleanup to YDB. A running application callback receives an aborted signal; its own asynchronous work must observe that signal to stop.

```ts
import { query } from '@ydbjs/query'
import { QueryClient } from '@ydbjs/query/client'

using client = new QueryClient(driver)
let sql = query(client)
let statement = sql`SELECT 1 AS id`
let result = statement.then(
  (rows) => rows,
  (error) => error
)
client.destroy()
await result
```

Neither method closes the supplied `Driver`; other clients sharing it remain usable. To discard an individual query's retained parameters, results and listeners, call `statement.destroy()` or `await statement.dispose()`. Its `cancel()` method only cancels execution and emits the existing `cancel` event.

The session pool owns a single state machine for admission, session creation, leases, waiting callers and shutdown. Request handles have no state machine and do not allocate cancellation controllers until execution or explicit cancellation. Transaction outcomes and callback retry boundaries belong to the executor rather than the pool.

`poolOptions.maxSize` caps live and creating sessions. `waitQueueFactor` defaults to 8; at most `maxSize + ceil(maxSize * waitQueueFactor)` root operations can be admitted at once, including operations waiting for driver readiness or retry backoff. Additional calls reject with `SessionPoolFullError` instead of retaining an unbounded backlog.

## Observability via `node:diagnostics_channel`

`@ydbjs/query` publishes events on [`node:diagnostics_channel`](https://nodejs.org/api/diagnostics_channel.html) so external subscribers (`@ydbjs/telemetry`, OpenTelemetry, custom loggers) can build traces, metrics, and logs without coupling the SDK to a specific telemetry stack.

Every payload starts with a `driver: DriverIdentity` field (defined in `@ydbjs/core`) so multi-driver consumers can attribute events. Durations are in **milliseconds** (Node.js convention — `performance.now()` / `Date.now()`).

### Channels

#### Query execution

| Channel                         | Type    | Extra fields beyond `{ driver }`                                                               |
| ------------------------------- | ------- | ---------------------------------------------------------------------------------------------- |
| `tracing:ydb:query.execute`     | tracing | `{ text, sessionId, nodeId, idempotent, isolation }` — one `ExecuteQuery` RPC                  |
| `tracing:ydb:query.transaction` | tracing | `{ isolation, idempotent }` — from `tx.begin` to `commit`/`rollback`, including the retry loop |
| `tracing:ydb:query.begin`       | tracing | `{ sessionId, nodeId, isolation }` — one `BeginTransaction` RPC                                |
| `tracing:ydb:query.commit`      | tracing | `{ sessionId, nodeId, txId }` — one `CommitTransaction` RPC                                    |
| `tracing:ydb:query.rollback`    | tracing | `{ sessionId, nodeId, txId }` — one `RollbackTransaction` RPC                                  |

#### Session pool

| Channel                             | Type    | Extra fields beyond `{ driver }`                                            |
| ----------------------------------- | ------- | --------------------------------------------------------------------------- |
| `tracing:ydb:query.session.acquire` | tracing | _(none)_ — wraps each session-lease acquisition                             |
| `tracing:ydb:query.session.create`  | tracing | _(none)_ — wraps `CreateSession` RPC + first `AttachStream` message         |
| `tracing:ydb:query.session.delete`  | tracing | `{ sessionId, nodeId, reason, uptime }` — wraps the `DeleteSession` RPC     |
| `ydb:query.session.pool.opened`     | publish | `{ maxSize, minSize, maxWaiters }` — once per pool, config snapshot         |
| `ydb:query.session.pool.closed`     | publish | _(none)_                                                                    |
| `ydb:query.session.created`         | publish | `{ sessionId, nodeId }`                                                     |
| `ydb:query.session.closed`          | publish | `{ sessionId, nodeId, reason, uptime }` (ms) — see reasons below            |
| `ydb:query.session.acquired`        | publish | `{ sessionId, nodeId }` — lease handed to a caller                          |
| `ydb:query.session.released`        | publish | `{ sessionId, nodeId }` — caller dropped the lease (paired with `acquired`) |
| `ydb:query.session.acquire.failed`  | publish | `{ error }` — `acquire()` rejected (pool full, timeout, pool closed)        |
| `ydb:query.session.waiter.enqueued` | publish | _(none)_ — a caller started waiting because the pool is saturated           |
| `ydb:query.session.waiter.dequeued` | publish | _(none)_ — waiter resolved, rejected, or was aborted                        |

`reason` (`SessionCloseReason`) is one of: `'pool_close'` (pool tear-down), `'attach_failed'` (initial AttachStream rejected — session never lived), `'stream_closed'` (attach stream ended cleanly, e.g. server-side TTL), `'stream_error'` (attach stream errored mid-flight), or `'invalidated'` (the SDK retired a session after a fatal status or interrupted query). Invalidating a session closes Attach rather than issuing DeleteSession, so it emits `session.closed` without a `session.delete` RPC trace.

`pool.opened.minSize` reports the best-effort warm-up target. A failed background creation does not start an unbounded retry loop; queued operations continue to drive session creation within the pool limit.

### Retry hierarchy

Retry-loop spans (`tracing:ydb:retry.run`, `tracing:ydb:retry.attempt`, `ydb:retry.exhausted`) come from `@ydbjs/retry` and nest correctly under `query.transaction` / `query.execute` via `AsyncLocalStorage` propagation in `tracePromise`. Subscribers see a tree like:

```
ydb.query.transaction
└─ ydb.retry.run
   ├─ ydb.retry.attempt #1
   │  ├─ ydb.query.session.acquire
   │  ├─ ydb.query.begin
   │  ├─ ydb.query.execute   (SELECT ...)
   │  └─ ydb.query.commit            ← or ydb.query.rollback on body throw
   └─ ydb.retry.attempt #2
      ...
```

`query.begin` / `query.commit` / `query.rollback` each wrap exactly one server RPC. Use them for "begin/commit/rollback latency" and "rollback rate" metrics; `query.execute` is reserved for `ExecuteQuery` only. Rollback has a separate bounded cleanup budget. Caller cancellation can settle the public operation before cleanup finishes; graceful `close()` still waits for the accepted attempt's cleanup. Session deletion is awaited during graceful pool shutdown; cleanup after a failed initial Attach is best-effort background work. `destroy()` starts no cleanup RPCs.

### Subscribing

```ts
import { channel, tracingChannel } from 'node:diagnostics_channel'

tracingChannel('tracing:ydb:query.execute').subscribe({
  start(ctx) {
    span.start({
      name: 'ydb.query.execute',
      attributes: {
        'db.system.name': 'ydb',
        'db.namespace': ctx.driver.database,
        'db.query.text': ctx.text,
        'ydb.session.id': ctx.sessionId,
        'ydb.node.id': Number(ctx.nodeId),
        'ydb.isolation': ctx.isolation,
      },
    })
  },
  asyncEnd() {
    span.end()
  },
  error(ctx) {
    span.recordException(ctx.error)
    span.end()
  },
})

channel('ydb:query.session.closed').subscribe((msg) => {
  // msg.uptime is in ms; convert to seconds when feeding OTel histograms.
  metrics.sessionLifetime.record(msg.uptime / 1000, { reason: msg.reason })
})
```

### ⚠️ Subscribers must be safe

Node.js runs diagnostics subscribers synchronously. An exception thrown by a subscriber triggers an `uncaughtException` and can terminate the process. Catch errors inside the subscriber. [Node.js diagnostics_channel](https://nodejs.org/api/diagnostics_channel.html#channelsubscribeonmessage)

### Stability

Channel names, payload field names, and the `reason` (`SessionCloseReason`) enum follow semantic versioning. Adding new optional fields or new enum values is a minor change; renaming or removing fields is a major change.

## Development

### Building the Package

```sh
npm run build
```

### Running Tests

```sh
npm test
```

## AI Assistant Configuration

This package includes example configuration files for AI assistants to generate secure YQL code in the `ai-instructions/` directory:

### Available Examples:

- `ai-instructions/.cursorrules.example` - Cursor AI (legacy format)
- `ai-instructions/.instructions.example.md` - General AI assistants
- `ai-instructions/.ai-instructions.example.md` - Alternative general format
- `ai-instructions/.copilot-instructions.example.md` - GitHub Copilot specific

Copy the appropriate file to your project root (remove `.example` suffix) to ensure AI-generated code follows YDB security best practices.

**Quick setup:**

```bash
# Choose the appropriate file for your AI assistant
cp node_modules/@ydbjs/query/ai-instructions/.cursorrules.example .cursorrules
cp node_modules/@ydbjs/query/ai-instructions/.instructions.example.md .instructions.md
```

See `SECURITY.md` for complete security guidelines.

## License

This project is licensed under the [Apache 2.0 License](../../LICENSE).

## Links

- [YDB Documentation](https://ydb.tech)
- [GitHub Repository](https://github.com/ydb-platform/ydb-js-sdk)
- [Issues](https://github.com/ydb-platform/ydb-js-sdk/issues)
