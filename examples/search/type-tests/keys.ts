import type { SQLClient, TX } from '@ydbjs/query'
import {
	type InferId,
	type InferInput,
	type InferRow,
	SearchCollection,
	defineCollection,
} from '@ydbjs/search'
import { OptionalType } from '@ydbjs/value/optional'
import { Uint64, Uint64Type, Utf8Type } from '@ydbjs/value/primitive'
import { Float32Vector } from '@ydbjs/value/vector'

declare let sql: SQLClient
declare let tx: TX

let fields = {
	tenant: new Utf8Type(),
	id: new Uint64Type(),
	title: new Utf8Type(),
	author: new OptionalType(new Utf8Type()),
	embedding: { vector: Float32Vector, dimensions: 2 },
}

let table = 'documents'
let definition = defineCollection({
	table,
	fields,
	primaryKey: ['tenant', 'id'],
	columns: { tenant: 'owner', id: 'doc_number' },
	indexes: {
		byTenant: { kind: 'vector', field: 'embedding', prefix: ['tenant'], similarity: 'cosine' },
		global: { kind: 'vector', field: 'embedding', similarity: 'cosine' },
		titles: { kind: 'fulltext', field: 'title', prefix: ['tenant'] },
	},
})

let key: InferId<typeof definition> = { tenant: 'west', id: 8n }

await using docs = new SearchCollection(sql, definition)
let prefix = { tenant: 'west' }
let vector = [1, 0]
let row: InferInput<typeof definition> = {
	...key,
	title: 'Search',
	author: null,
	embedding: vector,
}
let names: readonly ['tenant', 'id'] = docs.primaryKey

let input: InferInput<typeof docs> = row

await docs.upsert([input])

let [stored] = await docs.get([key])
let record: InferRow<typeof definition> = stored!
let storedRow: InferRow<typeof docs> = record
let rowKey: InferId<typeof docs> = docs.keyOf(storedRow)

await docs.get([rowKey])

// @ts-expect-error A composite key cannot omit the tenant.
docs.keyOf({ id: 8n })
// @ts-expect-error The schema infers the numeric ID as bigint.
let wrongKey: InferId<typeof definition> = { tenant: 'west', id: '8' }
void wrongKey

let [summary] = await docs.get([key], { fields: ['title'] })
let number: bigint = summary!.id
let owner: string = summary!.tenant
void [record, number, owner, names]

let records = docs.withTransaction(tx)
let other: InferId<typeof records> = key
await records.patch(other, { title: 'Updated' })
await records.delete([{ tenant: 'east', id: new Uint64(8n) }])

let interval = { tenant: 'west', id: { gte: 8n, lt: 12n } }
let pages = await records.getRange({ filter: interval, fields: ['title'], limit: 4 })
await records.get(pages.map(docs.keyOf))
let [page] = pages
let pageId: bigint = page!.id
let pageOwner: string = page!.tenant
let pageTitle: string = page!.title
void [pageId, pageOwner, pageTitle]

await records.deleteWhere({ filter: interval, maxRows: 4 })
await docs.getRange({ filter: { tenant: 'west' }, limit: 1 })

// @ts-expect-error A range cannot skip the first key column.
await docs.getRange({ filter: { id: { gt: 8n } }, limit: 2 })
// @ts-expect-error Only the last constrained key column accepts bounds.
await docs.getRange({ filter: { tenant: { gte: 'west' }, id: 8n }, limit: 2 })
// @ts-expect-error A range cannot have two lower bounds.
await docs.getRange({ filter: { tenant: 'west', id: { gt: 8n, gte: 9n } }, limit: 2 })
// @ts-expect-error A bound must match its column type.
await docs.getRange({ filter: { tenant: 'west', id: { gt: 8 } }, limit: 2 })
// @ts-expect-error A range cannot be empty.
await docs.getRange({ filter: {}, limit: 2 })
// @ts-expect-error No non-key filters in a primary key range.
await docs.getRange({ filter: { tenant: 'west', title: 'Search' }, limit: 2 })
// @ts-expect-error Lookup does not return unselected fields.
void page!.embedding
// @ts-expect-error A range read needs a row limit.
await docs.getRange({ filter: { tenant: 'west' } })

let { byTenant, titles } = docs.indexes
let kind: 'vector' = byTenant.definition.kind
await byTenant.create()
let [hit] = await byTenant.search({ vector, prefix, fields: ['title'], limit: 1 })
await titles.search({ text: 'search', filter: { id: 8n }, prefix, limit: 5 })
await docs.get([hit!.key])
let title: string = hit!.fields.title
let id: bigint = hit!.key.id
void [kind, title, id]

// @ts-expect-error Search hits expose the complete key.
void hit!.id

// @ts-expect-error Both parts of a composite key are required.
await docs.get([{ id: 8n }])
// @ts-expect-error The ID column alone is not the primary key.
await docs.delete([8n])
// @ts-expect-error The key is immutable even in a patch with mutable fields.
await records.patch(key, { tenant: 'east', title: 'Moved' })
// @ts-expect-error Unknown components are not part of this key.
await docs.get([{ ...key, extra: true }])
// @ts-expect-error A lookup only includes projected columns and the primary key.
void summary!.embedding
// @ts-expect-error Column was not requested.
void hit!.fields.author
// @ts-expect-error Key columns are already available on hit.key.
void hit!.fields.tenant
// @ts-expect-error Vector index requires a query vector.
await byTenant.search({ text: 'query', prefix, limit: 1 })
// @ts-expect-error Bound index requires its declared prefix.
await byTenant.search({ vector, limit: 1 })
// @ts-expect-error A handle cannot select a different index.
await byTenant.search({ vector, prefix, index: 'global', limit: 1 })
// @ts-expect-error Text index requires a text query.
await titles.search({ vector, prefix, limit: 1 })
// @ts-expect-error No such index.
await docs.indexes.unknown.create()
// @ts-expect-error Key columns must exist.
void new SearchCollection(sql, { table, fields, primaryKey: ['missing'] })
// @ts-expect-error Key columns cannot repeat.
void new SearchCollection(sql, { table, fields, primaryKey: ['id', 'id'] })
// @ts-expect-error Nullable fields cannot be key columns.
void new SearchCollection(sql, { table, fields, primaryKey: ['author'] })
// @ts-expect-error Vectors cannot be key columns.
void new SearchCollection(sql, { table, fields, primaryKey: ['embedding'] })
// @ts-expect-error A primary key needs at least one column.
void new SearchCollection(sql, { table, fields, primaryKey: [] })
// @ts-expect-error A top-level id is not a key declaration.
void new SearchCollection(sql, { table, fields, id: new Utf8Type() })
// @ts-expect-error The primary key is declared only by primaryKey.
void new SearchCollection(sql, { table, fields, id: new Utf8Type(), primaryKey: ['tenant'] })

await using items = new SearchCollection(sql, {
	table: 'items',
	fields: { sku: new Utf8Type(), title: new Utf8Type() },
	primaryKey: ['sku'],
})
let sku: InferId<typeof items> = 'a'
let itemsBySku = await items.get([sku])
let skus: string[] = itemsBySku.map(items.keyOf)
await items.delete(skus)
// @ts-expect-error Single-column lookups use scalar values.
await items.get([{ sku }])
