import { fromBinary } from '@bufbuild/protobuf'
import type { Any } from '@bufbuild/protobuf/wkt'

import type { RetryInfo } from './gen/google/rpc/error_details_pb.js'
import { StatusSchema } from './gen/google/rpc/status_pb.js'

export function readStatusDetails(code: number, bytes: Uint8Array): Any[] {
	try {
		let status = fromBinary(StatusSchema, bytes)

		if (status.code === code) {
			return status.details
		}
	} catch {
		// Invalid optional details must not replace the peer's gRPC status.
	}

	return []
}

// google.protobuf.Duration permits up to 10,000 years and a fractional second.
let MAX_DURATION_SECONDS = 315_576_000_000n

export function longestRetryDelay(hints: Iterable<RetryInfo>): number | undefined {
	let longest: number | undefined

	for (let { retryDelay } of hints) {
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
