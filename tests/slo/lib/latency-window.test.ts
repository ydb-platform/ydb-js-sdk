import {
	AggregationTemporality,
	InMemoryMetricExporter,
	MeterProvider,
	PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics'
import { build } from 'hdr-histogram-js'
import { expect, test } from 'vitest'

import { registerLatencyGauges } from './telemetry.ts'

test('distinguishes idle collection windows from measured zero latency', async () => {
	let exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE)
	let reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 60_000 })
	let provider = new MeterProvider({ readers: [reader] })
	let histogram = build({ highestTrackableValue: 1_000_000, numberOfSignificantValueDigits: 3 })
	registerLatencyGauges(provider.getMeter('slo-latency'), histogram, {
		operation_type: 'read',
		operation_status: 'success',
	})
	let collect = async () => {
		let { resourceMetrics } = await reader.collect()
		return Object.fromEntries(
			resourceMetrics.scopeMetrics.flatMap((scope) =>
				scope.metrics.flatMap((metric) =>
					metric.dataPoints.map((point) => [metric.descriptor.name, point.value])
				)
			)
		)
	}
	try {
		expect((await collect()).sdk_operation_latency_samples).toBe(0)
		histogram.recordValue(1000)
		expect(await collect()).toMatchObject({
			sdk_operation_latency_samples: 1,
			sdk_operation_latency_p99_seconds: 0.001,
		})
		expect((await collect()).sdk_operation_latency_samples).toBe(0)
		histogram.recordValue(0)
		expect(await collect()).toMatchObject({
			sdk_operation_latency_samples: 1,
			sdk_operation_latency_p99_seconds: 0,
		})
	} finally {
		await provider.shutdown()
	}
})
