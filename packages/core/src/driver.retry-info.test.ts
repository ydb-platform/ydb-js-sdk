import { create, toBinary } from '@bufbuild/protobuf'
import { RpcStatusSchema } from '@ydbjs/api/operation'
import { DiscoveryServiceDefinition } from '@ydbjs/api/discovery'
import { getRpcRetryInfo } from '@ydbjs/retry/grpc'
import { ClientError, ServerError, Status, createServer } from 'nice-grpc'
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
		let server = createServer()
		tc.onTestFinished(() => server.forceShutdown())
		server.add(
			{ whoAmI: DiscoveryServiceDefinition.whoAmI },
			{
				async whoAmI(_request, context) {
					if (bytes) context.trailer.set('grpc-status-details-bin', bytes)
					throw new ServerError(status, 'busy')
				},
			}
		)
		let port = await server.listen('127.0.0.1:0')
		using driver = new Driver(`grpc://127.0.0.1:${port}/local`, {
			'ydb.sdk.enable_discovery': false,
		})
		let client = driver.createClient(DiscoveryServiceDefinition)
		let onTrailer = vi.fn()
		let error = await client
			.whoAmI({}, { onTrailer, signal: tc.signal })
			.catch((cause: unknown) => cause)
		expect(error).toBeInstanceOf(ClientError)
		expect(error).toMatchObject({ code: status, details: 'busy' })
		expect(onTrailer).toHaveBeenCalledOnce()
		expect(onTrailer.mock.calls[0]![0].get('grpc-status-details-bin')).toEqual(
			bytes ? Buffer.from(bytes) : undefined
		)
		let info = getRpcRetryInfo(error)
		expect(info?.issueCode).toBe(code)
		expect(info?.retryDelayMs).toBe(code ? 1001 : undefined)
	}
)
