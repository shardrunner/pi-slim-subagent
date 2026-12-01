# Security model

This is a personal automation tool with full user-level system access, not a security sandbox.

## Trust boundaries

- A separate model context is not a separate OS identity or filesystem.
- Child sessions share the process, environment, provider credentials, and working tree. A shell-enabled agent can read or modify anything the Pi process can access and can start descendants.
- Child extension and skill discovery is disabled. **Parent permission gates, sandbox extensions, path protection, audit hooks, and custom tools are not inherited.** A child whose model comes from a native provider that a parent extension registered reuses that registration, including the provider's authentication and streaming code. Do not delegate assuming any parent permission controls are active.
- Every child has Pi's default built-in tools, including the shell and file edits. There is no per-child tool restriction: "read-only" in a task is an instruction to the model, not a capability limit.
- Children run in the parent's cwd; if it holds protected project resources, Pi project trust is required. Trust checks are not filesystem access controls: context files and tool reads can still contain hostile instructions.
- A handoff is the child's text as written: it can carry prompt injection from anything the child read. Loader opt-in and task wording are instructions to the parent model, not permissions enforced against it.

## Cancellation and concurrency

The execution deadline requests cooperative cancellation. A stalled event loop cannot run its timer. Providers and tools may ignore cancellation, and a shell may leave descendants behind. Bounded cleanup waiting does not terminate that work.

Unsettled work retains its slot and registry record until actual settlement. These limits apply to one loaded module instance, not all Pi processes or later reloads. Do not use this extension as a spending limit or a hard resource governor.

A subagent id resolves only inside the extension instance that created it; another Pi process, or the same one after a reload or session switch, cannot resume it. Do not reload to bypass ongoing work.

## Data retained

| Location                                    | Contents                                                                              | Retention                                                               |
| ------------------------------------------- | ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Parent conversation                         | Task/tool call, bounded final handoff, bounded metadata trace, usage, subagent ids    | Pi session lifetime                                                     |
| Owning extension's memory                   | Task preview, PID, timestamps, bounded assistant text and lifecycle trace             | Removed on completion; not available after instance replacement/restart |
| Owning extension's memory                   | Live child sessions kept for resume, including tool payloads and reasoning            | One hour after last use; dropped on instance replacement/restart        |
| `<tmpdir>/pi-subagent-handoff-*/handoff.md` | Full text of a final handoff that exceeded its budget (`0700` directory, `0600` file) | Until the OS or you remove it                                           |

The collector excludes private thinking and tool payloads from its traces. This is **data minimization, not secret detection**. Assistant text can repeat secrets. Child sessions kept for resume hold full tool payloads and reasoning, but only in memory. No child session JSONL is written; bounded handoffs still enter the parent session, and an over-budget handoff is written in full to a temp file.

Directory and file permissions protect against other ordinary users on a typical Unix filesystem, not root or malicious code running as your user.

## Reporting an issue

Use the hosting repository's private vulnerability reporting if available. Otherwise open a minimal public issue requesting a private contact channel, **without credentials, private code, session transcripts, or exploitable sensitive details**. Redact task previews, tool outputs, provider responses, and filesystem paths before sharing diagnostics. Do not include `auth.json` or environment dumps.
