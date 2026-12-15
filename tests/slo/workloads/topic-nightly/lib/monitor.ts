import { channel } from 'node:diagnostics_channel'

import { build } from 'hdr-histogram-js'
import {
	meterProvider,
	registerLatencyGauges,
	registerMemoryUsage,
	registerOperationCounter,
} from '../../../lib/telemetry.ts'
import { TopicStability } from './stability.ts'
import { windowSize, writers } from './partition.ts'

type Progress = { started: number; completed: number; available?: number }

export async function monitor(
	name: string,
	operation: 'read' | 'write',
	stop: AbortSignal,
	progress: () => Progress
) {
	let jsc: { heapStats(): { heapSize: number; extraMemorySize: number } } | undefined
	if (process.versions['bun']) {
		let module = 'bun:jsc'
		jsc = await import(module)
	}

	let memory = () => {
		let { rss, heapUsed, external, arrayBuffers } = process.memoryUsage()
		let native = jsc?.heapStats()
		return native
			? { rss, heapSize: native.heapSize, extraMemorySize: native.extraMemorySize }
			: { rss, heapUsed, external, arrayBuffers }
	}
	let stability = new TopicStability({
		warmupMs: 300_000,
		windowMs: 300_000,
		maxPendingMessages: operation === 'read' ? windowSize * writers : windowSize,
		memoryGrowthBytes: jsc
			? { rss: 256 * 1024 ** 2, heapSize: 64 * 1024 ** 2, extraMemorySize: 64 * 1024 ** 2 }
			: {
					rss: 256 * 1024 ** 2,
					heapUsed: 64 * 1024 ** 2,
					external: 64 * 1024 ** 2,
					arrayBuffers: 32 * 1024 ** 2,
				},
	})

	let meter = meterProvider.getMeter(name)
	registerMemoryUsage(meter, name, memory)
	if (operation === 'read') {
		meter
			.createObservableCounter('sdk_process_cpu_time', { unit: 's' })
			.addCallback((result) => {
				for (let [mode, us] of Object.entries(process.cpuUsage()))
					result.observe(us / 1e6, { mode })
			})
	}

	let attrs = { operation_type: operation, worker: name }
	let operations = registerOperationCounter(meter, attrs)
	let attempts = meter.createCounter('sdk_retry_attempts_total')
	let latency = build({ highestTrackableValue: 600_000_000, numberOfSignificantValueDigits: 3 })
	registerLatencyGauges(meter, latency, { ...attrs, operation_status: 'success' })

	let reconnects = 0
	let active = new Set<string>()
	let reconnect = channel(
		operation === 'read' ? 'ydb:topic.reader.reconnecting' : 'ydb:topic.writer.reconnecting'
	)
	let onReconnect = (event: unknown) => {
		reconnects++
		if (active.has((event as { producer?: string }).producer ?? 'reader'))
			attempts.add(1, attrs)
	}
	reconnect.subscribe(onReconnect)

	let start = performance.now()
	let timer = setInterval(() => {
		if (stop.aborted) return
		let window = stability.observe({
			...progress(),
			elapsedMs: performance.now() - start,
			memory: memory(),
		})
		if (window) console.info('[%s.stability] %s', name, JSON.stringify(window))
	}, 1000)

	return {
		meter,
		async measure(id: string, work: () => Promise<boolean>) {
			let started = performance.now()
			active.add(id)
			attempts.add(1, attrs)
			try {
				if (!(await work())) {
					operations.add(1, { ...attrs, operation_status: 'error' })
					return
				}
				let ms = performance.now() - started
				if (!stop.aborted) stability.recordLatency(ms)
				latency.recordValue(Math.round(ms * 1000))
				operations.add(1, { ...attrs, operation_status: 'success' })
			} catch (error) {
				operations.add(1, { ...attrs, operation_status: 'error' })
				throw error
			} finally {
				active.delete(id)
			}
		},
		finish() {
			return { stability: stability.finish(), reconnects, drainedMemory: memory() }
		},
		[Symbol.dispose]() {
			clearInterval(timer)
			reconnect.unsubscribe(onReconnect)
		},
	}
}
