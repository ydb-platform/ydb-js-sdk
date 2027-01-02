import { StatusIds_StatusCode } from '@ydbjs/api/operation'
import { YDBError } from '@ydbjs/error'
import { isRetryableError, isRetryableStreamError } from '@ydbjs/retry'
import { getRpcRetryInfo } from '@ydbjs/retry/grpc'
import { ClientError, Status } from 'nice-grpc'

export function isRetryableTopicError(error: unknown, retryOnSchemeError = false): boolean {
	if (error === undefined || error === null) {
		return true
	}

	if (error instanceof ClientError && error.code === Status.DEADLINE_EXCEEDED) {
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

export type RetryTimer = { which: 'retry_backoff'; serverAt?: number; policyAt?: number }

export function retryTimer(error: unknown, policyAt?: number): RetryTimer {
	let info = getRpcRetryInfo(error)
	return {
		which: 'retry_backoff',
		...(info && { serverAt: info.retryAt }),
		...(policyAt !== undefined && { policyAt }),
	}
}

export function createRetryDelay() {
	let retryAt = 0
	return (attempts: number, pending: boolean, timer: RetryTimer) => {
		let now = performance.now()
		// The init watchdog may already have selected a jittered deadline.
		let policy = timer.policyAt ?? (pending ? retryAt : now + backoffDelay(attempts))
		let next = Math.max(policy, timer.serverAt ?? 0)
		if (pending && next <= retryAt) return undefined
		retryAt = next
		return Math.max(0, Math.ceil(next - now))
	}
}
