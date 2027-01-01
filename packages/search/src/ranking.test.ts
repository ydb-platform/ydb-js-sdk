import { getEventListeners } from 'node:events'
import { expect, test } from 'vitest'

import { rerank } from './ranking.ts'

let hits = [
	{ key: 'a', fields: { body: 'Install' }, score: 1 },
	{ key: 'b', fields: { body: 'Install again' }, score: 1 },
	{ key: 'c', fields: { body: 'Troubleshoot' }, score: 0 },
]

function getText(hit: { fields: { body: string } }) {
	return hit.fields.body
}

let query = 'Help'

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
	let unscored = hits.map(({ key, fields }) => {
		return { key, fields: { body: fields.body } }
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

	await Promise.all(
		[NaN, Infinity, -Infinity].map((invalid) =>
			expect(
				rerank(hits, {
					...request,
					score: async () => [1, invalid, 0],
				})
			).rejects.toThrow(/finite/)
		)
	)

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

test('reranking keeps scores paired with the candidates sent to the scorer', async ({ signal }) => {
	let candidates = [...hits]
	let scores = Promise.withResolvers<number[]>()
	let pending = rerank(
		candidates,
		{ query, getText, limit: 1, score: () => scores.promise },
		signal
	)
	candidates.reverse()
	scores.resolve([1, 0, 0])
	expect(await pending).toEqual([{ hit: hits[0], rerankScore: 1 }])
})
