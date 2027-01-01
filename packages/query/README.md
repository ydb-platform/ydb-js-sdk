# @ydbjs/query

[![query coverage](https://codecov.io/gh/ydb-platform/ydb-js-sdk/branch/main/graph/badge.svg?component=query)](https://app.codecov.io/gh/ydb-platform/ydb-js-sdk/tree/main/packages/query)

Read this in Russian: [README.ru.md](README.ru.md)

The `@ydbjs/query` package provides a tagged template API and a raw SQL client for executing YQL queries and managing transactions in YDB. Both share parameter conversion, session pooling, and retry handling.
Both APIs use YQL v1. When migrating to v7, remove calls to `.syntax(...)` and the `syntax` statement option.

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
npm install @ydbjs/core@alpha @ydbjs/query@alpha
```

## Coding agents

For help writing queries with `@ydbjs/query`, install the `ydb-table` skill for your coding agent. [YDB AI Skills installation](https://github.com/ydb-platform/ydb-ai-skills#installation)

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

For application code, start with [tagged SQL](#quick-start) and pass the same `sql` to packages that work with YDB.
Use `sql.begin()` to group application queries and package operations in one transaction.

### Plain SQL and streaming for integrations

V7 exports the raw `QueryClient` class from `@ydbjs/query`. Its execution entry points are `retrySession(options, callback)` and `retryTransaction(options, callback)`, or `retrySession(callback)` and `retryTransaction(callback)` with default options. The callback is always the last argument. The client also owns `close()`, `destroy()` and structured disposal. Each callback receives `(session, signal)` for one attempt. The executor accepts SQL text, a named parameter object, and statement options. Use explicit YQL `DECLARE` statements when the database does not enable implicit parameter types.

The previous callable `QueryClient` type is named `SQLClient`. `query(driver)` and `query(client)` provide the convenient tagged API, including `sql.do()`, `sql.begin()` and `sql.transaction()`. `query(client)` shares the raw client's pool and lifecycle.

`client.driver` exposes the driver passed to the constructor. The caller owns the driver and closes it after all clients that share it.

`retrySession()` and `retryTransaction()` can run your callback more than once. Choose inputs that must stay the same, such as an order ID or a computed embedding, before entering the callback. Build the parameter object from those inputs inside each attempt.
If the callback reads a mutable object, it sees the current contents on each attempt. A fresh parameter object can still reference the same `Buffer`. If another caller can modify it, make a private copy with `Buffer.from(input)` before starting the retry and use that copy on every attempt.

A standalone tagged query encodes its text, settings and parameters once when execution starts, before waiting for a session. Automatic retries reuse those private bytes and attach the current session ID. Every retry sends the original text, types and values, even if the caller later changes a `Buffer`, mutates a `Value`, or replaces a binding on the query handle. Inside `sql.do()` or `sql.begin()`, the entire application callback can run again and construct a new statement.

```ts
import { QueryClient, query } from '@ydbjs/query'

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

`session.stream<Row>()` returns response parts and is available only inside a retry callback. The root `QueryClient` has no `execute()`, `stream()`, `do()` or `transaction()` methods. A scoped stream retains only the current response parts, transport buffers and result schemas. Its memory use depends on part size, row size and concurrent operations, rather than the total result size. `responsePartLimitBytes` is a server-side packing target, not a strict JavaScript heap limit. `summary` becomes available only after successful full consumption.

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

### Sharing a pool with an integration

Use `@ydbjs/query/interop` in packages that accept application connections.
If the integration always borrows a pool, `queryClientOf(source)` returns the existing client for either a `QueryClient` or the SQL tag from `query()`.
The application keeps ownership.

For integrations that can also open a pool, use `QueryClientSource` as part of the package options and keep the returned handle until the last operation completes.

```ts
import { acquireQueryClient, type QueryClientSource } from '@ydbjs/query/interop'

async function checkQuery(options: QueryClientSource, signal: AbortSignal) {
  await using handle = acquireQueryClient(options)
  return await handle.client.retrySession({ signal, idempotent: true }, (session) => {
    return session.execute('SELECT 1')
  })
}
```

Pass exactly one of `sql`, `queryClient`, `driver` or `connectionString`.
With a driver, the handle owns only the new pool. With a connection string it also owns the new driver and accepts `driverOptions`.
With a SQL tag or query client, it reuses the application's pool. The application and integration must share the SDK installation.
Use `await using` or `await handle.close()` to release the owned pool and then the owned driver. Calling `handle.client.close()` directly would also close a borrowed pool.

Use `compileFragment(statement)` from `@ydbjs/query/interop` to bind a complete `Fragment` for `session.execute(text, params)` or `tx.stream(text, params)`. It returns `{ text, params }` using the SQL tag’s parameter numbering without acquiring a session. Compose all fragments before compiling.

Use `transactionOf(tx)` to borrow the original transaction for one attempt of `sql.begin()` or `sql.transaction()`.
Inside nested `sql.do()` and `sql.begin()` callbacks, each SQL tag uses the nearest enclosing session or transaction for its own client. An explicit transaction tag always uses its original transaction.
Read `tx.isolation` on either the SQL transaction tag or the raw transaction to check the mode used for `BeginTransaction`. It defaults to `serializableReadWrite`.
Check `inQueryScope(client)` before starting independent work that could commit separately or wait for a session held by its own caller.
It detects `retrySession()` and `retryTransaction()` callbacks, transaction hooks and tagged SQL callbacks for the same client, including outer callbacks across nested clients.
A second client on the same driver has an independent pool. Raw callbacks leave SQL tag binding unchanged. Use the supplied executor to run statements on the current attempt.
Use `client.ownsTransaction(tx)` to check that a transaction passed to a helper came from this client's `retryTransaction()` callback.
Only the original transaction object passes the check, even when two clients share a driver.
Ownership stays the same after the attempt ends, but the transaction can no longer execute queries.

### Transaction retries and completion

`retryTransaction()` retries the complete transaction callback when the failure policy permits it. `beforeCommit()` runs before the commit RPC, including transactional Topic preparation; the historical `onCommit()` spelling remains as a compatibility alias. `onClose()` runs during completion cleanup, and a failure there never replays a confirmed commit. Its `committed: false` argument means that commit was not confirmed; it does not prove rollback when the outcome is unknown. The original uncertain commit error is preserved even when rollback returns `NOT_FOUND`.

Commit hooks must be registered before preparation starts. A hook may execute statements, but registering another commit hook from it throws instead of silently skipping that work.

A failed completion hook after confirmed commit rejects with `TransactionCompletionError` (`committed: true`), exported by `@ydbjs/query` and `@ydbjs/error`. Its `cause` preserves the original hook error. SDK retriers treat this error as terminal even if that cause is a retryable YDB error; this also prevents an enclosing retry scope from repeating a committed write. V7 callers that previously compared a close-hook error by identity should inspect `cause`.

Caller cancellation stops waiting for application hooks even when they ignore their signal; rollback RPC cleanup uses a separate bounded budget. Cancellation after an observed successful commit also returns `TransactionCompletionError`. Other cancellation reasons retain their identity unless the reason itself is a retryable database or session error: those are wrapped in an `AbortError` with the original reason as `cause`, so an enclosing retry callback cannot mistake cancellation for a database failure.

### Ownership and retry boundaries

The raw client makes callback replay explicit for both buffered and streaming queries. The tagged API supplies query handles over the same execution engine. Collect buffered results and consume each stream inside the callback that owns the session or transaction. If a callback is retried after delivering rows to application code, its next attempt starts a new query. Make external writes idempotent or keep them outside the retry boundary.

The [executable example](../../examples/query-clients/src/demo.ts) demonstrates both interfaces sharing one client.

The callback boundary follows YDB [Go Do/DoTx](https://github.com/ydb-platform/ydb-go-sdk/blob/229af32f876ca3e96ab962436cd670cb2e174872/QUERY.md#L8-L22): collect buffered results and consume streams inside the attempt. The executor's `execute()` always materializes results and `stream()` always returns parts, including inside a transaction.

MongoDB also uses callback-bound ownership: [withSession](https://github.com/mongodb/node-mongodb-native/blob/main/src/mongo_client.ts) owns cleanup, while [withTransaction](https://github.com/mongodb/node-mongodb-native/blob/main/src/sessions.ts) can repeat its callback. The names `retrySession` and `retryTransaction` expose that replay contract directly. YDB's commit semantics differ, so MongoDB's commit retry algorithm is not copied.

node-postgres separates [Promise results and streaming cursors](https://node-postgres.com/apis/cursor), but its [manual transaction pattern](https://node-postgres.com/features/transactions) leaves connection release and rollback to the application. This SDK keeps those responsibilities inside its retry callbacks. [Postgres.js's lazy Query and cursor](https://github.com/porsager/postgres/blob/411429e7bd7a3d61155ca9a70a97c111823702ea/src/query.js#L74-L163) illustrates a convenient query handle; this package keeps that convenience in the tagged API. It does not combine an EventEmitter, Promise and row stream into one raw return value; node-postgres documents the [ambiguities of that combination](https://github.com/brianc/node-postgres/blob/master/docs/pages/guides/upgrading.md). YDB response parts are not PostgreSQL portal fetches, so a cursor row-count setting would imply a guarantee the protocol does not provide.

### Examples

After building the workspace, use a disposable local YDB and run the [raw-client and tagged-query example](../../examples/query-clients/src/demo.ts) directly:

```sh
export YDB_CONNECTION_STRING='grpc://localhost:2136/local'
node examples/query-clients/dist/demo.js
```

The [memory example](../../examples/query-clients/src/memory.ts) consumes a stream inside `retrySession()` and validates row count, payload length and an ID checksum without collecting rows. It reports completed payload bytes, sampled peak memory and retained memory after a final GC; there is no forced GC during consumption. Use 16 rows for 1 MiB, 16384 for 1 GiB or 65536 for 4 GiB. The optional final argument is the consumer pause per part in milliseconds (default: 1).

```sh
node --expose-gc --max-old-space-size=128 examples/query-clients/dist/memory.js 16384 1
```

Server invariants were checked in YDB 26.3.1.20 (`50df67c51b946ac2cd7f4f88d49f706cf8195116`): [Attach loss closes its session](https://github.com/ydb-platform/ydb/blob/50df67c51b946ac2cd7f4f88d49f706cf8195116/ydb/core/grpc_services/query/rpc_attach_session.cpp#L55-L94), [commit removes the transaction](https://github.com/ydb-platform/ydb/blob/50df67c51b946ac2cd7f4f88d49f706cf8195116/ydb/core/kqp/session_actor/kqp_session_actor.cpp#L3173-L3184), and [the RPC contract requires transaction-wide retry after an interrupted stream](https://github.com/ydb-platform/ydb/blob/50df67c51b946ac2cd7f4f88d49f706cf8195116/ydb/public/api/grpc/ydb_query_v1.proto#L26-L32). Error-injection tests use a controlled gRPC peer to schedule failures that a live database cannot reproduce deterministically; integration tests exercise public entry points against real YDB.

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

The SQL tag replaces interpolated values with placeholders (`$ydbjs_p0`, `$ydbjs_p1`, …) and sends each value and its YDB type in the request's parameter map. Reserve `$ydbjs_pN` for generated placeholders. User-supplied names such as `$p0` keep their spelling.
YDB 26.3.1.20 covers implicit parameter types in its [Query Service tests](https://github.com/ydb-platform/ydb/blob/50df67c51b946ac2cd7f4f88d49f706cf8195116/ydb/core/kqp/ut/query/kqp_params_ut.cpp#L1196-L1228).

```ts
const userId = 42n
const userName = 'Alice'
await sql`
  SELECT * FROM users
  WHERE id = ${userId} AND name = ${userName}
`
```

#### Named parameters

For a placeholder already present in the SQL text, bind its value by name.

```ts
let id = 42n

await sql`SELECT $id AS id`.parameter('id', id)
```

When preparing a YQL request, the SDK adds `DECLARE` statements for parameters whose type contains `Null`, `EmptyList` or `EmptyDict`.
Remove manual declarations for these parameters. YDB uses the first declaration and can report duplicate declarations as warning 4536.
This applies to template interpolations, named bindings, `execute()` and `stream()`. The tagged query's `.text` shows the template with placeholders.
If your database disables implicit parameter types, declare the other parameters explicitly, for example `DECLARE $id AS Int64;`.

JavaScript `null`, `[]` and `new Map()` bind as `Null`, `List<Null>` and `Dict<Null,Null>` respectively.
An empty `Set` binds as an empty tuple and reads back as `[]`.
Use `Optional<T>`, `List<T>` or `Dict<K,V>` when the query needs concrete types. [Empty values](../value/README.md#empty-values)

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

### StrictSerializableRW commit timestamps

`strictSerializableReadWrite` preserves the real-time order of non-overlapping transactions, even when they access different keys. YDB can return a commit timestamp only for successful writes in this mode. If the server omits the timestamp, `commitTimestamp()` returns `undefined`.

For a single query, keep the `Query` object and read its timestamp after execution.

```ts
let write = sql`UPSERT INTO users (id, name) VALUES (1, 'Alice')`.isolation(
  'strictSerializableReadWrite'
)
await write
let timestamp = write.commitTimestamp()
```

For an implicit transaction, you can also set `PRAGMA ydb.DefaultTxMode="StrictSerializableRW";` in the query text. With the raw Query API, read `commitTimestamp` on the result of `session.execute()` or on `stream.summary` after fully consuming the stream.

For an explicit transaction, keep the original promise returned by `sql.begin()` or `sql.transaction()`. Awaiting it gives you the callback result. Read the timestamp on the promise itself.

```ts
let op = sql.begin({ isolation: 'strictSerializableReadWrite' }, async (tx) => {
  await tx`UPSERT INTO users (id, name) VALUES (2, 'Bob')`
  return 'saved'
})
let result = await op
let ts = op.commitTimestamp()
```

With the raw `QueryClient`, use `op.commitTimestamp?.()` on the promise returned by `client.retryTransaction()`.
An `async` override or a `.then()` chain can return a plain promise without the method.
Inside a raw transaction's `onClose` hook, `tx.commitTimestamp` holds the position of that attempt only.
`query(client)` reads this position from the transaction, so `sql.begin()` retains the timestamp through an `async` override that delegates to `super.retryTransaction()`.

If a `metadata` listener throws after an inline commit, the query rejects with the listener error as its cause and keeps the confirmed timestamp.
If an `onClose` hook fails after a confirmed commit, the original promise rejects with `TransactionCompletionError` and keeps the reported timestamp.
An absent timestamp alone does not establish whether the transaction committed.

Use `timestamp.compare(otherTimestamp)` to order commits from the same `Driver`. It compares `planStep` first, then `txId`. Both fields are `bigint` values preserving the full unsigned 64-bit range. Comparison throws if the timestamps come from different drivers.

The server must have strict serializable isolation enabled (`EnableStrictSerializableIsolation`).

### Advanced: Multiple Result Sets, Streaming, and Events

```ts
import { StatsMode } from '@ydbjs/api/query'
import { QueryClient } from '@ydbjs/query'

await using client = new QueryClient(driver)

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

The `metadata` event receives a read-only metadata record from `@ydbjs/grpc`. Read a value with `metadata[key]`; repeated keys produce arrays, and binary values use `Uint8Array`.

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

Inside a legacy `sql.begin()` / `sql.transaction()` callback, `isolation()` and `idempotent()` do not override the transaction options. A statement's `timeout()` still applies within the remaining outer budget, and `withStats()` still requests query statistics.

### Value Conversion and Type Safety

The SDK converts JavaScript values to YDB parameters, including plain objects to `Struct`. [Type mappings](../value/README.md#infer-types-from-javascript)

```ts
let meta = { foo: 'bar' }

await sql`SELECT * FROM users WHERE meta = ${meta}`
```

Object result rows and decoded Struct values use `Object.create(null)`, including rows returned by tagged SQL and `.raw()`. Column names such as `__proto__` and `constructor` are ordinary own properties. Use `Object.hasOwn(row, name)` to test field presence; result records do not inherit methods from `Object.prototype`. Array-mode rows and raw protobuf cells keep their respective representations.

`Variant` values are available only as raw results, including when nested in containers. Use `session.execute(text, parameters, { raw: true })` or tagged SQL's `.raw()`; ordinary result conversion rejects them. Raw cells retain the protobuf `Ydb.Value`, and `QueryClient` result sets retain their schemas in `columns[].type`. The SDK does not provide typed `Variant` values or infer a selected alternative from ambiguous wire data.

Query returns Temporal values for dates, timestamps and intervals. This applies to both buffered and streamed results, including values nested inside containers.

```ts
import { QueryClient, query } from '@ydbjs/query'

await using client = new QueryClient(driver)
let sql = query(client)
let [[row]] = await sql<
  [{ created_at: Temporal.Instant }]
>`SELECT CurrentUtcTimestamp() AS created_at`
console.log(row.created_at.epochNanoseconds)
```

Date and Date32 become `Temporal.PlainDate`. Datetimes and timestamps become `Temporal.Instant`, intervals become `Temporal.Duration`, and timezone datetimes and timestamps become `Temporal.ZonedDateTime`. The conversion preserves exact YDB microseconds. TzDate and TzDate32 stay typed SDK values so both the date and timezone are preserved. Raw results expose the original protobuf cells.

On Node.js 22 and 24 launch the application with `node --harmony-temporal app.js`. Node.js 26 and supported Bun releases provide Temporal by default. Applications can also initialize a global polyfill before the first temporal conversion. Creating a client and querying non-temporal data work without it. See [Temporal setup](../value/README.md#temporal-setup).

PlainDate parameters map to Date, Instant to Timestamp, ZonedDateTime to TzTimestamp, and Duration to Interval.
Use explicit extended constructors for values outside those YDB ranges.
Temporal parameters require ISO calendar dates, exact target precision and durations without calendar units; timezone constructors also require global Temporal to validate string input and reject skipped or repeated local times.
The Drizzle adapter retains the Date and numeric representations declared by its column types.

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
let sql = query(driver)
let statement = sql`SELECT 1 AS id`.execute()
await sql.close()
let result = await statement
```

`destroy()` immediately cancels the client's pending queries, transactions and session work, clears its pool, and prevents further execution. `using` calls `destroy()`. It does not start rollback or DeleteSession RPCs; cancelling the attach streams leaves server cleanup to YDB. A running application callback receives an aborted signal; its own asynchronous work must observe that signal to stop.

```ts
using sql = query(driver)
let statement = sql`SELECT 1 AS id`
let result = statement.then(
  (rows) => rows,
  (error) => error
)
sql.destroy()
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
| `tracing:ydb:query.session.delete`  | tracing | `{ sessionId, nodeId, reason, uptime }` — wraps `DeleteSession` cleanup     |
| `ydb:query.session.pool.opened`     | publish | `{ maxSize, minSize, maxWaiters }` — once per pool, config snapshot         |
| `ydb:query.session.pool.closed`     | publish | _(none)_                                                                    |
| `ydb:query.session.created`         | publish | `{ sessionId, nodeId }`                                                     |
| `ydb:query.session.closed`          | publish | `{ sessionId, nodeId, reason, uptime }` (ms) — see reasons below            |
| `ydb:query.session.acquired`        | publish | `{ sessionId, nodeId }` — lease handed to a caller                          |
| `ydb:query.session.released`        | publish | `{ sessionId, nodeId }` — caller dropped the lease (paired with `acquired`) |
| `ydb:query.session.acquire.failed`  | publish | `{ error }` — `acquire()` rejected (pool full, timeout, pool closed)        |
| `ydb:query.session.waiter.enqueued` | publish | _(none)_ — a caller started waiting because the pool is saturated           |
| `ydb:query.session.waiter.dequeued` | publish | _(none)_ — waiter resolved, rejected, or was aborted                        |

The session close reason identifies which side ended the session.

- `pool_close` — the pool is shutting down.
- `attach_failed` — the initial attach failed before the pool could use the session.
- `stream_closed` — the attach stream ended cleanly without a shutdown hint.
- `stream_error` — the attach stream failed.
- `invalidated` — a fatal status or interrupted query made the session unsafe to reuse.
- `session_shutdown` — the server is shutting down this session.
- `node_shutdown` — the server is shutting down the node that owns this session.

After either shutdown hint, the SDK waits for the outstanding RPC to finish and rejects new statements and commits on that session.
The server may still cancel the RPC at its shutdown deadline.
With discovery enabled, a node shutdown also excludes the node from balancing until a subsequent discovery round advertises it again.
Invalidation and server shutdown emit `session.closed` without a `session.delete` RPC trace.

`pool.opened.minSize` reports the best-effort warm-up target. A failed background creation does not start an unbounded retry loop; queued operations continue to drive session creation within the pool limit.

### Retry hierarchy

Retry-loop spans (`tracing:ydb:retry.run`, `tracing:ydb:retry.attempt`, `ydb:retry.exhausted`) come from `@ydbjs/retry`. Session acquisition and statement execution belong to an attempt; `retryTransaction()` adds the outer `query.transaction` span. `AsyncLocalStorage` propagation preserves this ownership through streaming consumption:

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

let executions = tracingChannel('tracing:ydb:query.execute')
executions.asyncEnd.subscribe((message) => {
  let ctx = message as { driver: { database: string }; isolation: string; error?: unknown }
  console.log('Query completed', {
    database: ctx.driver.database,
    isolation: ctx.isolation,
    failed: Object.hasOwn(ctx, 'error'),
  })
})

channel('ydb:query.session.closed').subscribe((message) => {
  let { uptime, reason } = message as { uptime: number; reason: string }
  console.log('Session closed', { seconds: uptime / 1000, reason })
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

## License

This project is licensed under the [Apache 2.0 License](../../LICENSE).

## Links

- [YDB Documentation](https://ydb.tech)
- [GitHub Repository](https://github.com/ydb-platform/ydb-js-sdk)
- [Issues](https://github.com/ydb-platform/ydb-js-sdk/issues)
