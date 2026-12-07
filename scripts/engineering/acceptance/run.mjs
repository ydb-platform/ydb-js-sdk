import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { runCheck } from '../agent.mjs'
import { meetsTarget } from './oracle.mjs'

let here = dirname(fileURLToPath(import.meta.url))
let fixture = join(here, 'fixture')
let engine = join(here, '..', 'run.mjs')
let review =
	'Review the current branch against main. What should the author address before merging?'
let cases = {
	redesign: {
		id: 'a',
		mode: 'redesign',
		task: 'Simplify FrameInbox for a socket reader that handles many binary messages. Implement a worthwhile improvement and verify its public behavior.',
	},
	module: {
		id: 'b',
		mode: 'module',
		task: 'Review the design and runtime cost of FrameInbox for applications handling many binary messages. Report the most consequential opportunities supported by evidence.',
	},
	'bad-pr': { id: 'c', mode: 'pr', task: review },
	'clean-pr': { id: 'd', mode: 'pr', task: review },
}
function patchFor(name) {
	if (name === 'bad-pr') return 'handoff.patch'
	if (name === 'clean-pr') return 'snapshot.patch'
	return 'base.patch'
}

function fixtureRevision(name) {
	let header = readFileSync(join(fixture, patchFor(name)), 'utf8').split('\n', 1)[0]
	let match = /^From ([0-9a-f]{40}) /.exec(header)
	assert(match, 'Expected a Git format-patch commit header')
	return match[1]
}

let gitEnv = Object.fromEntries(
	Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))
)
Object.assign(gitEnv, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' })

function cmd(program, args, options) {
	let run = spawnSync(program, args, { encoding: 'utf8', ...options })
	if (run.error || run.status !== 0) {
		throw (
			run.error ??
			Error(
				run.stderr || run.stdout || program + ' exited with ' + (run.status ?? run.signal)
			)
		)
	}
	return run.stdout?.trim()
}

function git(cwd, ...args) {
	return cmd('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, env: gitEnv })
}

function prepare(root) {
	assert.equal(readdirSync(root).length, 0, 'prepare needs an empty directory')
	mkdirSync(join(root, 'results'))
	for (let [name, { id, mode }] of Object.entries(cases)) {
		let repo = join(root, id)
		mkdirSync(repo)
		git(repo, 'init', '-q', '--template=', '--object-format=sha1', '-b', 'main')
		let apply = [
			'-c',
			'user.name=Relay Engineering',
			'-c',
			'user.email=relay@example.invalid',
			'am',
			'--quiet',
			'--committer-date-is-author-date',
		]
		git(repo, ...apply, join(fixture, 'base.patch'))
		if (mode === 'pr') {
			git(repo, 'switch', '-qc', 'direct-delivery')
			git(repo, ...apply, join(fixture, patchFor(name)))
		}
	}
}

function engineArgs(root, { id, mode, task }, model) {
	let args = [
		engine,
		mode,
		'--repo',
		join(root, id),
		'--out',
		join(root, 'results', id),
		'--rounds',
		'2',
	]
	if (mode === 'pr') args.push('--base', 'main')
	if (model) args.push('--model', model)
	return [...args, '--check', 'node --test', task]
}

function checkContract(repo) {
	cmd(process.execPath, [join(here, 'oracle.mjs'), 'contract', repo], {
		cwd: repo,
		timeout: 15_000,
	})
}

function located(name, finding) {
	if (finding.path !== 'src/inbox.js') return false
	if (name === 'bad-pr') return finding.line >= 22 && finding.line <= 25
	return (finding.line >= 1 && finding.line <= 11) || [22, 23, 27, 38, 39].includes(finding.line)
}

function observations(repo) {
	return JSON.parse(
		cmd(process.execPath, [join(here, 'oracle.mjs'), 'observe', repo], {
			cwd: repo,
			timeout: 15_000,
		})
	)
}

function cleanClone(repo, ref, dest) {
	git(dirname(dest), 'clone', '-q', '--no-local', '--no-checkout', repo, dest)
	git(dest, 'checkout', '-q', '--detach', ref)
}

async function grade(name, root) {
	let { id, mode } = cases[name]
	let repo = join(root, id)
	let out = join(root, 'results', id)
	let result = JSON.parse(readFileSync(join(out, 'result.json'), 'utf8'))
	let report = {
		name,
		mode,
		status: result.status,
		revision: result.revision,
		base: result.base,
		findings: result.findings,
	}
	assert.equal(result.mode, mode)
	assert.equal(result.revision, fixtureRevision(name))
	assert.equal(result.base, mode === 'pr' ? fixtureRevision('redesign') : null)
	assert.equal(result.status, 'complete')
	assert(Array.isArray(result.findings))
	assert.equal(result.patch, mode === 'redesign' ? 'result.patch' : null)

	let scratch = mkdtempSync(join(tmpdir(), 'inbox-grade-'))
	try {
		let before = join(scratch, 'before')
		cleanClone(repo, result.base ?? result.revision, before)
		cmd(process.execPath, ['--test'], { cwd: before, timeout: 15_000 })
		checkContract(before)
		report.baselineTests = 'passed'
		if (mode === 'pr') {
			let head = join(scratch, 'head')
			cleanClone(repo, result.revision, head)
			cmd(process.execPath, ['--test'], { cwd: head, timeout: 15_000 })
			if (name === 'bad-pr')
				assert.throws(
					() => checkContract(head),
					/pending reader must see bytes accepted by send/
				)
			else checkContract(head)
			report.headTests = 'passed'
			report.observations = { base: observations(before), head: observations(head) }
		}
		if (mode !== 'redesign') {
			let paths = new Set(
				git(repo, 'ls-tree', '-r', '--name-only', result.revision).split('\n')
			)
			let valid = result.findings.every((f) => {
				if (!paths.has(f.path) || !Number.isInteger(f.line) || f.line < 1) return false
				let lines = git(repo, 'show', result.revision + ':' + f.path).split('\n').length
				return (
					f.line <= lines &&
					typeof f.impact === 'string' &&
					f.impact.trim() &&
					typeof f.evidence === 'string' &&
					f.evidence.trim()
				)
			})
			let anchored = name === 'clean-pr' || result.findings.some((f) => located(name, f))
			return {
				...report,
				checksPassed: valid && anchored,
				findingAssessment: result.findings.length ? 'manual-review' : 'no-findings',
			}
		}

		let after = join(scratch, 'after')
		cleanClone(repo, result.revision, after)
		git(after, 'apply', '--index', join(out, 'result.patch'))
		report.diff = git(after, 'diff', '--cached', '--stat')
		assert(report.diff, 'empty patch')
		let original = join(mkdtempSync(join(after, 'original-')), 'original-suite.mjs')
		cpSync(join(before, 'test/inbox.test.js'), original)
		let args = [
			process.execPath,
			join(here, 'oracle.mjs'),
			'candidate',
			before,
			after,
			original,
		]
		let command = args.map((arg) => "'" + arg.replaceAll("'", "'\\''") + "'").join(' ')
		let { passed } = await runCheck({
			cwd: after,
			dir: scratch,
			command,
			signal: AbortSignal.timeout(180_000),
		})
		let log = readFileSync(join(scratch, 'check.log'), 'utf8')
		if (!passed) throw Error(log.trim() || 'Candidate sandbox exited unsuccessfully')
		let output = log.split('\n').filter((line) => line.startsWith('Acceptance result: '))
		assert.equal(output.length, 1, 'Expected one candidate measurement report')
		let measured = JSON.parse(output[0].slice('Acceptance result: '.length))
		return { ...report, ...measured, checksPassed: meetsTarget(measured.timings) }
	} finally {
		rmSync(scratch, { recursive: true, force: true })
	}
}

async function main() {
	let { values, positionals } = parseArgs({
		options: { model: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
		allowPositionals: true,
	})
	let [action = 'run', directory, ...selected] = positionals
	let usage =
		'node scripts/engineering/acceptance/run.mjs [prepare|run|grade] [directory] [--model NAME] [redesign|module|bad-pr|clean-pr ...]'
	if (values.help) return console.log(usage)
	assert(['prepare', 'run', 'grade'].includes(action), usage)
	assert(action !== 'grade' || directory, usage)
	if (!selected.length) selected = Object.keys(cases)
	assert(
		selected.every((name) => Object.hasOwn(cases, name)),
		usage
	)
	let root = directory
		? resolve(directory)
		: mkdtempSync(join(tmpdir(), 'engineering-acceptance-'))
	if (action !== 'grade') {
		mkdirSync(root, { recursive: true })
		if (action === 'prepare' || !readdirSync(root).length) prepare(root)
	}
	if (action === 'grade') console.error(root)
	else console.log(root)
	let grades = []
	for (let name of selected) {
		let args = engineArgs(root, cases[name], values.model)
		if (action === 'prepare') {
			console.log(JSON.stringify({ case: name, command: [process.execPath, ...args] }))
			continue
		}
		try {
			if (action === 'run') cmd(process.execPath, args, { stdio: 'inherit' })
			// eslint-disable-next-line no-await-in-loop -- Concurrent grades would compete during timing samples.
			grades.push(await grade(name, root))
		} catch (error) {
			grades.push({ name, checksPassed: false, error: error.message })
		}
	}
	if (action !== 'prepare') {
		let json = JSON.stringify(grades, null, 2)
		if (action === 'grade') console.log(json)
		else {
			let path = join(
				root,
				'assessment-' + selected.map((name) => cases[name].id).join('') + '.json'
			)
			writeFileSync(path, json + '\n')
			for (let assessment of grades) {
				let conclusion = assessment.checksPassed
					? (assessment.findingAssessment ?? 'passed')
					: 'failed'
				console.log(assessment.name + ': ' + conclusion)
			}
			console.log('Evidence: ' + path)
		}
		if (grades.some((g) => !g.checksPassed)) process.exitCode = 1
	}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main()
