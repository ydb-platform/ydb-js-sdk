import { StatusIds_StatusCode } from '@ydbjs/api/operation'
import { YDBError } from '@ydbjs/error'
import { isRetryableError, isRetryableStreamError } from '@ydbjs/retry'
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
