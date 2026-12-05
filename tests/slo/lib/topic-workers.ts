import type { EventEmitter } from 'node:events'
import { withResolvers } from '@ydbjs/abortable'

import type { TopicOracleSnapshot, TopicWriteCheckpoint } from './topic-oracle.ts'
import type { topicOptions } from './topic-options.ts'
import type { ControlMessage, WorkerData } from './worker-api.ts'
import { waitForWorkerExit } from './worker-lifecycle.ts'

export type TopicWorkerResult = {
	success: boolean
	error?: string
	checkpoint?: TopicWriteCheckpoint
	summary?: TopicOracleSnapshot
	reconnects: number
}

type TopicWorker = EventEmitter & { postMessage(message: TopicWorkerControl): void }

export type TopicWorkerControl =
	| ControlMessage
	| { type: 'checkpoint'; checkpoint: TopicWriteCheckpoint; final: true }

type TopicWorkerMessage = { type: 'result' } & TopicWorkerResult

export async function runTopicWorkers(
	startWorker: (entry: string, data: WorkerData) => TopicWorker,
	options: ReturnType<typeof topicOptions>,
	signal: AbortSignal
): Promise<{ read: TopicWorkerResult; write: TopicWorkerResult }> {
	let read = startWorker('topic.read', { ...options, name: 'topic.read' })
	let write = startWorker('topic.write', { ...options, name: 'topic.write' })
	let results: Partial<Record<'read' | 'write', TopicWorkerResult>> = {}
	let failure = withResolvers<never>()
	let timer: ReturnType<typeof setTimeout> | undefined
	let stop = () => {
		write.postMessage({ type: 'stop' })
		timer = setTimeout(
			() => failure.reject(new Error('Topic workers exceeded the drain deadline')),
			options.drainTimeoutMs
		)
	}
	let finished = async (role: 'read' | 'write', worker: TopicWorker) => {
		let onMessage = (message: TopicWorkerMessage) => {
			try {
				if (message.type === 'result') {
					if (!message.success) {
						throw new Error(`${role}: ${message.error ?? 'worker failed'}`)
					}
					if (!signal.aborted) {
						throw new Error(`${role} finished before producer stop`)
					}
					if (results[role]) throw new Error(`${role} sent a second result`)
					if (role === 'read' && !results.write) {
						throw new Error('Reader finished before final writer checkpoint')
					}
					if (role === 'read' && !message.summary)
						throw new Error('Reader finished without a reconciliation summary')
					results[role] = message
					if (role === 'write') {
						let checkpoint = message.checkpoint
						if (!checkpoint)
							throw new Error('Writer finished without a final checkpoint')
						read.postMessage({ type: 'checkpoint', checkpoint, final: true })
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
			if (!results[role]) throw new Error(`${role} exited without a successful result`)
		} finally {
			worker.off('message', onMessage)
		}
	}
	let workers = Promise.all([finished('read', read), finished('write', write)])
	try {
		signal.addEventListener('abort', stop, { once: true })
		if (signal.aborted) stop()
		await workers
		return { read: results.read!, write: results.write! }
	} catch (error) {
		failure.reject(error)
		throw error
	} finally {
		clearTimeout(timer)
		signal.removeEventListener('abort', stop)
	}
}
