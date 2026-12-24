---
title: Drizzle Adapter — Быстрый старт
---

# Быстрый старт

Этот гайд покрывает установку, настройку подключения, описание схемы, базовые CRUD-операции, транзакции и завершение работы.

## Требования

- Node.js `^22.23.5 || ^24.22.3 || >=26.13.1`.
- `drizzle-orm@^0.45.2`, установленный рядом с адаптером.
- База данных YDB — локальная (`grpc://localhost:2136/local`) или удалённая.

## Установка

```sh
npm install @ydbjs/drizzle-adapter@alpha @ydbjs/core@alpha @ydbjs/query@alpha drizzle-orm@^0.45.2
```

## Подключение

`createDrizzle()` — основная точка входа. `drizzle` — её алиас.

Передайте первым аргументом строку подключения, `Driver` или `QueryClient`. Во втором аргументе можно указать `schema`, `logger` и `casing`.

| Вызов                       | Что закрывает `await db.$client.close()`                         |
| --------------------------- | ---------------------------------------------------------------- |
| `drizzle(connectionString)` | Драйвер и пул сессий                                             |
| `drizzle(driver)`           | Только пул, который создал адаптер                               |
| `drizzle(client)`           | Ничего. Приложение управляет общим `QueryClient` и его драйвером |

Для настройки нового драйвера используйте `drizzle({ connectionString, driverOptions, schema })`.

### Общий пул сессий

Передайте один `QueryClient` в `drizzle()` и `query()`. Для транзакций Drizzle используйте `db.transaction()`.

```ts
import { Driver } from '@ydbjs/core'
import { drizzle } from '@ydbjs/drizzle-adapter'
import { QueryClient, query } from '@ydbjs/query'

using driver = new Driver('grpc://localhost:2136/local')
await using client = new QueryClient(driver)
let db = drizzle(client)
let sql = query(client)
await sql`SELECT 1`
```

Внутри `sql.do()` и `sql.begin()` нельзя начать отдельную операцию Drizzle на том же клиенте. Она могла бы ждать уже занятую сессию или записать данные вне транзакции.

## Описание схемы

Таблицы YDB обязаны иметь первичный ключ. Используйте `ydbTable()` и YDB column builder'ы, экспортируемые адаптером.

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

Объявление схемы не создаёт таблицы в базе данных. Примените миграции перед выполнением запросов ниже; см. [Миграции](/ru/guide/drizzle/migrator).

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

## Транзакции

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

## Проверка соединения

```ts
import { sql } from 'drizzle-orm'

await db.execute(sql`SELECT 1`)
```

## Завершение работы

Закройте ресурсы адаптера при завершении приложения. Пул и драйвер переданного `QueryClient` закрывает владелец.

```ts
await db.$client.close()
```

## Runnable-примеры

Репозиторий SDK включает компактный JavaScript CLI-пример.

```bash
cd examples/drizzle-adapter
npm install
npm start
```

См. [примеры Drizzle Adapter](/ru/guide/drizzle/examples) с соответствующими сниппетами.
