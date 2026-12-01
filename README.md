# Pi Subagent

An opinionated personal [Pi](https://github.com/earendil-works/pi) extension for delegating focused work without growing the parent conversation into a second workspace.

**Fresh context by default. Any subagent can be resumed by id. Bounded handoffs. Visible execution state.**

This builds on Pi's subagent example, replacing subprocess-per-task execution with in-process SDK sessions and adding in-memory resume, shared admission control, bounded output, and a guided implement/review workflow. It is not an official Pi component or a sandbox.

## Quick start

Requires **Pi 0.99.0+** (`@earendil-works` packages), **Node 24+**, Linux/macOS. Development dependencies pin **0.99.0**; newer versions are intended targets, not a guarantee against upstream API changes. Optional process/benchmark diagnostics require Linux.

Install from GitHub:

```bash
pi install git:github.com/shardrunner/pi-slim-subagent
```

Or, for development, from a clone of this repository:

```bash
npm ci
npm run check
pi install .
```

The explicit package manifest loads only `index.ts`, not tests or the smoke harness. Pi supplies the core peer dependencies at runtime. Do not also install a second copy in your extensions directory.

Create `~/.pi/agent/agents/` if needed, then copy the desired files from [`examples/agents/`](examples/agents/) into it. **Check for existing files first; do not overwrite your own agents.** Examples omit `model`, using your configured Pi default. To select a specific provider, add a `model: provider/model-id` line with an authenticated model from your installation.

Restart Pi or run `/reload`, then ask:

```text
Use explorer to identify the authentication entry points. Do not change files.
```

To try without recording a package installation:

```bash
pi -e ./index.ts
```

Once hosted, the same package can be installed with `pi install git:github.com/<owner>/<repo>@<tag>`.

## What it does

| Entry point                | Purpose                                                                     |
| -------------------------- | --------------------------------------------------------------------------- |
| `load_subagents` tool      | Only tool loaded at startup; enables both dispatch tools on demand          |
| `subagent` tool            | One user-scoped dispatch or resume with a compact schema (loaded on demand) |
| `subagent_advanced` tool   | Single, parallel, resume, overrides, and project agents                     |
| `/agents [run-id-prefix]`  | Inspect this instance's active runs without a model call (TUI/RPC)          |
| `/implement-review <task>` | Ask the parent to follow a bounded implement/review protocol                |

Only `load_subagents` is active at startup (plus a one-line prompt snippet so the model knows delegation exists). Calling it enables both dispatch tools and returns the agent catalog; the catalog is no longer embedded in an always-visible schema. Agent definitions are rediscovered on dispatch; `/reload` refreshes the advertised catalog. In `print`/JSON mode, UI-only commands do not provide interactive inspection.

On `session_start`, both dispatch tools stay hidden unless the branch history shows a prior loader call (via persisted `details.added`), so resume restores a previously loaded loadout without leaking schemas into fresh sessions. If compaction drops the loader record, the model simply calls `load_subagents` again (one cheap call).

All three orchestration tools use `model-only` exposure: the parent model calls them directly, including in codemode-only mode. They are not callable through codemode scripts or `ctx.executeTool()`, preserving the direct transcript records used for activation.

Advanced activation and “only when requested” instructions are **model guidance**, not an authorization boundary.

### Parallel work

```text
Run two explorers in parallel: one inspect authentication, one inspect session storage.
```

Advanced tool shapes:

```json
{
	"tasks": [
		{ "agent": "explorer", "task": "Inspect authentication" },
		{ "agent": "explorer", "task": "Inspect session storage" }
	]
}
```

### Resuming a subagent

Every result carries a subagent id: a single dispatch ends with `[Subagent id: 3fa9c1]`, and a parallel result lists one per task. Pass that id as `resume` in place of `agent` to give the same subagent a follow-up task with its earlier context:

```json
{ "resume": "3fa9c1", "task": "Address these specific review findings ..." }
```

```json
{
	"tasks": [
		{ "resume": "3fa9c1", "task": "Now check the error paths" },
		{ "agent": "explorer", "task": "Inspect session storage" }
	]
}
```

- A resumed subagent keeps its agent, working directory and thinking level; passing a different `agent`, or any `cwd` or `thinkingLevel`, is rejected.
- Child sessions live only in memory. An id stops working one hour after the subagent's last use, and after `/reload`, `/new`, `/resume`, `/fork` or a Pi restart.
- A subagent that failed, timed out or was aborted can still be resumed, for example to ask what it had found. One that is still running, or still stopping after a timeout or abort, reports "still running" until it settles.
- In a parallel batch, a top-level `thinkingLevel` applies only to new subagents.
- Navigating the parent's session tree does not rewind a subagent; it continues from its latest state.

**Resuming a conversation is not filesystem rollback.** Failed or cancelled agents may already have changed files.

## Agent configuration

```markdown
---
name: explorer
description: Read-only code reconnaissance
tools: [read, grep, find, ls]
# Optional: use a provider/model configured in your Pi installation
# model: provider/model-id:high
---

Inspect the requested scope and return concise, evidence-backed findings.
```

- User definitions: `~/.pi/agent/agents/*.md` (or `agents/` under `PI_CODING_AGENT_DIR`).
- Project definitions: nearest ancestor `<config-dir>/agents/*.md`; enabled only with `agentScope: "project"` or `"both"` in a trusted project.
- With `"both"`, valid project definitions override same-named user definitions. Duplicates within one directory keep the first definition in filename order.
- `name` is a bounded ASCII identifier; `description` is required.
- `tools` accepts a comma-separated string or YAML array of built-in tool names. **Omitted** means SDK defaults; **`[]`** means no tools. Unknown tool names are errors.
- `model` is optional. Omitted means SDK session/settings defaults, **not necessarily the parent's currently selected model**.
- A dispatch `thinkingLevel` overrides the model suffix; per-item values override top-level values.
- Unreadable or invalid definitions are skipped in both scopes; valid definitions remain available. Source-path warnings appear at startup, dispatch, and `/agents` (stderr without UI). A skipped project definition does not override a valid user definition. Parsing remains strict; project trust is still required.

## Limits and cancellation

| Boundary                    | Policy                                                                                                                                                                                                 |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Concurrent child sessions   | 4 shared across single dispatches and batches in a loaded extension module instance                                                                                                                    |
| Default task timeout        | 1500 seconds (25 minutes), including SDK setup after admission                                                                                                                                         |
| Advanced timeout override   | Finite positive seconds, at most 7200                                                                                                                                                                  |
| Individual final handoff    | 24 KiB / 600 lines; the excess is truncated and the full text saved to a temp file named in the output                                                                                                 |
| Combined parallel handoff   | 50 KiB / 2000 lines; only the largest results are shrunk (and saved in full) when a batch exceeds it. Each result keeps at least 512 bytes / 8 lines, so batches of roughly 90+ long results exceed it |
| Retained collector messages | Up to 32 messages / 64 KiB; SDK context management is separate                                                                                                                                         |
| Run tail                    | 32 KiB / 200 lines in memory                                                                                                                                                                           |

Queued work is cancellable; queue waiting is outside the per-task execution timeout. If all four slots are quarantined by unsettled work, queued and new tasks fail explicitly without starting. Slots remain reserved until actual cleanup; if some healthy capacity remains, queued work continues through it. These are instance-local limits, not a machine-wide compute quota or spending cap. Avoid concurrent builds and overlapping edits to the same files.

Cancellation is **cooperative**. At timeout or parent abort, the extension requests SDK abort and allows a short cleanup grace period (up to two 2-second waits for prompt and cleanup). If work remains unsettled, the tool returns a failure while retaining its concurrency slot and run tracking until actual settlement. Late errors are diagnosed separately; already-returned results do not change.

This does not kill an uncooperative provider, shell descendant, or blocked event loop. Restart Pi if work never settles, inspect remaining OS processes, and verify the working tree before retrying. Reloading an extension is not a substitute for terminating old work. Use process/container isolation if hard termination is required.

A truncated final handoff is saved in full to a temp file named in the output. Nothing else about a child session is written to disk.

## Guided implement/review workflow

`/implement-review <task>` sends the parent this protocol; follow-ups resume each subagent by its id:

1. Implement and commit; report the commit SHA and base.
2. Review the exact change, with diff and validation evidence supplied by the parent.
3. Resume the implementor once to address material findings and validate.
4. Optionally resume the reviewer once to verify corrections; report remaining issues instead of looping.

Both agents use the default 1500-second (25-minute) timeout. Focused checks precede a final broad gate.

**This is a prompted protocol, not an enforced state machine.** The parent model must follow the sequence and limits. The supplied reviewer has no shell or mutation tools. Granting it `bash` removes that capability restriction regardless of “read-only” wording.

## Security and persistence

Read [SECURITY.md](SECURITY.md) before using agents on sensitive repositories.

- Children share your OS permissions, environment, working tree, and configured provider credentials.
- Children deliberately load **no extensions and no skills**. Parent permission hooks, sandbox hooks, custom tools, and extension-only providers are not inherited.
- Project instructions/context are still loaded. Trusted project configuration can influence behavior.
- Tool traces record lifecycle metadata, not arguments/results or private reasoning. Assistant text and task previews can still contain secrets.
- Run snapshots/tails live only in the owning extension instance's memory; normal completion removes them. There are no registry files, heartbeat timers, or stale-owner checks. Reloaded instances cannot inspect retired instances' runs.
- Resumable child sessions are held only in the owning extension instance's memory, including full tool payloads and model reasoning, for up to an hour after their last use.
- Over-budget final handoffs are written to `<tmpdir>/pi-subagent-handoff-*/handoff.md` (directory `0700`, file `0600`). They hold assistant text only and are not deleted automatically.

### Recovery

1. Inspect `/agents` and the working tree. An absent run record does not prove all descendant processes have stopped, particularly after reload.
2. If a subagent is still running, wait for settlement or deliberately stop Pi and inspect its descendants. Do not reload to bypass ongoing work.
3. Earlier versions stored transcripts under `<agent-dir>/subagent-continuations/`. They are no longer read or written and can be deleted.

Do not commit your agent directory, credentials, runtime snapshots, or session transcripts to this repository.

## Troubleshooting

| Symptom                                    | Check                                                                                                                                                                     |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Available agents: none / unknown agent     | Copy a definition into `<agent-dir>/agents/`, check its `name`, then `/reload` to refresh the catalog.                                                                    |
| Missing workflow agent                     | `/implement-review` requires both `implementor` and `code-reviewer`; it checks before starting.                                                                           |
| Model unavailable / authentication failure | Use a model configured and authenticated in Pi settings or `models.json`. Parent extension-only providers and runtime-only credentials are not inherited.                 |
| Custom tool unavailable                    | Children deliberately expose built-ins only; remove extension tool names from the agent allowlist.                                                                        |
| Project trust / cwd rejection              | Trust the project through Pi; use its cwd or a permitted child directory rather than bypassing the check.                                                                 |
| Capacity quarantined after a timeout       | Unsettled work still owns all slots, so waiting tasks fail rather than hang. Inspect `/agents`; do not reload to bypass active work. See cancellation and recovery above. |
| Service initialization keeps failing       | Initialization is shared and cached, including failure. Correct configuration, then reload once old work is confirmed stopped.                                            |

## Development

```bash
npm ci
npm run check          # strict types, formatting, offline tests
npm run test:package   # pack, unpack, and load via the real Pi extension loader
npm run format
```

Tests include fake-session fault injection, behavioral tool registration/rendering, a real SDK fake-provider resume round trip, and an unpacked-package load check. They do not need API credentials. CI tests Node 24 on Linux/macOS and Node 26 on Linux.

See [architecture](docs/architecture.md) for design trade-offs and [benchmarks](docs/benchmarks.md) for opt-in live diagnostics. No performance improvement is claimed without reproducible measurements.

## License

[MIT](LICENSE). Derived portions of Pi's subagent example retain their original notice; see [NOTICE](NOTICE).
