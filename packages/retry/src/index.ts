import { channel as dc, tracingChannel } from 'node:diagnostics_channel'

import { abortable, linkSignals } from '@ydbjs/abortable'
import { IssueMessageSchema } from '@ydbjs/api/operation'
import { loggers } from '@ydbjs/debug'
import { CommitError, TransactionCompletionError, YDBError, isServiceError } from '@ydbjs/error'
import { ProtocolError, Status, TransportError } from '@ydbjs/grpc'

import { RetryTimer } from './timer.js'
import type { RetryConfig } from './config.js'
import type { RetryContext } from './context.js'
import { RetryBackoff, defaultStrategy } from './backoff.js'

/**
 * Per-attempt outcome:
 *   - `success`       — resolved
 *   - `retried`       — retryable failure, budget remains
 *   - `non_retryable` — policy refuses to retry
 *   - `exhausted`     — retryable failure with no budget left
 *
 * Same type tags whole-run outcomes, except `retried` (a run terminates).
 */
export type RetryOutcome = 'success' | 'retried' | 'non_retryable' | 'exhausted'

type RetryRunCtx = { idempotent: boolean; outcome?: RetryOutcome }
// Scheduled wait before this attempt, rounded up to milliseconds.
type RetryAttemptCtx = { attempt: number; idempotent: boolean; backoffMs: number }

let retryRunCh = tracingChannel<RetryRunCtx, RetryRunCtx>('tracing:ydb:retry.run')
let retryAttemptCh = tracingChannel<RetryAttemptCtx, RetryAttemptCtx>('tracing:ydb:retry.attempt')
let attemptCompletedCh = dc('ydb:retry.attempt.completed')

export { RetryTimer }
export * from './config.js'
export * from './context.js'
export * as strategies from './strategy.js'

let dbg = loggers.retry

export async function retry<R>(
	cfg: RetryConfig,
	fn: (signal: AbortSignal) => R | Promise<R>
): Promise<R> {
	let idempotent = cfg.idempotent ?? false

	// runLoop mutates `runCtx.outcome` before settling so the asyncEnd
	// subscriber reads the final outcome off the same ctx object.
	let runCtx: RetryRunCtx = { idempotent }

	return retryRunCh.tracePromise(() => runLoop(cfg, fn, runCtx), runCtx)
}

async function runLoop<R>(
	cfg: RetryConfig,
	fn: (signal: AbortSignal) => R | Promise<R>,
	runCtx: RetryRunCtx
): Promise<R> {
	let config = Object.assign({}, defaultRetryConfig, cfg)
	let caller = cfg.signal
	let idempotent = cfg.idempotent ?? false
	let ctx: RetryContext = { attempt: 0, error: null }
	let started = performance.now()

	let pendingBackoffMs = 0
	let budget = attemptBudget()
	let backoff: RetryBackoff | undefined

	while (ctx.attempt < budget) {
		let ac = new AbortController()
		using attempt = linkSignals(caller, ac.signal)

		let signal = attempt.signal
		let attemptStartedAt = performance.now()
		let attemptNumber = ctx.attempt + 1

		try {
			signal.throwIfAborted()

			dbg.log('attempt %d: calling retry function', attemptNumber)

			// oxlint-disable-next-line no-await-in-loop
			let result = await retryAttemptCh.tracePromise(
				() => abortable(signal, Promise.resolve(fn(signal))),
				{ attempt: attemptNumber, idempotent, backoffMs: pendingBackoffMs }
			)

			dbg.log('attempt %d: success', attemptNumber)

			if (attemptCompletedCh.hasSubscribers) {
				attemptCompletedCh.publish({
					attempt: attemptNumber,
					idempotent,
					outcome: 'success' satisfies RetryOutcome,
				})
			}

			runCtx.outcome = 'success'

			return result
		} catch (caught) {
			ctx.error = signal.aborted ? signal.reason : caught
			ctx.attempt = attemptNumber
		} finally {
			ac.abort('Retry cancelled')
		}

		let retryAt = finishFailedAttempt(attemptStartedAt)

		if (retryAt === undefined) {
			break
		}

		pendingBackoffMs = Math.max(0, Math.ceil(retryAt - performance.now()))

		try {
			if (pendingBackoffMs > 0) {
				dbg.log(
					'attempt %d: waiting %d ms before next retry',
					attemptNumber,
					pendingBackoffMs
				)

				// oxlint-disable-next-line no-await-in-loop
				await RetryTimer.waitUntil(retryAt, caller)
			}

			caller?.throwIfAborted()
			config.onRetry?.(ctx)
		} catch (error) {
			runCtx.outcome = 'non_retryable'

			throw error
		}
	}

	dbg.log('retry failed after %d attempts, last error: %O', ctx.attempt, ctx.error)

	dc('ydb:retry.exhausted').publish({
		attempts: ctx.attempt,
		totalDuration: performance.now() - started,
		lastError: ctx.error,
	})

	throw ctx.error

	function attemptBudget(): number {
		if (typeof config.budget !== 'function') {
			return config.budget ?? Infinity
		}

		caller?.throwIfAborted()

		let limit = config.budget(ctx, config)

		caller?.throwIfAborted()

		return limit
	}

	function nextRetryAt(startedAt: number, serverAt: number): number | undefined {
		// Query and Login pass a copy of the defaults, including the strategy function.
		if (config.strategy === undefined || config.strategy === defaultStrategy) {
			backoff ??= new RetryBackoff()

			return backoff.next(ctx.error, serverAt)
		}

		// Custom strategies specify an interval between attempt starts, including cleanup.
		let delay =
			typeof config.strategy === 'number' ? config.strategy : config.strategy(ctx, config)

		if (!Number.isFinite(delay)) {
			return undefined
		}

		return Math.max(startedAt + delay, serverAt)
	}

	function finishFailedAttempt(startedAt: number): number | undefined {
		let error = ctx.error
		let attempt = ctx.attempt
		let rejection =
			isServiceError(error) && error.code === Status.RESOURCE_EXHAUSTED ? error : undefined

		let outcome: RetryOutcome = 'non_retryable'

		try {
			caller?.throwIfAborted()

			if (
				error instanceof Error &&
				(error.name === 'AbortError' || error.name === 'TimeoutError')
			) {
				throw error
			}

			let allowed =
				typeof config.retry === 'function' ? config.retry(error, idempotent) : config.retry

			if (!allowed) {
				return undefined
			}

			// A dynamic budget can change with the latest failure. Decide before waiting.
			budget = attemptBudget()

			if (!(attempt < budget)) {
				outcome = 'exhausted'

				return undefined
			}

			let retryAt = nextRetryAt(startedAt, rejection?.retryAt ?? 0)

			if (retryAt === undefined || !RetryTimer.supportsDelay(retryAt - performance.now())) {
				return undefined
			}

			outcome = 'retried'

			return retryAt
		} finally {
			// Policy callbacks can throw. The failed attempt still owns one completion event.
			if (outcome !== 'retried') {
				runCtx.outcome = outcome
			}

			if (attemptCompletedCh.hasSubscribers) {
				let [issue] = rejection?.unpackDetails?.(IssueMessageSchema) ?? []

				attemptCompletedCh.publish({
					attempt,
					idempotent,
					outcome,
					...(issue && { issueCode: issue.issueCode }),
				})
			}
		}
	}
}

// Remote size limits share RESOURCE_EXHAUSTED with temporary overload.
// Match the transport's complete diagnostic so unrelated service text still retries.
let messageSizeRejections = [
	// @ydbjs/grpc
	/^(?:request|response) message exceeds \d+ bytes$/,
	// grpc-js and gRPC C-core
	/^Attempted to send message with a size larger than \d+$/,
	/^Received message that decompresses to a size larger than \d+$/,
	/^(?:SERVER: |CLIENT: )?(?:Sent|Received) message larger than max \(\d+ vs\.? \d+\)$/,
	// grpc-go
	/^grpc: received message larger than max(?: length allowed on current machine)? \(\d+ vs\. \d+\)$/,
	/^(?:grpc: )?trying to send message larger than max \(\d+ vs\. \d+\)$/,
	/^grpc: message after decompression larger than max \(\d+ vs\. \d+\)$/,
	/^grpc: received message after decompression larger than max \d+$/,
	/^grpc: message too large \(\d+ bytes\)$/,
]

export function isRetryableError(error: unknown, idempotent = false): boolean {
	if (error instanceof TransactionCompletionError) {
		return false
	}

	if (error instanceof ProtocolError) {
		return false
	}

	if (error instanceof TransportError && error.code === Status.RESOURCE_EXHAUSTED) {
		// HTTP/2 overload resets can arrive after the server applied the request.
		return idempotent
	}

	if (isServiceError(error)) {
		if (error.code === Status.RESOURCE_EXHAUSTED) {
			if (messageSizeRejections.some((pattern) => pattern.test(error.details))) {
				return false
			}

			return (
				error.retryAt === undefined ||
				RetryTimer.supportsDelay(error.retryAt - performance.now())
			)
		}

		return (
			error.code === Status.ABORTED ||
			((error.code === Status.INTERNAL || error.code === Status.UNAVAILABLE) && idempotent)
		)
	}

	if (error instanceof YDBError) {
		return error.retryable === true || (error.retryable === 'conditionally' && idempotent)
	}

	if (error instanceof CommitError) {
		return error.retryable(idempotent)
	}

	return false
}

/**
 * Determines whether an error from a long-lived gRPC stream should trigger
 * a reconnect attempt.
 *
 * Streaming RPCs differ from unary calls: a CANCELLED or UNAVAILABLE status
 * means the transport was interrupted (e.g. the server restarted, the
 * connection pool was refreshed after a discovery round), not that the
 * *operation* was semantically cancelled by the caller.  We therefore always
 * reconnect on those codes, in addition to the errors handled by
 * {@link isRetryableError}.
 */
export function isRetryableStreamError(error: unknown): boolean {
	if (isServiceError(error)) {
		return (
			error.code === Status.CANCELLED ||
			error.code === Status.UNAVAILABLE ||
			isRetryableError(error, true)
		)
	}

	return isRetryableError(error, false)
}

export let defaultRetryConfig: RetryConfig = {
	retry: isRetryableError,
	budget: Infinity,
	strategy: defaultStrategy,
}

export let defaultStreamRetryConfig: RetryConfig = {
	...defaultRetryConfig,
	retry: isRetryableStreamError,
}
