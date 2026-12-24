# @ydbjs/value

## 6.0.10

### Patch Changes

- [#881](https://github.com/ydb-platform/ydb-js-sdk/pull/881) [`98da301`](https://github.com/ydb-platform/ydb-js-sdk/commit/98da301a3fb90eb6e76034403a7e0a0c618fa193) Thanks [@polRk](https://github.com/polRk)! - Reject incompatible List elements, Dict keys and values, and declared Struct fields before encoding. This prevents positional decoding from assigning values to the wrong fields.

- [#879](https://github.com/ydb-platform/ydb-js-sdk/pull/879) [`994997a`](https://github.com/ydb-platform/ydb-js-sdk/commit/994997aa16c7a817655be9dbc98becfa50171441) Thanks [@polRk](https://github.com/polRk)! - Reject malformed UUIDs to prevent queries from matching a valid key when the input contains extra characters.
  `new Uuid(text)` and `bigIntsFromUuid(text)` now throw `TypeError` for invalid input, including cases that previously raised a buffer `RangeError`.
  Both still accept 32 hexadecimal digits in any case, with standard `8-4-4-4-12` grouping or without dashes.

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
