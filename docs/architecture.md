# Architecture and trade-offs

## Execution path

```text
Pi parent session
  └─ load_subagents → subagent tool
            │
            ▼
     validate request, resolve models; check out resumed sessions
            │
            ▼
     FIFO admission control (4 shared slots)
            │
            ▼
     active-run registry → /agents thread view (watch, steer, cancel)
            │
            ▼
     lazy shared ModelRuntime (default)
       or separate runtime with a parent-registered native provider
            │
            ▼
     SDK child session
       ├─ new: session with a transcript file in a temp directory
       ├─ resume: the same live session, held for one hour
       └─ no child extensions or skills
            │
            ▼
     collector → bounded handoff + lifecycle state + usage
            │
            ▼
     renderer / parent tool result
```

## Why in-process SDK sessions?

The SDK avoids spawning another Pi process per task and makes lifecycle events, usage, and cancellation directly available. A lazy runtime avoids initialization until the first actual dispatch; concurrent first callers share initialization.

A child whose model the shared runtime does not know, because a parent extension registered its native provider, gets a separate model runtime. The runner passes only that registration into it, so it cannot change model selection for other dispatches. Each child still has a separate SDK session and conversation.

The trade-off is weaker failure isolation. A blocked event loop or uncooperative tool can affect the host. This design provides cooperative cancellation and bounded waiting, not process termination. A subprocess/container backend would be a different, valid design when hard isolation matters more than integration overhead. There are no published speedup claims for this implementation.

## Separation of concerns

| Module                      | Responsibility                                                                            |
| --------------------------- | ----------------------------------------------------------------------------------------- |
| `models.ts`                 | Resolve a model name against the enabled models                                           |
| `index.ts`                  | Pi schemas, tool/command registration, request validation, resume check-out and hand-back |
| `sdk-orchestration-core.ts` | Single and parallel dispatch; explicit run states; usage adaptation                       |
| `scheduler.ts`              | Shared FIFO admission and abortable queue                                                 |
| `sdk-runner.ts`             | SDK construction, shared services, prompting a resumed session                            |
| `sdk-runner-core.ts`        | Event collection, cancellation, retention and text bounds                                 |
| `resumable-sessions.ts`     | Live child sessions by id, one-hour expiry, disposal on shutdown                          |
| `run-registry.ts`           | Instance-local in-memory run snapshots, bounded tails, per-run cancel signal              |
| `thread-view.ts`            | Full-screen view of one running child session, with steering input                        |
| `handoffs.ts`               | Handoff bounding, spill files, parallel output allocation                                 |
| `renderers.ts`              | TUI presentation independent of execution                                                 |

## Cancellation contract

1. Admit a task, then start its 55-minute deadline and its 20-minute stall countdown before service/session setup. Every child event restarts the countdown. Neither limit is a tool parameter.
2. A timeout, a stall, a parent abort or a cancel of that one run wins once; subsequent cancellation sources cannot change its classification. The parent's abort signal and the run's own cancel signal are combined, so cancelling one run leaves the rest of its batch running.
3. Setup cancellation returns promptly and observes late setup fulfillment/rejection.
4. Running cancellation requests SDK abort and waits for a bounded grace period. The SDK prompt preflight callback checks the same cancellation state synchronously before agent execution, preventing delayed authentication or pre-prompt compaction from starting a new run after cancellation, even after the tool result has returned.
5. After a timeout or stall whose abort settled, prompt the same session once for a status report, bounded to 2 minutes and aborted if it overruns or the parent aborts. The report is recorded like any other reply, so it becomes the handoff of the failed result. A parent abort or an operator cancel asks for no report.
6. If the prompt or the abort is unsettled, retain its promise as the run's settlement; the session is not handed to the store until it resolves.
7. Return a stable failure; retain the run registration and scheduler slot until cleanup actually completes. Late errors go to an isolated diagnostic sink.
8. Mark retained slots quarantined. If every slot is quarantined, reject existing waiters and new admissions instead of hanging batches behind unsettled work. A slot becomes available only after actual settlement.

Prompt preflight must report `started`; an unexpected `handled` or `queued` disposition fails the leaf dispatch rather than reporting empty success. The collector still awaits `prompt()` for settled completion.

A timeout is not proof that file writes stopped. Repeating a task while its prior instance remains active can duplicate side effects. Queue waiting is cancellable but does not consume the task's execution deadline.

## Resume

The loader and the `subagent` tool use `model-only` exposure. Direct parent-model calls persist the tool-result records needed for branch activation; nested calls through `ctx.executeTool()` (including codemode scripts) are unavailable. Dispatch results mark failure with native `isError` while preserving bounded details and usage.

The collector never disposes a child session; it returns it to the caller. Once the prompt and any requested abort have settled, the session goes into `ResumableSessions` under a short random id, which is appended to the handoff. Passing that id as `resume` checks the session out, prompts it again, and puts it back under the same id.

- **Check-out is exclusive.** A session is out of the store while it runs, so a second resume of the same id fails. All resumed ids in a call are checked out before anything runs; if one is rejected, the others are put back.
- **Settled means resumable.** Failed, timed-out and aborted runs keep their session. A run whose prompt or abort does not settle within the cleanup grace period still returns its id, reserved as running; the session is stored when cleanup actually completes.
- **Expiry is a timer.** A session is disposed one hour after its last use, matching a long prompt-cache lifetime, and all of them on `session_shutdown`. The instance belongs to one parent session, so ids never resolve across sessions.
- **Nothing is persisted.** There is no transcript, record or lock on disk, and so nothing to validate or clean up. Filesystem effects of a child are never reverted.

## Boundaries and observability

- Lifecycle state is explicit, not inferred from a partially populated exit code.
- Parallel handoffs reserve status for every agent before distributing output space. A verbose early result cannot erase a later failure.
- Handoff bounds are lossless for completed messages. Text cut from a final handoff is written to a temp file named in the truncation marker; only a reply interrupted mid-stream, or a failed write, is cut without one. A parallel batch over its combined budget shrinks only its largest results; smaller ones stay whole.
- Tool traces contain tool starts and ends with a one-line hint of the command or path; results and reasoning are not serialized into them.
- The thread view reads the live child session, which the registry holds for the length of the run. It subscribes to the session's events and draws them with Pi's own message and tool components, and its input calls the session's `steer()`. It never prompts or aborts the session itself: the run stays owned by its dispatch. An interrupt goes through the collector, which aborts the current turn, waits for it to stop and then prompts the same session with the operator's message inside the same run, deadline and stall countdown.
- Multipart assistant text shares one aggregate byte budget and marks omitted text. Streaming truncation uses explicit state, never a marker-string comparison.
- Collector text/messages are bounded before being retained. This does not cap the SDK's own context or allocations made by a provider/tool before it emits an event.
- Run snapshots and tails are instance-local and in memory; there are no registry files, heartbeat timers, or stale-owner detection. A replacement instance cannot inspect retired-instance runs. Absence of a record is not proof that work stopped.

## Verification strategy

Offline tests cover helper invariants and injected failures, run admission, behavioral rendering, registered tool execution with Pi's deterministic faux provider, in-memory resume and its loss on reload, and unpacked-package loading through Pi's resource loader. Source-text regex checks are not used as a substitute for tool execution tests.

Live provider behavior remains an opt-in smoke check; SDK/provider cooperation and shell descendant cleanup cannot be proven by fake-provider tests alone.

## Deliberate non-goals

These were considered and left out on purpose. Revisit them only for a reproduced bug, a Pi lifecycle/API change, or a new requirement.

- **No persistent run registry.** No disk snapshots, heartbeats, or stale-owner detection; `/agents` does not survive reload or restart.
- **No durable resume.** A child's transcript file is for the parent to search and is deleted with its session; nothing reloads it, so a subagent cannot be resumed after a reload, session switch or restart, and navigating the parent tree does not rewind it.
- **No quarantine expiry.** Elapsed time does not prove that work stopped, so only actual settlement releases a slot.
- **No agent definitions.** A child is a model name plus a task; there are no role prompts, tool allowlists or project-local agents, and no guided workflow command.
- **No global configuration bag.** Each bound (handoff, retained messages, traces, tails) lives with the module that owns the data.
- **SDK layers stay separate.** Construction (`sdk-runner.ts`), event collection (`sdk-runner-core.ts`) and batch dispatch (`sdk-orchestration-core.ts`) have distinct responsibilities; merging them would not remove lifecycle states.
- **Benchmarks are opt-in tooling.** `sdk-smoke.ts` is excluded from the package and not imported at runtime.
