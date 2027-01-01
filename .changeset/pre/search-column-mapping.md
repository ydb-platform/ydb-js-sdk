---
'@ydbjs/search': minor
---

Map logical fields, primary keys and indexes to existing YDB names. Filter JSON metadata by nested member paths and string equality. Use `create({ ifNotExists: true })` for lazy table creation without changing an existing schema.
Use `collection.table` and `collection.where(filter, { alias })` in SQL templates. Search and custom queries share the same predicate compiler.
Use `metadata: { thread_id: id, skillScope: { exists: false } }` to match a JSON string and require a missing member. Use `textEquals` for scalar text comparison and `jsonFilter` for early validation.
Use `prepareUpsert` to validate and snapshot a batch before table setup.
