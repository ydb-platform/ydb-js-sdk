import { create, toBinary } from '@bufbuild/protobuf'
import { anyPack } from '@bufbuild/protobuf/wkt'
import { IssueMessageSchema } from '@ydbjs/api/operation'
import { RetryInfoSchema, RpcError, RpcStatusSchema, Status } from '@ydbjs/grpc'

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

export function overloadedError(delayMs: number) {
	let bytes = statusDetails(
		2006,
		BigInt(Math.floor(delayMs / 1000)),
		(delayMs % 1000) * 1_000_000
	)

	return new RpcError(Status.RESOURCE_EXHAUSTED, 'busy', { 'grpc-status-details-bin': bytes })
}
