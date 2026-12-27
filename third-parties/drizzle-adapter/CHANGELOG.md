# @ydbjs/drizzle-adapter

## 0.1.3

### Patch Changes

- [#877](https://github.com/ydb-platform/ydb-js-sdk/pull/877) [`70dec01`](https://github.com/ydb-platform/ydb-js-sdk/commit/70dec01ab08e568c829cd7c906ce5c8459d82715) Thanks [@polRk](https://github.com/polRk)! - Correct public examples for retry budgets, session ownership, logger and error imports, and Drizzle prepared queries.
- Updated dependencies [[`b0198b5`](https://github.com/ydb-platform/ydb-js-sdk/commit/b0198b5915c9392668502834791ad474b7ec2b35), [`b01e25b`](https://github.com/ydb-platform/ydb-js-sdk/commit/b01e25b20bb88c0e83e2b4e7326fbde729d2098c), [`e7a175d`](https://github.com/ydb-platform/ydb-js-sdk/commit/e7a175d72c215a59dceabfb01f30dbee859b4d36), [`70dec01`](https://github.com/ydb-platform/ydb-js-sdk/commit/70dec01ab08e568c829cd7c906ce5c8459d82715), [`98da301`](https://github.com/ydb-platform/ydb-js-sdk/commit/98da301a3fb90eb6e76034403a7e0a0c618fa193), [`994997a`](https://github.com/ydb-platform/ydb-js-sdk/commit/994997aa16c7a817655be9dbc98becfa50171441)]:
  - @ydbjs/query@6.4.1
  - @ydbjs/core@6.3.3
  - @ydbjs/value@6.0.10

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
