import { StatusIds_StatusCode as YdbStatus } from '@ydbjs/api/operation'
import { CommitError, YDBError, isServiceError } from '@ydbjs/error'
import { Status } from '@ydbjs/grpc'

import type { RetryContext } from './context.js'

type BackoffKind = 'overload' | 'fast' | 'immediate'

function backoffKind(error: unknown): BackoffKind {
	if (error instanceof CommitError) {
		error = error.cause
	}

	if (error instanceof YDBError) {
		switch (error.code) {
			case YdbStatus.OVERLOADED:
				return 'overload'
			case YdbStatus.BAD_SESSION:
			case YdbStatus.SESSION_EXPIRED:
				return 'immediate'
		}
	}

	if (isServiceError(error)) {
		switch (error.code) {
			case Status.RESOURCE_EXHAUSTED:
				return 'overload'
			case Status.ABORTED:
				return 'immediate'
		}
	}

	return 'fast'
}

function delayFor(kind: BackoffKind, attempt: number, minimum: number): number {
	// Repeated synchronous failures must yield to cancellation and deadline timers.
	if (kind === 'immediate' && attempt <= 1) {
		return minimum
	}

	let firstDelayedAttempt = kind === 'immediate' ? 2 : 1
	let exponent = Math.max(0, attempt - firstDelayedAttempt)

	let base = kind === 'overload' ? 300 : 10
	let cap = kind === 'overload' ? 60_000 : 30_000
	let window = Math.min(cap / 2, base * 2 ** exponent)

	// Apply jitter above the server minimum. The SDK cap limits only our own delay.
	let floor = Math.max(window, minimum)
	let spread = Math.min(window, Math.max(0, cap - floor))

	return floor + Math.floor(Math.random() * spread)
}

export function defaultStrategy(ctx: RetryContext): number {
	return delayFor(backoffKind(ctx.error), ctx.attempt, 0)
}

export class RetryBackoff {
	#counts = { overload: 0, fast: 0, immediate: 0 }

	next(error: unknown, serverAt: number): number {
		let kind = backoffKind(error)
		let attempt = ++this.#counts[kind]

		let now = performance.now()
		let remaining = Math.max(0, serverAt - now)

		return now + delayFor(kind, attempt, remaining)
	}
}
