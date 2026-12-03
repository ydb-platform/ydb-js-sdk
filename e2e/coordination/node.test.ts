import { afterAll, beforeEach, expect, inject, onTestFinished, test } from 'vitest'

import { Driver } from '@ydbjs/core'
import { CoordinationClient, SessionClosedError } from '@ydbjs/coordination'
import { YDBError } from '@ydbjs/error'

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
let ownsNode: boolean

async function createTestNode(
	config: Parameters<CoordinationClient['createNode']>[1],
	signal: AbortSignal
) {
	await client.createNode(testNodePath, config, signal)
	ownsNode = true
}

beforeEach(() => {
	ownsNode = false
	onTestFinished(async () => {
		if (ownsNode) await client.dropNode(testNodePath, AbortSignal.timeout(5000))
	})
	testNodePath = `/local/test-coord-node-${Date.now()}-${Math.floor(Math.random() * 0xffff).toString(16)}`
})
// #endregion

test('creates and describes a coordination node', async (tc) => {
	await createTestNode({ selfCheckPeriod: 1000, sessionGracePeriod: 5000 }, tc.signal)

	let description = await client.describeNode(testNodePath, tc.signal)

	expect(description.config.selfCheckPeriod).toBe(1000)
	expect(description.config.sessionGracePeriod).toBe(5000)
})

test('alters node configuration', async (tc) => {
	await createTestNode({ selfCheckPeriod: 1000, sessionGracePeriod: 5000 }, tc.signal)

	await client.alterNode(
		testNodePath,
		{ selfCheckPeriod: 2000, sessionGracePeriod: 10000 },
		tc.signal
	)

	let description = await client.describeNode(testNodePath, tc.signal)

	expect(description.config.selfCheckPeriod).toBe(2000)
	expect(description.config.sessionGracePeriod).toBe(10000)
})

test('drops a coordination node', async (tc) => {
	await createTestNode({}, tc.signal)

	await client.dropNode(testNodePath, tc.signal)
	ownsNode = false

	// Node is gone — describe must reject
	await expect(client.describeNode(testNodePath, tc.signal)).rejects.toBeInstanceOf(YDBError)
})

test('describes a non-existent node throws an error', async (tc) => {
	await expect(client.describeNode(testNodePath, tc.signal)).rejects.toBeInstanceOf(YDBError)
})

test('creates a session on an existing node', async (tc) => {
	await createTestNode({}, tc.signal)

	using session = await client.createSession(testNodePath, {}, tc.signal)

	expect(session.sessionId).not.toBeNull()
	await session.close(tc.signal)
})

test('closes a session gracefully via async dispose', async (tc) => {
	await createTestNode({}, tc.signal)

	// Session signal must be alive inside the block and the dispose must not throw
	await using session = await client.createSession(testNodePath, {}, tc.signal)

	expect(session.sessionId).not.toBeNull()
	expect(session.signal.aborted).toBe(false)
})

test('withSession runs callback and returns result', async (tc) => {
	await createTestNode({}, tc.signal)

	let result = await client.withSession(
		testNodePath,
		async (session) => {
			expect(session.sessionId).not.toBeNull()
			return 'ok'
		},
		{},
		tc.signal
	)

	expect(result).toBe('ok')
})

test('createSession rejects when signal is already aborted', async (tc) => {
	await createTestNode({}, tc.signal)

	let aborted = AbortSignal.abort(new Error('pre-aborted'))

	await expect(client.createSession(testNodePath, {}, aborted)).rejects.toThrow('pre-aborted')
})

test('session.signal.reason is SessionClosedError after close', async (tc) => {
	await createTestNode({}, tc.signal)

	using session = await client.createSession(testNodePath, {}, tc.signal)
	await session.close(tc.signal)

	expect(session.signal.aborted).toBe(true)
	expect(session.signal.reason).toBeInstanceOf(SessionClosedError)
})

test('session.signal carries custom reason after destroy', async (tc) => {
	await createTestNode({}, tc.signal)

	using session = await client.createSession(testNodePath, {}, tc.signal)
	let reason = new Error('custom destroy reason')
	session.destroy(reason)

	expect(session.signal.aborted).toBe(true)
	expect(session.signal.reason).toBe(reason)
})
