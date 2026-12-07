---
name: sdk-engineering
description: Run independent engineering investigations or competing implementations for an SDK change, module or pull request. Use when a task calls for isolated alternatives, independent verification, an outcome-based refinement loop or a resumable engineering run.
---

# Run an engineering task

Choose the mode by the requested deliverable. Use `redesign` for competing implementations, `change` for a patch or migration, `module` for findings on an area, and `pr` for findings introduced by a specific change. Use `verify` to replay an existing patch against independent checks with zero model calls. Supply a previous candidate through `--start-patch` when refining it. A direct answer or a single review is sufficient when one observation settles the question.

From the SDK repository run `npm run engineer -- MODE [OPTIONS] "user goal"`. For PRs supply `--pr NUMBER|URL` or a local `--base REF` and optional `--ref HEAD`. Give the workers the affected caller, the observable improvement and the compatibility constraint. Read the [runner guide](../../../scripts/engineering/README.md) for executable acceptance criteria, local check images and resumption.

Follow the live command through completion. Keep worker transcripts in the run directory; inspect them if the short reports disagree or a stage fails. Return the decision, independent evidence, limitations and the path to the selected patch or review. A failed gate is evidence for the next experiment. Publication and applying the patch to a shared branch require their own authorization.
