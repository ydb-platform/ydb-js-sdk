import { parentPort } from 'node:worker_threads'

import { RateLimiter } from './rate-limiter.ts'

export type WorkerData = {
	name: string
	params: Record<string, string>
}

export const DURATION_ELAPSED = 'duration elapsed'
export type ControlMessage = { type: 'stop'; reason?: typeof DURATION_ELAPSED | undefined }
// A restart cannot undo an integrity violation already observed by a worker.
export const INTEGRITY_FAILURE = 65

export function isAbortedBySignal(error: unknown, signal: AbortSignal): boolean {
	return (
		signal.aborted &&
		(error === signal.reason ||
			(error instanceof Error &&
				error.name === 'AbortError' &&
				error.cause === signal.reason))
	)
}

export function abortOnStop(ctrl: AbortController): Disposable {
	let port = parentPort!
	let onMessage = (message: ControlMessage) => {
		if (message.type === 'stop') ctrl.abort(message.reason)
	}
	port.on('message', onMessage)
	return { [Symbol.dispose]: () => port.off('message', onMessage) }
}

// Run `op` with rate limiting to `rps` per second, aborting on `signal`.
// `maxConcurrency` caps in-flight ops so slow ops can't accumulate unboundedly.
export async function runPaced(
	rps: number,
	op: () => Promise<void>,
	signal: AbortSignal,
	maxConcurrency = rps * 2
): Promise<void> {
	let limiter = new RateLimiter(rps)
	let inflight = new Set<Promise<void>>()
	let failed = false
	let failure: unknown
	while (!signal.aborted && !failed) {
		if (inflight.size >= maxConcurrency) {
			// oxlint-disable-next-line no-await-in-loop
			await Promise.race(inflight)
		}
		try {
			// oxlint-disable-next-line no-await-in-loop
			await limiter.wait(signal)
		} catch (error) {
			if (!isAbortedBySignal(error, signal) && !failed) {
				failed = true
				failure = error
			}
			break
		}
		if (signal.aborted || failed) break
		let p = op()
			.catch((error) => {
				if (!isAbortedBySignal(error, signal) && !failed) {
					failed = true
					failure = error
				}
			})
			.finally(() => inflight.delete(p))
		inflight.add(p)
	}
	await Promise.allSettled(inflight)
	if (failed) throw failure
}
