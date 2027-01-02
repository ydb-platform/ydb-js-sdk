import { fromBinary } from '@bufbuild/protobuf'
import { anyUnpack } from '@bufbuild/protobuf/wkt'
import { IssueMessageSchema, RetryInfoSchema, RpcStatusSchema } from '@ydbjs/api/operation'
import { ClientError, type ClientMiddleware, Status } from 'nice-grpc'

export type RpcRetryInfo = Readonly<{
	issueCode: number
	retryDelayMs: number
	/** Earliest retry on the performance.now() clock, including time spent unwinding the attempt. */
	retryAt: number
}>

// The driver and the caller may resolve different copies of @ydbjs/retry.
let key = Symbol.for('@ydbjs/retry/rpc-info')

export function getRpcRetryInfo(error: unknown): RpcRetryInfo | undefined {
	if (!(error instanceof ClientError)) return undefined
	return (error as ClientError & { [key: symbol]: RpcRetryInfo | undefined })[key]
}

function decode(bytes: Uint8Array, receivedAt: number): RpcRetryInfo | undefined {
	let status = fromBinary(RpcStatusSchema, bytes)
	if (status.code !== Status.RESOURCE_EXHAUSTED) return undefined

	let issueCode: number | undefined
	let retryDelayMs: number | undefined
	for (let detail of status.details) {
		let code = anyUnpack(detail, IssueMessageSchema)?.issueCode
		// ydb-platform/ydb#64025: temporarily unavailable or overloaded.
		if (code === 2005 || code === 2006) issueCode ??= code
		let delay = anyUnpack(detail, RetryInfoSchema)?.retryDelay
		if (!delay) continue
		let { seconds, nanos } = delay
		if (seconds < 0n || seconds > 315_576_000_000n || nanos < 0 || nanos >= 1_000_000_000)
			continue
		let ms = Number(seconds) * 1000 + Math.ceil(nanos / 1_000_000)
		retryDelayMs = Math.max(retryDelayMs ?? 0, ms)
	}
	if (issueCode === undefined || retryDelayMs === undefined) return undefined
	return Object.freeze({ issueCode, retryDelayMs, retryAt: receivedAt + retryDelayMs })
}

export let rpcRetryInfoMiddleware: ClientMiddleware = async function* (call, options) {
	let info: RpcRetryInfo | undefined
	try {
		return yield* call.next(call.request, {
			...options,
			onTrailer(trailer) {
				let bytes = trailer.get('grpc-status-details-bin')
				if (bytes) {
					try {
						info = decode(bytes, performance.now())
					} catch {
						// Invalid optional details must not replace the RPC error.
					}
				}
				options.onTrailer?.(trailer)
			},
		})
	} catch (error) {
		if (info && error instanceof ClientError && error.code === Status.RESOURCE_EXHAUSTED) {
			// A second middleware installation must preserve the first deadline.
			Reflect.defineProperty(error, key, { value: info })
		}
		throw error
	}
}
