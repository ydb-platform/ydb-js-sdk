# @ydbjs/value

[![value coverage](https://codecov.io/gh/ydb-platform/ydb-js-sdk/branch/v6/graph/badge.svg?component=value)](https://app.codecov.io/gh/ydb-platform/ydb-js-sdk/tree/v6/packages/value)

Create typed YDB parameters and read YDB results in JavaScript and TypeScript.
`Type` describes the schema. `Value` holds data with that schema.
Treat these objects and the protobuf returned by `encode()` as read-only. Reuse an existing Value when the schema and data stay the same.

## Installation

```sh
npm install @ydbjs/value
```

## Create parameters

Use `fromJs` when the type can be inferred from the input:

```ts
import { fromJs } from '@ydbjs/value'

let parameter = fromJs({ id: 42, name: 'Alice' })
let wireType = parameter.type.encode()
let wireValue = parameter.encode()
```

The two encoded objects form the parameter's schema and value. Send them together.
Use explicit constructors when the query requires a particular schema:

```ts
import { Int64, Int32Type } from '@ydbjs/value/primitive'
import { Optional } from '@ydbjs/value/optional'

let id = new Int64(42n)
let absentCount = new Optional(null, new Int32Type())
```

Import the classes from `@ydbjs/value/primitive`, `/optional`, `/list`, `/dict`, `/tuple`, `/struct`, or `/null`.
The package root exports the conversion functions and the `Type` and `Value` interfaces.

### UUIDs

Use `new Uuid(text)` from `@ydbjs/value/primitive` to bind a UUID parameter. `fromJs(text)` infers `Utf8`.
Pass 32 hexadecimal digits in any case, either grouped as `8-4-4-4-12` or without dashes.
The constructor and the `bigIntsFromUuid` helper from `@ydbjs/value/uuid` throw `TypeError` for malformed input, including extra characters and misplaced dashes.

### Explicit container types

Lists require one element type. Dictionaries require one key type and one value type.
The `List` and `Dict` constructors compare nested types, including the names and positions of Struct fields.
They throw a `TypeError` with the index of the first incompatible element or pair.

```ts
import { List } from '@ydbjs/value/list'
import { Int32 } from '@ydbjs/value/primitive'

let numbers = new List(new Int32(1), new Int32(2))
```

`new List()` uses `List<Null>` and `new Dict()` uses `Dict<Null,Null>`.
For structs, `new Struct(fields, structType)` checks the types of declared fields and fills missing Optional fields with absent values.

## Infer types from JavaScript

| JavaScript input                   | Inferred YDB type              | Notes                                                         |
| ---------------------------------- | ------------------------------ | ------------------------------------------------------------- |
| `boolean`                          | Bool                           |                                                               |
| Integer `number`                   | Int32                          | Use an explicit integer type when the required schema differs |
| Non-integer `number`               | Double                         |                                                               |
| `bigint`                           | Int64                          |                                                               |
| `string`                           | Utf8                           |                                                               |
| `Date`                             | Datetime                       | Second precision. Use `Timestamp` explicitly for milliseconds |
| `Uint8Array`                       | String                         | Binary data                                                   |
| `Float32Array` / `Float64Array`    | `List<Float>` / `List<Double>` |                                                               |
| `BigInt64Array` / `BigUint64Array` | `List<Int64>` / `List<Uint64>` |                                                               |
| `null`                             | Null                           | Does not infer an Optional item type                          |
| `Array`                            | List                           | Use a common element type                                     |
| `Set`                              | Tuple                          | Elements may have different types                             |
| `Map`                              | Dict                           | Keys and values are converted recursively                     |
| Plain object                       | Struct                         | Own enumerable fields are converted recursively               |

Use an explicit constructor when a parameter needs a specific YDB type.

`Float32Array`, `BigInt64Array` and `BigUint64Array` are recognized at runtime. The v6 `JSValue` declaration includes `Float64Array` and `Uint8Array`.

```ts
import { fromJs, toJs } from '@ydbjs/value'

let list = fromJs([1, 2, 3])
let tuple = fromJs(new Set([42, 'foo']))
let dict = fromJs(
  new Map([
    ['a', 1],
    ['b', 2],
  ])
)
let struct = fromJs({ id: 123, name: 'Alice' })

toJs(list) // [1, 2, 3]
toJs(tuple) // [42, 'foo']
toJs(dict) // Map { 'a' => 1, 'b' => 2 }
toJs(struct) // { id: 123, name: 'Alice' }
```

### Arrays of records

For an array of plain objects, `fromJs` builds a shared Struct schema from the union of fields and wraps every field in Optional.
Missing fields become absent Optionals:

```ts
import { fromJs, toJs } from '@ydbjs/value'

let rows = fromJs([
  { id: 1, name: 'Alice' },
  { id: 2, age: 30 },
])

toJs(rows)
// [{ age: null, id: 1, name: 'Alice' }, { age: 30, id: 2, name: null }]
```

Each field must have the same type wherever it appears.
For example, `fromJs([{ x: 1 }, { x: null }])` throws a `TypeError` because an explicit `null` has type `Null`.
Omit the field for an absent value or use typed Optionals to express nullable integers.

```ts
import { List } from '@ydbjs/value/list'
import { Optional } from '@ydbjs/value/optional'
import { Int32, Int32Type } from '@ydbjs/value/primitive'
import { Struct } from '@ydbjs/value/struct'

let rows = new List(
  new Struct({ x: new Optional(null, new Int32Type()) }),
  new Struct({ x: new Optional(new Int32(1)) })
)
```

Because inferred record arrays use Optional fields, their schema does not match `NOT NULL` columns.
Construct non-nullable rows explicitly, or reuse a `StructType` with `new Struct(fields, type)`:

```ts
import { List } from '@ydbjs/value/list'
import { Bytes, Text, Uint8 } from '@ydbjs/value/primitive'
import { Struct } from '@ydbjs/value/struct'

let rows = new List(
  new Struct({
    key: new Text('a'),
    partNumber: new Uint8(0),
    data: new Bytes(new Uint8Array([1, 2])),
  })
)
```

## Read results

`fromYdb(wireValue, wireType)` reconstructs a typed Value from a protobuf value and its schema.
It preserves supported List and Dict schemas even when they are empty. In v6 an absent top-level Optional decodes as `Null`. A present Optional containing an absent Optional retains that distinction in its encoded value.

```ts
import { fromYdb, toJs } from '@ydbjs/value'
import { Optional } from '@ydbjs/value/optional'
import { Int32Type } from '@ydbjs/value/primitive'
import { typeToString } from '@ydbjs/value/print'

let input = new Optional(new Optional(null, new Int32Type()))
let result = fromYdb(input.encode(), input.type.encode())

typeToString(result.type) // 'Optional<Optional<Int32>>'
toJs(result) // null
```

`toJs(value)` projects a typed Value into JavaScript data. Different Optional levels can produce the same `null`. Use the typed Value and its schema when presence matters.

| YDB type                                                 | JavaScript result                        |
| -------------------------------------------------------- | ---------------------------------------- |
| Bool                                                     | `boolean`                                |
| Int8, Int16, Int32, Uint8, Uint16, Uint32, Float, Double | `number`                                 |
| Int64, Uint64                                            | `bigint`                                 |
| Utf8, DyNumber, Uuid                                     | `string`                                 |
| String, Yson                                             | `Uint8Array`                             |
| Json, JsonDocument                                       | Value parsed with `JSON.parse`           |
| Date, Datetime, Timestamp                                | JavaScript `Date`                        |
| TzDate, TzDatetime, TzTimestamp                          | `TZDate` in the timezone supplied by YDB |
| Interval                                                 | `number` of microseconds                 |
| Optional                                                 | Inner projection, or `null` when absent  |
| List, Tuple                                              | Array                                    |
| Dict                                                     | `Map`                                    |
| Struct                                                   | Ordinary JavaScript object               |
| Null                                                     | `null`                                   |

Date-only values use UTC midnight. Timestamps lose sub-millisecond precision when projected to a JavaScript `Date`. DyNumber results preserve the original numeric text.

### Variant results

Read Variant values as raw protobuf results. Query parameters with Variant schemas are unsupported, including Variant schemas nested inside supported container types.
Use raw results to inspect the value and its schema, or project the selected alternative and its discriminator explicitly in YQL.

QueryClient exposes raw cells together with their column schemas:

```ts
let result = await client.retrySession((session) => session.execute(queryText, {}, { raw: true }))
let { columns, rows } = result.resultSets[0]!
```

The tagged-SQL API also provides `.raw()` for protobuf cells. Use QueryClient when column types are needed alongside those cells.
Keep the column schema alongside each raw cell. Construct a supported, explicit Value before binding a parameter.

## Development

```sh
npm run build
npm test
```

## License

[Apache 2.0](../../LICENSE)

## Links

- [YDB Documentation](https://ydb.tech)
- [GitHub Repository](https://github.com/ydb-platform/ydb-js-sdk)
- [Issues](https://github.com/ydb-platform/ydb-js-sdk/issues)
