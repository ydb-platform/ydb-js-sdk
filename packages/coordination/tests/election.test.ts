import { afterAll, beforeEach, expect, inject, onTestFinished, test } from 'vitest'

import { Driver } from '@ydbjs/core'
import { CoordinationClient, type CoordinationSession } from '@ydbjs/coordination'
import { YDBError } from '@ydbjs/error'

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
let session: CoordinationSession

beforeEach(async (ctx) => {
	let suffix = `${Date.now()}-${Math.floor(Math.random() * 0xffff).toString(16)}`
	testNodePath = `/local/test-coord-election-${suffix}`

	await client.createNode(testNodePath, {}, ctx.signal)
	let opened: CoordinationSession | undefined
	onTestFinished(async () => {
		opened?.destroy()
		await client.dropNode(testNodePath, AbortSignal.timeout(5000))
	})
	opened = await client.createSession(testNodePath, {}, ctx.signal)
	session = opened
})

// Election.campaign() acquires with `ephemeral` left at its default (false),
// and Election has no `create()` of its own — unlike Mutex, which always
// acquires with `ephemeral: true` and therefore self-creates. So campaigning
// only works if *something* created the underlying semaphore first. The only
// way to do that today is to reach in through `session.semaphore(name)`,
// which targets the same server-side semaphore by name.
test('rejects when campaigning against a non-existent semaphore', async (tc) => {
	let election = session.election(`election-${Date.now()}`)

	await expect(election.campaign(new Uint8Array(), tc.signal)).rejects.toBeInstanceOf(YDBError)
})

test('wins leadership after semaphore is pre-created', async (tc) => {
	let name = `election-${Date.now()}`
	await session.semaphore(name).create({ limit: 1 }, tc.signal)

	let election = session.election(name)
	let data = new TextEncoder().encode('candidate-a')

	await using leadership = await election.campaign(data, tc.signal)

	expect(leadership.signal.aborted).toBe(false)

	let leader = await election.leader(tc.signal)
	expect(Uint8Array.from(leader!.data)).toEqual(data)
})

test('releases leadership so a second candidate can win', async (tc) => {
	let name = `election-${Date.now()}`
	await session.semaphore(name).create({ limit: 1 }, tc.signal)

	let electionA = session.election(name)
	let dataA = new TextEncoder().encode('candidate-a')
	await using leadershipA = await electionA.campaign(dataA, tc.signal)

	// Candidate B campaigns on the same election — must block while A leads.
	await using sessionB = await client.createSession(testNodePath, {}, tc.signal)
	let electionB = sessionB.election(name)
	let dataB = new TextEncoder().encode('candidate-b')

	let [leadershipB] = await Promise.all([
		electionB.campaign(dataB, tc.signal),
		(async () => {
			await expect
				.poll(async () =>
					(
						await session.semaphore(name).describe({ waiters: true }, tc.signal)
					).waiters?.some((waiter) => waiter.sessionId === sessionB.sessionId)
				)
				.toBe(true)
			await leadershipA.resign(tc.signal)
		})(),
	])
	await using winner = leadershipB
	let leader = await electionB.leader(tc.signal)
	expect(Uint8Array.from(leader!.data)).toEqual(dataB)
	expect(winner.signal.aborted).toBe(false)
})

test('returns null for a vacant pre-created semaphore', async (tc) => {
	let name = `election-${Date.now()}`
	await session.semaphore(name).create({ limit: 1 }, tc.signal)

	await expect(session.election(name).leader(tc.signal)).resolves.toBeNull()
})

test('reports the winning candidate as first leader change', async (tc) => {
	let name = `election-${Date.now()}`
	await session.semaphore(name).create({ limit: 1 }, tc.signal)

	await using sessionB = await client.createSession(testNodePath, {}, tc.signal)
	let data = new TextEncoder().encode('winner')
	let [state, leadership] = await Promise.all([
		(async () => {
			for await (let current of session.election(name).observe(tc.signal)) return current
			throw new Error('Election observation ended before a leader was elected')
		})(),
		sessionB.election(name).campaign(data, tc.signal),
	])
	await using winner = leadership
	expect(winner.signal.aborted).toBe(false)
	expect(Uint8Array.from(state.data)).toEqual(data)
	expect(state.isMe).toBe(false)
})
