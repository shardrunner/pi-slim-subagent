# pi-slim-subagent

> **Disclaimer:** This extension is vibe coded for personal use. Use at your own risk.

Hand focused tasks to subagents in fresh [Pi](https://pi.dev) contexts and get back a
short result, instead of filling the main conversation with every intermediate step.

**Fresh context by default. Any subagent can be resumed by id. Size-limited handoffs. Visible execution state.**

This builds on Pi's subagent example. Instead of starting a separate process per task,
it runs SDK sessions inside the Pi process, and it adds in-memory resume, a shared
concurrency limit and size-limited output. It is not an official Pi component and not a
sandbox.

## Why

- Long exploration or implementation work fills the main conversation with intermediate tool output, which raises cost and pushes important context out.
- The best model differs by task. A subagent can run on any model you have enabled, and a second model can cross-check the first one's work.

## Features

- **Loaded on demand:** at startup the model only sees a small `load_subagents` tool.
  The `subagent` tool and the list of models are loaded when they are first needed.
- **No agent files:** a subagent is a model name plus a task. Without a model it runs on
  the main session's current model.
- **Single and parallel runs**, with at most 4 subagents running at once across the
  whole Pi instance.
- **Resume by id:** every result carries a subagent id, and a later task can continue
  that subagent with its context for up to an hour.
- **Size-limited handoffs** so subagent output can't flood the main context. Text that
  is cut is saved in full to a file named in the output.
- **Cooperative cancellation and recovery:** work that hasn't finished keeps its slot
  instead of quietly freeing it.

## Installation

Requires **Pi 0.99.0+** (`@earendil-works` packages) and **Node.js 24+** on Linux or macOS. The optional
process and benchmark diagnostics need Linux.

```sh
pi install git:github.com/shardrunner/pi-slim-subagent
```

Run `/reload` in open Pi sessions. Update with `pi update --extensions`.
For local development, run `npm ci && npm run check && pi install .` from a clone, or
try it once with `pi -e ./index.ts`. The package manifest only loads `index.ts`. Don't
also put a copy in your extensions directory.

## Usage

```text
Use an opus subagent to identify the authentication entry points. Do not change files.
Run two sonnet subagents in parallel: one inspect authentication, one inspect session storage.
```

| Entry point               | Purpose                                                                     |
| ------------------------- | --------------------------------------------------------------------------- |
| `load_subagents` tool     | The only tool loaded at startup; turns on the `subagent` tool when needed   |
| `subagent` tool           | Run one subagent or a parallel batch on a chosen model, or resume one by id |
| `/agents [run-id-prefix]` | Show this instance's active runs without a model call (TUI/RPC)             |

Calling `load_subagents` also returns the enabled models, so the main agent knows what
it can name. When a session is resumed, the `subagent` tool comes back only if the
branch history shows it was loaded before. If compaction dropped that record, the model
calls `load_subagents` again. Both tools can only be called directly by the model, not
from codemode scripts or `ctx.executeTool()`. Loading on demand is **guidance for the
model, not a permission**.

### Parallel runs

```json
{
	"tasks": [
		{ "model": "sonnet", "task": "Inspect authentication" },
		{ "model": "sonnet", "task": "Inspect session storage" }
	]
}
```

A top-level `model`, `thinkingLevel` or `timeoutSeconds` is the default for the tasks
that set none.

### Resuming a subagent

Every result whose subagent started carries a subagent id: a single run ends with
`[Subagent id: 3fa9c1]`, and a parallel result lists one per task. Pass that id as
`resume` in place of `model` to give the same subagent a follow-up task with its earlier
context:

```json
{ "resume": "3fa9c1", "task": "Address these specific review findings ..." }
```

```json
{
	"tasks": [
		{ "resume": "3fa9c1", "task": "Now check the error paths" },
		{ "model": "sonnet", "task": "Inspect session storage" }
	]
}
```

- A resumed subagent keeps its model and thinking level; passing `model` or
  `thinkingLevel` with `resume` is rejected.
- Subagent sessions live only in memory. An id stops working one hour after the
  subagent's last use, and after `/reload`, `/new`, `/resume`, `/fork` or a Pi restart.
- A subagent that failed, timed out or was aborted can still be resumed, for example to
  ask what it had found. One that is still running, or still stopping after a timeout
  or abort, reports "still running" until it has finished.
- Navigating the main session's tree does not rewind a subagent; it continues from its
  latest state.

**Resuming a conversation doesn't roll back files.** A failed or cancelled subagent may
already have changed them.

## Configuration

There are no agent definition files. A subagent is a plain Pi session on the model you
name, with your context files and one added line telling it that it runs as a subagent.
Anything role-specific belongs in the task, or in a file the task points to.

- **`model` is optional.** Left out, the subagent runs on the main session's current
  model.
- **A given `model` is matched against `enabledModels`** in your Pi settings. A short
  name is enough when it identifies exactly one enabled model: with
  `anthropic/claude-opus-5-5` enabled, `opus` selects it. Keep one model per family
  enabled and the short names follow whatever version you configure.
- An exact `provider/id` wins, then an exact model id. A name that matches several
  enabled models, or none, is rejected with the candidates before anything runs.
- Without `enabledModels`, any model available in Pi can be named, and `load_subagents`
  does not list them.
- **`thinkingLevel` is optional.** Left out, the subagent uses the model's `:level`
  suffix in `enabledModels`, then its level in `modelThinkingLevels`, then Pi's default.
- **Extension providers:** a model from a native provider registered by an extension in
  the main session (such as `claude-code`) works in a subagent. Only the provider
  registration is reused, not the rest of that extension.
- **Tools:** a subagent gets the built-in tools among your Pi `defaultTools`, or Pi's
  four standard tools if none of them is built in. There is no per-subagent tool list.
- **Working directory:** every subagent runs in the main session's directory. To have
  one work elsewhere, such as a git worktree, name the path in the task.

## Behavior and limitations

### Limits and cancellation

| Limit                      | Value                                                                                                                               |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Subagents running at once  | 4, shared by single and parallel runs in one Pi instance                                                                            |
| Default task timeout       | 1500 s (25 min), including SDK setup                                                                                                |
| Timeout override           | Up to 3300 s (55 min)                                                                                                               |
| Single handoff             | 24 KiB; the rest is cut and the full text saved to a temp file named in the output                                                  |
| Combined parallel handoff  | 50 KiB; only the largest results are cut (and saved in full). Each keeps at least 512 bytes, so roughly 90+ long results go over it |
| Messages kept per subagent | Up to 32 messages / 64 KiB                                                                                                          |
| Run tail                   | 32 KiB / 200 lines in memory                                                                                                        |

There is no limit on the number of tasks in a parallel run; the rest wait in the queue.
Queued tasks can be cancelled, and time spent waiting in the queue doesn't count toward
the timeout. These limits apply per Pi instance; they are not a machine-wide quota or a
spending cap.

Cancellation is **cooperative**. On a timeout or when you abort, the extension asks the
SDK to stop and waits briefly (up to two 2-second waits). If the work still hasn't
finished, the tool reports a failure but keeps the slot and run tracking until the work
actually ends. It can't kill an unresponsive provider, a shell child process or a
blocked event loop. Restart Pi, check for leftover processes and look at the working
tree before retrying. Use process or container isolation if you need hard termination.

### Security and persistence

Read [SECURITY.md](SECURITY.md) before using subagents on sensitive repositories.

- Subagents run with your OS permissions, environment, working tree and provider
  credentials.
- Subagents load **no extensions and no skills**. Permission hooks, sandbox hooks,
  and custom tools from the main session don't carry over. Project instructions and
  context are still loaded.
- Every subagent can run shell commands and edit files. "Read-only" in a task is an
  instruction to the model, not a restriction.
- Tool traces record lifecycle information, not arguments, results or reasoning.
  Assistant text and task previews can still contain secrets.
- Active runs and resumable sessions are only held in memory. Sessions include full
  tool payloads and model reasoning and are dropped an hour after their last use.
- Handoffs that were cut are written to `<tmpdir>/pi-subagent-handoff-*/handoff.md`
  (directory `0700`, file `0600`). They hold assistant text only and are never deleted
  automatically.

**Recovery:** check `/agents` and the working tree. A missing run record doesn't prove
every child process has stopped. Wait for running work to finish, or stop Pi on purpose
and look for leftover processes. Don't reload to get around running work.

### Troubleshooting

| Symptom                                | Check                                                                                                            |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Unknown model / matches several models | Name a model listed under `enabledModels` in Pi settings; use `provider/id` when a short name is ambiguous.      |
| Model is not available to subagents    | The model must be set up in Pi, or come from a native provider that an extension registered in the main session. |
| Authentication failure                 | Use a model authenticated in Pi. Credentials that exist only at runtime, such as `--api-key`, don't carry over.  |
| Custom tool unavailable                | Subagents only get built-in tools.                                                                               |
| Project trust rejection                | Subagents load project settings and context files, so a project with `.pi` resources must be trusted in Pi.      |
| All slots blocked after a timeout      | Unfinished work still holds every slot. Check `/agents`; see cancellation above.                                 |
| Setup keeps failing                    | Setup failures are cached. Fix the configuration, then reload once old work has stopped.                         |

## Development

```sh
npm ci
npm run check          # strict types, formatting, offline tests
npm run test:package   # pack, unpack and load via the real Pi extension loader
npm run format
```

Requires Node.js 24+. The tests inject faults into fake sessions, check that tools
register and render correctly, run a real SDK resume round trip against a fake provider,
and load the unpacked package. No API credentials are needed. CI runs Node 24 on Linux
and macOS and Node 26 on Linux.

See [architecture](docs/architecture.md) for design trade-offs and
[benchmarks](docs/benchmarks.md) for optional live diagnostics. No performance gains are
claimed without reproducible measurements.

## License

[MIT](LICENSE) © 2026 Michael Brunner. Parts derived from Pi's subagent example keep
their original notice; see [NOTICE](NOTICE).
