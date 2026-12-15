# pi-slim-subagent

> **Disclaimer:** This extension is vibe coded for personal use. Use at your own risk.

Hand focused tasks to subagents in fresh [Pi](https://pi.dev) contexts and get back a
short result, instead of filling the main conversation with every intermediate step.

**Fresh context by default. Any subagent can be resumed by id. Size-limited handoffs. Visible execution state. One small tool declaration.**

This builds on Pi's subagent example. Instead of starting a separate process per task,
it runs SDK sessions inside the Pi process, and it adds in-memory resume, a shared
concurrency limit and size-limited output. It is not an official Pi component and not a
sandbox.

## Why

- Long exploration or implementation work fills the main conversation with intermediate tool output, which raises cost and pushes important context out.
- The best model differs by task. A subagent can run on any model you have enabled, and a second model can cross-check the first one's work.

## Features

- **No agent files:** a subagent is a model name plus a task. Without a model it runs on
  the main session's current model.
- **Small footprint in the main context:** one tool with a single `tasks` parameter and
  a short description, with no agent catalogue or loader step.
- **Single and parallel runs**; every task in a batch starts at once.
- **Resume by id:** the result of a subagent that started carries its id, and a later task can continue
  that subagent with its context for up to 55 minutes.
- **Size-limited handoffs** so subagent output can't flood the main context. Text that
  is cut is saved in full to a file named in the output.
- **Watch, steer and cancel a running subagent:** `/agents` opens its thread over the
  main one, with its thinking, tool calls and live tool output.
- **Stuck subagents report back:** a subagent that runs too long or goes quiet is
  interrupted and asked for a status report, which the main agent gets as its result.
- **Cooperative cancellation and recovery:** work that hasn't finished stays listed in
  `/agents` instead of quietly disappearing.

## Installation

Requires **Pi 1.8.0+** (`@earendil-works` packages) and **Node.js 24+** on Linux or macOS. The optional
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

| Entry point                            | Purpose                                                                     |
| -------------------------------------- | --------------------------------------------------------------------------- |
| `subagent` tool                        | Run one subagent or a parallel batch on a chosen model, or resume one by id |
| `/agents [run-id-prefix]`              | Open a running subagent's thread to watch, steer or cancel it               |
| `/agents cancel <run-id>`              | Cancel one running subagent; the rest of its batch keeps running            |
| `/agents interrupt <run-id> <message>` | Abort a subagent's current turn and send it the message instead             |

The `subagent` tool can only be called directly by the model, not from codemode scripts
or `ctx.executeTool()`.

### Watching and steering a running subagent

`/agents` works while the main agent is waiting on its subagents. With one subagent
running it opens that one; with several it lists them first. The thread covers the main
one and shows what the subagent sees and does: its task, thinking, replies, tool calls
with their arguments, and tool output as it arrives.

| Key                    | Action                                                               |
| ---------------------- | -------------------------------------------------------------------- |
| Type, then `Enter`     | Send a steering message to this subagent                             |
| Type, then `Alt+Enter` | Interrupt: abort what the subagent is doing now and send the message |
| `PgUp` / `PgDn`        | Scroll back; scrolling to the end follows new output again           |
| `Tab` / `Shift+Tab`    | Switch to the next or previous running subagent                      |
| `Ctrl+O`               | Expand or collapse tool output                                       |
| `Ctrl+X`, twice        | Cancel this subagent only                                            |
| `Esc`                  | Return to the main thread; the subagent keeps running                |

A steering message (`Enter`) is delivered when the subagent's current tool calls finish,
before its next model request, so it cannot get past a tool call that hangs. An
interrupt (`Alt+Enter`) aborts the current turn, including a running tool call, and
sends your message as the subagent's next prompt. The run continues under the same
limits and still returns its result to the main agent.

The main agent is told that the human operator redirected a subagent you steered or
interrupted, but not what you wrote, and it sees a cancelled one as failed with
"Cancelled manually by the human operator."

Outside the TUI, `/agents` prints the run list, and `/agents <run-id>` prints a run's
status and its recent output and tool calls.

### Tool call

The `subagent` tool is active by default and takes one parameter, a
`tasks` list. One task runs a single subagent; several run in parallel.

```json
{ "tasks": [{ "model": "opus", "task": "Identify the authentication entry points" }] }
```

```json
{
	"tasks": [
		{ "model": "sonnet", "task": "Inspect authentication" },
		{ "task": "Inspect session storage", "thinkingLevel": "low" }
	]
}
```

Each task has a `task` and optionally a `model` and a `thinkingLevel`, or a `resume` id
in their place. There are no call-wide defaults: a new task without `model` runs on the main
session's current model.

### Resuming a subagent

Every result whose subagent started carries a subagent id: a single run ends with
`[Subagent id: 3fa9c1; transcript: <path>]`, and a parallel result heads each task's
section with its id (`### 1 [id: 3fa9c1]`). Pass that id as
`resume` in place of `model` to give the same subagent a follow-up task with its earlier
context:

```json
{ "tasks": [{ "resume": "3fa9c1", "task": "Address these specific review findings ..." }] }
```

```json
{
	"tasks": [
		{ "resume": "3fa9c1", "task": "Now check the error paths" },
		{ "model": "sonnet", "task": "Inspect session storage" }
	]
}
```

- A resumed subagent keeps its model: a different `model` with `resume` is rejected, naming
  the model it already runs on is accepted.
- A `thinkingLevel` with `resume` applies from that prompt on, also to later resumes; without
  one, the subagent keeps its current level.
- Subagent sessions are live objects in the Pi process. An id stops working 55 minutes after the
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
name, with your context files and a short added instruction: it runs as a subagent, only
its final message is returned, and that message should lead with the answer and leave
out the work log.
Anything role-specific belongs in the task, or in a file the task points to.

- **`model` is optional.** Left out, the subagent runs on the main session's current
  model.
- **A given `model` is matched against `enabledModels`** in your Pi settings. A short
  name is enough when it identifies exactly one enabled model: with
  `anthropic/claude-opus-5-5` enabled, `opus` selects it. Keep one model per family
  enabled and the short names follow whatever version you configure.
- An exact `provider/id` wins, then an exact model id. A name that matches several
  enabled models, or none, is rejected with the candidates before anything runs.
- Without `enabledModels`, any model available in Pi can be named.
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
| Task time limit            | 55 min, including SDK setup. Fixed; the model cannot change it                                                                      |
| Stall limit                | 20 min without any event from the subagent (model output, tool start, tool output)                                                  |
| Status report              | 2 min for an interrupted subagent to write it                                                                                       |
| Single handoff             | 24 KiB; the rest is cut and the full text saved to a temp file named in the output                                                  |
| Combined parallel handoff  | 50 KiB; only the largest results are cut (and saved in full). Each keeps at least 512 bytes, so roughly 90+ long results go over it |
| Messages kept per subagent | Up to 32 messages / 64 KiB                                                                                                          |
| Run tail                   | 32 KiB / 200 lines in memory                                                                                                        |

There is no limit on the number of tasks in a parallel run, and no limit on how many run
at once: every task starts immediately. These limits apply per Pi instance; they are not
a machine-wide quota or a spending cap.

A subagent that passes the time limit or the stall limit is interrupted and asked, in
the same session, to stop and report what is done, what is not, and which files it
changed. That report, if it arrives within 2 minutes, is returned as its result, marked `timed out` or `stalled`, with
its subagent id, so the main agent can resume it or start a narrower task. The other
subagents of a parallel batch are not affected. A command that legitimately prints
nothing for 20 minutes counts as stalled.

Cancellation is **cooperative**. On a timeout or when you abort, the extension asks the
SDK to stop and waits briefly (up to two 2-second waits). If the work still hasn't
finished, the tool reports a failure but keeps tracking the run in `/agents` until the work
actually ends. It can't kill an unresponsive provider, a shell child process or a
blocked event loop. Restart Pi, check for leftover processes and look at the working
tree before retrying. Use process or container isolation if you need hard termination.

### Cost

Every reply, compaction summary and cache-warming request a subagent bills is added to
the main session as soon as it happens, with `pi.appendUsage()` (kind `subagent`, note
the subagent id). Pi's footer cost and session stats include it, and `/session` lists it
under the subagent's own model rather than as tool usage. This also covers work that
finishes after a timeout or abort returned, and a resumable subagent's cache warming
between runs. Usage after the main session was replaced or Pi quit is not recorded. The
tool's result row still shows each subagent's tokens and cost.

### Security and persistence

- Subagents run with your OS permissions, environment, working tree and provider
  credentials.
- Subagents load **no extensions and no skills**. Permission hooks, sandbox hooks,
  and custom tools from the main session don't carry over. Project instructions and
  context are still loaded.
- Every subagent can run shell commands and edit files. "Read-only" in a task is an
  instruction to the model, not a restriction.
- Tool traces in the main session record which tools ran and the command or path they
  were called with. The `/agents` thread shows everything, from memory only.
- Active runs and resumable sessions are held in memory, and sessions are dropped 55
  minutes after their last use. Each subagent also writes its transcript, with full tool
  payloads and model reasoning, to `<tmpdir>/pi-subagent-transcripts-*/<id>.jsonl`
  (directory `0700`), so the main agent can search it; each result names the path. The file is deleted with the
  session, and the directory when the Pi session ends; a Pi that is killed leaves it
  behind.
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
