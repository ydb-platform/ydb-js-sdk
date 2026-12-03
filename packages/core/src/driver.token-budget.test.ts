import { getEventListeners, once } from 'node:events'
import { create } from '@bufbuild/protobuf'
import { abortable, withResolvers } from '@ydbjs/abortable'
import { DiscoveryServiceDefinition, WhoAmIResponseSchema } from '@ydbjs/api/discovery'
import { CredentialsProvider } from '@ydbjs/auth'
import { createServer } from 'nice-grpc'
import { expect, test, vi } from 'vitest'

import { Driver } from './driver.ts'
import { addClientMiddleware } from './middleware.ts'

class Credentials extends CredentialsProvider {
	constructor(readonly acquire: (signal?: AbortSignal) => Promise<string>) {
		super()
	}
	getToken(_force?: boolean, signal?: AbortSignal) {
		return this.acquire(signal)
	}
}

async function startPeer(onRequest?: (signal: AbortSignal) => Promise<void>) {
	let server = createServer()
	let calls = 0
	server.add(
		{ whoAmI: DiscoveryServiceDefinition.whoAmI },
		{
			async whoAmI(_request, context) {
				calls++
				await onRequest?.(context.signal)
				return create(WhoAmIResponseSchema, {})
			},
		}
	)
	let port = await server.listen('127.0.0.1:0')
	return {
		endpoint: `grpc://127.0.0.1:${port}/local`,
		get calls() {
			return calls
		},
		[Symbol.dispose]() {
			server.forceShutdown()
		},
	}
}

test.for([false, true])(
	'bounds RPC token acquisition when the provider observes the signal=%s',
	{ timeout: 1500 },
	async (cooperates, tc) => {
		using peer = await startPeer()
		let entered = withResolvers<AbortSignal | undefined>()
		let release = withResolvers<string>()
		let provider = new Credentials((signal) => {
			entered.resolve(signal)
			return cooperates && signal ? abortable(signal, release.promise) : release.promise
		})
		using driver = new Driver(peer.endpoint, {
			credentialsProvider: provider,
			'ydb.sdk.enable_discovery': false,
			'ydb.sdk.token_timeout_ms': 25,
		})
		let caller = new AbortController()
		let pending = driver
			.createClient(DiscoveryServiceDefinition)
			.whoAmI({}, { signal: caller.signal })
			.catch((error: unknown) => error)
		try {
			let providerSignal = await abortable(tc.signal, entered.promise)
			expect(providerSignal).toBeDefined()
			if (!providerSignal!.aborted)
				await once(providerSignal!, 'abort', { signal: tc.signal })
			expect(getEventListeners(caller.signal, 'abort')).toHaveLength(0)
			if (!cooperates) release.resolve('late-token')
			await expect(abortable(tc.signal, pending)).resolves.toMatchObject({
				name: 'TimeoutError',
			})
			expect(providerSignal!.aborted).toBe(true)
			expect(caller.signal.aborted).toBe(false)
		} finally {
			caller.abort()
			release.resolve('late-token')
		}
		expect(peer.calls).toBe(0)
		expect(getEventListeners(caller.signal, 'abort')).toHaveLength(0)
	}
)

test('cleans up the token budget before a slow RPC completes', async (tc) => {
	let entered = withResolvers<void>()
	let finish = withResolvers<void>()
	using peer = await startPeer(async (signal) => {
		entered.resolve()
		await abortable(signal, finish.promise)
	})
	let observed: AbortSignal | undefined
	let provider = new Credentials(async (signal) => {
		observed = signal
		return 'cached-token'
	})
	let caller = new AbortController()
	let dispatchSignal: AbortSignal | undefined
	using observer = addClientMiddleware(async function* (call, options) {
		dispatchSignal = options.signal
		return yield* call.next(call.request, options)
	})
	void observer
	let middleware = vi.spyOn(provider, 'middleware')
	using driver = new Driver(peer.endpoint, {
		credentialsProvider: provider,
		'ydb.sdk.enable_discovery': false,
		'ydb.sdk.token_timeout_ms': 25,
	})
	let result = driver
		.createClient(DiscoveryServiceDefinition)
		.whoAmI({}, { signal: caller.signal })
	try {
		await abortable(tc.signal, entered.promise)
		await once(AbortSignal.timeout(50), 'abort', { signal: tc.signal })
	} finally {
		finish.resolve()
	}
	await result
	expect(observed?.aborted).toBe(false)
	expect(dispatchSignal).toBe(caller.signal)
	expect(middleware).toHaveBeenCalledOnce()
	expect(peer.calls).toBe(1)
})

test('one RPC can stop waiting without cancelling the other caller or its token refresh', async (tc) => {
	using peer = await startPeer()
	let started = withResolvers<void>()
	let release = withResolvers<string>()
	let waiters: AbortSignal[] = []
	let provider = new Credentials((signal) => {
		if (!signal) throw new Error('Expected a caller signal')
		waiters.push(signal)
		if (waiters.length === 2) started.resolve()
		return abortable(signal, release.promise)
	})
	using driver = new Driver(peer.endpoint, {
		credentialsProvider: provider,
		'ydb.sdk.enable_discovery': false,
		'ydb.sdk.token_timeout_ms': 5000,
	})
	let client = driver.createClient(DiscoveryServiceDefinition)
	let first = new AbortController()
	let reason = new Error('caller finished')
	let cancelled = client.whoAmI({}, { signal: first.signal }).catch((e: unknown) => e)
	let survivor = client.whoAmI({}, { signal: tc.signal })
	try {
		await abortable(tc.signal, started.promise)
		first.abort(reason)
		expect(await cancelled).toBe(reason)
		expect(waiters[1]!.aborted).toBe(false)
	} finally {
		release.resolve('shared-token')
	}
	await survivor
	expect(peer.calls).toBe(1)
})

test('keeps caller cancellation after custom credential middleware derives its own RPC signal', async (tc) => {
	let entered = withResolvers<AbortSignal>()
	let finish = withResolvers<void>()
	using peer = await startPeer(async (signal) => {
		entered.resolve(signal)
		await abortable(signal, finish.promise)
	})
	let provider = new Credentials(async () => 'cached-token')
	let original = provider.middleware.bind(provider)
	let extra = new AbortController()
	let derived: AbortSignal | undefined
	vi.spyOn(provider, 'middleware').mockImplementation(async function* (call, options) {
		derived = AbortSignal.any([options.signal!, extra.signal])
		return yield* original(call, { ...options, signal: derived })
	})
	let caller = new AbortController()
	let reason = new Error('caller cancelled the RPC')
	using driver = new Driver(peer.endpoint, {
		credentialsProvider: provider,
		'ydb.sdk.enable_discovery': false,
		'ydb.sdk.token_timeout_ms': 25,
	})
	let result = driver
		.createClient(DiscoveryServiceDefinition)
		.whoAmI({}, { signal: caller.signal })
		.catch((error: unknown) => error)
	try {
		let peerSignal = await abortable(tc.signal, entered.promise)
		await once(AbortSignal.timeout(50), 'abort', { signal: tc.signal })
		expect(derived!.aborted).toBe(false)
		let stopped = once(peerSignal, 'abort', { signal: tc.signal })
		caller.abort(reason)
		await stopped
		expect(derived!.reason).toBe(reason)
		expect(await result).toBeInstanceOf(Error)
	} finally {
		finish.resolve()
	}
	expect(getEventListeners(caller.signal, 'abort')).toHaveLength(0)
})

test('releases the token timer and caller listener after a credentials error', async (tc) => {
	using peer = await startPeer()
	let failure = new Error('provider failed')
	let observed: AbortSignal | undefined
	let provider = new Credentials(async (signal) => {
		observed = signal
		throw failure
	})
	let caller = new AbortController()
	using driver = new Driver(peer.endpoint, {
		credentialsProvider: provider,
		'ydb.sdk.enable_discovery': false,
		'ydb.sdk.token_timeout_ms': 25,
	})
	await expect(
		driver.createClient(DiscoveryServiceDefinition).whoAmI({}, { signal: caller.signal })
	).rejects.toBe(failure)
	await once(AbortSignal.timeout(50), 'abort', { signal: tc.signal })
	expect(observed?.aborted).toBe(false)
	expect(getEventListeners(caller.signal, 'abort')).toHaveLength(0)
	expect(peer.calls).toBe(0)
})

test('preserves the full unsigned token budget on an anonymous RPC', async (tc) => {
	using peer = await startPeer()
	using driver = new Driver(peer.endpoint, {
		'ydb.sdk.enable_discovery': false,
		'ydb.sdk.token_timeout_ms': 0xffffffff,
	})
	using timers = vi.spyOn(globalThis, 'setTimeout')
	await driver.createClient(DiscoveryServiceDefinition).whoAmI({}, { signal: tc.signal })
	expect(timers.mock.calls.some(([, delay]) => delay === 2_147_483_647)).toBe(true)
	expect(peer.calls).toBe(1)
})

test('rejects a token that arrives after its budget but before its timer callback', async (tc) => {
	using peer = await startPeer()
	let now = performance.now.bind(performance)
	let elapsed = 0
	using clock = vi.spyOn(performance, 'now').mockImplementation(() => now() + elapsed)
	void clock
	let provider = new Credentials(async () => {
		elapsed = 100
		return 'late-token'
	})
	using driver = new Driver(peer.endpoint, {
		credentialsProvider: provider,
		'ydb.sdk.enable_discovery': false,
		'ydb.sdk.token_timeout_ms': 25,
	})
	await expect(
		driver.createClient(DiscoveryServiceDefinition).whoAmI({}, { signal: tc.signal })
	).rejects.toMatchObject({ name: 'TimeoutError' })
	expect(peer.calls).toBe(0)
})
