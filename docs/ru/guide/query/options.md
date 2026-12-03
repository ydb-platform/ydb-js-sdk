---
title: Query — опции и API
---

# Опции и API `@ydbjs/query`

Ниже — полный обзор API клиента запросов и чейнируемых опций.

## Клиент и базовый синтаксис

```ts
import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'

let driver = new Driver(process.env.YDB_CONNECTION_STRING!)
await driver.ready()

let sql = query(driver)
let rows = await sql`SELECT 1 AS one`
```

### Результаты в формате Temporal

Обычные и потоковые запросы возвращают объекты Temporal для дат, меток времени и интервалов, в том числе внутри контейнеров. Например, YDB Timestamp превращается в `Temporal.Instant` с точностью до микросекунды. В режиме raw возвращаются исходные protobuf-ячейки. `TzDate` и `TzDate32` остаются значениями SDK, которые сохраняют дату и зону.

На Node.js 22 и 24 запускайте приложение командой `node --harmony-temporal app.js`. На Node.js 26 и поддерживаемых версиях Bun флаг не нужен. Приложение также может подключить собственный полифил до чтения временных значений. [Настройка и соответствие типов](https://github.com/ydb-platform/ydb-js-sdk/tree/main/packages/value#temporal-setup).

### Наборы результатов

`session.execute()` возвращает объект `QueryResult<T>` с полями `resultSets`, `stats` и `metadata`.
В каждом наборе доступны `rows`, `columns` и `truncated`; пустые наборы сохраняют свою позицию и схему колонок.
Tagged SQL возвращает массив массивов строк; статистика и метаданные доступны через методы и события объекта запроса.
Параметр типа — кортеж типов строк, по одному на каждый набор результатов; соответствие серверной схеме во время выполнения не проверяется.
Для потока по-прежнему указывается тип одной строки: `session.stream<Row>()` выдаёт части с `rows`, `columns`, `truncated` и `resultSetIndex` внутри callback ретраера.

```ts
import { QueryClient } from '@ydbjs/query'

type UserRow = { id: bigint }
type CountRow = { count: bigint }

let [users, counts] = await sql<[UserRow, CountRow]>`
  SELECT id FROM users;
  SELECT COUNT(*) AS count FROM users;
`

console.log(users[0]?.id, counts[0]?.count)

await using client = new QueryClient(driver)

let result = await client.retrySession((session) =>
  session.execute<[UserRow, CountRow]>('SELECT id FROM users; SELECT COUNT(*) AS count FROM users;')
)

console.log(result.resultSets[0].rows[0]?.id, result.resultSets[1].rows[0]?.count)
console.log(
  result.resultSets[0].columns,
  result.resultSets[0].truncated,
  result.stats,
  result.metadata
)
```

## Чейнируемые опции запроса

- `idempotent(flag?: boolean)` — помечает одиночный вызов как идемпотентный, что включает повторные попытки для кодов ошибок с «условной повторяемостью».
  - Внимание: игнорируется внутри `sql.begin`/`sql.transaction`.

- `isolation(mode, settings?)` — задаёт изоляцию для одиночного вызова.
  - Доступные режимы: `'implicit' | 'serializableReadWrite' | 'snapshotReadOnly' | 'onlineReadOnly' | 'staleReadOnly'`.
  - Внутри активной транзакции изоляция задаётся только на уровне `sql.begin({ isolation })` / `sql.transaction(...)`. Применять `.isolation(...)` к `tx\`...\`` нельзя — она не действует для отдельного запроса.

- `timeout(ms: number)` — общий таймаут выполнения одиночного запроса; учитывается при формировании AbortSignal.

- `withStats(mode)` и `stats()` — включает сбор статистики (QueryStats) и позволяет получить её после await:
  - mode: StatsMode.<...> из `@ydbjs/api/query` (например, StatsMode.FULL).

- `values()` и `raw()` — форматы результата:
  - По умолчанию: каждый набор содержит объекты `{ columnName: value }`.
  - `values()`: каждый набор содержит строки в виде массивов значений в порядке колонок.
  - `raw()`: вернуть protobuf-значения `Ydb.Value` без конвертации в JS. Их типы доступны в результате `QueryClient` через `result.resultSets[0].columns`.

- `syntax(mode)` — синтаксис текста (по умолчанию `YQL_V1`).

- `pool(poolId)` — назначение пула (если сконфигурирован на стороне YDB Query сервисов).

- `parameter(name, value)` / `param(name, value)` — привязать JS-значение или явный YDB Value по имени. Передайте `undefined`, чтобы удалить привязку.

- `signal(abortSignal)` — подмешать внешний AbortSignal.

- `execute()` — запустить выполнение «извне» и получить тот же `Query<T>` (удобно для fire‑and‑forget с событиями).

- `cancel()` — отменить выполнение. Эквивалентно `controller.abort()` для внутреннего AbortController.

## События запроса

На экземпляре `Query<T>` доступны события (через `on(event, listener)`):

- `retry` — срабатывает при повторе; полезно для логирования.
- `stats` — статистика выполнения, если включена `withStats()`.
- `done` — завершение с результатом.
- `error` — ошибка выполнения.
- `cancel` — отмена исполнения пользователем.
- `metadata` — gRPC трейлеры (например, server hints/headers).

```ts
const q = sql`SELECT * FROM users`.withStats(StatsMode.FULL)
q.on('retry', (ctx) => console.log('retry', ctx.attempt, ctx.error))
q.on('stats', (s) => console.log('cpu', s.queryPhaseStats?.cpuTimeUs))
await q
```

## Параметры и типы

Интерполяции `${...}` всегда параметризуются и автоматически конвертируются через `@ydbjs/value`.

- Именованные параметры:

```ts
await sql`SELECT $id AS id`.parameter('id', 42)
```

- Комплексные типы (массивы, структуры) и табличные параметры через `AS_TABLE(${arrayOfObjects})`.

- Динамические идентификаторы и «небезопасные» фрагменты:
  - `sql.identifier(name)` — экранирует имя таблицы/колонки.
  - `sql.unsafe(text)` — для доверенных миграций/сервисных запросов; не передавайте туда пользовательские данные.

## Ошибки и повторные попытки

Запрос выбрасывает `YDBError` (или другие ошибки) при неуспехе. Повторные попытки управляются флагом `idempotent()` и кодами ошибок.

- Коды `ABORTED/OVERLOADED/UNAVAILABLE/BAD_SESSION/SESSION_BUSY` — повторяются всегда.
- Коды `SESSION_EXPIRED/UNDETERMINED/TIMEOUT` — повторяются только при `idempotent(true)`.

```ts
try {
  await sql`SELECT * FROM heavy_table`.idempotent(true).timeout(5000)
} catch (e) {
  // e instanceof YDBError
}
```
