import { anyPack } from '@bufbuild/protobuf/wkt'
import { StatusIds_StatusCode } from '@ydbjs/api/operation'
import { YdbInstrumentation } from '../src/index.ts'
import { create } from '@bufbuild/protobuf'
import {
	DiscoveryServiceDefinition,
	ListEndpointsResponseSchema,
	ListEndpointsResultSchema,
} from '@ydbjs/api/discovery'
import { Driver } from '@ydbjs/core'
import { createServer } from 'nice-grpc'
import { context, propagation, trace } from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import {
	CompositePropagator,
	W3CBaggagePropagator,
	W3CTraceContextPropagator,
} from '@opentelemetry/core'
import {
	BasicTracerProvider,
	InMemorySpanExporter,
	SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base'
import type { ClientMiddleware, MethodDescriptor } from 'nice-grpc'
import { afterEach, beforeAll, expect, test } from 'vitest'

import { propagator } from '../src/propagation.ts'

let exporter = new InMemorySpanExporter()

beforeAll(() => {
	let provider = new BasicTracerProvider({
		spanProcessors: [new SimpleSpanProcessor(exporter)],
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

// Drive a middleware like nice-grpc does at runtime: pump the generator,
// ignore yields, capture the options handed to call.next.
async function drive(
	mw: ClientMiddleware,
	options: Record<string, unknown>
): Promise<Record<string, unknown>> {
	let seen: Record<string, unknown> | undefined
	let call = {
		method: { path: '/test/method' } as unknown as MethodDescriptor,
		request: undefined,
		async *next(_req: unknown, opts: Record<string, unknown>) {
			seen = opts
			yield undefined
		},
	}

	let gen = (mw as any)(call, options) as AsyncGenerator
	for await (let chunk of gen) void chunk

	if (!seen) {
		throw new Error('call.next was not invoked')
	}

	return seen
}

test('injects traceparent into metadata when a span is active', async () => {
	let tracer = trace.getTracer('test')
	let span = tracer.startSpan('outer')
	let traceparent: string | undefined
	await context.with(trace.setSpan(context.active(), span), async () => {
		let opts = await drive(propagator, {})
		let m = opts.metadata as { get(k: string): string | undefined }
		traceparent = m.get('traceparent')
	})
	span.end()

	expect(traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/)
	expect(traceparent).toContain(span.spanContext().traceId)
})

test('skips traceparent when no span is active', async () => {
	let opts = await drive(propagator, {})
	let m = opts.metadata as { get(k: string): string | undefined }
	expect(m.get('traceparent')).toBeUndefined()
})

test('preserves existing metadata entries alongside traceparent', async () => {
	let tracer = trace.getTracer('test')
	let span = tracer.startSpan('outer')
	let pre = new Map<string, string>([['x-ydb-database', '/local']])
	let m: { get(k: string): string | undefined } | undefined
	await context.with(trace.setSpan(context.active(), span), async () => {
		let opts = await drive(propagator, { metadata: pre })
		m = opts.metadata as { get(k: string): string | undefined }
	})
	span.end()

	expect(m!.get('x-ydb-database')).toBe('/local')
	expect(m!.get('traceparent')).toBeDefined()
})

test.for([false, true])(
	'propagates the active SDK span during discovery with outer span=%s',
	async (withParent, tc) => {
		let server = createServer()
		tc.onTestFinished(() => server.forceShutdown())
		let traceparent: string | undefined
		let baggage: string | undefined
		let port = 0
		server.add(
			{ listEndpoints: DiscoveryServiceDefinition.listEndpoints },
			{
				async listEndpoints(_request, call) {
					traceparent = call.metadata.get('traceparent') as string | undefined
					baggage = call.metadata.get('baggage') as string | undefined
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
			}
		)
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

test('leaves readonly caller options and metadata untouched', async () => {
	let metadata = new Map([['x-fixture', 'original']])
	let options = Object.freeze({ metadata })
	let span = trace.getTracer('test').startSpan('outer')
	try {
		let forwarded = await context.with(trace.setSpan(context.active(), span), () =>
			drive(propagator, options)
		)
		expect(forwarded).not.toBe(options)
		expect(options.metadata).toBe(metadata)
		expect([...metadata.entries()]).toEqual([['x-fixture', 'original']])
	} finally {
		span.end()
	}
})
