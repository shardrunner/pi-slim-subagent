---
summary: Bounded opt-in implementor and code-reviewer workflow, resumed by subagent id, provided by the subagent extension.
read_when:
  - Changing the /implement-review slash command.
  - Changing resume, timeout, or reviewer behavior in the subagent extension.
---

# Implement-review workflow

`/implement-review <task>` explicitly authorizes a bounded advanced-subagent workflow. Normal sessions retain the global opt-in policy and do not delegate unless instructed.

The command sends the parent agent a generated orchestration prompt with this fixed sequence. The parent keeps the subagent id from each first dispatch and passes it as `resume` for the follow-up:

1. Dispatch one `implementor` for the requested implementation, focused validation, and an implementation commit.
2. Dispatch one strictly read-only `code-reviewer` for that commit or exact commit range.
3. Resume the implementor exactly once with the review findings, perform final validation, and commit material corrections separately.
4. Resume the reviewer at most once when material findings required code corrections.

The workflow stops instead of starting another correction loop. Reviewer prompts prohibit builds, tests, edits, and other mutating commands. Findings passed between the two subagents must be included explicitly in the task. Subagents are held in memory for one hour after their last use, so a workflow interrupted by a reload or a longer pause cannot be resumed.

All public subagent dispatches require a finite positive timeout. The default is 1500 seconds (25 minutes), the maximum is 7200 seconds, and the workflow uses the default for both agents. Internal cancellation tests may still use zero to exercise no-timer behavior; zero is not accepted at a dispatch boundary.

Run focused checks during implementation and corrections. Run full repository gates once after convergence, rerunning them only when a later change can invalidate the result.
