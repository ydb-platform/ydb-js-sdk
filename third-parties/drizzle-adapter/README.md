# @ydbjs/drizzle-adapter

[![drizzle-adapter coverage](https://codecov.io/gh/ydb-platform/ydb-js-sdk/branch/main/graph/badge.svg?component=drizzle-adapter)](https://app.codecov.io/gh/ydb-platform/ydb-js-sdk/tree/main/third-parties/drizzle-adapter)

The `@ydbjs/drizzle-adapter` package wires [Drizzle ORM](https://orm.drizzle.team/) to YDB. It ships typed schema declarations with YDB-native column types, query builders that emit valid YQL, a relational `db.query.*` API, a migration runner with history and optional distributed locking, and ergonomic wrappers around YDB built-in functions and UDFs (Digest hashes, `CurrentUtc*`, `Knn::*`, set operators, pragmas, scripts).

## Features

- YDB column helpers with primary keys, unique constraints, secondary and vector indexes, table options, TTL, and column families
- SELECT builders with joins, CTEs, set operators, `WITHOUT`, `FLATTEN`, `SAMPLE`, `TABLESAMPLE`, `MATCH_RECOGNIZE`, windows, and YDB optimizer hints
- Mutation builders for `insert`, `upsert`, `replace`, `update`, `batchUpdate`, `delete`, `batchDelete`
- `db.query.*` relational queries through Drizzle relation metadata
- Direct YQL through `db.execute()` and `db.values()`
- `migrate()` with bookkeeping table, optional lock table, and recovery strategy
- Typed YQL helpers: `numericHash` / `xxHash` / `crc32c` / `crc64`, `currentUtc*`, `random` / `randomNumber` / `randomUuid` with required per-row cache keys, `unwrap`, `maxOf` / `minOf`, `knnCosineDistance` and the rest of the `Knn::*` family
- YDB-typed errors (`YdbUniqueConstraintViolationError`, `YdbAuthenticationError`, etc.) wrapping Drizzle's `DrizzleQueryError`
- Full TypeScript support, ESM-only

## Installation

```sh
npm install @ydbjs/drizzle-adapter@alpha @ydbjs/core@alpha @ydbjs/query@alpha drizzle-orm@^0.45.2
```

Requires Node.js `^22.23.5 || ^24.22.3 || >=26.13.1` and `drizzle-orm@^0.45.2`.

## How It Works

- **Subpath entries**: the package exposes four entries instead of one mega-barrel:

  | Subpath                           | What it owns                                                                                                                       |
  | --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
  | `@ydbjs/drizzle-adapter`          | `createDrizzle`, `drizzle`, `YdbDriver`, error classes, `relations`/`many`/`one` re-exported from drizzle-orm                      |
  | `@ydbjs/drizzle-adapter/schema`   | `ydbTable`, column types, `primaryKey`, `unique`, indexes, table options                                                           |
  | `@ydbjs/drizzle-adapter/sql`      | YQL expression helpers (hash UDFs, `currentUtc*`, `random*`, `unwrap`, `maxOf`/`minOf`, `Knn::*`, set operators, pragmas, scripts) |
  | `@ydbjs/drizzle-adapter/migrator` | `migrate()` plus `build*Sql` DDL builders and migration types                                                                      |

- `drizzle(connectionString, { schema })` or `drizzle({ connectionString, schema })` creates a driver and a session pool. Call `await db.$client.close()` to release both.
- `drizzle(driver, { schema })` borrows the SDK `Driver`. Call `await db.$client.close()` to release the adapter's pool before closing your driver.
- `drizzle(client, { schema })` borrows a `QueryClient` from `@ydbjs/query`. Its owner closes the pool and driver. To share the same pool with tagged queries, pass the client to `query(client)` too.
- The native Drizzle driver reads parameter types and values on each attempt. Changes to a buffer, a typed value, or the parameter array between attempts affect the retried request. To repeat identical inputs, keep those inputs unchanged until the operation finishes. If you call `QueryClient.retrySession()` directly, each attempt uses the parameters your callback supplies to `session.execute()`.
- `db.transaction(async (tx) => ...)` retries the whole callback when the SDK can replay it. The callback constructs its statements and parameter values again on each attempt. Statements on `tx` and on the same `db` inside the callback use that transaction. To group Drizzle statements in a transaction, use this callback. Starting an independent Drizzle operation inside `sql.do()` or `sql.begin()` on the same pool fails before acquiring a second session.
- Generated YQL uses the `NULL` literal for JavaScript `null` and binds other parameter values separately from the query text. For a prebuilt query with positional parameters, declare a bare null explicitly, for example `db.execute({ sql: 'DECLARE $p0 AS Null; SELECT $p0 AS value', params: [null] })`.
- **Result records**: mapped rows and nested selection groups use `Object.create(null)`. Selected names such as `__proto__` and `constructor` are ordinary own properties. Use `Object.hasOwn(row, name)` to check field presence; records do not inherit object methods.
- **Migrations**: `migrate()` records every applied migration in a YDB table; with `migrationLock` enabled, parallel deploy jobs coordinate through a lock table instead of racing.

## Usage

### Quick Start

Schema declarations do not create database tables. Apply migrations before running these queries. See [Migrations](#migrations) below.

```ts
import { eq } from 'drizzle-orm'
import { createDrizzle } from '@ydbjs/drizzle-adapter'
import {
  integer,
  primaryKey,
  text,
  timestamp,
  uint64,
  ydbTable,
} from '@ydbjs/drizzle-adapter/schema'
import { currentUtcTimestamp, numericHash } from '@ydbjs/drizzle-adapter/sql'

let users = ydbTable(
  'users',
  {
    hash: uint64('hash').notNull(),
    id: integer('id').notNull(),
    email: text('email').notNull(),
    createdAt: timestamp('created_at').notNull(),
  },
  (t) => {
    return [primaryKey(t.hash, t.id)]
  }
)

let db = createDrizzle({
  connectionString: process.env['YDB_CONNECTION_STRING']!,
  schema: { users },
})

try {
  await db
    .insert(users)
    .values({
      hash: numericHash(1),
      id: 1,
      email: 'ada@example.com',
      createdAt: currentUtcTimestamp(),
    })
    .execute()

  let row = await db
    .select({ id: users.id, email: users.email })
    .from(users)
    .where(eq(users.id, 1))
    .prepare()
    .get()
} finally {
  await db.$client.close()
}
```

The leading `hash` column is YDB's recommended way to spread writes across tablets. `numericHash(id)` emits `Unwrap(Digest::NumericHash(CAST(id AS Uint64)))` so the cluster computes the shard prefix at insert time; `xxHash(value)` does the same for string keys.

### Schema and Composite Primary Keys

```ts
import { integer, primaryKey, text, uint64, ydbTable } from '@ydbjs/drizzle-adapter/schema'
import { xxHash } from '@ydbjs/drizzle-adapter/sql'

let articles = ydbTable(
  'articles',
  {
    hash: uint64('hash').notNull(),
    slug: text('slug').notNull(),
    title: text('title').notNull(),
  },
  (t) => {
    return [primaryKey(t.hash, t.slug)]
  }
)

await db.insert(articles).values({
  hash: xxHash('intro'),
  slug: 'intro',
  title: 'Hello, YDB',
})
```

### Transactions

```ts
await db.transaction(
  async (tx) => {
    await tx.insert(users).values({/* ... */}).execute()
    await tx.update(users).set({/* ... */}).where(/* ... */).execute()
  },
  { isolationLevel: 'serializableReadWrite' }
)
```

Start the transaction at the top of the unit of work and pass `tx` to helpers. The native adapter supports `serializableReadWrite` and `snapshotReadOnly`.

#### Transaction retries

On a conflict such as `ABORTED`, the SDK can replay the entire callback with a fresh transaction. Keep external side effects such as charging a payment outside that callback.

`idempotent` defaults to `false`, including for read-only transactions. Set it to `true` only if replaying the whole callback is safe even when the outcome of the previous attempt is unknown. For example, an upsert of fixed values at a stable primary key can be repeated.

### YQL Helpers

```ts
import { sql } from 'drizzle-orm'
import {
  currentUtcTimestamp,
  knnCosineDistance,
  maxOf,
  numericHash,
  randomUuid,
  xxHash,
} from '@ydbjs/drizzle-adapter/sql'
import { vectorIndexView } from '@ydbjs/drizzle-adapter/schema'

await db
  .insert(events)
  .values({
    hash: numericHash(eventId),
    id: eventId,
    traceId: randomUuid(events.id),
    createdAt: currentUtcTimestamp(),
  })
  .execute()

let similar = await db
  .select({
    id: docs.id,
    distance: knnCosineDistance(docs.embedding, sql`$target`),
  })
  .from(docs)
  .view(vectorIndexView(docs, 'docs_emb_idx'))
  .orderBy(sql`distance ASC`)
  .limit(10)
```

`random*` helpers require at least one cache key — without it YDB returns the same value for every row. Pass any column reference or expression that varies per row.

### Migrations

```ts
import { migrate } from '@ydbjs/drizzle-adapter/migrator'

await migrate(db, {
  migrationsFolder: './drizzle',
  migrationLock: {
    key: 'production',
    leaseMs: 10 * 60 * 1000,
    acquireTimeoutMs: 60 * 1000,
  },
  migrationRecovery: {
    mode: 'retry',
    staleRunningAfterMs: 60 * 60 * 1000,
  },
})
```

`migrate()` also accepts an inline `migrations: [...]` array (no folder) for programmatic schemas. DDL builders such as `buildCreateTableSql`, `buildAlterTableSql`, and `buildAddIndexSql` are exported from the same entry for tooling that needs to render statements without running them.

## Type Mapping

| YDB family                                            | JavaScript / TypeScript value |
| ----------------------------------------------------- | ----------------------------- |
| `Bool`                                                | `boolean`                     |
| `Int8`..`Int32`, `Uint8`..`Uint32`, `Float`, `Double` | `number`                      |
| `Int64`, `Uint64`                                     | `bigint`                      |
| `Utf8`, `Uuid`                                        | `string`                      |
| `String`, `Yson`                                      | `Uint8Array`                  |
| `Date`, `Datetime`, `Timestamp` and 64-bit variants   | `Date`                        |
| `Json`, `JsonDocument`                                | typed JSON value              |

Use `bytes()` for binary `String`, `text()` for `Utf8`.

Date and time columns and `currentUtc*` helpers return JavaScript `Date` values, including when the underlying Query client returns Temporal objects. Date-only columns use UTC midnight; timestamps truncate fractional milliseconds toward zero. `interval()` returns microseconds as a `number`, and `interval64()` reads SDK results as a `bigint`. When writing `Interval64` microseconds outside the safe integer range, pass a `bigint`.

## Error Handling

Failures are wrapped in Drizzle's `DrizzleQueryError` with YDB-specific subclasses when the status maps cleanly:

- `YdbUniqueConstraintViolationError`
- `YdbAuthenticationError`
- `YdbCancelledQueryError`
- `YdbTimeoutQueryError`
- `YdbUnavailableQueryError`
- `YdbOverloadedQueryError`
- `YdbRetryableQueryError`

Mapped errors carry non-enumerable `kind`, `retryable`, `statusCode`, and the original YDB diagnostic fields (`code`, `status`, `issues`) when present.

## Limitations

- ESM-only; Node.js `^22.23.5 || ^24.22.3 || >=26.13.1`; no CommonJS build
- Transactions are not nestable through the adapter — use one boundary per unit of work
- `references()` is metadata for Drizzle relations; YDB does not enforce foreign keys
- Unique indexes must be created with `CREATE TABLE`; adding one to an existing table is rejected by the DDL builder
- `replace()` is a full-row replacement by primary key — use `upsert()` or `update()` for partial changes
- `sql.raw()`, inline migration `sql`, `rawTableOption()`, view query text, ACL raw permissions, and transfer `using` text intentionally trust caller-provided YQL

## Development

```sh
npm run build --workspace=@ydbjs/drizzle-adapter
npm run test:unit --workspace=@ydbjs/drizzle-adapter
npm run test:int --workspace=@ydbjs/drizzle-adapter   # requires Docker for ydbplatform/local-ydb
npx --yes -w @ydbjs/drizzle-adapter @arethetypeswrong/cli@0.18.5 --pack --profile esm-only
npm run check:surface --workspace=@ydbjs/drizzle-adapter
```

The root CI workflow runs the same suite against a Docker-backed YDB on every pull request.

## License

This project is licensed under the [Apache 2.0 License](../../LICENSE).

## Links

- [YDB Documentation](https://ydb.tech)
- [Drizzle ORM](https://orm.drizzle.team/)
- [GitHub Repository](https://github.com/ydb-platform/ydb-js-sdk)
- [Issues](https://github.com/ydb-platform/ydb-js-sdk/issues)
