import { EventEmitter } from 'node:events'
import { setImmediate } from 'node:timers/promises'

import { expect, test, vi } from 'vitest'

import { topicOptions } from './topic-options.ts'
import { runTopicWorkers } from './topic-workers.ts'

// Emitted lifecycle events make worker exit and result ordering deterministic.
class TestWorker extends EventEmitter {
	messages: unknown[] = []

	postMessage(message: unknown): void {
		this.messages.push(message)
	}
}

let options = topicOptions({ partitions: '1', drainTimeoutMs: '2000' })
function scenario(
	threads: { read: TestWorker; write: TestWorker },
	settings: typeof options,
	signal: AbortSignal
) {
	return runTopicWorkers(
		(entry) => (entry === 'topic.read' ? threads.read : threads.write),
		settings,
		signal
	)
}

let checkpoint = { accepted: [10], acknowledged: [10] }
let summary = {
	complete: true,
	failureCount: 0,
	producers: [{ accepted: 10, acknowledged: 10, delivered: 10, committed: 10 }],
}
let writerResult = { type: 'result', success: true, checkpoint, reconnects: 0 }
let readerResult = { type: 'result', success: true, summary, reconnects: 0 }

test('stops the writer before forwarding its final checkpoint to the reader', async () => {
	let read = new TestWorker()
	let write = new TestWorker()
	let stop = new AbortController()
	let start = vi.fn((entry: string) => (entry === 'topic.read' ? read : write))
	let completion = runTopicWorkers(start, options, stop.signal)
	expect(start.mock.calls).toEqual([
		['topic.read', { ...options, name: 'topic.read' }],
		['topic.write', { ...options, name: 'topic.write' }],
	])

	write.emit('message', { type: 'checkpoint', checkpoint })
	expect(read.messages).toEqual([])
	expect(write.messages).toEqual([])

	stop.abort()
	expect(write.messages).toEqual([{ type: 'stop' }])
	expect(read.messages).toEqual([])

	write.emit('message', writerResult)
	expect(read.messages).toEqual([{ type: 'checkpoint', checkpoint, final: true }])

	write.emit('exit', 0)
	read.emit('message', readerResult)
	read.emit('exit', 0)

	let result = await completion
	expect(result).toEqual({ read: readerResult, write: writerResult })
})

test('starts the writer drain when stop was requested before supervision', async () => {
	let read = new TestWorker()
	let write = new TestWorker()
	let completion = scenario({ read, write }, options, AbortSignal.abort())

	expect(write.messages).toEqual([{ type: 'stop' }])
	expect(read.messages).toEqual([])

	write.emit('message', writerResult)
	write.emit('exit', 0)
	read.emit('message', readerResult)
	read.emit('exit', 0)

	let result = await completion
	expect(result.read.summary).toEqual(summary)
	expect(result.write.checkpoint).toEqual(checkpoint)
})

test('fails a clean worker exit without a result', async (tc) => {
	let read = new TestWorker()
	let write = new TestWorker()
	let completion = scenario({ read, write }, options, tc.signal)

	read.emit('exit', 0)

	await expect(completion).rejects.toThrow('read exited without a successful result')
	expect(read.listenerCount('message')).toBe(0)
	expect(write.listenerCount('message')).toBe(0)
})

test('rejects a writer result before producer stop', async (tc) => {
	let read = new TestWorker()
	let write = new TestWorker()
	let completion = scenario({ read, write }, options, tc.signal)

	write.emit('message', writerResult)

	await expect(completion).rejects.toThrow('write finished before producer stop')
})

test('rejects a reader result before the final writer checkpoint', async () => {
	let read = new TestWorker()
	let write = new TestWorker()
	let completion = scenario({ read, write }, options, AbortSignal.abort())

	read.emit('message', readerResult)

	await expect(completion).rejects.toThrow('Reader finished before final writer checkpoint')
})

test('rejects a second result from the same worker', async () => {
	let read = new TestWorker()
	let write = new TestWorker()
	let completion = scenario({ read, write }, options, AbortSignal.abort())

	write.emit('message', writerResult)
	write.emit('message', writerResult)

	await expect(completion).rejects.toThrow('write sent a second result')
})

test('keeps failure after a later successful result and clean exit', async () => {
	let read = new TestWorker()
	let write = new TestWorker()
	let completion = scenario({ read, write }, options, AbortSignal.abort())

	write.emit('message', { type: 'result', success: false, error: 'integrity failure' })
	write.emit('message', writerResult)
	write.emit('exit', 0)
	read.emit('message', readerResult)
	read.emit('exit', 0)

	await expect(completion).rejects.toThrow('write: integrity failure')
})

test('preserves an uncaught worker error', async (tc) => {
	let read = new TestWorker()
	let write = new TestWorker()
	let failure = new Error('worker crashed')
	let completion = scenario({ read, write }, options, tc.signal)

	write.emit('error', failure)
	write.emit('exit', 1)

	await expect(completion).rejects.toBe(failure)
})

test('rejects a nonzero writer exit after its successful checkpoint', async () => {
	let read = new TestWorker()
	let write = new TestWorker()
	let completion = scenario({ read, write }, options, AbortSignal.abort())

	write.emit('message', writerResult)
	write.emit('exit', 7)

	await expect(completion).rejects.toThrow('write exited with code 7')
})

test('rejects a nonzero reader exit after its successful result', async () => {
	let read = new TestWorker()
	let write = new TestWorker()
	let completion = scenario({ read, write }, options, AbortSignal.abort())

	write.emit('message', writerResult)
	write.emit('exit', 0)
	read.emit('message', readerResult)
	read.emit('exit', 7)

	await expect(completion).rejects.toThrow('read exited with code 7')
})

test('waits for clean exits after both workers report success', async (tc) => {
	let read = new TestWorker()
	let write = new TestWorker()
	let completion = scenario({ read, write }, options, AbortSignal.abort())
	let completed = false
	let result = completion.then((value) => {
		completed = true
		return value
	})

	write.emit('message', writerResult)
	read.emit('message', readerResult)
	write.emit('exit', 0)
	await setImmediate(undefined, { signal: tc.signal })

	expect(completed).toBe(false)

	read.emit('exit', 0)
	await result
	expect(completed).toBe(true)
})

test('rejects a result without its final checkpoint', async () => {
	let read = new TestWorker()
	let write = new TestWorker()
	let completion = scenario({ read, write }, options, AbortSignal.abort())

	write.emit('message', { type: 'result', success: true, reconnects: 0 })

	await expect(completion).rejects.toThrow('Writer finished without a final checkpoint')
})

test('rejects a successful reader result without its summary', async () => {
	let read = new TestWorker()
	let write = new TestWorker()
	let completion = scenario({ read, write }, options, AbortSignal.abort())

	write.emit('message', writerResult)
	write.emit('exit', 0)
	read.emit('message', { type: 'result', success: true, reconnects: 0 })
	read.emit('exit', 0)

	await expect(completion).rejects.toThrow('Reader finished without a reconciliation summary')
})

test('fails when the reader never finishes its drain', async () => {
	vi.useFakeTimers()
	try {
		let read = new TestWorker()
		let write = new TestWorker()
		let completion = scenario({ read, write }, options, AbortSignal.abort())
		let outcome = completion.catch((error: unknown) => error)

		write.emit('message', writerResult)
		write.emit('exit', 0)
		await vi.advanceTimersByTimeAsync(options.drainTimeoutMs)

		let failure = await outcome
		expect(failure).toEqual(new Error('Topic workers exceeded the drain deadline'))
	} finally {
		vi.useRealTimers()
	}
})
