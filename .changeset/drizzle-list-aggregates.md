---
'@ydbjs/drizzle': minor
---

Use `aggregateList(column)` or `aggregateListDistinct({ id: tags.id, name: tags.name }).filter(isNotNull(tags.id))` from `@ydbjs/drizzle/core`. Lists skip SQL NULLs and preserve member codecs. Objects missing a required column after an outer join are skipped. When projecting only nullable fields, filter on the joined key to exclude unmatched objects. Pass a positive second argument to bound the number of items per group. Order is unspecified.

UNION and UNION ALL reject incompatible result decoders across subqueries and CTEs. Reuse the same mapper function or stateful decoder instance in both branches.
