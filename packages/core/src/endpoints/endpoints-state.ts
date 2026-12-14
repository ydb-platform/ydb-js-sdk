// The pure half of the endpoints engine: states, context, and a synchronous
// transition with no I/O. All timers, gRPC channels, discovery calls, and the
// clock live in the effectful half (`endpoints-runtime.ts`).
//
// One machine owns the DISCOVERY lifecycle (idle → discovering → ready →
// degraded → closed). Per-endpoint HEALTH is not a machine state —
// it is a sub-state on a registry entry (like the topic reader's PartitionEntry),
// so a 10k-node cluster stays a single machine with two maps, not 10k machines.
//
// The transition rebuilds an immutable RoutingSnapshot (RCU) and emits it as an
// output whenever the routable set changes. The synchronous facade reads that
// snapshot per-RPC without dispatching — see `endpoints-runtime.ts`.
//
// The full transition table lives in packages/core/ARCHITECTURE.md and must be
// updated in the same commit as this dispatch.

import type { TransitionResult, TransitionRuntime } from '@ydbjs/fsm'

import { EMPTY_SNAPSHOT, buildSnapshot } from './snapshot.js'
import type { RoutingSnapshot } from './snapshot.js'

// ── Bridge / multi-pile (2-DC) ──────────────────────────────────────────────
// The generated @ydbjs/api discovery proto carries `pile_states` /
// `bridge_pile_name` (see @ydbjs/api/bridge). The runtime maps proto → DTO; a
// non-bridge cluster returns empty `pile_states`, which `buildSnapshot` treats
// as identity (no pile filter). Bridge clusters filter to usable pile statuses.
export type PileStatus =
	| 'PRIMARY'
	| 'PROMOTED'
	| 'SYNCHRONIZED'
	| 'NOT_SYNCHRONIZED'
	| 'SUSPENDED'
	| 'DISCONNECTED'
	| 'UNSPECIFIED'

export type PileState = {
	pileName: string
	status: PileStatus
}

// ── Endpoint model (full server-field coverage) ─────────────────────────────
// The domain view the runtime hands the FSM — a superset of the current proto
// EndpointInfo plus the forward-looking bridge field. `loadFactor` is carried
// for observability only; it is never used for routing (the server hardcodes
// it to 0.0 today).
export type DiscoveredEndpoint = {
	nodeId: bigint
	// Raw host (proto EndpointInfo.address), used for dialing.
	host: string
	port: number
	location: string
	loadFactor: number
	sslTargetNameOverride: string
	ipV4: string[]
	ipV6: string[]
	bridgePileName: string
	services: string[]
}

export type EndpointSubState = 'active' | 'pessimized' | 'retired' | 'pinned'

// Registry record. Mutated synchronously inside the transition only. No clock
// fields (timestamps are runtime concerns) so the transition stays pure and
// model-testable.
export type EndpointEntry = {
	nodeId: bigint
	// Raw host for dialing (proto EndpointInfo.address).
	host: string
	port: number
	// 'host:port' — used for routing keys, diagnostics, and logs (parity with conn.ts).
	address: string
	location: string
	loadFactor: number
	sslTargetNameOverride: string
	ipV4: string[]
	ipV6: string[]
	bridgePileName: string
	services: string[]
	subState: EndpointSubState
	// Bumped every time a pinned entry is (re)pinned; 0 for discovered entries.
	generation: number
}

// Lightweight endpoint identity used in outputs (parity with hooks.EndpointInfo).
export type EndpointInfoLite = {
	nodeId: bigint
	address: string
	location: string
	// Bridge pile name; '' on a non-bridge cluster.
	pile: string
}

export type EndpointsConfig = {
	// Locality is OPT-IN and soft-only: it only reorders prefer/fallback tiers,
	// never hard-pins to the local DC.
	localityEnabled: boolean
	// Bridge/2DC: prefer PRIMARY/PROMOTED-pile endpoints, fall back to
	// SYNCHRONIZED. Opt-in, soft, and a no-op on a non-bridge cluster. Dominates
	// locality in bridge mode (see snapshot.ts / ARCHITECTURE.md).
	preferPrimaryPile: boolean
	// Force rediscovery when the pessimized fraction exceeds this (0..1).
	degradedThreshold: number
}

// Pure logical context — flags, counters, ids, and the two registries. No I/O
// handles, no timers, no clock.
export type EndpointsCtx = {
	byNodeId: Map<bigint, EndpointEntry>
	pinned: Map<bigint, EndpointEntry & { references: number }>

	attempts: number
	roundInFlight: { shutdown: Set<bigint> } | undefined

	selfLocation: string
	// Empty ⇒ the cluster is not in bridge mode ⇒ the pile filter is identity.
	pileStates: PileState[]

	config: EndpointsConfig
}

export const DEFAULT_DEGRADED_THRESHOLD = 0.5

export let createEndpointsCtx = function createEndpointsCtx(config?: {
	localityEnabled?: boolean | undefined
	preferPrimaryPile?: boolean | undefined
	degradedThreshold?: number | undefined
}): EndpointsCtx {
	return {
		byNodeId: new Map(),
		pinned: new Map(),
		attempts: 0,
		roundInFlight: undefined,
		selfLocation: '',
		pileStates: [],
		config: {
			localityEnabled: config?.localityEnabled ?? false,
			preferPrimaryPile: config?.preferPrimaryPile ?? false,
			degradedThreshold: config?.degradedThreshold ?? DEFAULT_DEGRADED_THRESHOLD,
		},
	}
}

// ── States ──────────────────────────────────────────────────────────────────
export type EndpointsState = 'idle' | 'discovering' | 'ready' | 'degraded' | 'closed'

// ── Timers ──────────────────────────────────────────────────────────────────
// No per-endpoint pessimization timer: recovery is optimistic-un-ban-on-rpc-ok
// plus blanket-un-ban-on-discovery. `idle_sweep` reaps genuinely-departed
// retired channels; brief flaps are absorbed (see endpoints-runtime.ts).
export type TimerName = 'discovery_interval' | 'discovery_backoff' | 'idle_sweep'
export type TimerRef = { which: TimerName }

// ── Events ──────────────────────────────────────────────────────────────────
export type EndpointsEvent =
	| { type: 'endpoints.discovery.start' }
	| { type: 'endpoints.discovery.force' }
	| {
			type: 'endpoints.discovery.round_succeeded'
			endpoints: DiscoveredEndpoint[]
			selfLocation: string
			pileStates: PileState[]
	  }
	| { type: 'endpoints.discovery.round_failed'; error: unknown; retryable: boolean }
	| { type: 'endpoints.node_shutdown'; nodeId: bigint }
	// Per-RPC outcomes (the only per-RPC dispatch; cheap enqueue).
	| { type: 'endpoints.rpc_failed'; nodeId: bigint }
	| { type: 'endpoints.rpc_ok'; nodeId: bigint }
	// Direct-IO pins (server-named node_ids possibly outside ListEndpoints).
	| {
			type: 'endpoints.pin'
			nodeId: bigint
			host: string
			port: number
			location: string
			sslTargetNameOverride: string
			ipV4: string[]
			ipV6: string[]
			generation: number
	  }
	| { type: 'endpoints.invalidate'; nodeId: bigint }
	// A retired channel has no active RPCs and can be removed after its grace period.
	| { type: 'endpoints.channel_closeable'; nodeId: bigint }
	| { type: 'endpoints.timer.discovery_interval' }
	| { type: 'endpoints.timer.discovery_backoff' }
	| { type: 'endpoints.timer.idle_sweep' }
	| { type: 'endpoints.close' }

// ── Effects ─────────────────────────────────────────────────────────────────
export type EndpointsEffect =
	| { type: 'endpoints.effect.run_discovery_round' }
	| ({ type: 'endpoints.effect.timer.schedule' } & TimerRef)
	| ({ type: 'endpoints.effect.timer.clear' } & TimerRef)
	// Retire-to-drain: keep the channel open, move it to the drain-watch set.
	| { type: 'endpoints.effect.retire_channel'; nodeId: bigint }
	// Retirement and pin invalidation close their own store; shutdown closes both.
	| {
			type: 'endpoints.effect.close_channel'
			nodeId: bigint
			store?: 'any' | 'discovered' | 'pinned'
	  }
	// Scan retired channels; dispatch endpoints.channel_closeable for any that
	// are genuinely gone (broken or idle past grace). Pure I/O in the runtime.
	| { type: 'endpoints.effect.idle_sweep' }
	| { type: 'endpoints.effect.finalize'; reason: unknown }

// ── Outputs ─────────────────────────────────────────────────────────────────
export type EndpointsOutput =
	| { type: 'endpoints.snapshot'; snapshot: RoutingSnapshot }
	| { type: 'endpoints.pin_applied' }
	| { type: 'endpoints.ready' }
	| {
			type: 'endpoints.discovery_completed'
			added: EndpointInfoLite[]
			removed: EndpointInfoLite[]
			total: number
			selfLocation: string
	  }
	| { type: 'endpoints.discovery_failed'; error: unknown; attempt: number; retryable: boolean }
	| { type: 'endpoints.added'; nodeId: bigint; address: string; location: string; pile: string }
	| {
			type: 'endpoints.pessimized'
			nodeId: bigint
			address: string
			location: string
			pile: string
	  }
	| {
			type: 'endpoints.unpessimized'
			nodeId: bigint
			address: string
			location: string
			pile: string
	  }
	| ({ type: 'endpoints.retired' } & RetiredInfo)
	| {
			type: 'endpoints.removed'
			nodeId: bigint
			address: string
			location: string
			pile: string
			reason: 'idle' | 'pool_close'
	  }
	| { type: 'endpoints.failed'; error: unknown }
	| { type: 'endpoints.closed'; reason?: unknown }

// The transition-layer runtime handle (state + emit/dispatch). Named distinctly
// from the `EndpointsRuntime` facade in endpoints-runtime.ts to avoid a shadow;
// internal to this module.
type EndpointsTransitionRuntime = TransitionRuntime<EndpointsState, EndpointsEvent, EndpointsOutput>
type Result = TransitionResult<EndpointsState, EndpointsEffect>

// ── Pure helpers ────────────────────────────────────────────────────────────

let entryFrom = function entryFrom(
	ep: DiscoveredEndpoint,
	subState: EndpointSubState,
	generation: number
): EndpointEntry {
	return {
		nodeId: ep.nodeId,
		host: ep.host,
		port: ep.port,
		address: `${ep.host}:${ep.port}`,
		location: ep.location,
		loadFactor: ep.loadFactor,
		sslTargetNameOverride: ep.sslTargetNameOverride,
		ipV4: ep.ipV4,
		ipV6: ep.ipV6,
		bridgePileName: ep.bridgePileName,
		services: ep.services,
		subState,
		generation,
	}
}

// Fraction of routable (active + pessimized) nodes that are pessimized. Retired
// and pinned entries are excluded from the denominator.
let pessimizedRatio = function pessimizedRatio(ctx: EndpointsCtx): number {
	let active = 0
	let pessimized = 0
	for (let entry of ctx.byNodeId.values()) {
		if (entry.subState === 'active') active++
		else if (entry.subState === 'pessimized') pessimized++
	}
	let total = active + pessimized
	return total === 0 ? 0 : pessimized / total
}

let healthState = function healthState(ctx: EndpointsCtx): EndpointsState {
	return pessimizedRatio(ctx) > ctx.config.degradedThreshold ? 'degraded' : 'ready'
}

let rebuild = function rebuild(ctx: EndpointsCtx, runtime: EndpointsTransitionRuntime): void {
	runtime.emit({ type: 'endpoints.snapshot', snapshot: buildSnapshot(ctx) })
}

let ignored = function ignored(): void {
	// Unhandled (state, event) pair — no-op. Kept explicit for the table.
}

export type RetiredInfo = EndpointInfoLite & {
	reason: 'stale_active' | 'stale_pessimized' | 'node_shutdown'
}

function retire(
	entry: EndpointEntry,
	reason: RetiredInfo['reason'],
	runtime: EndpointsTransitionRuntime
): EndpointsEffect {
	entry.subState = 'retired'
	runtime.emit({
		type: 'endpoints.retired',
		nodeId: entry.nodeId,
		address: entry.address,
		location: entry.location,
		pile: entry.bridgePileName,
		reason,
	})
	return { type: 'endpoints.effect.retire_channel', nodeId: entry.nodeId }
}

export type RoundDiff = {
	// New OR revived (a retired node reappearing) — both reported as `added` so
	// the add/remove event streams stay balanced.
	added: EndpointInfoLite[]
	// Vanished from discovery while still active/pessimized — reported as `retired`.
	retired: RetiredInfo[]
}

function startRound(ctx: EndpointsCtx): EndpointsEffect {
	ctx.roundInFlight = { shutdown: new Set() }
	return { type: 'endpoints.effect.run_discovery_round' }
}

// A discovery request already in flight cannot confirm recovery from a later shutdown.
export function roundEndpoints(
	ctx: EndpointsCtx,
	endpoints: DiscoveredEndpoint[]
): DiscoveredEndpoint[] {
	let shutdown = ctx.roundInFlight?.shutdown
	return shutdown?.size ? endpoints.filter((ep) => !shutdown.has(ep.nodeId)) : endpoints
}

// The single source of the round-diff rule. Shared by `applyRound` (which emits
// the FSM's per-node outputs) and the runtime's `publishRoundDiagnostics` (which
// publishes the same events inside the discovery span; it runs before applyRound,
// so it cannot reuse applyRound's result). Pure — computed against the PRE-round
// registry, mutates nothing.
export let computeRoundDiff = function computeRoundDiff(
	byNodeId: ReadonlyMap<bigint, EndpointEntry>,
	endpoints: DiscoveredEndpoint[]
): RoundDiff {
	let discovered = new Set<bigint>()
	let added: EndpointInfoLite[] = []
	for (let ep of endpoints) {
		// A degenerate response may repeat a nodeId — classify the first
		// occurrence only, so `added` never double-counts a node.
		if (discovered.has(ep.nodeId)) continue
		discovered.add(ep.nodeId)
		let existing = byNodeId.get(ep.nodeId)
		if (existing === undefined || existing.subState === 'retired') {
			added.push({
				nodeId: ep.nodeId,
				address: `${ep.host}:${ep.port}`,
				location: ep.location,
				pile: ep.bridgePileName,
			})
		}
	}

	let retired: RetiredInfo[] = []
	for (let entry of byNodeId.values()) {
		if (discovered.has(entry.nodeId) || entry.subState === 'retired') continue
		retired.push({
			nodeId: entry.nodeId,
			address: entry.address,
			location: entry.location,
			pile: entry.bridgePileName,
			reason: entry.subState === 'pessimized' ? 'stale_pessimized' : 'stale_active',
		})
	}

	return { added, retired }
}

// An empty endpoint list is never a usable cluster view — applying it would wipe
// routing (initially: ready() resolves with nothing routable; in steady state:
// every node retires and balanced acquire() throws until the next interval).
// Reject it as a retryable round failure in EVERY state: keep the last snapshot
// and registry untouched, arm the backoff.
let rejectEmptyRound = function rejectEmptyRound(
	ctx: EndpointsCtx,
	runtime: EndpointsTransitionRuntime
): Result {
	ctx.attempts += 1
	ctx.roundInFlight = undefined
	runtime.emit({
		type: 'endpoints.discovery_failed',
		error: new Error('discovery returned no endpoints'),
		attempt: ctx.attempts,
		retryable: true,
	})
	return {
		effects: [{ type: 'endpoints.effect.timer.schedule', which: 'discovery_backoff' }],
	}
}

// Apply a fresh discovery result to the registry. Returns the effects to run
// (retire_channel for newly-stale nodes) and emits per-node outputs. Subsumes
// pool.sync() with the retire-reappear fix. The add/retire classification comes
// from `computeRoundDiff`; the loop below only mutates the registry.
let applyRound = function applyRound(
	ctx: EndpointsCtx,
	endpoints: DiscoveredEndpoint[],
	selfLocation: string,
	pileStates: PileState[],
	runtime: EndpointsTransitionRuntime
): EndpointsEffect[] {
	endpoints = roundEndpoints(ctx, endpoints)
	let { added, retired } = computeRoundDiff(ctx.byNodeId, endpoints)
	let effects: EndpointsEffect[] = []

	// Mutate: add new entries, revive retired, un-ban pessimized, refresh dial info.
	for (let ep of endpoints) {
		let existing = ctx.byNodeId.get(ep.nodeId)
		if (existing === undefined) {
			ctx.byNodeId.set(ep.nodeId, entryFrom(ep, 'active', 0))
			continue
		}

		// A same-nodeId re-registration at a different host:port means the old
		// channel dials a dead address — drop it so the next acquire re-dials.
		// (A brief flap keeps the same address and is absorbed by retire-drain.)
		let newAddress = `${ep.host}:${ep.port}`
		if (existing.address !== newAddress) {
			effects.push({
				type: 'endpoints.effect.close_channel',
				nodeId: ep.nodeId,
				store: 'discovered',
			})
		}

		// Refresh surface fields (location/pile/load/dial info can change).
		existing.host = ep.host
		existing.port = ep.port
		existing.address = newAddress
		existing.location = ep.location
		existing.loadFactor = ep.loadFactor
		existing.sslTargetNameOverride = ep.sslTargetNameOverride
		existing.ipV4 = ep.ipV4
		existing.ipV6 = ep.ipV6
		existing.bridgePileName = ep.bridgePileName
		existing.services = ep.services

		if (existing.subState === 'retired') {
			// Revive in place — keep the draining channel (never close+recreate,
			// that would kill live streams). Reported as `added` by the diff.
			existing.subState = 'active'
		} else if (existing.subState === 'pessimized') {
			// Blanket un-ban on discovery (authoritative recovery). Not an `added`.
			existing.subState = 'active'
			runtime.emit({
				type: 'endpoints.unpessimized',
				nodeId: existing.nodeId,
				address: existing.address,
				location: existing.location,
				pile: existing.bridgePileName,
			})
		}
	}

	// Emit the add/retire outputs from the single-sourced diff.
	for (let a of added) {
		runtime.emit({
			type: 'endpoints.added',
			nodeId: a.nodeId,
			address: a.address,
			location: a.location,
			pile: a.pile,
		})
	}
	for (let r of retired) {
		effects.push(retire(ctx.byNodeId.get(r.nodeId)!, r.reason, runtime))
	}

	ctx.selfLocation = selfLocation
	ctx.pileStates = pileStates
	ctx.attempts = 0
	ctx.roundInFlight = undefined

	rebuild(ctx, runtime)
	runtime.emit({
		type: 'endpoints.discovery_completed',
		added,
		removed: retired.map((r) => ({
			nodeId: r.nodeId,
			address: r.address,
			location: r.location,
			pile: r.pile,
		})),
		total: endpoints.length,
		selfLocation,
	})

	return effects
}

let terminate = function terminate(
	ctx: EndpointsCtx,
	reason: unknown,
	runtime: EndpointsTransitionRuntime,
	failure?: unknown
): Result {
	if (failure !== undefined) {
		runtime.emit({ type: 'endpoints.failed', error: failure })
	}

	let effects: EndpointsEffect[] = []
	for (let entry of ctx.byNodeId.values()) {
		runtime.emit({
			type: 'endpoints.removed',
			nodeId: entry.nodeId,
			address: entry.address,
			location: entry.location,
			pile: entry.bridgePileName,
			reason: 'pool_close',
		})
		effects.push({ type: 'endpoints.effect.close_channel', nodeId: entry.nodeId })
	}
	for (let entry of ctx.pinned.values()) {
		effects.push({ type: 'endpoints.effect.close_channel', nodeId: entry.nodeId })
	}

	// Empty the read plane: a post-close acquire() then selects nothing and throws
	// instead of vending a fresh channel no one will ever close.
	runtime.emit({ type: 'endpoints.snapshot', snapshot: EMPTY_SNAPSHOT })
	runtime.emit({ type: 'endpoints.closed', reason })

	ctx.byNodeId.clear()
	ctx.pinned.clear()
	ctx.roundInFlight = undefined

	return {
		state: 'closed',
		final: { reason },
		effects: [
			...effects,
			{ type: 'endpoints.effect.timer.clear', which: 'discovery_interval' },
			{ type: 'endpoints.effect.timer.clear', which: 'discovery_backoff' },
			{ type: 'endpoints.effect.timer.clear', which: 'idle_sweep' },
			{ type: 'endpoints.effect.finalize', reason },
		],
	}
}

// Handle a pin/invalidate uniformly across live states. Returns a rebuild result
// when the pinned set changed, else void.
let applyPin = function applyPin(
	ctx: EndpointsCtx,
	event: Extract<EndpointsEvent, { type: 'endpoints.pin' }>,
	runtime: EndpointsTransitionRuntime
): Result | void {
	let address = `${event.host}:${event.port}`
	let prev = ctx.pinned.get(event.nodeId)
	ctx.pinned.set(event.nodeId, {
		references: (prev?.references ?? 0) + 1,
		nodeId: event.nodeId,
		host: event.host,
		port: event.port,
		address,
		location: event.location,
		loadFactor: 0,
		sslTargetNameOverride: event.sslTargetNameOverride,
		ipV4: event.ipV4,
		ipV6: event.ipV6,
		bridgePileName: '',
		services: [],
		subState: 'pinned',
		generation: event.generation,
	})
	rebuild(ctx, runtime)
	// Readiness follows the snapshot in the facade's output queue.
	runtime.emit({ type: 'endpoints.pin_applied' })
	// Re-pinning the same node to a new address/generation must drop the old
	// pinned channel so the next acquire dials the new target.
	if (prev !== undefined && (prev.address !== address || prev.generation !== event.generation)) {
		return {
			effects: [
				{ type: 'endpoints.effect.close_channel', nodeId: event.nodeId, store: 'pinned' },
			],
		}
	}
}

let applyInvalidate = function applyInvalidate(
	ctx: EndpointsCtx,
	nodeId: bigint,
	runtime: EndpointsTransitionRuntime
): Result | void {
	let entry = ctx.pinned.get(nodeId)
	if (entry === undefined) {
		return
	}

	entry.references--
	if (entry.references > 0) {
		return
	}

	ctx.pinned.delete(nodeId)
	let close: EndpointsEffect = { type: 'endpoints.effect.close_channel', nodeId, store: 'pinned' }

	rebuild(ctx, runtime)

	// Close only the pinned channel — a discovered channel sharing this nodeId
	// stays live (invalidating a pin must not abort healthy discovered streams).
	return { effects: [close] }
}

// ── Transition ──────────────────────────────────────────────────────────────
export let endpointsTransition = function endpointsTransition(
	ctx: EndpointsCtx,
	event: EndpointsEvent,
	runtime: EndpointsTransitionRuntime
): Result | void {
	let state = runtime.state

	if (state !== 'closed' && event.type === 'endpoints.close') {
		return terminate(ctx, new Error('Endpoints closed'), runtime)
	}

	if (state !== 'closed' && event.type === 'endpoints.invalidate') {
		return applyInvalidate(ctx, event.nodeId, runtime)
	}

	switch (state) {
		case 'idle':
			switch (event.type) {
				case 'endpoints.discovery.start':
					return {
						state: 'discovering',
						effects: [startRound(ctx)],
					}
				case 'endpoints.pin':
					return applyPin(ctx, event, runtime)
				default:
					return ignored()
			}

		case 'discovering':
			switch (event.type) {
				case 'endpoints.discovery.round_succeeded': {
					if (event.endpoints.length === 0) return rejectEmptyRound(ctx, runtime)
					let effects = applyRound(
						ctx,
						event.endpoints,
						event.selfLocation,
						event.pileStates,
						runtime
					)
					effects.push({
						type: 'endpoints.effect.timer.schedule',
						which: 'discovery_interval',
					})
					effects.push({ type: 'endpoints.effect.timer.schedule', which: 'idle_sweep' })
					runtime.emit({ type: 'endpoints.ready' })
					return { state: healthState(ctx), effects }
				}
				case 'endpoints.discovery.round_failed': {
					ctx.attempts += 1
					ctx.roundInFlight = undefined
					runtime.emit({
						type: 'endpoints.discovery_failed',
						error: event.error,
						attempt: ctx.attempts,
						retryable: event.retryable,
					})
					if (!event.retryable) {
						return terminate(ctx, event.error, runtime, event.error)
					}
					return {
						effects: [
							{ type: 'endpoints.effect.timer.schedule', which: 'discovery_backoff' },
						],
					}
				}
				case 'endpoints.timer.discovery_backoff':
					return { effects: [startRound(ctx)] }
				case 'endpoints.pin':
					return applyPin(ctx, event, runtime)
				default:
					return ignored()
			}

		case 'ready':
		case 'degraded':
			switch (event.type) {
				case 'endpoints.discovery.round_succeeded': {
					// Same guard as in `discovering`: applying an empty round here
					// would retire every node and black-hole balanced RPCs until the
					// next interval while the state still reads 'ready'.
					if (event.endpoints.length === 0) return rejectEmptyRound(ctx, runtime)
					let effects = applyRound(
						ctx,
						event.endpoints,
						event.selfLocation,
						event.pileStates,
						runtime
					)
					effects.push({
						type: 'endpoints.effect.timer.schedule',
						which: 'discovery_interval',
					})
					return { state: healthState(ctx), effects }
				}
				case 'endpoints.discovery.round_failed':
					// Background failure is never terminal — keep serving the last
					// snapshot; the interval/backoff retries.
					ctx.attempts += 1
					ctx.roundInFlight = undefined
					runtime.emit({
						type: 'endpoints.discovery_failed',
						error: event.error,
						attempt: ctx.attempts,
						retryable: event.retryable,
					})
					return {
						effects: [
							{ type: 'endpoints.effect.timer.schedule', which: 'discovery_backoff' },
						],
					}
				case 'endpoints.discovery.force':
				case 'endpoints.timer.discovery_interval':
				case 'endpoints.timer.discovery_backoff':
					if (ctx.roundInFlight) return ignored()
					return {
						effects: [
							{ type: 'endpoints.effect.timer.clear', which: 'discovery_backoff' },
							startRound(ctx),
						],
					}
				case 'endpoints.node_shutdown': {
					ctx.roundInFlight?.shutdown.add(event.nodeId)
					let entry = ctx.byNodeId.get(event.nodeId)
					if (!entry || entry.subState === 'retired') return ignored()
					// A successful RPC on a draining node must not put it back in rotation.
					let effect = retire(entry, 'node_shutdown', runtime)
					rebuild(ctx, runtime)
					return { state: healthState(ctx), effects: [effect] }
				}
				case 'endpoints.rpc_failed': {
					let entry = ctx.byNodeId.get(event.nodeId)
					if (entry === undefined || entry.subState !== 'active') return ignored()
					entry.subState = 'pessimized'
					runtime.emit({
						type: 'endpoints.pessimized',
						nodeId: entry.nodeId,
						address: entry.address,
						location: entry.location,
						pile: entry.bridgePileName,
					})
					rebuild(ctx, runtime)
					// Cross into degraded and force a round when too many are down.
					let next = healthState(ctx)
					if (next === 'degraded' && !ctx.roundInFlight) {
						return {
							state: 'degraded',
							effects: [
								{
									type: 'endpoints.effect.timer.clear',
									which: 'discovery_backoff',
								},
								startRound(ctx),
							],
						}
					}
					return { state: next }
				}
				case 'endpoints.rpc_ok': {
					let entry = ctx.byNodeId.get(event.nodeId)
					if (entry === undefined || entry.subState !== 'pessimized') return ignored()
					entry.subState = 'active'
					runtime.emit({
						type: 'endpoints.unpessimized',
						nodeId: entry.nodeId,
						address: entry.address,
						location: entry.location,
						pile: entry.bridgePileName,
					})
					rebuild(ctx, runtime)
					return { state: healthState(ctx) }
				}
				case 'endpoints.timer.idle_sweep':
					return { effects: [{ type: 'endpoints.effect.idle_sweep' }] }
				case 'endpoints.channel_closeable': {
					let entry = ctx.byNodeId.get(event.nodeId)
					if (entry === undefined || entry.subState !== 'retired') return ignored()
					ctx.byNodeId.delete(event.nodeId)
					rebuild(ctx, runtime)
					runtime.emit({
						type: 'endpoints.removed',
						nodeId: entry.nodeId,
						address: entry.address,
						location: entry.location,
						pile: entry.bridgePileName,
						reason: 'idle',
					})
					return {
						effects: [
							{
								type: 'endpoints.effect.close_channel',
								nodeId: event.nodeId,
								store: 'discovered',
							},
						],
					}
				}
				case 'endpoints.pin':
					return applyPin(ctx, event, runtime)
				default:
					return ignored()
			}

		case 'closed':
			return ignored()

		/* node:coverage ignore start -- EndpointsState is exhaustive; default unreachable */
		default:
			return ignored()
		/* node:coverage ignore stop */
	}
}
