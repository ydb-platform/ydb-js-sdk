import { execFile } from 'node:child_process'
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'

import { askAgent, resolveCheckImage, runCheck } from './agent.mjs'
import { openRequest, saveJson } from './cli.mjs'
import {
	brief,
	decisionPrompt,
	decisionSchema,
	planSchema,
	planningPrompt,
	workerPrompt,
	workerSchema,
} from './prompts.mjs'
import {
	evidenceFiles,
	runEnvironment,
	showStatus,
	tail,
	usage as totalUsage,
	writeReport,
} from './report.mjs'
import { makeCheckout, prepareSource } from './workspace.mjs'

let exec = promisify(execFile)

async function runRounds(run) {
	let { out, rounds, signal } = run
	run.briefing = brief(run.config, run.snapshot.revision, run.snapshot.base)
	let checkpoint = join(out, 'checkpoint.json')
	run.state = await readExisting(checkpoint)
	if (run.state === undefined) {
		let initial = await makePlan(run)
		await saveJson(checkpoint, initial)
		run.state = initial
	}

	// Each round starts from the previous verdict's selected patch and assignments.
	/* oxlint-disable no-await-in-loop */
	while (run.state.round < rounds) {
		signal.throwIfAborted()
		let round = run.state.round + 1
		let dir = await mkdtemp(join(out, `round-${round}-`))
		console.log(`Round ${round}/${rounds}, ${run.state.next.length} independent assignment(s)`)
		let candidates = await proposeCandidates(run, dir)
		let verdict = await reviewCandidates(run, dir, candidates, round < rounds)
		let outcome = await assessVerdict(run, dir, candidates, verdict)
		run.state.round = round
		if (outcome.next) {
			let { next, patch, summary, findings } = outcome
			let evidence = join(dir, 'dossiers.json')
			run.state = {
				...run.state,
				next,
				patch,
				prior: [{ round, summary, findings, evidence }],
			}
			await saveJson(checkpoint, run.state)
			if (outcome.status === 'continue' && round < rounds) continue
			outcome.status = 'incomplete'
		}
		return finish(run, outcome)
	}
	/* oxlint-enable no-await-in-loop */
	throw Error('No rounds remaining. Increase --rounds when resuming.')
}

async function makePlan(run) {
	let { out, config, snapshot, seed, briefing, change } = run
	let prep = await mkdtemp(join(out, 'plan-'))
	console.log('Planning the outcome and independent assignments')
	let plan = await withCheckout(run, snapshot.revision, seed, (cwd) =>
		agent(
			run,
			join(prep, 'agent'),
			cwd,
			planningPrompt(briefing, config.jobs, change),
			planSchema
		)
	)
	if (!plan.impact.trim()) throw Error('Planner did not establish an observable outcome')
	let initial = {
		round: 0,
		impact: plan.impact,
		next: assignments(plan.assignments, config.jobs),
		patch: seed,
		prior: [],
		original: await check(
			run,
			join(prep, 'original'),
			snapshot.base ?? snapshot.revision,
			null
		),
	}
	if (snapshot.base) initial.head = await check(run, join(prep, 'head'), snapshot.revision, null)
	return initial
}

async function proposeCandidates(run, dir) {
	let runs = await Promise.allSettled(
		run.state.next.map((assignment, i) => runWorker(run, dir, assignment, i + 1))
	)
	let rejected = runs.find((r) => r.status === 'rejected')
	if (rejected) throw rejected.reason
	return runs.map((r) => r.value)
}

async function runWorker(run, dir, assignment, id) {
	let { snapshot, state, briefing, change, signal } = run
	let workerDir = join(dir, 'worker-' + id)
	let entry = await withCheckout(run, snapshot.revision, state.patch, async (work) => {
		let answer = await agent(
			run,
			workerDir,
			work,
			workerPrompt(briefing, state.impact, assignment, change),
			workerSchema
		)
		if (!answer.report.trim()) throw Error('Worker returned an empty report')
		let patch = change ? await capturePatch(work, snapshot.revision, workerDir, signal) : null
		return {
			id,
			assignment,
			patch,
			reportFile: join(workerDir, 'final.json'),
			evidenceDir: join(workerDir, 'evidence'),
			preview: answer.report.slice(0, 1800),
			findingCount: answer.findings.length,
		}
	})
	entry.check = entry.patch
		? await check(run, join(workerDir, 'acceptance'), snapshot.revision, entry.patch)
		: null
	return entry
}

async function reviewCandidates(run, dir, candidates, moreRounds) {
	let { state, snapshot, briefing, change } = run
	let dossiers = {
		original: state.original,
		head: state.head,
		earlier: state.prior,
		candidates,
	}
	await saveJson(join(dir, 'dossiers.json'), dossiers)
	return withCheckout(run, snapshot.revision, null, (verifier) =>
		agent(
			run,
			join(dir, 'verifier'),
			verifier,
			decisionPrompt(briefing, state.impact, dossiers, change, moreRounds),
			decisionSchema
		)
	)
}

async function assessVerdict(run, dir, candidates, verdict) {
	if (verdict.choice < 0 || verdict.choice > (run.change ? candidates.length : 0))
		throw Error('Verifier selected an unknown candidate')
	let chosen = candidates[verdict.choice - 1]
	run.selectedCheck = chosen?.check ?? null
	if (!verdict.summary.trim()) throw Error('Verifier returned an empty summary')
	if (!run.change && verdict.decision === 'keep') verdict.decision = 'finish'

	let problem = await verdictProblem(run, verdict, chosen)
	let patch = chosen?.patch ?? null
	let observation = null
	let { decision, findings, summary } = verdict
	if (!problem && (decision === 'finish' || decision === 'keep')) {
		observation = await measureImpact(run, dir, patch, {
			decision,
			criterion: run.state.impact,
			summary,
			findings,
		})
		if (!observation || observation.passed)
			return {
				status: decision === 'keep' ? 'unchanged' : 'complete',
				summary,
				findings,
				patch,
				observation,
			}
		if (observation.exitCode === 1)
			problem = 'Impact criterion unmet (exit 1). ' + observation.output
		else {
			decision = 'incomplete'
			problem = `The impact command could not evaluate this proposal (exit ${observation.exitCode}). ${observation.output}`
		}
	}
	if (problem) summary = problem + '\n\n' + summary
	let next = verdict.next.length
		? verdict.next.map((task) => (problem ? task + '\nObserved check: ' + problem : task))
		: [
				`Resolve the remaining uncertainty and verify the outcome. Previous decision: ${summary}`,
			]
	return {
		status: decision === 'incomplete' ? 'incomplete' : 'continue',
		summary,
		findings,
		patch,
		observation,
		next: assignments(next, run.config.jobs),
	}
}

async function verdictProblem(run, verdict, chosen) {
	let { snapshot, state } = run
	if (run.change) {
		if (verdict.decision === 'finish') {
			if (!chosen?.patch) return 'The selected change has no patch.'
			if (chosen.check && !chosen.check.passed) {
				let { exitCode, output, log } = chosen.check
				return `Candidate check exited with ${exitCode}: ${output} (see ${log})`
			}
		}
		if (
			verdict.decision === 'keep' &&
			(verdict.choice !== 0 || state.original?.passed === false)
		)
			return 'The baseline does not qualify as an accepted no-change decision.'
		return
	}
	let locations = await Promise.all(
		verdict.findings.map((f) =>
			groundedFinding(snapshot.source, snapshot.revision, f, run.signal)
		)
	)
	if (locations.includes(false)) {
		verdict.findings = verdict.findings.filter((_, i) => locations[i])
		return 'A finding lacked an impact, evidence or a valid location in the pinned head. Recheck the recorded locations.'
	}
	if (
		run.config.mode === 'pr' &&
		state.original?.passed &&
		state.head?.passed === false &&
		!verdict.findings.length &&
		verdict.decision === 'finish'
	) {
		return `The caller check passed on the base and failed on the PR head. Resolve the discrepancy before reporting a clean review. ${state.head.output}`
	}
}

async function verifyPatch(run) {
	let { out, config, snapshot, seed } = run
	let dir = await mkdtemp(join(out, 'verification-'))
	let original = await check(run, join(dir, 'baseline'), snapshot.revision, null)
	run.state = { round: 0, impact: config.task, original }
	run.selectedCheck = await check(run, join(dir, 'candidate'), snapshot.revision, seed)
	let observation =
		run.selectedCheck?.passed === false
			? null
			: await measureImpact(run, dir, seed, { summary: config.task, findings: [] })
	let complete = run.selectedCheck?.passed !== false && observation?.passed !== false
	return finish(run, {
		status: complete ? 'complete' : 'incomplete',
		patch: seed,
		observation,
		summary: complete
			? 'The supplied patch passed the requested independent checks.'
			: 'The requested checks did not establish the outcome. Inspect the recorded output.',
	})
}

async function measureImpact(run, dir, patch, decision) {
	if (!run.config.impact) return null
	let proposal = join(dir, 'proposal.json')
	await saveJson(proposal, {
		mode: run.config.mode,
		revision: run.snapshot.revision,
		base: run.snapshot.base,
		...decision,
		patch: patch ?? null,
	})
	return check(
		run,
		join(dir, 'impact'),
		run.snapshot.revision,
		patch,
		run.config.impact,
		proposal
	)
}

async function check(run, dir, revision, patch, command = run.config.check, proposal) {
	let { snapshot, signal } = run
	if (!command) return null
	signal.throwIfAborted()
	await mkdir(dir)
	return withCheckout(run, snapshot.base ?? snapshot.revision, null, (baseline) =>
		withCheckout(run, revision, patch, async (cwd) => {
			let result = await runCheck({
				cwd,
				dir,
				baseline,
				command,
				result: proposal,
				image: snapshot.checkImage,
				signal,
			})
			let log = join(dir, 'check.log')
			return { ...result, log, output: await tail(log) }
		})
	)
}

async function finish(run, { status, summary, findings = [], patch, observation = null }) {
	let { config, snapshot, state, selectedCheck, out, signal } = run
	let result = {
		mode: config.mode,
		status,
		revision: snapshot?.revision ?? null,
		base: snapshot?.base ?? null,
		summary,
		findings,
		patch: null,
		checkImage: snapshot?.checkImage ?? null,
		rounds: state?.round ?? 0,
		impact: {
			criterion: state?.impact ?? null,
			basis: observation
				? 'external-command'
				: config.mode === 'verify'
					? 'compatibility-check'
					: state
						? 'agent-assessment'
						: 'unassessed',
			observation,
		},
		checks: {
			baseline: state?.original ?? null,
			head: state?.head ?? null,
			candidate: selectedCheck,
			impact: observation,
		},
		usage: await totalUsage(out),
		environment: run.environment ?? null,
		evidence: await evidenceFiles(out),
	}
	if (patch && status === 'complete') {
		await git(snapshot.source, ['apply', '--check', '--index', '--', patch], signal)
		await writeFile(join(out, 'result.patch'), await readFile(patch))
		result.patch = 'result.patch'
	}
	await writeReport(out, result, snapshot?.source)
	await saveJson(join(out, 'result.json'), result)
	console.log(`${status}: ${join(out, 'result.md')}`)
	console.log(summary.split('\n')[0].slice(0, 500))
	process.exitCode = status === 'failed' ? 1 : status === 'incomplete' ? 2 : 0
}

async function openSnapshot(run) {
	let { config, out, signal } = run
	let path = join(out, 'snapshot.json')
	run.snapshot = await readExisting(path)
	if (run.snapshot === undefined) {
		let pinned = await prepareSource({
			...config,
			dir: join(await mkdtemp(join(out, 'snapshot-')), 'source'),
			signal,
		})
		await saveJson(path, pinned)
		run.snapshot = pinned
	}
	if (config.image && !run.snapshot.checkImage) {
		run.snapshot.checkImage = await resolveCheckImage(config.image, signal)
		await saveJson(path, run.snapshot)
	}
}

async function alreadyFinished(out, rounds) {
	let done = await readExisting(join(out, 'result.json'))
	if (done?.status === 'incomplete' && done.rounds >= rounds) {
		console.log('Increase --rounds to continue this incomplete run.')
		process.exitCode = 2
		return true
	}
	if (done?.status === 'complete' || done?.status === 'unchanged') {
		console.log(`Already ${done.status}: ${join(out, 'result.md')}`)
		return true
	}
}

async function agent({ config, signal }, dir, cwd, prompt, schema) {
	signal.throwIfAborted()
	await mkdir(dir)
	let evidenceDir
	if (schema !== planSchema) {
		evidenceDir = join(dir, 'evidence')
		await mkdir(evidenceDir)
		prompt += `

Your checkout is discarded. If a decisive observation uses a disposable probe, keep the smallest runnable script or test patch in ${evidenceDir} and state the exact replay command from a clean checkout. Use existing committed tests when sufficient. Keep probes separate from product changes. Save only the files needed to reproduce the conclusion.`
	}
	return askAgent({
		cwd,
		dir,
		prompt,
		schema,
		model: config.model,
		signal,
		evidenceDir,
	})
}

async function withCheckout({ snapshot, scratch, signal }, revision, patch, use) {
	let dir = await mkdtemp(join(scratch, 'checkout-'))
	try {
		let cwd = await makeCheckout({
			source: snapshot.source,
			revision,
			dir: join(dir, 'repo'),
			signal,
		})
		if (patch) await git(cwd, ['apply', '--index', '--', patch], signal)
		return await use(cwd)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
}

async function capturePatch(cwd, revision, dir, signal) {
	await git(cwd, ['add', '-A', '--', '.'], signal)
	let diff = await git(
		cwd,
		[
			'diff',
			'--cached',
			'--binary',
			'--src-prefix=a/',
			'--dst-prefix=b/',
			'--no-color',
			'--no-ext-diff',
			'--no-textconv',
			revision,
			'--',
		],
		signal
	)
	if (!diff.length) return null
	let patch = join(dir, 'candidate.patch')
	await writeFile(patch, diff)
	return patch
}

async function groundedFinding(source, revision, finding, signal) {
	if (
		!finding.path.trim() ||
		isAbsolute(finding.path) ||
		finding.path.split('/').includes('..') ||
		finding.line < 1 ||
		!finding.impact.trim() ||
		!finding.evidence.trim()
	)
		return false
	try {
		let blob = await git(source, ['cat-file', 'blob', revision + ':' + finding.path], signal)
		let lines = blob.toString().split('\n')
		if (lines.at(-1) === '') lines.pop()
		return finding.line <= lines.length
	} catch (error) {
		signal.throwIfAborted()
		if (error.code === 128) return false
		throw error
	}
}

async function git(cwd, args, signal) {
	let env = Object.fromEntries(
		Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))
	)
	return (
		await exec('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
			cwd,
			env,
			signal,
			encoding: 'buffer',
			maxBuffer: 64 * 1024 * 1024,
		})
	).stdout
}

function assignments(list, jobs) {
	if (!list.length || list.length > jobs || list.some((s) => !s.trim())) {
		throw Error(`Expected 1 to ${jobs} nonempty worker assignments`)
	}
	return list
}

async function readExisting(path) {
	try {
		return JSON.parse(await readFile(path, 'utf8'))
	} catch (error) {
		if (error.code !== 'ENOENT') throw error
	}
}

async function main() {
	let request = await openRequest()
	if (request.inspect) return showStatus(request.inspect)
	let { out, config, resume, rounds, minutes } = request
	console.log(`Run directory: ${out}`)
	let lock = join(out, 'active')
	await writeFile(lock, String(process.pid), { flag: 'wx' }).catch((error) => {
		if (error.code === 'EEXIST')
			throw Error(`Run is locked. Inspect the PID in ${lock} before removing a stale lock.`)
		throw error
	})
	let ctrl = new AbortController()
	let cancel = () => ctrl.abort(Error('Run interrupted'))
	let stopSignals = ['SIGINT', 'SIGTERM', 'SIGHUP']
	for (let name of stopSignals) process.once(name, cancel)
	let deadline = setTimeout(
		() => ctrl.abort(Error('Time budget exhausted')),
		Math.min(minutes * 60_000, 2_147_483_647)
	)
	let run = {
		config,
		out,
		rounds,
		signal: ctrl.signal,
		change: config.mode === 'redesign' || config.mode === 'change',
		selectedCheck: null,
	}
	try {
		if (resume && (await alreadyFinished(out, rounds))) return
		run.environment = await runEnvironment(config)
		await appendFile(
			join(out, 'invocations.jsonl'),
			JSON.stringify({
				startedAt: new Date().toISOString(),
				rounds,
				minutes,
				...run.environment,
			}) + '\n'
		)
		await openSnapshot(run)
		run.scratch = await mkdtemp(join(config.image ? out : tmpdir(), 'engineering-workers-'))
		run.seed = config.startPatch ? join(out, config.startPatch) : null
		if (config.mode === 'verify') await verifyPatch(run)
		else await runRounds(run)
	} catch (error) {
		await finish(run, {
			status: ctrl.signal.aborted ? 'incomplete' : 'failed',
			summary: String(ctrl.signal.reason?.message ?? error.message),
		})
	} finally {
		clearTimeout(deadline)
		for (let name of stopSignals) process.off(name, cancel)
		try {
			if (run.scratch) await rm(run.scratch, { recursive: true, force: true })
		} finally {
			await rm(lock, { force: true })
		}
	}
}

await main().catch((error) => {
	console.error(error.message)
	process.exitCode = 1
})
