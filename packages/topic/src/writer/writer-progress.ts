import type { Driver } from '@ydbjs/core'
import type { TopicWriterOptions, WriteExtra } from './types.js'
import { isProducerTakeover } from './writer-state.js'
import { WriterEngine } from './writer-engine.js'
import type { WriterPolicy } from './writer-runtime.js'

export class WriterWithStats extends WriterEngine {
	#automatic = 0n
	#manual: bigint | undefined
	#admissions: { pending: number } | undefined
	constructor(driver: Driver, options: TopicWriterOptions, policy?: WriterPolicy) {
		let admissions = policy?.softBufferLimit ? { pending: 0 } : undefined
		let onAck = options.onAck
		super(
			driver,
			admissions
				? {
						...options,
						onAck(seqNo, status) {
							admissions.pending--
							return onAck?.(seqNo, status)
						},
					}
				: options,
			policy
		)
		this.#admissions = admissions
	}
	override write(data: Uint8Array, extra?: WriteExtra): void {
		super.write(data, extra)
		if (this.#admissions) {
			this.#admissions.pending++
			if (extra?.seqNo !== undefined) this.#manual = extra.seqNo
			else this.#automatic++
		}
	}

	protected get pendingAdmissions() {
		return this.#admissions?.pending ?? 0
	}
	override close(signal?: AbortSignal): Promise<void> {
		let closing = super.close(signal)
		if (!this.#admissions) return closing
		return closing.catch((error) => {
			// A replacement producer can take an idle legacy session after its final ACK.
			if (this.pendingAdmissions || !isProducerTakeover(error)) throw error
		})
	}

	protected get admittedSeqNo(): bigint {
		if (this.#admissions)
			return this.#manual ?? (this.writerContext.initialSeqNo ?? 0n) + this.#automatic
		let ctx = this.writerContext
		let last = ctx.lastSeqNo
		for (let i = ctx.inflightCount; i < ctx.messages.length; i++) {
			let seqNo = ctx.messages[i]!.seqNo
			last = seqNo || last + 1n
		}
		return last
	}

	get isSessionInitialized(): boolean {
		return this.writerContext.hasEverConnected
	}
	protected get hasWrites(): boolean {
		return this.numberingMode !== null
	}
	get stats() {
		let ctx = this.writerContext
		let state:
			| 'idle'
			| 'connecting'
			| 'connected'
			| 'ready'
			| 'flushing'
			| 'closing'
			| 'errored'
			| 'closed' =
			this.writerState === 'closed' || this.writerState === 'errored'
				? this.writerState
				: this.closing
					? 'closing'
					: this.writerState === 'reconnecting'
						? 'connecting'
						: this.writerState === 'ready' && ctx.flushes.size
							? 'flushing'
							: this.writerState
		let seqNoMode = this.numberingMode
		let inflightSize = 0n
		for (let i = 0; i < ctx.inflightCount; i++)
			inflightSize += BigInt(ctx.messages[i]!.data.byteLength)
		return {
			state,
			lastSeqNo: this.admittedSeqNo,
			nextSeqNo: this.#admissions
				? (ctx.initialSeqNo ?? 0n) + this.#automatic + 1n
				: this.admittedSeqNo + 1n,
			seqNoMode,
			bufferSize: ctx.unsentBytes,
			bufferLength: ctx.messages.length - ctx.inflightCount,
			inflightSize,
			inflightLength: ctx.inflightCount,
			isSessionInitialized: ctx.hasEverConnected,
		}
	}
}
