import type { EventEmitter } from 'node:events'
import { withResolvers } from '@ydbjs/abortable'

import type { TopicStability } from './topic-stability.ts'
import type { TopicOracleSnapshot, TopicWriteCheckpoint } from './topic-oracle.ts'
import { needsTopicProgress, type topicOptions } from './topic-options.ts'
import type { ControlMessage, WorkerData } from './worker-api.ts'
import { waitForWorkerExit } from './worker-lifecycle.ts'

export type TopicWorkerResult = {
	success: boolean
	error?: string
	checkpoint?: TopicWriteCheckpoint
	summary?: TopicOracleSnapshot
	tokenRenewal?:
		| { streams: number; renewed: number; updates: number; changes: number }
		| undefined
	reconnects: number
	stability?: ReturnType<TopicStability['finish']>
	runtime?: { name: string; version: string }
	drainedMemory?: Record<string, number>
}

type TopicWorker = EventEmitter & { postMessage(message: TopicWorkerControl): void }

export type TopicWorkerControl =
	| ControlMessage
	| { type: 'committed'; counts: number[] }
	| { type: 'checkpoint'; checkpoint: TopicWriteCheckpoint; final: boolean }

type TopicWorkerMessage =
	| { type: 'checkpoint'; checkpoint: TopicWriteCheckpoint }
	| { type: 'committed'; counts: number[] }
	| ({ type: 'result' } & TopicWorkerResult)

export async function runTopicWorkers(
	startWorker: (entry: string, data: WorkerData) => TopicWorker,
	options: ReturnType<typeof topicOptions>,
	signal: AbortSignal
): Promise<{ read: TopicWorkerResult; write: TopicWorkerResult[] }> {
	let read = startWorker('topic.read', { ...options, name: 'topic.read' })
	let writers = Array.from({ length: options.writerCount }, (_, writerIndex) => {
		let name = options.writerCount === 1 ? 'topic.write' : `topic.write.${writerIndex}`
		let data = { ...options, name, writerIndex }
		return startWorker('topic.write', data)
	})
	let exchangeProgress = needsTopicProgress(options)
	let readerResult: TopicWorkerResult | undefined
	let writerResults: (TopicWorkerResult | undefined)[] = Array(options.writerCount).fill(
		undefined
	)
	let checkpoints: TopicWriteCheckpoint[] = writers.map(() => ({
		accepted: Array(options.partitions).fill(0),
		acknowledged: Array(options.partitions).fill(0),
	}))
	let combined = (): TopicWriteCheckpoint => ({
		accepted: Array.from(
			{ length: options.partitions },
			(_, partition) => checkpoints[partition % options.writerCount]!.accepted[partition]!
		),
		acknowledged: Array.from(
			{ length: options.partitions },
			(_, partition) => checkpoints[partition % options.writerCount]!.acknowledged[partition]!
		),
	})
	let failure = withResolvers<never>()
	let timer: ReturnType<typeof setTimeout> | undefined
	let stop = () => {
		if (exchangeProgress) read.postMessage({ type: 'stop' })
		for (let writer of writers) {
			writer.postMessage({ type: 'stop' })
		}
		timer = setTimeout(
			() => failure.reject(new Error('Topic workers exceeded the drain deadline')),
			options.drainTimeoutMs
		)
	}
	let finished = async (worker: TopicWorker, writerIndex?: number) => {
		let role =
			writerIndex === undefined
				? 'read'
				: writers.length === 1
					? 'write'
					: `write.${writerIndex}`
		let result: TopicWorkerResult | undefined
		let onMessage = (message: TopicWorkerMessage) => {
			try {
				if (
					options.rps === 0 &&
					writerIndex === undefined &&
					message.type === 'committed'
				) {
					for (let writer of writers) {
						writer.postMessage(message)
					}
				} else if (
					exchangeProgress &&
					writerIndex !== undefined &&
					message.type === 'checkpoint'
				) {
					checkpoints[writerIndex] = message.checkpoint
					read.postMessage({
						type: 'checkpoint',
						checkpoint: combined(),
						final: false,
					})
				} else if (message.type === 'result') {
					if (!message.success) {
						throw new Error(`${role}: ${message.error ?? 'worker failed'}`)
					}
					if (!signal.aborted) {
						throw new Error(`${role} finished before producer stop`)
					}
					if (result) {
						throw new Error(`${role} sent a second result`)
					}
					result = message
					if (writerIndex === undefined) {
						if (writerResults.some((writer) => !writer)) {
							throw new Error('Reader finished before final writer checkpoint')
						}
						if (!message.summary)
							throw new Error('Reader finished without a reconciliation summary')
						readerResult = message
					} else {
						let checkpoint = message.checkpoint
						if (
							!checkpoint ||
							checkpoint.accepted.length !== options.partitions ||
							checkpoint.acknowledged.length !== options.partitions ||
							checkpoint.accepted.some(
								(count, partition) =>
									partition % options.writerCount !== writerIndex &&
									(count !== 0 || checkpoint.acknowledged[partition] !== 0)
							)
						) {
							throw new Error('Invalid final checkpoint for writer partitions')
						}
						writerResults[writerIndex] = message
						checkpoints[writerIndex] = checkpoint
						let final = writerResults.every(Boolean)
						if (final || exchangeProgress)
							read.postMessage({ type: 'checkpoint', checkpoint: combined(), final })
					}
				}
			} catch (error) {
				failure.reject(error)
			}
		}
		worker.on('message', onMessage)
		try {
			let code = await Promise.race([waitForWorkerExit(worker), failure.promise])
			if (code !== 0) throw new Error(`${role} exited with code ${code}`)
			if (!result) throw new Error(`${role} exited without a successful result`)
		} finally {
			worker.off('message', onMessage)
		}
	}
	let workers = Promise.all([
		finished(read),
		...writers.map((writer, index) => finished(writer, index)),
	])
	try {
		signal.addEventListener('abort', stop, { once: true })
		if (signal.aborted) {
			stop()
		}
		await workers
		return { read: readerResult!, write: writerResults as TopicWorkerResult[] }
	} catch (error) {
		failure.reject(error)
		throw error
	} finally {
		clearTimeout(timer)
		signal.removeEventListener('abort', stop)
	}
}
