# Security model

This is a personal automation tool with full user-level system access, not a security sandbox.

## Trust boundaries

- A separate model context is not a separate OS identity or filesystem.
- Child sessions share the process, environment, provider credentials, and working tree. A shell-enabled agent can read or modify anything the Pi process can access and can start descendants.
- Child extension and skill discovery is disabled. **Parent permission gates, sandbox extensions, path protection, audit hooks, custom tools, and extension-defined providers are not inherited.** Do not delegate assuming those controls are active.
- Tool allowlists restrict available SDK tools, not the capabilities of a shell granted by that allowlist. The sample reviewer omits all shells and mutation tools; customized agents may not.
- Project-agent scope requires Pi project trust. Protected resources in an explicitly selected external cwd are rejected. Trust checks are not filesystem access controls: context files and tool reads can still contain hostile instructions.
- Agent definitions are trusted configuration. Project definitions override user names when scope is `both`.
- Handoff labels and escaping help distinguish reference data from instructions; they do not eliminate prompt injection. Advanced-mode opt-in and guided workflow limits are instructions to the parent model, not permissions enforced against it.

## Cancellation and concurrency

The execution deadline requests cooperative cancellation. A stalled event loop cannot run its timer. Providers and tools may ignore cancellation, and a shell may leave descendants behind. Bounded cleanup waiting does not terminate that work.

Unsettled work retains its slot and registry record until actual settlement. These limits apply to one loaded module instance, not all Pi processes or later reloads. Do not use this extension as a spending limit or a hard resource governor.

A subagent id resolves only inside the extension instance that created it; another Pi process, or the same one after a reload or session switch, cannot resume it. Do not reload to bypass ongoing work.

## Data retained

| Location                                    | Contents                                                                              | Retention                                                               |
| ------------------------------------------- | ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Parent conversation                         | Task/tool call, bounded final handoff, bounded metadata trace, usage, subagent ids    | Pi session lifetime                                                     |
| Owning extension's memory                   | Task preview, cwd, PID, timestamps, bounded assistant text and lifecycle trace        | Removed on completion; not available after instance replacement/restart |
| Owning extension's memory                   | Live child sessions kept for resume, including tool payloads and reasoning            | One hour after last use; dropped on instance replacement/restart        |
| `<tmpdir>/pi-subagent-handoff-*/handoff.md` | Full text of a final handoff that exceeded its budget (`0700` directory, `0600` file) | Until the OS or you remove it                                           |

The collector excludes private thinking and tool payloads from its traces. This is **data minimization, not secret detection**. Assistant text can repeat secrets. Child sessions kept for resume hold full tool payloads and reasoning, but only in memory. No child session JSONL is written; bounded handoffs still enter the parent session, and an over-budget handoff is written in full to a temp file.

Directory and file permissions protect against other ordinary users on a typical Unix filesystem, not root or malicious code running as your user.

## Reporting an issue

Use the hosting repository's private vulnerability reporting if available. Otherwise open a minimal public issue requesting a private contact channel, **without credentials, private code, session transcripts, or exploitable sensitive details**. Redact task previews, tool outputs, provider responses, and filesystem paths before sharing diagnostics. Do not include `auth.json` or environment dumps.
