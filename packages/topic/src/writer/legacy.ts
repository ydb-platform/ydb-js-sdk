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
	let context: RetryContext = { attempt: 0, error: null }
	let started = 0
	let budget = Infinity

	function backoffMs() {
		return typeof policy.strategy === 'function'
			? policy.strategy(context, policy)
			: (policy.strategy ?? 0)
	}

	return {
		beforeConnect() {
			config.signal?.throwIfAborted()
			budget =
				typeof policy.budget === 'function'
					? policy.budget(context, policy)
					: (policy.budget ?? Infinity)
			if (context.attempt >= budget) {
				throw context.error ?? new Error('Writer retry budget exhausted')
			}
			if (context.attempt) {
				policy.onRetry?.(context)
			}

			context = { attempt: context.attempt + 1, error: null }
			started = performance.now()
		},
		onStartTimeout() {
			context.error = new Error('Writer initialization timed out')
			let delay = backoffMs()

			return delay > 0 && RetryTimer.supportsDelay(delay)
				? performance.now() + delay
				: undefined
		},
		retryAt(error) {
			context.error = error
			if (config.signal?.aborted || context.attempt >= budget) {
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

			let retry =
				typeof policy.retry === 'function'
					? policy.retry(error, policy.idempotent ?? false)
					: policy.retry
			if (!retry) {
				return undefined
			}

			let delay = backoffMs()
			if (!RetryTimer.supportsDelay(delay)) {
				return undefined
			}

			return started + delay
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
