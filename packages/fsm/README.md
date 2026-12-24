# @ydbjs/fsm

[![fsm coverage](https://codecov.io/gh/ydb-platform/ydb-js-sdk/branch/main/graph/badge.svg?component=fsm)](https://app.codecov.io/gh/ydb-platform/ydb-js-sdk/tree/main/packages/fsm)

`@ydbjs/fsm` is a lightweight async-first finite state machine runtime for YDB JavaScript SDK packages.

It is designed for long-lived async workflows where predictable state transitions, explicit side effects, and safe shutdown semantics are required.

## Features

- Single-writer event processing (race-resistant transition flow)
- Explicit transition contract with typed effects
- Runtime outputs as `AsyncIterable` (`for await ... of runtime`)
- Async source ingestion via `runtime.ingest(...)`
- Native `AbortSignal` integration
- `AsyncDisposable` support for runtime and ingest handles
- Minimal runtime surface (`dispatch`, `ingest`, `close`, `destroy`)

## Installation

```sh
npm install @ydbjs/fsm@alpha
```

Requires Node.js `^22.23.5 || ^24.22.3 || >=26.13.1`.

## Quick Start

```ts
import { createMachineRuntime } from '@ydbjs/fsm'

type State = 'idle' | 'running' | 'done'
type Event =
  | { type: 'counter.start' }
  | { type: 'counter.increment'; step?: number }
  | { type: 'counter.finish' }

type Effect = { type: 'counter.log'; message: string }
type Output = { type: 'counter.state'; value: State } | { type: 'counter.value'; value: number }

type Context = { count: number }

let runtime = createMachineRuntime<State, Context, Record<string, never>, Event, Effect, Output>({
  initialState: 'idle',
  ctx: { count: 0 },
  env: {},
  transition(context, event, runtime) {
    switch (event.type) {
      case 'counter.start':
        runtime.emit({ type: 'counter.state', value: 'running' })
        return { state: 'running', effects: [{ type: 'counter.log', message: 'started' }] }

      case 'counter.increment':
        if (runtime.state !== 'running') {
          return
        }

        context.count += event.step ?? 1
        runtime.emit({ type: 'counter.value', value: context.count })
        return { effects: [{ type: 'counter.log', message: `count=${context.count}` }] }

      case 'counter.finish':
        runtime.emit({ type: 'counter.state', value: 'done' })
        return { state: 'done', effects: [{ type: 'counter.log', message: 'finished' }] }
    }
  },
  effects: {
    'counter.log'(_ctx, effect) {
      console.log('[effect]', effect.message)
    },
  },
})

let outputs = (async () => {
  for await (let out of runtime) {
    console.log(out)
  }
})()

runtime.dispatch({ type: 'counter.start' })
runtime.dispatch({ type: 'counter.increment' })
runtime.dispatch({ type: 'counter.finish' })

await runtime.close('done')
await runtime.destroy('finalized')
await outputs
```

## Core Concepts

### Transition

`transition(ctx, event, runtime)` is called for every event in queue order.

It can:

- return next `state`
- return `effects` to execute
- emit output events via `runtime.emit(...)`

### Effects

`effects` is a typed map keyed by `effect.type`.
Each effect handler receives `(ctx, effect, runtime)`. Use `runtime.signal` to cancel work, `runtime.emit()` for output and `runtime.dispatch()` to report completion to the machine.
For graceful shutdown, return `final` from the transition that handles completion. The runtime finishes its terminal effects before sealing the output. Throw from an effect on an unrecoverable error.
A TypeScript effect handler shared with v6 can declare its runtime parameter as `TransitionRuntime<S, E, O>`. The compiler then limits the handler to `state`, `signal`, `emit()` and `dispatch()`.
The owner starts ingestion and controls shutdown through the `MachineRuntime` returned by `createMachineRuntime()`.

This map-based approach keeps handlers exhaustive and explicit.

### Runtime Output

Runtime itself is `AsyncIterable<Output>`:

```ts
for await (let out of runtime) {
  // ...
}
```

## Lifecycle: `close` vs `destroy`

`@ydbjs/fsm` intentionally provides two shutdown modes.

| Method             | Semantics                                                                                         | Typical Use                   |
| ------------------ | ------------------------------------------------------------------------------------------------- | ----------------------------- |
| `close(reason?)`   | Graceful shutdown: stop accepting new work, drain queued events/effects, then close output stream | Normal completion             |
| `destroy(reason?)` | Hard shutdown: abort signal, drop queued events immediately, close output stream                  | Fatal error / forced teardown |

### Recommended pattern

Use graceful-first teardown for async disposal:

```ts
await runtime.close('graceful shutdown')
await runtime.destroy('finalized')
```

`[Symbol.asyncDispose]` follows this same intent.

## Ingesting Async Sources

Use `runtime.ingest(source, map, signal?)` to route external async streams into machine events.

```ts
await using ingest = runtime.ingest(stream, (input) => {
  if (input.type === 'message') {
    return { type: 'reader.message', payload: input.payload }
  }
  return null
})
```

Notes:

- `map` can filter by returning `null`
- `ingest` is rejected after runtime is closing/closed/destroyed
- ingest handle is `AsyncDisposable`
- an already-aborted signal does not open the source
- cancellation cannot interrupt an arbitrary pending `source.next()`; cancel or close an idle source before awaiting ingestion disposal

## API Summary

- `createMachineRuntime(options)`
- `runtime.dispatch(event)`
- `runtime.ingest(source, map, signal?)`
- `runtime.close(reason?)`
- `runtime.destroy(reason?)`
- `runtime[Symbol.asyncIterator]()`
- `runtime[Symbol.asyncDispose]()`

## Queues

`AsyncQueue` and `AsyncPriorityQueue` are exported from `@ydbjs/fsm/queue`.
Both support iteration and cancellable `take(signal)` calls.

- `pause()` suspends delivery until `resume()`; repeating pause after resume takes effect before the next dequeue.
- `close()` drains buffered values and ends reading; `fail(error)` drains them and then throws the error.
- `destroy()` discards buffered values and unassigned failure, then ends reading.
- `reset()` clears the buffer and ends unserved reads from the previous generation; new readers can use the queue again.
- A value or terminal result already assigned to a waiting reader is preserved when a later abort or reset occurs.

## Design Notes

This package is runtime infrastructure, not a domain framework.
Domain-specific states/events/effects must stay in each package (`coordination`, `topic`, `query`, etc).

For full design rationale, see [DESIGN.md](./DESIGN.md).

## Examples

- Runnable example package: [`../../examples/fsm`](../../examples/fsm)
- Example documentation: [`../../examples/fsm/README.md`](../../examples/fsm/README.md)

## Development

```sh
npm run build
npm run test
```

From the repository root, run the isolated scaling benchmarks:

```sh
npm run bench -- packages/fsm/src
```

The benchmarks measure complete bursts, including creation and cleanup, at 128, 4000 and 64000 items.
Vitest reports wall time for each complete burst.
The generic CI Bench job runs the workspace benchmarks on Node 22, 24 and 26 after the Test matrix succeeds, without rebuilding sources. Vitest prints results in the job log and saves a JSON artifact.

## License

Apache-2.0
