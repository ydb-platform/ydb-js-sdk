import { type DescMessage, fromBinary } from '@bufbuild/protobuf'
import { type Any, anyUnpack } from '@bufbuild/protobuf/wkt'
import { IssueMessageSchema, RetryInfoSchema, RpcStatusSchema } from '@ydbjs/api/operation'
import { type CallOptions, ClientError, type ClientMiddleware, Status } from 'nice-grpc'

export type RpcRetryInfo = Readonly<{
	issueCode: number
	/** Earliest retry on the performance.now() clock. */
	retryAt: number
}>

// A driver and its caller may resolve different copies of @ydbjs/retry.
let retryInfoKey = Symbol.for('@ydbjs/retry/rpc-info')

export function getRpcRetryInfo(error: unknown): RpcRetryInfo | undefined {
	if (!(error instanceof ClientError)) {
		return undefined
	}

	return Reflect.get(error, retryInfoKey) as RpcRetryInfo | undefined
}

function unpack<T extends DescMessage>(detail: Any, schema: T) {
	try {
		return anyUnpack(detail, schema)
	} catch {
		// A malformed Any must not hide valid messages in the same status.
		return undefined
	}
}

// ydb-platform/ydb#64025 identifies temporary refusals by YDB issue code.
let YDB_TEMPORARILY_UNAVAILABLE = 2005
let YDB_OVERLOADED = 2006

function transientIssueCode(details: Any[]): number | undefined {
	for (let detail of details) {
		let code = unpack(detail, IssueMessageSchema)?.issueCode

		if (code === YDB_TEMPORARILY_UNAVAILABLE || code === YDB_OVERLOADED) {
			return code
		}
	}

	return undefined
}

// google.protobuf.Duration permits up to 10,000 years and a fractional second.
let MAX_DURATION_SECONDS = 315_576_000_000n

function longestRetryDelay(details: Any[]): number | undefined {
	let longest: number | undefined

	for (let detail of details) {
		let retryDelay = unpack(detail, RetryInfoSchema)?.retryDelay

		if (!retryDelay) {
			continue
		}

		let { seconds, nanos } = retryDelay

		if (seconds < 0n || seconds > MAX_DURATION_SECONDS || nanos < 0 || nanos >= 1_000_000_000) {
			continue
		}

		// durationMs() rounds to nearest, which can undercut the server minimum.
		let ms = Number(seconds) * 1000 + Math.ceil(nanos / 1_000_000)
		longest = Math.max(longest ?? 0, ms)
	}

	return longest
}

function readRetryInfo(bytes: Uint8Array, receivedAt: number): RpcRetryInfo | undefined {
	let status

	try {
		status = fromBinary(RpcStatusSchema, bytes)
	} catch {
		// A malformed optional trailer must not replace the transport error.
		return undefined
	}

	if (status.code !== Status.RESOURCE_EXHAUSTED) {
		return undefined
	}

	let issueCode = transientIssueCode(status.details)
	let retryDelayMs = longestRetryDelay(status.details)

	if (issueCode === undefined || retryDelayMs === undefined) {
		return undefined
	}

	return Object.freeze({ issueCode, retryAt: receivedAt + retryDelayMs })
}

let retryStateKey = Symbol.for('@ydbjs/retry/rpc-state')
type RpcCallOptions = CallOptions & { [retryStateKey]?: RpcRetryState }

// A watchdog can replace the RPC before application middleware returns its error.
export class RpcRetryState {
	#retryAt: number | undefined

	get retryAt() {
		return this.#retryAt
	}

	options(signal: AbortSignal): RpcCallOptions {
		this.#retryAt = undefined

		return { signal, [retryStateKey]: this }
	}

	record(error: unknown) {
		let info = getRpcRetryInfo(error)

		if (info) {
			this.#retryAt = Math.max(this.#retryAt ?? 0, info.retryAt)
		}
	}
}

export let rpcRetryInfoMiddleware: ClientMiddleware = async function* (
	call,
	options: RpcCallOptions
) {
	let info: RpcRetryInfo | undefined

	try {
		return yield* call.next(call.request, {
			...options,
			onTrailer(trailer) {
				let bytes = trailer.get('grpc-status-details-bin')

				if (bytes) {
					info = readRetryInfo(bytes, performance.now())
				}

				options.onTrailer?.(trailer)
			},
		})
	} catch (error) {
		if (info && error instanceof ClientError && error.code === Status.RESOURCE_EXHAUSTED) {
			Reflect.defineProperty(error, retryInfoKey, { value: info })

			if (!options.signal?.aborted) {
				options[retryStateKey]?.record(error)
			}
		}

		throw error
	}
}
