import { randomBytes } from "node:crypto";
import type { AgentConfig } from "./agents.ts";
import type { SessionLike } from "./sdk-runner-core.ts";

export const RESUMABLE_SESSION_TTL_MS = 60 * 60 * 1000;

export interface ResumableSession {
	agent: AgentConfig;
	cwd: string;
	session: SessionLike;
}

export interface ResumableSessionsOptions {
	ttlMs?: number;
	createId?: () => string;
}

/**
 * Live child sessions the parent can prompt again. They exist only in this extension instance's
 * memory: each is disposed one TTL after its last use, and all of them when the instance shuts down.
 */
export class ResumableSessions {
	readonly #idle = new Map<string, { entry: ResumableSession; timer: ReturnType<typeof setTimeout> }>();
	readonly #running = new Set<string>();
	readonly #ttlMs: number;
	readonly #createId: () => string;
	#closed = false;

	constructor(options: ResumableSessionsOptions = {}) {
		this.#ttlMs = options.ttlMs ?? RESUMABLE_SESSION_TTL_MS;
		this.#createId = options.createId ?? (() => randomBytes(3).toString("hex"));
	}

	/** Take a session out for a run. It stays unavailable until `put` back or `forget`. */
	checkout(id: string): ResumableSession {
		if (this.#running.has(id)) throw new Error(`Subagent "${id}" is still running; wait for it before resuming`);
		const idle = this.#idle.get(id);
		if (!idle) {
			throw new Error(
				`Unknown subagent id "${id}". Subagents can be resumed only from the session that started them, within one hour of their last use, and not after a reload.`,
			);
		}
		clearTimeout(idle.timer);
		this.#idle.delete(id);
		this.#running.add(id);
		return idle.entry;
	}

	/** Register a session after a run and restart its expiry. Returns its id, or undefined after shutdown. */
	put(entry: ResumableSession, id?: string): string | undefined {
		if (id !== undefined) this.#running.delete(id);
		if (this.#closed) {
			dispose(entry.session);
			return undefined;
		}
		let assigned = id ?? this.#createId();
		while (this.#idle.has(assigned) || this.#running.has(assigned)) assigned = this.#createId();
		const timer = setTimeout(() => {
			this.#idle.delete(assigned);
			dispose(entry.session);
		}, this.#ttlMs);
		timer.unref();
		this.#idle.set(assigned, { entry, timer });
		return assigned;
	}

	/** A checked-out session did not survive its run. */
	forget(id: string): void {
		this.#running.delete(id);
	}

	shutdown(): void {
		this.#closed = true;
		for (const { entry, timer } of this.#idle.values()) {
			clearTimeout(timer);
			dispose(entry.session);
		}
		this.#idle.clear();
	}
}

function dispose(session: SessionLike): void {
	void Promise.resolve()
		.then(() => session.dispose())
		.catch((error: unknown) => console.error("[subagent] Resumable session disposal failed", error));
}
