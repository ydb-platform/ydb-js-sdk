# @ydbjs/drizzle-adapter

## 1.0.0-alpha.1

### Major Changes

- [#743](https://github.com/ydb-platform/ydb-js-sdk/pull/743) [`795457d`](https://github.com/ydb-platform/ydb-js-sdk/commit/795457d71f4a068bfe4686714724975ce657b47f) Thanks [@polRk](https://github.com/polRk)! - Pass a `Driver`, a `QueryClient` or a connection string directly to `drizzle(source, { schema })`. The existing `drizzle({ connectionString, schema })` form remains available. Use `await db.$client.close()` to drain the pool and close the driver created by the adapter. A supplied driver or query client stays open. Install `@ydbjs/core` and `@ydbjs/query` as peer dependencies to share the same SDK instances.

  Remove the remote callback and custom executor inputs, `YdbDriver.fromCallback()`, and the public `YdbRemoteCallback`, `YdbExecutor` and `YdbTransactionalExecutor` types. Replace `drizzle(new YdbDriver(driver))` with `drizzle(driver)`. Pass a shared `QueryClient` to both `query()` and `drizzle()` to reuse its pool. Reject truncated result sets to avoid reporting incomplete results.

  `YdbDriver.client` now returns the underlying QueryClient and is read-only. Replace assignments of a tagged SQLClient with constructor injection. Use `db.transaction()` for Drizzle transactions previously established through a tagged client's `sql.begin()`. Starting an independent Drizzle operation inside `sql.do()` or `sql.begin()` on the same client is rejected. Standalone statements read current parameter types and values on each attempt.

  Retry the whole Drizzle transaction on eligible statement failures, preserve the terminal Drizzle error, and require an explicit `idempotent: true` to replay after an uncertain outcome, including for read-only transactions. Drizzle renders JavaScript `null` in generated queries as the YQL constant `NULL` and binds the remaining values as named parameters.

### Patch Changes

- [#756](https://github.com/ydb-platform/ydb-js-sdk/pull/756) [`939ff10`](https://github.com/ydb-platform/ydb-js-sdk/commit/939ff10d7a7b99a20ceef64bcc001b9f43b73811) Thanks [@polRk](https://github.com/polRk)! - Correct adapter setup, query execution and prepared-query examples to match the supported Drizzle API.
- Updated dependencies [[`4df1952`](https://github.com/ydb-platform/ydb-js-sdk/commit/4df1952d7a7bbf054bdd5c55b9835c44a7b43d6f), [`39a1b38`](https://github.com/ydb-platform/ydb-js-sdk/commit/39a1b38ed1f940e16183b20300e8e9d3e4472c05), [`2244bd8`](https://github.com/ydb-platform/ydb-js-sdk/commit/2244bd869b45d30ce73665dd4f49deb7746a672d), [`6d1d16a`](https://github.com/ydb-platform/ydb-js-sdk/commit/6d1d16a5fd44b4460b3545768def039799157534), [`48a9ace`](https://github.com/ydb-platform/ydb-js-sdk/commit/48a9ace2eb391bd59cc8357dbb60f6f76bb8f851), [`ad1664e`](https://github.com/ydb-platform/ydb-js-sdk/commit/ad1664e92bc4a4dc5fe8842a5648231494334147), [`4551c96`](https://github.com/ydb-platform/ydb-js-sdk/commit/4551c96db31f524ac35dd8d24eed79f3ddf2f875), [`322ad37`](https://github.com/ydb-platform/ydb-js-sdk/commit/322ad379676ae7692be15686b09eaed9900139d5), [`5100ee9`](https://github.com/ydb-platform/ydb-js-sdk/commit/5100ee9758fd3897224777a847bc8b5d42034380)]:
  - @ydbjs/api@7.0.0-alpha.1
  - @ydbjs/core@7.0.0-alpha.1
  - @ydbjs/query@7.0.0-alpha.1
  - @ydbjs/value@7.0.0-alpha.1

## 1.0.0-alpha.0

### Major Changes

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Return mapped result rows and nested selection groups as objects with a null prototype. Selected fields named `__proto__`, `constructor`, and `toString` remain own properties. Use `Object.hasOwn(row, name)` instead of inherited methods such as `row.hasOwnProperty(name)`; spread a result into `{ ...row }` when an object with `Object.prototype` is required.

  Ignore inherited properties in object-row lookup and nullable-join metadata while retaining positional fallback for absent fields and preserving own `null` and `undefined` values.

### Minor Changes

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Require patched Node.js releases: ^22.23.5 || ^24.22.3 || >=26.13.1. Node.js 20 and unsupported odd-numbered release lines are no longer supported.

### Patch Changes

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Return Temporal objects for dates, timestamps and intervals in Value and Query, including nested and streamed results. Remove the temporal mode option. Timestamps preserve YDB microseconds. Raw results and zoned date-only values retain their original representations.

  Use the global Temporal implementation supplied by the runtime or application. On Node.js 22 and 24 start the process with `--harmony-temporal` or initialize an application polyfill. Node.js 26 provides Temporal by default. Drizzle schema columns preserve their declared Date and numeric results. Pass a bigint to Drizzle when writing Interval64 microseconds outside the safe integer range.

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Infer tagged parameters through fromJs so JSON objects with type-like fields are bound as data. Reject malformed explicit Value bindings before executing the query. Escape backslashes as well as backticks in quoted identifiers.

  Use default YQL string escaping in Drizzle inline values and DDL builders, and in LangChain filter paths. Preserve backslashes before escaping quotes so data cannot terminate generated SQL literals.

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Export the raw QueryClient class from the package root with retrySession(options, callback) and retryTransaction(options, callback) as its execution entry points. Options may be omitted, but the callback is always last. Each callback receives an executor and the current attempt's cancellation signal; execute() and stream() belong to that executor. The root client has no execute(), do(), transaction() or stream() methods. Retry policy belongs to the callback, while statement signal and timeout options can cap individual operations within the callback budget.

  Rename the callable tagged client type to SQLClient and migrate the Drizzle and LangChain integrations. query(driver) and query(client) provide the convenient tagged API, preserving sql.do(), sql.begin(), sql.transaction(), result shapes and repeat-await behavior over the same execution engine and pool.

  Streaming is available only from executors inside SDK-owned retry callbacks. The SDK owns retry boundaries and revokes streams when their callback ends.

  Keep tagged query bindings stable across retries; raw retry callbacks may build new parameters on each attempt, while each statement encodes its inputs before consumption. Revoke executors and unfinished streams when their callback ends, and prevent replay after a confirmed commit. Separate stream cancellation from session loss and preserve caller cancellation reasons. Expose beforeCommit for precommit work while retaining onCommit for transactional Topic compatibility.

  Reject commit-hook registration after preparation starts, and observe all started hooks even when another hook throws synchronously.

  Return object rows with null prototypes from execute(), stream() and the tagged SQL facade, including raw-mode rows. Array-mode rows and raw protobuf cells keep their respective representations.

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Replace date-fns/TZDate with exact Temporal inputs and timezone text. The application supplies globalThis.Temporal; the SDK does not install or register a polyfill. Timezone constructors require Temporal for validation, including string inputs. Reject excess precision, non-ISO calendars, calendar durations and ambiguous local times.

  Require TypeScript 7 or later for the standard Temporal declarations included by the published types.

- [#636](https://github.com/ydb-platform/ydb-js-sdk/pull/636) [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25) Thanks [@github-actions](https://github.com/apps/github-actions)! - Add DyNumber and DyNumberType constructors and preserve exact decimal text in query parameters and native string results.

  Drizzle DyNumber columns preserve exact text returned by the database and by remote executors.

- Updated dependencies [[`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`b766b5c`](https://github.com/ydb-platform/ydb-js-sdk/commit/b766b5c25f4b21800b5ed26fa8282165388cec25), [`2cdfacc`](https://github.com/ydb-platform/ydb-js-sdk/commit/2cdfacc4bdd7b67a3dc070c9a3a85726f14d2d45)]:
  - @ydbjs/api@7.0.0-alpha.0
  - @ydbjs/core@7.0.0-alpha.0
  - @ydbjs/value@7.0.0-alpha.0
  - @ydbjs/query@7.0.0-alpha.0

## 0.1.2

### Patch Changes

- [#816](https://github.com/ydb-platform/ydb-js-sdk/pull/816) [`504216b`](https://github.com/ydb-platform/ydb-js-sdk/commit/504216b92d9773d147ea264f7f846ca5671a7da2) Thanks [@polRk](https://github.com/polRk)! - Preserve the boundaries of composite relation keys when matching parent and child rows, including keys with separators in string fields.

- [#822](https://github.com/ydb-platform/ydb-js-sdk/pull/822) [`b2a2d75`](https://github.com/ydb-platform/ydb-js-sdk/commit/b2a2d755d41dbefdc0c4fb72a2ea89643112ddac) Thanks [@polRk](https://github.com/polRk)! - Preserve exact DyNumber text when a remote executor returns a value created by a separate installation of the SDK.

- [#772](https://github.com/ydb-platform/ydb-js-sdk/pull/772) [`75566f4`](https://github.com/ydb-platform/ydb-js-sdk/commit/75566f47aeb24521575d86b20ea365c206db5c09) Thanks [@polRk](https://github.com/polRk)! - Decode existing DyNumber columns to the exact decimal text returned by YDB. Preserve the text when remote Drizzle executors supply an SDK Primitive.

- [#772](https://github.com/ydb-platform/ydb-js-sdk/pull/772) [`8ddacf1`](https://github.com/ydb-platform/ydb-js-sdk/commit/8ddacf16b9b537597106533bc7b27286fff28a25) Thanks [@polRk](https://github.com/polRk)! - Preserve selected fields that share names with JavaScript object methods while keeping ordinary objects for rows and nested selections. Custom remote row classes retain their inherited data fields.

- [#772](https://github.com/ydb-platform/ydb-js-sdk/pull/772) [`dd3ca44`](https://github.com/ydb-platform/ydb-js-sdk/commit/dd3ca44368d88041dcc1c210f09c6e948842b7d5) Thanks [@polRk](https://github.com/polRk)! - Preserve apostrophes and backslashes in inline YQL string literals and backslashes in identifiers when rendering statements and migrations.

- [#769](https://github.com/ydb-platform/ydb-js-sdk/pull/769) [`c0437a3`](https://github.com/ydb-platform/ydb-js-sdk/commit/c0437a38f653e23f125d8c0f8441fffecf6e8f77) Thanks [@polRk](https://github.com/polRk)! - Preserve a matched outer-join group when a later selected column contains a value, even if its first column is nullable.

- [#769](https://github.com/ydb-platform/ydb-js-sdk/pull/769) [`92307e9`](https://github.com/ydb-platform/ydb-js-sdk/commit/92307e9341f8275cd879fd16cf9539d9cb6d2a12) Thanks [@polRk](https://github.com/polRk)! - Honor an explicit idempotent setting for read-only transaction callbacks.

- [#829](https://github.com/ydb-platform/ydb-js-sdk/pull/829) [`5a18f41`](https://github.com/ydb-platform/ydb-js-sdk/commit/5a18f4192b8660493c069b2f5f83059857d028b8) Thanks [@polRk](https://github.com/polRk)! - Apply Drizzle's `mapWith()` decoder to SQL extras returned by relational `findMany()` and `findFirst()` queries. SQL NULL continues to be returned as null.

- [#787](https://github.com/ydb-platform/ydb-js-sdk/pull/787) [`49e3ccf`](https://github.com/ydb-platform/ydb-js-sdk/commit/49e3ccff3af26ca0ecf71adfb46be7bac2ffb54d) Thanks [@polRk](https://github.com/polRk)! - Return native Date and numeric microseconds when remote executors supply existing YDB Date, Datetime, Timestamp and Interval values to mapped selections.
- Updated dependencies [[`8d41ffd`](https://github.com/ydb-platform/ydb-js-sdk/commit/8d41ffd59f33973ff0d45a2b6425a299da906b15), [`06416c4`](https://github.com/ydb-platform/ydb-js-sdk/commit/06416c4d1f9d54fe4cf739199f1cf4e59dbccad4), [`75566f4`](https://github.com/ydb-platform/ydb-js-sdk/commit/75566f47aeb24521575d86b20ea365c206db5c09), [`f7deca6`](https://github.com/ydb-platform/ydb-js-sdk/commit/f7deca642c6ad1db813cdb19355455b12e9877b4), [`1d46127`](https://github.com/ydb-platform/ydb-js-sdk/commit/1d4612732bef9b689d38f98ee72edefa595b2566), [`2dc3be6`](https://github.com/ydb-platform/ydb-js-sdk/commit/2dc3be68073d08cba5ca64daf46ac7db71bf6c80), [`2d41acd`](https://github.com/ydb-platform/ydb-js-sdk/commit/2d41acda71c2c26c8c41c1d3be569df3953e4a03), [`b05e20d`](https://github.com/ydb-platform/ydb-js-sdk/commit/b05e20deef60c126e76322bdc9067e345b300135), [`3fbb4e7`](https://github.com/ydb-platform/ydb-js-sdk/commit/3fbb4e7143898d19f58a1b2df9aa6c3d685d70eb), [`e8f2a8f`](https://github.com/ydb-platform/ydb-js-sdk/commit/e8f2a8fd8b2e0e7bb8333050ff6a19feb6ddb5ea), [`60ac6db`](https://github.com/ydb-platform/ydb-js-sdk/commit/60ac6db736183abae49e30500a6e9036505820b7), [`9aa00ff`](https://github.com/ydb-platform/ydb-js-sdk/commit/9aa00ff51e248428ce134d9184570fbae3f52565), [`795d98d`](https://github.com/ydb-platform/ydb-js-sdk/commit/795d98d305584857b263f359d0801cd29b5e56c7), [`2fa93e1`](https://github.com/ydb-platform/ydb-js-sdk/commit/2fa93e1c744e1fb1073b592daed3efa8de5e3b74), [`9734afe`](https://github.com/ydb-platform/ydb-js-sdk/commit/9734afe5f3bf2bcd6f3d7cba13f6d2129fa12f32), [`62c26bf`](https://github.com/ydb-platform/ydb-js-sdk/commit/62c26bf4da206d33418df01b0f1ceab60abf5148), [`1635a0a`](https://github.com/ydb-platform/ydb-js-sdk/commit/1635a0a35be8f4a38ef79cc0f770351507c5ae2a)]:
  - @ydbjs/api@6.1.0
  - @ydbjs/core@6.3.2
  - @ydbjs/value@6.0.9
  - @ydbjs/query@6.4.0

## 0.1.1

### Patch Changes

- [#617](https://github.com/ydb-platform/ydb-js-sdk/pull/617) [`3a661c5`](https://github.com/ydb-platform/ydb-js-sdk/commit/3a661c5e1803fb89a604a5332e142990558c7691) Thanks [@polRk](https://github.com/polRk)! - Advertise the adapter in `x-ydb-sdk-build-info`. `YdbDriver` now registers `@ydbjs/drizzle-adapter/<version>` on the underlying `Driver` for both owned and borrowed instances, so server-side telemetry can attribute traffic to the adapter without losing the native SDK identity (which stays first in the header).

- Updated dependencies [[`3a661c5`](https://github.com/ydb-platform/ydb-js-sdk/commit/3a661c5e1803fb89a604a5332e142990558c7691)]:
  - @ydbjs/core@6.3.0

## 0.1.0

### Minor Changes

- [#613](https://github.com/ydb-platform/ydb-js-sdk/pull/613) [`d79777f`](https://github.com/ydb-platform/ydb-js-sdk/commit/d79777fa94da0341582796b677a93bcee0ccf0b2) Thanks [@polRk](https://github.com/polRk)! - Initial release of `@ydbjs/drizzle-adapter` — a YDB adapter for [Drizzle ORM](https://orm.drizzle.team).

  Originally authored by [@scarlettnik](https://github.com/scarlettnik); rebased and polished for the 0.1.0 release.
  - `createDrizzle(...)` / `drizzle(...)` entry points (connection string, existing `Driver`, custom executor, or remote callback)
  - `ydbTable()` schema builder with YDB-specific column types, indexes, primary keys, unique constraints, table options, TTL, column families, partitioning
  - Full query builder surface: `select`, `insert`, `upsert`, `update`, `delete`, returning, joins, CTE, set operators, relational `db.query.*`, `$count`
  - `migrate()` — inline migrations and Drizzle migration folders, with a transactional migration lock (lease + heartbeat) and recovery modes
  - DDL builders for tables, views, topics, async replication, transfers, users, groups, grants, and `ALTER TABLE`
  - YQL helpers: `pragma`, `yqlScript`, KNN distances/similarities, window/grouping helpers, `valuesTable`, etc.
  - Error mapping to typed `YdbQueryExecutionError` subclasses (authentication, cancelled, overloaded, retryable, timeout, unavailable, unique-constraint)
  - `check:surface` script that locks the published runtime/type surface
