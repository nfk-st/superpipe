---
status: accepted
---

# Stages come from a template, and the driver never throws away an author's work

superpipe's first driver ran a fixed list of five stages, with approvals configured separately as `gates`. A revert reset the tree to the target stage's start, so getting the work back took checkpoint refs, saved drafts and `--keep-work`, and the person resuming had to choose between them. Now a run walks a named template of stages, and approvals are human stages in it. A revert moves the run back and leaves the tree as it is: the target stage's author revises what's there. A failed turn, a failed gate or an edit outside the stage's paths keeps the work too, undoing only the files outside the paths. Only reviewers' edits are ever reset, and a rebase onto a moved base that a pause, a crash or a `--goto` interrupts half-resolved.

## Considered Options

- **The fixed stage list with `gates`.** Rejected: a new stage, such as grilling the operator first or stewarding the PR last, meant driver code, and approvals lived in a second config.
- **Resetting on a revert, and restoring drafts.** Rejected: the checkpoints, drafts and `--keep-work` existed only to undo the reset, and each stage the run passed through again had to be handed its own work back.

## Consequences

- When the run goes back, later stages' work stays in the tree. The earlier stage's author sees it and must account for it, and is told the stage ran before.
- A branch carries one commit per visit to a stage, rather than one per stage.
- The red gate can't assume implement hasn't run yet, since its code survives a revert to tests. So it holds only until the branch has code, then hands the suite's result to the tests reviewers.
- Runs saved by the first driver can't be resumed, and `gates` is refused with a message naming the stages that replace it.
- The OpenSpec preset's checks are keyed by stage id, so a template that renames `spec` or `implement` loses them.
