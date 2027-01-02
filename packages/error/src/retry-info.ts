import { fromBinary } from '@bufbuild/protobuf'
import { BinaryReader, WireType } from '@bufbuild/protobuf/wire'
import { AnySchema, DurationSchema, anyIs, anyUnpack } from '@bufbuild/protobuf/wkt'
import { IssueMessageSchema } from '@ydbjs/api/operation'

type RpcRetryInfo = Readonly<{ issueCode: number; retryDelayMs: number }>

// A driver and its caller may resolve different copies of @ydbjs/error.
let infoKey = Symbol.for('@ydbjs/error/rpcRetryInfo')

export function getRpcRetryInfo(error: unknown): RpcRetryInfo | undefined {
	if (!(error instanceof Error)) return undefined
	return (error as Error & { [key: symbol]: RpcRetryInfo | undefined })[infoKey]
}

// google.rpc.RetryInfo.retry_delay is a Duration. Node timers truncate fractions.
function readDelay(value: Uint8Array): number | undefined {
	let reader = new BinaryReader(value)
	let delayMs: number | undefined
	while (reader.pos < reader.len) {
		let [field, wire] = reader.tag()
		if (field !== 1 || wire !== WireType.LengthDelimited) {
			reader.skip(wire, field)
			continue
		}
		let { seconds, nanos } = fromBinary(DurationSchema, reader.bytes())
		if (seconds < 0n || seconds > 315_576_000_000n || nanos < 0 || nanos >= 1_000_000_000) {
			return undefined
		}
		delayMs = Number(seconds) * 1000 + Math.ceil(nanos / 1_000_000)
	}
	return delayMs
}

// ydb-platform/ydb#64025 sends a google.rpc.Status in grpc-status-details-bin.
// Only keep the two diagnostic numbers, never the trailer or the server's text.
export function attachRpcRetryInfo(error: Error & { code: number }, bytes: Uint8Array): void {
	try {
		let reader = new BinaryReader(bytes)
		let status: number | undefined
		let issueCode: number | undefined
		let retryDelayMs: number | undefined
		while (reader.pos < reader.len) {
			let [field, wire] = reader.tag()
			if (field === 1 && wire === WireType.Varint) {
				status = reader.int32()
			} else if (field === 3 && wire === WireType.LengthDelimited) {
				let detail = fromBinary(AnySchema, reader.bytes())
				if (anyIs(detail, 'google.rpc.RetryInfo')) {
					let delay = readDelay(detail.value)
					if (delay !== undefined) retryDelayMs = Math.max(retryDelayMs ?? 0, delay)
				} else if (anyIs(detail, IssueMessageSchema)) {
					issueCode = anyUnpack(detail, IssueMessageSchema)?.issueCode
				}
			} else {
				reader.skip(wire, field)
			}
		}
		if (status !== error.code || retryDelayMs === undefined) return
		// KIKIMR_TEMPORARILY_UNAVAILABLE or KIKIMR_OVERLOADED.
		if (issueCode !== 2005 && issueCode !== 2006) return
		Object.defineProperty(error, infoKey, {
			value: Object.freeze({ issueCode, retryDelayMs }),
		})
	} catch {
		// A malformed optional trailer must never replace the transport error.
	}
}
