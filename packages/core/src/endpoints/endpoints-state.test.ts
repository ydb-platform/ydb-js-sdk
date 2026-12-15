import { expect, test } from 'vitest'

import {
	type DiscoveredEndpoint,
	type EndpointEntry,
	type EndpointSubState,
	type EndpointsCtx,
	type EndpointsEffect,
	type EndpointsEvent,
	type EndpointsOutput,
	type EndpointsState,
	computeRoundDiff,
	createEndpointsCtx,
	endpointsTransition,
} from './endpoints-state.ts'

type Harness = {
	ctx: EndpointsCtx
	state: EndpointsState
	emitted: EndpointsOutput[]
	effects: EndpointsEffect[]
	dispatched: EndpointsEvent[]
	final: boolean
}

let harness = function harness(state: EndpointsState = 'idle', ctx?: EndpointsCtx): Harness {
	return {
		ctx: ctx ?? createEndpointsCtx(),
		state,
		emitted: [],
		effects: [],
		dispatched: [],
		final: false,
	}
}

let step = function step(h: Harness, event: EndpointsEvent): void {
	h.emitted = []
	let runtime = {
		state: h.state,
		signal: new AbortController().signal,
		emit: (o: EndpointsOutput) => h.emitted.push(o),
		dispatch: (e: EndpointsEvent) => h.dispatched.push(e),
	}
	let result = endpointsTransition(h.ctx, event, runtime)
	if (result?.state !== undefined) h.state = result.state
	h.effects = result?.effects ?? []
	if (result?.final !== undefined) h.final = true
}

let ep = function ep(nodeId: number, over: Partial<DiscoveredEndpoint> = {}): DiscoveredEndpoint {
	return {
		nodeId: BigInt(nodeId),
		host: `n${nodeId}`,
		port: 2136,
		location: 'A',
		loadFactor: 0,
		sslTargetNameOverride: '',
		ipV4: [],
		ipV6: [],
		bridgePileName: '',
		services: [],
		...over,
	}
}

let round = function round(endpoints: DiscoveredEndpoint[]): EndpointsEvent {
	return {
		type: 'endpoints.discovery.round_succeeded',
		endpoints,
		selfLocation: 'A',
		pileStates: [],
	}
}

let outputs = function outputs<T extends EndpointsOutput['type']>(
	h: Harness,
	type: T
): Extract<EndpointsOutput, { type: T }>[] {
	return h.emitted.filter((o) => o.type === type) as Extract<EndpointsOutput, { type: T }>[]
}

let effectTypes = function effectTypes(h: Harness): string[] {
	return h.effects.map((e) => e.type)
}

let toReady = function toReady(endpoints: DiscoveredEndpoint[]): Harness {
	let h = harness()
	step(h, { type: 'endpoints.discovery.start' })
	step(h, round(endpoints))
	return h
}

// ── discovery lifecycle ──────────────────────────────────────────────────────

test('start moves idle to discovering and runs a round', () => {
	let h = harness()
	step(h, { type: 'endpoints.discovery.start' })
	expect(h.state).toBe('discovering')
	expect(effectTypes(h)).toContain('endpoints.effect.run_discovery_round')
	expect(h.ctx.roundInFlight).toBeDefined()
})

test('first successful round becomes ready and emits ready once', () => {
	let h = toReady([ep(1), ep(2)])
	expect(h.state).toBe('ready')
	expect(outputs(h, 'endpoints.ready')).toHaveLength(1)
	expect(outputs(h, 'endpoints.added')).toHaveLength(2)
	expect(outputs(h, 'endpoints.snapshot')).toHaveLength(1)
	expect(outputs(h, 'endpoints.discovery_completed')).toHaveLength(1)
	expect(effectTypes(h)).toContain('endpoints.effect.timer.schedule')
})

test('a second successful round does not re-emit ready', () => {
	let h = toReady([ep(1)])
	step(h, round([ep(1), ep(2)]))
	expect(outputs(h, 'endpoints.ready')).toHaveLength(0)
	expect(outputs(h, 'endpoints.added')).toHaveLength(1)
})

test('retryable initial failure stays discovering and arms backoff', () => {
	let h = harness()
	step(h, { type: 'endpoints.discovery.start' })
	step(h, {
		type: 'endpoints.discovery.round_failed',
		error: new Error('unavailable'),
		retryable: true,
	})
	expect(h.state).toBe('discovering')
	expect(h.ctx.attempts).toBe(1)
	expect(effectTypes(h)).toContain('endpoints.effect.timer.schedule')
	expect(outputs(h, 'endpoints.discovery_failed')).toHaveLength(1)
})

test('non-retryable initial failure is terminal and emits failed', () => {
	let h = harness()
	step(h, { type: 'endpoints.discovery.start' })
	step(h, {
		type: 'endpoints.discovery.round_failed',
		error: new Error('access denied'),
		retryable: false,
	})
	expect(h.state).toBe('closed')
	expect(h.final).toBe(true)
	expect(outputs(h, 'endpoints.failed')).toHaveLength(1)
})

test('background round failure after ready is not terminal', () => {
	let h = toReady([ep(1)])
	step(h, {
		type: 'endpoints.discovery.round_failed',
		error: new Error('transient'),
		retryable: true,
	})
	expect(h.state).toBe('ready')
	expect(h.final).toBe(false)
	expect(outputs(h, 'endpoints.discovery_failed')).toHaveLength(1)
})

// ── registry mutations ───────────────────────────────────────────────────────

test('a node dropped from discovery is retired, keeping its channel', () => {
	let h = toReady([ep(1), ep(2)])
	step(h, round([ep(1)]))
	let retired = outputs(h, 'endpoints.retired')
	expect(retired).toHaveLength(1)
	expect(retired[0]!.nodeId).toBe(2n)
	expect(retired[0]!.reason).toBe('stale_active')
	expect(effectTypes(h)).toContain('endpoints.effect.retire_channel')
	expect(h.ctx.byNodeId.get(2n)!.subState).toBe('retired')
})

test('a reappearing retired node is revived in place, never closed', () => {
	let h = toReady([ep(1), ep(2)])
	step(h, round([ep(1)])) // node 2 retired
	step(h, round([ep(1), ep(2)])) // node 2 back
	expect(h.ctx.byNodeId.get(2n)!.subState).toBe('active')
	// Revived in place (channel kept) but re-emits `added` so add/remove streams
	// balance — the earlier retire counted as a removal.
	expect(outputs(h, 'endpoints.added')).toHaveLength(1)
	expect(outputs(h, 'endpoints.added')[0]!.nodeId).toBe(2n)
	expect(effectTypes(h)).not.toContain('endpoints.effect.close_channel')
})

// ── pessimization (no timer) ─────────────────────────────────────────────────

test('rpc_failed pessimizes an active node and rebuilds the snapshot', () => {
	let h = toReady([ep(1), ep(2)])
	step(h, { type: 'endpoints.rpc_failed', nodeId: 1n })
	expect(h.ctx.byNodeId.get(1n)!.subState).toBe('pessimized')
	expect(outputs(h, 'endpoints.pessimized')).toHaveLength(1)
	expect(outputs(h, 'endpoints.snapshot')).toHaveLength(1)
})

test('rpc_failed on an already-pessimized node is a no-op', () => {
	let h = toReady([ep(1), ep(2)])
	step(h, { type: 'endpoints.rpc_failed', nodeId: 1n })
	step(h, { type: 'endpoints.rpc_failed', nodeId: 1n })
	expect(outputs(h, 'endpoints.pessimized')).toHaveLength(0)
	expect(outputs(h, 'endpoints.snapshot')).toHaveLength(0)
})

test('rpc_ok optimistically un-bans a pessimized node', () => {
	let h = toReady([ep(1), ep(2)])
	step(h, { type: 'endpoints.rpc_failed', nodeId: 1n })
	step(h, { type: 'endpoints.rpc_ok', nodeId: 1n })
	expect(h.ctx.byNodeId.get(1n)!.subState).toBe('active')
	expect(outputs(h, 'endpoints.unpessimized')).toHaveLength(1)
})

test('rpc_ok on an already-active node emits no snapshot (rebuild only on change)', () => {
	let h = toReady([ep(1), ep(2)])
	step(h, { type: 'endpoints.rpc_ok', nodeId: 1n })
	expect(outputs(h, 'endpoints.snapshot')).toHaveLength(0)
	expect(outputs(h, 'endpoints.unpessimized')).toHaveLength(0)
})

test('discovery blanket-un-bans a pessimized node', () => {
	let h = toReady([ep(1), ep(2)])
	step(h, { type: 'endpoints.rpc_failed', nodeId: 1n })
	step(h, round([ep(1), ep(2)]))
	expect(h.ctx.byNodeId.get(1n)!.subState).toBe('active')
	expect(outputs(h, 'endpoints.unpessimized')).toHaveLength(1)
})

test.for(['endpoints.rpc_failed', 'endpoints.node_shutdown'] as const)(
	'%s forces one discovery at exactly half pessimized',
	(type) => {
		let h = toReady(
			type === 'endpoints.rpc_failed' ? [ep(1), ep(2), ep(3), ep(4)] : [ep(1), ep(2), ep(3)]
		)
		step(h, { type: 'endpoints.rpc_failed', nodeId: 1n })
		expect(h.state).toBe('ready')
		expect(h.effects).toEqual([])

		step(h, { type, nodeId: 2n })
		expect(h.state).toBe('degraded')
		expect(effectTypes(h)).toContain('endpoints.effect.run_discovery_round')
		step(h, { type: 'endpoints.rpc_failed', nodeId: 3n })
		expect(effectTypes(h)).not.toContain('endpoints.effect.run_discovery_round')
	}
)

test('a threshold of one forces discovery when the last active node is pessimized', () => {
	let h = toReady([ep(1), ep(2)])
	h.ctx.config.degradedThreshold = 1
	step(h, { type: 'endpoints.rpc_failed', nodeId: 1n })
	expect(h.state).toBe('ready')
	step(h, { type: 'endpoints.rpc_failed', nodeId: 2n })
	expect(h.state).toBe('degraded')
	expect(effectTypes(h)).toContain('endpoints.effect.run_discovery_round')
})

test('shutdown of the last routable node schedules one backoff even with a direct pin', () => {
	let h = toReady([ep(1)])
	step(h, pinEv(9n))
	step(h, { type: 'endpoints.node_shutdown', nodeId: 1n })
	expect(h.state).toBe('degraded')
	expect(h.effects).toEqual([
		{ type: 'endpoints.effect.retire_channel', nodeId: 1n },
		{ type: 'endpoints.effect.timer.schedule', which: 'discovery_backoff' },
	])
	step(h, { type: 'endpoints.node_shutdown', nodeId: 1n })
	expect(h.effects).toEqual([])
})

test('a pending discovery retry is not bypassed or postponed by more endpoint losses', () => {
	let h = toReady([ep(1), ep(2)])
	step(h, { type: 'endpoints.discovery.force' })
	step(h, round([]))
	expect(h.effects).toEqual([
		{ type: 'endpoints.effect.timer.schedule', which: 'discovery_backoff' },
	])
	step(h, { type: 'endpoints.rpc_failed', nodeId: 1n })
	expect(h.state).toBe('degraded')
	expect(h.effects).toEqual([])
	step(h, { type: 'endpoints.node_shutdown', nodeId: 1n })
	step(h, { type: 'endpoints.node_shutdown', nodeId: 2n })
	expect(h.effects).toEqual([{ type: 'endpoints.effect.retire_channel', nodeId: 2n }])
	step(h, { type: 'endpoints.timer.discovery_backoff' })
	expect(effectTypes(h)).toContain('endpoints.effect.run_discovery_round')
})

test('shutdown during discovery accepts a replacement without scheduling another round', () => {
	let h = toReady([ep(1)])
	step(h, { type: 'endpoints.discovery.force' })
	step(h, { type: 'endpoints.node_shutdown', nodeId: 1n })
	expect(h.effects).toEqual([{ type: 'endpoints.effect.retire_channel', nodeId: 1n }])
	step(h, round([ep(1), ep(2)]))
	expect(h.state).toBe('ready')
	expect(h.ctx.byNodeId.get(1n)?.subState).toBe('retired')
	expect(h.ctx.byNodeId.get(2n)?.subState).toBe('active')
	expect(h.effects).toEqual([
		{ type: 'endpoints.effect.timer.schedule', which: 'discovery_interval' },
	])
})

// ── idle sweep + retired close ───────────────────────────────────────────────

test('idle_sweep timer produces an idle_sweep effect', () => {
	let h = toReady([ep(1)])
	step(h, { type: 'endpoints.timer.idle_sweep' })
	expect(effectTypes(h)).toContain('endpoints.effect.idle_sweep')
})

test('channel_closeable removes a retired node and closes its channel', () => {
	let h = toReady([ep(1), ep(2)])
	step(h, round([ep(1)])) // node 2 retired
	step(h, { type: 'endpoints.channel_closeable', nodeId: 2n })
	expect(h.ctx.byNodeId.has(2n)).toBe(false)
	let removed = outputs(h, 'endpoints.removed')
	expect(removed).toHaveLength(1)
	expect(removed[0]!.reason).toBe('idle')
	expect(effectTypes(h)).toContain('endpoints.effect.close_channel')
})

// ── direct-IO pins ───────────────────────────────────────────────────────────

test('pin adds a pinned entry and rebuilds the snapshot', () => {
	let h = toReady([ep(1)])
	step(h, {
		type: 'endpoints.pin',
		nodeId: 9n,
		host: 'n9',
		port: 2136,
		location: '',
		sslTargetNameOverride: '',
		ipV4: [],
		ipV6: [],
		generation: 1,
	})
	expect(h.ctx.pinned.get(9n)!.subState).toBe('pinned')
	expect(outputs(h, 'endpoints.snapshot')).toHaveLength(1)
})

test('releases a shared pin only after its last owner leaves', () => {
	let h = toReady([ep(1)])
	let first = pinEv(9n)
	let second = pinEv(9n)
	step(h, first)
	step(h, second)
	step(h, { type: 'endpoints.invalidate', nodeId: 9n })
	expect(h.ctx.pinned.has(9n)).toBe(true)
	expect(effectTypes(h)).not.toContain('endpoints.effect.close_channel')
	step(h, { type: 'endpoints.invalidate', nodeId: 9n })
	expect(h.ctx.pinned.has(9n)).toBe(false)
	expect(h.effects).toEqual([
		{ type: 'endpoints.effect.close_channel', nodeId: 9n, store: 'pinned' },
	])
})

test('replacing a pin address preserves its existing owner count', () => {
	let h = toReady([ep(1)])
	let first = pinEv(9n)
	step(h, first)
	let next = { ...pinEv(9n), host: 'replacement', generation: 2 }
	step(h, next)
	step(h, { type: 'endpoints.invalidate', nodeId: 9n })
	expect(h.ctx.pinned.get(9n)?.host).toBe('replacement')
	expect(h.effects).toEqual([])
	step(h, { type: 'endpoints.invalidate', nodeId: 9n })
	expect(h.ctx.pinned.has(9n)).toBe(false)
})

test('close removes a pin before initial discovery completes', () => {
	let h = harness()
	step(h, { type: 'endpoints.discovery.start' })
	step(h, pinEv(9n))
	step(h, { type: 'endpoints.close' })
	expect(h.state).toBe('closed')
	expect(h.ctx.pinned.size).toBe(0)
	expect(effectTypes(h)).toContain('endpoints.effect.close_channel')
})

test('invalidate removes a pin and closes its channel', () => {
	let h = toReady([ep(1)])
	step(h, {
		type: 'endpoints.pin',
		nodeId: 9n,
		host: 'n9',
		port: 2136,
		location: '',
		sslTargetNameOverride: '',
		ipV4: [],
		ipV6: [],
		generation: 1,
	})
	step(h, { type: 'endpoints.invalidate', nodeId: 9n })
	expect(h.ctx.pinned.has(9n)).toBe(false)
	expect(effectTypes(h)).toContain('endpoints.effect.close_channel')
})

// ── terminal ─────────────────────────────────────────────────────────────────

test('close finalizes without scheduling further work', () => {
	let h = toReady([ep(1)])
	step(h, { type: 'endpoints.close' })
	expect(h.state).toBe('closed')
	expect(h.final).toBe(true)
	expect(effectTypes(h)).not.toContain('endpoints.effect.timer.schedule')
})

test('close immediately removes every channel', () => {
	let h = toReady([ep(1), ep(2)])
	step(h, { type: 'endpoints.close' })
	expect(h.state).toBe('closed')
	expect(h.final).toBe(true)
	expect(outputs(h, 'endpoints.removed')).toHaveLength(2)
	expect(effectTypes(h).filter((t) => t === 'endpoints.effect.close_channel')).toHaveLength(2)
})

test('events after closed are ignored with no effects', () => {
	let h = toReady([ep(1)])
	step(h, { type: 'endpoints.close' })
	step(h, { type: 'endpoints.rpc_failed', nodeId: 1n })
	expect(h.effects).toHaveLength(0)
	expect(h.emitted).toHaveLength(0)
})

test('idle close (no channels) finalizes immediately', () => {
	let h = harness()
	step(h, { type: 'endpoints.discovery.start' })
	step(h, { type: 'endpoints.close' })
	expect(h.state).toBe('closed')
	expect(h.final).toBe(true)
})

test('close empties routing and registries', () => {
	let h = toReady([ep(1)])
	step(h, pinEv(9n))
	step(h, { type: 'endpoints.close' })
	expect(h.state).toBe('closed')
	let snapshot = outputs(h, 'endpoints.snapshot').at(-1)!.snapshot
	expect(snapshot.byNodeId.size).toBe(0)
	expect(h.ctx.byNodeId.size).toBe(0)
	expect(h.ctx.pinned.size).toBe(0)
})

test('a retired channel callback after close has no effect', () => {
	let h = toReady([ep(1)])
	step(h, { type: 'endpoints.close' })
	step(h, { type: 'endpoints.channel_closeable', nodeId: 1n })
	expect(h.state).toBe('closed')
	expect(h.effects).toHaveLength(0)
	expect(h.emitted).toHaveLength(0)
})

// ── empty discovery round ─────────────────────────────────────────────────────

test('an empty initial round stays discovering and arms backoff instead of ready', () => {
	let h = harness()
	step(h, { type: 'endpoints.discovery.start' })
	step(h, round([]))
	expect(h.state).toBe('discovering')
	expect(outputs(h, 'endpoints.ready')).toHaveLength(0)
	expect(outputs(h, 'endpoints.discovery_failed')).toHaveLength(1)
	expect(effectTypes(h)).toContain('endpoints.effect.timer.schedule')
})

test('an empty round in ready is rejected without touching routing', () => {
	let h = toReady([ep(1), ep(2)])
	step(h, round([]))
	// A one-round LB/proxy glitch must not retire the fleet — keep serving the
	// last snapshot and retry via backoff.
	expect(h.state).toBe('ready')
	expect(h.ctx.byNodeId.get(1n)!.subState).toBe('active')
	expect(h.ctx.byNodeId.get(2n)!.subState).toBe('active')
	expect(outputs(h, 'endpoints.retired')).toHaveLength(0)
	expect(outputs(h, 'endpoints.snapshot')).toHaveLength(0)
	expect(outputs(h, 'endpoints.discovery_failed')).toHaveLength(1)
	expect(effectTypes(h)).toContain('endpoints.effect.timer.schedule')
})

test('an empty round in degraded keeps the pessimized registry intact', () => {
	let h = toReady([ep(1), ep(2)])
	step(h, { type: 'endpoints.rpc_failed', nodeId: 1n })
	step(h, { type: 'endpoints.rpc_failed', nodeId: 2n })
	expect(h.state).toBe('degraded')
	step(h, round([]))
	expect(h.state).toBe('degraded')
	expect(h.ctx.byNodeId.size).toBe(2)
	expect(outputs(h, 'endpoints.retired')).toHaveLength(0)
})

// ── dial-field refresh + address change ───────────────────────────────────────

test('a round refreshes the entry dial fields and snapshot ref', () => {
	let h = toReady([ep(1)])
	step(h, round([ep(1, { host: 'n1b', port: 2137, location: 'B' })]))
	let entry = h.ctx.byNodeId.get(1n)!
	expect(entry.address).toBe('n1b:2137')
	expect(entry.location).toBe('B')
	let snap = outputs(h, 'endpoints.snapshot').at(-1)!
	expect(snap.snapshot.byNodeId.get(1n)!.address).toBe('n1b:2137')
})

test('a node re-registering at a new address recreates its channel', () => {
	let h = toReady([ep(1)])
	step(h, round([ep(1, { host: 'n1b', port: 2137 })]))
	// The stale channel to the old address must be dropped so the next acquire dials anew.
	expect(effectTypes(h)).toContain('endpoints.effect.close_channel')
})

test('a same-address round keeps the channel (absorbed flap)', () => {
	let h = toReady([ep(1)])
	step(h, round([ep(1)]))
	expect(effectTypes(h)).not.toContain('endpoints.effect.close_channel')
})

// ── degraded exit + single-flight guard ───────────────────────────────────────

test('rpc_ok on the last pessimized node returns degraded to ready', () => {
	let h = toReady([ep(1), ep(2)])
	step(h, { type: 'endpoints.rpc_failed', nodeId: 1n })
	step(h, { type: 'endpoints.rpc_failed', nodeId: 2n })
	expect(h.state).toBe('degraded')
	step(h, { type: 'endpoints.rpc_ok', nodeId: 1n })
	expect(h.state).toBe('degraded')
	step(h, { type: 'endpoints.rpc_ok', nodeId: 2n })
	expect(h.state).toBe('ready')
})

test('a clean round returns degraded to ready', () => {
	let h = toReady([ep(1), ep(2)])
	step(h, { type: 'endpoints.rpc_failed', nodeId: 1n })
	step(h, { type: 'endpoints.rpc_failed', nodeId: 2n })
	expect(h.state).toBe('degraded')
	step(h, round([ep(1), ep(2)]))
	expect(h.state).toBe('ready')
})

test('force is dropped while a round is already in flight', () => {
	let h = toReady([ep(1)])
	step(h, { type: 'endpoints.discovery.force' })
	step(h, { type: 'endpoints.discovery.force' })
	expect(effectTypes(h)).not.toContain('endpoints.effect.run_discovery_round')
})

test('force runs a round when idle', () => {
	let h = toReady([ep(1)])
	step(h, { type: 'endpoints.discovery.force' })
	expect(effectTypes(h)).toContain('endpoints.effect.run_discovery_round')
	expect(h.ctx.roundInFlight).toBeDefined()
})

// ── re-pin ─────────────────────────────────────────────────────────────────

test('re-pinning a node to a new address drops the old pinned channel', () => {
	let h = toReady([ep(1)])
	let pinEvent = (host: string, generation: number): EndpointsEvent => ({
		type: 'endpoints.pin',
		nodeId: 9n,
		host,
		port: 2136,
		location: '',
		sslTargetNameOverride: '',
		ipV4: [],
		ipV6: [],
		generation,
	})
	step(h, pinEvent('node-9a', 1))
	expect(effectTypes(h)).not.toContain('endpoints.effect.close_channel')
	step(h, pinEvent('node-9b', 2))
	let close = h.effects.find((e) => e.type === 'endpoints.effect.close_channel')
	expect(close).toBeDefined()
	expect((close as { store?: string }).store).toBe('pinned')
})

// ── computeRoundDiff (the shared add/retire rule) ─────────────────────────────

let entry = function entry(nodeId: number, subState: EndpointSubState): EndpointEntry {
	return {
		nodeId: BigInt(nodeId),
		host: `n${nodeId}`,
		port: 2136,
		address: `n${nodeId}:2136`,
		location: 'A',
		loadFactor: 0,
		sslTargetNameOverride: '',
		ipV4: [],
		ipV6: [],
		bridgePileName: '',
		services: [],
		subState,
		generation: 0,
	}
}

let registry = function registry(...entries: EndpointEntry[]): Map<bigint, EndpointEntry> {
	return new Map(entries.map((e) => [e.nodeId, e]))
}

test('reports a brand-new node as added', () => {
	let diff = computeRoundDiff(registry(), [ep(1)])
	expect(diff.added.map((a) => a.nodeId)).toEqual([1n])
	expect(diff.retired).toHaveLength(0)
})

test('reports a reappearing retired node as added', () => {
	let diff = computeRoundDiff(registry(entry(1, 'retired')), [ep(1)])
	expect(diff.added.map((a) => a.nodeId)).toEqual([1n])
})

test('leaves an unchanged active node out of the diff', () => {
	let diff = computeRoundDiff(registry(entry(1, 'active')), [ep(1)])
	expect(diff.added).toHaveLength(0)
	expect(diff.retired).toHaveLength(0)
})

test('retires a vanished active node as stale_active', () => {
	let diff = computeRoundDiff(registry(entry(1, 'active'), entry(2, 'active')), [ep(1)])
	expect(diff.retired).toEqual([
		{ nodeId: 2n, address: 'n2:2136', location: 'A', pile: '', reason: 'stale_active' },
	])
})

test('retires a vanished pessimized node as stale_pessimized', () => {
	let diff = computeRoundDiff(registry(entry(1, 'active'), entry(2, 'pessimized')), [ep(1)])
	expect(diff.retired[0]!.reason).toBe('stale_pessimized')
})

test('ignores an already-retired node that stays gone', () => {
	let diff = computeRoundDiff(registry(entry(1, 'active'), entry(2, 'retired')), [ep(1)])
	expect(diff.retired).toHaveLength(0)
})

test('uses the fresh address for a revived node', () => {
	let diff = computeRoundDiff(registry(entry(2, 'retired')), [ep(2, { host: 'n2b', port: 2137 })])
	expect(diff.added).toEqual([{ nodeId: 2n, address: 'n2b:2137', location: 'A', pile: '' }])
})

// ── unhandled events / direct-IO while discovering ───────────────────────────

let pinEv = function pinEv(nodeId: bigint): Extract<EndpointsEvent, { type: 'endpoints.pin' }> {
	return {
		type: 'endpoints.pin',
		nodeId,
		host: `p${nodeId}`,
		port: 2136,
		location: '',
		sslTargetNameOverride: '',
		ipV4: [],
		ipV6: [],
		generation: 1,
	}
}

test('pin and invalidate are handled while discovering', () => {
	let h = harness()
	step(h, { type: 'endpoints.discovery.start' })
	step(h, pinEv(9n))
	expect(h.ctx.pinned.has(9n)).toBe(true)
	step(h, { type: 'endpoints.invalidate', nodeId: 9n })
	expect(h.ctx.pinned.has(9n)).toBe(false)
})

test('close while discovering with no nodes finalizes', () => {
	let h = harness()
	step(h, { type: 'endpoints.discovery.start' })
	step(h, { type: 'endpoints.close' })
	expect(h.state).toBe('closed')
	expect(h.final).toBe(true)
})

test('an unhandled event is ignored in each live state', () => {
	// discovering: rpc_ok is not a discovering event.
	let d = harness()
	step(d, { type: 'endpoints.discovery.start' })
	step(d, { type: 'endpoints.rpc_ok', nodeId: 1n })
	expect(d.effects).toHaveLength(0)

	// ready: discovery.start is not a ready event.
	let r = toReady([ep(1)])
	step(r, { type: 'endpoints.discovery.start' })
	expect(r.effects).toHaveLength(0)
})

test('counts a nodeId duplicated in one response once', () => {
	// A degenerate response repeating a node must not double-count it in `added`
	// — a gauge built from added-minus-removed would drift permanently.
	let diff = computeRoundDiff(registry(), [ep(1), ep(1, { host: 'n1b' })])
	expect(diff.added).toHaveLength(1)
	expect(diff.added[0]!.address).toBe('n1:2136')
})
