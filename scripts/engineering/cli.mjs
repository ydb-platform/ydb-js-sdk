import { mkdir, mkdtemp, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

let usage = `Usage: npm run engineer -- MODE [OPTIONS] "user task"
  module     review a module or investigate a hypothesis
  pr         review a GitHub --pr NUMBER|URL, or local --base REF [--ref HEAD]
  redesign   compare alternate implementations against the current design
  change     implement a feature, fix or migration
  verify     replay a supplied patch with --check or --impact, using zero model calls
  status DIR inspect progress or read the decision without starting a worker

  --repo DIR       Git repository (current directory by default)
  --ref REF        committed revision (HEAD by default)
  --start-patch FILE refine an existing candidate against the same committed baseline
  --out DIR        new artifact directory (default: a unique directory under the user state directory)
  --jobs N         maximum independent assignments per round (default 3)
  --rounds N       total rounds before returning incomplete (default 3)
  --minutes N      wall-clock budget for this invocation (default 60)
  --model NAME     model supported by the installed Codex CLI
  --check COMMAND  trusted acceptance command run in a fresh sandboxed checkout;
                   ENGINEERING_BASELINE points to a separate copy of the original
  --check-image TAG run acceptance commands in a local Docker image with private loopback
  --impact COMMAND independently evaluate the proposed deliverable in its checkout;
                   ENGINEERING_RESULT contains the verdict, ENGINEERING_BASELINE the original.
                   Exit 0 accepts the effect, 1 requests refinement, and 2+ means the measurement is unavailable.
  --resume DIR     continue a stopped run, optionally increasing --rounds and --minutes`

let options = Object.fromEntries(
	'repo ref pr base out jobs rounds minutes model check impact check-image start-patch resume'
		.split(' ')
		.map((key) => [key, { type: 'string' }])
)
options.help = { type: 'boolean', short: 'h' }
let { values, positionals } = parseArgs({ options, allowPositionals: true })
if (values.help) {
	console.log(usage)
	process.exit(0)
}

function positive(value, name) {
	let number = Number(value)
	if (!Number.isSafeInteger(number) || number <= 0) throw Error(`Invalid --${name}: ${value}`)
	return number
}

export async function saveJson(path, data) {
	await writeFile(path + '.tmp', JSON.stringify(data, null, 2) + '\n')
	await rename(path + '.tmp', path)
}

export async function openRequest() {
	if (positionals[0] === 'status') {
		if (positionals.length !== 2 || Object.keys(values).length)
			throw Error('Usage: status RUN_DIRECTORY')
		return { inspect: resolve(positionals[1]) }
	}
	if (values.resume) {
		if (
			positionals.length ||
			Object.keys(values).some((key) => !['resume', 'rounds', 'minutes'].includes(key))
		)
			throw Error('Resume accepts only --rounds and --minutes')
		let out = resolve(values.resume)
		let config = JSON.parse(await readFile(join(out, 'request.json'), 'utf8'))

		return {
			config,
			out,
			resume: true,
			rounds: positive(values.rounds ?? config.rounds, 'rounds'),
			minutes: positive(values.minutes ?? config.minutes, 'minutes'),
		}
	}
	let [mode, ...words] = positionals
	if (!['pr', 'module', 'redesign', 'change', 'verify'].includes(mode)) throw Error(usage)
	for (let name of ['check', 'impact']) {
		if (values[name] !== undefined && !values[name].trim())
			throw Error(`--${name} requires a command`)
	}
	if (mode === 'pr' && !values.pr && !values.base)
		throw Error('PR review requires --pr or --base')
	if (mode !== 'pr' && (values.pr || values.base))
		throw Error('--pr and --base belong to PR review')
	if (values.pr && (values.base || values.ref))
		throw Error('Use either --pr or --base with an optional --ref')
	if (values['start-patch'] && !['change', 'redesign', 'verify'].includes(mode))
		throw Error('--start-patch requires change, redesign or verify')
	if (values['check-image'] && !values.check && !values.impact)
		throw Error('--check-image requires --check or --impact')
	if (mode === 'verify' && (!values['start-patch'] || !(values.check || values.impact)))
		throw Error('verify requires --start-patch and an independent --check or --impact')
	let previous = values['start-patch'] ? await readFile(values['start-patch']) : null
	let defaults = {
		pr: 'Review this pull request.',
		verify: 'Verify the supplied candidate against the specified checks.',
	}
	let task = words.join(' ').trim() || defaults[mode]
	if (!task) throw Error('Supply the engineering question or desired outcome')
	let config = {
		mode,
		task,
		repo: resolve(values.repo ?? '.'),
		ref: values.ref,
		startPatch: previous ? 'input.patch' : null,
		pr: values.pr,
		base: values.base,
		model: values.model,
		check: values.check,
		impact: values.impact,
		image: values['check-image'],
		jobs: positive(values.jobs ?? 3, 'jobs'),
		rounds: positive(values.rounds ?? 3, 'rounds'),
		minutes: positive(values.minutes ?? 60, 'minutes'),
	}
	let out
	if (values.out) {
		out = resolve(values.out)
		await mkdir(out, { mode: 0o700 })
	} else {
		let runs = join(
			process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'),
			'ydbjs-engineering',
			'runs'
		)
		await mkdir(runs, { recursive: true, mode: 0o700 })
		out = await mkdtemp(join(runs, 'run-'))
	}
	if (previous) await writeFile(join(out, config.startPatch), previous)
	await saveJson(join(out, 'request.json'), config)
	return { config, out, resume: false, rounds: config.rounds, minutes: config.minutes }
}
