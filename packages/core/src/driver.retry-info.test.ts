import { once } from 'node:events'

import { create, toBinary } from '@bufbuild/protobuf'
import { anyPack } from '@bufbuild/protobuf/wkt'
import { abortable, withResolvers } from '@ydbjs/abortable'
import { RpcStatusSchema, StatusIds_StatusCode } from '@ydbjs/api/operation'
import { DiscoveryServiceDefinition, ListEndpointsResultSchema } from '@ydbjs/api/discovery'
import { getRpcRetryInfo } from '@ydbjs/retry/grpc'
import { ClientError, type Metadata, ServerError, Status, createServer } from 'nice-grpc'
import { expect, test, vi } from 'vitest'

import { statusDetails } from '../../../tests/rpc/grpc-status.ts'
import { Driver } from './driver.ts'
import { addClientMiddleware } from './middleware.ts'

let malformedHint = toBinary(
	RpcStatusSchema,
	create(RpcStatusSchema, {
		code: Status.RESOURCE_EXHAUSTED,
		details: [
			{ typeUrl: 'type.googleapis.com/google.rpc.RetryInfo', value: Uint8Array.of(10, 1) },
		],
	})
)

test.for([
	{ name: 'stopping node', bytes: statusDetails(2005, 1n, 1), code: 2005 },
	{ name: 'overload', bytes: statusDetails(2006, 1n, 1), code: 2006 },
	{
		name: 'multiple hints',
		bytes: Uint8Array.of(...statusDetails(2006, 1n, 1), ...statusDetails(9999, 0n, 5)),
		code: 2006,
	},
	{
		name: 'malformed hint before valid details',
		bytes: Uint8Array.of(...malformedHint, ...statusDetails(2006, 1n, 1)),
		code: 2006,
	},
	{
		name: 'malformed hint after valid details',
		bytes: Uint8Array.of(...statusDetails(2005, 1n, 1), ...malformedHint),
		code: 2005,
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
					if (bytes) {
						context.trailer.set('grpc-status-details-bin', bytes)
					}

					throw new ServerError(status, 'busy')
				},
			}
		)

		let port = await server.listen('127.0.0.1:0')
		using driver = new Driver(`grpc://127.0.0.1:${port}/local`, {
			'ydb.sdk.enable_discovery': false,
		})
		let client = driver.createClient(DiscoveryServiceDefinition)

		using clock = vi.spyOn(performance, 'now').mockReturnValue(100)
		let onTrailer = vi.fn((_trailer: Metadata) => {
			clock.mockReturnValue(900)
		})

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
		expect(info?.retryAt).toBe(code ? 1101 : undefined)
	}
)

test('a background discovery timeout cannot discard a longer server minimum', async (tc) => {
	// Hold the rejected RPC in application middleware until the round expires.
	using cleanup = addClientMiddleware(async function* (call, options) {
		try {
			return yield* call.next(call.request, options)
		} catch (error) {
			if (options.signal && !options.signal.aborted) {
				await once(options.signal, 'abort', { signal: tc.signal })
			}

			throw error
		}
	})
	void cleanup

	let requests: number[] = []
	let refreshed = withResolvers<void>()

	let server = createServer()
	tc.onTestFinished(() => server.forceShutdown())

	server.add(
		{ listEndpoints: DiscoveryServiceDefinition.listEndpoints },
		{
			async listEndpoints(_request, context) {
				requests.push(performance.now())

				if (requests.length === 2) {
					context.trailer.set('grpc-status-details-bin', statusDetails(2006))
					throw new ServerError(Status.RESOURCE_EXHAUSTED, 'busy')
				}

				if (requests.length === 3) {
					refreshed.resolve()
				}

				let result = create(ListEndpointsResultSchema, {
					endpoints: [{ nodeId: 1, address: '127.0.0.1', port }],
				})

				return {
					operation: {
						ready: true,
						status: StatusIds_StatusCode.SUCCESS,
						result: anyPack(ListEndpointsResultSchema, result),
					},
				}
			},
		}
	)

	let port = await server.listen('127.0.0.1:0')
	using driver = new Driver(`grpc://127.0.0.1:${port}/local`, {
		'ydb.sdk.discovery_interval_ms': 400,
		'ydb.sdk.discovery_timeout_ms': 300,
	})

	await driver.ready(tc.signal)
	await abortable(tc.signal, refreshed.promise)

	expect(requests[2]! - requests[1]!).toBeGreaterThanOrEqual(1000)
})
