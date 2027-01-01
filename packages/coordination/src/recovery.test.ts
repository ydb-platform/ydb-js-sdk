import { create } from '@bufbuild/protobuf'
import { CoordinationServiceDefinition, SessionResponseSchema } from '@ydbjs/api/coordination'
import { StatusIds_StatusCode } from '@ydbjs/api/operation'
import { CoordinationClient } from './client.ts'
import { Driver } from '@ydbjs/core'
import { Server } from '@ydbjs/grpc'
import { expect, test } from 'vitest'

// A controlled peer drops the RPC after the acquire is pending and the watch is armed.
test('reconnect restores a watch and an outstanding semaphore acquisition on the same session', async ({
	signal,
}) => {
	using server = new Server()
	let streams = 0
	let starts: { sessionId: bigint; timeoutMillis: bigint }[] = []
	let attempts: { name: string; count: bigint; data: Uint8Array }[] = []
	let pong = 0n
	let status = StatusIds_StatusCode.SUCCESS
	server.add(CoordinationServiceDefinition, {
		async *session(requests) {
			let stream = ++streams
			for await (let { request } of requests) {
				switch (request.case) {
					case 'sessionStart':
						starts.push(request.value)
						yield create(SessionResponseSchema, {
							response: { case: 'sessionStarted', value: { sessionId: 7n } },
						})
						break
					case 'describeSemaphore':
						yield create(SessionResponseSchema, {
							response: {
								case: 'describeSemaphoreResult',
								value: {
									reqId: request.value.reqId,
									status,
									watchAdded: true,
									semaphoreDescription: {
										name: 'job',
										data: Uint8Array.of(stream),
									},
								},
							},
						})
						break
					case 'acquireSemaphore': {
						let { name, count, data, reqId } = request.value
						attempts.push({ name, count, data: Uint8Array.from(data) })
						if (stream === 1) {
							yield create(SessionResponseSchema, {
								response: { case: 'acquireSemaphorePending', value: { reqId } },
							})
							yield create(SessionResponseSchema, {
								response: { case: 'ping', value: { opaque: 42n } },
							})
						} else {
							yield create(SessionResponseSchema, {
								response: {
									case: 'acquireSemaphoreResult',
									value: { reqId, status, acquired: true },
								},
							})
						}
						break
					}
					case 'pong':
						pong = request.value.opaque
						return
				}
			}
		},
	})
	let port = await server.listen('127.0.0.1:0')
	using driver = new Driver(`grpc://127.0.0.1:${port}/local`, {
		'ydb.sdk.enable_discovery': false,
	})
	let client = new CoordinationClient(driver)
	using session = await client.createSession(
		'/local/node',
		{ retryBackoff: 0, recoveryWindow: 12_345 },
		signal
	)
	let sem = session.semaphore('job')
	let watch = sem.watch({ data: true }, signal)[Symbol.asyncIterator]()
	try {
		expect((await watch.next()).value.data[0]).toBe(1)
		let input = { count: 2, data: Uint8Array.of(42) }
		let [lease, update] = await Promise.all([sem.acquire(input, signal), watch.next()])
		expect(lease.signal.aborted).toBe(false)
		expect(update.value.data[0]).toBe(2)
		let expected = { name: 'job', count: 2n, data: input.data }
		expect(attempts).toEqual([expected, expected])
		expect(pong).toBe(42n)
		expect(starts).toMatchObject([
			{ sessionId: 0n, timeoutMillis: 12_345n },
			{ sessionId: 7n, timeoutMillis: 12_345n },
		])
	} finally {
		await watch.return?.()
	}
})
