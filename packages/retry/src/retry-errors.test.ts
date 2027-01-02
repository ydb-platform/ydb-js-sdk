import { expect, test, vi } from 'vitest'
import { StatusIds_StatusCode } from '@ydbjs/api/operation'
import { CommitError, TransactionCompletionError, YDBError } from '@ydbjs/error'
import { RpcError, Status } from '@ydbjs/grpc'

import { defaultRetryConfig, isRetryableError } from './index.js'
import type { RetryStrategy } from './strategy.js'

test('confirmed commits are terminal even when their cleanup cause is retryable', () => {
	let cause = new YDBError(StatusIds_StatusCode.ABORTED, [])
	let error = new TransactionCompletionError(cause)
	expect(error.committed).toBe(true)
	expect(error.cause).toBe(cause)
	expect(isRetryableError(error, false)).toBe(false)
	expect(isRetryableError(error, true)).toBe(false)
})

// Tests for isRetryableError function
test('ServiceError with ABORTED is retryable', () => {
	let error = Object.assign(new Error('test details'), {
		code: Status.ABORTED,
		details: 'test details',
		metadata: {},
	})
	expect(isRetryableError(error)).toBe(true)
})

test('ServiceError with INTERNAL is retryable only for idempotent operations', () => {
	let error = Object.assign(new Error('test details'), {
		code: Status.INTERNAL,
		details: 'test details',
		metadata: {},
	})
	expect(isRetryableError(error, false)).toBe(false)
	expect(isRetryableError(error, true)).toBe(true)
})

test('ServiceError with RESOURCE_EXHAUSTED is retryable', () => {
	let error = Object.assign(new Error('test details'), {
		code: Status.RESOURCE_EXHAUSTED,
		details: 'test details',
		metadata: {},
	})
	expect(isRetryableError(error)).toBe(true)
})

test.for([
	'SERVER: Received message larger than max (200 vs. 100)',
	'grpc: received message larger than max (200 vs. 100)',
	'grpc: trying to send message larger than max (200 vs. 100)',
	'trying to send message larger than max (200 vs. 100)',
	'grpc: message after decompression larger than max (200 vs. 100)',
	'grpc: received message after decompression larger than max 100',
])('stops automatic retries for remote message limits: %s', (details) => {
	expect(isRetryableError(new RpcError(Status.RESOURCE_EXHAUSTED, details), true)).toBe(false)
})

test('ServiceError with UNAVAILABLE is retryable only for idempotent operations', () => {
	let error = Object.assign(new Error('test details'), {
		code: Status.UNAVAILABLE,
		details: 'test details',
		metadata: {},
	})
	expect(isRetryableError(error, false)).toBe(false)
	expect(isRetryableError(error, true)).toBe(true)
})

test('ServiceError with other statuses is not retryable', () => {
	let error = Object.assign(new Error('test details'), {
		code: Status.NOT_FOUND,
		details: 'test details',
		metadata: {},
	})
	expect(isRetryableError(error)).toBe(false)
	expect(isRetryableError(error, true)).toBe(false)
})

test('YDBError with BAD_SESSION is retryable', () => {
	let error = new YDBError(StatusIds_StatusCode.BAD_SESSION, [])
	expect(isRetryableError(error)).toBe(true)
})

test('YDBError with OVERLOADED is retryable', () => {
	let error = new YDBError(StatusIds_StatusCode.OVERLOADED, [])
	expect(isRetryableError(error)).toBe(true)
})

test('YDBError with UNAVAILABLE is retryable', () => {
	let error = new YDBError(StatusIds_StatusCode.UNAVAILABLE, [])
	expect(isRetryableError(error)).toBe(true)
})

test('YDBError with SESSION_EXPIRED is conditionally retryable', () => {
	let error = new YDBError(StatusIds_StatusCode.SESSION_EXPIRED, [])
	expect(isRetryableError(error, false)).toBe(false)
	expect(isRetryableError(error, true)).toBe(true)
})

test('YDBError with TIMEOUT is conditionally retryable', () => {
	let error = new YDBError(StatusIds_StatusCode.TIMEOUT, [])
	expect(isRetryableError(error, false)).toBe(false)
	expect(isRetryableError(error, true)).toBe(true)
})

test('YDBError with UNDETERMINED is conditionally retryable', () => {
	let error = new YDBError(StatusIds_StatusCode.UNDETERMINED, [])
	expect(isRetryableError(error, false)).toBe(false)
	expect(isRetryableError(error, true)).toBe(true)
})

test('YDBError with non-retryable code is not retryable', () => {
	let error = new YDBError(StatusIds_StatusCode.NOT_FOUND, [])
	expect(isRetryableError(error)).toBe(false)
	expect(isRetryableError(error, true)).toBe(false)
})

test('CommitError retryability depends on its retryable method', () => {
	let retryableYDBError = new YDBError(StatusIds_StatusCode.ABORTED, [])
	let retryableCommitError = new CommitError('Retryable commit error', retryableYDBError)

	let conditionalYDBError = new YDBError(StatusIds_StatusCode.TIMEOUT, [])
	let conditionalCommitError = new CommitError('Conditional commit error', conditionalYDBError)

	let nonRetryableYDBError = new YDBError(StatusIds_StatusCode.NOT_FOUND, [])
	let nonRetryableCommitError = new CommitError(
		'Non-retryable commit error',
		nonRetryableYDBError
	)

	expect(isRetryableError(retryableCommitError, false)).toBe(true)
	expect(isRetryableError(retryableCommitError, true)).toBe(true)

	expect(isRetryableError(conditionalCommitError, false)).toBe(false)
	expect(isRetryableError(conditionalCommitError, true)).toBe(true)

	expect(isRetryableError(nonRetryableCommitError, false)).toBe(false)
	expect(isRetryableError(nonRetryableCommitError, true)).toBe(false)
})

test('Unknown error types are not retryable', () => {
	let standardError = new Error('Standard error')
	let customError = { message: 'Custom error object' }
	let stringError = 'String error'
	let nullError = null

	expect(isRetryableError(standardError)).toBe(false)
	expect(isRetryableError(customError)).toBe(false)
	expect(isRetryableError(stringError)).toBe(false)
	expect(isRetryableError(nullError)).toBe(false)
})

test.for([
	new YDBError(StatusIds_StatusCode.BAD_SESSION, []),
	new YDBError(StatusIds_StatusCode.SESSION_EXPIRED, []),
	new RpcError(Status.ABORTED, 'transaction aborted'),
])('only the first recovery from %s is immediate', (error) => {
	let strategy = defaultRetryConfig.strategy as RetryStrategy
	using random = vi.spyOn(Math, 'random').mockReturnValue(0.5)

	expect(strategy({ attempt: 1, error }, defaultRetryConfig)).toBe(0)
	expect(strategy({ attempt: 2, error }, defaultRetryConfig)).toBe(15)
	expect(strategy({ attempt: 3, error }, defaultRetryConfig)).toBe(30)
	expect(random).toHaveBeenCalledTimes(2)
})

test.for([
	{ error: new YDBError(StatusIds_StatusCode.OVERLOADED, []), base: 300, cap: 60_000 },
	{ error: new RpcError(Status.RESOURCE_EXHAUSTED, 'busy'), base: 300, cap: 60_000 },
	{ error: new RpcError(Status.UNAVAILABLE, 'offline'), base: 10, cap: 30_000 },
])('the default delay grows exponentially up to $cap ms for $error', ({ error, base, cap }) => {
	let strategy = defaultRetryConfig.strategy as RetryStrategy
	using random = vi.spyOn(Math, 'random').mockReturnValue(0)

	expect(strategy({ attempt: 1, error }, defaultRetryConfig)).toBe(base)
	expect(strategy({ attempt: 2, error }, defaultRetryConfig)).toBe(2 * base)
	expect(strategy({ attempt: 100, error }, defaultRetryConfig)).toBe(cap / 2)

	random.mockReturnValue(1 - Number.EPSILON)

	expect(strategy({ attempt: 1, error }, defaultRetryConfig)).toBe(2 * base - 1)
	expect(strategy({ attempt: 100, error }, defaultRetryConfig)).toBe(cap - 1)
})

test('defaultRetryConfig has correct default values', () => {
	expect(defaultRetryConfig.budget).toBe(Infinity)
	expect(typeof defaultRetryConfig.retry).toBe('function')
	expect(typeof defaultRetryConfig.strategy).toBe('function')
})

test('defaultRetryConfig retry function uses isRetryableError', () => {
	let retryableError = Object.assign(new Error('test details'), {
		code: Status.ABORTED,
		details: 'test details',
		metadata: {},
	})
	let nonRetryableError = new Error('Generic error')

	let retryFn = defaultRetryConfig.retry as (error: unknown, idempotent: boolean) => boolean
	expect(retryFn(retryableError, false)).toBe(true)
	expect(retryFn(nonRetryableError, false)).toBe(false)
})
