import { fromBinary } from '@bufbuild/protobuf'
import { type Any, type Duration, anyUnpack } from '@bufbuild/protobuf/wkt'
import { IssueMessageSchema, RetryInfoSchema, RpcStatusSchema } from '@ydbjs/api/operation'
import { ClientError, type ClientMiddleware, Status } from 'nice-grpc'

export type RpcRetryInfo = Readonly<{
	issueCode: number
	retryDelayMs: number
	/** Earliest retry on the performance.now() clock. */
	retryAt: number
}>

// A driver and its caller may resolve different copies of @ydbjs/retry.
let retryInfoKey = Symbol.for('@ydbjs/retry/rpc-info')

export function getRpcRetryInfo(error: unknown): RpcRetryInfo | undefined {
	if (!(error instanceof ClientError)) return undefined
	return Reflect.get(error, retryInfoKey) as RpcRetryInfo | undefined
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

function readRetryInfo(bytes: Uint8Array, receivedAt: number): RpcRetryInfo | undefined {
	try {
		let status = fromBinary(RpcStatusSchema, bytes)
		if (status.code !== Status.RESOURCE_EXHAUSTED) return undefined

		let issueCode = transientIssueCode(status.details)
		if (issueCode === undefined) return undefined
		let retryDelayMs = longestRetryDelay(status.details)
		if (retryDelayMs === undefined) return undefined

		return Object.freeze({ issueCode, retryDelayMs, retryAt: receivedAt + retryDelayMs })
	} catch {
		// A malformed optional trailer must not replace the transport error.
		return undefined
	}
}

export let rpcRetryInfoMiddleware: ClientMiddleware = async function* (call, options) {
	let info: RpcRetryInfo | undefined
	try {
		return yield* call.next(call.request, {
			...options,
			onTrailer(trailer) {
				let bytes = trailer.get('grpc-status-details-bin')
				if (bytes) info = readRetryInfo(bytes, performance.now())
				options.onTrailer?.(trailer)
			},
		})
	} catch (error) {
		if (info && error instanceof ClientError && error.code === Status.RESOURCE_EXHAUSTED) {
			Reflect.defineProperty(error, retryInfoKey, { value: info })
		}
		throw error
	}
}
