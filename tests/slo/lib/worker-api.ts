import { parentPort } from 'node:worker_threads'

import { RateLimiter } from './rate-limiter.ts'

export type WorkerData = {
	name: string
	params: Record<string, string>
	results?: Map<string, unknown> | undefined
}

export type ControlMessage = { type: 'stop' }

// A restart cannot undo an integrity violation already observed by a worker.
export const INTEGRITY_FAILURE = 65

export function abortOnStop(): Disposable & { signal: AbortSignal } {
	let port = parentPort!
	let ctrl = new AbortController()

	let onMessage = (message: ControlMessage) => {
		if (message.type === 'stop') {
			ctrl.abort()
		}
	}

	port.on('message', onMessage)

	return {
		signal: ctrl.signal,

		[Symbol.dispose]() {
			port.off('message', onMessage)
		},
	}
}

// The signal stops admission. Every operation already started must settle on its own budget.
export async function runPaced(
	rps: number,
	op: () => Promise<void>,
	signal: AbortSignal,
	maxConcurrency = Math.max(1, rps * 2)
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
			if (!isAbortFromSignal(error, signal) && !failed) {
				failed = true
				failure = error
			}

			break
		}

		if (signal.aborted || failed) {
			break
		}

		let p = op()
			.catch((error) => {
				if (!failed) {
					failed = true
					failure = error
				}
			})
			.finally(() => inflight.delete(p))

		inflight.add(p)
	}

	await Promise.allSettled(inflight)

	if (failed) {
		throw failure
	}
}

function isAbortFromSignal(error: unknown, signal: AbortSignal): boolean {
	if (!signal.aborted) {
		return false
	}

	if (error === signal.reason) {
		return true
	}

	return error instanceof Error && error.name === 'AbortError' && error.cause === signal.reason
}
