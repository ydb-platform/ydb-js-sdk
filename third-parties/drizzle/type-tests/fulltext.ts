import type { YdbDatabase } from '@ydbjs/drizzle'
import {
	fulltextMatch,
	fulltextScore,
	indexView,
	text,
	uint64,
	ydbTable,
} from '@ydbjs/drizzle/core'
import { desc, gt } from 'drizzle-orm'
import { expectTypeOf } from 'vitest'

let docs = ydbTable('docs', { id: uint64().primaryKey(), body: text() })
declare let db: YdbDatabase
export let score = fulltextScore(docs.body, 'backup')
let results = db
	.select({ key: docs.id, score })
	.from(indexView(docs, 'ft'))
	.where(score.matches())
	.orderBy(desc(score))
expectTypeOf<Awaited<typeof results>>().toEqualTypeOf<{ key: bigint; score: number }[]>()
db.select().from(indexView(docs, 'ft')).where(gt(score, 0))
db.select().from(indexView(docs, 'ft')).where(fulltextMatch(docs.body, 'backup'))
// @ts-expect-error Full-text expressions require a text column.
fulltextScore(docs.id, 'query')
// @ts-expect-error MinimumShouldMatch requires the OR operator.
fulltextMatch(docs.body, 'terms', { minimumShouldMatch: 1 })
