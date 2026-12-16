---
name: ydb-sdk-review
description: Evaluate the YDB JavaScript SDK's public contracts, implementation and design choices. Use for questions about correctness, failure recovery, API usability, runtime cost or whether a component can be simplified.
---

# Review the YDB JavaScript SDK

Start with the question the caller needs answered. Read the repository's `AGENTS.md` and trace the relevant behavior from an application entry point to the code that owns it. Match the scope to the request. For a project-wide assessment, build the inventory from the checkout and include boundaries between packages, downstream integrations, shipped examples and workloads. Track which contracts you examined and which paths only ran through an existing suite.

## Establish the contract

Try the smallest caller that depends on the guarantee. For an API question, use the installed exports, types and shipped instructions. Try plain JavaScript when the guarantee depends on TypeScript. If the caller has to coordinate several handles or reconstruct an SDK rule, sketch the call site for an API that owns that responsibility.

Follow the result all the way back to its observer. For example, a successful Topic write, a producer acknowledgement and a committed consumer offset answer different questions. In a workload, follow the observation through the worker's exit status and the supervisor. For a query, identify what the application has already seen when a stream ends or a commit response is lost.

Use another SDK's fix to formulate a question about this implementation. Read the fix and its regression case. Where the answer depends on YDB, check the protocol and the server implementation. A different ownership rule in JavaScript may already preclude the failure.

## Challenge the design

Identify a sequence of events the caller can actually reach. When one waiter cancels during shared work, establish who still owns the work and who observes completion. Reproduce the disputed behavior at that boundary, ideally with an independent observer. Synchronize on the event that matters.

Consider retaining the current implementation, removing the mechanism, or moving the responsibility to an owner that can enforce the invariant. Compare genuinely different alternatives on the same input. Identify which state, copy or coordination step disappears and what guarantee would be lost. Check a proposed repair independently of the diagnosis.

Test runtime assumptions on the supported versions they depend on. Listener counts and retained memory measure different things. For a performance proposal, exercise a representative caller and check whether work moved elsewhere.

## Check what a maintainer has to reconstruct

Before approving, walk through one ordinary operation and one failure using the real caller. Start a workload at its workflow command. Write down who owns the operation ID, retry budget, completion decision and reported metric. Compare the nearest existing path and the other supported SDK line when applicable. Explain any extra adapter, observer, stored field or coordination step by the behavior that would break without it.

Try a concrete removal. Check whether a supported SDK callback already observes the event a new diagnostics subscriber reconstructs. Compare the counts for a retry before the callback body, a replay after a lost reply and cancellation during backoff. Check whether two stored values can ever differ under the actual producer. Keep independent evidence when it detects an error that deriving both values from one source would hide.

Trace a small maintenance change through production code and its tests. Look for duplicated decisions, wrappers that only forward values and fakes that implement the algorithm under test. Report a simplification when you can identify the exact work or conflicting state it removes and demonstrate equivalent behavior. A passing suite alone does not answer that question. Keep a design suggestion separate from a correctness failure.

## Give the engineering judgment

Answer the original question with the observed behavior, its consequence for callers, the source location and a check another maintainer can repeat. Explain the preferred design and its tradeoff when a choice is needed. Identify the observation that could change an uncertain conclusion. Keeping the current code is a valid outcome.
