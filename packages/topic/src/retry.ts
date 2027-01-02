import { StatusIds_StatusCode } from '@ydbjs/api/operation'
import { YDBError, isServiceError } from '@ydbjs/error'
import { RetryTimer, isRetryableError, isRetryableStreamError } from '@ydbjs/retry'
import { Status } from '@ydbjs/grpc'

export function isRetryableTopicError(error: unknown, retryOnSchemeError = false): boolean {
	if (error === undefined || error === null) {
		return true
	}

	if (isServiceError(error) && error.code === Status.DEADLINE_EXCEEDED) {
		return true
	}

	if (
		retryOnSchemeError &&
		error instanceof YDBError &&
		error.code === StatusIds_StatusCode.SCHEME_ERROR
	) {
		return true
	}

	// Sequence numbers deduplicate writes; consumer offsets make read/commit replay safe.
	return isRetryableStreamError(error) || isRetryableError(error, true)
}

let BACKOFF_BASE_MS = 50
let BACKOFF_MAX_MS = 30_000

// Equal-jitter exponential backoff: half fixed, half random in [d/2, d].
let backoffDelay = function backoffDelay(attempts: number): number {
	let capped = Math.min(BACKOFF_BASE_MS * 2 ** attempts, BACKOFF_MAX_MS)

	return Math.round(capped / 2 + Math.random() * (capped / 2))
}

export type RetryBackoff = { which: 'retry_backoff'; retryAt?: number }

export function retryTimer(error: unknown): RetryBackoff {
	return isServiceError(error) && error.retryAt !== undefined
		? { which: 'retry_backoff', retryAt: error.retryAt }
		: { which: 'retry_backoff' }
}

export type TopicTimers = Map<string, ReturnType<typeof setTimeout> | RetryTimer>

export function clearTimer(timers: TopicTimers, key: string): void {
	let timer = timers.get(key)

	if (!timer) {
		return
	}

	if (timer instanceof RetryTimer) {
		timer[Symbol.dispose]()
	} else {
		clearTimeout(timer)
	}

	timers.delete(key)
}

export function scheduleReconnect(
	ctx: { timers: TopicTimers; attempts: number },
	backoff: RetryBackoff,
	reconnect: () => void
): void {
	let current = ctx.timers.get(backoff.which)
	let pending = current instanceof RetryTimer ? current.retryAt : undefined

	// A late rejection must not redraw jitter or shorten the watchdog's backoff.
	let retryAt = Math.max(
		pending ?? performance.now() + backoffDelay(ctx.attempts),
		backoff.retryAt ?? 0
	)

	if (pending === retryAt) {
		return
	}

	clearTimer(ctx.timers, backoff.which)

	let retry = new RetryTimer(
		retryAt,
		() => {
			ctx.timers.delete(backoff.which)

			reconnect()
		},
		{ ref: false }
	)

	ctx.timers.set(backoff.which, retry)
}
