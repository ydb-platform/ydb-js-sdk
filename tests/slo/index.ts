import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { parseArgs } from 'node:util'

import { ValueType } from '@opentelemetry/api'

import { installSafetyHandlers } from './lib/safety.ts'
import { meterProvider, registerMemoryUsage, shutdownTelemetry } from './lib/telemetry.ts'
import { INTEGRITY_FAILURE } from './lib/worker-api.ts'
import { WorkerGroup, runWorker } from './lib/worker-lifecycle.ts'

let meter = meterProvider.getMeter('slo-supervisor')

let sdk_workload_restarts_total = meter.createCounter<{ worker: string }>(
	'sdk_workload_restarts_total',
	{ valueType: ValueType.INT, description: 'Worker restart count' }
)

let sdk_process_errors_total = meter.createCounter<{ worker: string; kind: string }>(
	'sdk_process_errors_total',
	{ valueType: ValueType.INT, description: 'Unhandled rejections / exceptions' }
)

registerMemoryUsage(meter, 'main')

function parseArgv(args: string[]) {
	let { tokens } = parseArgs({ args, tokens: true, strict: false })
	let setup: string | undefined
	let teardown: string | undefined
	let workers: string[] = []
	let params = new Map<string, Record<string, string>>()

	for (let token of tokens) {
		assert(token.kind === 'option' && token.value !== undefined, 'Expected --key=value')
		let { name, value } = token

		switch (name) {
			case 'setup':
				setup = value
				break
			case 'teardown':
				teardown = value
				break
			case 'worker':
				workers.push(value)
				break
			default: {
				let dot = name.lastIndexOf('.')
				assert(dot > 0, `Expected a worker option, got --${name}`)

				let worker = name.slice(0, dot)
				let options = params.get(worker) ?? {}
				options[name.slice(dot + 1)] = value
				params.set(worker, options)
			}
		}
	}

	return { setup, teardown, workers, params }
}

let cli = parseArgv(process.argv.slice(2))
let results =
	cli.workers.includes('topic.write') && cli.workers.includes('topic.read')
		? new Map<string, unknown>()
		: undefined

if (cli.setup === 'topic.setup' && cli.workers.length) {
	let params = {
		...cli.params.get('topic.setup'),
		...cli.params.get('topic.write'),
		...cli.params.get('topic.read'),
	}
	params['topic'] = (params['topic'] ?? 'slo-topic') + '-' + randomUUID()

	for (let name of ['topic.setup', 'topic.write', 'topic.read', 'topic.teardown']) {
		cli.params.set(name, params)
	}
}

process.env['SLO_KV_NAMESPACE'] ??= randomUUID().replaceAll('-', '')
let duration = parseInt(process.env['WORKLOAD_DURATION'] || '60', 10)

let ctrl = new AbortController()
let failure: string | undefined

function fail(message: string) {
	failure ??= message
	console.error('[index]', message)
}

for (let signal of ['SIGINT', 'SIGTERM'] as const) {
	process.once(signal, () => {
		console.error('[index] %s, stopping workers', signal)

		ctrl.abort()
	})
}

installSafetyHandlers('log', (kind, error) => {
	sdk_process_errors_total.add(1, { worker: 'main', kind })
	fail(String(error))
})

function workerData(name: string) {
	return {
		name,
		params: cli.params.get(name) ?? {},
		results: name === cli.teardown ? results : undefined,
	}
}

async function runPhase(name: string): Promise<number> {
	await using group = new WorkerGroup()

	try {
		return await runWorker(group, name, workerData(name))
	} catch (error) {
		console.error('[index] %s failed:', name, error)

		return 1
	}
}

async function runContinuous(group: WorkerGroup, name: string) {
	let data = workerData(name)
	let restarts: number[] = []

	while (!ctrl.signal.aborted) {
		console.log('[index] spawned %s', name)

		// oxlint-disable-next-line no-await-in-loop
		let code = await runWorker(group, name, data, { signal: ctrl.signal })

		if (code === INTEGRITY_FAILURE) {
			fail(`${name} reported an integrity failure, aborting run`)
			ctrl.abort()

			return
		}

		if (code !== 0) {
			fail(`verification incomplete: ${name} exited with code ${code}`)
		}

		if (ctrl.signal.aborted) {
			return
		}

		let now = Date.now()
		restarts = restarts.filter((when) => now - when < 60_000)

		if (restarts.length === 3) {
			fail(`${name} exceeded restart cap, aborting run`)
			ctrl.abort()

			return
		}

		restarts.push(now)
		sdk_workload_restarts_total.add(1, { worker: name })
		console.error('[index] %s exited unexpectedly (restart %d/3)', name, restarts.length)

		// oxlint-disable-next-line no-await-in-loop
		await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** (restarts.length - 1)))
	}
}

if (cli.setup) {
	console.log('[index] setup: %s', cli.setup)
	let code = await runPhase(cli.setup)

	if (code !== 0) {
		fail(`setup failed with code ${code}`)
	}
}

if (failure === undefined && !ctrl.signal.aborted && cli.workers.length > 0) {
	console.log('[index] run: duration=%ds, workers=%s', duration, cli.workers.join(','))

	await using group = new WorkerGroup(results)
	using timer = duration
		? setTimeout(() => {
				console.log('[index] duration elapsed, stopping workers')
				ctrl.abort()
			}, duration * 1000)
		: undefined
	timer?.unref()

	let running = cli.workers.map((name) => runContinuous(group, name))

	try {
		await Promise.all(running)
	} catch (error) {
		fail(String(error))
		ctrl.abort()

		await Promise.allSettled(running)
	}
}

if (cli.teardown && (cli.teardown !== 'topic.teardown' || failure === undefined)) {
	console.log('[index] teardown: %s', cli.teardown)
	let code = await runPhase(cli.teardown)

	if (code !== 0) {
		fail(`teardown failed with code ${code}`)
	}
}

await shutdownTelemetry('index')
process.exit(failure === undefined ? 0 : 1)
