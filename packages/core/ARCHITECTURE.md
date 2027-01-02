# @ydbjs/core architecture

## Endpoints engine (`src/endpoints/`)

The endpoints state machine manages discovery, routing, and connection health. `Driver` owns the bootstrap connection, prepares authentication and metadata, and supplies a `listEndpoints` operation. The routing transport in `src/routing.ts` selects a connection through `EndpointPool.acquire()` and reports RPC outcomes through `penalize()` and `recover()`.

### Files

| File                    | Role                                                                                                                           |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `endpoints-state.ts`    | Pure FSM: states, context, events/effects/outputs, `endpointsTransition`. No I/O.                                              |
| `snapshot.ts`           | Pure `RoutingSnapshot` + `buildSnapshot` + `selectEndpoint` (the selection cascade).                                           |
| `endpoints-runtime.ts`  | Effectful `EndpointPool` facade + `createEndpointsRuntime`. Owns discovery, gRPC channels, timers, the clock, and diagnostics. |
| `endpoints.fixtures.ts` | Test scaffolding (fake discovery + drivable fake channels).                                                                    |

### RCU two-plane

The **control plane** (the async FSM) owns the discovery lifecycle, the endpoint
registry, and health. On any change to the routable set it rebuilds an **immutable
`RoutingSnapshot`** and emits it. The **data plane** — the synchronous `acquire()` /
`acquireNode()` — reads the latest snapshot reference (swapped by `#consume`),
selects a `RoutingSnapshot` ref (pure), and lazily materializes a channel. The only
per-RPC dispatch is a fire-and-forget `penalize()` / `recover()` (enqueue only;
handled off the hot path). Reads never dispatch; writes never happen inline.

The runtime keeps discovered physical channels in one map across retirement and revival. The registry owns their active/retired state; retirement does not move the connection between stores. Explicitly pinned channels have a separate cache, even when a pin and discovery share a nodeId. Discovery retirement and pin invalidation each close only their own channel; pool shutdown immediately closes both.

### States (discovery lifecycle)

`idle → discovering → ready ⇄ degraded → closed`

Per-endpoint health is **not** a machine state — it is a `subState`
(`active | pessimized | retired | pinned`) on a `Map<nodeId, EndpointEntry>` in the
context, so a 10k-node cluster is one machine with two maps.

### Transition table

Global guard: `endpoints.close` from any non-terminal state → `closed` (immediate).

| State          | Event                                            | →                | Notes                                                           |
| -------------- | ------------------------------------------------ | ---------------- | --------------------------------------------------------------- |
| idle           | discovery.start                                  | discovering      | run first round                                                 |
| idle           | pin                                              | idle             | rebuild snapshot                                                |
| idle           | close                                            | closed           | close-before-start                                              |
| discovering    | round_succeeded                                  | ready            | apply round, settle readiness waiters, arm interval+idle_sweep  |
| discovering    | round_succeeded (0 endpoints)                    | discovering      | rejected as retryable failure — arm backoff                     |
| discovering    | round_failed (retryable)                         | discovering      | arm backoff, stay                                               |
| discovering    | round_failed (non-retryable)                     | closed           | emit `failed` (only terminal-failure path)                      |
| discovering    | timer.discovery_backoff                          | discovering      | run round                                                       |
| discovering    | close                                            | closed           | immediate shutdown                                              |
| ready/degraded | round_succeeded                                  | ready            | apply round (revive/add/retire + blanket un-ban)                |
| ready/degraded | round_succeeded (0 endpoints)                    | —                | rejected — keep last snapshot/registry, arm backoff             |
| ready/degraded | round_failed                                     | ready/degraded   | background failure is **never** terminal; arm backoff           |
| ready/degraded | discovery.force / timer.interval / timer.backoff | —                | single-flight (dropped while a round is in flight)              |
| ready/degraded | node_shutdown                                    | ready / degraded | retire the node and retry with backoff if routing becomes empty |
| ready/degraded | rpc_failed                                       | ready / degraded | pessimize the node and refresh at or above the health threshold |
| ready/degraded | rpc_ok                                           | ready / degraded | optimistic un-ban pessimized→active                             |
| ready/degraded | timer.idle_sweep                                 | —                | emit idle_sweep effect                                          |
| ready/degraded | channel_closeable                                | —                | drop a retired channel, emit `removed{idle}`                    |
| ready/degraded | pin                                              | —                | update pins, rebuild snapshot                                   |
| ready/degraded | close                                            | closed           | cancel RPCs and close all connections                           |
| any live       | invalidate                                       | same             | decrement the pin reference count; remove it at zero            |
| closed         | \*                                               | closed           | ignored                                                         |

`EndpointPool.close()` synchronously blocks routing, clears timers, cancels discovery and pending readiness/pin waits, and closes discovered and pinned connections. The terminal FSM event clears registry state and publishes shutdown diagnostics. There is no shutdown drain state or deadline. Per-node in-flight counts remain necessary during normal discovery retirement so a live RPC is not reaped before its endpoint returns or its stream finishes.

**Snapshot rebuild** fires only when the routable set changes (add / remove / ban /
un-ban / retire / pin) — never on `rpc_ok` of an already-active node — so RCU emission
tracks topology change, not RPC volume.

### Selection cascade (`selectEndpoint`)

The pile filter **and** the `prefer`/`fallback` split are baked into the snapshot at
build time, so `selectEndpoint` itself carries no pile or locality logic:

0. **hard-pin** — direct-IO exact node or `undefined` (never substitutes).
1. **soft affinity** — `byNodeId.get(preferNodeId)`; returns even a pessimized node so
   a node-bound session errors explicitly instead of landing elsewhere.
2. healthy **prefer** (local DC / primary pile / all-healthy) — uniform random.
3. healthy **fallback** (remote DC / SYNCHRONIZED pile) — uniform random.
4. any **active** (pile-relaxed) — last resort.
5. **pessimized** — last resort.
6. `undefined` → the facade throws `EndpointsUnavailableError`.

### Bridge (2DC) piles

`ListEndpointsResult.pile_states` **empty ⇒ non-bridge cluster ⇒ no pile filter
(identity)**. In bridge mode, `buildSnapshot` first excludes endpoints in unusable
piles (routable only when the pile is `PRIMARY`, `PROMOTED`, or `SYNCHRONIZED`), then
tiers the survivors:

- **`prefer_primary_pile` off (default):** all usable piles are equal; tiering falls
  through to the locality axis below.
- **`prefer_primary_pile` on:** `PRIMARY`/`PROMOTED` piles go to `prefer`, `SYNCHRONIZED`
  to `fallback`, so traffic stays on the primary pile and only drifts to the synchronized
  one when the primary has no available node.

Pile-preference and locality model **different topologies** (a pile already maps to a
datacenter), so they are never mixed: in bridge mode `prefer_primary_pile` **dominates**
`locality_enabled`. Both knobs are opt-in and soft — they only reorder tiers, never
hard-pin, and the pile-relaxed last-resort tiers still route if every pile is unusable.

### Balancing / pessimization / discovery decisions

- **Uniform random within the best tier** (not round-robin). The tier is chosen by
  pile preference (bridge) or locality, both opt-in and soft-only. `load_factor` is
  surfaced for observability but never routed on (the server hardcodes it to `0.0`).
- **Pessimization has no fixed timer.** A node is banned on a reported transport
  failure and recovered by an optimistic un-ban on the next successful RPC or a
  blanket un-ban on any successful discovery round.
- **Discovery** runs periodically and starts early when the share of pessimized nodes among active and pessimized nodes reaches the configured threshold (default 50%).
  Both transport failures and node shutdowns can reach the threshold.
  Losing the last routable node schedules discovery with backoff.
  Only one round runs at a time. An in-flight round can supply a replacement, and further losses leave a pending retry in place.
  If filtering out shutdown nodes leaves an empty result, the driver preserves the current routing snapshot and retries with backoff.
  While a server-directed backoff is pending, neither the interval nor a forced refresh can start another round. The existing snapshot remains usable.
  A non-retryable failure terminates initial discovery. During background refresh the driver keeps the existing snapshot without scheduling a retry. If the last node shuts down during that refresh, its loss still triggers one replacement lookup with backoff.

### Retired-connection lifecycle (churn-avoidance)

The driver retires a connection when its endpoint disappears from discovery or Query Service reports `node_shutdown` on `AttachSession`.
Query reports the node ID from `CreateSession` because a different node can proxy the attach stream.
Retirement excludes the node from all balancing tiers and preserves the channel for calls with node affinity.
After a shutdown hint, only a discovery round started after the hint can put the node back in rotation.
A successful RPC can still complete on the draining node and carries no information about its readiness for new sessions.
The `idle_sweep` effect keeps retired connections while they are ready or have calls in flight, removes closed connections immediately, and reaps other states after `retiredGraceMs` from retirement. A returning node reuses the same connection; another retirement starts a new grace interval. Still-discovered connections are never proactively closed. The transport retires HTTP/2 sessions after GOAWAY while allowing accepted calls to finish.

### Direct topic IO

The engine is **internal** — consumers only ever hold a `Driver`. Direct-IO is
reached through `Driver.createClient(service, target)`:

- `createClient(service)` — balanced across all healthy nodes.
- `createClient(service, nodeId)` — soft affinity (node-bound query sessions).
- `createPinnedClient(service, { nodeId, endpoint, hard? })` — direct-IO. With
  `hard: true` every RPC goes to `nodeId` or fails (never substitutes). With
  `endpoint` the node is **pinned** (reachable before the next discovery round,
  for a server-named node from a topic `PartitionLocation`); the returned client
  is `Disposable`. Its RPCs wait until the pin's routing snapshot is published. Clients pinning the same node share its reference count; disposing the last client unpins the node. Repeated disposal is a no-op, and disposal uses the original nodeId even if the caller mutates the target object.

The FSM's pinned entry holds a reference count. `pin` increments it, preserving existing references when the address or generation changes. `invalidate` decrements it and removes the route only at zero. A disposable client handle sends at most one invalidation, so repeated disposal cannot decrement another client's reference.

The internal `pin(nodeId, host, port, {generation})` returns a promise that resolves after routing snapshot publication. The facade queues pending promises in command order and resolves one for each `pin_applied` output. Client disposal queues `invalidate` after its `pin`; it does not remove a pending confirmation. The existing driver's disposable client owns release and guards repeated disposal. RPC cancellation stops only that call's wait. Pins stay **outside** the balanced tiers.

### Diagnostics

The FSM is diagnostics-agnostic — it emits typed outputs. The facade republishes them
to `ydb:driver.connection.added/removed/pessimized/unpessimized/retired`,
`ydb:driver.discovery.completed`, `ydb:driver.ready/failed/closed`,
`tracing:ydb:driver.discovery`, and the `DriverHooks`. The round-derived events
(`connection.added` / `connection.retired` / `discovery.completed`) are published from
inside the discovery `tracePromise` callback — the async output-consumer loop has no
active span, so publishing them there would drop them from traces. A reappearing
(revived) retired node re-emits `connection.added` so add/remove event streams stay
balanced. Because pessimization dropped the fixed timer, `ydb:driver.connection.pessimized`
no longer carries an `until` field.
