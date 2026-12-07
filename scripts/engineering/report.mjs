import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { glob, lstat, open, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { promisify } from 'node:util'

export async function showStatus(out) {
	let request = JSON.parse(await readFile(join(out, 'request.json'), 'utf8'))
	let owner = await readFile(join(out, 'active'), 'utf8').catch((error) => {
		if (error.code !== 'ENOENT') throw error
	})
	if (!owner) {
		let result = JSON.parse(await readFile(join(out, 'result.json'), 'utf8'))
		console.log(
			`${result.mode} · ${result.status} · ${join(out, 'result.md')}\n${result.summary.split('\n')[0].slice(0, 500)}`
		)
		return
	}
	let files = await Array.fromAsync(
		glob(
			[
				'plan-*/agent/events.jsonl',
				'round-*/worker-*/events.jsonl',
				'round-*/verifier/events.jsonl',
			],
			{ cwd: out }
		)
	)
	let stages = await Promise.all(
		files.map(async (file) => {
			let path = join(out, dirname(file))
			let [events, final] = await Promise.all([
				stat(join(out, file)),
				stat(join(path, 'final.json')),
			])
			return { path: dirname(file), lastEvent: events.mtimeMs, hasAnswer: final.size > 0 }
		})
	)
	stages.sort((a, b) => b.lastEvent - a.lastEvent)
	console.log(
		`${request.mode} · run lock PID ${owner.trim()} · ${stages.filter((s) => s.hasAnswer).length}/${stages.length} agent answers written`
	)
	if (stages.length)
		console.log(
			`Latest agent event: ${stages[0].path}, ${new Date(stages[0].lastEvent).toISOString()}`
		)
}

export async function runEnvironment(config) {
	let files = (await Array.fromAsync(glob('*.mjs', { cwd: import.meta.dirname })))
		.filter((name) => !name.endsWith('.test.mjs'))
		.sort()
	let sources = await Promise.all(files.map((name) => readFile(join(import.meta.dirname, name))))
	let digest = createHash('sha256')
	for (let [i, name] of files.entries())
		digest
			.update(name + '\0')
			.update(sources[i])
			.update('\0')
	let version = null
	if (config.mode !== 'verify' || !config.image) {
		let cli = await promisify(execFile)('codex', ['--version'], { timeout: 2000 }).catch(
			() => null
		)
		version = cli?.stdout.trim() || null
	}
	return {
		node: process.version,
		platform: process.platform,
		arch: process.arch,
		modelRequested: config.model ?? null,
		codex: version,
		runnerSha256: digest.digest('hex'),
	}
}

export async function tail(path) {
	let file = await open(path, 'r')
	try {
		let { size } = await file.stat()
		let bytes = Buffer.alloc(Math.min(size, 4096))
		await file.read(bytes, 0, bytes.length, size - bytes.length)
		return bytes.toString()
	} finally {
		await file.close()
	}
}

export async function evidenceFiles(out) {
	let paths = await Array.fromAsync(
		glob(['round-*/worker-*/evidence/*', 'round-*/verifier/evidence/*'], { cwd: out })
	)
	let files = await Promise.all(paths.map((path) => lstat(join(out, path))))
	return paths.filter((_, i) => files[i].isFile()).sort()
}

export async function usage(out) {
	let files = await Array.fromAsync(
		glob(
			[
				'plan-*/agent/events.jsonl',
				'round-*/worker-*/events.jsonl',
				'round-*/verifier/events.jsonl',
			],
			{ cwd: out }
		)
	)
	let records = await Promise.all(
		files.map(async (path) => {
			let last = (await tail(join(out, path))).trimEnd().split('\n').at(-1)
			try {
				let event = JSON.parse(last)
				return event.type === 'turn.completed' ? event.usage : undefined
			} catch {
				return undefined
			}
		})
	)
	let published = records.filter(
		(record) => Number.isFinite(record?.input_tokens) && Number.isFinite(record?.output_tokens)
	)
	return {
		calls: records.length,
		callsWithUsage: published.length,
		inputTokens: published.reduce((total, row) => total + row.input_tokens, 0),
		cachedInputTokens: published.reduce(
			(total, row) => total + (row.cached_input_tokens ?? 0),
			0
		),
		outputTokens: published.reduce((total, row) => total + row.output_tokens, 0),
		elapsedMs: Math.round(Date.now() - (await stat(join(out, 'request.json'))).mtimeMs),
	}
}

export async function writeReport(out, result, source) {
	let checks = Object.entries(result.checks).filter(([, check]) => check)
	let lines = [`# ${result.mode} · ${result.status}`, result.summary]
	if (result.findings.length)
		lines.push(
			result.findings
				.map((f) => {
					let location = f.path + ':' + f.line
					if (source && ['pr', 'module'].includes(result.mode)) {
						let path = relative(out, join(source, f.path))
						location = `[${location}](<${encodeURI(path)}>)`
					}
					return `- ${location} — ${f.impact} ${f.evidence}`
				})
				.join('\n')
		)
	if (checks.length) {
		lines.push(
			'## Recorded checks',
			checks
				.map(
					([name, check]) =>
						`- ${name} exited with ${check.exitCode}. [Output](<${relative(out, check.log)}>)`
				)
				.join('\n')
		)
	}
	if (result.impact.basis === 'agent-assessment')
		lines.push('Impact was assessed by the verifier. Its evidence is in the decision above.')
	if (result.evidence.length) {
		lines.push(
			'## Replay files',
			result.evidence.map((path) => `- [${path}](<${encodeURI(path)}>)`).join('\n')
		)
	}
	if (result.patch) lines.push('[Selected patch](result.patch)')
	lines.push(
		`${result.usage.calls} model calls. Token usage available for ${result.usage.callsWithUsage}. [Run data](result.json)`
	)
	await writeFile(join(out, 'result.md'), lines.join('\n\n') + '\n')
}
