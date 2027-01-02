import { create } from '@bufbuild/protobuf'
import { PileState_State } from '@ydbjs/api/bridge'
import { ListEndpointsResultSchema } from '@ydbjs/api/discovery'
import { MessageSizeError, Status } from '@ydbjs/grpc'
import { expect, test, vi } from 'vitest'
import { setImmediate } from 'node:timers/promises'

import { overloadedError } from '../../../../tests/rpc/grpc-status.ts'
import { EndpointsUnavailableError } from '../errors.ts'
import {
	type DiscoveryResult,
	defaultProtoEndpoint,
	mapDiscoveryResult,
} from './endpoints-runtime.ts'
import type { DiscoveredEndpoint } from './endpoints-state.ts'
import type { EndpointRef } from './snapshot.ts'
import {
	type EndpointPoolHarness,
	capture,
	discoveryResult,
	endpoint,
	makeEndpointPool,
	makeFakeConnectionFactory,
	makeFakeDiscovery,
	pile,
	settle,
} from './endpoints.fixtures.ts'

let setup = function setup(
	endpoints: DiscoveredEndpoint[],
	over: Parameters<typeof makeEndpointPool>[0] = {}
): EndpointPoolHarness {
	let discovery = over.discovery ?? makeFakeDiscovery()
	let connections = over.connections ?? makeFakeConnectionFactory()
	discovery.push(discoveryResult(endpoints))
	return makeEndpointPool({ ...over, discovery, connections })
}

test('rediscovery diagnostics survive collection before subscribing', async (tc) => {
	let discovery = makeFakeDiscovery()
	using h = setup([endpoint(1)], { discovery })
	await h.pool.ready(tc.signal)

	discovery.push(discoveryResult([endpoint(2)]))
	h.pool.forceRediscovery()
	await settle()
	await setImmediate()
	globalThis.gc!()

	// Subscribe before the collected channels' finalizers get their next turn.
	using retired = capture('ydb:driver.connection.retired')
	using completed = capture('ydb:driver.discovery.completed')
	await setImmediate()

	discovery.push(discoveryResult([endpoint(3)]))
	h.pool.forceRediscovery()
	await settle()

	expect(h.pool.acquire().endpoint.nodeId).toBe(3n)
	expect(retired.events).toEqual([expect.objectContaining({ nodeId: 2n })])
	expect(completed.events).toEqual([
		expect.objectContaining({ addedCount: 1, removedCount: 1, totalCount: 1 }),
	])
})

test('acquire routes to a discovered node after ready', async (tc) => {
	using h = setup([endpoint(1), endpoint(2)])
	await h.pool.ready(tc.signal)
	let conn = h.pool.acquire()
	expect([1n, 2n]).toContain(conn.endpoint.nodeId)
})

test('channels are materialized lazily on first acquire, then reused', async (tc) => {
	using h = setup([endpoint(1), endpoint(2)])
	await h.pool.ready(tc.signal)
	expect(h.connections.factoryCalls()).toBe(0)

	h.pool.acquire(1n)
	expect(h.connections.factoryCalls()).toBe(1)

	h.pool.acquire(1n)
	expect(h.connections.factoryCalls()).toBe(1)
})

test('a pessimized node is skipped on the next acquire', async (tc) => {
	using h = setup([endpoint(1), endpoint(2)])
	await h.pool.ready(tc.signal)
	h.discovery.hang()

	h.pool.penalize(1n)
	await settle()

	expect(h.discovery.callCount()).toBe(2)
	expect(h.pool.acquire().endpoint.nodeId).toBe(2n)
})

test('a successful RPC optimistically un-bans a node', async (tc) => {
	using h = setup([endpoint(1), endpoint(2)])
	await h.pool.ready(tc.signal)
	h.discovery.hang()

	h.pool.penalize(1n)
	await settle()
	expect(h.pool.snapshot.byNodeId.get(1n)!.state).toBe('pessimized')

	h.pool.recover(1n)
	await settle()
	expect(h.pool.snapshot.byNodeId.get(1n)!.state).toBe('active')
})

test('a new discovery round is reflected in routing', async (tc) => {
	let discovery = makeFakeDiscovery()
	using h = setup([endpoint(1), endpoint(2)], { discovery })
	await h.pool.ready(tc.signal)

	using added = capture('ydb:driver.connection.added')
	using retired = capture('ydb:driver.connection.retired')

	discovery.push(discoveryResult([endpoint(1), endpoint(3)]))
	h.pool.forceRediscovery()
	await settle()

	let preferIds = h.pool.snapshot.prefer.map((r) => r.nodeId).sort()
	expect(preferIds).toEqual([1n, 3n])
	expect((added.events.at(-1) as { nodeId: bigint }).nodeId).toBe(3n)
	expect((retired.events.at(-1) as { nodeId: bigint }).nodeId).toBe(2n)
})

// ── bridge (2DC) observability ───────────────────────────────────────────────

// node1 in the PRIMARY pile p1, node2 in the SYNCHRONIZED pile p2.
let bridgeRound = function bridgeRound(over: Partial<DiscoveryResult> = {}) {
	return discoveryResult(
		[endpoint(1, { bridgePileName: 'p1' }), endpoint(2, { bridgePileName: 'p2' })],
		{
			selfLocation: 'A',
			pileStates: [pile('p1', 'PRIMARY'), pile('p2', 'SYNCHRONIZED')],
			...over,
		}
	)
}

test('publishes ydb:driver.connection.pool.opened once with the driver config', async (tc) => {
	let discovery = makeFakeDiscovery()
	discovery.push(bridgeRound())
	using opened = capture('ydb:driver.connection.pool.opened')
	using h = makeEndpointPool({ discovery, preferPrimaryPile: true })
	await h.pool.ready(tc.signal)

	expect(opened.events).toHaveLength(1)
	expect(opened.events[0]).toMatchObject({
		config: { preferPrimaryPile: true, localityEnabled: false },
	})
})

test('publishes discovery.completed with selfLocation, pile roster and primaryPile', async (tc) => {
	let discovery = makeFakeDiscovery()
	discovery.push(bridgeRound())
	using completed = capture('ydb:driver.discovery.completed')
	using h = makeEndpointPool({ discovery })
	await h.pool.ready(tc.signal)

	expect(completed.events.at(-1)).toMatchObject({
		selfLocation: 'A',
		primaryPile: 'p1',
		piles: [
			{ name: 'p1', status: 'PRIMARY' },
			{ name: 'p2', status: 'SYNCHRONIZED' },
		],
	})
})

test('tags connection.added with the pile name', async (tc) => {
	let discovery = makeFakeDiscovery()
	discovery.push(bridgeRound())
	using added = capture('ydb:driver.connection.added')
	using h = makeEndpointPool({ discovery })
	await h.pool.ready(tc.signal)

	expect(added.events).toEqual(
		expect.arrayContaining([expect.objectContaining({ nodeId: 1n, pile: 'p1' })])
	)
})

test('publishes pile.changed when the primary pile moves', async (tc) => {
	let discovery = makeFakeDiscovery()
	discovery.push(bridgeRound())
	using h = makeEndpointPool({ discovery })
	await h.pool.ready(tc.signal)

	using changed = capture('ydb:driver.pile.changed')
	// Failover: p2 promoted to primary, p1 demoted to synchronized.
	discovery.push(bridgeRound({ pileStates: [pile('p1', 'SYNCHRONIZED'), pile('p2', 'PRIMARY')] }))
	h.pool.forceRediscovery()
	await settle()

	expect(changed.events).toHaveLength(1)
	expect(changed.events[0]).toMatchObject({ primaryBefore: 'p1', primaryAfter: 'p2' })
})

test('does not publish pile.changed when the roster is unchanged', async (tc) => {
	let discovery = makeFakeDiscovery()
	discovery.push(bridgeRound())
	using h = makeEndpointPool({ discovery })
	await h.pool.ready(tc.signal)

	using changed = capture('ydb:driver.pile.changed')
	discovery.push(bridgeRound())
	h.pool.forceRediscovery()
	await settle()

	expect(changed.events).toHaveLength(0)
})

test('publishes pile.fallback when preferPrimaryPile has no primary node left', async (tc) => {
	let discovery = makeFakeDiscovery()
	discovery.push(bridgeRound())
	using h = makeEndpointPool({ discovery, preferPrimaryPile: true })
	await h.pool.ready(tc.signal)

	using fallback = capture('ydb:driver.pile.fallback')
	// The only PRIMARY-pile node vanishes; only the SYNCHRONIZED node remains.
	discovery.push(
		discoveryResult([endpoint(2, { bridgePileName: 'p2' })], {
			selfLocation: 'A',
			pileStates: [pile('p1', 'PRIMARY'), pile('p2', 'SYNCHRONIZED')],
		})
	)
	h.pool.forceRediscovery()
	await settle()

	expect(fallback.events.at(-1)).toMatchObject({ active: true, primaryPile: 'p1' })
})

test('publishes pool.stats with tier counts and pile composition', async (tc) => {
	let discovery = makeFakeDiscovery()
	discovery.push(bridgeRound())
	using stats = capture('ydb:driver.connection.pool.stats')
	using h = makeEndpointPool({ discovery, preferPrimaryPile: true })
	await h.pool.ready(tc.signal)

	expect(stats.events.at(-1)).toMatchObject({
		total: 2,
		prefer: 1,
		fallback: 1,
		pessimized: 0,
		piles: expect.arrayContaining([
			expect.objectContaining({ name: 'p1', status: 'PRIMARY', nodes: 1 }),
			expect.objectContaining({ name: 'p2', status: 'SYNCHRONIZED', nodes: 1 }),
		]),
	})
})

test('defaultProtoEndpoint carries the pile onto the production dial proto', () => {
	// Guards the onCall path: the fake connection factory bypasses this mapper, so
	// only a direct test catches a dropped pile on the real GrpcConnection.
	let ref: EndpointRef = {
		nodeId: 1n,
		address: 'h:2136',
		host: 'h',
		port: 2136,
		sslTargetNameOverride: '',
		ipV4: [],
		ipV6: [],
		location: 'A',
		pile: 'p1',
		state: 'active',
	}
	expect(defaultProtoEndpoint(ref).bridgePileName).toBe('p1')
})

test('direct-IO: pin then acquire the exact server-named node', async (tc) => {
	using h = setup([endpoint(1)])
	await h.pool.ready(tc.signal)

	h.pool.pin(9n, 'node-9', 2136)
	await settle()

	let conn = h.pool.acquireNode(9n)
	expect(conn.endpoint.nodeId).toBe(9n)
})

test.for([false, true])(
	'keeps pinned and discovered channels separate (pin first: %s)',
	async (pinFirst, tc) => {
		// Discovery and pin publication order must be controlled independently of network timing.
		using h = setup([endpoint(1)])
		await h.pool.ready(tc.signal)
		h.pool.pin(1n, 'direct-node', 2137)
		await settle()
		let direct = () => h.pool.acquireNode(1n, { hard: true })
		let first = pinFirst ? direct() : h.pool.acquire(1n)
		let second = pinFirst ? h.pool.acquire(1n) : direct()
		expect(first.endpoint.address).toBe(pinFirst ? 'direct-node:2137' : 'node-1:2136')
		expect(second.endpoint.address).toBe(pinFirst ? 'node-1:2136' : 'direct-node:2137')
		h.pool.close()
		expect(h.connections.materialized).toHaveLength(2)
		expect(h.connections.materialized.every((connection) => connection.closed)).toBe(true)
	}
)

test('publishes an explicit pin while initial discovery is still pending', async () => {
	let discovery = makeFakeDiscovery()
	discovery.hang()
	using h = makeEndpointPool({ discovery })
	await h.pool.pin(9n, 'direct-node', 2136)
	expect(h.machine.state).toBe('discovering')
	expect(h.pool.acquireNode(9n, { hard: true }).endpoint.address).toBe('direct-node:2136')
})

test('direct-IO: a hard-pin to an absent node throws', async (tc) => {
	using h = setup([endpoint(1)])
	await h.pool.ready(tc.signal)
	expect(() => h.pool.acquireNode(99n, { hard: true })).toThrow(EndpointsUnavailableError)
})

test('invalidating a pin preserves the discovered channel for the same node', async (tc) => {
	using h = setup([endpoint(1)])
	await h.pool.ready(tc.signal)
	let discovered = h.pool.acquire(1n)
	h.pool.pin(1n, 'direct-node', 2137)
	await settle()
	h.pool.acquireNode(1n, { hard: true })
	h.pool.invalidate(1n)
	await settle()
	expect(h.pool.acquire(1n)).toBe(discovered)
	expect(h.connections.materialized.map((connection) => connection.closed)).toEqual([false, true])
})

test('retiring discovery preserves the pinned channel for the same node', async (tc) => {
	using h = setup([endpoint(1), endpoint(2)], { retiredGraceMs: 0 })
	await h.pool.ready(tc.signal)
	h.pool.acquire(1n)
	h.pool.pin(1n, 'direct-node', 2137)
	await settle()
	let pinned = h.pool.acquireNode(1n, { hard: true })
	h.discovery.push(discoveryResult([endpoint(2)]))
	h.pool.forceRediscovery()
	await settle()
	h.machine.dispatch({ type: 'endpoints.timer.idle_sweep' })
	await settle()
	expect(h.pool.acquireNode(1n, { hard: true })).toBe(pinned)
	expect(h.connections.materialized.map((connection) => connection.closed)).toEqual([true, false])
})

test('close immediately aborts a busy pin with no discovered channel', async (tc) => {
	using h = setup([endpoint(1)])
	await h.pool.ready(tc.signal)
	await h.pool.pin(1n, 'direct-node', 2137)
	h.pool.acquireNode(1n, { hard: true })
	h.pool.callStarted(1n)

	h.pool.close()

	expect(h.connections.materialized[0]!.closed).toBe(true)
	expect(h.pool.closed).toBe(true)
	h.pool.callEnded(1n)
})

test('releasing the last pin makes an undiscovered node unreachable', async (tc) => {
	using h = setup([endpoint(1)])
	await h.pool.ready(tc.signal)

	await h.pool.pin(9n, 'node-9', 2136)
	expect(h.pool.acquireNode(9n).endpoint.nodeId).toBe(9n)

	h.pool.invalidate(9n)
	await settle()
	expect(() => h.pool.acquireNode(9n, { hard: true })).toThrow(EndpointsUnavailableError)
})

test('acquire before ready throws EndpointsUnavailableError', async () => {
	using h = setup([endpoint(1)])
	expect(() => h.pool.acquire()).toThrow(EndpointsUnavailableError)
})

test('publishes ydb:driver.connection.pessimized when a node is reported failed', async (tc) => {
	using h = setup([endpoint(1), endpoint(2)])
	await h.pool.ready(tc.signal)

	using pessimized = capture('ydb:driver.connection.pessimized')
	h.pool.penalize(1n)
	await settle()

	let event = pessimized.events.at(-1) as { nodeId: bigint; address: string }
	expect(event.nodeId).toBe(1n)
	expect(event.address).toBe('node-1:2136')
})

test('publishes ydb:driver.ready once discovery succeeds', async (tc) => {
	using ready = capture('ydb:driver.ready')
	using h = setup([endpoint(1)])
	await h.pool.ready(tc.signal)
	expect(ready.events).toHaveLength(1)
})

test('close publishes ydb:driver.closed once', async (tc) => {
	using closed = capture('ydb:driver.closed')
	let h = setup([endpoint(1)])
	await h.pool.ready(tc.signal)
	h.pool.close()
	h.pool.close()
	await expect.poll(() => closed.events.length).toBe(1)
})

test('close closes every materialized channel', async (tc) => {
	let connections = makeFakeConnectionFactory()
	let h = setup([endpoint(1), endpoint(2)], { connections })
	await h.pool.ready(tc.signal)
	h.pool.acquire(1n)
	h.pool.acquire(2n)

	h.pool.close()
	expect(connections.materialized.every((c) => c.closed)).toBe(true)
})

// ── immediate shutdown ──────────────────────────────────────────────────────

test('close immediately clears routing and rejects new pins', async (tc) => {
	using h = setup([endpoint(1), endpoint(2)])
	await h.pool.ready(tc.signal)
	h.pool.acquire(1n)
	h.pool.acquire(2n)

	h.pool.close()

	expect(h.pool.snapshot.byNodeId.size).toBe(0)
	expect(h.connections.materialized.every((connection) => connection.closed)).toBe(true)
	expect(() => h.pool.pin(3n, 'node-3', 2136)).toThrow(/closed/i)
	expect(() => h.pool.acquireNode(1n)).toThrow(EndpointsUnavailableError)
})

test('dispose immediately closes a channel with an active RPC', async (tc) => {
	using h = setup([endpoint(1)])
	await h.pool.ready(tc.signal)
	h.pool.acquire(1n)
	h.pool.callStarted(1n)

	h.pool[Symbol.dispose]()

	expect(h.pool.closed).toBe(true)
	expect(h.connections.byNode(1n)!.closed).toBe(true)
	h.pool.callEnded(1n)
	expect(() => h.pool.acquire()).toThrow(EndpointsUnavailableError)
})

test('acquire after close throws EndpointsUnavailableError', async (tc) => {
	let h = setup([endpoint(1)])
	await h.pool.ready(tc.signal)
	h.pool.close()
	expect(() => h.pool.acquire()).toThrow(EndpointsUnavailableError)
	expect(() => h.pool.acquire(1n)).toThrow(EndpointsUnavailableError)
})

// ── retired-channel reaping (idle_sweep runtime branches) ─────────────────────

let retireNode2 = async function retireNode2(
	h: EndpointPoolHarness,
	discovery: ReturnType<typeof makeFakeDiscovery>
): Promise<void> {
	h.pool.acquire(1n)
	h.pool.acquire(2n)
	discovery.push(discoveryResult([endpoint(1)])) // node 2 drops out
	h.pool.forceRediscovery()
	await settle()
}

test('reaps a closed retired connection during idle sweep', async (tc) => {
	let discovery = makeFakeDiscovery()
	let connections = makeFakeConnectionFactory()
	using h = setup([endpoint(1), endpoint(2)], { discovery, connections })
	await h.pool.ready(tc.signal)
	await retireNode2(h, discovery)

	connections.byNode(2n)!.driveState('closed')
	h.machine.dispatch({ type: 'endpoints.timer.idle_sweep' })
	await settle()

	expect(connections.byNode(2n)!.closed).toBe(true)
	expect(h.pool.snapshot.byNodeId.has(2n)).toBe(false)
})

test('keeps a ready retired connection during idle sweep', async (tc) => {
	let discovery = makeFakeDiscovery()
	let connections = makeFakeConnectionFactory()
	using h = setup([endpoint(1), endpoint(2)], { discovery, connections, retiredGraceMs: 0 })
	await h.pool.ready(tc.signal)
	await retireNode2(h, discovery)

	connections.byNode(2n)!.driveState('ready')
	h.machine.dispatch({ type: 'endpoints.timer.idle_sweep' })
	await settle()

	// A working retired channel is kept so a returning node reuses it (no churn).
	expect(connections.byNode(2n)!.closed).toBe(false)
})

test('reaps a retired connection idle past the grace window', async (tc) => {
	let discovery = makeFakeDiscovery()
	let connections = makeFakeConnectionFactory()
	using h = setup([endpoint(1), endpoint(2)], {
		discovery,
		connections,
		retiredGraceMs: 0,
	})
	await h.pool.ready(tc.signal)
	await retireNode2(h, discovery)

	connections.byNode(2n)!.driveState('idle')
	h.machine.dispatch({ type: 'endpoints.timer.idle_sweep' })
	await settle()

	expect(connections.byNode(2n)!.closed).toBe(true)
})

// ── discovery recovery + throwing hooks ───────────────────────────────────────

test('a rejected discovery response keeps its snapshot until the next regular refresh', async (tc) => {
	vi.useFakeTimers()
	tc.onTestFinished(() => {
		vi.useRealTimers()
	})

	let discovery = makeFakeDiscovery()
	discovery.push(discoveryResult([endpoint(1)]))
	discovery.fail(new MessageSizeError('response', 1))
	discovery.push(discoveryResult([endpoint(2)]))

	using h = makeEndpointPool({ discovery, discoveryIntervalMs: 1000 })
	await h.pool.ready(tc.signal)

	h.pool.forceRediscovery()
	await settle()
	await vi.advanceTimersByTimeAsync(999)

	expect(discovery.callCount()).toBe(2)
	expect(h.pool.acquire().endpoint.nodeId).toBe(1n)

	await vi.advanceTimersByTimeAsync(1)

	expect(discovery.callCount()).toBe(3)
	expect(h.pool.acquire().endpoint.nodeId).toBe(2n)
})

test.for(['ready', 'degraded'])(
	'losing the last node starts a new discovery after a rejected refresh in %s',
	async (state, tc) => {
		vi.useFakeTimers()
		tc.onTestFinished(() => {
			vi.useRealTimers()
		})

		using h = setup([endpoint(1)], { discoveryIntervalMs: 60_000 })
		await h.pool.ready(tc.signal)

		h.discovery.fail(new MessageSizeError('response', 1))
		h.discovery.push(discoveryResult([endpoint(2)]))

		if (state === 'degraded') {
			h.pool.penalize(1n)
		} else {
			h.pool.forceRediscovery()
		}

		await settle()
		await vi.advanceTimersByTimeAsync(100)

		expect(h.discovery.callCount()).toBe(2)

		h.pool.reportNodeShutdown(1n)
		await settle()
		await vi.advanceTimersByTimeAsync(100)

		expect(h.pool.acquire().endpoint.nodeId).toBe(2n)
	}
)

test.for([false, true])(
	'losing the last node during a rejected refresh triggers one replacement lookup (rejected again: %s)',
	async (rejectedAgain, tc) => {
		vi.useFakeTimers()
		tc.onTestFinished(() => {
			vi.useRealTimers()
		})

		using h = setup([endpoint(1)], { discoveryIntervalMs: 60_000 })
		await h.pool.ready(tc.signal)

		h.discovery.fail(new MessageSizeError('response', 1))

		if (rejectedAgain) {
			h.discovery.fail(new MessageSizeError('response', 1))
		}

		h.discovery.push(discoveryResult([endpoint(2)]))

		h.pool.forceRediscovery()
		h.pool.reportNodeShutdown(1n)
		await settle()

		expect(h.discovery.callCount()).toBe(2)

		await vi.advanceTimersByTimeAsync(100)

		expect(h.discovery.callCount()).toBe(3)

		h.pool.reportNodeShutdown(1n)
		await vi.advanceTimersByTimeAsync(1000)

		expect(h.discovery.callCount()).toBe(3)
		expect(h.pool.snapshot.prefer.map((ep) => ep.nodeId)).toEqual(rejectedAgain ? [] : [2n])
	}
)

test('a forced refresh cannot bypass or restart a pending discovery retry', async (tc) => {
	vi.useFakeTimers()
	tc.onTestFinished(() => {
		vi.useRealTimers()
	})

	let discovery = makeFakeDiscovery()
	discovery.push(discoveryResult([endpoint(1)]))
	discovery.fail(overloadedError(1000))
	discovery.push(discoveryResult([endpoint(2)]))
	discovery.hang()

	using h = makeEndpointPool({ discovery, discoveryIntervalMs: 100 })
	await h.pool.ready(tc.signal)

	h.pool.forceRediscovery()
	await settle()

	await vi.advanceTimersByTimeAsync(999)
	h.pool.forceRediscovery()
	await settle()

	expect(h.pool.acquire().endpoint.nodeId).toBe(1n)
	expect(discovery.callCount()).toBe(2)

	await vi.advanceTimersByTimeAsync(1)

	expect(discovery.callCount()).toBe(3)
	expect(h.pool.acquire().endpoint.nodeId).toBe(2n)

	h.pool.forceRediscovery()
	await settle()

	expect(discovery.callCount()).toBe(4)

	h.pool.close()
	await settle()

	expect(discovery.lastSignal()?.aborted).toBe(true)
	expect(vi.getTimerCount()).toBe(0)
})

test('cancelling one ready waiter leaves the shared delay until pool close', async (tc) => {
	vi.useFakeTimers()
	tc.onTestFinished(() => {
		vi.useRealTimers()
	})

	let discovery = makeFakeDiscovery()
	discovery.fail(overloadedError(1000))

	using h = makeEndpointPool({ discovery })
	let caller = new AbortController()
	let first = h.pool.ready(caller.signal)
	let second = h.pool.ready(tc.signal)

	await vi.advanceTimersByTimeAsync(500)
	caller.abort()

	await expect(first).rejects.toBe(caller.signal.reason)
	expect(discovery.callCount()).toBe(1)
	expect(vi.getTimerCount()).toBe(1)

	h.pool.close()

	await expect(second).rejects.toThrow(/closed/i)
	expect(vi.getTimerCount()).toBe(0)
})

test('a retryable initial failure recovers on the next successful round', async (tc) => {
	let discovery = makeFakeDiscovery()
	// A client-side UNAVAILABLE is retryable for an idempotent call (discovery is).
	discovery.fail(
		Object.assign(new Error('transient'), {
			code: Status.UNAVAILABLE,
			details: 'transient',
			metadata: {},
		})
	)
	discovery.push(discoveryResult([endpoint(1)])) // backoff retry succeeds
	using h = makeEndpointPool({ discovery })

	await h.pool.ready(tc.signal)
	expect(discovery.callCount()).toBeGreaterThanOrEqual(2)
	expect(h.pool.acquire().endpoint.nodeId).toBe(1n)
})

test('a non-retryable initial failure rejects ready with the cause', async (tc) => {
	let discovery = makeFakeDiscovery()
	let boom = new TypeError('access denied')
	discovery.fail(boom)
	using h = makeEndpointPool({ discovery })

	// A non-retryable failure is terminal; ready() rejects with the real cause,
	// not a generic 'Endpoints closed'/'finalized'.
	await expect(h.pool.ready(tc.signal)).rejects.toBe(boom)
	await settle()
	await expect(h.pool.ready(tc.signal)).rejects.toBe(boom)
})

test('a throwing onDiscovery hook does not break the pool', async (tc) => {
	let discovery = makeFakeDiscovery()
	discovery.push(discoveryResult([endpoint(1), endpoint(2), endpoint(3)]))
	using h = makeEndpointPool({
		discovery,
		hooks: {
			onDiscovery() {
				throw new Error('hook boom')
			},
		},
	})

	await h.pool.ready(tc.signal)
	// The output loop survived the throw — a later penalize still swaps the snapshot.
	h.pool.penalize(1n)
	await settle()
	expect(h.pool.snapshot.byNodeId.get(1n)!.state).toBe('pessimized')
})

// ── proto → domain adapter (bridge wire-real) ────────────────────────────────

test('mapDiscoveryResult maps proto endpoints, self_location, and bridge pile states', () => {
	let result = create(ListEndpointsResultSchema, {
		selfLocation: 'A',
		endpoints: [
			{
				address: 'h1',
				port: 2136,
				nodeId: 1,
				location: 'A',
				bridgePileName: 'p1',
				loadFactor: 0.5,
				ipV4: ['10.0.0.1'],
			},
		],
		pileStates: [
			{ pileName: 'p1', state: PileState_State.PRIMARY },
			{ pileName: 'p2', state: PileState_State.DISCONNECTED },
		],
	})
	let dto = mapDiscoveryResult(result)
	expect(dto.selfLocation).toBe('A')
	expect(dto.endpoints[0]).toMatchObject({
		nodeId: 1n,
		host: 'h1',
		port: 2136,
		bridgePileName: 'p1',
		loadFactor: 0.5,
		ipV4: ['10.0.0.1'],
	})
	expect(dto.pileStates).toEqual([
		{ pileName: 'p1', status: 'PRIMARY' },
		{ pileName: 'p2', status: 'DISCONNECTED' },
	])
})

test('mapDiscoveryResult maps every PileState_State to its status', () => {
	let result = create(ListEndpointsResultSchema, {
		endpoints: [{ address: 'h1', port: 2136, nodeId: 1 }],
		pileStates: [
			{ pileName: 'a', state: PileState_State.PRIMARY },
			{ pileName: 'b', state: PileState_State.PROMOTED },
			{ pileName: 'c', state: PileState_State.SYNCHRONIZED },
			{ pileName: 'd', state: PileState_State.NOT_SYNCHRONIZED },
			{ pileName: 'e', state: PileState_State.SUSPENDED },
			{ pileName: 'f', state: PileState_State.DISCONNECTED },
			{ pileName: 'g', state: PileState_State.UNSPECIFIED },
		],
	})
	expect(mapDiscoveryResult(result).pileStates.map((p) => p.status)).toEqual([
		'PRIMARY',
		'PROMOTED',
		'SYNCHRONIZED',
		'NOT_SYNCHRONIZED',
		'SUSPENDED',
		'DISCONNECTED',
		'UNSPECIFIED',
	])
})

test('releasing the last pin closes its materialized channel', async (tc) => {
	let connections = makeFakeConnectionFactory()
	using h = setup([endpoint(1)], { connections })
	await h.pool.ready(tc.signal)

	await h.pool.pin(9n, 'node-9', 2136)
	await settle()
	h.pool.acquireNode(9n) // materialize the pinned channel
	expect(connections.byNode(9n)!.closed).toBe(false)

	h.pool.invalidate(9n)
	await settle()
	expect(connections.byNode(9n)!.closed).toBe(true)
})

test('a hung round times out and recovers on the retry', async (tc) => {
	let discovery = makeFakeDiscovery()
	discovery.hang() // first round never resolves — the per-round timeout must fire
	discovery.push(discoveryResult([endpoint(1)])) // the retry succeeds
	using h = makeEndpointPool({ discovery, discoveryTimeoutMs: 10 })

	await h.pool.ready(tc.signal)
	expect(discovery.callCount()).toBeGreaterThanOrEqual(2)
	expect(h.pool.acquire().endpoint.nodeId).toBe(1n)
})

test('mapDiscoveryResult leaves pile states empty for a non-bridge cluster', () => {
	let result = create(ListEndpointsResultSchema, {
		selfLocation: 'A',
		endpoints: [{ address: 'h1', port: 2136, nodeId: 1, location: 'A' }],
	})
	let dto = mapDiscoveryResult(result)
	expect(dto.pileStates).toHaveLength(0)
	expect(dto.endpoints[0]!.bridgePileName).toBe('')
})

test('keeps a live channel through repeated retirement and revival', async (tc) => {
	// Fake discovery changes the roster without interrupting the channel's active RPC.
	let discovery = makeFakeDiscovery()
	using h = setup([endpoint(1), endpoint(2)], { discovery })
	await h.pool.ready(tc.signal)
	h.pool.acquire(2n)
	let connection = h.connections.byNode(2n)!
	connection.driveState('ready')
	h.pool.callStarted(2n)
	try {
		for (let endpoints of [[endpoint(1)], [endpoint(1), endpoint(2)], [endpoint(1)]]) {
			discovery.push(discoveryResult(endpoints))
			h.pool.forceRediscovery()
			// oxlint-disable-next-line no-await-in-loop
			await settle()
			expect(connection.closed).toBe(false)
			expect(h.pool.acquire(2n)).toBe(connection)
		}
		expect(h.connections.factoryCalls()).toBe(1)
	} finally {
		h.pool.callEnded(2n)
	}
})

test('rejects ready after a previously ready pool closes', async (tc) => {
	using h = setup([endpoint(1)])
	await h.pool.ready(tc.signal)
	h.pool.close()
	await expect(h.pool.ready(tc.signal)).rejects.toThrow(/closed/i)
})

test('close rejects readiness and queued pins before discovery completes', async (tc) => {
	let discovery = makeFakeDiscovery()
	discovery.hang()
	using h = makeEndpointPool({ discovery })
	await discovery.waitForRound(1)
	let ready = h.pool.ready(tc.signal)
	let pinned = h.pool.pin(9n, 'direct-node', 2137)

	h.pool.close()

	expect(discovery.lastSignal()!.aborted).toBe(true)
	await expect(ready).rejects.toThrow(/closed/i)
	await expect(pinned).rejects.toThrow(/closed/i)
	expect(() => h.pool.acquireNode(9n, { hard: true })).toThrow(EndpointsUnavailableError)
})

test('keeps a retired connection while its GOAWAY session drains the last of two RPCs', async (tc) => {
	let discovery = makeFakeDiscovery()
	let connections = makeFakeConnectionFactory()
	using h = setup([endpoint(1), endpoint(2)], { discovery, connections, retiredGraceMs: 0 })
	await h.pool.ready(tc.signal)
	await retireNode2(h, discovery)
	connections.byNode(2n)!.driveState('idle')
	h.pool.callStarted(2n)
	h.pool.callStarted(2n)
	h.pool.callEnded(2n)

	h.machine.dispatch({ type: 'endpoints.timer.idle_sweep' })
	await settle()
	expect(connections.byNode(2n)!.closed).toBe(false)

	h.pool.callEnded(2n)
	h.machine.dispatch({ type: 'endpoints.timer.idle_sweep' })
	await settle()
	expect(connections.byNode(2n)!.closed).toBe(true)
})

test('node shutdown retires once, preserves affinity and recovers only through discovery', async (tc) => {
	using h = setup([endpoint(1)])
	await h.pool.ready(tc.signal)
	using retired = capture('ydb:driver.connection.retired')
	let bound = h.pool.acquire(1n)
	h.pool.forceRediscovery()
	h.pool.penalize(1n)
	h.pool.reportNodeShutdown(1n)
	h.pool.reportNodeShutdown(1n)
	h.pool.recover(1n)
	await settle()

	expect(h.pool.acquire(1n)).toBe(bound)
	expect(h.connections.byNode(1n)?.closed).toBe(false)
	expect(() => h.pool.acquire()).toThrow(EndpointsUnavailableError)
	expect(retired.events).toEqual([
		expect.objectContaining({ nodeId: 1n, reason: 'node_shutdown' }),
	])

	h.pool.forceRediscovery()
	await settle()
	expect(h.pool.acquire()).toBe(bound)
})

test.for([false, true])(
	'a stale discovery response cannot remove other nodes and retries with backoff (peer: %s)',
	async (peer, tc) => {
		vi.useFakeTimers()
		tc.onTestFinished(() => {
			vi.useRealTimers()
		})
		let discovery = makeFakeDiscovery()
		let stale = Promise.withResolvers<void>()
		let list = discovery.listEndpoints
		discovery.listEndpoints = async (signal) => {
			let result = list(signal)
			if (discovery.callCount() === 2) await stale.promise
			return result
		}
		using h = setup(peer ? [endpoint(1), endpoint(2)] : [endpoint(1)], { discovery })
		await h.pool.ready(tc.signal)
		discovery.push(discoveryResult([endpoint(1)]))
		discovery.push(discoveryResult([endpoint(3)]))
		using completed = capture('ydb:driver.discovery.completed')
		using retired = capture('ydb:driver.connection.retired')
		h.pool.forceRediscovery()
		await discovery.waitForRound(2)
		h.pool.reportNodeShutdown(1n)
		await settle()
		stale.resolve()
		await settle()

		expect(discovery.callCount()).toBe(2)
		expect(completed.events).toEqual([])
		expect(retired.events).toEqual([
			expect.objectContaining({ nodeId: 1n, reason: 'node_shutdown' }),
		])
		expect(h.pool.snapshot.prefer.map((ep) => ep.nodeId)).toEqual(peer ? [2n] : [])

		await vi.advanceTimersByTimeAsync(100)
		expect(discovery.callCount()).toBe(3)
		expect(h.pool.acquire().endpoint.nodeId).toBe(3n)
		expect(completed.events).toHaveLength(1)
	}
)

test('retirement keeps idle channels until the grace period expires', async (tc) => {
	using clock = vi.spyOn(Date, 'now').mockReturnValue(1000)
	using h = setup([endpoint(1), endpoint(2)], { retiredGraceMs: 500 })
	await h.pool.ready(tc.signal)
	await retireNode2(h, h.discovery)
	let connection = h.connections.byNode(2n)!

	clock.mockReturnValue(1499)
	h.machine.dispatch({ type: 'endpoints.timer.idle_sweep' })
	await settle()
	expect(connection.closed).toBe(false)

	clock.mockReturnValue(1500)
	h.machine.dispatch({ type: 'endpoints.timer.idle_sweep' })
	await settle()
	expect(connection.closed).toBe(true)
})

test('rediscovery replaces a channel when only the port changes', async (tc) => {
	using h = setup([endpoint(1)])
	await h.pool.ready(tc.signal)
	h.pool.acquire(1n)
	h.discovery.push(discoveryResult([endpoint(1, { port: 2137 })]))
	h.pool.forceRediscovery()
	await settle()
	expect(h.pool.acquire(1n).endpoint.address).toBe('node-1:2137')
	expect(h.connections.materialized[0]!.closed).toBe(true)
})

test('a new generation replaces a pinned channel even at the same address', async (tc) => {
	using h = setup([endpoint(1)])
	await h.pool.ready(tc.signal)
	await h.pool.pin(2n, 'direct', 2136, { generation: 1 })
	let first = h.pool.acquireNode(2n, { hard: true })
	await h.pool.pin(2n, 'direct', 2136, { generation: 2 })
	expect(h.pool.acquireNode(2n, { hard: true })).not.toBe(first)
	expect(h.connections.materialized[0]!.closed).toBe(true)
})
