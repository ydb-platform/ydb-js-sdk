import { getEventListeners } from 'node:events'
import { expect, test } from 'vitest'

import { mmr, rerank } from './ranking.ts'

let vector = Float32Array.of(1, 0)
let hits = [
	{ id: 'a', fields: { body: 'Install', v: vector }, score: 1 },
	{ id: 'b', fields: { body: 'Install again', v: vector }, score: 1 },
	{ id: 'c', fields: { body: 'Troubleshoot', v: Float32Array.of(0, 1) }, score: 0 },
]

function getVector(hit: { fields: { v: Float32Array } }) {
	return hit.fields.v
}

function getText(hit: { fields: { body: string } }) {
	return hit.fields.body
}

let query = 'Help'

test('MMR preserves native hits, preferring the earlier hit on ties', async () => {
	let selected = await mmr(hits, { vector, getVector, limit: 2, lambda: 0.3 })

	expect(selected).toEqual([hits[0], hits[2]])
	expect(selected[1]).toBe(hits[2])
	expect(selected[1]?.score).toBe(0)

	expect(
		hits.map((hit) => {
			return hit.id
		})
	).toEqual(['a', 'b', 'c'])

	expect(await mmr(hits, { vector, getVector, limit: 10, lambda: 1 })).toEqual(hits)
})

test('MMR compares against all previous selections, even with negative cosine', async () => {
	let candidates = [
		...hits,
		{ id: 'd', fields: { body: 'Undo', v: Float32Array.of(-1, 0) }, score: -1 },
	]

	let selected = await mmr(candidates, { vector, getVector, limit: 3, lambda: 0 })

	expect(
		selected.map((hit) => {
			return hit.id
		})
	).toEqual(['a', 'd', 'c'])
})

test('MMR rejects invalid vectors, weights and excessive pools', async () => {
	let request = { vector, getVector, limit: 1 }

	await expect(mmr([{ fields: { v: Float32Array.of(1) } }], request)).rejects.toThrow(
		/dimensions/
	)
	await expect(mmr(hits, { ...request, vector: [0, 0] })).rejects.toThrow(/norm/)
	await expect(mmr(hits, { ...request, vector: [NaN, 1] })).rejects.toThrow(/finite/)

	await expect(mmr(hits, { ...request, lambda: 2 })).rejects.toThrow(/lambda/)
	await expect(mmr(Array(257).fill(hits[0]), request)).rejects.toThrow(/256/)
	await expect(mmr(hits, { ...request, limit: 0 })).rejects.toThrow(/limit/)

	// @ts-expect-error JavaScript can omit a selector.
	await expect(mmr(hits, { vector, limit: 1 })).rejects.toThrow(/getVector/)
})

test('reranking is stable, projects only texts and keeps the original scores', async ({
	signal,
}) => {
	let score = async (q: string, texts: readonly string[], received: AbortSignal) => {
		expect(received).toBe(signal)
		expect(q).toBe(query)
		expect(texts).toEqual(['Install', 'Install again', 'Troubleshoot'])

		return [0.1, 0.1, 0.7]
	}

	let results = await rerank(hits, { query, getText, limit: 2, score }, signal)

	expect(results).toEqual([
		{ hit: hits[2], rerankScore: 0.7 },
		{ hit: hits[0], rerankScore: 0.1 },
	])
	expect(results[0]!.hit.score).toBe(0)
})

test('hybrid order is the tiebreaker and no retrieval score is manufactured', async () => {
	let unscored = hits.map(({ id, fields }) => {
		return { id, fields: { body: fields.body } }
	})

	let results = await rerank(unscored, { query, getText, limit: 4, score: async () => [0, 0, 0] })

	expect(
		results.map(({ hit }) => {
			return hit
		})
	).toEqual(unscored)
	expect(results[0]!.hit).not.toHaveProperty('score')
})

test('empty pools, invalid text and cancelled requests do not start provider work', async () => {
	let score = async (): Promise<number[]> => {
		throw new Error('Unexpected provider request')
	}

	let request = { query, getText, limit: 1, score }

	expect(await rerank([], request)).toEqual([])
	await expect(rerank(hits, { ...request, query: ' ' })).rejects.toThrow(/query/)
	await expect(
		rerank(hits, {
			...request,
			getText: () => {
				return ''
			},
		})
	).rejects.toThrow(/text/)

	let reason = new Error('stop')
	await expect(rerank(hits, request, AbortSignal.abort(reason))).rejects.toBe(reason)
	await expect(
		mmr(hits, { vector, getVector, limit: 1 }, AbortSignal.abort(reason))
	).rejects.toBe(reason)
})

test('caller cancellation stops waiting even when the scorer ignores its signal', async () => {
	let controller = new AbortController()
	let started = Promise.withResolvers<void>()

	let score = async () => {
		started.resolve()
		return new Promise<number[]>(() => {})
	}

	let pending = rerank(hits, { query, getText, limit: 1, score }, controller.signal)
	await started.promise

	let reason = new Error('stop')
	controller.abort(reason)

	await expect(pending).rejects.toBe(reason)
	expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
})

test('rerank rejects missing or invalid scores and propagates provider errors', async () => {
	let request = { query, getText, limit: 1 }

	await expect(
		rerank(hits, {
			...request,
			score: async () => {
				return [0, 0]
			},
		})
	).rejects.toThrow(/one score/)

	await expect(
		rerank(hits, {
			...request,
			score: async () => {
				return [1, NaN, 0]
			},
		})
	).rejects.toThrow(/finite/)

	let failure = new Error('unavailable')
	await expect(
		rerank(hits, {
			...request,
			score: async () => {
				throw failure
			},
		})
	).rejects.toBe(failure)
})

test('large MMR pools allow cancellation between rounds', async () => {
	let controller = new AbortController()
	let v = new Float32Array(1024).fill(1)
	let pool = Array.from({ length: 80 }, () => {
		return { fields: { v } }
	})

	let pending = mmr(pool, { vector: v, getVector, limit: 8 }, controller.signal)
	let reason = new Error('stop')
	controller.abort(reason)

	await expect(pending).rejects.toBe(reason)
})
