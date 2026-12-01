import { sharedScheduler, type RunScheduler, type RunSlot } from "./scheduler.ts";
import type { ResumableSession } from "./resumable-sessions.ts";
import { modelReference, type ChildModel, type ThinkingLevel } from "./models.ts";
import {
	normalizeDispatchTimeoutSeconds,
	createEmptyUsage,
	type AgentMessage,
	type SdkTaskObserver,
	type SdkTaskRequest,
	type SdkTaskResult,
	type SdkTaskUpdate,
	type SdkTaskUpdateCallback,
	type SessionLike,
	type SdkTiming,
} from "./sdk-runner-core.ts";
import {
	preferCurrentStreamingText,
	runSdkTask,
	type SdkRunnerServices,
	type SdkRunnerServicesSource,
} from "./sdk-runner.ts";

export const MAX_CONCURRENCY = 4;
export type RunState = "queued" | "running" | "succeeded" | "failed" | "cancelled";

export interface SingleResult {
	state: RunState;
	/** Internal only; never serialize into tool details. */
	settlement?: Promise<void>;
	/** The `provider/id` reference of the model this child was dispatched on. */
	requestedModel: string;
	task: string;
	exitCode: number;
	messages: AgentMessage[];
	trace?: string[];
	usage: SdkTaskResult["usage"];
	model?: string;
	stopReason?: string;
	errorMessage?: string;
	cleanupError?: string;
	timedOut: boolean;
	/** Set when the child was interrupted for inactivity: the stall limit that passed. */
	stalledAfterSeconds?: number;
	aborted: boolean;
	/** Set when the operator steered or interrupted the child during this run. */
	operatorIntervened?: true;
	timeoutSeconds: number;
	timing: SdkTiming;
	/** The child's thinking level: the requested one until the session reports its live level. */
	thinkingLevel?: ThinkingLevel;
	/** Wall-clock (`Date.now()`) time the child started running, after any wait for a slot. */
	startedAt?: number;
	/** Wall-clock (`Date.now()`) time the child's latest turn ended. */
	lastTurnAt?: number;
	streamingText?: string;
	/** Internal only; never serialize into tool details. */
	fullOutput?: SdkTaskResult["fullOutput"];
	progress?: SdkTaskResult["progress"];
	/** Internal only: the live child session, which the caller owns and can resume once `settlement`, if any, resolves. */
	resumable?: ResumableSession;
	/** The id the parent passes as `resume` to prompt this child again. */
	resumeId?: string;
}

export type SdkTaskRunner = (
	request: SdkTaskRequest,
	services: SdkRunnerServices,
	onUpdate?: SdkTaskUpdateCallback,
) => Promise<SdkTaskResult>;

export interface SingleAgentRunRequest {
	model: ChildModel;
	task: string;
	thinkingLevel?: ThinkingLevel;
	timeoutSeconds?: number;
	/** Where a new child session writes its transcript. Unset keeps it in memory. */
	transcriptFile?: string;
	/** Internal only: a live child session to prompt again; `model` is the one it started with. */
	session?: SessionLike;
}

export type SdkServicesSource = SdkRunnerServicesSource;

export interface SubagentRunRegistry {
	start(input: {
		model: string;
		task: string;
		timeoutSeconds: number;
		thinkingLevel?: ThinkingLevel;
	}): SdkTaskObserver & {
		readonly runId: string;
		/** Aborts when the operator cancels this one run. */
		readonly signal?: AbortSignal;
		finish(): void;
	};
}

export interface OrchestrationContext {
	/** Working directory of every child: the parent's. */
	cwd: string;
	sdkServices: SdkServicesSource;
	signal?: AbortSignal;
	runTask?: SdkTaskRunner;
	runRegistry?: SubagentRunRegistry;
	scheduler?: RunScheduler;
	/** Overrides of the fixed stall and status-report limits, for tests. */
	stallSeconds?: number;
	reportSeconds?: number;
}

export type SingleResultUpdateCallback = (result: SingleResult) => void;

export interface ParallelRunOptions extends OrchestrationContext {
	tasks: readonly SingleAgentRunRequest[];
	topLevelTimeoutSeconds?: number;
	onUpdate?: (results: SingleResult[]) => void;
}

function emptyTiming(): SdkTiming {
	return { setupMs: 0, totalMs: 0, timedOut: false };
}

export function selectTimeoutSeconds(itemTimeoutSeconds: number | undefined, topLevelTimeoutSeconds?: number): number {
	return normalizeDispatchTimeoutSeconds(itemTimeoutSeconds ?? topLevelTimeoutSeconds);
}

export function getFinalOutput(messages: AgentMessage[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.role !== "assistant") continue;
		if (!Array.isArray(msg.content)) continue;
		const textParts = msg.content.filter(
			(part): part is { type: "text"; text: string } => part?.type === "text" && typeof part.text === "string",
		);
		return textParts.map((part) => part.text).join("");
	}
	return "";
}

export function getCurrentOutput(result: Pick<SingleResult, "messages" | "streamingText">): string {
	return preferCurrentStreamingText(getFinalOutput(result.messages), result.streamingText);
}

export function isFailedResult(
	result: Pick<SingleResult, "exitCode" | "timedOut" | "aborted" | "stopReason">,
): boolean {
	return (
		result.exitCode !== 0 ||
		result.timedOut ||
		result.aborted ||
		result.stopReason === "error" ||
		result.stopReason === "aborted" ||
		result.stopReason === "length" ||
		result.stopReason === "timeout"
	);
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function failedSingleResult(result: SingleResult, error: unknown): SingleResult {
	return {
		...result,
		state: "failed",
		exitCode: 1,
		stopReason: "error",
		errorMessage: errorText(error),
		timedOut: false,
		aborted: false,
		timing: {
			...result.timing,
			totalMs: Math.max(result.timing.totalMs, 0),
		},
	};
}

function adaptSdkResult(model: ChildModel, task: string, timeoutSeconds: number, result: SdkTaskResult): SingleResult {
	return {
		state: result.aborted ? "cancelled" : isFailedResult(result) ? "failed" : "succeeded",
		settlement: result.settlement,
		requestedModel: modelReference(model),
		task,
		exitCode: result.exitCode,
		messages: result.messages,
		trace: [...(result.trace ?? [])],
		usage: result.usage,
		model: result.model,
		stopReason: result.stopReason,
		errorMessage: result.errorMessage,
		cleanupError: result.cleanupError,
		timedOut: result.timedOut,
		...(result.stalledAfterSeconds === undefined ? {} : { stalledAfterSeconds: result.stalledAfterSeconds }),
		aborted: result.aborted,
		...(result.operatorIntervened ? { operatorIntervened: true as const } : {}),
		timeoutSeconds,
		timing: result.timing,
		...(result.thinkingLevel === undefined ? {} : { thinkingLevel: result.thinkingLevel }),
		streamingText: result.streamingText,
		fullOutput: result.fullOutput,
		progress: result.progress,
	};
}

export async function runSingleAgent(
	context: OrchestrationContext,
	request: SingleAgentRunRequest,
	onUpdate?: SingleResultUpdateCallback,
): Promise<SingleResult> {
	if (typeof context.sdkServices !== "function") void Promise.resolve(context.sdkServices).catch(() => undefined);
	const timeoutSeconds = selectTimeoutSeconds(request.timeoutSeconds);
	const { model } = request;

	let currentResult = adaptSdkResult(model, request.task, timeoutSeconds, {
		exitCode: 0,
		messages: [],
		trace: [],
		usage: createEmptyUsage(),
		timedOut: false,
		aborted: false,
		timing: emptyTiming(),
		thinkingLevel: request.thinkingLevel,
	});
	// The runner reports no wall-clock times, and its thinking level only once the session exists.
	const withClock = (adapted: SingleResult): SingleResult => {
		if (adapted.usage.turns > currentResult.usage.turns) adapted.lastTurnAt = Date.now();
		else if (currentResult.lastTurnAt !== undefined) adapted.lastTurnAt = currentResult.lastTurnAt;
		if (currentResult.startedAt !== undefined) adapted.startedAt = currentResult.startedAt;
		adapted.thinkingLevel ??= currentResult.thinkingLevel;
		return adapted;
	};

	let release: RunSlot | undefined;
	let settlement: Promise<void> | undefined;
	try {
		release = await (context.scheduler ?? sharedScheduler).acquire(context.signal);
		if (context.signal?.aborted) throw new Error("Subagent was aborted while queued");
		currentResult.startedAt = Date.now();
		// A resumed session keeps the level it started with; the runner reports the live level once known.
		const thinkingLevel = request.session === undefined ? request.thinkingLevel : undefined;
		const activeRun = context.runRegistry?.start({
			model: modelReference(model),
			task: request.task,
			timeoutSeconds,
			thinkingLevel,
		});
		try {
			const taskRequest: SdkTaskRequest = {
				model,
				task: request.task,
				cwd: context.cwd,
				thinkingLevel,
				timeoutSeconds,
				stallSeconds: context.stallSeconds,
				reportSeconds: context.reportSeconds,
				// The parent's abort stops every child; the run's own signal stops only this one.
				signal:
					activeRun?.signal === undefined
						? context.signal
						: AbortSignal.any([activeRun.signal, ...(context.signal ? [context.signal] : [])]),
				...(request.session === undefined ? { transcriptFile: request.transcriptFile } : { session: request.session }),
				...(activeRun === undefined ? {} : { observer: activeRun }),
			};
			const onTaskUpdate = (update: SdkTaskUpdate) => {
				currentResult = withClock(adaptSdkResult(model, request.task, timeoutSeconds, update));
				currentResult.state = "running";
				if (update.streamingText === undefined && update.text !== undefined) currentResult.streamingText = update.text;
				onUpdate?.(currentResult);
			};
			const result = context.runTask
				? await context.runTask(
						taskRequest,
						await (typeof context.sdkServices === "function" ? context.sdkServices() : context.sdkServices),
						onTaskUpdate,
					)
				: await runSdkTask(taskRequest, context.sdkServices, onTaskUpdate);
			settlement = result.settlement;
			if (settlement) release.quarantine();
			const finished = withClock(adaptSdkResult(model, request.task, timeoutSeconds, result));
			// The parent model should not mistake an operator's cancel for a timeout or a crash.
			if (finished.aborted && activeRun?.signal?.aborted && !context.signal?.aborted) {
				finished.errorMessage = "Cancelled manually by the human operator.";
			}
			// Nothing disposes a resumed session, so it is handed back even when the runner returned early.
			const session = result.session ?? request.session;
			if (session !== undefined) finished.resumable = { model, session };
			return finished;
		} finally {
			if (settlement) {
				void settlement
					.then(() => activeRun?.finish())
					.catch((error) => console.error("[subagent] Late registry cleanup failed", error));
			} else activeRun?.finish();
		}
	} catch (error: unknown) {
		const failed = failedSingleResult(currentResult, error);
		// Nothing here disposes a session, so a resumed one is still intact.
		if (request.session !== undefined) {
			failed.resumable = { model, session: request.session };
		}
		if (context.signal?.aborted) {
			failed.state = "cancelled";
			failed.aborted = true;
			failed.stopReason = "aborted";
		}
		return failed;
	} finally {
		if (settlement)
			void settlement.then(
				() => release?.(),
				() => release?.(),
			);
		else release?.();
	}
}

async function mapWithConcurrencyLimit<TIn, TOut>(
	items: readonly TIn[],
	concurrency: number,
	fn: (item: TIn, index: number) => Promise<TOut>,
): Promise<TOut[]> {
	if (items.length === 0) return [];
	const limit = Math.max(1, Math.min(concurrency, items.length));
	const results: TOut[] = new Array(items.length);
	let nextIndex = 0;
	const workers = new Array(limit).fill(null).map(async () => {
		while (true) {
			const current = nextIndex++;
			if (current >= items.length) return;
			results[current] = await fn(items[current], current);
		}
	});
	await Promise.all(workers);
	return results;
}

function placeholderResult(item: SingleAgentRunRequest, timeoutSeconds: number): SingleResult {
	return {
		state: "queued",
		requestedModel: modelReference(item.model),
		task: item.task,
		exitCode: -1,
		messages: [],
		usage: createEmptyUsage(),
		timedOut: false,
		aborted: false,
		timeoutSeconds,
		timing: emptyTiming(),
		...(item.thinkingLevel === undefined ? {} : { thinkingLevel: item.thinkingLevel }),
	};
}

export async function runParallel(options: ParallelRunOptions): Promise<SingleResult[]> {
	const topLevelTimeoutSeconds = options.topLevelTimeoutSeconds;
	const allResults = options.tasks.map((item) =>
		placeholderResult(item, selectTimeoutSeconds(item.timeoutSeconds, topLevelTimeoutSeconds)),
	);
	const emit = () => options.onUpdate?.([...allResults]);

	return mapWithConcurrencyLimit(options.tasks, MAX_CONCURRENCY, async (item, index) => {
		const result = await runSingleAgent(
			options,
			{
				model: item.model,
				task: item.task,
				session: item.session,
				transcriptFile: item.transcriptFile,
				thinkingLevel: item.thinkingLevel,
				timeoutSeconds: allResults[index].timeoutSeconds,
			},
			(current) => {
				allResults[index] = current;
				emit();
			},
		);
		allResults[index] = result;
		emit();
		return result;
	});
}

function formatSeconds(milliseconds: number): string {
	return `${(Math.max(0, milliseconds) / 1000).toFixed(1)}s`;
}

export function formatResultStatus(
	result: Pick<
		SingleResult,
		"timedOut" | "stalledAfterSeconds" | "aborted" | "timeoutSeconds" | "stopReason" | "exitCode"
	>,
): string | undefined {
	if (result.stalledAfterSeconds !== undefined) return `stalled: no activity for ${result.stalledAfterSeconds}s`;
	if (result.timedOut) return `timed out after ${result.timeoutSeconds}s`;
	if (result.aborted) return "aborted";
	if (result.stopReason && result.stopReason !== "stop" && result.stopReason !== "end") return result.stopReason;
	return result.exitCode !== 0 ? "failed" : undefined;
}

export function formatTimingFooter(timing: SdkTiming): string {
	const parts = [`total:${formatSeconds(timing.totalMs)}`];
	if (timing.firstTextDeltaMs !== undefined) parts.push(`ttft:${formatSeconds(timing.firstTextDeltaMs)}`);
	return parts.join(" ");
}
