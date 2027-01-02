import { abortable, withResolvers } from '@ydbjs/abortable'

import type { RpcRetryState } from './grpc.js'

// Node schedules a 1 ms timeout when a delay exceeds signed 32-bit milliseconds.
let MAX_TIMEOUT_MS = 2 ** 31 - 1

export class RetryTimer implements Disposable {
	static supportsDelay(ms: number): boolean {
		return Number.isFinite(ms) && ms <= MAX_TIMEOUT_MS
	}

	static async waitUntil(retryAt: number, signal?: AbortSignal): Promise<void> {
		signal?.throwIfAborted()

		if (retryAt <= performance.now()) {
			return
		}

		let { promise, resolve } = withResolvers<void>()
		using timer = new RetryTimer(retryAt, resolve)
		void timer

		await abortable(signal, promise)
	}

	#handle: ReturnType<typeof setTimeout>

	constructor(
		readonly retryAt: number,
		retry: () => void,
		{ ref = true, server }: { ref?: boolean; server?: RpcRetryState } = {}
	) {
		if (!Number.isFinite(retryAt)) {
			throw new RangeError('Expected a finite retry time')
		}

		// Timers can wake before a fractional monotonic deadline, even with ceil().
		let schedule = (remaining: number) => {
			let delay = Math.max(0, Math.ceil(remaining))
			let handle = setTimeout(check, Math.min(delay, MAX_TIMEOUT_MS))

			if (!ref) {
				handle.unref?.()
			}

			return handle
		}

		let check = () => {
			// A trailer can arrive after this timeout was armed.
			let remaining = Math.max(retryAt, server?.retryAt ?? 0) - performance.now()

			if (remaining > 0) {
				this.#handle = schedule(remaining)

				return
			}

			retry()
		}

		this.#handle = schedule(retryAt - performance.now())
	}

	[Symbol.dispose](): void {
		clearTimeout(this.#handle)
	}
}
