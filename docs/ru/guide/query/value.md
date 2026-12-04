---
title: Query — типы и @ydbjs/value
---

# Работа с типами YDB и пакетом @ydbjs/value

@ydbjs/value отвечает за типобезопасную конвертацию значений между JS и YDB:

- fromJs(js) — конвертирует JS‑значение в типизированное YDB‑значение (инференс типа).
- toJs(ydb) — преобразует YDB‑значение обратно в нативный JS.
- Экспортирует классы типов и значений: Struct, List, Tuple, Dict, Optional, Null, примитивы и др.

## Быстрый старт

```ts
import { fromJs } from '@ydbjs/value'
await sql`INSERT INTO users SELECT * FROM AS_TABLE(${[{ id: 1, name: 'Alice' }]})`

// Явная обёртка (обычно не требуется):
await sql`SELECT * FROM users WHERE meta = ${fromJs({ enabled: true })}`
```

Интерполяции в sql`...` автоматически вызывают fromJs, поэтому явное использование нужно редко — в основном для контроля типа.

## Optional (nullable)

`Optional<T>` хранит значение типа `T` или обозначает его отсутствие. Передайте тип элемента при создании пустого `Optional`.

```ts
import { Optional } from '@ydbjs/value/optional'
import { TextType } from '@ydbjs/value/primitive'

let middleName = new Optional(null, new TextType())
await sql`SELECT ${middleName} AS middle_name`
```

При генерации табличных параметров из массива объектов отсутствующие поля автоматически становятся Optional в результирующем Struct.

## Контейнерные типы

- Optional — обёртка для nullable‑значения с явным типом элемента.
- List — список элементов одного типа.
- Tuple — позиционный кортеж фиксированной длины.
- Dict — словарь ключ→значение с типами для ключа и значения.

Типы и значения задаются через классы `Optional`, `List`, `Tuple`, `Dict` и соответствующие `*Type`. В большинстве случаев тип выводится автоматически через `fromJs`.

```ts
// List<Struct>
await sql`INSERT INTO events SELECT * FROM AS_TABLE(${[
  { id: 1, payload: { ok: true } },
  { id: 2, payload: { ok: false } },
]})`

// Tuple, Dict — создаются через fromJs при необходимости
```

Явное построение типов (когда нужен точный контроль):

```ts
import { List } from '@ydbjs/value/list'
import { Optional, OptionalType } from '@ydbjs/value/optional'
import { Int32, Int32Type, Text, TextType } from '@ydbjs/value/primitive'
import { Struct, StructType } from '@ydbjs/value/struct'

let userType = new StructType(['id', 'name'], [new Int32Type(), new OptionalType(new TextType())])
let users = new List(
  new Struct({ id: new Int32(1) }, userType),
  new Struct({ id: new Int32(2), name: new Optional(new Text('Bob')) }, userType)
)

await sql`SELECT * FROM AS_TABLE(${users}) ORDER BY id`
```

## Примитивы и специальные типы

```ts
import { Uint64, Timestamp, Json } from '@ydbjs/value/primitive'

await sql`INSERT INTO t(id, ts, meta) VALUES (${new Uint64(1n)}, ${new Timestamp(new Date())}, ${new Json('{"foo":1}')})`
```

Обычно достаточно нативных JS типов (number, string, boolean, Date) и fromJs — он корректно выведет типы. Специальные классы пригодятся для явного контроля формата/диапазона.

Значения `Variant`, в том числе внутри контейнеров, читаются в режиме `raw`. Передайте `{ raw: true }` в `session.execute(text, parameters, options)` или вызовите `.raw()` у запроса, созданного тегом `sql`. Ячейка содержит protobuf-сообщение `Ydb.Value`, а тип колонки доступен в `result.resultSets[0].columns`.

## fromJs и toJs

```ts
import { fromJs, toJs } from '@ydbjs/value'

const ydbVal = fromJs({ a: 1, b: [true, false] })
console.log(toJs(ydbVal)) // { a: 1, b: [true, false] }
```

## Результаты в формате Temporal

Обычные и потоковые запросы возвращают объекты Temporal для дат, меток времени и интервалов, в том числе внутри контейнеров. Например, YDB Timestamp превращается в `Temporal.Instant` с точностью до микросекунды. В режиме raw возвращаются исходные protobuf-ячейки. `TzDate` и `TzDate32` остаются значениями SDK, которые сохраняют дату и зону.

На Node.js 22 и 24 запускайте приложение командой `node --harmony-temporal app.js`. На Node.js 26 и поддерживаемых версиях Bun флаг не нужен. Приложение также может подключить собственный полифил до чтения временных значений. [Настройка и соответствие типов](https://github.com/ydb-platform/ydb-js-sdk/tree/main/packages/value#temporal-setup).

## Тип колонки в результате запроса

```ts
import { toJsonString } from '@bufbuild/protobuf'
import { TypeSchema } from '@ydbjs/api/value'
import { QueryClient } from '@ydbjs/query'

await using client = new QueryClient(driver)
let result = await client.retrySession((session) => session.execute('SELECT 1 AS a'))
console.log(toJsonString(TypeSchema, result.resultSets[0]!.columns[0]!.type!))
```

## Рекомендации

- Для параметров используйте нативные JS значения — SDK сам обернёт их в YDB Value.
- Для сложных структур передавайте plain объекты/массивы — fromJs построит тип автоматически.
- Для nullable полей достаточно null; явный Optional используйте при жёстком контроле типа.
- Избегайте смешения гетерогенных типов в одном массиве, кроме ожидаемого кейса объединения структур (поля станут Optional).
