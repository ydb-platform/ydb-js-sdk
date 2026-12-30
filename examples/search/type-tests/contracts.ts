import type { Fragment, SQLClient, TX } from '@ydbjs/query'
import {
	type Definition,
	DocumentStore,
	type InferId,
	type InferInput,
	type InferRow,
	SearchCollection,
	jsonFilter,
} from '@ydbjs/search'
import { OptionalType } from '@ydbjs/value/optional'
import { BoolType, JsonType, Uint32Type, Uint64Type, Utf8Type } from '@ydbjs/value/primitive'
import { Float32Vector, Int8Vector } from '@ydbjs/value/vector'

declare let sql: SQLClient
declare let tx: TX
declare let signal: AbortSignal

await using documents = new DocumentStore(sql, { table: 'documents' })
await documents.add({ id: 'guide', text: 'Sessions' })
await documents.search({ text: 'sessions', limit: 5 })
await documents.validate(signal)
await documents.add({ id: 'guide', text: 'Sessions', createOnly: true })
await documents.add({ id: 'guide', text: 'Sessions', expectedVersion: 'first' })

// @ts-expect-error The two write conditions are mutually exclusive.
await documents.add({ id: 'guide', text: 'Sessions', createOnly: true, expectedVersion: 'first' })
// @ts-expect-error Undefined must never turn a conditional edit into an unconditional write.
await documents.add({ id: 'guide', text: 'Sessions', expectedVersion: undefined })

// @ts-expect-error No vector model is configured.
await documents.validate({ mode: 'ann' }, signal)
// @ts-expect-error Text-only stores cannot embed a query.
await documents.search({ text: 'sessions', mode: 'hybrid', limit: 5 })
// @ts-expect-error A text-only store has no semantic index.
await documents.createVectorIndex()

// @ts-expect-error Chunk boundaries have exactly one source.
await documents.add({ id: 'guide', text: 'Sessions', chunks: ['Sessions'] })

await using semanticStore = new DocumentStore(sql, {
	table: 'passages',
	embedding: {
		model: 'example',
		dimensions: 2,
		embed: async (texts) => {
			return texts.map(() => {
				return [1, 0]
			})
		},
	},
})

await semanticStore.validate({ mode: 'knn' }, signal)
await semanticStore.createVectorIndex()
await semanticStore.validate({ mode: 'hybrid' }, signal)
await semanticStore.search({ mode: 'hybrid', text: 'sessions', limit: 5 })

let manual = {
	table: 'manuals',
	primaryKey: ['id'] as const,
	fields: { id: new Uint64Type(), title: new Utf8Type(), year: new Uint32Type() },
}

type NamedIndex = { titles: { kind: 'fulltext'; field: 'title' } }

// @ts-expect-error An index promised by the type must be declared at runtime.
let missing: Definition<typeof manual.primaryKey, typeof manual.fields, NamedIndex> = manual
void missing

let manuals = new SearchCollection(sql, manual)
await manuals.upsert([{ id: 1n, title: 'Recovery', year: 2025 }])

// @ts-expect-error A collection without indexes cannot select an undeclared one.
await manuals.createIndex('byTitle')

void new SearchCollection(sql, {
	...manual,
	indexes: {
		// @ts-expect-error Full-text indexes require a text column.
		byYear: { kind: 'fulltext', field: 'year', ranking: 'bm25' },
	},
})

void new SearchCollection(sql, {
	...manual,
	indexes: {
		// @ts-expect-error A text column cannot be used as a vector.
		byTitle: { kind: 'vector', field: 'title', distance: 'cosine' },
	},
})

let articles = new SearchCollection(sql, {
	table: 'articles',
	primaryKey: ['id'],
	fields: {
		id: new Uint64Type(),
		title: new Utf8Type(),
		language: new Utf8Type(),
		year: new Uint32Type(),
		published: new BoolType(),
		author: new OptionalType(new Utf8Type()),
		metadata: new JsonType(),
		embedding: { vector: Float32Vector, dimensions: 3 },
	},

	indexes: {
		lexical: { kind: 'fulltext', field: 'title', prefix: ['language'], ranking: 'bm25' },
		semantic: {
			kind: 'vector',
			field: 'embedding',
			prefix: ['language'],
			similarity: 'cosine',
		},
		global: { kind: 'vector', field: 'embedding', distance: 'euclidean' },
	},
})

let vector = new Float32Array([1, 0, 0])
let row = {
	id: 42n,
	title: 'Reliable backups',
	language: 'en',
	year: 2025,
	published: true,
	author: null,
	metadata: { tags: ['backup', 'recovery'] },
	embedding: vector,
}

// The return type must be nameable from an adapter's generated declarations.
export function bindArticles(collection: typeof articles, transaction: TX) {
	return collection.withTransaction(transaction)
}

let key: InferId<typeof articles> = row.id
let input: InferInput<typeof articles> = row
declare let stored: InferRow<typeof articles>
let packed: Float32Array = stored.embedding
let dimensions: number = articles.definition.fields.embedding.dimensions
let field: 'title' = articles.definition.indexes.lexical.field
void [input, key, packed, dimensions, field]

// @ts-expect-error Wrong key type in external integrations.
let wrong: InferId<typeof articles> = '42'
void wrong

// @ts-expect-error A collection declaration is read-only.
articles.definition.fields.embedding.dimensions = 3
// @ts-expect-error Only declared indexes can be checked.
await articles.validate({ indexes: ['missing'] }, signal)

await articles.validate({ indexes: ['lexical'] }, signal)
await articles.createIndex('semantic', signal)
await articles.upsert([row], signal)
await articles.withTransaction(tx).delete([42n])

let filter = {
	language: 'ru',
	metadata: jsonFilter({
		thread_id: 'thread-42',
		skillScope: { exists: false },
		'tenant.id': { textEquals: '1' },
	}),
}

let condition: Fragment = articles.where(filter, { alias: 'd' })
await sql`SELECT d.id AS id FROM ${articles.table} AS d WHERE ${condition}`
await tx`SELECT id FROM ${articles.table} WHERE ${articles.where(filter)}`
await articles.count({ filter }, signal)

// @ts-expect-error Only declared fields can be used in a predicate.
articles.where({ missing: 'value' })
// @ts-expect-error Predicates use the declared primary key type.
articles.where({ id: '42' })
// @ts-expect-error Vector fields cannot be compared in a predicate.
articles.where({ embedding: vector })
// @ts-expect-error A plain JSON comparison expects a string.
articles.where({ metadata: { thread_id: 42 } })
// @ts-expect-error A JSON member cannot have two operators.
articles.where({ metadata: { source: { exists: true, textEquals: 'docs' } } })
// @ts-expect-error Search methods take filters, not SQL fragments.
await articles.count({ filter: condition }, signal)

let [summary] = await articles.get([42n], { fields: ['title', 'author'] }, signal)

if (summary) {
	let value: string = summary.title
	void value

	// @ts-expect-error Lookup did not load the vector.
	void summary.embedding
}

let scoped = articles.withTransaction(tx)
let total: bigint = await scoped.count({ filter: { year: { gte: 2024 } } }, signal)
void total

await scoped.patch(42n, { author: null }, signal)
await scoped.replaceWhere({ filter: { language: 'en' }, records: [row], maxRows: 20 }, signal)
await scoped.deleteWhere({ filter: { id: { in: [42n] } }, maxRows: 1 }, signal)

// @ts-expect-error No empty patches.
await articles.patch(42n, {})
// @ts-expect-error Cannot patch a primary key.
await articles.patch(42n, { id: 44n, year: 2026 })

// @ts-expect-error Projection must name an existing column.
await articles.get([42n], { fields: ['missing'] })

// @ts-expect-error Deletion requires a row budget.
await articles.deleteWhere({ filter: { year: 2020 } })

// @ts-expect-error Group replacement needs equality on a required key-like column.
await articles.replaceWhere({ filter: { year: { gt: 2020 } }, records: [row], maxRows: 2 })
// @ts-expect-error Group replacement must be scoped.
await articles.replaceWhere({ filter: {}, records: [row], maxRows: 2 })

let [record] = await articles.get([42n], signal)

if (record) {
	let id: bigint = record.id
	let author: string | null = record.author
	let embedding: Float32Array = record.embedding
	void [id, author, embedding]

	// @ts-expect-error The schema permits a missing author.
	let requiredAuthor: string = record.author
	void requiredAuthor
}

let nearest = await articles.knn({
	field: 'embedding',
	vector: new Float32Vector(vector),
	distance: 'euclidean',
	filter: { published: true, $or: [{ author: null }, { year: { gte: 2024 } }] },
	fields: ['title', 'embedding'],
	limit: 5,
})

for (let hit of nearest) {
	let id: bigint = hit.key
	let title: string = hit.fields.title
	let embedding: Float32Array = hit.fields.embedding
	let score: number = hit.score
	void [id, title, embedding, score]

	// @ts-expect-error The projection excludes year.
	void hit.fields.year
}

declare let includeVector: boolean
let base = { index: 'global', vector, limit: 1 } as const
let projected = { fields: ['embedding'] } as const
let optional: { fields?: readonly ['embedding'] } = includeVector ? projected : {}

// @ts-expect-error An optional property cannot promise a vector in every result.
await articles.ann({ ...base, ...optional })
// @ts-expect-error A conditional spread may omit fields and select the default projection.
await articles.ann({ ...base, ...(includeVector ? projected : {}) })

let maybe = await articles.ann({ ...base, fields: includeVector ? projected.fields : undefined })

for (let hit of maybe) {
	// @ts-expect-error The default projection omits the vector.
	void hit.fields.embedding

	if ('embedding' in hit.fields) {
		let embedding: Float32Array = hit.fields.embedding
		void embedding
	}
}

declare let selected: ('title' | 'year')[]
let dynamic = await articles.ann({ index: 'global', vector, fields: selected, limit: 5 })

for (let hit of dynamic) {
	let year: number | undefined = hit.fields.year
	void year

	// @ts-expect-error A runtime list may have omitted year.
	let requiredYear: number = hit.fields.year
	void requiredYear
}

declare let choice: readonly ['title'] | readonly ['year']
let conditional = await articles.ann({ index: 'global', vector, fields: choice, limit: 5 })

for (let hit of conditional) {
	// @ts-expect-error Only one of the two projections is returned.
	void hit.fields.title

	if ('title' in hit.fields) {
		let title: string = hit.fields.title
		void title
	}
}

declare let name: 'title' | 'year'
let mixed = await articles.ann({ index: 'global', vector, fields: ['author', name], limit: 5 })

for (let hit of mixed) {
	let author: string | null = hit.fields.author
	void author

	// @ts-expect-error The selected name may be year.
	let requiredTitle: string = hit.fields.title
	void requiredTitle
}

let prefix = { language: 'en' }
let text = 'backup'
let hybrid = await articles.hybrid({ text, vector, prefix, limit: 5 })

for (let hit of hybrid) {
	let year: number = hit.fields.year
	void year

	// @ts-expect-error The default projection excludes vector fields.
	void hit.fields.embedding
	// @ts-expect-error Hybrid results have no numerical score.
	void hit.score
}

await articles.fulltext({ text, prefix, limit: 5 })

// @ts-expect-error YDB can discard range filters on a single numeric primary key during BM25.
await articles.fulltext({ text, prefix, filter: { id: { gte: 42n } }, limit: 5 })
await articles.hybrid({ text, vector, prefix, candidateFilter: { $not: { id: 42n } }, limit: 5 })
await articles.hybrid({
	text,
	vector,
	prefix,
	// @ts-expect-error Nested candidate filters cannot use IN on the leading key column.
	candidateFilter: { $not: { id: { in: [42n] } } },
	limit: 5,
})

// @ts-expect-error Two vector indexes require an explicit choice.
await articles.ann({ vector, prefix, limit: 5 })
await articles.ann({ index: 'global', vector, limit: 5 })

// @ts-expect-error A replacement must provide every field, including nullable columns.
await articles.upsert([{ id: 42n, title: 'Backups' }])
// @ts-expect-error A Uint64 key requires a bigint.
await articles.upsert([{ ...row, id: 42 }])
// @ts-expect-error A Uint64 key cannot be deleted with a string.
await articles.delete(['42'])

// @ts-expect-error An Int8Vector uses a different binary encoding.
await articles.upsert([{ ...row, embedding: new Int8Vector([1, 2, 3]) }])

// @ts-expect-error An undeclared index cannot be created.
await articles.createIndex('missing')
// @ts-expect-error DDL is unavailable in a transaction.
await articles.withTransaction(tx).create()

await articles.knn({
	field: 'embedding',
	vector,
	distance: 'euclidean',
	filter: { id: { in: [42n] } },
	limit: 1,
})

await articles.knn({
	field: 'embedding',
	vector,
	distance: 'euclidean',
	// @ts-expect-error Candidate IDs must match the key type.
	filter: { id: { in: ['42'] } },
	limit: 1,
})

// @ts-expect-error Exact search needs a vector field.
await articles.knn({ field: 'title', vector, distance: 'cosine', limit: 5 })

let conflicting = { distance: 'cosine', similarity: 'cosine' } as const
// @ts-expect-error A search can use only one metric.
await articles.knn({ field: 'embedding', vector, ...conflicting, limit: 5 })

// @ts-expect-error ANN requires every declared prefix value.
await articles.ann({ index: 'semantic', vector, limit: 5 })
// @ts-expect-error A global index has no prefix.
await articles.ann({ index: 'global', vector, prefix, limit: 5 })
// @ts-expect-error ANN requires a vector index.
await articles.ann({ index: 'lexical', vector, prefix, limit: 5 })

// @ts-expect-error Full-text search requires a text index.
await articles.fulltext({ index: 'semantic', text: 'backup', prefix, limit: 5 })
// @ts-expect-error Prefix values use the column type.
await articles.fulltext({ index: 'lexical', text: 'backup', prefix: { language: 1 }, limit: 5 })

// @ts-expect-error The filter must compare year to a number.
await articles.fulltext({ text, prefix, filter: { year: { gte: '2024' } }, limit: 5 })
// @ts-expect-error Projections can only name declared fields.
await articles.fulltext({ text, prefix, fields: ['abstract'], limit: 5 })

await articles.hybrid({
	text,
	vector,
	// @ts-expect-error The two branches must have compatible prefixes.
	indexes: { text: 'lexical', vector: 'global' },
	prefix,
	limit: 5,
})

// @ts-expect-error Hybrid search takes a candidateFilter after fusion.
await articles.hybrid({ text, vector, prefix, filter: { published: true }, limit: 5 })
