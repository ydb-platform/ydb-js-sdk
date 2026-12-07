let string = { type: 'string' }
let integer = { type: 'integer' }
let array = (items) => ({ type: 'array', items })
let object = (properties) => ({
	type: 'object',
	properties,
	required: Object.keys(properties),
	additionalProperties: false,
})

let finding = object({ path: string, line: integer, impact: string, evidence: string })
export let planSchema = object({ impact: string, assignments: array(string) })
export let workerSchema = object({ report: string, findings: array(finding) })
export let decisionSchema = object({
	decision: { type: 'string', enum: ['finish', 'keep', 'continue', 'incomplete'] },
	choice: integer,
	summary: string,
	findings: array(finding),
	next: array(string),
})

export function brief(config, revision, base) {
	let focus = {
		redesign:
			'Reconsider the design. Compare baseline and materially different implementations of the requested behavior.',
		change: 'Deliver the requested feature, migration or fix as a usable change. Preserve supported callers and intermediate states.',
		module: 'Review the requested module, including its callers and owners. Identify reachable defects and worthwhile simplifications.',
		pr: `Review only changes introduced by git diff ${base} ${revision}. Compare behavior with the base and refer to locations on the head. The deliverable is a review. It can conclude with zero findings, requests for changes, or a question for the author. Decide whether to merge only if the caller asks.`,
	}
	return `Task: ${config.task}
Mode: ${config.mode}. Revision: ${revision}.
${focus[config.mode]}
Read the applicable repository instructions. Work locally in this disposable checkout. Keep remote services, source branches and other workers' files unchanged. Do not delegate; the launcher owns parallelism.
Ground each claim in something the affected developer, operator or application can observe. Name the baseline, the outcome that would justify changing it, and the constraint that could rule it out. If a design wins only on an assumed usage distribution, name the assumption and establish whether the actual caller has that workload. Prefer the simplest design that meets the established goal. A new permanent test should distinguish a credible regression that existing coverage misses; use disposable experiments to find the smallest witness.
${config.startPatch ? 'The supplied starting patch is already applied in planner and worker checkouts. Preserve its necessary behavior while addressing the follow-up. Every output patch is relative to the original commit.' : ''}
${config.check ? 'The caller supplied an independent acceptance command. Its recorded output will be available to the verifier.' : 'Design a small independent observation when the task needs one. Qualify effects you cannot measure.'}`
}

export function planningPrompt(context, jobs, change) {
	return `${context}

Identify the most consequential uncertainty from the actual source and public usage. Describe the affected caller, baseline, observable success criterion and a counterexample under "impact". Distinguish the requested deliverable from the benefit the code under review might deliver. Measurements you propose are hypotheses until supported. For a review, an unknown production workload can limit a performance claim while the review itself is complete. The quantity may be latency, work a user must do, or a specific observable behavior. Keep the criteria appropriate to this task.
Return between 1 and ${jobs} concise, self-contained assignments for fresh workers. ${change ? 'Each worker owns a complete competing candidate for the same decision. Compare genuinely different designs where useful. A candidate may argue for leaving the code alone.' : 'Partition investigation by independent questions about this scope. Include a way to challenge suspected defects.'}
Only the plan and the initial task are passed on. Workers share neither your conversation nor each other's work.`
}

export function workerPrompt(context, impact, assignment, change) {
	return `${context}

Impact to establish: ${impact}
Your assignment: ${assignment}
${change ? 'Implement your best candidate in this checkout, starting from the supplied incumbent. Compare the public caller before and after. Keep the final diff directly usable; remove exploratory files. Include checks and relevant comparative measurements. The launcher extracts all tracked and non-ignored changes.' : 'Investigate in this checkout. You can run disposable experiments. Your deliverable is findings, not edits. Check what happens at a public caller. Find evidence that could exonerate the implementation.'}
Return a compact report with commands actually run, observed outputs, code locations, limitations and the decision they support. Each finding needs a repository-relative path, a one-based line, a consequence for a user, and independently checkable evidence. Return an empty findings array if appropriate.`
}

export function decisionPrompt(context, impact, dossiers, change, moreRounds) {
	return `${context}

You are an independent verifier in a fresh checkout of the original revision. Each reportFile contains the full worker answer. Read those answers before adjudicating their findings. A preview is only an index. The reports are claims. Inspect the owning code and try to disprove the decisive claim. Reproduce the observable result yourself where possible. Cite concrete evidence, command and observed result, and disclose unresolved questions. Do not assume a green test measures the requested improvement.
Planner’s proposed impact criterion: ${impact}. Reconcile it with the original request. A useful additional experiment does not become a prerequisite for delivering a review.
Artifacts and compact worker reports:
${JSON.stringify(dossiers, null, 2)}

${change ? 'The numbered alternatives are complete patches against the original revision. You may inspect and apply them in this verifier checkout to compare them with choice 0 (baseline). Select exactly one alternative by number or keep the baseline. A selected change must preserve the required contracts, have a justified user benefit and pass any caller-supplied check. Do not merge alternatives by assertion.' : 'Read the original code and diff, verify each candidate finding and reject duplicates and unsubstantiated suggestions. Report only findings that affect the requested scope. Use choice 0.'}
Use finish when the request is satisfied, keep for a verified no-change decision, or incomplete if the necessary evidence is unavailable. ${moreRounds ? 'Use continue if another concrete experiment or refinement could settle the decision. Supply self-contained next assignments with what was learned and what to change or check. The selected candidate becomes the starting point for the next round.' : 'This is the final allowed round. If the goal is unmet, report incomplete and state what would settle it.'}
Keep the summary to a decision paragraph and the decisive evidence or limitation. Put distinct actionable issues in findings, without repeating their descriptions in the summary. Distinguish your own observations, recorded mechanical checks and missing evidence. Return only current, verified findings.`
}
