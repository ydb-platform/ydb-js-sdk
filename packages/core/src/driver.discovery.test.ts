import {
	DiscoveryServiceDefinition,
	ListEndpointsResponseSchema,
	ListEndpointsResultSchema,
	WhoAmIResponseSchema,
} from '@ydbjs/api/discovery'
import { channel } from 'node:diagnostics_channel'
import { setTimeout as delay } from 'node:timers/promises'

import { create } from '@bufbuild/protobuf'
import { anyPack } from '@bufbuild/protobuf/wkt'
import { StatusIds_StatusCode } from '@ydbjs/api/operation'
import { abortable } from '@ydbjs/abortable'
import { RpcError, Server, Status } from '@ydbjs/grpc'
import { expect, test } from 'vitest'

import { statusDetails } from '../../../tests/rpc/grpc-status.ts'
import { Driver } from './driver.ts'

// Controlled discovery can remove a node while its real RPC remains live.
test.for([false, true])(
	'rediscovery preserves the active call and reroutes new calls (GOAWAY: %s)',
	{ timeout: 10_000 },
	async (goaway, tc) => {
		let entered = Promise.withResolvers<void>()
		let release = Promise.withResolvers<void>()
		await using servers = {
			first: new Server(),
			second: new Server(),
			async [Symbol.asyncDispose]() {
				release.resolve()
				await Promise.all([this.first.close(), this.second.close()])
			},
		}
		let callsOnOriginal = 0
		let endpoints: { nodeId: number; address: string; port: number }[] = []
		servers.first.add(DiscoveryServiceDefinition, {
			async listEndpoints() {
				return create(ListEndpointsResponseSchema, {
					operation: {
						ready: true,
						status: StatusIds_StatusCode.SUCCESS,
						result: anyPack(
							ListEndpointsResultSchema,
							create(ListEndpointsResultSchema, { endpoints })
						),
					},
				})
			},
			async whoAmI() {
				if (++callsOnOriginal === 1) {
					entered.resolve()
					await release.promise
				}
				return create(WhoAmIResponseSchema, { operation: { id: 'original' } })
			},
		})
		servers.second.add(DiscoveryServiceDefinition, {
			async whoAmI() {
				return create(WhoAmIResponseSchema, { operation: { id: 'replacement' } })
			},
		})
		let firstPort = await servers.first.listen('127.0.0.1:0')
		let secondPort = await servers.second.listen('127.0.0.1:0')
		endpoints = [{ nodeId: 1, address: '127.0.0.1', port: firstPort }]
		using driver = new Driver(`grpc://127.0.0.1:${firstPort}/local`, {
			'ydb.sdk.discovery_interval_ms': 200,
			'ydb.sdk.discovery_timeout_ms': 100,
			'ydb.sdk.connection_idle_interval_ms': 10,
			'ydb.sdk.connection_idle_timeout_ms': 0,
		})
		await driver.ready(tc.signal)
		let retired = channel('ydb:driver.connection.retired')
		let onRetired = (event: unknown) => {
			let info = event as { driver: unknown; nodeId: bigint }
			if (info.driver === driver.identity && info.nodeId === 1n) {
				observed.retired = true
			}
		}
		using observed = {
			retired: false,
			[Symbol.dispose]() {
				retired.unsubscribe(onRetired)
			},
		}
		retired.subscribe(onRetired)

		let client = driver.createClient(DiscoveryServiceDefinition)
		let completed = false
		let original = client.whoAmI({}, { signal: tc.signal })
		void original.then(
			() => {
				completed = true
				return true
			},
			() => {
				completed = true
				return true
			}
		)
		await entered.promise
		endpoints = [{ nodeId: 2, address: '127.0.0.1', port: secondPort }]
		await expect.poll(() => observed.retired, { timeout: 5000 }).toBe(true)

		let replacement = await client.whoAmI({}, { signal: tc.signal })
		expect(replacement.operation?.id).toBe('replacement')
		let shutdown = goaway ? servers.first.close() : undefined
		// Let retirement sweeps run after GOAWAY while the existing RPC is still active.
		await delay(100, undefined, { signal: tc.signal })
		expect(completed).toBe(false)
		release.resolve()
		await expect(original).resolves.toMatchObject({ operation: { id: 'original' } })
		await shutdown
	}
)

test('discovery respects the server retry delay during bootstrap and background refresh', async (tc) => {
	using server = new Server()
	let requests: number[] = []
	let refreshed = Promise.withResolvers<void>()

	server.add(DiscoveryServiceDefinition, {
		async listEndpoints(_, context) {
			requests.push(performance.now())

			if (requests.length === 1 || requests.length === 3) {
				context.setTrailer({
					'grpc-status-details-bin': statusDetails(2006, 0n, 400_000_000),
				})

				throw new RpcError(Status.RESOURCE_EXHAUSTED, 'busy')
			}

			if (requests.length === 4) {
				refreshed.resolve()
			}

			return create(ListEndpointsResponseSchema, {
				operation: {
					ready: true,
					status: StatusIds_StatusCode.SUCCESS,
					result: anyPack(
						ListEndpointsResultSchema,
						create(ListEndpointsResultSchema, {
							endpoints: [{ nodeId: 1, address: '127.0.0.1', port }],
						})
					),
				},
			})
		},
	})

	let port = await server.listen('127.0.0.1:0')
	using driver = new Driver(`grpc://127.0.0.1:${port}/local`, {
		'ydb.sdk.discovery_interval_ms': 200,
		'ydb.sdk.discovery_timeout_ms': 150,
	})

	await driver.ready(tc.signal)
	await abortable(tc.signal, refreshed.promise)

	expect(requests[1]! - requests[0]!).toBeGreaterThanOrEqual(400)
	expect(requests[3]! - requests[2]!).toBeGreaterThanOrEqual(400)
})
