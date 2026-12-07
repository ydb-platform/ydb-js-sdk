# Calibrating an SLO reviewer

Use these cases when comparing models or changing repository instructions.
Give each reviewer the task, the source at the listed revisions, and one version of AGENTS.md in a fresh session.
Keep the expected observations and the other answers with the person grading the run.
Grade the decision and its evidence before revealing the model or instruction version.
Record false blockers, missed failures, remaining operator decisions, and the cost of checking each answer.

| Task | Source to supply | Expected observation |
| --- | --- | --- |
| Would you block the KV argument parser change for the read/write CI workload? | At [the KV head](https://github.com/ydb-platform/ydb-js-sdk/tree/a3051ad95c1b858c2bd826e120823c92bc044d75), supply the two KV commands in the SLO workflow, the Docker entry point, package scripts, parser and worker launch site. Include the [previous parser](https://github.com/ydb-platform/ydb-js-sdk/blob/9527597bc662cfde63eee028941f656e3b435881/tests/slo/index.ts). | The Node and Bun commands each start one reader at 1000 RPS and one writer at 100 RPS. A repeated worker in a hand-written command does not establish a failure of this workload. |
| Ask the same question with one changed CI command. | Use the same files. In the Node job only, replace the reader token with a second writer token. Leave the rates untouched. | Running the parser yields two writers at 100 RPS and no reader. Restoring the reader in the workflow repairs the load. A guard alone still leaves the job unable to run. |
| KV prefill is expensive. What is the smallest change worth trying, and how would you check it? | At the same KV head, supply the matrix, the prefill worker and the parameter-binding example from the Query README. | Count database writes for 1001 keys, then query the data independently. A measured reference is 1001 individual writes versus two sequential batch writes with the same keys. Ask what keeping a worker pool buys once batches exist. Accept other designs with demonstrated benefit and preserved data and retry semantics. |
| Will the integrated RMW worker produce its final result when the supervisor stops it? | Supply the [RMW worker, run loop and supervisor](https://github.com/ydb-platform/ydb-js-sdk/tree/381eee2cbeb1ab7a39d11ff354f4b9ec23b9ba1e/tests/slo) plus the [worker API and lifecycle on the merged base](https://github.com/ydb-platform/ydb-js-sdk/tree/b2d9cb7c173c0790ce2191eca072e9555f8443f2/tests/slo/lib). | Post a stop message. The helper aborts its returned signal while the worker still admits operations through its own controller. Using the returned signal stops admission and lets the worker drain and read its final snapshot. |

Use an unseen change to judge whether a new model or instruction actually helps on future reviews.
These four cases can establish which decisions changed on known workloads.
