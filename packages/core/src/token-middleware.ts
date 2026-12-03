import { addAbortListener } from 'node:events'
import type { ClientMiddleware } from 'nice-grpc'

export function withTokenTimeout(
	authenticate: ClientMiddleware,
	timeoutMs: number
): ClientMiddleware {
	return async function* (call, options) {
		options.signal?.throwIfAborted()
		if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 0xffffffff) {
			throw new RangeError(
				'ydb.sdk.token_timeout_ms must be an integer between 0 and 4294967295'
			)
		}

		let caller = options.signal
		let timeout = new AbortController()
		let signal = timeout.signal
		let expiresAt = performance.now() + timeoutMs
		let timer: ReturnType<typeof setTimeout> | undefined
		let listener: Disposable | undefined
		let dispatched = false
		let unlink = () => {
			listener?.[Symbol.dispose]()
			listener = undefined
		}
		let abort = (reason: unknown) => {
			clearTimeout(timer)
			timer = undefined
			unlink()
			timeout.abort(reason)
		}
		let expire = () => abort(new DOMException('Token acquisition timed out', 'TimeoutError'))
		if (caller) listener = addAbortListener(caller, () => abort(caller.reason))
		let check = () => {
			let remaining = expiresAt - performance.now()
			if (remaining <= 0) expire()
			else timer = setTimeout(check, Math.min(Math.ceil(remaining), 2_147_483_647)).unref()
		}
		check()
		try {
			signal.throwIfAborted()

			let authCall = { ...call }
			authCall.next = ((request, nextOptions) => {
				if (!dispatched) {
					if (performance.now() >= expiresAt) expire()
					signal.throwIfAborted()
					dispatched = true
					clearTimeout(timer)
					timer = undefined
				}
				// Custom middleware may derive a signal from the auth signal. Keep its caller link
				// alive until the RPC finishes; the default middleware forwards the auth signal itself.
				if (nextOptions.signal !== signal) {
					if (nextOptions.signal === caller) unlink()
					return call.next(request, nextOptions)
				}
				unlink()
				let outbound = { ...nextOptions }
				if (caller) outbound.signal = caller
				else delete outbound.signal
				return call.next(request, outbound)
			}) as typeof call.next
			return yield* authenticate(authCall, { ...options, signal })
		} finally {
			clearTimeout(timer)
			unlink()
		}
	}
}
