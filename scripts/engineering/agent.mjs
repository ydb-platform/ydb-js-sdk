import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
	closeSync,
	mkdtempSync,
	openSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

let exec = promisify(execFile)

// Keep transcripts on disk. A worker can produce considerably more output than its final answer.
async function codex(args, { cwd, signal, stdin = 'ignore', stdout, stderr }) {
	signal?.throwIfAborted()
	// The default workspace policy grants writes to TMPDIR. Sibling workers must not share it.
	let tmp = mkdtempSync(join(tmpdir(), 'engineering-'))
	let child
	let killTimer
	let signalGroup = (name) => {
		if (!child.pid) return
		try {
			process.kill(-child.pid, name)
		} catch (error) {
			if (error.code !== 'ESRCH') throw error
		}
	}
	let abort = () => {
		// Codex owns shell sessions in additional process groups. Interrupt it before killing the CLI.
		signalGroup('SIGINT')
		killTimer = setTimeout(() => signalGroup('SIGKILL'), 3000)
	}
	try {
		child = spawn('codex', args, {
			cwd,
			env: { ...process.env, TMPDIR: tmp },
			stdio: [stdin, stdout, stderr],
			detached: true,
		})
		signal?.addEventListener('abort', abort, { once: true })
		let exitCode = await new Promise((done, fail) => {
			child.once('error', fail)
			child.once('close', done)
		})
		signal?.throwIfAborted()
		return exitCode
	} finally {
		signal?.removeEventListener('abort', abort)
		if (killTimer) {
			clearTimeout(killTimer)
			signalGroup('SIGKILL')
		}
		await rm(tmp, { recursive: true, force: true })
	}
}

let keywords = new Set(['type', 'properties', 'required', 'additionalProperties', 'items', 'enum'])

function validate(schema, value, path = '$') {
	for (let key of Object.keys(schema)) {
		if (!keywords.has(key)) throw new Error(`Unsupported schema keyword ${key} at ${path}`)
	}
	let type = Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value
	if (schema.type === 'integer' ? !Number.isInteger(value) : schema.type !== type) {
		throw new Error(`Expected ${schema.type} at ${path}`)
	}
	if (schema.enum && !schema.enum.includes(value))
		throw new Error(`Value outside enum at ${path}`)
	if (type === 'array') {
		for (let [index, item] of value.entries()) validate(schema.items, item, `${path}[${index}]`)
	}
	if (type === 'object') {
		for (let key of schema.required ?? []) {
			if (!Object.hasOwn(value, key))
				throw new Error(`Missing required property ${path}.${key}`)
		}
		for (let [key, item] of Object.entries(value)) {
			if (Object.hasOwn(schema.properties ?? {}, key)) {
				validate(schema.properties[key], item, `${path}.${key}`)
			} else if (schema.additionalProperties === false) {
				throw new Error(`Unexpected property ${path}.${key}`)
			}
		}
	}
}

export async function askAgent({ cwd, dir, prompt, schema, model, signal, evidenceDir }) {
	signal?.throwIfAborted()
	let input = resolve(dir, 'input.md')
	let spec = resolve(dir, 'schema.json')
	let output = resolve(dir, 'final.json')
	writeFileSync(input, prompt, { flag: 'wx' })
	writeFileSync(spec, JSON.stringify(schema, null, 2), { flag: 'wx' })
	writeFileSync(output, '', { flag: 'wx' })
	let fds = []
	try {
		fds.push(openSync(input, 'r'))
		fds.push(openSync(resolve(dir, 'events.jsonl'), 'wx'))
		fds.push(openSync(resolve(dir, 'stderr.log'), 'wx'))
		let args = [
			'-a',
			'never',
			'exec',
			'--ephemeral',
			'--ignore-user-config',
			'--skip-git-repo-check',
			'--sandbox',
			'workspace-write',
			'-c',
			'sandbox_workspace_write.exclude_slash_tmp=true',
			'-c',
			'agents.enabled=false',
			'--disable',
			'apps',
			'--disable',
			'plugins',
			'--disable',
			'memories',
			'-c',
			'skills.include_instructions=false',
			'--json',
			'--output-schema',
			spec,
			'-o',
			output,
			...(model ? ['--model', model] : []),
			...(evidenceDir ? ['--add-dir', evidenceDir] : []),
			'-',
		]
		let exitCode = await codex(args, {
			cwd,
			signal,
			stdin: fds[0],
			stdout: fds[1],
			stderr: fds[2],
		})
		if (exitCode !== 0)
			throw new Error(`Codex exited with ${exitCode ?? 'a signal'} (see ${dir}/stderr.log)`)
	} finally {
		for (let fd of fds) closeSync(fd)
	}
	let text = readFileSync(output, 'utf8')
	if (!text.trim()) throw new Error(`Codex returned an empty final answer in ${output}`)
	let value
	try {
		value = JSON.parse(text)
	} catch (cause) {
		throw new Error(`Invalid JSON in ${output}`, { cause })
	}
	validate(schema, value)
	return value
}

async function localDockerSocket(signal) {
	let socket = process.env.DOCKER_HOST
	if (!socket || process.env.DOCKER_CONTEXT) {
		let { stdout } = await exec(
			'docker',
			['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'],
			{ signal }
		)
		socket = stdout.trim()
	}
	if (!socket.startsWith('unix:///'))
		throw new Error('Checks require a local Docker Engine Unix socket')
	return socket
}

export async function resolveCheckImage(image, signal) {
	let socket = await localDockerSocket(signal)
	let { stdout } = await exec(
		'docker',
		['--host', socket, 'image', 'inspect', '--format', '{{.Id}}', '--', image],
		{ signal }
	)
	let id = stdout.trim()
	if (!/^sha256:[a-f0-9]{64}$/.test(id)) throw Error('Expected one local image ID')
	return id
}

async function dockerCheck({ cwd, command, image, baseline, result, signal, fd }) {
	let socket = await localDockerSocket(signal)
	let config = mkdtempSync(join(tmpdir(), 'engineering-docker-'))
	let client = ['--host', socket, '--config', config]
	let name = 'engineering-check-' + randomUUID()
	let env = { PATH: process.env.PATH, HOME: config }
	let local = { cwd: config, env, timeout: 15_000 }
	try {
		let args = [
			'create',
			'--pull=never',
			'--rm',
			'--name=' + name,
			'--network=none',
			'--cap-drop=ALL',
			'--security-opt=no-new-privileges',
			'--read-only',
			'--tmpfs=/tmp:rw,mode=1777',
			'--no-healthcheck',
			'--init',
			'--user=' + process.getuid() + ':' + process.getgid(),
			'--env=HOME=/tmp',
			'--workdir=/workspace',
			'--entrypoint=/bin/sh',
		]
		for (let [source, target, variable] of [
			[cwd, '/workspace'],
			[baseline, '/baseline', 'ENGINEERING_BASELINE'],
			[result, '/result.json', 'ENGINEERING_RESULT'],
		]) {
			if (!source) continue
			let path = realpathSync(source).replaceAll('"', '""')
			args.push(
				'--mount',
				`type=bind,"source=${path}",target=${target},bind-recursive=disabled` +
					(variable ? ',readonly' : '')
			)
			if (variable) args.push('--env', variable + '=' + target)
		}
		signal?.throwIfAborted()
		// Acquire the container before starting user code so cancellation always has a known owner.
		try {
			await exec('docker', [...client, ...args, '--', image, '-c', command], local)
			signal?.throwIfAborted()
			let child = spawn('docker', [...client, 'start', '--attach', name], {
				cwd: config,
				env,
				signal,
				killSignal: 'SIGKILL',
				stdio: ['ignore', fd, fd],
			})
			return await new Promise((done, fail) => {
				child.once('error', fail)
				child.once('close', done)
			})
		} finally {
			await exec('docker', [...client, 'rm', '--force', name], local)
		}
	} finally {
		await rm(config, { recursive: true, force: true })
	}
}

export async function runCheck({ cwd, dir, command, baseline, result, image, signal }) {
	signal?.throwIfAborted()
	let fd = openSync(resolve(dir, 'check.log'), 'wx')
	try {
		if (image) {
			let exitCode = await dockerCheck({ cwd, command, image, baseline, result, signal, fd })
			return { passed: exitCode === 0, exitCode }
		}
		let variables = { ENGINEERING_BASELINE: baseline, ENGINEERING_RESULT: result }
		let config = []
		for (let [name, path] of Object.entries(variables)) {
			if (path)
				config.push(
					'-c',
					'shell_environment_policy.set.' + name + '=' + JSON.stringify(resolve(path))
				)
		}
		let args = [
			'sandbox',
			'-C',
			resolve(cwd),
			'-P',
			'engineering-check',
			'--include-managed-config',
			'-c',
			'permissions.engineering-check={extends=":workspace",filesystem={":slash_tmp"="read"}}',
			...config,
			'--',
			'/bin/sh',
			'-c',
			command,
		]
		let exitCode = await codex(args, { cwd, signal, stdout: fd, stderr: fd })
		return { passed: exitCode === 0, exitCode }
	} finally {
		closeSync(fd)
	}
}
