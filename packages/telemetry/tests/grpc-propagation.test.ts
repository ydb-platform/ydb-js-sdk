import { anyPack } from '@bufbuild/protobuf/wkt'
import { StatusIds_StatusCode } from '@ydbjs/api/operation'
import { YdbInstrumentation } from '../src/index.ts'
import { create } from '@bufbuild/protobuf'
import {
	DiscoveryServiceDefinition,
	ListEndpointsResponseSchema,
	ListEndpointsResultSchema,
	WhoAmIResponseSchema,
} from '@ydbjs/api/discovery'
import { context, propagation, trace } from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import {
	CompositePropagator,
	W3CBaggagePropagator,
	W3CTraceContextPropagator,
} from '@opentelemetry/core'
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace'
import { Driver, addMetadataHook } from '@ydbjs/core'
import { type Metadata, Server } from '@ydbjs/grpc'
import { afterEach, beforeAll, expect, test } from 'vitest'

import { propagator } from '../src/propagation.ts'

let exporter = new InMemorySpanExporter()

beforeAll(() => {
	let provider = new TracerProvider({
		spanProcessors: [new SimpleSpanProcessor({ exporter })],
	})
	trace.setGlobalTracerProvider(provider)
	propagation.setGlobalPropagator(
		new CompositePropagator({
			propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()],
		})
	)
	context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
})

afterEach(() => exporter.reset())

// A loopback server records the actual headers sent by Driver without requiring tracing support in YDB.
async function driveThroughRealDriver(signal: AbortSignal): Promise<Metadata> {
	using _ = addMetadataHook(propagator)

	using server = new Server()
	let received: Metadata | undefined

	server.add(DiscoveryServiceDefinition, {
		async listEndpoints(_request, callContext) {
			received = callContext.metadata
			return create(ListEndpointsResponseSchema, {})
		},
		async whoAmI() {
			return create(WhoAmIResponseSchema, {})
		},
	})

	let port = await server.listen('127.0.0.1:0')
	using driver = new Driver(`grpc://127.0.0.1:${port}/local`, {
		'ydb.sdk.enable_discovery': false,
	})

	let client = driver.createClient(DiscoveryServiceDefinition)
	await client.listEndpoints({ database: driver.database }, { signal })

	if (!received) {
		throw new Error('listEndpoints was not invoked')
	}

	return received
}

test('injects traceparent into metadata when a span is active', async (tc) => {
	let tracer = trace.getTracer('test')
	let span = tracer.startSpan('outer')
	let traceparent: string | undefined
	await context.with(trace.setSpan(context.active(), span), async () => {
		let received = await driveThroughRealDriver(tc.signal)
		traceparent = String(received['traceparent'])
	})
	span.end()

	expect(traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/)
	expect(traceparent).toContain(span.spanContext().traceId)
})

test('propagates trace context and baggage together', async (tc) => {
	let span = trace.getTracer('test').startSpan('outer')
	let baggage = propagation.createBaggage({ tenant: { value: 'example' } })
	let parent = propagation.setBaggage(trace.setSpan(context.active(), span), baggage)

	try {
		let received = await context.with(parent, () => driveThroughRealDriver(tc.signal))

		expect(received['traceparent']).toContain(span.spanContext().traceId)
		expect(received['baggage']).toBe('tenant=example')
	} finally {
		span.end()
	}
})

test('skips traceparent when no span is active', async (tc) => {
	let received = await driveThroughRealDriver(tc.signal)
	expect(received['traceparent']).toBeUndefined()
})

test('preserves existing metadata entries alongside traceparent', async (tc) => {
	let tracer = trace.getTracer('test')
	let span = tracer.startSpan('outer')
	let received: Metadata | undefined
	await context.with(trace.setSpan(context.active(), span), async () => {
		received = await driveThroughRealDriver(tc.signal)
	})
	span.end()

	expect(received!['x-ydb-database']).toBe('/local')
	expect(received!['traceparent']).toBeDefined()
})

test('metadata hook leaves caller metadata unchanged', async (tc) => {
	using server = new Server()
	let receivedTrace: Metadata[string] | undefined
	server.add(DiscoveryServiceDefinition, {
		async whoAmI(_request, callContext) {
			receivedTrace = callContext.metadata['traceparent']
			return create(WhoAmIResponseSchema, {})
		},
	})
	let port = await server.listen('127.0.0.1:0')
	using _ = addMetadataHook(propagator)
	using driver = new Driver(`grpc://127.0.0.1:${port}/local`, {
		'ydb.sdk.enable_discovery': false,
	})
	let client = driver.createClient(DiscoveryServiceDefinition)
	let metadata = { 'x-existing': 'caller-value' }
	let span = trace.getTracer('test').startSpan('outer')

	try {
		await context.with(trace.setSpan(context.active(), span), () =>
			client.whoAmI({}, { metadata, signal: tc.signal })
		)
	} finally {
		span.end()
		client.close()
	}

	expect(receivedTrace).toContain(span.spanContext().traceId)
	expect(metadata).toEqual({ 'x-existing': 'caller-value' })
})

test.for([false, true])(
	'propagates the active SDK span during discovery with outer span=%s',
	async (withParent, tc) => {
		using server = new Server()
		let traceparent: string | undefined
		let baggage: string | undefined
		let port = 0
		server.add(DiscoveryServiceDefinition, {
			async listEndpoints(_request, call) {
				traceparent = call.metadata.traceparent as string | undefined
				baggage = call.metadata.baggage as string | undefined
				let result = create(ListEndpointsResultSchema, {
					endpoints: [{ nodeId: 1, address: '127.0.0.1', port }],
				})
				return create(ListEndpointsResponseSchema, {
					operation: {
						ready: true,
						status: StatusIds_StatusCode.SUCCESS,
						result: anyPack(ListEndpointsResultSchema, result),
					},
				})
			},
		})
		port = await server.listen('127.0.0.1:0')
		let outer = withParent ? trace.getTracer('test').startSpan('outer') : undefined
		let base = outer ? trace.setSpan(context.active(), outer) : context.active()
		let ctx = propagation.setBaggage(
			base,
			propagation.createBaggage({ region: { value: 'west' } })
		)
		let instrumentation = new YdbInstrumentation()
		try {
			await context.with(ctx, async () => {
				using driver = new Driver(`grpc://127.0.0.1:${port}/local`)
				await driver.ready(tc.signal)
			})
		} finally {
			instrumentation.disable()
			outer?.end()
		}
		let spans = exporter.getFinishedSpans()
		let discovery = spans.find((span) => span.name === 'ydb.Discovery')!
		let dispatched = spans.find((span) => span.name === 'ydb.Try') ?? discovery
		let { traceId, spanId } = dispatched.spanContext()
		expect(discovery.parentSpanContext?.spanId).toBe(outer?.spanContext().spanId)
		expect(traceId).toBe(discovery.spanContext().traceId)
		expect(traceparent?.split('-').slice(1, 3)).toEqual([traceId, spanId])
		expect(baggage).toBe('region=west')
	}
)
