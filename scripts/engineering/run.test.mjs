import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

let runner = fileURLToPath(new URL('./run.mjs', import.meta.url))
let codex = `#!/usr/bin/env node
let { readFileSync, writeFileSync } = process.getBuiltinModule('fs')
let { spawnSync } = process.getBuiltinModule('child_process')
let args = process.argv.slice(2)
if (args.includes('sandbox')) {
	let env = { ...process.env }
	let prefix = 'shell_environment_policy.set.'
	for (let arg of args.filter(arg => arg.startsWith(prefix))) {
		let equal = arg.indexOf('=')
		env[arg.slice(prefix.length, equal)] = JSON.parse(arg.slice(equal + 1))
	}
	let [command, ...argv] = args.slice(args.indexOf('--') + 1)
	process.exit(spawnSync(command, argv, { stdio: 'inherit', env }).status ?? 1)
}
let flags = JSON.parse(readFileSync(args[args.indexOf('--output-schema') + 1])).properties
let scenario = process.env.ENGINEERING_TEST_SCENARIO
let response
if (flags.assignments) {
	response = { impact: 'Read fixed from value', assignments: ['Check value'] }
} else if (flags.decision) {
	response = { decision: 'finish', choice: scenario === 'change' ? 1 : 0, summary: 'Finished', findings: [], next: [] }
	if (scenario === 'bad-location') response.findings.push({path:'missing',line:9,impact:'a reader gets the wrong value',evidence:'not present on this revision'})
} else if (scenario === 'invalid') {
	response = { findings: [] }
} else {
	if (scenario === 'change') {
		let prior = readFileSync('value', 'utf8').trim()
		writeFileSync('value', prior === 'candidate' ? 'fixed\\n' : 'candidate\\n')
	}
	if (scenario === 'clean') {
		let dir = args[args.indexOf('--add-dir') + 1]
		writeFileSync(dir+'/replay.txt','Run the existing check on the pinned revision.')
	}
	response = { report: 'Checked value', findings: [] }
}
writeFileSync(args[args.indexOf('-o') + 1], JSON.stringify(response))
`

function fixture(t) {
	let root = mkdtempSync(join(tmpdir(), 'engineering-run-'))
	t.after(() => rmSync(root, { force: true, recursive: true }))
	let repo = join(root, 'repo')
	let out = join(root, 'out')
	mkdirSync(repo)
	writeFileSync(join(root, 'codex'), codex, { mode: 0o755 })
	let env = Object.fromEntries(
		Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))
	)
	env.PATH = root + delimiter + env.PATH
	env.GIT_CONFIG_GLOBAL = '/dev/null'
	function git(...args) {
		return execFileSync(
			'git',
			[
				'-c',
				'user.name=Test',
				'-c',
				'user.email=test@example.com',
				'-c',
				'core.hooksPath=/dev/null',
				...args,
			],
			{ cwd: repo, env, encoding: 'utf8' }
		).trim()
	}
	git('init', '-q', '--template=', '-b', 'main')
	writeFileSync(join(repo, 'value'), 'baseline\n')
	git('add', 'value')
	git('commit', '-qm', 'baseline')
	return {
		repo,
		out,
		git,
		run(scenario, ...args) {
			let p = spawnSync(process.execPath, [runner, ...args], {
				cwd: repo,
				encoding: 'utf8',
				env: { ...env, ENGINEERING_TEST_SCENARIO: scenario },
				timeout: 30_000,
			})
			if (p.error) throw p.error
			return { code: p.status, log: p.stdout + p.stderr }
		},
		result() {
			return JSON.parse(readFileSync(join(out, 'result.json'), 'utf8'))
		},
	}
}

for (let gate of ['check', 'impact']) {
	test(`a failed --${gate} overrides finish and resume checks the revised patch`, (t) => {
		let { repo, out, git, run, result } = fixture(t)
		let head = git('rev-parse', 'HEAD')
		writeFileSync(join(repo, 'untracked'), 'user work\n')
		let status = git('status', '--porcelain')
		let args =
			gate === 'check'
				? ['--check', 'grep -qx fixed value']
				: [
						'--check',
						'true',
						'--impact',
						[
							'set -e',
							'test -s "$ENGINEERING_RESULT"',
							'grep -qx baseline "$ENGINEERING_BASELINE/value"',
							'echo "Observed $(cat value)"',
							'grep -qx fixed value',
						].join('\n'),
					]
		let first = run('change', 'change', '--out', out, '--rounds', '1', ...args, 'Write fixed')
		assert.equal(first.code, 2, first.log)
		let incomplete = result()
		assert.equal(incomplete.status, 'incomplete')
		assert.equal(incomplete.patch, null)
		assert.equal(existsSync(join(out, 'result.patch')), false)
		if (gate === 'impact') {
			assert.equal(incomplete.impact.observation.exitCode, 1)
			assert.match(incomplete.summary, /Observed candidate/)
		}
		let exhausted = run('change', '--resume', out)
		assert.equal(exhausted.code, 2, exhausted.log)
		assert.deepEqual(result(), incomplete)
		let second = run('change', '--resume', out, '--rounds', '2')
		assert.equal(second.code, 0, second.log)
		let accepted = result()
		assert.equal(accepted.status, 'complete')
		assert.equal(accepted.rounds, 2)
		assert.equal(accepted.revision, head)
		if (gate === 'impact') assert.equal(accepted.impact.observation.exitCode, 0)
		let patch = join(out, accepted.patch)
		git('apply', '--check', '--', patch)
		assert.match(readFileSync(patch, 'utf8'), /^\+fixed$/m)
		assert.equal(readFileSync(join(repo, 'value'), 'utf8'), 'baseline\n')
		assert.equal(readFileSync(join(repo, 'untracked'), 'utf8'), 'user work\n')
		assert.equal(git('rev-parse', 'HEAD'), head)
		assert.equal(git('status', '--porcelain'), status)
	})
}

for (let scenario of ['clean', 'invalid']) {
	test(`PR review handles a worker whose response is ${scenario}`, (t) => {
		let { repo, out, git, run, result } = fixture(t)
		let base = git('rev-parse', 'HEAD')
		writeFileSync(join(repo, 'note'), 'documentation\n')
		git('add', 'note')
		git('commit', '-qm', 'add note')
		let head = git('rev-parse', 'HEAD')
		let pr = run(scenario, 'pr', '--out', out, '--base', base)
		let report = result()
		assert.equal(pr.code, scenario === 'clean' ? 0 : 1, pr.log)
		assert.equal(report.status, scenario === 'clean' ? 'complete' : 'failed')
		assert.equal(report.revision, head)
		assert.equal(report.base, base)
		assert.equal(report.patch, null)
		if (scenario === 'clean') {
			assert.deepEqual(report.findings, [])
			assert.equal(report.evidence.length, 1)
			assert.match(readFileSync(join(out, report.evidence[0]), 'utf8'), /pinned revision/)
		} else assert.match(report.summary, /report/)
	})
}

test('a follow-up starts from the supplied patch and returns a patch against the original revision', (t) => {
	let { repo, out, git, run, result } = fixture(t)
	let file = join(repo, 'value')
	writeFileSync(file, 'candidate\n')
	let seed = join(repo, 'seed.patch')
	writeFileSync(seed, git('diff', '--', 'value') + '\n')
	writeFileSync(file, 'baseline\n')
	let output = run(
		'change',
		'change',
		'--start-patch',
		seed,
		'--check',
		'grep -qx fixed value',
		'--out',
		out,
		'Refine the candidate'
	)
	assert.equal(output.code, 0, output.log)
	assert.match(readFileSync(join(out, result().patch), 'utf8'), /^[-]baseline\n[+]fixed$/m)
	assert.equal(readFileSync(file, 'utf8'), 'baseline\n')
})

test('a clean verdict cannot hide a new failure on the head', (t) => {
	let { repo, out, git, run, result } = fixture(t)
	let base = git('rev-parse', 'HEAD')
	writeFileSync(join(repo, 'value'), 'broken\n')
	git('commit', '-qam', 'change value')
	let output = run(
		'clean',
		'pr',
		'--out',
		out,
		'--base',
		base,
		'--rounds',
		'1',
		'--check',
		'grep -qx baseline value'
	)
	assert.equal(output.code, 2, output.log)
	assert.equal(result().checks.baseline.exitCode, 0)
	assert.equal(result().checks.head.exitCode, 1)
})

test('an unverifiable source location stays out of confirmed findings', (t) => {
	let { out, run, result } = fixture(t)
	let output = run('bad-location', 'module', '--out', out, '--rounds', '1', 'Review the reader')
	assert.equal(output.code, 2, output.log)
	assert.deepEqual(result().findings, [])
})

test('verification replays an external patch and records the outcome without model calls', (t) => {
	let { repo, out, git, run, result } = fixture(t)
	let file = join(repo, 'value')
	writeFileSync(file, 'fixed\n')
	let seed = join(repo, 'external.patch')
	writeFileSync(seed, git('diff', '--', 'value') + '\n')
	writeFileSync(file, 'baseline\n')
	let output = run(
		'invalid',
		'verify',
		'--start-patch',
		seed,
		'--out',
		out,
		'--impact',
		'grep -qx baseline "$ENGINEERING_BASELINE/value" && grep -qx fixed value'
	)
	assert.equal(output.code, 0, output.log)
	assert.equal(result().usage.calls, 0)
	assert.equal(result().impact.observation.exitCode, 0)
	assert.equal(readFileSync(join(out, result().patch), 'utf8'), readFileSync(seed, 'utf8'))
})
test('an unavailable impact measurement cannot send workers into extra rounds', (t) => {
	let { out, run, result } = fixture(t)
	let output = run(
		'change',
		'change',
		'--out',
		out,
		'--rounds',
		'3',
		'--impact',
		'echo missing-fixture; exit 2',
		'Change value'
	)
	assert.equal(output.code, 2, output.log)
	assert.equal(result().rounds, 1)
	assert.match(result().summary, /could not evaluate.*2.*missing-fixture/s)
})
