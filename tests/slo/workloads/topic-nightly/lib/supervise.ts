import assert from 'node:assert/strict'
import type { EventEmitter } from 'node:events'

import { abortable } from '@ydbjs/abortable'

import { waitForWorkerExit } from '../../../lib/worker-lifecycle.ts'
import type { createTopicAuth } from './auth.ts'
import type { monitor } from './monitor.ts'
import { drainMs, partitions, writers } from './partition.ts'

type Thread = EventEmitter & { postMessage(message: unknown): void }
type WorkerReport = ReturnType<Awaited<ReturnType<typeof monitor>>['finish']> & {
	tokenRenewal: ReturnType<ReturnType<typeof createTopicAuth>['finish']>
	counts: number[]
}
type WriterResult = WorkerReport & { accepted: number; acknowledged: number }
type ReaderResult = WorkerReport & { delivered: number[]; offsets: bigint[]; duplicates: number }

async function result<T>(worker: Thread): Promise<T> {
	let value: T | undefined
	let reports = 0
	worker.on('message', (message) => {
		if (message.type === 'result') {
			value = message.result
			reports++
		}
	})
	let code = await waitForWorkerExit(worker)
	assert.equal(code, 0, 'Worker failed')
	assert(value && reports === 1, 'Expected one final worker result')
	return value
}

export async function supervise(
	reader: Thread,
	producers: Thread[],
	durationMs: number,
	verify: (offsets: bigint[], signal: AbortSignal) => Promise<void>
) {
	let drain = new AbortController()
	let deadline: ReturnType<typeof setTimeout> | undefined
	let committed = Array<number>(partitions).fill(0)
	let targets: number[] | undefined

	function drainReader() {
		if (targets && targets.every((count, p) => committed[p]! >= count)) {
			reader.postMessage({ type: 'finish' })
		}
	}

	reader.on('message', (message) => {
		if (message.type !== 'committed') return
		committed = message.counts
		if (!deadline) {
			for (let [index, writer] of producers.entries()) {
				let count = 0
				for (let i = index; i < partitions; i += writers) count += committed[i]!
				writer.postMessage({ type: 'credit', committed: count })
			}
		}
		drainReader()
	})

	let reports = producers.map(async (writer) => {
		writer.on('message', (message) => {
			if (message.type === 'supply') reader.postMessage(message)
		})
		let report = await result<WriterResult>(writer)
		assert(deadline, 'Writer exited before stop')
		return report
	})
	let writersDone = Promise.all(reports).then((write) => {
		targets = Array.from(
			{ length: partitions },
			(_, p) => write[p % writers]!.counts[Math.floor(p / writers)]!
		)
		assert(
			targets.every((n) => n > 0),
			'Partition received no traffic'
		)
		drainReader()
		return write
	})
	let readerDone = result<ReaderResult>(reader).then((read) => {
		assert(targets, 'Reader exited before writers')
		assert.deepEqual(read.delivered, targets, 'Incomplete Topic delivery')
		assert.deepEqual(read.counts, targets, 'Incomplete Topic commits')
		return read
	})

	let stop = setTimeout(() => {
		deadline = setTimeout(() => drain.abort(new Error('Topic drain deadline expired')), drainMs)
		reader.postMessage({ type: 'stop' })
		for (let writer of producers) writer.postMessage({ type: 'stop' })
	}, durationMs)

	try {
		let [read, write] = await abortable(drain.signal, Promise.all([readerDone, writersDone]))
		await abortable(drain.signal, verify(read.offsets, drain.signal))
		return { read, write }
	} finally {
		clearTimeout(stop)
		clearTimeout(deadline)
	}
}
