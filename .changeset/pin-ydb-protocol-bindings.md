---
'@ydbjs/api': minor
---

Refresh the generated YDB protocol bindings. Discovery exposes snapshot hashes and pile state, Query exposes affected-row statistics and commit timestamps, and Topic exposes deduplication settings.

Some applications using raw TypeScript message types need source changes. Complete message literals now require new fields, such as `ListEndpointsRequest.snapshotHash`. Use `create(ListEndpointsRequestSchema, { database })` to fill protocol defaults. Exhaustive switches over transaction modes and other expanded oneofs need cases for the new alternatives.

The generator now declares optional fields with an explicit `| undefined`. With `exactOptionalPropertyTypes`, a function accepting an existing message as `{ dataCenterNum?: number }` must also accept `undefined` or narrow the field before passing it on.
