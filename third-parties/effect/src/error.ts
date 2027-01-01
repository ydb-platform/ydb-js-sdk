import { StatusIds_StatusCode as Status } from '@ydbjs/api/operation'
import { CommitError, TransactionCompletionError, YDBError, isServiceError } from '@ydbjs/error'
import { Status as RpcStatus } from '@ydbjs/grpc'
import {
	AuthenticationError,
	AuthorizationError,
	ConnectionError,
	SerializationError,
	SqlError,
	UnknownError,
	isSqlError,
} from 'effect/sql/SqlError'

export function clientError(operation: string, message: string): SqlError {
	return new SqlError({ reason: new UnknownError({ cause: undefined, message, operation }) })
}

function classify(error: unknown) {
	if (error instanceof YDBError) {
		if (error.code === Status.UNAUTHORIZED) return AuthorizationError
		if (error.code === Status.ABORTED) return SerializationError
		if (error.retryable === true) return ConnectionError
	}
	if (isServiceError(error)) {
		if (error.code === RpcStatus.UNAUTHENTICATED) return AuthenticationError
		if (error.code === RpcStatus.PERMISSION_DENIED) return AuthorizationError
	}
	// Effect marks ConnectionError and StatementTimeoutError retryable, even
	// when a lost reply or a deadline leaves the outcome of a write unknown.
	return UnknownError
}

export function sqlError(cause: unknown, operation: string): SqlError {
	if (isSqlError(cause)) return cause
	let error = cause instanceof CommitError ? cause.cause : cause
	let Reason = classify(error)
	let message = `YDB ${operation}`
	if (error instanceof YDBError) message += ` (${YDBError.codes[error.code]})`
	if (operation === 'commit' && Reason === UnknownError) message += ' was not confirmed'
	if (error instanceof TransactionCompletionError) message = error.message
	return new SqlError({ reason: new Reason({ cause, operation, message }) })
}
