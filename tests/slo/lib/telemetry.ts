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
	worker?: string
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
			if (histogram.totalCount === 0) return
			result.observe(p50, histogram.getValueAtPercentile(50) / 1_000_000, attributes)
			result.observe(p95, histogram.getValueAtPercentile(95) / 1_000_000, attributes)
			result.observe(p99, histogram.getValueAtPercentile(99) / 1_000_000, attributes)

			histogram.reset()
		},
		[samples, p50, p95, p99]
	)

	return { p50, p95, p99 }
}

export type OperationOutcome = FinOpAttrs['operation_status'] | 'cancelled'

export function registerOperationCounter(meter: Meter, attributes: OpAttrs) {
	let operations = meter.createCounter<FinOpAttrs>('sdk_operations_total', {
		valueType: ValueType.INT,
		description: 'Total number of SDK operations',
	})
	operations.add(0, { ...attributes, operation_status: 'success' })
	return operations
}

export function registerOperationMetrics(meter: Meter, operationType: OpAttrs['operation_type']) {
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

	return {
		start(): number {
			let started = performance.now()
			pending.add(1, attributes)
			return started
		},
		finish(started: number, attempts: number, outcome: OperationOutcome): void {
			if (outcome === 'success')
				latency.recordValue(Math.round((performance.now() - started) * 1000))
			pending.add(-1, attributes)
			if (outcome === 'cancelled') return
			operations.add(1, outcome === 'success' ? success : failure)
			retryAttempts.add(attempts, attributes)
		},
	}
}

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

export async function shutdownTelemetry(worker: string): Promise<void> {
	try {
		// The periodic reader flushes its last collection before closing its exporter.
		await meterProvider.shutdown()
	} catch (error) {
		console.error('[%s] meter shutdown failed:', worker, error)
	}
}
