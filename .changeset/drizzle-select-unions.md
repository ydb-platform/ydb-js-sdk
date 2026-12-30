---
'@ydbjs/drizzle': minor
---

Combine flat YDB SELECT projections using `.union()` and `.unionAll()` or the corresponding helpers from `@ydbjs/drizzle/core`. Use matching field keys in the same order and compatible decoders. Ordering and pagination before the union apply to the individual branch. After the union they apply to the combined rows.
