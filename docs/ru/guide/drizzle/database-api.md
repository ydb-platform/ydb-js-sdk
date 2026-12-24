---
title: Drizzle Adapter — API базы данных
description: Создание клиента, выполнение YQL и транзакции.
---

# API базы данных

Объект базы данных, возвращаемый `createDrizzle()`, является основным интерфейсом взаимодействия. Он объединяет возможности построителей запросов Drizzle с функциональностью YDB.

Runnable-приложение, которое покрывает большинство методов этой страницы, находится в разделе [Примеры Drizzle Adapter](/ru/guide/drizzle/examples).

## Инициализация

Функция `createDrizzle` (алиас `drizzle`) — точка входа для создания экземпляра базы данных.

### Способы конфигурации

- `createDrizzle(options)`: создает экземпляр по строке подключения или существующему клиенту.
- `createDrizzle(callback, config?)`: создает экземпляр поверх кастомного callback-исполнителя (полезно для Remote/Proxy конфигураций).

### Опции

- `connectionString`: строка подключения YDB (например, `grpc://localhost:2136/local`). Адаптер автоматически создает и управляет экземпляром `Driver`.
- В `client` можно передать общий `QueryClient` из `@ydbjs/query` или собственный `YdbExecutor` либо `YdbTransactionalExecutor`.
- `schema`: объект со схемами таблиц и связей для работы Relational Query API (`db.query.*`).
- `logger`: `true` для стандартного логгера, `false` для отключения или кастомный `Logger` Drizzle.
- `casing`: режим преобразования имен Drizzle (`'snake_case'` или `'camelCase'`).

Пример:

```ts
import { createDrizzle } from '@ydbjs/drizzle-adapter'

let db = createDrizzle({
  connectionString: process.env['YDB_CONNECTION_STRING']!,
  logger: true,
})
```

### Управление жизненным циклом

При подключении по строке адаптер владеет драйвером и пулом сессий. `new YdbDriver(driver)` владеет только пулом. Вызовите `db.$client.close?.()`, чтобы освободить ресурсы адаптера. Если вы передали общий `QueryClient`, его закрывает владелец.

```ts
try {
  await db.$client.ready?.()
  // ... логика приложения ...
} finally {
  await db.$client.close?.()
}
```

## Выполнение запросов

Методы для выполнения сырого YQL или объектов-построителей:

| Метод             | Описание                                                |
| :---------------- | :------------------------------------------------------ |
| `.execute(query)` | Выполняет запрос и возвращает типизированный результат. |
| `.all(query)`     | Возвращает все строки в виде массива объектов.          |
| `.get(query)`     | Возвращает первую найденную строку или `undefined`.     |
| `.values(query)`  | Возвращает данные в виде массива массивов значений.     |

Пример:

```ts
import { sql } from 'drizzle-orm'

await db.execute(sql`DELETE FROM users WHERE id = ${1}`)

let rows = await db.all(sql`SELECT * FROM users`)
let first = await db.get(sql`SELECT * FROM users LIMIT 1`)
let values = await db.values<[number, string]>(sql`SELECT id, name FROM users`)

let firstBuilt = await db.get(db.select({ id: users.id, name: users.name }).from(users).limit(1))
```

В SQL-шаблоне Drizzle подставляет вместо `${null}` константу YQL `NULL`. Если вы передаёте готовый SQL и массив параметров с `null`, объявите тип параметра в тексте запроса.

```ts
await db.execute({
  sql: 'DECLARE $p0 AS Null; SELECT $p0 AS value',
  params: [null],
})
```

Если YDB вернула неполный набор строк (`truncated`), нативный адаптер отклоняет запрос. Для чтения больших выборок используйте постраничную навигацию.

## Построители запросов

### Выборка (SELECT)

- `db.select(fields?)`, `db.selectDistinct(fields?)`, `db.selectDistinctOn(on, fields?)`: инициализация построителей SELECT.
- `db.with(...queries)`, `db.$with(alias)`: объявление CTE (Common Table Expressions).

### Мутации

| Метод                   | Операция YQL     | Описание                               |
| :---------------------- | :--------------- | :------------------------------------- |
| `db.insert(table)`      | `INSERT INTO`    | Обычная вставка.                       |
| `db.upsert(table)`      | `UPSERT INTO`    | Вставка или обновление по Primary Key. |
| `db.replace(table)`     | `REPLACE INTO`   | Полная замена строки.                  |
| `db.update(table)`      | `UPDATE`         | Частичное обновление.                  |
| `db.delete(table)`      | `DELETE FROM`    | Удаление строк.                        |
| `db.batchUpdate(table)` | (оптимизировано) | Массовое обновление нескольких строк.  |
| `db.batchDelete(table)` | (оптимизировано) | Массовое удаление нескольких строк.    |

### Утилиты

- `db.$count(source, filters?)`: возвращает awaitable count-выражение для эффективного подсчета строк.

```ts
import { eq } from 'drizzle-orm'

let activeCount = await db.$count(users, eq(users.active, true))

let rows = await db.select({ id: users.id, name: users.name }).from(users).limit(10).execute()
```

## Транзакции

Внутри `db.transaction()` запросы через `tx` и тот же `db` входят в одну транзакцию. При конфликте `ABORTED` SDK может заново выполнить весь callback. Внешние действия, например списание платежа, выносите за пределы callback.

```ts
await db.transaction(
  async (tx) => {
    await tx.insert(users).values({ id: 1, name: 'Alice' }).execute()

    await tx
      .update(stats)
      .set({ count: sql`count + 1` })
      .execute()

    // Ручной откат
    if (someCondition) {
      tx.rollback()
    }
  },
  {
    accessMode: 'read write',
    isolationLevel: 'serializableReadWrite',
  }
)
```

### Опции

- `accessMode`: `'read write'` (по умолчанию) или `'read only'`. Используйте `'read only'` для оптимизации читающих транзакций.
- `isolationLevel`: `'serializableReadWrite'` (рекомендуется для YDB) или `'snapshotReadOnly'`.
- По умолчанию `idempotent` равен `false`, в том числе для читающей транзакции. Укажите `true`, только если весь callback можно безопасно повторить при неизвестном исходе предыдущей попытки.

## Relational Query API

Если при инициализации была передана `schema`, доступен высокоуровневый API для работы со связями через `db.query.*`.

```ts
let user = await db.query.users.findFirst({
  where: (u, { eq }) => {
    return eq(u.id, 1)
  },
  with: {
    posts: {
      columns: {
        id: true,
        title: true,
      },
      limit: 5,
      orderBy: (p, { desc }) => {
        return [desc(p.id)]
      },
    },
    profile: true,
  },
})
```

### Опции

- `columns`: включение или исключение конкретных колонок.
- `where`: логика фильтрации.
- `orderBy`: выражения сортировки.
- `limit`, `offset`: пагинация.
- `with`: вложенная загрузка связей.
- `extras`: дополнительные SQL-выражения.
