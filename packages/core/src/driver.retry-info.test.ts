import { tracingChannel } from 'node:diagnostics_channel'
import { DiscoveryServiceDefinition } from '@ydbjs/api/discovery'
import { attachRpcRetryInfo, getRpcRetryInfo } from '@ydbjs/error'
import { retry } from '@ydbjs/retry'
import { ClientError, ServerError, Status, createServer } from 'nice-grpc'
import { expect, test, vi } from 'vitest'

import { rawStatus, statusDetails, unsafeRetries } from '../../../tests/grpc-status.ts'
import { Driver } from './driver.ts'

test.for([2005, 2006, 9999, null, 'malformed'] as const)(
	'preserves gRPC semantics and forwards trailers for issue %s',
	async (code, tc) => {
		let server = createServer()
		tc.onTestFinished(() => server.forceShutdown())
		let details = code === 'malformed' ? Uint8Array.of(26, 4, 0) : code && statusDetails(code)
		server.add(
			{ whoAmI: DiscoveryServiceDefinition.whoAmI },
			{
				async whoAmI(_request, context) {
					if (details) context.trailer.set('grpc-status-details-bin', details)
					throw new ServerError(Status.RESOURCE_EXHAUSTED, 'busy')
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
		expect(error).toMatchObject({ code: Status.RESOURCE_EXHAUSTED, details: 'busy' })
		expect(onTrailer).toHaveBeenCalledOnce()
		expect(onTrailer.mock.calls[0]![0].get('grpc-status-details-bin')).toEqual(
			details ? Buffer.from(details) : undefined
		)
		expect(getRpcRetryInfo(error)).toEqual(
			code === 2005 || code === 2006 ? { issueCode: code, retryDelayMs: 1251 } : undefined
		)
	}
)

test.for([
	{ strategy: 0, remaining: 26 },
	{ strategy: 450, remaining: 50 },
])('respects both the server floor and strategy $strategy', async ({ strategy, remaining }, tc) => {
	vi.useFakeTimers({ toFake: ['Date'] })
	let starts: unknown[] = []
	let attemptsChannel = tracingChannel('tracing:ydb:retry.attempt')
	let observer = (event: unknown) => {
		starts.push(event)
	}
	attemptsChannel.start.subscribe(observer)
	tc.onTestFinished(() => {
		attemptsChannel.start.unsubscribe(observer)
		vi.useRealTimers()
	})
	let error = new ClientError('/test', Status.RESOURCE_EXHAUSTED, 'busy')
	attachRpcRetryInfo(error, statusDetails(2006, 0n, 25_000_001))
	let attempts = 0
	let pending = retry({ strategy, budget: 2 }, async () => {
		if (++attempts === 1) {
			vi.setSystemTime(Date.now() + 400)
			throw error
		}
		return 'ok'
	})
	await expect(pending).resolves.toBe('ok')
	expect(starts).toMatchObject([{ backoffMs: 0 }, { backoffMs: remaining }])
})

test.for(unsafeRetries)(
	'does not replay $details with a custom strategy of $delay ms and floor $seconds',
	async ({ details, seconds, delay }) => {
		let error = new ClientError('/test', Status.RESOURCE_EXHAUSTED, details)
		if (seconds !== null) attachRpcRetryInfo(error, statusDetails(2005, seconds, 0))
		let operation = vi.fn().mockRejectedValueOnce(error).mockResolvedValue('unexpected')
		await expect(retry({ retry: true, strategy: delay, budget: 2 }, operation)).rejects.toBe(
			error
		)
		expect(operation).toHaveBeenCalledOnce()
	}
)

test('aborting a server-directed wait prevents the next attempt', async () => {
	let controller = new AbortController()
	let error = new ClientError('/test', Status.RESOURCE_EXHAUSTED, 'busy')
	attachRpcRetryInfo(error, statusDetails(2005))
	let operation = vi.fn().mockRejectedValueOnce(error).mockResolvedValue('unexpected')
	let pending = retry({ strategy: 0, budget: 2, signal: controller.signal }, operation)
	await new Promise<void>((resolve) => setImmediate(resolve))
	controller.abort(new Error('cancelled by user'))
	await expect(pending).rejects.toBe(controller.signal.reason)
	expect(operation).toHaveBeenCalledOnce()
})

test.for([
	{ name: 'retry policy', config: { retry: false }, seconds: 1n },
	{ name: 'attempt budget', config: { budget: 1 }, seconds: 1n },
	{ name: 'Node timer limit', config: { budget: 2 }, seconds: 2_147_484n },
])('a retry hint cannot override the $name', async ({ config, seconds }) => {
	let error = new ClientError('/test', Status.RESOURCE_EXHAUSTED, 'busy')
	attachRpcRetryInfo(error, statusDetails(2005, seconds))
	let operation = vi.fn().mockRejectedValueOnce(error).mockResolvedValue('unexpected')
	await expect(retry({ ...config, strategy: 0 }, operation)).rejects.toBe(error)
	expect(operation).toHaveBeenCalledOnce()
})

test.for([
	[-1n, 0],
	[0n, -1],
	[1n, 1_000_000_000],
] as const)('ignores invalid RetryInfo durations %s', ([seconds, nanos]) => {
	let error = new ClientError('/test', Status.RESOURCE_EXHAUSTED, 'busy')
	attachRpcRetryInfo(error, statusDetails(2006, seconds, nanos))
	expect(getRpcRetryInfo(error)).toBeUndefined()
})

test('ignores incomplete hints and truncated fields after a valid duration', () => {
	let oneSecond = Uint8Array.of(10, 2, 8, 1)
	for (let bytes of [
		rawStatus(2005, null),
		rawStatus(null, oneSecond),
		rawStatus(2005, Uint8Array.of(...oneSecond, 128)),
	]) {
		let error = new ClientError('/test', Status.RESOURCE_EXHAUSTED, 'busy')
		attachRpcRetryInfo(error, bytes)
		expect(getRpcRetryInfo(error)).toBeUndefined()
	}
	let differentStatus = new ClientError('/test', Status.ABORTED, 'aborted')
	attachRpcRetryInfo(differentStatus, statusDetails(2006))
	expect(getRpcRetryInfo(differentStatus)).toBeUndefined()
})

test('keeps the longest floor when the server sends multiple retry details', () => {
	let one = rawStatus(null, Uint8Array.of(10, 2, 8, 1))
	let two = statusDetails(2006, 2n, 0)
	for (let bytes of [Uint8Array.of(...two, ...one), Uint8Array.of(...one, ...two)]) {
		let error = new ClientError('/test', Status.RESOURCE_EXHAUSTED, 'busy')
		attachRpcRetryInfo(error, bytes)
		expect(getRpcRetryInfo(error)).toEqual({ issueCode: 2006, retryDelayMs: 2000 })
	}
})
