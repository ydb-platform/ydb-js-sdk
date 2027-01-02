import { fromBinary } from '@bufbuild/protobuf'
import { type Any, type Duration, anyUnpack } from '@bufbuild/protobuf/wkt'
import { IssueMessageSchema, RetryInfoSchema, RpcStatusSchema } from '@ydbjs/api/operation'
import { RpcError, type RpcStatus, Status } from '@ydbjs/grpc'

export interface ServiceError extends RpcError {
	readonly issueCode?: number
	readonly retryDelayMs?: number
	/** Earliest retry on the performance.now() clock. */
	readonly retryAt?: number
}

export function createRpcError(status: RpcStatus): ServiceError {
	let { code, details, metadata } = status
	let error = new RpcError(code, details, metadata)
	if (code !== Status.RESOURCE_EXHAUSTED) return error

	let bytes = metadata['grpc-status-details-bin']
	if (!(bytes instanceof Uint8Array)) return error

	let receivedAt = performance.now()
	try {
		let rejection = fromBinary(RpcStatusSchema, bytes)
		if (rejection.code !== code) return error
		let issueCode = transientIssueCode(rejection.details)
		if (issueCode === undefined) return error
		let retryDelayMs = longestRetryDelay(rejection.details)
		if (retryDelayMs === undefined) return error

		return Object.assign(error, { issueCode, retryDelayMs, retryAt: receivedAt + retryDelayMs })
	} catch {
		// Malformed optional details must not replace the status returned by the peer.
		return error
	}
}

// ydb-platform/ydb#64025 identifies temporary refusals by YDB issue code.
let KIKIMR_TEMPORARILY_UNAVAILABLE = 2005
let KIKIMR_OVERLOADED = 2006

function transientIssueCode(details: Any[]): number | undefined {
	for (let detail of details) {
		let issue = anyUnpack(detail, IssueMessageSchema)
		if (!issue) continue
		let code = issue.issueCode
		if (code === KIKIMR_TEMPORARILY_UNAVAILABLE || code === KIKIMR_OVERLOADED) return code
	}
	return undefined
}

// google.protobuf.Duration permits up to 10,000 years and a fractional second.
let MAX_DURATION_SECONDS = 315_576_000_000n

function minimumDelayMs({ seconds, nanos }: Duration): number | undefined {
	if (seconds < 0n || seconds > MAX_DURATION_SECONDS) return undefined
	if (nanos < 0 || nanos >= 1_000_000_000) return undefined

	// durationMs() rounds to nearest, which can undercut a minimum by a fraction of a millisecond.
	return Number(seconds) * 1000 + Math.ceil(nanos / 1_000_000)
}

function longestRetryDelay(details: Any[]): number | undefined {
	let longest: number | undefined
	for (let detail of details) {
		let duration = anyUnpack(detail, RetryInfoSchema)?.retryDelay
		if (!duration) continue
		let delay = minimumDelayMs(duration)
		if (delay !== undefined) longest = Math.max(longest ?? 0, delay)
	}
	return longest
}
