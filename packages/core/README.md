# @ydbjs/core

[![core coverage](https://codecov.io/gh/ydb-platform/ydb-js-sdk/branch/main/graph/badge.svg?component=core)](https://app.codecov.io/gh/ydb-platform/ydb-js-sdk/tree/main/packages/core)

The `@ydbjs/core` package provides the core driver and connection management for YDB in JavaScript/TypeScript. It is the foundation for all YDB client operations, handling connection pooling, service client creation, authentication, and HTTP/2 transport.

## Features

- Connection pooling and load balancing for YDB endpoints
- Service client creation for any YDB gRPC API
- Pluggable authentication via `@ydbjs/auth` providers
- Automatic endpoint discovery and failover
- TypeScript support with type definitions
- Compatible with Node.js `^22.23.5 || ^24.22.3 || >=26.13.1`

## Installation

```sh
npm install @ydbjs/core@alpha
```

## How It Works

- **Driver**: The main entry point. Manages connections, endpoint discovery, and authentication.
- **Connection Pool**: Maintains and balances HTTP/2 connections to YDB endpoints.
- **Service Clients**: Use `driver.createClient(ServiceDefinition)` to get a typed client for any YDB gRPC service (from `@ydbjs/api`).
- **Authentication**: Pass a credentials provider from `@ydbjs/auth` to the driver for static, token, anonymous, or cloud metadata authentication.
- **Metadata hooks**: Add tracing or application headers before the driver stamps its required headers and credentials.

`Driver.createClient()` returns a typed asynchronous client: unary methods return a `Promise`, response streams return an `AsyncIterable`, and request streams accept an `AsyncIterable`. Pass `{ signal }` to cancel a call. Per-call options accept an absolute `deadline`, plain `metadata` records, and `onHeader` / `onTrailer` callbacks. RPC failures expose `RpcError.code`, `details`, and trailing `metadata` from `@ydbjs/grpc`.

The driver owns connections. A service client's `close()` immediately cancels its active calls and token waits, discards buffered responses, and prevents new calls through that client. Other service clients and the driver's shared connections remain usable.

With discovery enabled, the driver requests an early refresh when the fraction of pessimized nodes reaches `ydb.sdk.discovery_degraded_threshold` (default 50%).
A node shutdown removes that node from balancing. If no eligible node remains, the driver retries discovery with backoff.
Until an endpoint becomes available, new balanced calls fail with `EndpointsUnavailableError`.

For an endpoint absent from discovery, await `driver.createPinnedClient(service, { nodeId, endpoint, hard }, signal)`. It requires discovery to be enabled, waits for pin publication, and returns a disposable async client. `close()` or `[Symbol.dispose]()` releases that client's pin. Ordinary `createClient(service, nodeId)` and `createClient(service, { nodeId, hard })` remain synchronous.

Register a synchronous `addMetadataHook(metadata => { ... })` before creating a driver to add tracing or application headers. The driver snapshots registrations at construction; disposing the registration affects future drivers. Caller metadata is copied, and authentication, database, application, and SDK headers are applied after hooks.

Use `transportOptions` to configure keepalive intervals, connection and stream window sizes, and message byte limits. TLS configuration belongs in `secureOptions`; an explicit server name can be set through `transportOptions.tls.servername`.

## Usage

### Basic Example

```ts
import { Driver } from '@ydbjs/core'
import { DiscoveryServiceDefinition } from '@ydbjs/api/discovery'

using driver = new Driver('grpc://localhost:2136/local')
await driver.ready()

let discovery = driver.createClient(DiscoveryServiceDefinition)
let endpoints = await discovery.listEndpoints({ database: '/local' })
console.log(endpoints)
```

### Closing the driver

`using driver = new Driver(...)` and `driver.close()` immediately cancel active RPCs and close all connections, with or without discovery. The driver has no asynchronous disposal or shutdown grace period.

Declare the driver before the resources that borrow it. At scope exit, their `await using` cleanup runs before the driver's synchronous `close()`.

```ts
import { Driver } from '@ydbjs/core'
import { createTopicWriter } from '@ydbjs/topic/writer'

using driver = new Driver('grpc://localhost:2136/local')
await using writer = createTopicWriter(driver, {
  topic: '/local/events',
  producer: 'example',
})

writer.write(new TextEncoder().encode('hello'))
await writer.flush()
```

At scope exit, the writer drains accepted messages under its shutdown timeout before the driver closes its connections. A request already received by YDB can still complete after local cancellation.

### Using Authentication Providers

```ts
import { Driver } from '@ydbjs/core'
import { StaticCredentialsProvider } from '@ydbjs/auth/static'

using driver = new Driver('grpc://localhost:2136/local', {
  credentialsProvider: new StaticCredentialsProvider(
    { username: 'user', password: 'pass' },
    'grpc://localhost:2136'
  ),
})
await driver.ready()
// ...
```

You can also use `AccessTokenCredentialsProvider`, `AnonymousCredentialsProvider`, or `MetadataCredentialsProvider` from their respective `@ydbjs/auth/access-token`, `@ydbjs/auth/anonymous`, and `@ydbjs/auth/metadata` entries.

### Token acquisition timeout

`ydb.sdk.token_timeout_ms` limits the time spent waiting for `credentialsProvider.getToken()` before each RPC (default 10000 ms). Values must be integers from 0 to 4294967295; zero leaves no time budget. Expiry rejects the call with `RpcError` and `Status.DEADLINE_EXCEEDED` without cancelling the provider's refresh. No RPC is sent after token acquisition fails or its wait times out.

An earlier call deadline or caller cancellation takes precedence. The original absolute deadline still covers both authentication and the RPC; obtaining a token does not restart it. Driver calls `getToken()` without forwarding the RPC signal. Each caller owns only its wait: cancelling one RPC or closing its Driver does not interrupt a refresh shared with another caller. Providers bound their own network work independently. The `driver.token` getter follows the same wait timeout and is cancelled when its Driver closes.

```ts
using driver = new Driver(connectionString, {
  credentialsProvider,
  'ydb.sdk.token_timeout_ms': 1000,
})

let discovery = driver.createClient(DiscoveryServiceDefinition)
await discovery.whoAmI({}, { deadline: Date.now() + 5000, signal })
```

The call allows up to one second for credentials within the overall five-second budget.

### Bridge (2DC) clusters

On a bridge cluster, discovery reports a pile per endpoint. The driver routes only to
endpoints whose pile is `PRIMARY`, `PROMOTED`, or `SYNCHRONIZED`; endpoints in any other
pile state (and any pile absent from `pile_states`) are kept out of the normal routing
tiers, used only as a last resort when every pile is unusable. To also keep traffic on
the primary pile — falling back to the synchronized pile only when the primary has no
available node — enable `ydb.sdk.prefer_primary_pile`:

```ts
using driver = new Driver('grpc://localhost:2136/local', {
  'ydb.sdk.prefer_primary_pile': true,
})
```

It is opt-in, soft (fallback preserved), and a no-op on a non-bridge cluster. In bridge
mode it takes precedence over `ydb.sdk.locality_enabled` (a pile already maps to a
datacenter, so the two are not combined).

## Observability via `node:diagnostics_channel`

`@ydbjs/core` publishes domain events over [`node:diagnostics_channel`](https://nodejs.org/api/diagnostics_channel.html) so external subscribers (`@ydbjs/telemetry`, OpenTelemetry, custom loggers) can build traces, metrics, and logs without the driver knowing anything about them.

Two primitives are used:

- **`channel.publish`** — point-in-time state changes (gauges, counters, structured logs).
- **`tracingChannel.tracePromise`** — bracketed operations with duration and possible error (spans, latency histograms).

### Conventions

All payloads share the same identity envelope, so multi-driver consumers can disambiguate:

```ts
type DriverIdentity = {
  database: string // YDB database path
  address: string // host the driver was constructed with
  port?: number // port the driver was constructed with, if any
}
```

The identity object reference is stable for the driver's lifetime, so subscribers
can use it directly as a `Map` / `WeakMap` key to attribute events per driver.

Time values follow Node.js conventions:

- **Durations** are in **milliseconds** (`performance.now()` deltas).
- **Timestamps** are in **epoch milliseconds** (`Date.now()`).
- Subscribers that target OTel attributes / instruments (whose canonical unit is seconds) divide by 1000 at the mapping layer — `@ydbjs/telemetry` does this for you.

### Channels

#### Driver lifecycle

| Channel             | Type    | Payload                                                             |
| ------------------- | ------- | ------------------------------------------------------------------- |
| `ydb:driver.ready`  | publish | `{ driver: DriverIdentity, duration: number }` (ms since `init`)    |
| `ydb:driver.failed` | publish | `{ driver: DriverIdentity, duration: number, error: unknown }` (ms) |
| `ydb:driver.closed` | publish | `{ driver: DriverIdentity, uptime: number }` (ms since `ready`)     |

#### Discovery

| Channel                          | Type    | Payload                                                                                                                                                                                                 |
| -------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tracing:ydb:driver.discovery`   | tracing | `{ driver: DriverIdentity }`                                                                                                                                                                            |
| `ydb:driver.discovery.completed` | publish | `{ driver, addedCount, removedCount, totalCount, duration }` (ms) plus `selfLocation: string, piles: { name, status }[], primaryPile?: string` (topology roster; `piles` empty on a non-bridge cluster) |

#### Connection pool

All connection-pool channels carry `{ driver: DriverIdentity, nodeId: bigint, address: string, location: string, pile: string }` (`pile` is `''` on a non-bridge cluster) plus the extra field listed below.

| Channel                              | Type    | Extra fields                                                      |
| ------------------------------------ | ------- | ----------------------------------------------------------------- |
| `ydb:driver.connection.added`        | publish | (none) — also fired when a retired node reappears (revived)       |
| `ydb:driver.connection.pessimized`   | publish | (none) — pessimization has no fixed timer                         |
| `ydb:driver.connection.unpessimized` | publish | `duration: number` — ms the connection actually stayed pessimized |
| `ydb:driver.connection.retired`      | publish | `reason: 'stale_active' \| 'stale_pessimized' \| 'node_shutdown'` |
| `ydb:driver.connection.removed`      | publish | `reason: 'idle' \| 'pool_close'`                                  |

The pool exposes two distinct teardown events for connections:

- `retired` — the endpoint disappeared from discovery or the server announced a node shutdown. The driver stops routing new balanced calls to that node and keeps its channel open for in-flight streams. A reappearing node revives the same channel and re-emits `connection.added`. A same-node address change re-dials silently: the old channel is dropped and the next RPC dials the new address — no `retired`/`removed` events fire, since the node identity is unchanged.
- `removed` — the gRPC channel was physically closed. The `reason` field distinguishes an idle teardown (`idle`) from a pool shutdown (`pool_close`).

`connection.added`/`retired`/`discovery.completed` for a discovery round are published inside the `tracing:ydb:driver.discovery` span, so trace subscribers see them as span events/attributes.

A gauge of "alive channels" can be reconstructed from the delta between `connection.added` and `connection.removed`. A gauge of "routable connections" should also subtract `retired`. `@ydbjs/telemetry` does this with an in-memory `Map<DriverIdentity, ConnectionState>`.

#### Bridge topology & pool stats

Additional channels surface bridge (2DC) topology and an aggregate routing snapshot. All carry `{ driver: DriverIdentity }`.

| Channel                             | Type    | Extra fields                                                                                                                                                                                   |
| ----------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ydb:driver.connection.pool.opened` | publish | `config: { localityEnabled, preferPrimaryPile, degradedThreshold, discoveryIntervalMs, idleIntervalMs, retiredGraceMs }` — fired once at construction                                          |
| `ydb:driver.connection.pool.stats`  | publish | `total, prefer, fallback, pessimized: number, piles: { name, status, nodes }[]` — emitted whenever routing changes                                                                             |
| `ydb:driver.pile.changed`           | publish | `selfLocation, before: {name,status}[], after: {name,status}[], primaryBefore?, primaryAfter?: string` — fired only when the pile roster/statuses change (published inside the discovery span) |
| `ydb:driver.pile.fallback`          | publish | `active: boolean, primaryPile?: string` — edge-triggered when `preferPrimaryPile` starts/stops serving from the SYNCHRONIZED fallback tier                                                     |

`pool.opened` is the config baseline for a subscriber that attaches before the first round; `pool.stats` is the topology baseline for one that attaches mid-life (it re-emits on every routable-set change). On a non-bridge cluster `piles` is empty, `pile.changed` never fires, and `pile.fallback` never fires (it is gated on `preferPrimaryPile`).

### Subscribing

```ts
import { channel, tracingChannel } from 'node:diagnostics_channel'

channel('ydb:driver.ready').subscribe((message) => {
  let { driver } = message as { driver: { database: string } }
  console.log('Driver ready', driver.database)
})

let discovery = tracingChannel('tracing:ydb:driver.discovery')
discovery.asyncEnd.subscribe((message) => {
  let ctx = message as { driver: { database: string } }
  console.log('Discovery completed', {
    database: ctx.driver.database,
    failed: Object.hasOwn(ctx, 'error'),
  })
})
```

### ⚠️ Subscribers must be safe

Node.js runs diagnostics subscribers synchronously. An exception thrown by a subscriber triggers an `uncaughtException` and can terminate the process. Catch errors inside the subscriber. [Node.js diagnostics_channel](https://nodejs.org/api/diagnostics_channel.html#channelsubscribeonmessage)

```ts
channel('ydb:driver.ready').subscribe((message) => {
  try {
    let { driver } = message as { driver: { database: string } }
    metrics.driverReady.add(1, { database: driver.database })
  } catch (err) {
    // Never let a metrics failure escape — log it locally and move on.
    console.error('telemetry subscriber failed', err)
  }
})
```

The same applies to `tracingChannel` handlers (`start`, `asyncEnd`, `error`, etc.) — each must be self-contained and never throw.

### Stability

Channel names and payload field names follow semantic versioning. Adding new optional fields is a minor change; renaming or removing fields is a major change. Treat the channel names and payload shapes as a public API surface.

## Development

### Building the Package

```sh
npm run build
```

### Running Tests

```sh
npm test
```

For watch mode during development:

```sh
npm run test:watch
```

## License

This project is licensed under the [Apache 2.0 License](../../LICENSE).

## Links

- [YDB Documentation](https://ydb.tech)
- [GitHub Repository](https://github.com/ydb-platform/ydb-js-sdk)
- [Issues](https://github.com/ydb-platform/ydb-js-sdk/issues)
