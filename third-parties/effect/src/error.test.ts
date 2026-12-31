import { StatusIds_StatusCode as Status } from '@ydbjs/api/operation'
import { CommitError, TransactionCompletionError, YDBError } from '@ydbjs/error'
import { Status as RpcStatus, TransportError } from '@ydbjs/grpc'
import { SerializationError } from 'effect/sql/SqlError'
import { expect, test } from 'vitest'

import { sqlError } from './error.js'

test('a rejected commit retains the YDB status and the original commit error', () => {
	let cause = new CommitError('Commit rejected', new YDBError(Status.ABORTED, []))
	let error = sqlError(cause, 'commit')

	expect(error.reason).toBeInstanceOf(SerializationError)
	expect(error.reason.operation).toBe('commit')
	expect(error.reason.cause).toBe(cause)
	expect(error.message).toContain('ABORTED')
	expect(error.isRetryable).toBe(true)
})

test('a lost reply or ambiguous commit status cannot authorize a retry', () => {
	for (let cause of [
		new TransportError(RpcStatus.UNAVAILABLE, 'Connection closed'),
		new CommitError('Commit timed out', new YDBError(Status.TIMEOUT, [])),
		new CommitError('Commit uncertain', new YDBError(Status.UNDETERMINED, [])),
	]) {
		let error = sqlError(cause, 'commit')
		expect(error.reason.cause).toBe(cause)
		expect(error.isRetryable).toBe(false)
	}
})

test('a failed completion hook retains the confirmed commit even for a retryable cause', () => {
	let cause = new TransactionCompletionError(new YDBError(Status.UNAVAILABLE, []))
	let error = sqlError(cause, 'commit')

	expect(error.reason.cause).toBe(cause)
	expect(error.message).toBe(cause.message)
	expect(error.isRetryable).toBe(false)
})
