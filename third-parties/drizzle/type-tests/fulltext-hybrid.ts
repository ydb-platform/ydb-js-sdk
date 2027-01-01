import type { YdbDatabase } from '@ydbjs/drizzle'
import {
	fulltextScore,
	hybridRank,
	knnCosineDistance,
	text,
	uint64,
	vector,
	ydbTable,
} from '@ydbjs/drizzle/core'
import { expectTypeOf } from 'vitest'

declare let db: YdbDatabase
let docs = ydbTable('docs', {
	id: uint64().primaryKey(),
	body: text(),
	embedding: vector({ type: 'float', dimensions: 2 }),
})
let lexical = fulltextScore(docs.body, 'query')
let semantic = knnCosineDistance(docs.embedding, new Float32Array([1, 0]))
let candidates = { text: 100, vector: 200 }
export let rank = hybridRank(lexical, semantic, {
	candidates,
	weights: { text: 1, vector: 2 },
	k: 60,
})
let results = db.select({ key: docs.id }).from(docs).orderBy(rank).limit(5)
expectTypeOf<Awaited<typeof results>>().toEqualTypeOf<{ key: bigint }[]>()
// @ts-expect-error HybridRank is an ordering, not a projected score.
db.select({ rank })
// @ts-expect-error HybridRank must be the entire order.
db.select().from(docs).orderBy(rank, docs.id)
// @ts-expect-error Both candidate pools are required with bound LIMIT.
hybridRank(lexical, semantic, { candidates: { text: 10 } })
// @ts-expect-error The second branch must be a KNN expression.
hybridRank(lexical, lexical, { candidates })
