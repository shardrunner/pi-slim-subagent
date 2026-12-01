import { DEFAULT_TIMEOUT_SECONDS } from "./sdk-runner-core.ts";

export function buildImplementReviewWorkflowPrompt(task: string): string {
	const boundedTask = task.trim();
	if (!boundedTask) throw new Error("Usage: /implement-review <task>");

	return `This /implement-review invocation explicitly authorizes the bounded advanced-subagent workflow below.

Task:
${boundedTask}

Execute this protocol exactly:

1. Load advanced subagents. Dispatch agent \`implementor\` to implement only the task. Require red-green TDD when behavior is non-trivial and focused validation only, then commit the completed implementation according to repository instructions. Require it to report the resulting commit SHA and its base. Do not run broad repository gates yet. Keep the subagent id from its result.
2. After implementation completes, dispatch agent \`code-reviewer\`. Tell it to review the implementation commit or exact commit range reported by the implementor. Supply the exact diff and validation evidence so the reviewer does not need a shell. The reviewer is strictly read-only: inspect that change, the instructions, and existing validation evidence. Do not ask the reviewer to run builds or tests or to modify files. Require only concrete, actionable findings with exact paths and lines. Keep the subagent id from its result.
3. Resume the implementor exactly once by passing its subagent id as \`resume\`. Include the reviewer's exact actionable findings directly in the task. Fix only material findings, then perform final validation and commit material corrections separately from the implementation commit. Do not create an empty correction commit when no changes are needed.
4. Resume the reviewer at most once by passing its subagent id as \`resume\`, and only when step 2 reported material findings that step 3 changed code to address. Ask only for read-only verification of those corrections. Do not start another correction loop; report remaining findings to the user.

Limits:
- Use the default timeout: ${DEFAULT_TIMEOUT_SECONDS} seconds per dispatch for both agents; omit timeoutSeconds.
- Use only these two subagents and no others.
- Stop on a timeout, failed dispatch, or material ambiguity and report it instead of broadening scope.
- Run focused checks during implementation and corrections; run full repository gates once, after convergence. Rerun a full gate only if a later change can invalidate it.
- The parent orchestrator coordinates the workflow but does not implement the delegated change itself.`;
}
