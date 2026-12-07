import { afterAll, beforeEach, expect, inject, onTestFinished, test } from 'vitest'

import { Driver } from '@ydbjs/core'
import {
	CoordinationClient,
	type CoordinationSession,
	LeaderChangedError,
	LeaseReleasedError,
} from '@ydbjs/coordination'

// #region setup
declare module 'vitest' {
	export interface ProvidedContext {
		connectionString: string
	}
}

let driver = new Driver(inject('connectionString'), {
	'ydb.sdk.enable_discovery': false,
})

afterAll(() => driver.close())
await driver.ready()

let client = new CoordinationClient(driver)

let testNodePath: string
let electionName: string
let sessionA: CoordinationSession

beforeEach(async (ctx) => {
	let suffix = `${Date.now()}-${Math.floor(Math.random() * 0xffff).toString(16)}`
	testNodePath = `/local/test-coord-elec-${suffix}`
	electionName = `election-${suffix}`

	await client.createNode(testNodePath, {}, ctx.signal)
	let opened: CoordinationSession | undefined
	onTestFinished(async () => {
		opened?.destroy()
		await client.dropNode(testNodePath, AbortSignal.timeout(5000))
	})
	opened = await client.createSession(testNodePath, {}, ctx.signal)
	sessionA = opened

	await sessionA.semaphore(electionName).create({ limit: 1 }, ctx.signal)
})
// #endregion

test('returns null for a vacant pre-created semaphore', async (tc) => {
	let election = sessionA.election(electionName)

	let info = await election.leader(tc.signal)

	expect(info).toBeNull()
})

test('campaign becomes leader', async (tc) => {
	let election = sessionA.election(electionName)
	let payload = Buffer.from('candidate-A')

	await using _leadership = await election.campaign(payload, tc.signal)

	let info = await election.leader(tc.signal)

	expect(info).not.toBeNull()
	expect(Buffer.from(info!.data)).toEqual(payload)
})

test('resign releases leadership', async (tc) => {
	let election = sessionA.election(electionName)

	let leadership = await election.campaign(Buffer.from('A'), tc.signal)
	await leadership.resign(tc.signal)

	let info = await election.leader(tc.signal)

	expect(info).toBeNull()
})

test('async dispose resigns', async (tc) => {
	let election = sessionA.election(electionName)

	{
		await using _leadership = await election.campaign(Buffer.from('A'), tc.signal)
	}

	// After dispose the semaphore is free — a second campaign must succeed immediately
	await using leadership2 = await election.campaign(Buffer.from('A2'), tc.signal)

	expect(leadership2.signal.aborted).toBe(false)
})

test('proclaim updates semaphore data and preserves the elected owner data', async (tc) => {
	let election = sessionA.election(electionName)

	await using _leadership = await election.campaign(Buffer.from('initial'), tc.signal)

	await _leadership.proclaim(Buffer.from('updated'), tc.signal)

	await using observer = await client.createSession(testNodePath, {}, tc.signal)
	let description = await observer.semaphore(electionName).describe({}, tc.signal)
	let current = await observer.election(electionName).leader(tc.signal)

	expect(Buffer.from(description.data)).toEqual(Buffer.from('updated'))
	expect(Buffer.from(current!.data)).toEqual(Buffer.from('initial'))
})

test('second campaign waits until first leader resigns', async (tc) => {
	await using sessionB = await client.createSession(testNodePath, {}, tc.signal)

	let electionA = sessionA.election(electionName)
	let electionB = sessionB.election(electionName)

	// Session A becomes leader
	await using leadershipA = await electionA.campaign(Buffer.from('A'), tc.signal)

	let [won] = await Promise.all([
		electionB.campaign(Buffer.from('B'), tc.signal),
		(async () => {
			await expect
				.poll(async () =>
					(
						await sessionA
							.semaphore(electionName)
							.describe({ waiters: true }, tc.signal)
					).waiters?.some((waiter) => waiter.sessionId === sessionB.sessionId)
				)
				.toBe(true)
			await leadershipA.resign(tc.signal)
		})(),
	])
	await using leadershipB = won
	expect(leadershipB.signal.aborted).toBe(false)

	let info = await electionB.leader(tc.signal)

	expect(info).not.toBeNull()
	expect(Buffer.from(info!.data)).toEqual(Buffer.from('B'))
})

test('observe detects when a leader appears', async (tc) => {
	// sessionA observes, sessionB campaigns — separate sessions keep request
	// registries independent so the watch and the acquire do not interfere.
	await using sessionB = await client.createSession(testNodePath, {}, tc.signal)

	let [observed, elected] = await Promise.all([
		(async () => {
			for await (let state of sessionA.election(electionName).observe(tc.signal)) return state
			throw new Error('Election observation ended before a leader was elected')
		})(),
		sessionB.election(electionName).campaign(Buffer.from('leader-B'), tc.signal),
	])
	await using leadership = elected
	expect(leadership.signal.aborted).toBe(false)
	expect(Buffer.from(observed.data)).toEqual(Buffer.from('leader-B'))
})

test('observe sets isMe true when the observing session is the leader', async (tc) => {
	let election = sessionA.election(electionName)

	// Campaign first so the first watch snapshot already has an owner
	await using _leadership = await election.campaign(Buffer.from('leader-A'), tc.signal)

	let firstState: { isMe: boolean; data: Buffer } | undefined

	for await (let state of election.observe(tc.signal)) {
		firstState = { isMe: state.isMe, data: Buffer.from(state.data) }
		break
	}

	expect(firstState).toBeDefined()
	expect(firstState!.isMe).toBe(true)
	expect(firstState!.data).toEqual(Buffer.from('leader-A'))
})

test('observe tracks leader change and no-leader transition', async (tc) => {
	// Three sessions: A = initial leader, B = dedicated observer, C = second leader.
	// Keeping observe and campaign on separate sessions avoids request registry conflicts.
	await using sessionB = await client.createSession(testNodePath, {}, tc.signal)
	await using sessionC = await client.createSession(testNodePath, {}, tc.signal)

	// A becomes leader before observation starts so the first snapshot is non-empty
	await using leadershipA = await sessionA
		.election(electionName)
		.campaign(Buffer.from('A'), tc.signal)

	let observations = sessionB.election(electionName).observe(tc.signal)
	let states = observations[Symbol.asyncIterator]()
	try {
		let first = await states.next()
		expect(first.done).toBe(false)
		expect(first.value.isMe).toBe(false)
		expect(Buffer.from(first.value.data)).toEqual(Buffer.from('A'))

		await leadershipA.resign(tc.signal)
		let vacant = await states.next()
		expect(vacant.done).toBe(false)
		expect(vacant.value.isMe).toBe(false)
		expect(vacant.value.data).toHaveLength(0)

		await using leadershipC = await sessionC
			.election(electionName)
			.campaign(Buffer.from('C'), tc.signal)
		expect(leadershipC.signal.aborted).toBe(false)
		let last = await states.next()
		expect(last.done).toBe(false)
		expect(last.value.isMe).toBe(false)
		expect(Buffer.from(last.value.data)).toEqual(Buffer.from('C'))
	} finally {
		await states.return?.()
	}
})

test('observe ends gracefully when signal is already aborted', async () => {
	let election = sessionA.election(electionName)
	let ctrl = new AbortController()
	ctrl.abort()

	let iterations = 0

	// When the signal is already aborted the underlying watchSemaphore may throw
	// the abort reason before yielding.  Both outcomes are acceptable — the
	// important contract is that no items are yielded.
	try {
		for await (let _ of election.observe(ctrl.signal)) {
			iterations++
		}
	} catch (error) {
		if (error !== ctrl.signal.reason) throw error
	}

	expect(iterations).toBe(0)
})

test('leadership signal aborts when leader resigns', async (tc) => {
	let election = sessionA.election(electionName)

	let leadership = await election.campaign(Buffer.from('A'), tc.signal)

	// Signal must be alive while holding leadership
	expect(leadership.signal.aborted).toBe(false)

	await leadership.resign(tc.signal)

	// After resign the underlying lease is released — signal must abort
	expect(leadership.signal.aborted).toBe(true)
})

test('leader state signal aborts when the leader changes', async (tc) => {
	// A campaigns. B observes and collects two states: A-is-leader → no-leader.
	// When observe yields the second state, it aborts the first state's signal.
	await using sessionB = await client.createSession(testNodePath, {}, tc.signal)

	await using leadershipA = await sessionA
		.election(electionName)
		.campaign(Buffer.from('A'), tc.signal)

	let observations = sessionB.election(electionName).observe(tc.signal)
	let states = observations[Symbol.asyncIterator]()
	try {
		let first = await states.next()
		expect(first.done).toBe(false)
		let signal: AbortSignal = first.value.signal
		expect(signal.aborted).toBe(false)
		await leadershipA.resign(tc.signal)
		expect((await states.next()).done).toBe(false)
		expect(signal.aborted).toBe(true)
		expect(signal.reason).toBeInstanceOf(LeaderChangedError)
	} finally {
		await states.return?.()
	}
})

test('leadership.signal.reason is LeaseReleasedError after resign', async (tc) => {
	let election = sessionA.election(electionName)

	let leadership = await election.campaign(Buffer.from('A'), tc.signal)
	await leadership.resign(tc.signal)

	expect(leadership.signal.reason).toBeInstanceOf(LeaseReleasedError)
})

test('double resign is idempotent', async (tc) => {
	let election = sessionA.election(electionName)

	let leadership = await election.campaign(Buffer.from('A'), tc.signal)
	await leadership.resign(tc.signal)
	await expect(leadership.resign(tc.signal)).resolves.toBeUndefined()
})

test('N sessions race for leadership — exactly one wins', async (tc) => {
	let N = 4

	let sessions: CoordinationSession[] = []
	for (let i = 0; i < N; i++) {
		// oxlint-disable-next-line no-await-in-loop
		let session = await client.createSession(testNodePath, {}, tc.signal)
		tc.onTestFinished(() => session.destroy())
		sessions.push(session)
	}

	// All sessions campaign simultaneously with short timeout so N-1 losers
	// reject quickly instead of hanging until the test's own timeout.
	let results = await Promise.allSettled(
		sessions.map((s) =>
			s
				.election(electionName)
				.campaign(
					Buffer.from(`c${s.sessionId}`),
					AbortSignal.any([tc.signal, AbortSignal.timeout(3000)])
				)
		)
	)

	let winners = results.filter((r) => r.status === 'fulfilled')

	// Exactly one should have won within the timeout
	expect(winners).toHaveLength(1)

	// Clean up — resign all winners
	for (let r of winners) {
		// oxlint-disable-next-line no-await-in-loop
		await r.value.resign(tc.signal)
	}
})
