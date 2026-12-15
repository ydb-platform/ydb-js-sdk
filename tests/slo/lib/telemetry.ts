import { channel } from 'node:diagnostics_channel'

import { type Meter, type ObservableGauge, ValueType } from '@opentelemetry/api'
import {
	AggregationTemporalityPreference,
	OTLPMetricExporter,
} from '@opentelemetry/exporter-metrics-otlp-http'
import { MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics'
import { type Histogram, build } from 'hdr-histogram-js'

let ref = process.env['WORKLOAD_REF'] || 'unknown'

let exporter = new OTLPMetricExporter({
	temporalityPreference: AggregationTemporalityPreference.CUMULATIVE,
})

export const meterProvider = new MeterProvider({
	readers: [
		new PeriodicExportingMetricReader({
			exporter,
			exportIntervalMillis: 1000,
		}),
	],
	views: [
		{
			instrumentName: '*',
			attributesProcessors: [{ process: (incoming) => ({ ...incoming, ref }) }],
		},
	],
})

export type OpAttrs = {
	operation_type: 'read' | 'write'
}

export type FinOpAttrs = OpAttrs & {
	operation_status: 'success' | 'error'
}

/**
 * Register p50/p95/p99 gauges backed by HDR histogram.
 * Single batch callback reads all percentiles atomically before reset —
 * separate callbacks could race a freshly-reset histogram.
 */
export function registerLatencyGauges(
	meter: Meter,
	histogram: Histogram,
	attributes: FinOpAttrs
): {
	p50: ObservableGauge<FinOpAttrs>
	p95: ObservableGauge<FinOpAttrs>
	p99: ObservableGauge<FinOpAttrs>
} {
	let samples = meter.createObservableGauge<FinOpAttrs>('sdk_operation_latency_samples', {
		valueType: ValueType.INT,
	})

	let p50 = meter.createObservableGauge<FinOpAttrs>('sdk_operation_latency_p50_seconds', {
		unit: 'seconds',
		valueType: ValueType.DOUBLE,
	})

	let p95 = meter.createObservableGauge<FinOpAttrs>('sdk_operation_latency_p95_seconds', {
		unit: 'seconds',
		valueType: ValueType.DOUBLE,
	})

	let p99 = meter.createObservableGauge<FinOpAttrs>('sdk_operation_latency_p99_seconds', {
		unit: 'seconds',
		valueType: ValueType.DOUBLE,
	})

	meter.addBatchObservableCallback(
		(result) => {
			result.observe(samples, histogram.totalCount, attributes)

			if (histogram.totalCount === 0) {
				return
			}

			result.observe(p50, histogram.getValueAtPercentile(50) / 1_000_000, attributes)
			result.observe(p95, histogram.getValueAtPercentile(95) / 1_000_000, attributes)
			result.observe(p99, histogram.getValueAtPercentile(99) / 1_000_000, attributes)

			histogram.reset()
		},
		[samples, p50, p95, p99]
	)

	return { p50, p95, p99 }
}

type OperationOutcome = FinOpAttrs['operation_status'] | 'cancelled'

export function registerOperationCounter(meter: Meter, attributes: OpAttrs) {
	let operations = meter.createCounter<FinOpAttrs>('sdk_operations_total', {
		valueType: ValueType.INT,
		description: 'Total number of SDK operations',
	})
	operations.add(0, { ...attributes, operation_status: 'success' })

	return operations
}

export function openTopicMetrics(
	worker: string,
	operation: OpAttrs['operation_type'],
	provider = meterProvider
) {
	let metrics = openKvMetrics(worker, operation, provider)
	let state = operation === 'read' ? 'delivered' : 'acknowledged'
	let messages = 0
	let meter = provider.getMeter(worker.replace('.', '-') + '-meter')
	meter.createObservableGauge('sdk_topic_messages').addCallback((result) => {
		result.observe(messages, { state })
	})

	let reconnect = channel(
		operation === 'read' ? 'ydb:topic.reader.reconnecting' : 'ydb:topic.writer.reconnecting'
	)
	reconnect.subscribe(metrics.retry)

	return {
		start: metrics.start,
		message() {
			messages++
		},
		[Symbol.asyncDispose]() {
			reconnect.unsubscribe(metrics.retry)
			return metrics[Symbol.asyncDispose]()
		},
	}
}

export function openKvMetrics(
	worker: string,
	operationType: OpAttrs['operation_type'],
	provider = meterProvider
) {
	let meter = provider.getMeter(worker.replace('.', '-') + '-meter')
	registerMemoryUsage(meter, worker)

	let attributes = { operation_type: operationType }
	let success: FinOpAttrs = { ...attributes, operation_status: 'success' }
	let failure: FinOpAttrs = { ...attributes, operation_status: 'error' }

	let latency = build({ highestTrackableValue: 60_000_000, numberOfSignificantValueDigits: 3 })
	registerLatencyGauges(meter, latency, success)

	let operations = registerOperationCounter(meter, attributes)
	let retryAttempts = meter.createCounter<OpAttrs>('sdk_retry_attempts_total', {
		valueType: ValueType.INT,
		description: 'Total number of SDK retry attempts',
	})

	let pending = meter.createUpDownCounter<OpAttrs>('sdk_pending_operations', {
		valueType: ValueType.INT,
		description: 'Number of pending SDK operations',
	})

	class Measurement implements Disposable {
		#started = performance.now()
		attempts: number
		outcome: OperationOutcome = 'error'

		constructor(attempts: number) {
			this.attempts = attempts
			pending.add(1, attributes)
		}

		[Symbol.dispose](): void {
			pending.add(-1, attributes)

			if (this.outcome === 'cancelled') {
				return
			}

			if (this.outcome === 'success') {
				latency.recordValue(Math.round((performance.now() - this.#started) * 1000))
			}

			operations.add(1, this.outcome === 'success' ? success : failure)
			retryAttempts.add(this.attempts, attributes)
		}
	}

	return {
		retry() {
			retryAttempts.add(1, attributes)
		},

		start(attempts = 1): Disposable & { attempts: number; outcome: OperationOutcome } {
			return new Measurement(attempts)
		},

		[Symbol.asyncDispose]() {
			return shutdownTelemetry(worker, provider)
		},
	}
}

// RSS covers the whole process. Heap measurements belong to the calling worker.
export function registerMemoryUsage(
	meter: Meter,
	worker: string,
	readMemory: () => NodeJS.MemoryUsage | Record<string, number> = process.memoryUsage
): void {
	meter
		.createObservableGauge('sdk_memory_usage', {
			unit: 'bytes',
			valueType: ValueType.INT,
			description: 'Memory usage by the SDK process',
		})
		.addCallback((result) => {
			for (let [type, bytes] of Object.entries(readMemory())) {
				result.observe(bytes, { worker, type })
			}
		})
}

export async function shutdownTelemetry(worker: string, provider = meterProvider): Promise<void> {
	try {
		// The periodic reader flushes its last collection before closing its exporter.
		await provider.shutdown()
	} catch (error) {
		console.error('[%s] meter shutdown failed:', worker, error)
	}
}
