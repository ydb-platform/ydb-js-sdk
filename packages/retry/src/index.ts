import { channel as dc, tracingChannel } from 'node:diagnostics_channel'

import { abortable, linkSignals } from '@ydbjs/abortable'
import { IssueMessageSchema, StatusIds_StatusCode } from '@ydbjs/api/operation'
import { loggers } from '@ydbjs/debug'
import { CommitError, TransactionCompletionError, YDBError, isServiceError } from '@ydbjs/error'
import { ProtocolError, Status, TransportError } from '@ydbjs/grpc'

import { RetryTimer } from './timer.js'
import type { RetryConfig } from './config.js'
import type { RetryContext } from './context.js'
import { type RetryStrategy, backoff, fixed } from './strategy.js'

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
/**
 * `backoffMs` is the actual wait observed before this attempt started,
 * accounting for time already spent on the previous failed attempt.
 * Always `0` for `attempt === 1` (no preceding wait).
 */
type RetryAttemptCtx = { attempt: number; idempotent: boolean; backoffMs: number }

let retryRunCh = tracingChannel<RetryRunCtx, RetryRunCtx>('tracing:ydb:retry.run')
let retryAttemptCh = tracingChannel<RetryAttemptCtx, RetryAttemptCtx>('tracing:ydb:retry.attempt')
let attemptCompletedCh = dc('ydb:retry.attempt.completed')

export { RetryTimer }
export * from './config.js'
export * from './context.js'
export * as strategies from './strategy.js'

const BACKOFF_OVERLOAD_BASE_MS = 1000
const BACKOFF_OVERLOAD_MAX_MS = 60_000
const BACKOFF_DEFAULT_BASE_MS = 10
const BACKOFF_DEFAULT_MAX_MS = 30_000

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
	let idempotent = cfg.idempotent ?? false
	let ctx: RetryContext = { attempt: 0, error: null }
	let started = performance.now()

	// Backoff waited before the NEXT attempt — surfaced on the
	// retry.attempt ctx so the consumer can stamp `ydb.retry.backoff` on
	// the corresponding span. `0` for the first attempt.
	let pendingBackoffMs = 0
	let budget = attemptBudget()

	while (ctx.attempt < budget) {
		let ac = new AbortController()
		using linkedSignal = linkSignals(cfg.signal, ac.signal)

		let attemptStartedAt = performance.now()
		let signal = linkedSignal.signal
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
			attemptCompletedCh.publish({
				attempt: attemptNumber,
				idempotent,
				outcome: 'success' satisfies RetryOutcome,
			})

			runCtx.outcome = 'success'

			return result
		} catch (caught) {
			ctx.error = signal.aborted ? signal.reason : caught
			ctx.attempt = attemptNumber

			let retryAt = finishFailedAttempt(signal, attemptStartedAt)

			if (retryAt === undefined) {
				break
			}

			pendingBackoffMs = Math.max(0, Math.ceil(retryAt - performance.now()))

			if (pendingBackoffMs > 0) {
				dbg.log(
					'attempt %d: waiting %d ms before next retry',
					attemptNumber,
					pendingBackoffMs
				)

				// oxlint-disable-next-line no-await-in-loop
				await RetryTimer.waitUntil(retryAt, signal)
			}

			signal.throwIfAborted()
			config.onRetry?.(ctx)
		} finally {
			if (signal.aborted) {
				runCtx.outcome ??= 'non_retryable'
			}

			ac.abort('Retry cancelled')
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

		config.signal?.throwIfAborted()
		let limit = config.budget(ctx, config)
		config.signal?.throwIfAborted()

		return limit
	}

	function finishFailedAttempt(signal: AbortSignal, startedAt: number): number | undefined {
		let error = ctx.error
		let attempt = ctx.attempt
		let rejection =
			isServiceError(error) && error.code === Status.RESOURCE_EXHAUSTED ? error : undefined
		let outcome: RetryOutcome = 'non_retryable'

		try {
			signal.throwIfAborted()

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

			let delay =
				typeof config.strategy === 'number'
					? config.strategy
					: (config.strategy?.(ctx, config) ?? 0)

			if (!Number.isFinite(delay)) {
				return undefined
			}

			// The RPC can fail well before transaction cleanup hands the error to retry().
			let retryAt = Math.max(startedAt + delay, rejection?.retryAt ?? 0)

			if (!RetryTimer.supportsDelay(retryAt - performance.now())) {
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

export const defaultRetryConfig: RetryConfig = {
	retry: isRetryableError,
	budget: Infinity,
	strategy: (ctx, cfg) => {
		if (ctx.error instanceof YDBError && ctx.error.code === StatusIds_StatusCode.BAD_SESSION) {
			return fixed(0)(ctx, cfg)
		}

		if (
			ctx.error instanceof YDBError &&
			ctx.error.code === StatusIds_StatusCode.SESSION_EXPIRED
		) {
			return fixed(0)(ctx, cfg)
		}

		if (isServiceError(ctx.error) && ctx.error.code === Status.ABORTED) {
			return fixed(0)(ctx, cfg)
		}

		if (ctx.error instanceof YDBError && ctx.error.code === StatusIds_StatusCode.OVERLOADED) {
			return backoff(BACKOFF_OVERLOAD_BASE_MS, BACKOFF_OVERLOAD_MAX_MS)(ctx, cfg)
		}

		if (isServiceError(ctx.error) && ctx.error.code === Status.RESOURCE_EXHAUSTED) {
			return backoff(BACKOFF_OVERLOAD_BASE_MS, BACKOFF_OVERLOAD_MAX_MS)(ctx, cfg)
		}

		return backoff(BACKOFF_DEFAULT_BASE_MS, BACKOFF_DEFAULT_MAX_MS)(ctx, cfg)
	},
}

/**
 * Default retry configuration for long-lived gRPC streaming connections
 * (topic reader / writer).
 *
 * Extends {@link defaultRetryConfig} with reconnect logic for transient
 * transport errors ({@link isRetryableStreamError}).
 */
export const defaultStreamRetryConfig: RetryConfig = {
	...defaultRetryConfig,
	retry: isRetryableStreamError,
	strategy: (ctx, cfg) => {
		if (
			isServiceError(ctx.error) &&
			(ctx.error.code === Status.CANCELLED || ctx.error.code === Status.UNAVAILABLE)
		) {
			return backoff(BACKOFF_DEFAULT_BASE_MS, BACKOFF_DEFAULT_MAX_MS)(ctx, cfg)
		}

		return (defaultRetryConfig.strategy as RetryStrategy)(ctx, cfg)
	},
}
