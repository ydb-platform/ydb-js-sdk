import type { YdbTable } from '@ydbjs/drizzle/core'
import { expectTypeOf } from 'vitest'
import {
	index,
	knnCosineDistance,
	primaryKey,
	text,
	uint64,
	uniqueIndex,
	vector,
	vectorIndex,
	ydbTable,
} from '@ydbjs/drizzle/core'

let documents = ydbTable(
	'documents',
	{
		id: uint64().notNull(),
		tenant: uint64().notNull(),
		owner: uint64().notNull(),
		title: text(),
		embedding: vector('emb', { type: 'float', dimensions: 3 }).notNull(),
	},
	(t) => [
		index('by_owner').on(t.owner).cover(t.title),
		primaryKey({ columns: [t.tenant, t.id] }),
		vectorIndex('by_vector', { distance: 'cosine', clusters: 2, levels: 1 }).on(t.embedding),
	]
)
expectTypeOf<typeof documents.id._.isPrimaryKey>().toEqualTypeOf<true>()
expectTypeOf<typeof documents.owner._.isPrimaryKey>().toEqualTypeOf<false>()
expectTypeOf<(typeof documents.$inferSelect)['embedding']>().toEqualTypeOf<Float32Array>()
let other = ydbTable('other', { id: uint64().primaryKey(), title: text() }, (t) => [
	uniqueIndex('x').on(t.title),
])
expectTypeOf<typeof other.title._.isPrimaryKey>().toEqualTypeOf<false>()
knnCosineDistance(documents.embedding, new Float32Array(3))
// @ts-expect-error The search vector must use the column's coordinate type.
knnCosineDistance(documents.embedding, new Int8Array(3))
// @ts-expect-error A K-means index has one metric.
vectorIndex('bad', { distance: 'cosine', similarity: 'cosine', clusters: 2, levels: 1 })

type DeclaredKey = NonNullable<(typeof documents)[typeof YdbTable.PrimaryKey]>
expectTypeOf<DeclaredKey['_']['order']>().toEqualTypeOf<readonly ['tenant', 'id']>()
