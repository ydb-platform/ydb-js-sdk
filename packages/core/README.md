# @ydbjs/core

[![core coverage](https://codecov.io/gh/ydb-platform/ydb-js-sdk/branch/v6/graph/badge.svg?component=core)](https://app.codecov.io/gh/ydb-platform/ydb-js-sdk/tree/v6/packages/core)

The `@ydbjs/core` package provides the core driver and connection management for YDB in JavaScript/TypeScript. It is the foundation for all YDB client operations, handling connection pooling, service client creation, authentication, and middleware.

## Features

- Connection pooling and load balancing for YDB endpoints
- Service client creation for any YDB gRPC API
- Pluggable authentication via `@ydbjs/auth` providers
- Automatic endpoint discovery and failover
- TypeScript support with type definitions
- Compatible with Node.js and modern runtimes

## Installation

```sh
npm install @ydbjs/core
```

## How It Works

- **Driver**: The main entry point. Manages connections, endpoint discovery, and authentication.
- **Connection Pool**: Maintains and balances gRPC channels to YDB endpoints.
- **Service Clients**: Use `driver.createClient(ServiceDefinition)` to get a typed client for any YDB gRPC service (from `@ydbjs/api`).
- **Authentication**: Pass a credentials provider from `@ydbjs/auth` to the driver for static, token, anonymous, or cloud metadata authentication.
- **Middleware**: Internal middleware handles metadata, authentication, and debugging.

`Driver.createClient()` returns a typed asynchronous client. Unary methods return a `Promise`, response streams return an `AsyncIterable`, and request streams accept an `AsyncIterable`. Pass `{ signal }` to cancel a call. The driver owns the connections used by these clients.

Register application middleware with `addClientMiddleware()` before constructing the driver. Each driver snapshots the middleware registrations at construction. Disposing a registration affects future drivers.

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

Closing the driver releases its connections. A request already received by YDB can still complete after local cancellation.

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

You can also use `AccessTokenCredentialsProvider`, `AnonymousCredentialsProvider`, or `MetadataCredentialsProvider` from `@ydbjs/auth`.

### Token acquisition timeout

`ydb.sdk.token_timeout_ms` limits token acquisition before each RPC (default 10000 ms). The credentials middleware receives a signal bounded by this timeout and by caller cancellation. A cooperative provider can reject its wait on expiry with `TimeoutError`. A provider that ignores the signal can keep its own Promise pending, but a token returned after expiry cannot dispatch the RPC.

## Observability via `node:diagnostics_channel`

`@ydbjs/core` publishes domain events over [`node:diagnostics_channel`](https://nodejs.org/api/diagnostics_channel.html) so external subscribers (`@ydbjs/telemetry`, OpenTelemetry, custom loggers) can build traces, metrics, and logs without the driver knowing anything about them.

Two primitives are used:

- **`channel.publish`** — point-in-time state changes (gauges, counters, structured logs).
- **`tracingChannel.tracePromise`** — bracketed operations with duration and possible error (spans, latency histograms).

### Conventions

All payloads share the same identity envelope, so multi-driver consumers can disambiguate:

```ts
type DriverIdentity = {
  address: string // host:port the driver was constructed with
  port: number | undefined
  database: string // YDB database path
  registeredAt: number // Date.now() at Driver construction
}
```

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

| Channel                          | Type    | Payload                                                                                                           |
| -------------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------- |
| `tracing:ydb:driver.discovery`   | tracing | `{ driver: DriverIdentity }`                                                                                      |
| `ydb:driver.discovery.completed` | publish | `{ driver: DriverIdentity, addedCount: number, removedCount: number, totalCount: number, duration: number }` (ms) |

#### Connection pool

All connection-pool channels carry `{ driver: DriverIdentity, nodeId: bigint, address: string, location: string }` plus the extra field listed below.

| Channel                              | Type    | Extra fields                                                      |
| ------------------------------------ | ------- | ----------------------------------------------------------------- |
| `ydb:driver.connection.added`        | publish | (none)                                                            |
| `ydb:driver.connection.pessimized`   | publish | `until: number` — epoch ms when the pessimization window ends     |
| `ydb:driver.connection.unpessimized` | publish | `duration: number` — ms the connection actually stayed pessimized |
| `ydb:driver.connection.retired`      | publish | `reason: 'stale_active' \| 'stale_pessimized'`                    |
| `ydb:driver.connection.removed`      | publish | `reason: 'replaced' \| 'idle' \| 'pool_close'`                    |

The pool exposes two distinct teardown events for connections:

- `retired` — the connection was removed from active routing (e.g. its endpoint disappeared from discovery), but its gRPC channel is left open so in-flight streams can drain.
- `removed` — the gRPC channel was physically closed. The `reason` field distinguishes whether it was a replacement, an idle teardown, or a pool shutdown.

A gauge of "alive channels" can be reconstructed from the delta between `connection.added` and `connection.removed`. A gauge of "routable connections" should also subtract `retired`. `@ydbjs/telemetry` does this with an in-memory `Map<DriverIdentity, ConnectionState>`.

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
