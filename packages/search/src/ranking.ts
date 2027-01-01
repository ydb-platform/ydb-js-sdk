import { abortable } from '@ydbjs/abortable'

import { options, positive } from './schema.js'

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
