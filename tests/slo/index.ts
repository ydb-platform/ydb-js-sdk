import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { ValueType } from '@opentelemetry/api'

import { installSafetyHandlers } from './lib/safety.ts'
import { meterProvider, registerMemoryUsage, shutdownTelemetry } from './lib/telemetry.ts'
import { DURATION_ELAPSED, INTEGRITY_FAILURE } from './lib/worker-api.ts'
import { WorkerGroup, runWorker } from './lib/worker-lifecycle.ts'
import { topicWorkload } from './lib/topic-workload.ts'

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

// ---- CLI parsing ----------------------------------------------------------
type Parsed = {
	setup: string | undefined
	workers: string[]
	teardown: string | undefined
	params: Map<string, Record<string, string>>
}

function parseArgv(argv: string[]): Parsed {
	let setup: string | undefined
	let teardown: string | undefined
	let workers: string[] = []
	let flatArgs: string[] = []

	for (let arg of argv) {
		if (!arg.startsWith('--')) continue
		let eq = arg.indexOf('=')
		if (eq === -1) {
			console.error('[index] expected --key=value, got:', arg)
			process.exit(2)
		}
		let key = arg.slice(2, eq)
		let value = arg.slice(eq + 1)
		if (key === 'setup') {
			if (setup) {
				console.error('[index] --setup can be specified only once')
				process.exit(2)
			}
			setup = value
		} else if (key === 'teardown') {
			if (teardown) {
				console.error('[index] --teardown can be specified only once')
				process.exit(2)
			}
			teardown = value
		} else if (key === 'worker') {
			workers.push(value)
		} else {
			flatArgs.push(`${key}=${value}`)
		}
	}

	let names = new Set<string>()
	for (let n of [setup, teardown, ...workers]) {
		if (!n) continue
		if (names.has(n)) {
			console.error('[index] duplicate worker name:', n)
			process.exit(2)
		}
		let url = new URL(`./${n}.js`, import.meta.url)
		if (!existsSync(url)) {
			console.error(`[index] worker not found: ${n} (expected ${fileURLToPath(url)})`)
			process.exit(2)
		}
		names.add(n)
	}

	let params = new Map<string, Record<string, string>>()
	for (let n of names) params.set(n, {})

	let sortedNames = [...names].sort((a, b) => b.length - a.length)
	outer: for (let kv of flatArgs) {
		let eq = kv.indexOf('=')
		let k = kv.slice(0, eq)
		let v = kv.slice(eq + 1)
		for (let n of sortedNames) {
			if (k.startsWith(n + '.')) {
				params.get(n)![k.slice(n.length + 1)] = v
				continue outer
			}
		}
		console.warn('[index] unrecognized flag ignored: --' + kv)
	}

	return { setup, teardown, workers, params }
}

let cli = parseArgv(process.argv.slice(2))
let topic = topicWorkload(cli)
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
		if (topic) fail('Topic workload interrupted')
		ctrl.abort()
	})
}

installSafetyHandlers('log', (kind, error) => {
	sdk_process_errors_total.add(1, { worker: 'main', kind })
	fail(String(error))
	if (topic) ctrl.abort()
})

function workerData(name: string) {
	return { name, params: cli.params.get(name) ?? {} }
}

async function runPhase(name: string): Promise<number> {
	await using group = new WorkerGroup()
	if (topic)
		return await runWorker(
			group,
			name,
			{ ...topic.options, name },
			{ timeoutMs: topic.options.phaseTimeoutMs }
		)
	return await runWorker(group, name, workerData(name))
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
		if (code !== 0) fail(`verification incomplete: ${name} exited with code ${code}`)
		if (ctrl.signal.aborted) return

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

	if (code !== 0) fail(`setup failed with code ${code}`)
}

if (failure === undefined && !ctrl.signal.aborted && cli.workers.length > 0) {
	console.log('[index] run: duration=%ds, workers=%s', duration, cli.workers.join(','))
	let timer = duration
		? setTimeout(() => {
				console.log('[index] duration elapsed, stopping workers')
				ctrl.abort(DURATION_ELAPSED)
			}, duration * 1000)
		: undefined
	timer?.unref()
	await using group = new WorkerGroup()
	try {
		if (topic) await topic.run((entry, data) => group.start(entry, data), ctrl.signal)
		else await Promise.all(cli.workers.map((name) => runContinuous(group, name)))
	} catch (error) {
		ctrl.abort()
		fail(String(error))
	} finally {
		clearTimeout(timer)
	}
}

if (cli.teardown && (!topic || failure === undefined)) {
	console.log('[index] teardown: %s', cli.teardown)
	let code = await runPhase(cli.teardown)
	if (code !== 0) fail(`teardown failed with code ${code}`)
}

if (topic) {
	try {
		await topic.report(failure)
	} catch (error) {
		fail(String(error))
	}
}

await shutdownTelemetry('index')
process.exit(failure === undefined ? 0 : 1)
