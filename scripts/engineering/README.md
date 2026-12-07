# Engineering runs

Give Codex a goal and a Git revision. A planner reads the code and assigns independent questions. Workers have separate conversations and checkouts. A verifier receives their short reports and patch paths, checks the evidence in a fresh checkout, and can send a concrete question into another round. The developer receives a decision, source locations, check results and, for an accepted change, an applicable patch.

Run from the SDK checkout on a POSIX host with Node from its supported matrix, Git and an authenticated Codex CLI. The launcher uses only Node standard libraries. Remote GitHub PR selection also uses an authenticated `gh`.

Each worker has its own Git objects, writable checkout and temporary directory. The launcher uses the local Codex login, disables nested delegation, and excludes personal plugin and memory configuration from worker calls. Host reads follow the Codex sandbox policy. For a blinded trial, keep the evaluator's private inputs out of the model's available environment.

## Start with the outcome

```sh
npm run engineer -- redesign --jobs 3 --rounds 5 \
  'Simplify QueryClient streaming. Which lifecycle decisions could the caller or maintainer stop making? Preserve cancellation, early return and session release.'

npm run engineer -- module 'Review the cost and ownership of buffers in packages/grpc.'

npm run engineer -- pr --pr 662
npm run engineer -- pr --base main --ref my-branch 'Can this change lose an acknowledged message?'

npm run engineer -- change 'Migrate this consumer to the new API. The existing example should still work from an installed package.'
```

Choose `module` for an investigation and `pr` for the diff from the merge base to the pinned head. Both return findings. Choose `redesign` to compare implementations or `change` to deliver a fix, feature or migration. Each implementation worker starts from the same incumbent. The verifier can select a complete candidate, retain the baseline or request another experiment. On continuation, new workers start from the selected patch.
The input is committed code at `--ref` or `HEAD`. Use `--repo /path/to/another/checkout` to change the subject. A GitHub PR number resolves against origin; a PR URL must match a remote of the selected repository. Remote actions are reads.

## Measure the effect

Describe who benefits and what a second observer could check. Select a measure that fits the decision.

| Decision                      | An observation worth comparing                                                                                                                                                |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Add a capability              | Can an external application complete the task from the shipped package and instructions? What did it have to implement before?                                                |
| Simplify a component          | Give a fresh maintainer the same small change on both versions. Check correctness, the places that must agree and the rules they must discover.                               |
| Migrate a caller              | Exercise old and new implementations with the same inputs, including cancellation and an uncertain outcome. Record caller edits and externally visible differences.           |
| Review a PR                   | Can another reader reproduce the reported consequence on the head and distinguish it from the base? Check a clean control and the effort spent dismissing unsupported claims. |
| Test a performance hypothesis | Run the same application workload in alternating order. Record the distribution, units and cases where the change loses.                                                      |

- `--check 'command'` runs a developer-supplied compatibility check on the baseline and on fresh copies of the candidates. PR review checks both base and head. A selected patch must pass it.
- `--impact 'command'` tests the proposed deliverable after independent review. The command runs in the selected checkout. `ENGINEERING_BASELINE` points to a separate original checkout and `ENGINEERING_RESULT` to the proposed decision and findings. Print the observation. Exit 0 means the goal was met. Exit 1 sends the counterexample back for refinement while budget remains. Exit 2 or higher means the measurement could not run, and the workflow returns incomplete. Keep a final held-out case separate if the workers see iterative feedback.
- Without an external impact command the result records an agent assessment. The saved reports distinguish checks the runner executed from experiments described by a model. A demonstrated defect and a working repair are separate decisions.

For example, a packaging check can run the exact setup commands from the original README in an empty consumer directory against each tarball. It can print how many succeeded before and after. Keep this probe outside the candidate's editable checkout or in the check image. A change to the candidate's own tests cannot silently replace the evaluator.

## Run SDK checks with dependencies and loopback

By default, checks run under the Codex OS sandbox. SDK tests that start a local gRPC server need a working loopback listener. The optional Docker backend runs **only the supplied check and impact commands** in a local image, with external networking disabled. The runner records and uses the local image ID throughout the run. Workers do not get a Docker socket. The candidate is mounted at `/workspace`, the read-only baseline at `/baseline` and the proposed decision at `/result.json` when available. A measurement that builds the baseline can copy its inputs into writable scratch space.

Build the check image from the SDK revision whose dependencies you want to test. Its build context includes package manifests and the root lockfile.

```sh
docker build -f scripts/engineering/check.Dockerfile -t ydbjs-engineering-check .

npm run engineer -- redesign --check-image ydbjs-engineering-check \
  --check 'cmp /opt/sdk/package-lock.json package-lock.json && cp -a /opt/sdk/node_modules . && ./node_modules/.bin/vitest run --project uni packages/query/src/stream.test.ts' \
  'Simplify the Query stream lifecycle while preserving observable behavior.'
```

Rebuild the image when the dependency lock changes. The example uses its installed dependencies inside each evaluated checkout. Choose a different check image for dependency migrations. With a Docker VM, keep the run directory on a shared filesystem; the default run directory is under the user's home on macOS.

## Replay a patch without a model

Use `verify` to recheck a candidate from another model, validate a previous run with a corrected measurement, or exercise an independent acceptance command in isolation.

```sh
npm run engineer -- verify --ref ORIGINAL_COMMIT --start-patch /previous/run/result.patch \
  --check-image ydbjs-engineering-check \
  --check 'cmp /opt/sdk/package-lock.json package-lock.json && cp -a /opt/sdk/node_modules . && ./node_modules/.bin/vitest run --project uni packages/query/src/stream.test.ts'
```

The same `--impact` protocol is available. The run writes its own report, comparison with the original commit and a copy of the patch if the checks pass.

## Read, resume or apply a run

The first line from the launcher identifies the run directory. Its default is under `$XDG_STATE_HOME/ydbjs-engineering/runs` or `~/.local/state/ydbjs-engineering/runs`. Set `--out DIR` to use a new directory elsewhere. Open `result.md` for the decision and `result.json` for the pinned revision, findings and mechanical checks. Each invocation records the runner fingerprint, requested model, runtime and budgets in `invocations.jsonl`. Each agent's input, final answer, JSONL events and stderr are kept in its own directory. If a finding relies on a disposable experiment, the worker can retain its standalone script or test patch in its own evidence directory. The report links those files, so another person can replay the claim after the private checkout is released. The pinned source remains available for resumption.

`--jobs` bounds independent assignments per round, `--rounds` sets the total number of rounds, and `--minutes` sets the time budget for this invocation. `--model` selects a Codex model. For an uninterrupted model-backed run the maximum number of model calls is `1 + rounds × (jobs + 1)`. The first call plans and each round can use up to `jobs` workers and one verifier. A run that cannot establish the goal returns `incomplete` (exit 2). A worker or infrastructure failure returns `failed` (exit 1). Interrupting a run preserves completed rounds. Resume in place to retry the interrupted round.

```sh
npm run engineer -- status /path/to/run
npm run engineer -- --resume /path/to/run --rounds 6 --minutes 90
git apply --check /path/to/run/result.patch
```

To refine an existing candidate, start a new `redesign` or `change` run with `--start-patch /previous/run/result.patch` and the same original `--ref`. The planner and workers receive that candidate. The original revision remains the baseline for checks and the new patch.

An accepted change has `result.patch` against the recorded revision. Apply it in the intended checkout after inspecting it. The launcher never pushes, merges or posts a review. For a narrow question, the ordinary SDK review skill or a single `codex review` can be a lower-cost entry point. Use the [acceptance suite](acceptance/README.md) to compare the cost and accuracy of workflows on the same inputs.

## Extend an evaluation

A new question can use an existing mode with a different task and impact command. The [round loop](run.mjs) connects the [Git snapshot](workspace.mjs), [worker and check execution](agent.mjs), [role instructions](prompts.mjs) and [evidence report](report.mjs). Keep the case and its success criterion outside the implementation under evaluation. Record the original commit, the model selection, the input given to the workers and the observation expected from an independent caller. Include a working control when false alarms would create maintenance work. Repeating the same task across models needs a fresh run directory and the same inputs and budgets.

Run `npm run test:engineer` for the deterministic workflow checks used in CI. The model-backed acceptance suite runs separately on demand. Check changed TypeScript tests with the compiler as well as running them with Vitest; the Query package's production tsconfig excludes test files.
