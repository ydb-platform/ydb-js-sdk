import { EventEmitter } from 'node:events'
import { expect, test, vi } from 'vitest'

import { drainMs, partitions, writers } from '../../workloads/topic-nightly/lib/partition.ts'
import { supervise } from '../../workloads/topic-nightly/lib/supervise.ts'

// Explicit thread events let a commit arrive before or after a writer's final result.
class Thread extends EventEmitter {
	postMessage = vi.fn()

	finish(result: object) {
		this.emit('message', { type: 'result', result })
		this.emit('exit', 0)
	}
}

function run() {
	let reader = new Thread()
	let producers = Array.from({ length: writers }, () => new Thread())
	let counts = Array.from({ length: partitions }, (_, p) => p + 1)
	let verify = vi.fn(async (_offsets: bigint[], _signal: AbortSignal) => {})
	let result = supervise(reader, producers, 1000, verify)
	let stopWriters = async () => {
		await vi.advanceTimersByTimeAsync(1000)
		for (let [index, writer] of producers.entries()) {
			writer.finish({ counts: counts.filter((_, p) => p % writers === index) })
		}
		await vi.advanceTimersByTimeAsync(0)
	}
	return { reader, producers, counts, verify, result, stopWriters }
}

test('releases only the owning writer’s capacity and waits for every final commit', async (tc) => {
	vi.useFakeTimers()
	tc.onTestFinished(() => {
		vi.useRealTimers()
	})
	let { reader, producers, counts, verify, result, stopWriters } = run()
	let partial = counts.slice()
	partial[0] = 0
	reader.emit('message', { type: 'committed', counts: partial })
	expect(producers[0]!.postMessage).toHaveBeenLastCalledWith({
		type: 'credit',
		committed: 5 + 9 + 13 + 17 + 21,
	})
	await stopWriters()
	expect(reader.postMessage).toHaveBeenLastCalledWith({ type: 'stop' })
	reader.emit('message', { type: 'committed', counts })
	expect(reader.postMessage).toHaveBeenLastCalledWith({ type: 'finish' })
	let offsets = counts.map((n) => BigInt(n + 40))
	reader.finish({ counts, delivered: counts, offsets })
	await result
	expect(verify).toHaveBeenCalledWith(offsets, expect.any(AbortSignal))
})

test('fails an incomplete nightly drain before publishing a successful result', async (tc) => {
	vi.useFakeTimers()
	tc.onTestFinished(() => {
		vi.useRealTimers()
	})
	let { result, stopWriters, verify } = run()
	await stopWriters()
	let failure = result.catch((error: unknown) => error)
	await vi.advanceTimersByTimeAsync(drainMs)
	expect(await failure).toMatchObject({ message: 'Topic drain deadline expired' })
	expect(verify).not.toHaveBeenCalled()
})

test('propagates failure to confirm the durable consumer offsets', async (tc) => {
	vi.useFakeTimers()
	tc.onTestFinished(() => {
		vi.useRealTimers()
	})
	let { reader, counts, verify, result, stopWriters } = run()
	reader.emit('message', { type: 'committed', counts })
	await stopWriters()
	verify.mockRejectedValue(new Error('Unconfirmed server offset'))
	reader.finish({ counts, delivered: counts, offsets: counts.map(BigInt) })
	await expect(result).rejects.toThrow('Unconfirmed server offset')
})
