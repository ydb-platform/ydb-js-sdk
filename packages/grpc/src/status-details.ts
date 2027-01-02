import { fromBinary } from '@bufbuild/protobuf'
import { type Any, type Duration, anyUnpack } from '@bufbuild/protobuf/wkt'

import { RetryInfoSchema } from './gen/google/rpc/error_details_pb.js'
import { StatusSchema } from './gen/google/rpc/status_pb.js'

export function readStatusDetails(code: number, bytes: Uint8Array) {
	try {
		let status = fromBinary(StatusSchema, bytes)
		if (status.code !== code) return undefined

		return { details: status.details, delay: longestRetryDelay(status.details) }
	} catch {
		// Invalid optional details must not replace the peer's gRPC status.
		return undefined
	}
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
