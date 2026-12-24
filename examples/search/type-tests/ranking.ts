import type { SQLClient } from '@ydbjs/query'
import { type ScoreTexts, SearchCollection, mmr, rerank } from '@ydbjs/search'
import { Utf8Type } from '@ydbjs/value/primitive'
import { Float32Vector } from '@ydbjs/value/vector'

declare let sql: SQLClient
declare let signal: AbortSignal
declare let score: ScoreTexts
declare let vector: Float32Array

await using collection = new SearchCollection(sql, {
	table: 'guides',
	id: new Utf8Type(),
	fields: {
		body: new Utf8Type(),
		features: { vector: Float32Vector, dimensions: 384 },
	},
	indexes: {
		lexical: { kind: 'fulltext', field: 'body' },
		semantic: { kind: 'vector', field: 'features', similarity: 'cosine' },
	},
})

let nearest = await collection.ann({ vector, fields: ['features', 'body'], limit: 20 }, signal)

let diverse = await mmr(
	nearest,
	{
		vector,
		getVector: (hit) => {
			return hit.fields.features
		},
		limit: 5,
	},
	signal
)

let id: string = diverse[0]!.id
let similarity: number = diverse[0]!.score
let text: string = diverse[0]!.fields.body
void [id, similarity, text]

let hybrid = await collection.hybrid(
	{ vector, text: 'backup', fields: ['body'], limit: 20 },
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

await mmr(hybrid, {
	vector,
	limit: 5,
	getVector: (hit) => {
		// @ts-expect-error The selected projection excludes features.
		return hit.fields.features
	},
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
