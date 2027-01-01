---
'@ydbjs/drizzle': minor
---

Load many-to-many relations declared with `.through()` in a single YDB query. Ordering, limits and offsets apply separately to each parent, including for composite keys. Repeated links produce repeated results. Filters declared on reverse relations apply to the correct side.
