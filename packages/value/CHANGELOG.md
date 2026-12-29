# @ydbjs/value

## 7.0.0-alpha.1

### Minor Changes

- [#857](https://github.com/ydb-platform/ydb-js-sdk/pull/857) [`322ad37`](https://github.com/ydb-platform/ydb-js-sdk/commit/322ad379676ae7692be15686b09eaed9900139d5) Thanks [@github-actions](https://github.com/apps/github-actions)! - Preserve primitive type IDs and optional item types in TypeScript so schemas distinguish values such as Uint64 and Int64.
  Heterogeneous tuples infer the union of their element types.

### Patch Changes

- [#754](https://github.com/ydb-platform/ydb-js-sdk/pull/754) [`2244bd8`](https://github.com/ydb-platform/ydb-js-sdk/commit/2244bd869b45d30ce73665dd4f49deb7746a672d) Thanks [@polRk](https://github.com/polRk)! - Align SQLClient.identifier() with the string-only identifier builder. Correct public examples for parameter binding, result sets, transactions and Value conversion.

- [#880](https://github.com/ydb-platform/ydb-js-sdk/pull/880) [`5100ee9`](https://github.com/ydb-platform/ydb-js-sdk/commit/5100ee9758fd3897224777a847bc8b5d42034380) Thanks [@polRk](https://github.com/polRk)! - Reject malformed UUIDs to prevent queries from matching a valid key when the input contains extra characters.
  `new Uuid(text)` and `bigIntsFromUuid(text)` now throw `TypeError` for invalid input, including cases that previously raised a buffer `RangeError`.
  Both still accept 32 hexadecimal digits in any case, with standard `8-4-4-4-12` grouping or without dashes.
- Updated dependencies [[`4df1952`](https://github.com/ydb-platform/ydb-js-sdk/commit/4df1952d7a7bbf054bdd5c55b9835c44a7b43d6f)]:
  - @ydbjs/api@7.0.0-alpha.1

## 7.0.0-alpha.0

### Major Changes

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Return Temporal objects for dates, timestamps and intervals in Value and Query, including nested and streamed results. Remove the temporal mode option. Timestamps preserve YDB microseconds. Raw results and zoned date-only values retain their original representations.

  Use the global Temporal implementation supplied by the runtime or application. On Node.js 22 and 24 start the process with `--harmony-temporal` or initialize an application polyfill. Node.js 26 provides Temporal by default. Drizzle schema columns preserve their declared Date and numeric results. Pass a bigint to Drizzle when writing Interval64 microseconds outside the safe integer range.

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Require patched Node.js releases: ^22.23.5 || ^24.22.3 || >=26.13.1. Node.js 20 and unsupported odd-numbered release lines are no longer supported.

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Replace date-fns/TZDate with exact Temporal inputs and timezone text. The application supplies globalThis.Temporal; the SDK does not install or register a polyfill. Timezone constructors require Temporal for validation, including string inputs. Reject excess precision, non-ISO calendars, calendar durations and ambiguous local times.

  Require TypeScript 7 or later for the standard Temporal declarations included by the published types.

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Remove PostgreSQL Value types and the `@ydbjs/value/pg` entry point. Decoding a PostgreSQL schema now fails explicitly, including inside empty containers and absent Optionals. Query parameters reject PostgreSQL schemas, including custom Values. Query raw mode continues to return the wire values and type descriptors.

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Return null-prototype records from toJs(Struct), including nested Structs and Structs inside containers. Field names are ordinary own properties; use Object.hasOwn instead of inherited object methods.

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`2cdfacc`](https://github.com/ydb-platform/ydb-js-sdk/commit/2cdfacc4bdd7b67a3dc070c9a3a85726f14d2d45) Thanks [@github-actions](https://github.com/apps/github-actions)! - Add Float32Vector, Int8Vector, Uint8Vector, and BitVector values for YDB vector search. Encode numeric arrays directly into compact YDB String parameters, validate packed input, and expose owned typed-array projections. Decode known tagged vector results without constructing per-coordinate Values while preserving ordinary binary String results.

  Infer native Int8Array parameters as List<Int8>; use Int8Vector explicitly for compact binary storage.

### Minor Changes

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Add Decimal and DecimalType with exact string and scaled-bigint construction, binary decoding, native string projection and precision/scale validation.

  Reject invalid unsigned wire words before composing the signed coefficient, so malformed values cannot be truncated into valid decimals.

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Add DyNumber and DyNumberType constructors and preserve exact decimal text in query parameters and native string results.

  Drizzle DyNumber columns preserve exact text returned by the database and by remote executors.

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Add EmptyList and EmptyDict constructors. Preserve their distinct wire schemas during decoding and project them to native arrays and Maps.

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Add Tagged and TaggedType to preserve result tags and typed payloads. Reject Tagged parameter schemas before ExecuteQuery; apply AsTagged in YQL instead.

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Add Void and VoidType with explicit typed results and query parameter support.

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Add TzDate32, TzDatetime64 and TzTimestamp64 with exact timezone text, Temporal inputs and validation across extended YDB ranges. Project zoned datetimes and timestamps to Temporal.ZonedDateTime and keep zoned date-only results as typed Values.

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Add Date32, Datetime64, Timestamp64 and Interval64 constructors with exact units and Temporal inputs. Validate server ranges and project the values to Temporal.PlainDate, Temporal.Instant or Temporal.Duration.

### Patch Changes

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Preserve the presence of outer Optional values when an inner Optional is null. Encode the required nested_value wrapper and unwrap the corresponding level when decoding query results, instead of returning a protobuf object as a native scalar.

  Preserve struct members such as `__proto__` as own data properties, and apply the same own-field rule to single objects and lists of objects.

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Stop generating `DECLARE` statements for tagged SQL. Write explicit declarations for servers or parameter types that require them. Named bindings with `.parameter()` and `.param()` now infer YDB types from native JavaScript values. Pass an SDK Value to select an exact type, or `undefined` to clear a binding. Malformed explicit Values throw when bound. QueryClient.driver exposes its underlying Driver for adapters sharing the client.

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Upgrade protobuf to 2.16.0 to reduce temporary allocations during serialization and parsing.

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Refresh compatible dependency versions and remove unused runtime packages. Include the `ms` types required by the Topic reader's published declarations.

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Allow protobuf 2.x from 2.16.0 so applications can share the same runtime with the SDK. The workspace lockfile uses protobuf 2.17.0. Update telemetry to OpenTelemetry instrumentation 0.302.x and semantic conventions 1.45.x, compatible with the OpenTelemetry 3.x SDK.

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Preserve declared schemas when decoding supported values, including nested Optional presence, typed empty and nullable containers, Struct member order and UUID bits. Reject incompatible schemas and malformed wire values before silently losing data. Apply the same value classification inside arrays as for standalone values.

  Preserve scalar values without an unambiguous native representation as typed SDK Values. Variant results require raw mode.

  Preserve both UUID words when a decoded value is rebound after its source protobuf message is reused.

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Validate primitive JavaScript payload types and scalar ranges in Value construction, including values decoded from protobuf. Reject implicit boolean, numeric, string and byte-array coercions before encoding; preserve valid floating-point special values and UUID words.

  Remove repeated checks from numeric wrappers and native result projection. Keep precision checks before conversions that could lose information.

- Updated dependencies [[`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25)]:
  - @ydbjs/api@7.0.0-alpha.0

## 6.0.9

### Patch Changes

- [#772](https://github.com/ydb-platform/ydb-js-sdk/pull/772) [`75566f4`](https://github.com/ydb-platform/ydb-js-sdk/commit/75566f47aeb24521575d86b20ea365c206db5c09) Thanks [@polRk](https://github.com/polRk)! - Decode existing DyNumber columns to the exact decimal text returned by YDB. Preserve the text when remote Drizzle executors supply an SDK Primitive.

- [#817](https://github.com/ydb-platform/ydb-js-sdk/pull/817) [`3fbb4e7`](https://github.com/ydb-platform/ydb-js-sdk/commit/3fbb4e7143898d19f58a1b2df9aa6c3d685d70eb) Thanks [@polRk](https://github.com/polRk)! - Refresh the v6 runtime dependencies. The SDK keeps its ES2022 compilation target for best-effort Node.js 20.19 compatibility. The affected SDK packages use Protobuf-ES 2.13, nice-grpc 2.2, and patched grpc-js 1.14.7. Telemetry uses the maintained OpenTelemetry SDK 2 line with API 1.9, and the LangChain adapter requires `@langchain/core >=1.1.29 <2` so consumers can install the patched UUID dependency. Value updates its date libraries and removes its unused decimal proposal package.

- [#826](https://github.com/ydb-platform/ydb-js-sdk/pull/826) [`e8f2a8f`](https://github.com/ydb-platform/ydb-js-sdk/commit/e8f2a8fd8b2e0e7bb8333050ff6a19feb6ddb5ea) Thanks [@polRk](https://github.com/polRk)! - Preserve a decoded primitive's value when its source protobuf field is reused before re-encoding. Binary values continue to reference their original byte view.

- [#788](https://github.com/ydb-platform/ydb-js-sdk/pull/788) [`2fa93e1`](https://github.com/ydb-platform/ydb-js-sdk/commit/2fa93e1c744e1fb1073b592daed3efa8de5e3b74) Thanks [@polRk](https://github.com/polRk)! - Preserve list order when binding plain records interleaved with explicit YDB structs.

- [#797](https://github.com/ydb-platform/ydb-js-sdk/pull/797) [`9734afe`](https://github.com/ydb-platform/ydb-js-sdk/commit/9734afe5f3bf2bcd6f3d7cba13f6d2129fa12f32) Thanks [@polRk](https://github.com/polRk)! - Quote struct member names when rendering YQL types so tagged queries can bind records with spaces and punctuation in their field names. Preserve both UUID words if the application reuses the source protobuf message after decoding it.

- [#778](https://github.com/ydb-platform/ydb-js-sdk/pull/778) [`62c26bf`](https://github.com/ydb-platform/ydb-js-sdk/commit/62c26bf4da206d33418df01b0f1ceab60abf5148) Thanks [@polRk](https://github.com/polRk)! - Preserve UUID words, nested optional presence and empty collection schemas when binding YDB values. Infer dates, binary data and explicit values inside lists as for standalone inputs. Decode TzDate, TzDatetime and TzTimestamp as TZDate in the timezone declared by YDB.

- [#768](https://github.com/ydb-platform/ydb-js-sdk/pull/768) [`1635a0a`](https://github.com/ydb-platform/ydb-js-sdk/commit/1635a0a35be8f4a38ef79cc0f770351507c5ae2a) Thanks [@polRk](https://github.com/polRk)! - Encode and decode Interval as integer microseconds using the signed 64-bit field. Reject values outside the YDB Interval range. Preserve the millisecond fraction of TzTimestamp and the Double element type and precision of Float64Array parameters, including empty arrays.
- Updated dependencies [[`8d41ffd`](https://github.com/ydb-platform/ydb-js-sdk/commit/8d41ffd59f33973ff0d45a2b6425a299da906b15), [`f7deca6`](https://github.com/ydb-platform/ydb-js-sdk/commit/f7deca642c6ad1db813cdb19355455b12e9877b4), [`3fbb4e7`](https://github.com/ydb-platform/ydb-js-sdk/commit/3fbb4e7143898d19f58a1b2df9aa6c3d685d70eb)]:
  - @ydbjs/api@6.1.0

## 6.0.8

### Patch Changes

- [#623](https://github.com/ydb-platform/ydb-js-sdk/pull/623) [`f78bc01`](https://github.com/ydb-platform/ydb-js-sdk/commit/f78bc017482c2acb60a28f12c83eebd21569de63) Thanks [@polRk](https://github.com/polRk)! - Bump `@bufbuild/protobuf` from `2.10.1` to `2.12.0`.

- Updated dependencies [[`f78bc01`](https://github.com/ydb-platform/ydb-js-sdk/commit/f78bc017482c2acb60a28f12c83eebd21569de63)]:
  - @ydbjs/api@6.0.7

## 6.0.7

### Patch Changes

- [#594](https://github.com/ydb-platform/ydb-js-sdk/pull/594) [`5f535cf`](https://github.com/ydb-platform/ydb-js-sdk/commit/5f535cf46d1f1350f16076d47b085f10952def0d) Thanks [@polRk](https://github.com/polRk)! - Fix Struct constructor double-wrapping fields declared as Optional

  When a type definition was provided, the constructor wrapped every field in `Optional` regardless of the value's actual type. For fields declared `Optional<T>` with a concrete value already of type `T`, this produced `Optional<Optional<T>>` and caused encoding mismatches against the declared struct type.

  The constructor now only wraps `null` in `Optional` (using the declared item type); values are passed through unchanged. Missing values for non-`Optional` fields now throw instead of silently becoming `Optional(null)`.

## 6.0.6

### Patch Changes

- [`b2bf87d`](https://github.com/ydb-platform/ydb-js-sdk/commit/b2bf87d72ebbd8b7028e2c831f354f2a40f99fa9) Thanks [@polRk](https://github.com/polRk)! - Add extra js native values to parse
  - Float32Array
  - Float64Array
  - BigInt64Array
  - BigUint64Array

## 6.0.5

### Patch Changes

- Reduce npm package size by limiting published files to dist, README.md, and CHANGELOG.md only
- Updated dependencies
  - @ydbjs/api@6.0.5

## 6.0.4

### Patch Changes

- cb0db2f: Update dependencies
- Updated dependencies [cb0db2f]
  - @ydbjs/api@6.0.4

## 6.0.3

### Patch Changes

- @ydbjs/api@6.0.3

## 6.0.2

### Patch Changes

- @ydbjs/api@6.0.2

## 6.0.1

### Patch Changes

- @ydbjs/api@6.0.1
