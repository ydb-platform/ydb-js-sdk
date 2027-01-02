import { channel } from 'node:diagnostics_channel'

import { RpcError, Status } from '@ydbjs/grpc'
import { retry } from '@ydbjs/retry'
import { expect, test, vi } from 'vitest'

import { overloadedError, statusDetails } from './grpc-status.ts'

test.for([
	{ budget: 1, strategy: 0 },
	{ budget: 2, strategy: 0, retry: false },
	{ budget: 2, strategy: 3_000_000_000 },
	{ budget: 2, strategy: Number.NaN },
])('a server hint cannot bypass the retry policy or overflow its timer %o', async (options, tc) => {
	let error = overloadedError(100)
	let call = vi.fn().mockRejectedValueOnce(error).mockResolvedValue('unexpected')

	await expect(retry({ ...options, signal: tc.signal }, call)).rejects.toBe(error)
	expect(call).toHaveBeenCalledOnce()
})

test('caller cancellation stops a server-directed wait', async (tc) => {
	let controller = new AbortController()
	let error = overloadedError(60_000)
	let call = vi.fn().mockRejectedValueOnce(error).mockResolvedValue('unexpected')

	let completed = channel('ydb:retry.attempt.completed')
	let reason = new Error('cancelled')
	let cancel = () => queueMicrotask(() => controller.abort(reason))

	completed.subscribe(cancel)
	tc.onTestFinished(() => {
		completed.unsubscribe(cancel)
	})

	await expect(retry({ signal: controller.signal, strategy: 0, budget: 2 }, call)).rejects.toBe(
		reason
	)
	expect(call).toHaveBeenCalledOnce()
})

test('skips issue decoding when no one observes retry attempts', async (tc) => {
	let error = overloadedError(100)
	let call = () => Promise.reject(error)
	using unpack = vi.spyOn(error, 'unpackDetails')

	await expect(retry({ signal: tc.signal, budget: 1 }, call)).rejects.toBe(error)

	expect(unpack).not.toHaveBeenCalled()
})

test('reports the first YDB issue without filtering by code', async (tc) => {
	let error = new RpcError(Status.RESOURCE_EXHAUSTED, 'busy', {
		'grpc-status-details-bin': Uint8Array.of(...statusDetails(9999), ...statusDetails(2006)),
	})

	let completed = channel('ydb:retry.attempt.completed')
	let observe = vi.fn()

	completed.subscribe(observe)
	tc.onTestFinished(() => {
		completed.unsubscribe(observe)
	})

	let call = () => Promise.reject(error)

	await expect(retry({ signal: tc.signal, budget: 1 }, call)).rejects.toBe(error)

	expect(observe).toHaveBeenCalledOnce()
	expect(observe.mock.calls[0]![0]).toMatchObject({ issueCode: 9999, outcome: 'exhausted' })
})

test('reports the server rejection once when the retry strategy throws', async (tc) => {
	let error = overloadedError(100)
	let failure = new Error('invalid strategy')

	let completed = channel('ydb:retry.attempt.completed')
	let observe = vi.fn()

	completed.subscribe(observe)
	tc.onTestFinished(() => {
		completed.unsubscribe(observe)
	})

	let call = vi.fn().mockRejectedValue(error)

	await expect(
		retry(
			{
				signal: tc.signal,
				budget: 2,
				strategy() {
					throw failure
				},
			},
			call
		)
	).rejects.toBe(failure)

	expect(observe).toHaveBeenCalledOnce()
	expect(observe.mock.calls[0]![0]).toMatchObject({
		attempt: 1,
		outcome: 'non_retryable',
		issueCode: 2006,
	})
})
