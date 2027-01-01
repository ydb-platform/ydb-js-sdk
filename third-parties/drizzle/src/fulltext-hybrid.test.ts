import { Float32Vector } from '@ydbjs/value/vector'
import { Text, Uint64 } from '@ydbjs/value/primitive'
import { expect, test } from 'vitest'
import {
	fulltextScore,
	hybridRank,
	indexView,
	knnCosineDistance,
	text,
	uint64,
	vector,
	ydbTable,
} from './core.ts'
import { select } from './select.ts'

let docs = ydbTable('docs', {
	id: uint64().primaryKey(),
	body: text(),
	embedding: vector({ type: 'float', dimensions: 2 }),
})
let query = new Float32Array([1, 0])
let lexical = fulltextScore(docs.body, "user's text")
let semantic = knnCosineDistance(docs.embedding, query)
let candidates = { text: 40, vector: 50 }
let session = { all: async () => [] }

test('hybrid ordering binds input data and renders validated literal tuples', () => {
	let rank = hybridRank(lexical, semantic, {
		candidates,
		indexes: { text: 'ft', vector: 'vec' },
		weights: { text: 1, vector: 2 },
		k: 30,
	})
	let result = select(session, { id: docs.id }).from(docs).orderBy(rank).limit(10).toSQL()
	expect(result.sql).toContain(
		'ORDER BY HybridRank(FulltextScore(`docs`.`body`, $p0), Knn::CosineDistance(`docs`.`embedding`, $p1)'
	)
	expect(result.sql).toContain(
		'(40, 50) AS Limits, (1, 2) AS Weights, ("ft", "vec") AS Indexes, 30 AS K'
	)
	expect(result.sql).not.toContain('VIEW')
	expect(result.params).toEqual([
		new Text("user's text"),
		new Float32Vector(query),
		new Uint64(10n),
	])
})

test('hybrid rank rejects unsafe settings and invalid ordering shapes', () => {
	let invalid = { text: 0, vector: 0 }
	expect(() => hybridRank(lexical, semantic, { candidates: invalid })).toThrow(/candidates/u)
	expect(() => hybridRank(lexical, semantic, { candidates, weights: invalid })).toThrow(
		/weights/u
	)
	expect(() => hybridRank(lexical, semantic, { candidates, k: NaN })).toThrow(/constant/u)
	let other = ydbTable('other', { body: text() })
	expect(() => hybridRank(fulltextScore(other.body, 'query'), semantic, { candidates })).toThrow(
		/same table/u
	)
	let rank = hybridRank(lexical, semantic, { candidates })
	expect(() =>
		select(session).from(indexView(docs, 'ft')).orderBy(rank).limit(3).toSQL()
	).toThrow(/base table/u)
	expect(() => select(session).from(docs).orderBy(rank).toSQL()).toThrow(/LIMIT/u)
	// @ts-expect-error HybridRank cannot be combined with a secondary sort key.
	expect(() => select(session).from(docs).orderBy(rank, docs.id)).toThrow(/only ORDER BY/u)
})
