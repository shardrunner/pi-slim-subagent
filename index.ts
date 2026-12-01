/**
 * Subagent tool - Delegate tasks to child agent sessions running on a chosen model.
 *
 * Only load_subagents is active at startup. It enables the subagent tool, which runs one task or a
 * parallel batch. Each dispatch starts a fresh in-process SDK session and returns a subagent id;
 * passing that id as `resume` prompts the same session again while it is still held in memory.
 */

import { StringEnum } from "@earendil-works/pi-ai";
import { CONFIG_DIR_NAME, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { renderDispatchResult } from "./renderers.ts";
import { boundFinalHandoffWithSpill, formatParallelHandoff, getHandoffText } from "./handoffs.ts";
import { Type } from "typebox";
import { formatModelList, resolveChildModel, type ChildModel } from "./models.ts";
import { createLazySdkRunnerServices } from "./sdk-runner.ts";
import {
	describeModelMismatch,
	formatResultStatus,
	getCurrentOutput,
	isFailedResult,
	runParallel,
	runSingleAgent,
	selectTimeoutSeconds,
	type ParallelItemInput,
	type SingleResult,
} from "./sdk-orchestration-core.ts";
import {
	aggregateNestedUsage,
	boundFinalHandoff,
	boundText,
	COMBINED_HANDOFF_MAX_BYTES,
	COMBINED_HANDOFF_MAX_LINES,
	DEFAULT_TIMEOUT_SECONDS,
	FINAL_HANDOFF_MAX_BYTES,
	FINAL_HANDOFF_MAX_LINES,
	MAX_TIMEOUT_SECONDS,
	SUBAGENT_DISPATCH_GUIDANCE,
	TRACE_ENTRY_MAX_BYTES,
	TRACE_ENTRY_MAX_LINES,
	TRACE_MAX_ENTRIES,
	TRACE_TOTAL_MAX_BYTES,
	TRACE_TOTAL_MAX_LINES,
	validateChildCwd,
} from "./sdk-runner-core.ts";
import { ActiveRunRegistry, type RunSnapshot } from "./run-registry.ts";
import { ResumableSessions } from "./resumable-sessions.ts";
import { reconcileDynamicallyLoadedTool } from "./tool-activation.ts";
import { SUBAGENT_LOADER_TOOL_NAME, SUBAGENT_TOOL_NAME } from "./tool-names.ts";
const DETAILS_TEXT_MAX_BYTES = 2 * 1024;
const DETAILS_TEXT_MAX_LINES = 80;
const DETAILS_TOOL_CALL_LIMIT = 32;
const DETAILS_IDENTIFIER_MAX_BYTES = 256;

function formatDuration(milliseconds: number): string {
	const seconds = Math.max(0, Math.floor(milliseconds / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
	const hours = Math.floor(minutes / 60);
	return `${hours}h ${minutes % 60}m`;
}

function formatRunSummary(run: RunSnapshot, now: number): string {
	const tool = run.currentTool ? ` tool:${run.currentTool}` : "";
	const activityAge =
		run.lastOutputAt === undefined ? "no activity" : `activity ${formatDuration(now - run.lastOutputAt)} ago`;
	return `[${run.runId.slice(0, 8)}] ${run.model} reasoning:${run.thinkingLevel ?? "resolving"} ${run.status}/${run.phase} elapsed:${formatDuration(now - run.startedAt)} ${activityAge}${tool}`;
}

function formatRunDetails(run: RunSnapshot, now: number): string[] {
	const lines = [
		`Run: ${run.runId}`,
		`Model: ${run.model}`,
		`Reasoning: ${run.thinkingLevel ?? "resolving"}`,
		`Status: ${run.status}`,
		`Phase: ${run.phase}${run.currentTool ? ` (${run.currentTool})` : ""}`,
		`PID: ${run.pid}`,
		`Cwd: ${run.cwd}`,
		`Elapsed: ${formatDuration(now - run.startedAt)}`,
		`Last event: ${new Date(run.lastEventAt).toISOString()} (${formatDuration(now - run.lastEventAt)} ago)`,
		`Last activity/output: ${run.lastOutputAt === undefined ? "never" : `${new Date(run.lastOutputAt).toISOString()} (${formatDuration(now - run.lastOutputAt)} ago)`}`,
		`Timeout: ${run.timeoutSeconds === 0 ? "disabled" : `${run.timeoutSeconds}s`}`,
		"Task:",
		...run.taskPreview.split("\n"),
		"",
		"--- Activity and output tail ---",
	];
	lines.push(...(run.tail ? run.tail.split("\n") : ["(no activity or assistant output yet)"]));
	return lines;
}

export type SubagentResultDetails = Omit<
	SingleResult,
	| "messages"
	| "stderr"
	| "cleanupError"
	| "streamingText"
	| "fullOutput"
	| "task"
	| "errorMessage"
	| "resumable"
	| "settlement"
> & {
	task: string;
	toolCalls: string[];
};

export interface SubagentDetails {
	mode: "single" | "parallel";
	results: SubagentResultDetails[];
	elapsedMs?: number;
}

function collectToolCallNames(result: SingleResult): string[] {
	const names: string[] = [];
	for (const message of result.messages) {
		if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
		for (const part of message.content) {
			if (part.type !== "toolCall" || typeof part.name !== "string") continue;
			names.push(boundText(part.name, { maxBytes: 128, maxLines: 1 }));
			if (names.length >= DETAILS_TOOL_CALL_LIMIT) return names;
		}
	}
	return names;
}

function sanitizeTraceForDetails(trace: readonly string[]): string[] {
	const retained: string[] = [];
	for (const entry of trace.slice(-TRACE_MAX_ENTRIES)) {
		retained.push(boundText(entry, { maxBytes: TRACE_ENTRY_MAX_BYTES, maxLines: TRACE_ENTRY_MAX_LINES }));
		while (
			Buffer.byteLength(retained.join("\n"), "utf8") > TRACE_TOTAL_MAX_BYTES ||
			retained.join("\n").split("\n").length > TRACE_TOTAL_MAX_LINES
		) {
			retained.shift();
		}
	}
	return retained;
}

function sanitizeResultForDetails(result: SingleResult): SubagentResultDetails {
	const boundIdentifier = (value: string): string =>
		boundText(value, { maxBytes: DETAILS_IDENTIFIER_MAX_BYTES, maxLines: 1 });
	return {
		state: result.state,
		requestedModel: boundIdentifier(result.requestedModel),
		task: boundText(result.task, { maxBytes: DETAILS_TEXT_MAX_BYTES, maxLines: DETAILS_TEXT_MAX_LINES }),
		trace: sanitizeTraceForDetails(result.trace ?? []),
		exitCode: result.exitCode,
		usage: { ...result.usage },
		model: result.model === undefined ? undefined : boundIdentifier(result.model),
		stopReason: result.stopReason === undefined ? undefined : boundIdentifier(result.stopReason),
		timedOut: result.timedOut,
		aborted: result.aborted,
		timeoutSeconds: result.timeoutSeconds,
		timing: { ...result.timing },
		progress:
			result.progress === undefined
				? undefined
				: {
						type: result.progress.type,
						...(result.progress.toolName === undefined
							? {}
							: {
									toolName: boundText(result.progress.toolName, { maxBytes: 128, maxLines: 1 }),
								}),
						...(result.progress.isError === undefined ? {} : { isError: result.progress.isError }),
					},
		toolCalls: collectToolCallNames(result),
		...(result.resumeId === undefined ? {} : { resumeId: result.resumeId }),
	};
}

export const TimeoutSeconds = Type.Optional(
	Type.Number({
		exclusiveMinimum: 0,
		maximum: MAX_TIMEOUT_SECONDS,
		description: `Task timeout in seconds. Default: ${DEFAULT_TIMEOUT_SECONDS}; must be finite and positive.`,
	}),
);

export const ThinkingLevelParam = Type.Optional(
	StringEnum(["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const, {
		description:
			"Reasoning level for this task, or the default for new parallel items. Default: the model's level in pi settings.",
	}),
);

const ModelParam = Type.Optional(
	Type.String({
		description:
			'Model for a new subagent: a name that identifies one enabled model, such as "opus". Default: your own model.',
	}),
);

const ResumeParam = Type.Optional(
	Type.String({
		description: "Subagent id from an earlier result; continues that subagent instead of starting one. Replaces model.",
	}),
);

export const TaskItem = Type.Object({
	model: ModelParam,
	task: Type.String({ description: "Task to delegate" }),
	resume: ResumeParam,
	cwd: Type.Optional(Type.String({ description: "Working directory for the child SDK session" })),
	thinkingLevel: ThinkingLevelParam,
	timeoutSeconds: TimeoutSeconds,
});

export const SubagentParams = Type.Object({
	model: ModelParam,
	task: Type.Optional(Type.String({ description: "Task to delegate (for single mode)" })),
	resume: ResumeParam,
	tasks: Type.Optional(
		Type.Array(TaskItem, { description: "Array of {task, model or resume} for parallel execution" }),
	),
	thinkingLevel: ThinkingLevelParam,
	timeoutSeconds: TimeoutSeconds,
	cwd: Type.Optional(Type.String({ description: "Working directory for the child SDK session (single mode)" })),
});

interface DispatchItem {
	model?: string;
	task: string;
	resume?: string;
	cwd?: string;
	thinkingLevel?: ParallelItemInput["thinkingLevel"];
	timeoutSeconds?: number;
}

/** A validated dispatch: a new child with its resolved model and cwd, or a checked-out session to prompt again. */
type PreparedItem = ParallelItemInput & { cwd: string; resumeId?: string };

/** The model-visible text of one finished dispatch. The id follows the bounded text, so truncation cannot drop it. */
function finalHandoffText(result: SingleResult): string {
	const isError = isFailedResult(result);
	// Only the child's own text is bounded and spilled; the status and id around it are always shown.
	const text = `${isError ? `Agent ${formatResultStatus(result) || "failed"}: ` : ""}${boundFinalHandoffWithSpill(getHandoffText(result, isError))}`;
	return result.resumeId === undefined ? text : `${text}\n\n[Subagent id: ${result.resumeId}]`;
}

/** The models a subagent may run on: pi's enabled models, or every available model when none are configured. */
function enabledModels(ctx: ExtensionContext): readonly ChildModel[] {
	return ctx.scopedModels.length > 0
		? ctx.scopedModels.map((scoped) => scoped.model)
		: ctx.modelRegistry.getAvailable();
}

export default function (pi: ExtensionAPI, sdkServices = createLazySdkRunnerServices()) {
	const runRegistry = new ActiveRunRegistry();
	const sessions = new ResumableSessions();

	/** Validate every item, then check out the resumed sessions, so a bad call fails before anything runs. */
	const prepare = (
		items: readonly DispatchItem[],
		models: readonly ChildModel[],
		currentModel: ChildModel | undefined,
		validateCwd: (requestedCwd?: string) => string,
	): PreparedItem[] => {
		const fresh = items.map((item) => {
			if (item.resume !== undefined) {
				if (item.model !== undefined || item.cwd !== undefined || item.thinkingLevel !== undefined) {
					throw new Error(
						"A resumed subagent keeps its model, cwd and thinkingLevel; pass only resume, task and timeoutSeconds",
					);
				}
				return undefined;
			}
			const model = item.model ? resolveChildModel(item.model, models) : currentModel;
			if (model === undefined) throw new Error("The parent has no current model; provide model");
			return { model, cwd: validateCwd(item.cwd) };
		});
		const prepared: PreparedItem[] = [];
		try {
			items.forEach((item, index) => {
				const { task, timeoutSeconds } = item;
				const started = fresh[index];
				if (started) prepared.push({ ...started, task, timeoutSeconds, thinkingLevel: item.thinkingLevel });
				else prepared.push({ ...sessions.checkout(item.resume!), task, timeoutSeconds, resumeId: item.resume });
			});
		} catch (error: unknown) {
			for (const { model, cwd, session, resumeId } of prepared) {
				if (session !== undefined) sessions.put({ model, cwd, session }, resumeId);
			}
			throw error;
		}
		return prepared;
	};

	/** Store each child session and give its result the id the parent resumes it with. */
	const settleResumes = (results: readonly SingleResult[], items: readonly PreparedItem[]): void => {
		results.forEach((result, index) => {
			const entry = result.resumable;
			if (entry === undefined) return;
			if (result.settlement === undefined) {
				result.resumeId = sessions.put(entry, items[index].resumeId);
				return;
			}
			// Still cleaning up after a timeout or abort: the id reads as running until the child settles.
			const id = items[index].resumeId ?? sessions.reserve();
			result.resumeId = id;
			void result.settlement.then(() => sessions.put(entry, id));
		});
	};

	pi.on("session_shutdown", () => {
		// Timed-out work can still be settling after its tool result has returned.
		runRegistry.shutdown({ preserveActive: true });
		sessions.shutdown();
	});

	const reconcileDispatchTools = (ctx: ExtensionContext): void => {
		const active = pi.getActiveTools();
		const reconciled = reconcileDynamicallyLoadedTool(
			ctx.sessionManager.getBranch(),
			active,
			SUBAGENT_LOADER_TOOL_NAME,
			SUBAGENT_TOOL_NAME,
		);
		if (reconciled !== active) pi.setActiveTools(reconciled);
	};

	pi.on("session_start", (_event, ctx) => reconcileDispatchTools(ctx));

	// Navigating before the loader call must hide the dispatch tool again.
	pi.on("session_tree", (_event, ctx) => reconcileDispatchTools(ctx));

	pi.registerTool({
		name: SUBAGENT_LOADER_TOOL_NAME,
		exposure: "model-only",
		label: "Load Subagents",
		description:
			"Enable subagent delegation (single, parallel, resume) for this session. Call before delegating work to a subagent.",
		promptSnippet: "Subagents available on demand: call load_subagents to enable delegation.",
		parameters: Type.Object({}),
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			const models =
				ctx.scopedModels.length > 0
					? `Models: ${formatModelList(enabledModels(ctx))}; a short name such as "opus" is enough when it identifies one of them.`
					: "No enabledModels are configured in pi settings; name any available model as provider/id.";
			const active = pi.getActiveTools();
			if (active.includes(SUBAGENT_TOOL_NAME)) {
				return {
					content: [{ type: "text", text: `Subagent delegation is already enabled. ${models}` }],
					details: { added: [] },
				};
			}
			pi.setActiveTools([...active, SUBAGENT_TOOL_NAME]);
			return {
				content: [{ type: "text", text: `Enabled ${SUBAGENT_TOOL_NAME}. ${models}` }],
				details: { added: [SUBAGENT_TOOL_NAME] },
			};
		},
	});

	pi.registerCommand("agents", {
		description: "List active subagents or inspect one run without using model tokens",
		handler: async (args, ctx) => {
			const requestedId = args.trim();
			const now = Date.now();
			try {
				if (requestedId) {
					if (/\s/.test(requestedId)) throw new Error("Usage: /agents [run-id]");
					const run = runRegistry.get(requestedId);
					const lines = formatRunDetails(run, now);
					if (ctx.mode === "tui") await ctx.ui.select(`Subagent ${run.runId.slice(0, 8)} — Esc to close`, lines);
					else ctx.ui.notify(lines.join("\n"), "info");
					return;
				}

				const runs = runRegistry.list();
				if (runs.length === 0) {
					ctx.ui.notify("No active subagent runs.", "info");
					return;
				}
				const summaries = runs.map((run) => formatRunSummary(run, now));
				if (ctx.mode !== "tui") {
					ctx.ui.notify(summaries.join("\n"), "info");
					return;
				}
				const selected = await ctx.ui.select("Subagents — Enter for details, Esc to close", summaries);
				if (!selected) return;
				const selectedIndex = summaries.indexOf(selected);
				if (selectedIndex < 0) return;
				const run = runs[selectedIndex];
				await ctx.ui.select(`Subagent ${run.runId.slice(0, 8)} — Esc to close`, formatRunDetails(run, Date.now()));
			} catch (error: unknown) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});

	pi.registerTool({
		name: SUBAGENT_TOOL_NAME,
		exposure: "model-only",
		label: "Subagent",
		description: [
			"Delegate tasks to subagents: single (task) or parallel (tasks).",
			SUBAGENT_DISPATCH_GUIDANCE,
			"Each result carries a subagent id; pass it as resume (in place of model) with a new task to continue that subagent with its context, within an hour of its last use.",
			`A final handoff over ${FINAL_HANDOFF_MAX_LINES} lines or ${FINAL_HANDOFF_MAX_BYTES} bytes, or the largest ones in a parallel batch over ${COMBINED_HANDOFF_MAX_LINES} lines or ${COMBINED_HANDOFF_MAX_BYTES} bytes, is truncated, with the full text saved to a file named in the output.`,
			"Omit optional parameters to use their defaults.",
		].join(" "),
		parameters: SubagentParams,

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const projectTrusted = ctx.isProjectTrusted();
			const defaultCwd = validateChildCwd({
				defaultCwd: ctx.cwd,
				projectTrusted,
				configDirName: CONFIG_DIR_NAME,
			});
			const validateRequestedCwd = (requestedCwd?: string): string =>
				validateChildCwd({
					requestedCwd,
					defaultCwd,
					projectTrusted,
					configDirName: CONFIG_DIR_NAME,
				});

			if ("chain" in params) throw new Error("Chain mode is no longer supported");
			const hasTasks = (params.tasks?.length ?? 0) > 0;
			const hasSingle = Boolean(params.task);
			if (Number(hasTasks) + Number(hasSingle) !== 1) {
				throw new Error("Provide exactly one subagent mode: single or parallel");
			}
			if (hasTasks && params.resume !== undefined) {
				throw new Error("In parallel mode, put resume on the task it applies to");
			}

			const makeDetails =
				(mode: "single" | "parallel") =>
				(results: SingleResult[], elapsedMs?: number, sanitize = sanitizeResultForDetails): SubagentDetails => ({
					mode,
					results: results.map(sanitize),
					...(elapsedMs === undefined ? {} : { elapsedMs }),
				});
			const context = { defaultCwd, sdkServices, runRegistry, signal };
			// Shown to the user only: the parent cannot act on a provider or model substitution.
			const warnOnModelMismatch = (results: readonly SingleResult[]): void => {
				if (!ctx.hasUI) return;
				for (const mismatch of new Set(results.map(describeModelMismatch))) {
					if (mismatch !== undefined) ctx.ui.notify(mismatch, "warning");
				}
			};
			const startedAt = performance.now();

			if (params.tasks && params.tasks.length > 0) {
				const tasks = prepare(params.tasks, enabledModels(ctx), ctx.model, validateRequestedCwd);
				// Every child event redraws the whole batch, so sanitize each finished row only once.
				const finishedRows = new WeakMap<SingleResult, SubagentResultDetails>();
				const progressRow = (result: SingleResult): SubagentResultDetails => {
					if (result.state === "queued" || result.state === "running") return sanitizeResultForDetails(result);
					let row = finishedRows.get(result);
					if (row === undefined) finishedRows.set(result, (row = sanitizeResultForDetails(result)));
					return row;
				};
				const results = await runParallel({
					...context,
					tasks,
					topLevelThinkingLevel: params.thinkingLevel,
					topLevelTimeoutSeconds: params.timeoutSeconds,
					onUpdate: onUpdate
						? (currentResults) => {
								const running = currentResults.filter((r) => r.state === "queued" || r.state === "running").length;
								const done = currentResults.length - running;
								onUpdate({
									content: [
										{
											type: "text",
											text: `Parallel: ${done}/${currentResults.length} done, ${running} running...`,
										},
									],
									details: makeDetails("parallel")(currentResults, performance.now() - startedAt, progressRow),
								});
							}
						: undefined,
				});
				settleResumes(results, tasks);
				warnOnModelMismatch(results);
				return {
					content: [{ type: "text", text: formatParallelHandoff(results) }],
					isError: results.some(isFailedResult),
					details: makeDetails("parallel")(results, performance.now() - startedAt),
					usage: aggregateNestedUsage(results.map((item) => item.usage)),
				};
			}

			const [single] = prepare(
				[{ ...params, task: params.task! }],
				enabledModels(ctx),
				ctx.model,
				validateRequestedCwd,
			);
			const result = await runSingleAgent(
				context,
				{ ...single, timeoutSeconds: selectTimeoutSeconds(undefined, single.timeoutSeconds) },
				onUpdate
					? (currentResult) =>
							onUpdate({
								content: [
									{
										type: "text",
										text: boundFinalHandoff(getCurrentOutput(currentResult) || "(running...)"),
									},
								],
								details: makeDetails("single")([currentResult], performance.now() - startedAt),
							})
					: undefined,
			);
			settleResumes([result], [single]);
			warnOnModelMismatch([result]);
			return {
				content: [{ type: "text", text: finalHandoffText(result) }],
				isError: isFailedResult(result),
				details: makeDetails("single")([result], performance.now() - startedAt),
				usage: aggregateNestedUsage([result.usage]),
			};
		},

		renderCall(args, theme, _context) {
			const target = (item: { model?: string; resume?: string }): string =>
				item.model || (item.resume ? `resume ${item.resume}` : "current model");
			if (args.tasks && args.tasks.length > 0) {
				let text =
					theme.fg("toolTitle", theme.bold("subagent ")) + theme.fg("accent", `parallel (${args.tasks.length} tasks)`);
				for (const t of args.tasks.slice(0, 3)) {
					const task = t.task ?? "";
					const preview = task.length > 40 ? `${task.slice(0, 40)}...` : task;
					text += `\n  ${theme.fg("accent", target(t))}${theme.fg("dim", ` ${preview}`)}`;
				}
				if (args.tasks.length > 3) text += `\n  ${theme.fg("muted", `... +${args.tasks.length - 3} more`)}`;
				return new Text(text, 0, 0);
			}
			const preview = args.task ? (args.task.length > 60 ? `${args.task.slice(0, 60)}...` : args.task) : "...";
			return new Text(
				`${theme.fg("toolTitle", theme.bold("subagent "))}${theme.fg("accent", target(args))}\n  ${theme.fg("dim", preview)}`,
				0,
				0,
			);
		},

		renderResult(result, options, theme) {
			return renderDispatchResult(result, options, theme);
		},
	});
}
