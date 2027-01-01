import type { SQLClient } from '@ydbjs/query'
import { type ScoreTexts, SearchCollection, rerank } from '@ydbjs/search'
import { Utf8Type } from '@ydbjs/value/primitive'
import { Float32Vector } from '@ydbjs/value/vector'

declare let sql: SQLClient
declare let signal: AbortSignal
declare let score: ScoreTexts
declare let vector: Float32Array

await using collection = new SearchCollection(sql, {
	table: 'guides',
	primaryKey: ['id'],
	fields: {
		id: new Utf8Type(),
		body: new Utf8Type(),
		features: { vector: Float32Vector, dimensions: 384 },
	},
	indexes: {
		lexical: { kind: 'fulltext', field: 'body' },
		semantic: { kind: 'vector', field: 'features', similarity: 'cosine' },
	},
})

let nearest = await collection.ann({ vector, fields: ['features', 'body'], limit: 20 }, signal)

let diverse = await collection.ann(
	{ vector, fields: ['body'], limit: 5, mmr: { fetchK: 20, lambda: 0.3 } },
	signal
)

// @ts-expect-error MMR uses the vector in YDB without adding it to the projection.
void diverse[0]!.fields.features

let id: string = diverse[0]!.key
let similarity: number = diverse[0]!.score
let text: string = diverse[0]!.fields.body
void [id, similarity, text]

let hybrid = await collection.hybrid(
	{ vector, text: 'backup', fields: ['body'], limit: 20, mmr: { fetchK: 50 } },
	signal
)

let scored = await rerank(
	hybrid,
	{
		query: 'backup',
		getText: (hit) => {
			return hit.fields.body
		},
		limit: 5,
		score,
	},
	signal
)

let rerankScore: number = scored[0]!.rerankScore
void rerankScore

// @ts-expect-error Hybrid results have no retrieval score.
void scored[0]!.hit.score

// @ts-expect-error Full-text retrieval has no query vector.
await collection.fulltext({ text: 'backup', limit: 3, mmr: { fetchK: 5 } })

await collection.knn({
	field: 'features',
	similarity: 'cosine',
	vector,
	limit: 3,
	// @ts-expect-error Diversification requires a bounded candidate pool.
	mmr: { lambda: 0.6 },
})

await rerank(nearest, {
	query: 'backup',
	limit: 5,
	score,
	// @ts-expect-error A text reranker needs a string.
	getText: (hit) => {
		return hit.fields.features
	},
})
