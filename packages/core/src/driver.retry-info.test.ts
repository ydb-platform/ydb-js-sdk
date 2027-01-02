import { create, toBinary } from '@bufbuild/protobuf'
import { RpcStatusSchema } from '@ydbjs/api/operation'
import { DiscoveryServiceDefinition } from '@ydbjs/api/discovery'
import { isServiceError } from '@ydbjs/error'
import { RpcError, Server, Status } from '@ydbjs/grpc'
import { expect, test, vi } from 'vitest'

import { statusDetails } from '../../../tests/rpc/grpc-status.ts'
import { Driver } from './driver.ts'

test.for([
	{ name: 'stopping node', bytes: statusDetails(2005, 1n, 1), code: 2005 },
	{ name: 'overload', bytes: statusDetails(2006, 1n, 1), code: 2006 },
	{
		name: 'multiple hints',
		bytes: Uint8Array.of(...statusDetails(2006, 1n, 1), ...statusDetails(9999, 0n, 5)),
		code: 2006,
	},
	{ name: 'legacy response', bytes: undefined },
	{ name: 'different gRPC code', bytes: statusDetails(2006), status: Status.UNAVAILABLE },
	{
		name: 'different trailer status',
		bytes: Uint8Array.of(
			...statusDetails(2006),
			...toBinary(RpcStatusSchema, create(RpcStatusSchema, { code: Status.UNAVAILABLE }))
		),
	},
	{ name: 'unknown issue', bytes: statusDetails(9999) },
	{ name: 'truncated status', bytes: statusDetails(2005).subarray(0, -1) },
	{ name: 'negative delay', bytes: statusDetails(2006, -1n) },
	{ name: 'invalid nanos', bytes: statusDetails(2005, 1n, 1_000_000_000) },
])(
	'preserves the RPC error and reports retry information for $name',
	async ({ bytes, code, status = Status.RESOURCE_EXHAUSTED }, tc) => {
		using server = new Server()
		server.add(DiscoveryServiceDefinition, {
			async whoAmI(_request, context) {
				if (bytes) context.setTrailer({ 'grpc-status-details-bin': bytes })
				throw new RpcError(status, 'busy')
			},
		})
		let port = await server.listen()
		using driver = new Driver(`grpc://127.0.0.1:${port}/local`, {
			'ydb.sdk.enable_discovery': false,
		})
		let client = driver.createClient(DiscoveryServiceDefinition)
		// Time spent in the caller's trailer handler counts toward the delay.
		using clock = vi.spyOn(performance, 'now').mockReturnValue(100)
		let onTrailer = vi.fn(() => {
			clock.mockReturnValue(900)
		})
		let error = await client
			.whoAmI({}, { onTrailer, signal: tc.signal })
			.catch((cause: unknown) => cause)
		expect(error).toBeInstanceOf(RpcError)
		if (!isServiceError(error)) throw error
		expect(error).toMatchObject({ code: status, details: 'busy' })
		expect(error.metadata['grpc-status-details-bin']).toEqual(
			bytes ? Buffer.from(bytes) : undefined
		)
		expect(onTrailer).toHaveBeenCalledExactlyOnceWith(error.metadata)
		expect(error.issueCode).toBe(code)
		expect(error.retryDelayMs).toBe(code ? 1001 : undefined)
		expect(error.retryAt).toBe(code ? 1101 : undefined)
	}
)
