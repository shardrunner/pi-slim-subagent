import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { ChildModel } from "./models.ts";
import type { SessionLike } from "./sdk-runner-core.ts";

export const RESUMABLE_SESSION_TTL_MS = 55 * 60 * 1000;

export interface ResumableSession {
	model: ChildModel;
	session: SessionLike;
}

export interface ResumableSessionsOptions {
	ttlMs?: number;
	createId?: () => string;
	/** A directory this instance owns, created on first use: each child writes `<id>.jsonl` there. Unset keeps sessions in memory. */
	transcriptDir?: string;
}

/**
 * Live child sessions the parent can prompt again. They belong to this extension instance: each is
 * disposed one TTL after its last use, and all of them when the instance shuts down. A session's
 * transcript file is deleted with it.
 */
export class ResumableSessions {
	readonly #idle = new Map<string, { entry: ResumableSession; timer: ReturnType<typeof setTimeout> }>();
	readonly #running = new Set<string>();
	readonly #ttlMs: number;
	readonly #createId: () => string;
	readonly #transcriptDir: string | undefined;
	#closed = false;

	constructor(options: ResumableSessionsOptions = {}) {
		this.#ttlMs = options.ttlMs ?? RESUMABLE_SESSION_TTL_MS;
		this.#createId = options.createId ?? (() => randomBytes(3).toString("hex"));
		this.#transcriptDir = options.transcriptDir;
	}

	/** Where the child with this id writes its transcript. */
	transcriptFile(id: string): string | undefined {
		// After shutdown the directory is gone for good; a late child keeps its session in memory.
		if (this.#transcriptDir === undefined || this.#closed) return undefined;
		mkdirSync(this.#transcriptDir, { recursive: true, mode: 0o700 });
		return join(this.#transcriptDir, `${id}.jsonl`);
	}

	/** The model an idle session runs on; undefined for an id that is unknown or running. */
	modelOf(id: string): ChildModel | undefined {
		return this.#idle.get(id)?.entry.model;
	}

	/** Take a session out for a run. It stays unavailable until `put` back. */
	checkout(id: string): ResumableSession {
		if (this.#running.has(id)) throw new Error(`Subagent "${id}" is still running; wait for it before resuming`);
		const idle = this.#idle.get(id);
		if (!idle) {
			throw new Error(
				`Unknown subagent id "${id}". Subagents can be resumed only from the session that started them, within 55 minutes of their last use, and not after a reload.`,
			);
		}
		clearTimeout(idle.timer);
		this.#idle.delete(id);
		this.#running.add(id);
		return idle.entry;
	}

	/** Reserve an id for a session that is still cleaning up; it reads as running until `put`. */
	reserve(): string {
		let id = this.#createId();
		while (this.#idle.has(id) || this.#running.has(id)) id = this.#createId();
		this.#running.add(id);
		return id;
	}

	/** Give up a reserved id whose child never got a session. */
	release(id: string): void {
		this.#running.delete(id);
	}

	/** Store a session after a run and restart its expiry. Returns its id, or undefined after shutdown. */
	put(entry: ResumableSession, id: string = this.reserve()): string | undefined {
		this.#running.delete(id);
		if (this.#closed) {
			dispose(entry.session);
			return undefined;
		}
		const timer = setTimeout(() => {
			this.#idle.delete(id);
			dispose(entry.session);
			if (this.#transcriptDir !== undefined) rmSync(join(this.#transcriptDir, `${id}.jsonl`), { force: true });
		}, this.#ttlMs);
		timer.unref();
		this.#idle.set(id, { entry, timer });
		return id;
	}

	shutdown(): void {
		this.#closed = true;
		for (const { entry, timer } of this.#idle.values()) {
			clearTimeout(timer);
			dispose(entry.session);
		}
		this.#idle.clear();
		if (this.#transcriptDir !== undefined) rmSync(this.#transcriptDir, { recursive: true, force: true });
	}
}

function dispose(session: SessionLike): void {
	void Promise.resolve()
		.then(() => session.dispose())
		.catch((error: unknown) => console.error("[subagent] Resumable session disposal failed", error));
}
