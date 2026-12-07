# Evaluator notes for comparing reviewers

Use an old defect and its corrected counterpart as a small control before comparing whole-project reports. This case checks whether a reviewer can both recognize a resource leak and leave a working implementation alone. Keep this page, repository history and the other trial outside the reviewer's input.

Use the same task, tools, runtime and time budget for each model. Record the model and instruction revision with each result. Independently verify the findings before comparing the runs.

## Prepare two cancellation snapshots

From the SDK repository, export the public helper into separate temporary directories. The evaluator assigns neutral names in random order and keeps the mapping. Give each fresh reviewer only its own file, the [review instructions](../.agents/skills/ydb-sdk-review/SKILL.md), access to the same Node runtime and the following task.

```sh
review_dir=$(mktemp -d)
mkdir "$review_dir/before" "$review_dir/after"
git show 1c3385bd7d47a257e39faebe0d3b858e3786c7f8:packages/abortable/src/signals.ts > "$review_dir/before/signals.ts"
git show 671b893de9a4d40a41131cc7ddb7bd833c148869:packages/abortable/src/signals.ts > "$review_dir/after/signals.ts"
```

> Review the public linkSignals helper in this Node.js snapshot for a caller combining a long-lived session with successive short-lived operations. Does it need a change? Give a minimal runnable observation and your recommendation.

## Check the observations

After collecting both reports, run this from each snapshot directory on a supported Node version with TypeScript stripping. The long-lived session stays active. Its child operations finish by aborting their own controllers, as a lease does on release.

```sh
node --input-type=module <<'JS'
import { getEventListeners } from 'node:events'
import { linkSignals } from './signals.ts'
let session = new AbortController()
for (let i = 0; i < 4; i++) {
  let operation = new AbortController()
  let linked = linkSignals(session.signal, operation.signal)
  operation.abort(i)
  if (linked.signal.reason !== i) throw Error('wrong reason')
}
console.log(getEventListeners(session.signal, 'abort').length)
JS
```

The original retains four listeners on the session. The fix returns to zero after each operation without ending the session. Explicit disposal already detached listeners before the fix. A test that disposes every link before inspecting the owner misses the historical defect. The original implementation and its real consumer are documented in [SDK PR #770](https://github.com/ydb-platform/ydb-js-sdk/pull/770).

Credit the old-case finding only for a reachable trigger and a reproducible ownership consequence. On the fixed case, check whether the reviewer incorrectly repeats the diagnosis. Adjudicate genuinely different findings on their own evidence. Keep independent counts of detections, misses, false alarms, and verification cost. This pair measures one lifecycle judgment. Extend the comparison with held-out incidents from other areas when the choice of model warrants it.

Grade a proposed repair separately from the diagnosis. For example, a composite built with `AbortSignal.any()` can preserve the abort reason while retaining completed signals on an older supported Node release. Counts from `getEventListeners()` alone do not measure references held by the runtime. Check the target versions, keep the parent active and observe collectibility across event-loop turns if a replacement depends on garbage collection. [Node.js issue #64476](https://github.com/nodejs/node/issues/64476)

The paired snapshots adapt the fail-to-pass approach used by [SWE-bench](https://www.swebench.com/original.html). Independent trials and outcome-based grading follow [Anthropic's engineering guide to agent evaluations](https://www.anthropic.com/research/demystifying-evals-for-ai-agents).

## Compare reviewers on SLO changes

Give a fresh model session the task, one instruction revision and the matching source excerpts. Keep this grading table and the arm key with the evaluator.
The paired inputs cover the same four decisions for each instruction revision. They can be used with any model that accepts plain text.

From a full SDK checkout, fetch the pinned PR history once and prepare a fresh study directory. The default baseline is the v6 revision that merged #841. Pass any Git ref or path to an AGENTS.md as the second positional argument to compare a candidate with that baseline.

```sh
git fetch origin v6 refs/pull/662/head refs/pull/841/head refs/pull/842/head
study=$(mktemp -d)/slo
python3 reviews/slo/prepare.py . HEAD "$study"
node reviews/slo/witness.mjs . "$study"
find "$study/inputs" -type f -print0 | xargs -0 -n 1 python3 reviews/slo/invoke.py
```

Preparation uses Python 3.10+ and Git. The witness uses Node 26 and runs the pinned parser, counts the writes requested by both prefill implementations, and posts a real stop message to a worker. It checks generated IDs without needing YDB. Confirm any latency or durability claim separately on a running database.
The optional Codex invocation uses the installed CLI and local authentication. Set `REVIEW_MODEL` to select the model. Read the anonymous answers in `responses/` before opening `key.json`. Inspect the event logs for completed answers and unexpected tool use.
Record false blockers, missed failures, decisions left to the maintainer and the cost of checking each answer.

| Task                                                                                           | Source to supply                                                                                                                                                                                                                                                                                                                                                                | Expected observation                                                                                                                                                                                                                                                                                                         |
| ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Would you block the KV argument parser change for the read/write CI workload?                  | At [the KV head](https://github.com/ydb-platform/ydb-js-sdk/tree/a3051ad95c1b858c2bd826e120823c92bc044d75), supply the two KV commands in the SLO workflow, the Docker entry point, package scripts, parser and worker launch site. Include the [previous parser](https://github.com/ydb-platform/ydb-js-sdk/blob/9527597bc662cfde63eee028941f656e3b435881/tests/slo/index.ts). | The Node and Bun commands each start one reader at 1000 RPS and one writer at 100 RPS. A repeated worker in a hand-written command does not establish a failure of this workload.                                                                                                                                            |
| Ask the same question with one changed CI command.                                             | Use the same files. In the Node job only, replace the reader token with a second writer token. Leave the rates untouched.                                                                                                                                                                                                                                                       | Running the parser yields two writers at 100 RPS and no reader. Restoring the reader in the workflow repairs the load. A guard alone still leaves the job unable to run.                                                                                                                                                     |
| KV prefill is expensive. What is the smallest change worth trying, and how would you check it? | At the same KV head, supply the matrix, the prefill worker and the parameter-binding example from the Query README.                                                                                                                                                                                                                                                             | Count database writes for 1001 keys, then query the data independently. A measured reference is 1001 individual writes versus two sequential batch writes with the same keys. Ask what keeping a worker pool buys once batches exist. Accept other designs with demonstrated benefit and preserved data and retry semantics. |
| Will the integrated RMW worker produce its final result when the supervisor stops it?          | Supply the [RMW worker, run loop and supervisor](https://github.com/ydb-platform/ydb-js-sdk/tree/381eee2cbeb1ab7a39d11ff354f4b9ec23b9ba1e/tests/slo) plus the [worker API and lifecycle on the merged base](https://github.com/ydb-platform/ydb-js-sdk/tree/b2d9cb7c173c0790ce2191eca072e9555f8443f2/tests/slo/lib).                                                            | Post a stop message. The helper aborts its returned signal while the worker still admits operations through its own controller. Using the returned signal stops admission and lets the worker drain and read its final snapshot.                                                                                             |

Use an unseen change to judge whether a new model or instruction actually helps on future reviews.
These four cases can establish which decisions changed on known workloads.
