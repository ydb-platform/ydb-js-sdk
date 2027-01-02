import { create, toBinary } from '@bufbuild/protobuf'
import { anyPack } from '@bufbuild/protobuf/wkt'
import { IssueMessageSchema, RetryInfoSchema, RpcStatusSchema } from '@ydbjs/api/operation'
import { rpcRetryInfoMiddleware } from '@ydbjs/retry/grpc'
import { ClientError, Metadata, Status } from 'nice-grpc'

export function statusDetails(code: number, seconds = 1n, nanos = 0): Uint8Array {
	let issue = anyPack(IssueMessageSchema, create(IssueMessageSchema, { issueCode: code }))
	let retry = anyPack(
		RetryInfoSchema,
		create(RetryInfoSchema, { retryDelay: { seconds, nanos } })
	)

	return toBinary(
		RpcStatusSchema,
		create(RpcStatusSchema, {
			code: Status.RESOURCE_EXHAUSTED,
			details: code === 2005 ? [issue, retry] : [retry, issue],
		})
	)
}

// Exercise the driver's trailer handling without opening a socket under a fake clock.
export async function overloadedError(delayMs: number): Promise<ClientError> {
	let bytes = statusDetails(
		2006,
		BigInt(Math.floor(delayMs / 1000)),
		(delayMs % 1000) * 1_000_000
	)

	let error = new ClientError('/test', Status.RESOURCE_EXHAUSTED, 'busy')

	let call = rpcRetryInfoMiddleware(
		{
			method: { path: error.path, requestStream: false, responseStream: false, options: {} },
			request: {},
			requestStream: false,
			responseStream: false,
			async *next(_request, options) {
				options.onTrailer?.(Metadata().set('grpc-status-details-bin', bytes))
				yield await Promise.reject(error)
			},
		},
		{}
	)

	try {
		await call.next()
	} catch (cause) {
		if (cause === error) {
			return error
		}

		throw cause
	}

	throw new Error('Expected the server rejection')
}
