import {
	AggregationTemporality,
	InMemoryMetricExporter,
	MeterProvider,
	PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics'
import { expect, test } from 'vitest'

import { registerMemoryUsage, registerOperationMetrics } from './telemetry.ts'

test('balances pending operations and counts attempts only for completed KV requests', async () => {
	let exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE)
	let reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 60_000 })
	let provider = new MeterProvider({ readers: [reader] })
	let meter = provider.getMeter('kv-read-meter')
	let operations = registerOperationMetrics(meter, 'read')
	registerMemoryUsage(meter, 'kv.read', () => ({ rss: 120 }))

	let collect = async () => {
		let { resourceMetrics } = await reader.collect()
		return Object.fromEntries(
			resourceMetrics.scopeMetrics.flatMap((scope) =>
				scope.metrics.map((metric) => [
					metric.descriptor.name,
					metric.dataPoints.map(({ attributes, value }) => ({ attributes, value })),
				])
			)
		)
	}
	let read = { operation_type: 'read' }
	let success = { ...read, operation_status: 'success' }
	let failure = { ...read, operation_status: 'error' }
	try {
		let cancelled = operations.start()
		let failed = operations.start()
		let unattempted = operations.start()
		let succeeded = operations.start()
		expect((await collect()).sdk_pending_operations).toEqual([{ attributes: read, value: 4 }])

		operations.finish(cancelled, 8, 'cancelled')
		operations.finish(failed, 3, 'error')
		operations.finish(unattempted, 0, 'error')
		let errorsOnly = await collect()
		expect(errorsOnly.sdk_operations_total).toContainEqual({ attributes: success, value: 0 })
		expect(errorsOnly.sdk_operations_total).toContainEqual({ attributes: failure, value: 2 })
		expect(errorsOnly.sdk_operation_latency_samples).toEqual([
			{ attributes: success, value: 0 },
		])
		operations.finish(succeeded, 2, 'success')
		let metrics = await collect()

		expect(metrics.sdk_pending_operations).toEqual([{ attributes: read, value: 0 }])
		expect(metrics.sdk_operations_total).toHaveLength(2)
		expect(metrics.sdk_operations_total).toContainEqual({ attributes: failure, value: 2 })
		expect(metrics.sdk_operations_total).toContainEqual({ attributes: success, value: 1 })
		expect(metrics.sdk_retry_attempts_total).toEqual([{ attributes: read, value: 5 }])
		expect(metrics.sdk_operation_latency_samples).toEqual([{ attributes: success, value: 1 }])
		expect(metrics.sdk_memory_usage).toEqual([
			{ attributes: { worker: 'kv.read', type: 'rss' }, value: 120 },
		])
	} finally {
		await provider.shutdown()
	}
})
