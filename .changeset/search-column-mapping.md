---
'@ydbjs/search': minor
---

Map logical fields, primary keys and indexes to existing YDB names. Filter JSON metadata by nested member paths and string equality. Use `create({ ifNotExists: true })` for lazy table creation without changing an existing schema.
Use `jsonEquals` to validate a JSON path up front and `prepareUpsert` to check and snapshot a batch before table setup.
Support strict JSON string and member existence filters for integrations that require typed comparisons.
