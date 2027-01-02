import { IssueMessageSchema } from '@ydbjs/api/operation'
import type { RpcError, RpcStatus } from '@ydbjs/grpc'

// A service error can come from an older transport loaded by the application.
export interface ServiceError extends Error, Readonly<RpcStatus> {
	readonly retryAt?: number
	unpackDetails?: RpcError['unpackDetails']
}

export function isServiceError(error: unknown): error is ServiceError {
	return (
		error instanceof Error &&
		'code' in error &&
		typeof error.code === 'number' &&
		'details' in error &&
		typeof error.details === 'string' &&
		'metadata' in error &&
		error.metadata !== null &&
		typeof error.metadata === 'object' &&
		(!('retryAt' in error) ||
			error.retryAt === undefined ||
			typeof error.retryAt === 'number') &&
		(!('unpackDetails' in error) || typeof error.unpackDetails === 'function')
	)
}

// YDB reports these reasons for transient resource exhaustion (ydb-platform/ydb#64025).
let KIKIMR_TEMPORARILY_UNAVAILABLE = 2005
let KIKIMR_OVERLOADED = 2006

export function transientIssueCode(error: ServiceError): number | undefined {
	if (!error.unpackDetails) {
		return undefined
	}

	for (let issue of error.unpackDetails(IssueMessageSchema)) {
		let code = issue.issueCode
		if (code === KIKIMR_TEMPORARILY_UNAVAILABLE || code === KIKIMR_OVERLOADED) {
			return code
		}
	}

	return undefined
}
