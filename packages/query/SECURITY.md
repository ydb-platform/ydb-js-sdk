# Query security

Bind application values using the SQL tag or the raw client's named parameters. Keep query text, `unsafe()` fragments and string separators for `join()` under application control. [Query parameters](README.md#parameterized-queries)

## Choosing a table at runtime

Check which tables the caller may access before quoting the selected identifier.

```ts
import { identifier } from '@ydbjs/query'

let allowedTables = new Set(['orders', 'invoices'])

function tableName(name: string) {
  if (!allowedTables.has(name)) throw new Error('Unknown table')
  return identifier(name)
}

await sql`SELECT id FROM ${tableName(requestedTable)} WHERE customer_id = ${customerId}`
```

Apply tenant filters and limits appropriate to the request. The SDK binds their values. The application owns the access policy. [Identifiers and fragments](README.md#identifiers-and-unsafe-fragments)

Report vulnerabilities through the [SDK security policy](../../SECURITY.md#reporting-a-vulnerability).
