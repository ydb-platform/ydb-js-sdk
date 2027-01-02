import { create, toBinary } from '@bufbuild/protobuf'
import { BinaryWriter, WireType } from '@bufbuild/protobuf/wire'
import { AnySchema, DurationSchema, anyPack } from '@bufbuild/protobuf/wkt'
import { IssueMessageSchema } from '@ydbjs/api/operation'
import { Status } from 'nice-grpc'

// Wire shape emitted by ydb-platform/ydb#64025. Exercise both orders of Status.details.
export function statusDetails(code: number, seconds = 1n, nanos = 250_000_001): Uint8Array {
	let duration = toBinary(DurationSchema, create(DurationSchema, { seconds, nanos }))
	return rawStatus(
		code,
		new BinaryWriter().tag(1, WireType.LengthDelimited).bytes(duration).finish()
	)
}

export function rawStatus(code: number | null, retryBytes: Uint8Array | null): Uint8Array {
	let issue =
		code === null
			? undefined
			: anyPack(IssueMessageSchema, create(IssueMessageSchema, { issueCode: code }))
	let retry =
		retryBytes &&
		create(AnySchema, {
			typeUrl: 'type.googleapis.com/google.rpc.RetryInfo',
			value: retryBytes,
		})
	let unknown = create(AnySchema, { typeUrl: 'type.googleapis.com/google.rpc.Help' })
	let writer = new BinaryWriter().tag(1, WireType.Varint).int32(Status.RESOURCE_EXHAUSTED)
	for (let part of code === 2005 ? [issue, unknown, retry] : [retry, unknown, issue]) {
		if (!part) continue
		writer.tag(3, WireType.LengthDelimited).bytes(toBinary(AnySchema, part))
	}
	return writer.finish()
}

// Neither an opt-in retry nor a custom backoff should turn these into a fast replay.
export const unsafeRetries = [
	{ details: 'busy', seconds: 2_147_484n, delay: 0 },
	{ details: 'busy', seconds: 1n, delay: 3_000_000_000 },
	{ details: 'busy', seconds: 1n, delay: Number.NaN },
	{ details: 'Received message larger than max (1025 vs. 1024)', seconds: null, delay: 0 },
	{ details: 'Attempted to send message with a size larger than 1024', seconds: null, delay: 0 },
]
