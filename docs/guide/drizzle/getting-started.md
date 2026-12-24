---
title: Drizzle Adapter — Getting Started
---

# Getting Started

This guide covers installation, connection setup, schema declaration, basic CRUD, transactions, and shutdown.

## Requirements

- Node.js `^22.23.5 || ^24.22.3 || >=26.13.1`.
- `drizzle-orm@^0.45.2` installed next to the adapter.
- A YDB database, either local (`grpc://localhost:2136/local`) or remote.

## Install

```sh
npm install @ydbjs/drizzle-adapter@alpha drizzle-orm@^0.45.2
```

## Connect

`createDrizzle()` is the main entry point. `drizzle` is an alias.

### Connection String

Use this when the adapter should create and own the SDK driver.

```ts
import { createDrizzle } from '@ydbjs/drizzle-adapter'

let db = createDrizzle({
  connectionString: process.env['YDB_CONNECTION_STRING']!,
})
```

### Existing SDK Driver

If your application already owns a `Driver` from `@ydbjs/core`, wrap it with `YdbDriver`.

```ts
import { Driver } from '@ydbjs/core'
import { YdbDriver, createDrizzle } from '@ydbjs/drizzle-adapter'

let driver = new Driver('grpc://localhost:2136/local')
let db = createDrizzle({
  client: new YdbDriver(driver),
})
```

### Shared QueryClient

If the application already owns a `QueryClient`, pass it to `createDrizzle(client, { schema })` to share its pool and decoding options.

### Callback Executor

Use callback mode for tests, RPC proxies, serverless environments, or any transport that is not direct gRPC to YDB.

```ts
import { createDrizzle } from '@ydbjs/drizzle-adapter'

let db = createDrizzle(async (sql, params, method, options) => {
  let rows = await myTransport.execute({
    sql,
    params,
    arrayMode: options?.arrayMode === true,
  })

  return {
    rows,
    rowCount: rows.length,
    command: method,
    meta: {
      arrayMode: options?.arrayMode === true,
      typings: options?.typings,
    },
  }
})
```

## Define a Schema

YDB tables must have a primary key. Use `ydbTable()` and YDB column builders exported by the adapter.

```ts
import { integer, text, timestamp, ydbTable } from '@ydbjs/drizzle-adapter/schema'

export let users = ydbTable('users', {
  id: integer('id').primaryKey(),
  email: text('email').notNull().unique(),
  name: text('name'),
  createdAt: timestamp('created_at')
    .notNull()
    .$defaultFn(() => {
      return new Date()
    }),
})
```

## CRUD

Schema declarations do not create database tables. Apply migrations before running the queries below; see [Migrations](/guide/drizzle/migrator).

```ts
import { and, eq, like } from 'drizzle-orm'

await db.insert(users).values({ id: 1, email: 'alice@example.com', name: 'Alice' }).execute()

await db
  .insert(users)
  .values([
    { id: 2, email: 'bob@example.com', name: 'Bob' },
    { id: 3, email: 'charlie@example.com', name: 'Charlie' },
  ])
  .execute()

await db
  .insert(users)
  .values({ id: 1, email: 'alice_new@example.com', name: 'Alice Updated' })
  .onDuplicateKeyUpdate({ set: { name: 'Alice Updated' } })
  .execute()

let filteredUsers = await db
  .select({
    userId: users.id,
    userName: users.name,
  })
  .from(users)
  .where(and(eq(users.id, 1), like(users.email, '%@example.com')))
  .execute()

await db.update(users).set({ name: 'Alice Cooper' }).where(eq(users.id, 1)).execute()
await db.delete(users).where(eq(users.id, 1)).execute()
```

## Transactions

```ts
import { TransactionRollbackError } from 'drizzle-orm/errors'

try {
  await db.transaction(
    async (tx) => {
      await tx.insert(users).values({ id: 4, email: 'delta@example.com' }).execute()

      let user = await tx.select().from(users).where(eq(users.id, 4)).execute()

      if (user.length === 0) {
        tx.rollback()
      }
    },
    {
      accessMode: 'read write',
      isolationLevel: 'serializableReadWrite',
    }
  )
} catch (error) {
  if (error instanceof TransactionRollbackError) {
    console.log('transaction was rolled back')
  } else {
    throw error
  }
}
```

## Smoke Test

```ts
import { sql } from 'drizzle-orm'

await db.execute(sql`SELECT 1`)
```

## Shutdown

Release adapter-owned resources on application shutdown. The owner of a shared `QueryClient` closes its pool and driver.

```ts
db.$client.close?.()
```

## Runnable Examples

The SDK repository includes a compact JavaScript CLI example.

```bash
cd examples/drizzle-adapter
npm install
npm start
```

See [Drizzle Adapter Examples](/guide/drizzle/examples) for the matching code snippets.
