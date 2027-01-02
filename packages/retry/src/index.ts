import { channel as dc, tracingChannel } from 'node:diagnostics_channel'
import { setTimeout } from 'timers/promises'

import { abortable, linkSignals } from '@ydbjs/abortable'
import { StatusIds_StatusCode } from '@ydbjs/api/operation'
import { loggers } from '@ydbjs/debug'
import { CommitError, YDBError, getRpcRetryInfo } from '@ydbjs/error'
import { ClientError, Status } from 'nice-grpc'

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

export * from './config.js'
export * from './context.js'
export * as strategies from './strategy.js'

const BACKOFF_OVERLOAD_BASE_MS = 1000
const BACKOFF_OVERLOAD_MAX_MS = 60_000
const BACKOFF_DEFAULT_BASE_MS = 10
const BACKOFF_DEFAULT_MAX_MS = 30_000
const MAX_TIMER_MS = 2_147_483_647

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

	let budget: number
	// Backoff waited before the NEXT attempt — surfaced on the
	// retry.attempt ctx so the consumer can stamp `ydb.retry.backoff` on
	// the corresponding span. `0` for the first attempt.
	let pendingBackoffMs = 0
	while (
		ctx.attempt <
		(budget = typeof config.budget === 'number' ? config.budget : config.budget!(ctx, config))
	) {
		let ac = new AbortController()
		using linkedSignal = linkSignals(cfg.signal, ac.signal)

		let start = Date.now()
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
			dc('ydb:retry.attempt.completed').publish({
				attempt: attemptNumber,
				idempotent,
				outcome: 'success' satisfies RetryOutcome,
			})
			runCtx.outcome = 'success'
			return result
		} catch (caught) {
			let error = signal.aborted ? signal.reason : caught
			ctx.error = error
			ctx.attempt += 1

			if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
				dbg.log('attempt %d: abort error, not retryable', ctx.attempt)
				dc('ydb:retry.attempt.completed').publish({
					attempt: attemptNumber,
					idempotent,
					outcome: 'non_retryable' satisfies RetryOutcome,
				})
				runCtx.outcome = 'non_retryable'
				throw error
			}

			if (error instanceof Error && error.name === 'TimeoutError') {
				dbg.log('attempt %d: timeout error, not retryable', ctx.attempt)
				dc('ydb:retry.attempt.completed').publish({
					attempt: attemptNumber,
					idempotent,
					outcome: 'non_retryable' satisfies RetryOutcome,
				})
				runCtx.outcome = 'non_retryable'
				throw error
			}

			let willRetry: boolean
			if (typeof config.retry === 'boolean') {
				willRetry = config.retry
			} else {
				willRetry = config.retry?.(ctx.error, idempotent) ?? false
			}

			let info = getRpcRetryInfo(error)
			// A custom policy cannot make an oversized message fit.
			if (
				error instanceof ClientError &&
				error.code === Status.RESOURCE_EXHAUSTED &&
				!isRetryableError(error)
			)
				willRetry = false

			let remaining = 0
			if (willRetry && ctx.attempt < budget) {
				let delay =
					typeof config.strategy === 'number'
						? config.strategy
						: (config.strategy?.(ctx, config) ?? 0)
				// Strategy measures from attempt start. RetryInfo measures from the rejection.
				remaining = Math.max(delay - (Date.now() - start), info?.retryDelayMs ?? 0)
				// Node treats an overflowing or NaN timeout as a one-millisecond delay.
				if (info && (!Number.isFinite(remaining) || remaining > MAX_TIMER_MS))
					willRetry = false
			}
			if (!willRetry || ctx.attempt >= budget) {
				dbg.log('attempt %d: not retrying, error: %O', ctx.attempt, error)
				let outcome: RetryOutcome = !willRetry ? 'non_retryable' : 'exhausted'
				dc('ydb:retry.attempt.completed').publish({
					attempt: attemptNumber,
					idempotent,
					outcome,
					...info,
				})
				runCtx.outcome = outcome
				break
			}

			dc('ydb:retry.attempt.completed').publish({
				attempt: attemptNumber,
				idempotent,
				outcome: 'retried' satisfies RetryOutcome,
				...info,
			})

			pendingBackoffMs = remaining
			if (remaining) {
				dbg.log('attempt %d: waiting %d ms before next retry', ctx.attempt, remaining)
				try {
					// oxlint-disable no-await-in-loop
					await setTimeout(remaining, void 0, { signal })
				} catch (waitError) {
					runCtx.outcome = 'non_retryable'
					signal.throwIfAborted()
					throw waitError
				}
			}

			signal.throwIfAborted()
			if (config.onRetry) {
				config.onRetry(ctx)
			}
		} finally {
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
}

export function isRetryableError(error: unknown, idempotent = false): boolean {
	if (error instanceof ClientError) {
		if (error.code === Status.RESOURCE_EXHAUSTED) {
			let info = getRpcRetryInfo(error)
			// Larger values overflow a Node timer and would retry almost immediately.
			if (info) return info.retryDelayMs <= MAX_TIMER_MS
			// grpc-js and the server's C-core transport share this status with overload.
			// Only their explicit size rejections tell us that replay cannot succeed.
			return !(
				/^Attempted to send message with a size larger than \d+$/.test(error.details) ||
				/^Received message that decompresses to a size larger than \d+$/.test(
					error.details
				) ||
				/^(?:SERVER: |CLIENT: )?(?:Sent|Received) message larger than max \(\d+ vs\.? \d+\)$/.test(
					error.details
				)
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
	if (error instanceof ClientError) {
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

		if (ctx.error instanceof ClientError && ctx.error.code === Status.ABORTED) {
			return fixed(0)(ctx, cfg)
		}

		if (ctx.error instanceof YDBError && ctx.error.code === StatusIds_StatusCode.OVERLOADED) {
			return backoff(BACKOFF_OVERLOAD_BASE_MS, BACKOFF_OVERLOAD_MAX_MS)(ctx, cfg)
		}

		if (ctx.error instanceof ClientError && ctx.error.code === Status.RESOURCE_EXHAUSTED) {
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
			ctx.error instanceof ClientError &&
			(ctx.error.code === Status.CANCELLED || ctx.error.code === Status.UNAVAILABLE)
		) {
			return backoff(BACKOFF_DEFAULT_BASE_MS, BACKOFF_DEFAULT_MAX_MS)(ctx, cfg)
		}

		return (defaultRetryConfig.strategy as RetryStrategy)(ctx, cfg)
	},
}
