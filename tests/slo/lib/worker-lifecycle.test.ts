import { EventEmitter } from 'node:events'
import { expect, test } from 'vitest'

import { waitForWorkerExit } from './worker-lifecycle.ts'

test('preserves the original worker error until the thread has exited', async () => {
	let events = new EventEmitter()
	let failure = new Error('worker initialization failed')
	let exit = waitForWorkerExit(events)
	let settled = false

	void exit.catch(() => {
		settled = true
	})

	events.emit('error', failure)
	await Promise.resolve()

	expect(settled).toBe(false)

	events.emit('exit', 1)
	await expect(exit).rejects.toBe(failure)
})

test('releases the worker error listener after a normal exit', async () => {
	let events = new EventEmitter()
	let exit = waitForWorkerExit(events)

	events.emit('exit', 65)

	expect(await exit).toBe(65)
	expect(events.listenerCount('error')).toBe(0)
})
