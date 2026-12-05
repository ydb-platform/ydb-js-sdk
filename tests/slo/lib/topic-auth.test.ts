import { expect, test, vi } from 'vitest'
import { create } from '@bufbuild/protobuf'
import { withResolvers } from '@ydbjs/abortable'
import { StatusIds_StatusCode } from '@ydbjs/api/operation'
import {
	StreamReadMessage_FromServerSchema,
	StreamWriteMessage_FromServerSchema,
	TopicServiceDefinition,
} from '@ydbjs/api/topic'
import { AnonymousCredentialsProvider } from '@ydbjs/auth/anonymous'
import { ServerError, Status, createServer } from 'nice-grpc'

import { TokenRenewal, createTopicAuth } from './topic-auth.ts'

function topicServer() {
	let server = createServer()
	return Object.assign(server, { [Symbol.dispose]: () => server.forceShutdown() })
}

let readService = { streamRead: TopicServiceDefinition.streamRead }
let writeService = { streamWrite: TopicServiceDefinition.streamWrite }
let token = (expiry: number) =>
	`header.${Buffer.from(JSON.stringify({ exp: expiry })).toString('base64url')}.signature`

test('requires a changed token and successful traffic after the old expiry on the same stream', () => {
	let renewal = new TokenRenewal()
	renewal.acknowledge(token(300), 60_000)
	renewal.acknowledge(token(500), 240_000)
	renewal.observe(299_000)
	expect(renewal.qualified()).toBe(false)

	renewal.observe(301_000)
	expect(renewal.qualified()).toBe(true)
	expect(renewal.changes).toBe(1)
})

test('requires traffic after the changed token is acknowledged', () => {
	let renewal = new TokenRenewal()
	renewal.acknowledge(token(300), 60_000)
	renewal.observe(301_000)
	renewal.acknowledge(token(590), 302_000)
	expect(renewal.qualified()).toBe(false)
	renewal.observe(303_000)
	expect(renewal.qualified()).toBe(true)
})

test('does not count repeated acknowledgments of the same token as renewal', () => {
	let renewal = new TokenRenewal()
	renewal.acknowledge(token(300), 60_000)
	renewal.acknowledge(token(300), 120_000)
	renewal.observe(301_000)
	expect(renewal.qualified()).toBe(false)
	expect(renewal.updates).toBe(2)
})

test('does not combine token updates from different streams', () => {
	let first = new TokenRenewal()
	first.acknowledge(token(300), 60_000)
	first.observe(200_000)
	let replacement = new TokenRenewal()
	replacement.acknowledge(token(500), 240_000)
	replacement.observe(301_000)
	expect(first.qualified()).toBe(false)
	expect(replacement.qualified()).toBe(false)
})

test('rejects expired malformed and long-lived tokens', () => {
	for (let value of ['invalid', token(30), token(3600)]) {
		expect(() => new TokenRenewal().acknowledge(value, 60_000)).toThrow(
			'Token renewal requires'
		)
	}
})

// Controlled expiry and ACK order cannot be scheduled deterministically against live YDB.
test.for(['streamRead', 'streamWrite'] as const)(
	'observes token renewal through the native %s stream',
	async (method, tc) => {
		using now = vi.spyOn(Date, 'now').mockReturnValue(60_000)
		using server = topicServer()
		server.add(
			{ ...readService, ...writeService },
			{
				async *streamRead(incoming) {
					let received = 0
					for await (let request of incoming) {
						expect(request.clientMessage.case).toBe('updateTokenRequest')
						yield create(StreamReadMessage_FromServerSchema, {
							status: StatusIds_StatusCode.SUCCESS,
							serverMessage: {
								case: ++received < 3 ? 'updateTokenResponse' : 'readResponse',
								value: {},
							},
						})
					}
				},
				async *streamWrite(incoming) {
					let received = 0
					for await (let request of incoming) {
						expect(request.clientMessage.case).toBe('updateTokenRequest')
						yield create(StreamWriteMessage_FromServerSchema, {
							status: StatusIds_StatusCode.SUCCESS,
							serverMessage: {
								case: ++received < 3 ? 'updateTokenResponse' : 'writeResponse',
								value: {},
							},
						})
					}
				},
			}
		)
		let port = await server.listen('127.0.0.1:0')
		let auth = createTopicAuth(`grpc://127.0.0.1:${port}/Root`, true)
		using driver = auth.createDriver({
			'ydb.sdk.enable_discovery': false,
			credentialsProvider: new AnonymousCredentialsProvider(),
		})
		let firstAck = withResolvers<void>()
		let secondAck = withResolvers<void>()
		async function* requests() {
			yield {
				clientMessage: {
					case: 'updateTokenRequest' as const,
					value: { token: token(300) },
				},
			}
			await firstAck.promise
			yield {
				clientMessage: {
					case: 'updateTokenRequest' as const,
					value: { token: token(500) },
				},
			}
			await secondAck.promise
			yield {
				clientMessage: {
					case: 'updateTokenRequest' as const,
					value: { token: token(500) },
				},
			}
		}
		let client = driver.createClient(TopicServiceDefinition)
		let responses = 0
		let activeResult: ReturnType<typeof auth.finish>
		for await (let response of client[method](requests(), { signal: tc.signal })) {
			expect(response.status).toBe(StatusIds_StatusCode.SUCCESS)
			responses++
			if (responses === 1) {
				now.mockReturnValue(240_000)
				firstAck.resolve()
			} else if (responses === 2) {
				now.mockReturnValue(301_000)
				secondAck.resolve()
			} else {
				activeResult = auth.finish()
			}
		}
		expect(responses).toBe(3)
		expect(activeResult).toEqual({ streams: 1, renewed: 1, updates: 2, changes: 1 })
		expect(auth.finish()).toEqual({ streams: 1, renewed: 1, updates: 2, changes: 1 })
	}
)

test('verifies renewal when the server ignores an unchanged token', () => {
	let renewal = new TokenRenewal()
	renewal.sent(token(300), 60_000)
	renewal.acknowledge(token(500), 240_000)
	renewal.observe(301_000)
	expect(renewal.qualified()).toBe(true)
	expect(renewal.updates).toBe(1)
	expect(renewal.changes).toBe(1)
})

test('rejects an unsolicited token acknowledgment on the native stream', async (tc) => {
	using server = topicServer()
	server.add(readService, {
		async *streamRead() {
			yield create(StreamReadMessage_FromServerSchema, {
				status: StatusIds_StatusCode.SUCCESS,
				serverMessage: { case: 'updateTokenResponse', value: {} },
			})
		},
	})
	let port = await server.listen('127.0.0.1:0')
	let auth = createTopicAuth(`grpc://127.0.0.1:${port}/Root`, true)
	using driver = auth.createDriver({
		'ydb.sdk.enable_discovery': false,
		credentialsProvider: new AnonymousCredentialsProvider(),
	})
	async function* requests() {
		yield {}
	}
	let client = driver.createClient(TopicServiceDefinition)
	let iterator = client.streamRead(requests(), { signal: tc.signal })[Symbol.asyncIterator]()
	let response = iterator.next()

	await expect(response).rejects.toThrow('Token update acknowledged without a non-empty token')
	expect(() => auth.finish()).toThrow('No stream accepted a changed token')
})

test('preserves native transport failures while observing token renewal', async (tc) => {
	using server = topicServer()
	server.add(readService, {
		streamRead() {
			throw new ServerError(Status.UNAVAILABLE, 'disconnected')
		},
	})
	let port = await server.listen('127.0.0.1:0')
	let auth = createTopicAuth(`grpc://127.0.0.1:${port}/Root`, true)
	using driver = auth.createDriver({
		'ydb.sdk.enable_discovery': false,
		credentialsProvider: new AnonymousCredentialsProvider(),
	})
	async function* requests() {
		yield {}
	}
	let client = driver.createClient(TopicServiceDefinition)
	let iterator = client.streamRead(requests(), { signal: tc.signal })[Symbol.asyncIterator]()
	let response = iterator.next()

	await expect(response).rejects.toMatchObject({
		code: Status.UNAVAILABLE,
		details: 'disconnected',
	})
	expect(() => auth.finish()).toThrow('No stream accepted a changed token')
})

test('leaves anonymous Topic streams unobserved', async (tc) => {
	using server = topicServer()
	server.add(readService, {
		async *streamRead() {
			yield create(StreamReadMessage_FromServerSchema, {
				status: StatusIds_StatusCode.SUCCESS,
				serverMessage: { case: 'readResponse', value: {} },
			})
		},
	})
	let port = await server.listen('127.0.0.1:0')
	let auth = createTopicAuth(`grpc://127.0.0.1:${port}/Root`, false)
	using driver = auth.createDriver({ 'ydb.sdk.enable_discovery': false })
	async function* requests() {
		yield {}
	}
	let client = driver.createClient(TopicServiceDefinition)
	let responses = []
	for await (let response of client.streamRead(requests(), { signal: tc.signal })) {
		responses.push(response)
	}
	expect(responses).toHaveLength(1)
	expect(auth.finish()).toBeUndefined()
})

test('does not count rejected token updates as renewal', async (tc) => {
	using now = vi.spyOn(Date, 'now').mockReturnValue(60_000)
	using server = topicServer()
	server.add(readService, {
		async *streamRead(incoming) {
			for await (let request of incoming) {
				expect(request.clientMessage.case).toBe('updateTokenRequest')
				yield create(StreamReadMessage_FromServerSchema, {
					status: StatusIds_StatusCode.UNAUTHORIZED,
					serverMessage: { case: 'updateTokenResponse', value: {} },
				})
			}
			now.mockReturnValue(301_000)
			yield create(StreamReadMessage_FromServerSchema, {
				status: StatusIds_StatusCode.SUCCESS,
				serverMessage: { case: 'readResponse', value: {} },
			})
		},
	})
	let port = await server.listen('127.0.0.1:0')
	let auth = createTopicAuth(`grpc://127.0.0.1:${port}/Root`, true)
	using driver = auth.createDriver({
		'ydb.sdk.enable_discovery': false,
		credentialsProvider: new AnonymousCredentialsProvider(),
	})
	async function* requests() {
		yield {
			clientMessage: { case: 'updateTokenRequest' as const, value: { token: token(300) } },
		}
		yield {
			clientMessage: { case: 'updateTokenRequest' as const, value: { token: token(500) } },
		}
	}
	let client = driver.createClient(TopicServiceDefinition)
	let responses = []
	for await (let response of client.streamRead(requests(), { signal: tc.signal })) {
		responses.push(response)
	}
	expect(responses).toHaveLength(3)
	expect(() => auth.finish()).toThrow('"updates":0,"changes":0')
})
