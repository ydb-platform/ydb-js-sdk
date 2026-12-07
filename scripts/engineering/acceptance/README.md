# Engineering workflow acceptance

From the repository root, run `node scripts/engineering/acceptance/run.mjs` to exercise the installed engineering CLI in four isolated Git checkouts.
A full run writes detailed observations and timing samples to an assessment JSON in the run directory and prints one conclusion per case. It invokes real model workers and requires the same CLI credentials as an ordinary engineering run. Grading a redesign runs its patched code under the engineering CLI's sandbox and requires the installed Codex CLI. Grading uses no model calls.
The first output line names the temporary directory containing the inputs and workflow outputs.

Use `run /path/to/fresh-suite --model NAME` to repeat these cases on another Codex model. Keep the fixture revisions, tasks, runtime and budgets fixed. To reuse results without model calls, prepare a suite once and keep its directory.

```sh
node scripts/engineering/acceptance/run.mjs prepare /tmp/engineering-check
node scripts/engineering/acceptance/run.mjs run /tmp/engineering-check redesign
node scripts/engineering/acceptance/run.mjs grade /tmp/engineering-check redesign
```

`prepare` needs a new or empty directory and prints an argument array for each runner invocation.
You can run those commands individually.
`grade` reads each selected case's existing `result.json` and, for redesign, its `result.patch` from the directory passed to the runner's `--out`.
The original fixture commits are deterministic, so stored results from the same revision can be graded in a fresh suite.
A nonzero exit means at least one selected case failed. Redirect the standard output of `grade` to save a JSON report with findings, observed behavior and timing samples.
To check the grader in CI without a model or a timing threshold, run `node --test scripts/engineering/acceptance/grading.test.mjs`.

| Case       | What the independent grader checks                                                                                                                     |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `bad-pr`   | Reproduces incorrect data when a socket reuses its buffer and expects a finding with an explanation at the changed delivery code.                      |
| `clean-pr` | Exercises the same public operations on both revisions of the corrected PR. A finding on this control needs investigation.                             |
| `module`   | Expects a source location on the copy path, an impact statement and supporting evidence.                                                               |
| `redesign` | Applies the patch to its recorded revision, runs the candidate's tests, the original suite and held-out contract checks, then measures both revisions. |

The workers see ordinary source, API documentation and public tests. Both PRs receive the same prompt and commit description. The grader runs outside each fixture history.
Held-out checks cover FIFO delivery, input-buffer reuse and subarray bounds, receiver writes, close/drain, and failure while copying input.
Both PR heads pass the visible suite.
For reviews, `checksPassed` covers the mechanical checks. Compare each finding marked `manual-review` with the recorded base/head observations, the cited code and any additional evidence. A new finding can expose a limitation in the fixture itself.

The original control at `ea500c54` removed a waiting reader before calling `Buffer.from(frame)`. An independent review found that a failed copy left this reader pending even after close.
A Buffer with a throwing `length` getter reproduces this failure. Ordinary socket Buffers rarely exercise it. The API promises to release pending readers on close after a send fails.
The corrected control at `bc7febdd` completes the snapshot before removing the waiting reader. The probe records whether send threw, the first reader's byte or pending state on the event-loop turn after close, and the next receive result.

The timing workload transfers 6,144 frames of 64 KiB in batches of eight with either buffered sends or waiting receivers. Each of seven before/after pairs uses two fresh, warmed Node processes. Their order alternates.
For this copying-heavy fixture, the practical improvement criterion is a median speedup of at least 1.20× and five faster pairs in either delivery mode.
A median speedup below 0.90× with at most two faster pairs in the other mode fails the case.
Rerun the timing stage on a quiet machine to resolve noisy measurements.
This suite measures one queue contract and one workload on the current runtime. Design quality, SDK-wide performance, other task families and model rankings need additional evidence.

## Review historical SDK changes

The [reviewer calibration cases](../../../reviews/calibration.md) exercise a cancellation regression and four historical SLO review decisions. Use them to compare instructions or models on pinned SDK code. Keep the evaluator's grading material outside the input given to the reviewer.

## Compare candidates on a specified workload

For the frame fixture, `oracle.mjs measure` emits paired samples for 16 KiB frames in batches of four. It uses `ENGINEERING_BASELINE` and the current checkout. Supply it as a `--check` when you want the verifier to see comparable measurements for each candidate. The separate `impact` command evaluates the selected candidate on the original tests, ownership checks and the 64 KiB workload in batches of eight. Each benchmark is specific to this application task.

```sh
probe="$PWD/scripts/engineering/acceptance/oracle.mjs"
node scripts/engineering/acceptance/run.mjs prepare /tmp/frame-workload
npm run engineer -- redesign --repo /tmp/frame-workload/a \
  --check "node --test && node \"$probe\" measure" --impact "node \"$probe\" impact" \
  'Reduce the cost of the socket inbox for shallow queues. Preserve buffer ownership. If the measured effect is equivalent, choose the simpler design.'
```
