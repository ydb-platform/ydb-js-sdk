import { create, toBinary } from '@bufbuild/protobuf'
import { DiscoveryServiceDefinition } from '@ydbjs/api/discovery'
import { IssueMessageSchema } from '@ydbjs/api/operation'
import { isServiceError } from '@ydbjs/error'
import { RpcError, RpcStatusSchema, Server, Status } from '@ydbjs/grpc'
import { expect, test, vi } from 'vitest'

import { statusDetails } from '../../../tests/rpc/grpc-status.ts'
import { Driver } from './driver.ts'

test.for([
	{ name: 'stopping node', bytes: statusDetails(2005, 1n, 1), code: 2005, delay: 1001 },
	{ name: 'overload', bytes: statusDetails(2006, 1n, 1), code: 2006, delay: 1001 },
	{
		name: 'multiple hints',
		bytes: Uint8Array.of(...statusDetails(2006, 1n, 1), ...statusDetails(9999, 0n, 5)),
		code: 2006,
		delay: 1001,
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
	{
		name: 'unknown issue with standard retry info',
		bytes: statusDetails(9999, 1n, 1),
		code: 9999,
		delay: 1001,
	},
	{ name: 'truncated status', bytes: statusDetails(2005).subarray(0, -1) },
	{ name: 'negative delay', bytes: statusDetails(2006, -1n), code: 2006 },
	{
		name: 'invalid nanos',
		bytes: statusDetails(2005, 1n, 1_000_000_000),
		code: 2005,
	},
])(
	'preserves the RPC error and reports retry information for $name',
	async ({ bytes, code, status = Status.RESOURCE_EXHAUSTED, delay }, tc) => {
		using server = new Server()

		server.add(DiscoveryServiceDefinition, {
			async whoAmI(_request, context) {
				if (bytes) {
					context.setTrailer({ 'grpc-status-details-bin': bytes })
				}

				throw new RpcError(status, 'busy')
			},
		})

		let port = await server.listen()
		using driver = new Driver(`grpc://127.0.0.1:${port}/local`, {
			'ydb.sdk.enable_discovery': false,
		})
		let client = driver.createClient(DiscoveryServiceDefinition)

		// A trailers-only response carries the status before either observer runs.
		using clock = vi.spyOn(performance, 'now').mockReturnValue(100)
		let onHeader = () => clock.mockReturnValue(500)
		let onTrailer = vi.fn(() => {
			clock.mockReturnValue(900)
		})

		let error = await client
			.whoAmI({}, { onHeader, onTrailer, signal: tc.signal })
			.catch((cause: unknown) => cause)

		expect(error).toBeInstanceOf(RpcError)

		if (!isServiceError(error)) {
			throw error
		}

		expect(error).toMatchObject({ code: status, details: 'busy' })
		expect(error.metadata['grpc-status-details-bin']).toEqual(
			bytes ? Buffer.from(bytes) : undefined
		)
		expect(onTrailer).toHaveBeenCalledExactlyOnceWith(error.metadata)
		expect(error.retryAt).toBe(delay === undefined ? undefined : 100 + delay)

		let [issue] = error.unpackDetails?.(IssueMessageSchema) ?? []

		expect(issue?.issueCode).toBe(code)
	}
)
