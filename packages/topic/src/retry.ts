import { StatusIds_StatusCode } from '@ydbjs/api/operation'
import { YDBError, getRpcRetryInfo } from '@ydbjs/error'
import { isRetryableError, isRetryableStreamError } from '@ydbjs/retry'
import { ClientError, Status } from 'nice-grpc'

// Keep the minimum on this timer. lastError can outlive a reconnect attempt.
export function retryTimer(error: unknown) {
	let info = getRpcRetryInfo(error)
	return {
		which: 'retry_backoff' as const,
		...(info && { minimumDelayMs: info.retryDelayMs }),
	}
}

// The v6 writer accepts a custom retry policy, including an unconditional retry.
export function canScheduleWriterRetry(error: unknown, delay: number): boolean {
	if (!(error instanceof ClientError) || error.code !== Status.RESOURCE_EXHAUSTED) return true
	if (!isRetryableError(error)) return false
	return !getRpcRetryInfo(error) || (Number.isFinite(delay) && delay <= 2_147_483_647)
}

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
