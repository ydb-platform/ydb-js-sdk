import type { DescMessage, MessageShape } from '@bufbuild/protobuf'
import { type Any, anyUnpack } from '@bufbuild/protobuf/wkt'

import { RetryInfoSchema } from './gen/google/rpc/error_details_pb.js'
import { longestRetryDelay, readStatusDetails } from './status-details.js'
import type { Metadata, RpcStatus } from './types.js'

export enum Status {
	OK = 0,
	CANCELLED = 1,
	UNKNOWN = 2,
	INVALID_ARGUMENT = 3,
	DEADLINE_EXCEEDED = 4,
	NOT_FOUND = 5,
	ALREADY_EXISTS = 6,
	PERMISSION_DENIED = 7,
	RESOURCE_EXHAUSTED = 8,
	FAILED_PRECONDITION = 9,
	ABORTED = 10,
	OUT_OF_RANGE = 11,
	UNIMPLEMENTED = 12,
	INTERNAL = 13,
	UNAVAILABLE = 14,
	DATA_LOSS = 15,
	UNAUTHENTICATED = 16,
}

export class RpcError extends Error implements RpcStatus {
	readonly code: number
	readonly details: string
	readonly metadata: Metadata
	readonly #messages?: readonly Any[]

	/** Earliest retry on the performance.now() clock. */
	readonly retryAt?: number

	constructor(code: number, details: string, metadata: Metadata = {}, options?: ErrorOptions) {
		super(details, options)
		this.name = 'RpcError'
		this.code = code
		this.details = details
		this.metadata = metadata

		let bytes = metadata['grpc-status-details-bin']

		if (!(bytes instanceof Uint8Array)) {
			return
		}

		let receivedAt = performance.now()
		this.#messages = readStatusDetails(code, bytes)

		let retryDelayMs = longestRetryDelay(this.unpackDetails(RetryInfoSchema))

		if (retryDelayMs !== undefined) {
			this.retryAt = receivedAt + retryDelayMs
		}
	}

	*unpackDetails<T extends DescMessage>(schema: T): IterableIterator<MessageShape<T>> {
		for (let detail of this.#messages ?? []) {
			let message

			try {
				message = anyUnpack(detail, schema)
			} catch {
				// A malformed Any must not hide valid messages in the same status.
				continue
			}

			if (message) {
				yield message
			}
		}
	}
}

/** A local codec, framing, or protocol validation failure. */
export class ProtocolError extends RpcError {
	override name = 'ProtocolError'
}

/** An HTTP or HTTP/2 failure without a terminal gRPC service status. */
export class TransportError extends RpcError {
	override name = 'TransportError'
}

export class MessageSizeError extends ProtocolError {
	readonly direction: 'request' | 'response'
	readonly limit: number

	constructor(direction: 'request' | 'response', limit: number, options?: ErrorOptions) {
		super(Status.RESOURCE_EXHAUSTED, `${direction} message exceeds ${limit} bytes`, {}, options)
		this.name = 'MessageSizeError'
		this.direction = direction
		this.limit = limit
	}
}
