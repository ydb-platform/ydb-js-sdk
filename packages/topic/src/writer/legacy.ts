import type { Driver } from '@ydbjs/core'
import {
	type RetryConfig,
	type RetryContext,
	RetryTimer,
	defaultRetryConfig,
	isRetryableError,
} from '@ydbjs/retry'
import { ClientError, Status } from 'nice-grpc'

import { WriterWithStats } from './writer-progress.js'
import type { TopicWriterOptions } from './types.js'
import type { WriterPolicy } from './writer-runtime.js'

type RetryFactory = (signal: AbortSignal) => RetryConfig

function retryPolicy(config: RetryConfig): WriterPolicy {
	let policy = { ...defaultRetryConfig, ...config }
	let attempt = 0
	let started = 0
	let budget = Infinity
	let next: RetryContext | undefined = { attempt, error: null }

	function retryDelay(error: unknown): number | undefined {
		next = undefined

		let allowed =
			typeof policy.retry === 'function'
				? policy.retry(error, policy.idempotent ?? false)
				: policy.retry

		if (!allowed) {
			return undefined
		}

		let context = { attempt, error }
		let delay =
			typeof policy.strategy === 'function'
				? policy.strategy(context, policy)
				: (policy.strategy ?? 0)

		if (!RetryTimer.supportsDelay(delay)) {
			return undefined
		}

		next = context

		return delay
	}

	return {
		beforeConnect() {
			config.signal?.throwIfAborted()

			if (!next) {
				throw new Error('Writer initialization timed out')
			}

			budget =
				typeof policy.budget === 'function'
					? policy.budget(next, policy)
					: (policy.budget ?? Infinity)

			if (attempt >= budget) {
				throw next.error ?? new Error('Writer retry budget exhausted')
			}

			if (attempt) {
				policy.onRetry?.(next)
			}

			attempt++
			started = performance.now()
		},
		onStartTimeout() {
			// A late server response can still replace this provisional decision.
			let delay = retryDelay(new Error('Writer initialization timed out'))

			return delay !== undefined && delay > 0 ? performance.now() + delay : undefined
		},
		retryAt(error) {
			if (config.signal?.aborted || attempt >= budget) {
				return undefined
			}

			if (
				error instanceof Error &&
				(error.name === 'AbortError' || error.name === 'TimeoutError')
			) {
				return undefined
			}

			// Retained writes would replay the same rejected frames.
			if (
				error instanceof ClientError &&
				error.code === Status.RESOURCE_EXHAUSTED &&
				!isRetryableError(error)
			) {
				return undefined
			}

			let delay = retryDelay(error)

			return delay === undefined ? undefined : started + delay
		},
	}
}

// Sequence numbers returned by the v6 API are admission-time estimates until the
// server supplies its watermark. The shared FSM alone numbers messages on the wire.
export class LegacyWriter extends WriterWithStats {
	get lastAdmission() {
		return this.admittedSeqNo
	}
	get pending() {
		return this.pendingAdmissions
	}
	get stopped() {
		return this.stoppedSignal.aborted
	}

	constructor(driver: Driver, options: TopicWriterOptions, factory?: RetryFactory) {
		let lifetime = factory ? new AbortController() : undefined
		let config = lifetime ? factory!(lifetime.signal) : undefined
		super(driver, options, {
			softBufferLimit: true,
			allowManualSwitch: true,
			...(config && retryPolicy(config)),
		})
		if (lifetime) {
			let owner = lifetime
			let signal = config?.signal
			let stop = () => this.destroy(signal?.reason)
			this.stoppedSignal.addEventListener(
				'abort',
				() => {
					signal?.removeEventListener('abort', stop)
					owner.abort(this.stoppedSignal.reason)
				},
				{ once: true }
			)
			if (signal?.aborted) stop()
			else signal?.addEventListener('abort', stop, { once: true })
		}
	}
}
