import { channel } from 'node:diagnostics_channel'

import { afterAll, expect, inject, test } from 'vitest'

import { abortable } from '@ydbjs/abortable'
import { Driver } from '@ydbjs/core'

import { Session, SessionBusyError } from '../src/session.ts'
import { SessionPool, SessionPoolFullError } from '../src/session-pool.ts'

// Golden-path SessionPool and Session behavior against real YDB.
// Scenarios that need server-side fault injection (killing a session's
// stream mid-flight, holding CreateSession open, forcing a bad first attach
// message) use the controlled loopback server in ../src/session-pool.test.ts
// — there's no way to trigger those deterministically against a real server.
let driver = new Driver(inject('connectionString'), {
	'ydb.sdk.enable_discovery': false,
})
afterAll(() => driver.close())
await driver.ready()

/** Poll a condition until true or timeout — pool warm-up runs in the background. */
async function until(cond: () => boolean, timeoutMs = 5000): Promise<void> {
	let deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (cond()) return
		// oxlint-disable-next-line no-await-in-loop
		await new Promise((r) => setTimeout(r, 20))
	}
	throw new Error(`timed out waiting for condition (${timeoutMs}ms)`)
}

test('reuses the most recently released session first (LIFO)', async (tc) => {
	await using pool = new SessionPool(driver, { maxSize: 2 })

	let a = await pool.acquire(tc.signal)
	let b = await pool.acquire(tc.signal)
	let idA = a.session.id
	let idB = b.session.id
	expect(idA).not.toBe(idB)

	a[Symbol.dispose]()
	b[Symbol.dispose]() // top of the stack

	let next = await pool.acquire(tc.signal)
	expect(next.session.id).toBe(idB)
})

test('rejects new waiters once the wait queue hits the cap', async (tc) => {
	await using pool = new SessionPool(driver, { maxSize: 1, waitQueueFactor: 2 })

	let held = await pool.acquire(tc.signal)
	let queued = channel('ydb:query.session.waiter.enqueued')
	let full = Promise.withResolvers<void>()
	let count = 0
	let onQueued = (event: unknown) => {
		if ((event as { driver: unknown }).driver === driver.identity && ++count === 2)
			full.resolve()
	}
	queued.subscribe(onQueued)
	let waiters = Promise.allSettled([pool.acquire(tc.signal), pool.acquire(tc.signal)])
	try {
		await abortable(tc.signal, full.promise)
		expect(pool.stats.waiting).toBe(2)
		await expect(pool.acquire(tc.signal)).rejects.toBeInstanceOf(SessionPoolFullError)
	} finally {
		queued.unsubscribe(onQueued)
		await pool.close()
		held[Symbol.dispose]()
		await waiters
	}
})

test('a leased session has a server identity and cannot be leased twice', async (tc) => {
	await using pool = new SessionPool(driver, { maxSize: 1 })

	using lease = await pool.acquire(tc.signal)
	expect(() => lease.session.lease(() => {})).toThrow('already leased')
	expect(typeof lease.session.id).toBe('string')
	expect(typeof lease.session.nodeId).toBe('bigint')
})

test('throws SessionBusyError on a second concurrent claim', async (tc) => {
	let session = await Session.open(driver, tc.signal)

	try {
		using _ = session.claim()
		expect(() => session.claim()).toThrow(SessionBusyError)
	} finally {
		await session.close('pool_close')
	}
})

test('releases the claim on dispose so a second claim succeeds', async (tc) => {
	let session = await Session.open(driver, tc.signal)
	tc.onTestFinished(() => session.close('pool_close'))

	{
		using _ = session.claim()
		// scope holds the slot
	}

	expect(() => {
		using _ = session.claim()
	}).not.toThrow()
})

test('disposing an old claim cannot release the current RPC', async (tc) => {
	let session = await Session.open(driver, tc.signal)
	tc.onTestFinished(() => session.close('pool_close'))

	let held = session.claim()
	held[Symbol.dispose]()
	using _ = session.claim()
	expect(() => held[Symbol.dispose]()).not.toThrow()
	expect(() => session.claim()).toThrow(SessionBusyError)
})

test('warms the pool up to minSize on construction', async () => {
	await using pool = new SessionPool(driver, { maxSize: 5, minSize: 3 })

	await until(() => pool.stats.total === 3)

	expect(pool.stats.total).toBe(3)
	expect(pool.stats.idle).toBe(3)
	expect(pool.stats.busy).toBe(0)
})

test('does not warm any sessions when minSize defaults to 0', async () => {
	await using pool = new SessionPool(driver, { maxSize: 5 })

	// Give the event loop a chance — if warm-up were misfiring, creates
	// would have started by now.
	await new Promise((r) => setTimeout(r, 200))

	expect(pool.stats.total).toBe(0)
	expect(pool.stats.creating).toBe(0)
})

test('throws RangeError when minSize exceeds maxSize', () => {
	expect(() => new SessionPool(driver, { maxSize: 2, minSize: 5 })).toThrow(RangeError)
})
