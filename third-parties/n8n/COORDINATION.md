# Run a sub-workflow under a YDB lease

Create a dedicated coordination node, for example `/local/n8n_jobs_lock`, with the [coordination client](https://github.com/ydb-platform/ydb-js-sdk/tree/main/packages/coordination).
Import [Process a YDB job](workflows/coordination-child.json), publish it and copy its workflow ID.
Wait for the n8n instance to activate the child before invoking the parent.
Import [Serialize catalog imports](workflows/coordination-mutex.json), set the ID, coordination node path and YDB credential on **Run import**.
Allow the parent to call the child in the child workflow settings.
The **Result** output has one item per run with the child execution ID and its JSON outputs grouped by branch.
Check that `outputs[0][0].owner` matches `executionId`. Binary attachments stay in the child workflow.

Use the same path and key in all workflows that share the resource.
The node calls the child once for the entire input batch. Group different keys into separate batches first.
A mutex needs no setup beyond the coordination node.
To allow multiple callers, create a persistent semaphore with the desired limit and select **Semaphore** with its name as the key.
Each invocation uses one slot.
The maximum wait controls acquisition only. Zero tries once. On contention the node returns the original input on **Busy** without starting the child.
To test contention, replace **Process batch** with an operation that stays active while you start a second parent execution.

Use short, synchronous child workflows that finish without a Wait node, webhook pause or approval step.
The lease belongs to one live YDB session. The node releases it when the child returns or fails and reports an error if the child suspends.
Cancellation or loss of the session cannot undo a side effect or guarantee that the old child has stopped.
Use idempotent operations. Where stale writes are unsafe, the destination must also reject outdated revisions.

Delete the two example workflows and the dedicated coordination node after testing.
