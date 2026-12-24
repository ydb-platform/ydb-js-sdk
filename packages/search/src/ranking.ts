import { setImmediate } from 'node:timers/promises'

import { abortable } from '@ydbjs/abortable'

import { options, positive } from './schema.js'

type Vector = Float32Array | readonly number[]

/** Return one finite score per text in input order. Higher scores rank first. */
export type ScoreTexts = (
	query: string,
	texts: readonly string[],
	signal: AbortSignal
) => Promise<readonly number[]>

function size(hits: readonly unknown[], limit: number) {
	if (!Array.isArray(hits) || hits.length > 256) {
		throw new RangeError('Expected an array of at most 256 candidates')
	}

	return Math.min(hits.length, positive(limit, 'limit', 256))
}

function unit(input: Vector, dimensions?: number) {
	if (
		!(Array.isArray(input) || input instanceof Float32Array) ||
		input.length < 1 ||
		input.length > 16384 ||
		(dimensions !== undefined && input.length !== dimensions)
	) {
		throw new RangeError('Expected matching vector dimensions between 1 and 16384')
	}

	// Snapshot each vector before yielding so later mutations cannot affect selection.
	let result = new Float64Array(input.length)
	let total = 0

	for (let i = 0; i < result.length; i++) {
		let x = input[i]!

		if (!Number.isFinite(x)) {
			throw new RangeError('Expected finite coordinates')
		}

		total += x * x
		result[i] = x
	}

	if (!Number.isFinite(total) || total === 0) {
		throw new RangeError('Expected a finite nonzero norm')
	}

	let norm = Math.sqrt(total)

	for (let i = 0; i < result.length; i++) {
		result[i] = result[i]! / norm
	}

	return result
}

function dot(a: Float64Array, b: Float64Array) {
	let value = 0

	for (let i = 0; i < a.length; i++) {
		value += a[i]! * b[i]!
	}

	return value
}

/** Select by query cosine first, then balance query cosine against the closest selected passage. */
export async function mmr<H>(
	hits: readonly H[],
	request: { vector: Vector; getVector: (hit: H) => Vector; limit: number; lambda?: number },
	signal?: AbortSignal
): Promise<H[]> {
	signal?.throwIfAborted()
	options(request, ['vector', 'getVector', 'limit', 'lambda'], 'mmr')

	let { vector, limit, lambda = 0.5, getVector } = request
	let count = size(hits, limit)

	if (typeof getVector !== 'function') {
		throw new TypeError('Expected getVector to select a candidate vector')
	}

	if (!Number.isFinite(lambda) || lambda < 0 || lambda > 1) {
		throw new RangeError('Expected lambda between 0 and 1')
	}

	let query = unit(vector)
	let candidates = Array.from(hits, (hit) => {
		let embedding = unit(getVector(hit), query.length)

		return { hit, embedding, relevance: dot(query, embedding), overlap: -Infinity }
	})

	let selected: H[] = []
	let previous: Float64Array | undefined
	let work = candidates.length * query.length

	for (let round = 0; round < count; round++) {
		// Yield between large rounds so deadlines can fire during CPU work.
		if (work >= 262144) {
			// oxlint-disable-next-line no-await-in-loop
			await setImmediate()
			work = 0
		}

		signal?.throwIfAborted()

		let best = 0
		let maximum = -Infinity

		for (let i = 0; i < candidates.length; i++) {
			let candidate = candidates[i]!
			let score = candidate.relevance

			if (previous && lambda !== 1) {
				candidate.overlap = Math.max(candidate.overlap, dot(previous, candidate.embedding))
				score = lambda * score - (1 - lambda) * candidate.overlap
				work += query.length
			}

			if (score > maximum) {
				best = i
				maximum = score
			}
		}

		let winner = candidates.splice(best, 1)[0]!
		selected.push(winner.hit)
		previous = winner.embedding
	}

	return selected
}

/** The scorer receives only query and passages. It returns one higher-is-better score per input. */
export async function rerank<H>(
	hits: readonly H[],
	request: { query: string; getText: (hit: H) => string; limit: number; score: ScoreTexts },
	signal: AbortSignal = new AbortController().signal
): Promise<{ hit: H; rerankScore: number }[]> {
	signal.throwIfAborted()
	options(request, ['query', 'getText', 'limit', 'score'], 'rerank')

	let { query, limit, score, getText } = request
	let count = size(hits, limit)

	if (typeof query !== 'string' || !query.trim()) {
		throw new TypeError('Expected a non-empty query')
	}

	if (typeof getText !== 'function' || typeof score !== 'function') {
		throw new TypeError('Expected getText and score functions')
	}

	if (!count) {
		return []
	}

	let snapshot = Array.from(hits)
	let texts = snapshot.map((hit) => {
		let text = getText(hit)

		if (typeof text !== 'string' || !text.trim()) {
			throw new TypeError('Expected non-empty text in each hit')
		}

		return text
	})

	signal.throwIfAborted()
	let scores = await abortable(signal, score(query, Object.freeze(texts), signal))
	signal.throwIfAborted()

	if (!Array.isArray(scores) || scores.length !== snapshot.length) {
		throw new RangeError('Expected one score per candidate in input order')
	}

	let result = snapshot.map((hit, index) => {
		let rerankScore = scores[index]!

		if (!Number.isFinite(rerankScore)) {
			throw new RangeError('Expected finite scores')
		}

		return { hit, rerankScore }
	})

	result.sort((a, b) => {
		return b.rerankScore - a.rerankScore
	})

	result.length = count

	return result
}
