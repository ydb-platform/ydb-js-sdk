---
'@ydbjs/drizzle': minor
---

Sort relational queries by fields of a related record or by `count`, `min`, `max`, `avg` or `first` over related records. Ordering runs before pagination, including within child collections. YDB sorts nulls first in ascending order. The `first` aggregate picks an arbitrary related row. Use deterministic aggregates and a unique tie breaker for repeatable pages.
