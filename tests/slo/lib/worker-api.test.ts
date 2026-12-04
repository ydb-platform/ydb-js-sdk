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

test('completes successfully for an operation aborted by the planned stop', async (tc) => {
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

	await expect(run).resolves.toBeUndefined()
})
