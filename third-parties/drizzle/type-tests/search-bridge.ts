import type { YdbDatabase } from '@ydbjs/drizzle'
import {
	fulltextIndex,
	int32,
	primaryKey,
	text,
	timestamp,
	uint64,
	vector,
	vectorIndex,
	ydbTable,
} from '@ydbjs/drizzle/core'
import { searchCollection } from '@ydbjs/drizzle/search'
import { expectTypeOf } from 'vitest'

declare let db: YdbDatabase
let articles = ydbTable(
	'articles',
	{
		id: uint64().primaryKey(),
		teamId: uint64().notNull(),
		title: text().notNull(),
		body: text(),
		embedding: vector({ type: 'float', dimensions: 2 }),
		createdAt: timestamp(),
	},
	(t) => [
		fulltextIndex('by_body').on(t.teamId, t.body),
		vectorIndex('nearby', { distance: 'cosine', clusters: 2, levels: 1 }).on(
			t.teamId,
			t.embedding
		),
	]
)
export let reader = searchCollection(db, articles)
let prefix = { teamId: 1n }
let rows = await reader.hybrid({ prefix, text: 'ydb', vector: [1, 0], limit: 4, fields: ['title'] })
expectTypeOf(rows).branded.toEqualTypeOf<{ key: bigint; fields: { title: string } }[]>()
let hits = await reader.fulltext({ prefix, text: 'ydb', limit: 2 })
expectTypeOf(hits[0]!.fields).toEqualTypeOf<{
	teamId: bigint
	title: string
	body: string | null
}>()
let matches = await reader.ann({ prefix, vector: [1, 0], limit: 3, fields: ['body'] })
expectTypeOf(matches[0]!.score).toBeNumber()
let vectors = await reader.ann({ prefix, vector: [1, 0], limit: 1, fields: ['embedding'] })
expectTypeOf(vectors[0]!.fields.embedding).toEqualTypeOf<Float32Array>()
// @ts-expect-error Keys are returned separately.
reader.fulltext({ prefix, text: 'x', fields: ['id'], limit: 2 })
// @ts-expect-error Hybrid results have no native numeric score.
expectTypeOf(rows[0]!.score).toBeNumber()
// @ts-expect-error Search does not map a timestamp field.
reader.ann({ prefix, vector: [1, 0], fields: ['createdAt'], limit: 2 })
// @ts-expect-error All writes still go through Drizzle.
reader.delete({ id: 1n })

let documents = ydbTable(
	'docs',
	{ tenant: text().notNull(), id: uint64().notNull(), title: text() },
	(t) => [primaryKey({ columns: [t.tenant, t.id] }), fulltextIndex('by_title').on(t.title)]
)
let scoped = await searchCollection(db, documents).fulltext({ text: 'x', limit: 1 })
expectTypeOf(scoped[0]!.key).toEqualTypeOf<{ tenant: string; id: bigint }>()

declare let key: 'body' | 'title'
let dynamic = await reader.fulltext({ prefix, text: 'ydb', limit: 1, fields: [key] })
expectTypeOf(dynamic[0]!.fields.title).toEqualTypeOf<string | undefined>()

let request = { prefix, text: 'x', limit: 1 }
// @ts-expect-error The prefix is required by the selected index.
reader.fulltext({ text: 'x', limit: 1 })
reader.fulltext({ ...request, filter: { $or: [{ title: 'A' }, { title: 'B' }] } })
let filtered = { id: 1n, title: 'A' }
// @ts-expect-error BM25 cannot filter a single integer primary key, even via a variable.
reader.fulltext({ ...request, filter: filtered })
// @ts-expect-error The same restriction applies inside boolean conditions.
reader.fulltext({ ...request, filter: { $not: { id: 1n } } })
// @ts-expect-error The prefix is supplied separately.
reader.fulltext({ ...request, filter: { teamId: 1n } })
// @ts-expect-error The indexed text cannot be a BM25 filter.
reader.fulltext({ ...request, filter: { body: 'x' } })
reader.hybrid({ ...request, vector: [1, 0], candidateFilter: { id: 1n } })

searchCollection(db, documents).fulltext({ text: 'x', limit: 1, filter: { tenant: 'a', id: 1n } })

let pages = ydbTable('pages', { id: text().primaryKey(), body: text(), title: text() }, (t) => [
	fulltextIndex('by_title').on(t.title).cover(t.body),
	fulltextIndex('by_body').on(t.body),
	fulltextIndex('plain', { mode: 'plain' }).on(t.body),
	fulltextIndex('grams', { ngram: { minLength: 2, maxLength: 3 } }).on(t.body),
])
let pageSearch = searchCollection(db, pages)
pageSearch.fulltext({ index: 'by_body', text: 'x', limit: 1, filter: { id: 'abc', title: 'x' } })
pageSearch.fulltext({ index: 'by_title', text: 'x', limit: 1, filter: { body: 'x' } })
// @ts-expect-error The excluded field depends on the selected index.
pageSearch.fulltext({ index: 'by_title', text: 'x', limit: 1, filter: { title: 'x' } })
// @ts-expect-error A plain index cannot serve BM25.
pageSearch.fulltext({ index: 'plain', text: 'x', limit: 1 })
// @ts-expect-error N-gram indexes are excluded from the search collection.
pageSearch.fulltext({ index: 'grams', text: 'x', limit: 1 })

let posts = ydbTable('posts', { id: int32().primaryKey(), body: text() }, (t) => [
	fulltextIndex('by_body').on(t.body),
])
// @ts-expect-error The BM25 key restriction also applies to 32-bit integers.
searchCollection(db, posts).fulltext({ text: 'x', limit: 1, filter: { id: 1 } })

let files = ydbTable(
	'files',
	{
		docId: uint64('doc_id').notNull(),
		team: uint64('team_id').notNull(),
		body: text().notNull(),
		embedding: vector({ type: 'float', dimensions: 2 }).notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.team, t.docId] }),
		fulltextIndex('by_body').on(t.body),
		vectorIndex('by_embedding', { distance: 'cosine', clusters: 2, levels: 1 }).on(t.embedding),
	]
)
let scopedSearch = searchCollection(db, files)
let options = { text: 'database', limit: 6, vector: [1, 0] }
scopedSearch.hybrid({ ...options, candidateFilter: { docId: { in: [2n, 4n] } } })
// @ts-expect-error IN is unsupported on the first component of the primary key.
scopedSearch.hybrid({ ...options, candidateFilter: { team: { in: [1n] } } })
