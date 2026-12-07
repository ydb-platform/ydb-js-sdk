import { EventEmitter, once } from 'node:events'

import { expect, test } from 'vitest'

import { runPaced } from './worker-api.ts'

test('preserves an independent final error when shutdown starts during the operation', async (tc) => {
	let ctrl = new AbortController()
	let gate = new EventEmitter()
	let entered = once(gate, 'entered', { signal: tc.signal })
	let cause = new DOMException('operation deadline', 'TimeoutError')

	let run = runPaced(
		0,
		async () => {
			gate.emit('entered')
			await once(gate, 'finish', { signal: tc.signal })
		},
		ctrl.signal,
		1
	)

	await entered
	ctrl.abort()
	gate.emit('error', cause)

	await expect(run).rejects.toBe(cause)
})

test('rejects a cancelled in-flight operation even after admission has stopped', async (tc) => {
	let ctrl = new AbortController()
	let gate = new EventEmitter()
	let entered = once(gate, 'entered', { signal: tc.signal })
	let reason = new DOMException('planned stop', 'AbortError')
	let cancellation = new Error('operation aborted', { cause: reason })
	cancellation.name = 'AbortError'

	let run = runPaced(
		0,
		async () => {
			gate.emit('entered')
			await once(gate, 'finish', { signal: tc.signal })
		},
		ctrl.signal,
		1
	)

	await entered
	ctrl.abort(reason)
	gate.emit('error', cancellation)

	await expect(run).rejects.toBe(cancellation)
})

test('stops admission and waits for every outstanding response', async () => {
	let admission = new AbortController()
	let started = Promise.withResolvers<void>()
	let requests = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
	let calls = 0

	let run = runPaced(
		0,
		() => {
			let request = requests[calls++]!

			if (calls === requests.length) {
				started.resolve()
			}

			return request.promise
		},
		admission.signal,
		requests.length
	)

	await started.promise
	admission.abort()
	requests[1]!.resolve()

	let firstToFinish = await Promise.race([
		run.then(() => 'worker'),
		new Promise<string>((resolve) => setImmediate(resolve, 'next turn')),
	])
	expect(firstToFinish).toBe('next turn')

	requests[0]!.resolve()
	await run

	expect(calls).toBe(2)
})

test('an unpaced worker with default concurrency can finish on stop', async () => {
	let admission = new AbortController()
	let calls = 0

	await runPaced(
		0,
		async () => {
			calls++
			admission.abort()
		},
		admission.signal
	)

	expect(calls).toBe(1)
})
