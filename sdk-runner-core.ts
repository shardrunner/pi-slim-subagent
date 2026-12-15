import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Usage } from "@earendil-works/pi-ai";
import type { PromptOptions } from "@earendil-works/pi-coding-agent";
import { isThinkingLevel, type ChildModel, type ThinkingLevel } from "./models.ts";

/** Every task gets the same deadline; the model cannot change it. */
export const DEFAULT_TIMEOUT_SECONDS = 3300;
export const MAX_TIMEOUT_SECONDS = DEFAULT_TIMEOUT_SECONDS;
/** A child that emits no event for this long is interrupted. */
export const STALL_TIMEOUT_SECONDS = 1200;
/** How long an interrupted child gets to write its status report. */
export const STATUS_REPORT_SECONDS = 120;
export const DEFAULT_STREAMING_UPDATE_DELAY_MS = 16;
export const DEFAULT_CLEANUP_GRACE_MS = 2_000;
export const RETAINED_MESSAGES_MAX_BYTES = 64 * 1024;
export const RETAINED_MESSAGES_MAX_COUNT = 32;
export const TRACE_MAX_ENTRIES = 128;

export interface TextBounds {
	maxBytes: number;
	/** Unset means no line limit. */
	maxLines?: number;
}

function canonicalDirectory(candidate: string, baseDir?: string): string {
	const resolved = path.resolve(baseDir ?? process.cwd(), candidate);
	let canonical: string;
	try {
		canonical = fs.realpathSync.native(resolved);
	} catch (error: unknown) {
		const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
		if (code === "ENOENT") throw new Error(`Child cwd does not exist: ${resolved}`);
		throw new Error(`Cannot resolve child cwd ${resolved}: ${errorText(error)}`);
	}
	try {
		if (!fs.statSync(canonical).isDirectory()) throw new Error(`Child cwd is not a directory: ${canonical}`);
	} catch (error: unknown) {
		if (error instanceof Error && error.message.startsWith("Child cwd is not a directory:")) throw error;
		throw new Error(`Cannot inspect child cwd ${canonical}: ${errorText(error)}`);
	}
	return canonical;
}

function hasProtectedPiResources(cwd: string, configDirName: string): boolean {
	const configDir = path.join(cwd, configDirName);
	return [
		path.join(configDir, "settings.json"),
		path.join(configDir, "extensions"),
		path.join(configDir, "skills"),
		path.join(configDir, "prompts"),
		path.join(configDir, "themes"),
		path.join(configDir, "SYSTEM.md"),
		path.join(configDir, "APPEND_SYSTEM.md"),
	].some((candidate) => fs.existsSync(candidate));
}

function projectSkillSearchBoundary(cwd: string): string {
	let current = cwd;
	while (true) {
		if (fs.existsSync(path.join(current, ".git"))) return current;
		const parent = path.dirname(current);
		if (parent === current) return current;
		current = parent;
	}
}

function hasProtectedProjectSkills(cwd: string): boolean {
	const boundary = projectSkillSearchBoundary(cwd);
	const globalSkills = path.resolve(os.homedir(), ".agents", "skills");
	let current = cwd;
	while (true) {
		const candidate = path.resolve(current, ".agents", "skills");
		if (candidate !== globalSkills && fs.existsSync(candidate)) return true;
		if (current === boundary) return false;
		const parent = path.dirname(current);
		if (parent === current) return false;
		current = parent;
	}
}

export function hasProtectedProjectResources(cwd: string, configDirName: string = ".pi"): boolean {
	return hasProtectedPiResources(cwd, configDirName) || hasProtectedProjectSkills(cwd);
}

/** Every child runs in the parent's cwd; its project resources load only when the project is trusted. */
export function validateChildCwd(cwd: string, projectTrusted: boolean, configDirName?: string): string {
	const childCwd = canonicalDirectory(cwd);
	if (!projectTrusted && hasProtectedProjectResources(childCwd, configDirName)) {
		throw new Error(
			`Child cwd contains protected project resources, but the current project is not trusted: ${childCwd}`,
		);
	}
	return childCwd;
}

export function normalizeTimeoutSeconds(value: number | undefined): number {
	const timeout = value ?? DEFAULT_TIMEOUT_SECONDS;
	if (!Number.isFinite(timeout) || timeout < 0 || timeout > MAX_TIMEOUT_SECONDS) {
		throw new Error(
			`timeoutSeconds must be a finite non-negative number; supported maximum is ${MAX_TIMEOUT_SECONDS} seconds`,
		);
	}
	return timeout;
}

export function normalizeStallSeconds(value: number | undefined): number {
	const stall = value ?? STALL_TIMEOUT_SECONDS;
	if (!Number.isFinite(stall) || stall < 0) throw new Error("stallSeconds must be a finite non-negative number");
	return stall;
}

/** What an interrupted child is asked, in the same session, before its result is returned. */
export function statusReportPrompt(cause: "timedOut" | "stalled", seconds: number): string {
	const reason =
		cause === "stalled"
			? `nothing happened for ${seconds} seconds, so the running step was cancelled`
			: `the task passed its ${seconds} second limit`;
	return `You were interrupted: ${reason}. Do not call any more tools. Reply now with a short status report for the agent that delegated this task: what is done, what is not, which files you changed, and what you were doing when interrupted.`;
}

export function normalizeDispatchTimeoutSeconds(value: number | undefined): number {
	const timeout = normalizeTimeoutSeconds(value);
	if (timeout === 0)
		throw new Error("timeoutSeconds must be a finite positive number; zero disables the required deadline");
	return timeout;
}

export interface SkillResource {
	filePath: string;
}

export interface SkillResourceResult<TSkill extends SkillResource = SkillResource, TDiagnostic = unknown> {
	skills: TSkill[];
	diagnostics: TDiagnostic[];
}

export interface UsageStats {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	costInput: number;
	costOutput: number;
	costCacheRead: number;
	costCacheWrite: number;
	contextTokens: number;
	turns: number;
}

export const FINAL_HANDOFF_MAX_BYTES = 24 * 1024;
export const COMBINED_HANDOFF_MAX_BYTES = 50 * 1024;
export function createEmptyUsage(): UsageStats {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		cost: 0,
		costInput: 0,
		costOutput: 0,
		costCacheRead: 0,
		costCacheWrite: 0,
		contextTokens: 0,
		turns: 0,
	};
}

export const SUBAGENT_CONTEXT_SYSTEM_PROMPT =
	"You are running as a subagent. Only your final message is returned to the agent that delegated this task, and nobody can answer questions while you work. Lead that message with the answer. Unless the task asks for more, leave out the task recap and the log of your steps, and report only findings, file paths, verification results and open issues.";

export function boundFinalHandoff(output: string): string {
	return boundText(output, { maxBytes: FINAL_HANDOFF_MAX_BYTES });
}

/** Return the largest UTF-8 prefix that fits without splitting a code point. */
export function truncateUtf8AtByteLimit(value: string, maxBytes: number): { text: string; byteLength: number } {
	if (!Number.isInteger(maxBytes) || maxBytes < 0) {
		throw new Error("UTF-8 byte limit must be a non-negative integer");
	}

	let index = 0;
	let byteLength = 0;
	while (index < value.length) {
		const first = value.charCodeAt(index);
		let codeUnits = 1;
		let codePointBytes: number;
		if (first >= 0xd800 && first <= 0xdbff && index + 1 < value.length) {
			const second = value.charCodeAt(index + 1);
			if (second >= 0xdc00 && second <= 0xdfff) {
				codeUnits = 2;
				codePointBytes = 4;
			} else {
				codePointBytes = 3;
			}
		} else if (first >= 0xd800 && first <= 0xdfff) {
			codePointBytes = 3;
		} else if (first <= 0x7f) {
			codePointBytes = 1;
		} else if (first <= 0x7ff) {
			codePointBytes = 2;
		} else {
			codePointBytes = 3;
		}

		if (byteLength + codePointBytes > maxBytes) break;
		byteLength += codePointBytes;
		index += codeUnits;
	}

	return { text: value.slice(0, index), byteLength };
}

export function boundText(value: string, bounds: TextBounds, marker = "[Output truncated.]"): string {
	if (!Number.isInteger(bounds.maxBytes) || bounds.maxBytes < 1) {
		throw new Error("Text maxBytes must be a positive integer");
	}
	const maxLines = bounds.maxLines ?? Number.POSITIVE_INFINITY;
	if (bounds.maxLines !== undefined && (!Number.isInteger(maxLines) || maxLines < 1)) {
		throw new Error("Text maxLines must be a positive integer");
	}
	// Bound the prefix before splitting, so oversized inputs do not allocate an unbounded line array.
	const byteBounded = truncateUtf8AtByteLimit(value, bounds.maxBytes).text;
	const lines = byteBounded.split("\n");
	if (byteBounded.length === value.length && lines.length <= maxLines) return value;

	if (maxLines === 1 || bounds.maxBytes <= Buffer.byteLength(marker, "utf8")) {
		return truncateUtf8AtByteLimit(marker, bounds.maxBytes).text;
	}
	const separator = maxLines === 2 ? "\n" : "\n\n";
	const contentBudget = Math.max(
		0,
		bounds.maxBytes - Buffer.byteLength(separator, "utf8") - Buffer.byteLength(marker, "utf8"),
	);
	const lineBudget = Math.max(1, maxLines - separator.length);
	const lineBounded = lines.slice(0, lineBudget).join("\n");
	const prefix = truncateUtf8AtByteLimit(lineBounded, contentBudget).text;
	return prefix ? `${prefix}${separator}${marker}` : marker;
}

export function sanitizeAssistantMessage(message: AgentMessage): AgentMessage {
	const content: unknown[] = [];
	let textBlock: { type: "text"; text: string } | undefined;
	let textTruncated = false;
	let toolCount = 0;
	if (Array.isArray(message.content)) {
		for (const part of message.content) {
			if (!part || typeof part !== "object") continue;
			const record = part as Record<string, unknown>;
			if (record.type === "text" && typeof record.text === "string") {
				if (textTruncated) continue;
				if (!textBlock) {
					textBlock = { type: "text", text: "" };
					content.push(textBlock);
				}
				const combined = textBlock.text + record.text;
				textBlock.text = boundFinalHandoff(combined);
				textTruncated = textBlock.text !== combined;
			} else if (record.type === "toolCall" && typeof record.name === "string" && toolCount < 32) {
				toolCount++;
				content.push({
					type: "toolCall",
					name: boundText(record.name, { maxBytes: 128, maxLines: 1 }),
					arguments: record.arguments ?? {},
				});
			}
		}
	}
	return { role: "assistant", content };
}

export interface AgentMessage {
	role: string;
	content?: unknown;
	[key: string]: unknown;
}

export interface AgentSessionEvent {
	type: string;
	[key: string]: unknown;
}

export interface SessionLike {
	subscribe(listener: (event: AgentSessionEvent) => void): () => void;
	prompt(text: string, options?: Pick<PromptOptions, "preflightResult">): Promise<void>;
	abort(): Promise<void>;
	dispose(): void | PromiseLike<void>;
}

export interface AgentSession extends SessionLike {}

export interface SdkTiming {
	setupMs: number;
	firstEventMs?: number;
	firstTextDeltaMs?: number;
	completionMs?: number;
	totalMs: number;
	timedOut: boolean;
}

export type SdkObservedPhase = "setup" | "provider" | "streaming" | "tool" | "cleanup";

export interface SdkTaskObserver {
	observeEvent(update: {
		phase: SdkObservedPhase;
		toolName?: string;
		clearTool?: boolean;
		thinkingLevel?: ThinkingLevel;
	}): void;
	appendOutput(delta: string): void;
	appendTrace?(entry: string): void;
	/** The live child session, once it exists, for viewing and steering the run. */
	attachSession?(session: SessionLike, control: SdkRunControl): void;
}

/** What an operator can do to a run beyond watching it. */
export interface SdkRunControl {
	/**
	 * Abort the child's current turn and prompt it with `text` instead. The run and its limits continue.
	 * Throws once the run is stopping.
	 */
	interrupt(text: string): void;
	/** Queue `text` for the child's next model request, after its current tool calls. Throws once the run is stopping. */
	steer(text: string): Promise<void>;
}

export interface SdkTaskRequest {
	model: ChildModel;
	task: string;
	cwd: string;
	thinkingLevel?: ThinkingLevel;
	timeoutSeconds?: number;
	/** Seconds without any child event before the run is interrupted; 0 disables. Default: STALL_TIMEOUT_SECONDS. */
	stallSeconds?: number;
	/** Seconds an interrupted child gets for its status report; 0 skips it. Default: STATUS_REPORT_SECONDS. */
	reportSeconds?: number;
	signal?: AbortSignal;
	observer?: SdkTaskObserver;
	/** Where a new child session writes its transcript. Unset keeps it in memory. */
	transcriptFile?: string;
	/** Internal only: an existing child session to prompt again instead of creating one. */
	session?: SessionLike;
	/**
	 * Called with everything a new child session bills, for as long as the session lives: across resumes, and
	 * for turns that finish after a timeout or abort returned. A resumed session keeps the callback it was
	 * created with; this one is then ignored.
	 */
	onUsage?: UsageCallback;
}

/** Model usage a child billed, in the form `pi.appendUsage()` takes. */
export interface UsageRecord {
	provider: string;
	model: string;
	usage: Usage;
}

export type UsageCallback = (record: UsageRecord) => void;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/**
 * What one child session event bills, counted as pi counts a session's own usage: an assistant reply, a
 * compaction summary (run on the child's model), or a usage entry such as cache warming.
 */
export function billedUsage(event: AgentSessionEvent, model: ChildModel): UsageRecord | undefined {
	if (event.type === "message_end" && isRecord(event.message) && event.message.role === "assistant") {
		const { provider, model: id, responseModel, usage } = event.message;
		if (typeof provider !== "string" || typeof id !== "string" || !isRecord(usage)) return undefined;
		return {
			provider,
			model: typeof responseModel === "string" ? responseModel : id,
			usage: usage as unknown as Usage,
		};
	}
	if (event.type === "compaction_end" && isRecord(event.result) && isRecord(event.result.usage)) {
		return { provider: model.provider, model: model.id, usage: event.result.usage as unknown as Usage };
	}
	if (event.type === "entry_appended" && isRecord(event.entry) && event.entry.type === "usage") {
		const { provider, model: id, usage } = event.entry;
		if (typeof provider !== "string" || typeof id !== "string" || !isRecord(usage)) return undefined;
		return { provider, model: id, usage: usage as unknown as Usage };
	}
	return undefined;
}

/** Report everything `session` bills to `onUsage` until it is disposed. */
export function subscribeUsage(session: SessionLike, model: ChildModel, onUsage: UsageCallback): void {
	session.subscribe((event) => {
		const record = billedUsage(event, model);
		// Failed attempts that billed nothing, such as retried provider errors, would only add empty entries.
		if (record === undefined || (record.usage.totalTokens === 0 && record.usage.cost?.total === 0)) return;
		try {
			onUsage(record);
		} catch (error: unknown) {
			// A child event listener must not throw into the child's run.
			console.error(`[subagent] Recording child usage failed: ${errorText(error)}`);
		}
	});
}

export type SdkCancellationCause = "aborted" | "timedOut" | "stalled";

export interface SdkTimerApi {
	setTimeout(callback: () => void, delayMs: number): unknown;
	clearTimeout(handle: unknown): void;
}

export interface SdkTaskCancellation {
	readonly cause: SdkCancellationCause | undefined;
	readonly cancellation: Promise<SdkCancellationCause>;
	readonly cleanupErrors: readonly string[];
	request(cause: SdkCancellationCause): Promise<void>;
	/** Record child activity, restarting the stall countdown. */
	touch(): void;
	attachSession(session: SessionLike): void;
	waitForAbort(): Promise<void>;
	disposeSession(session: SessionLike): Promise<void>;
	cleanup(): void;
}

const SYSTEM_TIMER_API: SdkTimerApi = {
	setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
	clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export function createSdkTaskCancellation(
	request: Pick<SdkTaskRequest, "signal" | "timeoutSeconds" | "stallSeconds">,
	timerApi: SdkTimerApi = SYSTEM_TIMER_API,
): SdkTaskCancellation {
	const timeoutSeconds = normalizeTimeoutSeconds(request.timeoutSeconds);
	const stallMs = normalizeStallSeconds(request.stallSeconds) * 1000;
	let lastActivityAt = Date.now();
	let stallTimer: ReturnType<typeof setTimeout> | undefined;
	let active = true;
	let cancellationCause: SdkCancellationCause | undefined;
	let attachedSession: SessionLike | undefined;
	let disposedSession: SessionLike | undefined;
	let abortPromise: Promise<void> | undefined;
	let timerHandle: unknown;
	let timerScheduled = false;
	let abortListener: (() => void) | undefined;
	const cleanupErrors: string[] = [];
	let resolveCancellation!: (cause: SdkCancellationCause) => void;
	const cancellation = new Promise<SdkCancellationCause>((resolve) => {
		resolveCancellation = resolve;
	});

	const recordCleanupError = (operation: string, error: unknown) => {
		cleanupErrors.push(`${operation}: ${errorText(error)}`);
	};

	const abortAttachedSession = (): Promise<void> => {
		if (!attachedSession || abortPromise) return abortPromise ?? Promise.resolve();
		abortPromise = Promise.resolve()
			.then(() => attachedSession?.abort())
			.catch((error: unknown) => {
				recordCleanupError("session.abort()", error);
			});
		return abortPromise;
	};

	const requestCancellation = (cause: SdkCancellationCause): Promise<void> => {
		if (cancellationCause) return abortPromise ?? Promise.resolve();
		if (!active) return Promise.resolve();
		cancellationCause = cause;
		resolveCancellation(cause);
		return abortAttachedSession();
	};

	abortListener = () => {
		void requestCancellation("aborted");
	};
	if (request.signal) {
		request.signal.addEventListener("abort", abortListener, { once: true });
		if (request.signal.aborted) void requestCancellation("aborted");
	}
	if (!cancellationCause && timeoutSeconds > 0) {
		try {
			const handle = timerApi.setTimeout(() => {
				void requestCancellation("timedOut");
			}, timeoutSeconds * 1000);
			timerHandle = handle;
			timerScheduled = true;
		} catch (error: unknown) {
			let listenerRollbackError: unknown;
			if (request.signal && abortListener) {
				const listener = abortListener;
				abortListener = undefined;
				try {
					request.signal.removeEventListener("abort", listener);
				} catch (rollbackError: unknown) {
					listenerRollbackError = rollbackError;
				}
			}
			if (listenerRollbackError !== undefined) {
				throw new Error(
					`${errorText(error)}; removeEventListener() rollback failed: ${errorText(listenerRollbackError)}`,
				);
			}
			throw error;
		}
	}

	// Activity only moves a timestamp; the timer re-arms for the remainder when it fires.
	const armStallTimer = (delayMs: number): void => {
		stallTimer = setTimeout(() => {
			const remainingMs = lastActivityAt + stallMs - Date.now();
			if (remainingMs > 0) armStallTimer(remainingMs);
			else void requestCancellation("stalled");
		}, delayMs);
		stallTimer.unref();
	};
	if (!cancellationCause && stallMs > 0) armStallTimer(stallMs);

	const attachSession = (session: SessionLike): void => {
		if (attachedSession && attachedSession !== session) {
			throw new Error("A task cancellation state cannot manage multiple sessions");
		}
		attachedSession = session;
		if (cancellationCause) void abortAttachedSession();
	};

	const waitForAbort = (): Promise<void> => abortPromise ?? Promise.resolve();

	const cleanup = (): void => {
		if (!active) return;
		active = false;
		clearTimeout(stallTimer);
		if (timerScheduled) {
			timerScheduled = false;
			const handle = timerHandle;
			timerHandle = undefined;
			try {
				timerApi.clearTimeout(handle);
			} catch (error: unknown) {
				recordCleanupError("clearTimeout()", error);
			}
		}
		if (request.signal && abortListener) {
			const listener = abortListener;
			abortListener = undefined;
			try {
				request.signal.removeEventListener("abort", listener);
			} catch (error: unknown) {
				recordCleanupError("removeEventListener()", error);
			}
		}
	};

	const disposeSession = async (session: SessionLike): Promise<void> => {
		attachSession(session);
		cleanup();
		try {
			await waitForAbort();
		} finally {
			if (disposedSession === session) return;
			disposedSession = session;
			try {
				await session.dispose();
			} catch (error: unknown) {
				recordCleanupError("session.dispose()", error);
			}
		}
	};

	return {
		get cause() {
			return cancellationCause;
		},
		cancellation,
		cleanupErrors,
		request: requestCancellation,
		touch: () => {
			lastActivityAt = Date.now();
		},
		attachSession,
		waitForAbort,
		disposeSession,
		cleanup,
	};
}

export interface SdkTaskResult {
	exitCode: number;
	/** Sanitized finalized assistant text and tool names; never raw tool results, arguments, or thinking. */
	messages: AgentMessage[];
	/** Bounded metadata-only observability trace; no tool arguments/results or reasoning text. */
	trace: string[];
	streamingText?: string;
	/** Internal only: the untruncated final assistant text, set only when `messages` holds a truncated copy. */
	fullOutput?: string;
	progress?: SdkProgress;
	usage: UsageStats;
	model?: string;
	stopReason?: string;
	errorMessage?: string;
	cleanupError?: string;
	/** Internal only. Unsettled work stays in the run registry until this resolves. */
	settlement?: Promise<void>;
	/** Internal only: the live child session, which the caller now owns. Usable once `settlement`, if any, resolves. */
	session?: SessionLike;
	timedOut: boolean;
	/** Set when the run was interrupted for inactivity: the stall limit that passed. `timedOut` is then true too. */
	stalledAfterSeconds?: number;
	aborted: boolean;
	/** Set when the operator steered or interrupted the child during this run. */
	operatorIntervened?: true;
	/** The child session's thinking level, once known. */
	thinkingLevel?: ThinkingLevel;
	timing: SdkTiming;
}

export interface SdkProgress {
	type: "tool_execution_start" | "tool_execution_update" | "tool_execution_end";
	toolCallId?: string;
	toolName?: string;
	args?: string;
	partialResult?: string;
	result?: string;
	isError?: boolean;
}

export interface SdkTaskUpdate extends SdkTaskResult {
	text?: string;
	progress?: SdkProgress;
}

export type SdkTaskUpdateCallback = (update: SdkTaskUpdate) => void;

export interface SdkTaskCollectorOptions {
	startedAt?: number;
	setupMs?: number;
	cancellation?: SdkTaskCancellation;
	timerApi?: SdkTimerApi;
	now?: () => number;
	streamingUpdateDelayMs?: number;
	cleanupGraceMs?: number;
	onCleanupDiagnostic?: (message: string) => void;
}

export interface SdkRunnerServices<TModelRuntime = unknown> {
	modelRuntime: TModelRuntime;
}

function copyUsage(usage: UsageStats): UsageStats {
	return { ...usage };
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function numberValue(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function messageUsage(message: AgentMessage): Record<string, unknown> | undefined {
	return message.usage && typeof message.usage === "object" ? (message.usage as Record<string, unknown>) : undefined;
}

function createTaskResult(startedAt: number, setupMs: number, now: () => number): SdkTaskResult {
	return {
		exitCode: 0,
		messages: [],
		trace: [],
		usage: createEmptyUsage(),
		timedOut: false,
		aborted: false,
		timing: {
			setupMs,
			totalMs: Math.max(0, now() - startedAt),
			timedOut: false,
		},
	};
}

/** Wait only for a bounded grace period; retain the original promise for eventual cleanup. */
async function settlesWithin(promise: Promise<unknown>, milliseconds: number): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise.then(
				() => true,
				() => true,
			),
			new Promise<boolean>((resolve) => {
				timer = setTimeout(() => resolve(false), milliseconds);
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

export async function collectSdkTask(
	request: SdkTaskRequest,
	session: SessionLike,
	onUpdate?: SdkTaskUpdateCallback,
	options: SdkTaskCollectorOptions = {},
): Promise<SdkTaskResult> {
	const now = options.now ?? (() => performance.now());
	const startedAt = options.startedAt ?? now();
	const setupMs = options.setupMs ?? 0;
	const result = createTaskResult(startedAt, setupMs, now);
	const timerApi = options.timerApi ?? SYSTEM_TIMER_API;
	const streamingUpdateDelayMs = options.streamingUpdateDelayMs ?? DEFAULT_STREAMING_UPDATE_DELAY_MS;
	let closed = false;
	let unsubscribe: (() => void) | undefined;
	let streamingText = "";
	let streamingTruncated = false;
	let observedOutputInMessage = false;
	let reasoningTraceActive = false;
	let lastEmittedStreamingText: string | undefined;
	let streamingUpdatePending = false;
	let streamingTimerScheduled = false;
	let streamingTimerHandle: unknown;
	let promptStartedAt: number | undefined;
	let primaryError: unknown;
	let observerError: unknown;
	const cleanupErrors: string[] = [];
	let cancellation: SdkTaskCancellation | undefined;
	let pendingPrompt: Promise<unknown> | undefined;
	/** An operator message waiting to replace the child's current turn, and what wakes the run loop for it. */
	let interruptText: string | undefined;
	let wakeForInterrupt: (() => void) | undefined;
	const control: SdkRunControl = {
		interrupt: (text) => {
			if (closed || cancellation?.cause) throw new Error("This subagent is stopping; nothing was sent");
			interruptText = interruptText === undefined ? text : `${interruptText}\n\n${text}`;
			result.operatorIntervened = true;
			wakeForInterrupt?.();
		},
		steer: async (text) => {
			if (closed || cancellation?.cause) throw new Error("This subagent is stopping; nothing was sent");
			const { steer } = session as SessionLike & { steer?: (text: string) => Promise<unknown> };
			if (typeof steer !== "function") throw new Error("This subagent's session cannot be steered");
			await steer.call(session, text);
			result.operatorIntervened = true;
		},
	};
	const cleanupGraceMs = options.cleanupGraceMs ?? DEFAULT_CLEANUP_GRACE_MS;
	if (!Number.isFinite(cleanupGraceMs) || cleanupGraceMs < 0)
		throw new Error("cleanupGraceMs must be finite and non-negative");
	const diagnose = (message: string) => {
		try {
			(options.onCleanupDiagnostic ?? console.error)(`[subagent] ${message}`);
		} catch {
			/* isolated diagnostic sink */
		}
	};

	const observeEvent = (update: Parameters<NonNullable<SdkTaskRequest["observer"]>["observeEvent"]>[0]) => {
		try {
			request.observer?.observeEvent(update);
		} catch (error: unknown) {
			observerError ??= error;
		}
	};

	// The session's live level: the requested one as pi clamped it to the model, else the settings default or, when resumed, its last level.
	const thinkingLevel = (session as { thinkingLevel?: unknown }).thinkingLevel;
	if (isThinkingLevel(thinkingLevel)) {
		result.thinkingLevel = thinkingLevel;
		observeEvent({ phase: "setup", thinkingLevel });
	}

	const appendObservedOutput = (delta: string) => {
		try {
			request.observer?.appendOutput(delta);
		} catch (error: unknown) {
			observerError ??= error;
		}
	};

	const appendTrace = (entry: string) => {
		// Entries are short fixed phrases around a bounded tool name, so only their count needs a cap.
		result.trace.push(entry);
		if (result.trace.length > TRACE_MAX_ENTRIES) result.trace.shift();
		try {
			request.observer?.appendTrace?.(entry);
		} catch (error: unknown) {
			observerError ??= error;
		}
	};

	const refreshTiming = () => {
		result.timing.totalMs = Math.max(0, now() - startedAt);
		result.timing.timedOut = result.timedOut;
	};

	const snapshot = (text?: string, progress?: SdkProgress): SdkTaskUpdate => {
		refreshTiming();
		return {
			...result,
			messages: [...result.messages],
			trace: [...result.trace],
			usage: copyUsage(result.usage),
			timing: { ...result.timing },
			...(text === undefined ? {} : { text }),
			...(progress === undefined ? {} : { progress }),
		};
	};

	const emitUpdate = (text?: string, progress?: SdkProgress) => {
		if (!closed && !cancellation?.cause && onUpdate) onUpdate(snapshot(text, progress));
	};

	const clearStreamingTimer = () => {
		if (!streamingTimerScheduled) return;
		streamingTimerScheduled = false;
		const handle = streamingTimerHandle;
		streamingTimerHandle = undefined;
		try {
			timerApi.clearTimeout(handle);
		} catch (error: unknown) {
			cleanupErrors.push(`clearTimeout(): ${errorText(error)}`);
		}
	};

	const flushStreamingUpdate = () => {
		clearStreamingTimer();
		if (!streamingUpdatePending) return;
		streamingUpdatePending = false;
		if (closed || cancellation?.cause || !onUpdate || streamingText === lastEmittedStreamingText) return;
		lastEmittedStreamingText = streamingText;
		onUpdate(snapshot(streamingText));
	};

	const scheduleStreamingUpdate = () => {
		if (streamingTimerScheduled || !onUpdate || streamingUpdateDelayMs <= 0) return;
		streamingTimerScheduled = true;
		try {
			streamingTimerHandle = timerApi.setTimeout(() => {
				streamingTimerScheduled = false;
				streamingTimerHandle = undefined;
				if (!streamingUpdatePending || closed || cancellation?.cause || !onUpdate) return;
				streamingUpdatePending = false;
				if (streamingText === lastEmittedStreamingText) return;
				lastEmittedStreamingText = streamingText;
				onUpdate(snapshot(streamingText));
			}, streamingUpdateDelayMs);
		} catch (error: unknown) {
			streamingTimerScheduled = false;
			streamingTimerHandle = undefined;
			throw error;
		}
	};

	const emitStreamingText = () => {
		result.streamingText = streamingText;
		if (closed || cancellation?.cause || !onUpdate) return;
		if (lastEmittedStreamingText === undefined) {
			lastEmittedStreamingText = streamingText;
			onUpdate(snapshot(streamingText));
			return;
		}
		if (streamingText === lastEmittedStreamingText) return;
		streamingUpdatePending = true;
		if (streamingUpdateDelayMs <= 0) flushStreamingUpdate();
		else scheduleStreamingUpdate();
	};

	const recordFirstEvent = () => {
		if (result.timing.firstEventMs === undefined && promptStartedAt !== undefined) {
			result.timing.firstEventMs = Math.max(0, now() - promptStartedAt);
		}
	};

	const recordAssistantMessage = (message: AgentMessage) => {
		result.usage.turns++;
		const usage = messageUsage(message);
		if (usage) {
			result.usage.input += numberValue(usage.input);
			result.usage.output += numberValue(usage.output);
			result.usage.cacheRead += numberValue(usage.cacheRead);
			result.usage.cacheWrite += numberValue(usage.cacheWrite);
			const cost = usage.cost;
			if (typeof cost === "number") result.usage.cost += numberValue(cost);
			else if (cost && typeof cost === "object") {
				const values = cost as Record<string, unknown>;
				const inputCost = numberValue(values.input);
				const outputCost = numberValue(values.output);
				const cacheReadCost = numberValue(values.cacheRead);
				const cacheWriteCost = numberValue(values.cacheWrite);
				result.usage.costInput += inputCost;
				result.usage.costOutput += outputCost;
				result.usage.costCacheRead += cacheReadCost;
				result.usage.costCacheWrite += cacheWriteCost;
				result.usage.cost += numberValue(values.total) || inputCost + outputCost + cacheReadCost + cacheWriteCost;
			}
			result.usage.contextTokens = numberValue(usage.totalTokens);
		}
		if (typeof message.model === "string") result.model = message.model;
		if (typeof message.stopReason === "string") result.stopReason = message.stopReason;
		if (typeof message.errorMessage === "string") result.errorMessage = message.errorMessage;
		else result.errorMessage = undefined;
	};

	/** A short, single-line hint of what a tool call is doing: its command, path or first text argument. */
	const describeToolArgs = (args: unknown): string => {
		if (!args || typeof args !== "object") return "";
		const values = args as Record<string, unknown>;
		const value = [values.command, values.path, values.file_path, ...Object.values(values)].find(
			(candidate): candidate is string => typeof candidate === "string" && candidate.trim().length > 0,
		);
		if (value === undefined) return "";
		const line = value.trim().split("\n", 1)[0];
		return ` — ${line.length > 120 ? `${line.slice(0, 120)}…` : line}`;
	};

	/** Give a child interrupted by a deadline one bounded turn to say where it stopped. */
	const requestStatusReport = async (cause: "timedOut" | "stalled") => {
		const reportSeconds = request.reportSeconds ?? STATUS_REPORT_SECONDS;
		if (reportSeconds <= 0 || request.signal?.aborted) return;
		// The interrupted turn must have stopped before the session can take another prompt.
		if (!(await settlesWithin(cancellation!.waitForAbort(), cleanupGraceMs))) return;
		appendTrace("interrupted; status report requested");
		const limitSeconds =
			cause === "stalled"
				? normalizeStallSeconds(request.stallSeconds)
				: normalizeTimeoutSeconds(request.timeoutSeconds);
		const report = Promise.resolve()
			.then(() =>
				session.prompt(statusReportPrompt(cause, limitSeconds), {
					preflightResult: (disposition) => {
						if (disposition !== "started") throw new Error(`Status report prompt was ${disposition}`);
					},
				}),
			)
			.catch((error: unknown) => diagnose(`status report: ${errorText(error)}`));
		let timer: ReturnType<typeof setTimeout> | undefined;
		let onAbort: (() => void) | undefined;
		const stop = new Promise<"stop">((resolve) => {
			timer = setTimeout(() => resolve("stop"), reportSeconds * 1000);
			onAbort = () => resolve("stop");
			request.signal?.addEventListener("abort", onAbort, { once: true });
		});
		try {
			if ((await Promise.race([report.then(() => "done" as const), stop])) === "done") return;
			const stopped = Promise.all([
				report,
				Promise.resolve()
					.then(() => session.abort())
					.catch((error: unknown) => diagnose(`status report abort: ${errorText(error)}`)),
			]);
			if (!(await settlesWithin(stopped, cleanupGraceMs))) pendingPrompt = stopped;
		} finally {
			clearTimeout(timer);
			if (onAbort) request.signal?.removeEventListener("abort", onAbort);
		}
	};

	const handleEvent = (event: AgentSessionEvent) => {
		if (closed) return;
		cancellation?.touch();
		recordFirstEvent();

		if (event.type === "tool_execution_start" || event.type === "tool_execution_update") {
			observeEvent({
				phase: "tool",
				...(typeof event.toolName === "string" ? { toolName: event.toolName } : {}),
			});
		} else if (event.type === "tool_execution_end") {
			observeEvent({ phase: "provider", clearTool: true });
		} else if (event.type === "message_start" || event.type === "message_update") {
			observeEvent({ phase: "streaming" });
		} else if (event.type === "agent_end") {
			observeEvent({ phase: "cleanup", clearTool: true });
		} else {
			observeEvent({ phase: "provider" });
		}

		if (event.type === "message_start") {
			const message = event.message as AgentMessage | undefined;
			if (message?.role === "assistant") {
				flushStreamingUpdate();
				streamingText = "";
				streamingTruncated = false;
				observedOutputInMessage = false;
				reasoningTraceActive = false;
				lastEmittedStreamingText = undefined;
				result.streamingText = undefined;
				result.fullOutput = undefined;
			}
			return;
		}

		if (event.type === "message_update") {
			if (cancellation?.cause) return;
			const assistantMessageEvent = event.assistantMessageEvent as Record<string, unknown> | undefined;
			if (assistantMessageEvent?.type === "thinking_delta") {
				if (!reasoningTraceActive) {
					reasoningTraceActive = true;
					appendTrace("reasoning active");
					emitUpdate();
				}
				return;
			}
			const delta =
				assistantMessageEvent?.type === "text_delta"
					? (assistantMessageEvent.delta ?? assistantMessageEvent.text_delta ?? assistantMessageEvent.text)
					: typeof event.text_delta === "string"
						? event.text_delta
						: typeof event.delta === "string"
							? event.delta
							: undefined;
			if (typeof delta === "string" && delta.length > 0) {
				appendObservedOutput(delta);
				observedOutputInMessage = true;
				if (result.timing.firstTextDeltaMs === undefined && promptStartedAt !== undefined) {
					result.timing.firstTextDeltaMs = Math.max(0, now() - promptStartedAt);
				}
				if (!streamingTruncated) {
					const combined = streamingText + delta;
					streamingText = boundFinalHandoff(combined);
					streamingTruncated = streamingText !== combined;
				}
				emitStreamingText();
			}
			return;
		}

		if (event.type === "message_end") {
			const message = event.message as AgentMessage | undefined;
			if (!message || typeof message.role !== "string") return;
			if (message.role === "assistant") {
				flushStreamingUpdate();
				const finalizedText = Array.isArray(message.content)
					? message.content
							.filter((part): part is { type: "text"; text: string } =>
								Boolean(
									part &&
										typeof part === "object" &&
										(part as Record<string, unknown>).type === "text" &&
										typeof (part as Record<string, unknown>).text === "string",
								),
							)
							.map((part) => part.text)
							.join("")
					: "";
				if (!observedOutputInMessage && finalizedText) appendObservedOutput(finalizedText);
				recordAssistantMessage(message);
				result.messages.push(sanitizeAssistantMessage(message));
				result.fullOutput = boundFinalHandoff(finalizedText) === finalizedText ? undefined : finalizedText;
				while (
					result.messages.length > 1 &&
					(result.messages.length > RETAINED_MESSAGES_MAX_COUNT ||
						Buffer.byteLength(JSON.stringify(result.messages), "utf8") > RETAINED_MESSAGES_MAX_BYTES)
				)
					result.messages.shift();
				streamingText = "";
				streamingTruncated = false;
				lastEmittedStreamingText = undefined;
				result.streamingText = undefined;
				emitUpdate();
			}
			return;
		}

		if (event.type === "tool_result_end") return;

		if (
			event.type === "tool_execution_start" ||
			event.type === "tool_execution_update" ||
			event.type === "tool_execution_end"
		) {
			const toolName = boundText(typeof event.toolName === "string" ? event.toolName : "unknown", {
				maxBytes: 128,
				maxLines: 1,
			});
			// Output updates arrive many times per call and say nothing new, so only the start and end are traced.
			if (event.type === "tool_execution_start")
				appendTrace(`tool started: ${toolName}${describeToolArgs(event.args)}`);
			else if (event.type === "tool_execution_end")
				appendTrace(`tool ${event.isError === true ? "failed" : "completed"}: ${toolName}`);
			const progress: SdkProgress = {
				type: event.type,
				...(typeof event.toolCallId === "string" ? { toolCallId: event.toolCallId } : {}),
				...(typeof event.toolName === "string" ? { toolName: event.toolName } : {}),

				...(typeof event.isError === "boolean" ? { isError: event.isError } : {}),
			};
			result.progress = progress;
			if (!cancellation?.cause) emitUpdate(undefined, progress);
			return;
		}
	};

	try {
		cancellation = options.cancellation ?? createSdkTaskCancellation(request, options.timerApi);
		cancellation.attachSession(session);
		unsubscribe = session.subscribe(handleEvent);
		try {
			request.observer?.attachSession?.(session, control);
		} catch (error: unknown) {
			observerError ??= error;
		}
		observeEvent({ phase: "provider" });
		if (cancellation.cause) {
			/* Do not start an already cancelled prompt. */
		} else {
			promptStartedAt = now();
			try {
				const cancelled = cancellation.cancellation.then(() => "cancelled" as const);
				let text = `Task: ${request.task}`;
				// One prompt per pass: the task first, then each message an operator interrupts the child with.
				for (;;) {
					const prompt = Promise.resolve().then(() =>
						session.prompt(text, {
							preflightResult: (disposition) => {
								if (disposition !== "started") {
									throw new Error(`Subagent prompt was ${disposition}; expected started`);
								}
								// SDK abort only affects existing work. Preparation (auth/compaction) can
								// finish later, even after we returned a failure with pending settlement.
								// Pi calls this synchronously before starting the accepted agent run.
								if (cancellation?.cause) throw new Error("Subagent cancelled during prompt preparation");
							},
						}),
					);
					const interrupted = new Promise<"interrupted">((resolve) => {
						wakeForInterrupt = () => resolve("interrupted");
						if (interruptText !== undefined) resolve("interrupted");
					});
					let outcome = await Promise.race([prompt.then(() => "done" as const), cancelled, interrupted]);
					if (outcome === "interrupted") {
						appendTrace("interrupted by the user");
						// The turn must have stopped before the session takes the operator's message. A turn that
						// will not stop leaves the run to its stall limit.
						const stopped = Promise.all([
							prompt.catch(() => undefined),
							Promise.resolve()
								.then(() => session.abort())
								.catch((error: unknown) => diagnose(`interrupt abort: ${errorText(error)}`)),
						]);
						outcome = await Promise.race([stopped.then(() => "done" as const), cancelled]);
					} else if (outcome === "done") await prompt;
					if (outcome === "done" && interruptText !== undefined) {
						// Also reached when the turn ended by itself just as the message arrived: it is still delivered.
						text = interruptText;
						interruptText = undefined;
						continue;
					}
					if (outcome === "cancelled") {
						if (!(await settlesWithin(prompt, cleanupGraceMs))) pendingPrompt = prompt;
						else {
							await prompt;
							const cause = cancellation.cause;
							if (cause !== undefined && cause !== "aborted") await requestStatusReport(cause);
						}
					}
					break;
				}
			} finally {
				flushStreamingUpdate();
				result.timing.completionMs ??= Math.max(0, now() - promptStartedAt);
			}
		}
	} catch (error: unknown) {
		primaryError = error;
	} finally {
		observeEvent({ phase: "cleanup", clearTool: true });
		closed = true;
		streamingUpdatePending = false;
		clearStreamingTimer();
		if (cancellation) cancellation.cleanup();
		if (unsubscribe) {
			try {
				unsubscribe();
			} catch (error: unknown) {
				cleanupErrors.push(`unsubscribe(): ${errorText(error)}`);
			}
			unsubscribe = undefined;
		}
		// The session is never disposed here: the caller owns it and may prompt it again.
		const cleanup = async () => {
			// It is only usable once its prompt and any requested abort have stopped mutating it.
			if (pendingPrompt) await pendingPrompt.catch(() => undefined);
			await cancellation?.waitForAbort();
		};
		const cleanupPromise = cleanup().catch((error: unknown) => {
			diagnose(`session cleanup: ${errorText(error)}`);
		});
		result.session = session;
		if (!pendingPrompt && (await settlesWithin(cleanupPromise, cleanupGraceMs))) {
			if (cancellation) cleanupErrors.push(...cancellation.cleanupErrors);
		} else {
			result.settlement = cleanupPromise.then(() => {
				for (const error of cancellation?.cleanupErrors ?? []) diagnose(error);
			});
			cleanupErrors.push(
				"Child cleanup is still pending; it stays listed in /agents until it settles. Restart Pi if it never does.",
			);
		}
	}

	if (primaryError === undefined && observerError !== undefined) primaryError = observerError;
	if (cancellation?.cause === "aborted") {
		result.aborted = true;
		result.timedOut = false;
	} else if (cancellation?.cause === "timedOut" || cancellation?.cause === "stalled") {
		result.aborted = false;
		result.timedOut = true;
		if (cancellation.cause === "stalled") result.stalledAfterSeconds = normalizeStallSeconds(request.stallSeconds);
	}
	if (primaryError !== undefined) {
		if (!result.errorMessage) result.errorMessage = errorText(primaryError);
		if (!result.stopReason || result.stopReason === "stop") result.stopReason = "error";
	}
	if (result.aborted) result.stopReason = "aborted";
	else if (result.timedOut) result.stopReason = "timeout";
	if (cleanupErrors.length > 0) {
		result.cleanupError = cleanupErrors.join("; ");
		if (!result.errorMessage) result.errorMessage = result.cleanupError;
		if (!result.stopReason || result.stopReason === "stop") result.stopReason = "error";
	}
	if (
		result.stopReason === "error" ||
		result.stopReason === "length" ||
		result.stopReason === "aborted" ||
		result.stopReason === "timeout"
	) {
		result.exitCode = 1;
	}
	refreshTiming();
	return result;
}

export function disableSkills<TSkill extends SkillResource, TDiagnostic>(
	current: SkillResourceResult<TSkill, TDiagnostic>,
): SkillResourceResult<TSkill, TDiagnostic> {
	return {
		...current,
		skills: [],
	};
}
