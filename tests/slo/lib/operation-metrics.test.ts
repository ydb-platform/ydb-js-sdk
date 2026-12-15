import {
	AggregationTemporality,
	InMemoryMetricExporter,
	MeterProvider,
	PeriodicExportingMetricReader,
	type ResourceMetrics,
} from '@opentelemetry/sdk-metrics'
import { expect, test } from 'vitest'

import { openKvMetrics, openTopicMetrics, registerMemoryUsage } from './telemetry.ts'

test('disposes each KV measurement and exports the final counters on worker shutdown', async () => {
	let exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE)
	let reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 60_000 })
	let provider = new MeterProvider({ readers: [reader] })

	let points = (resourceMetrics: ResourceMetrics) => {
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

	{
		await using operations = openKvMetrics('kv.read', 'read', provider)
		registerMemoryUsage(provider.getMeter('kv-read-meter'), 'probe', () => ({ rss: 120 }))

		using succeeded = operations.start()
		succeeded.attempts++

		let cause = new Error('request failed')
		let fail = async () => {
			using cancelled = operations.start(8)
			cancelled.outcome = 'cancelled'

			using failed = operations.start()
			failed.attempts += 2

			using _ = operations.start(0)
			expect(points((await reader.collect()).resourceMetrics).sdk_pending_operations).toEqual(
				[{ attributes: read, value: 4 }]
			)

			throw cause
		}

		await expect(fail()).rejects.toBe(cause)

		let errorsOnly = points((await reader.collect()).resourceMetrics)
		expect(errorsOnly.sdk_operations_total).toContainEqual({ attributes: success, value: 0 })
		expect(errorsOnly.sdk_operations_total).toContainEqual({ attributes: failure, value: 2 })
		expect(errorsOnly.sdk_operation_latency_samples).toEqual([
			{ attributes: success, value: 0 },
		])

		succeeded.outcome = 'success'
	}

	expect(exporter.getMetrics()).toHaveLength(1)
	let metrics = points(exporter.getMetrics()[0]!)

	expect(metrics.sdk_pending_operations).toEqual([{ attributes: read, value: 0 }])
	expect(metrics.sdk_operations_total).toHaveLength(2)
	expect(metrics.sdk_operations_total).toContainEqual({ attributes: failure, value: 2 })
	expect(metrics.sdk_operations_total).toContainEqual({ attributes: success, value: 1 })
	expect(metrics.sdk_retry_attempts_total).toEqual([{ attributes: read, value: 5 }])
	expect(metrics.sdk_operation_latency_samples).toEqual([{ attributes: success, value: 1 }])
	expect(metrics.sdk_memory_usage).toContainEqual({
		attributes: { worker: 'probe', type: 'rss' },
		value: 120,
	})
	expect(metrics.sdk_memory_usage).toContainEqual({
		attributes: { worker: 'kv.read', type: 'rss' },
		value: expect.any(Number),
	})
})

test('exports Topic deliveries separately from successful batch commits', async () => {
	let exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE)
	let reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 60_000 })
	let provider = new MeterProvider({ readers: [reader] })

	{
		await using metrics = openTopicMetrics('topic.read', 'read', provider)
		using batch = metrics.start()
		metrics.message()
		metrics.message()
		batch.outcome = 'success'
	}

	let points = exporter.getMetrics()[0]!.scopeMetrics.flatMap((scope) => scope.metrics)
	let deliveries = points.find((metric) => metric.descriptor.name === 'sdk_topic_messages')
	expect(deliveries?.dataPoints).toEqual([
		expect.objectContaining({ attributes: { state: 'delivered' }, value: 2 }),
	])
	let batches = points.find((metric) => metric.descriptor.name === 'sdk_operations_total')
	expect(batches?.dataPoints).toContainEqual(
		expect.objectContaining({
			attributes: { operation_type: 'read', operation_status: 'success' },
			value: 1,
		})
	)
})
