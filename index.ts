/**
 * Subagent tool - Delegate tasks to child agent sessions running on a chosen model.
 *
 * Only load_subagents is active at startup. It enables the subagent tool, which runs one task or a
 * parallel batch. Each dispatch starts a fresh in-process SDK session and returns a subagent id;
 * passing that id as `resume` prompts the same session again while it is still held in memory.
 */

import { CONFIG_DIR_NAME, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { renderDispatchResult } from "./renderers.ts";
import { boundWithSpill, formatParallelHandoff, getHandoffText } from "./handoffs.ts";
import { Type } from "typebox";
import { formatModelList, resolveChildModel, type ChildModel, type ThinkingLevel } from "./models.ts";
import { createLazySdkRunnerServices } from "./sdk-runner.ts";
import {
	formatResultStatus,
	getCurrentOutput,
	isFailedResult,
	runParallel,
	runSingleAgent,
	type SingleAgentRunRequest,
	type SingleResult,
} from "./sdk-orchestration-core.ts";
import {
	aggregateNestedUsage,
	boundFinalHandoff,
	boundText,
	COMBINED_HANDOFF_MAX_BYTES,
	DEFAULT_TIMEOUT_SECONDS,
	FINAL_HANDOFF_MAX_BYTES,
	STALL_TIMEOUT_SECONDS,
	validateChildCwd,
} from "./sdk-runner-core.ts";
import { ActiveRunRegistry, type RunSnapshot } from "./run-registry.ts";
import { ResumableSessions } from "./resumable-sessions.ts";
import { reconcileDynamicallyLoadedTool } from "./tool-activation.ts";
import { formatDuration, ThreadView } from "./thread-view.ts";

const SUBAGENT_TOOL_NAME = "subagent";
const SUBAGENT_LOADER_TOOL_NAME = "load_subagents";
const DETAILS_TEXT_MAX_BYTES = 2 * 1024;
const DETAILS_TEXT_MAX_LINES = 80;
const DETAILS_TOOL_CALL_LIMIT = 32;
const DETAILS_IDENTIFIER_MAX_BYTES = 256;

function formatRunSummary(run: RunSnapshot, now: number): string {
	const tool = run.currentTool ? ` tool:${run.currentTool}` : "";
	// The age of the last event is what the stall limit counts.
	return `[${run.runId.slice(0, 8)}] ${run.model} reasoning:${run.thinkingLevel ?? "resolving"} ${run.status}/${run.phase} elapsed:${formatDuration(now - run.startedAt)} last event ${formatDuration(now - run.lastEventAt)} ago${tool}`;
}

function formatRunDetails(run: RunSnapshot, now: number): string[] {
	const lines = [
		`Run: ${run.runId}`,
		`Model: ${run.model}`,
		`Reasoning: ${run.thinkingLevel ?? "resolving"}`,
		`Status: ${run.status}`,
		`Phase: ${run.phase}${run.currentTool ? ` (${run.currentTool})` : ""}`,
		`PID: ${run.pid}`,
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
	"messages" | "cleanupError" | "streamingText" | "fullOutput" | "task" | "errorMessage" | "resumable" | "settlement"
> & {
	task: string;
	toolCalls: string[];
};

export interface SubagentDetails {
	mode: "single" | "parallel";
	results: SubagentResultDetails[];
	elapsedMs: number;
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

function sanitizeResultForDetails(result: SingleResult): SubagentResultDetails {
	const boundIdentifier = (value: string): string =>
		boundText(value, { maxBytes: DETAILS_IDENTIFIER_MAX_BYTES, maxLines: 1 });
	return {
		state: result.state,
		requestedModel: boundIdentifier(result.requestedModel),
		task: boundText(result.task, { maxBytes: DETAILS_TEXT_MAX_BYTES, maxLines: DETAILS_TEXT_MAX_LINES }),
		trace: [...(result.trace ?? [])],
		exitCode: result.exitCode,
		usage: { ...result.usage },
		model: result.model === undefined ? undefined : boundIdentifier(result.model),
		stopReason: result.stopReason === undefined ? undefined : boundIdentifier(result.stopReason),
		timedOut: result.timedOut,
		...(result.stalledAfterSeconds === undefined ? {} : { stalledAfterSeconds: result.stalledAfterSeconds }),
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

export const ThinkingLevelParam = Type.Optional(
	Type.Unsafe<ThinkingLevel>({
		type: "string",
		enum: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
		description:
			"Reasoning level for this task, or the default for new parallel items. Default: the model's level in pi settings.",
	}),
);

const ModelParam = Type.Optional(
	Type.String({
		description:
			'Model for a new subagent: a name that identifies one enabled model, such as "opus". Default: the top-level model, then your own.',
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
	thinkingLevel: ThinkingLevelParam,
});

export const SubagentParams = Type.Object({
	model: Type.Optional(
		Type.String({
			description:
				'Model for a new subagent, or the default for new parallel items: a name that identifies one enabled model, such as "opus". Default: your own model.',
		}),
	),
	task: Type.Optional(Type.String({ description: "Task to delegate (for single mode)" })),
	resume: ResumeParam,
	tasks: Type.Optional(
		Type.Array(TaskItem, { description: "Array of {task, model or resume} for parallel execution" }),
	),
	thinkingLevel: ThinkingLevelParam,
});

interface DispatchItem {
	model?: string;
	task: string;
	resume?: string;
	thinkingLevel?: SingleAgentRunRequest["thinkingLevel"];
}

/** Overrides of the fixed limits, read at each dispatch. Only tests set them. */
export interface SubagentLimits {
	timeoutSeconds?: number;
	stallSeconds?: number;
	reportSeconds?: number;
}

/** A validated dispatch: a new child with its resolved model, or a checked-out session to prompt again. */
type PreparedItem = SingleAgentRunRequest & { resumeId?: string };

/** The model-visible text of one finished dispatch. The id follows the bounded text, so truncation cannot drop it. */
function finalHandoffText(result: SingleResult): string {
	const isError = isFailedResult(result);
	// Only the child's own text is bounded and spilled; the status and id around it are always shown.
	const text = `${isError ? `Agent ${formatResultStatus(result) || "failed"}: ` : ""}${boundWithSpill(getHandoffText(result), FINAL_HANDOFF_MAX_BYTES)}`;
	return result.resumeId === undefined ? text : `${text}\n\n[Subagent id: ${result.resumeId}]`;
}

/** The models a subagent may run on: pi's enabled models, or every available model when none are configured. */
function enabledModels(ctx: ExtensionContext): readonly ChildModel[] {
	return ctx.scopedModels.length > 0
		? ctx.scopedModels.map((scoped) => scoped.model)
		: ctx.modelRegistry.getAvailable();
}

export default function (pi: ExtensionAPI, sdkServices = createLazySdkRunnerServices(), limits: SubagentLimits = {}) {
	const runRegistry = new ActiveRunRegistry();
	const sessions = new ResumableSessions();

	/** Validate every item, then check out the resumed sessions, so a bad call fails before anything runs. */
	const prepare = (
		items: readonly DispatchItem[],
		ctx: ExtensionContext,
		defaults: { model?: string; thinkingLevel?: SingleAgentRunRequest["thinkingLevel"] } = {},
	): PreparedItem[] => {
		const models = enabledModels(ctx);
		const fresh = items.map((item) => {
			if (item.resume !== undefined) {
				if (item.model !== undefined || item.thinkingLevel !== undefined) {
					throw new Error("A resumed subagent keeps its model and thinkingLevel; pass only resume and task");
				}
				return undefined;
			}
			const name = item.model ?? defaults.model;
			const model: ChildModel | undefined = name === undefined ? ctx.model : resolveChildModel(name, models);
			if (model === undefined) throw new Error("The parent has no current model; provide model");
			// Most specific first: this item, the call, then a :level suffix in enabledModels. Unset leaves it to pi settings.
			const thinkingLevel =
				item.thinkingLevel ??
				defaults.thinkingLevel ??
				ctx.scopedModels.find((scoped) => scoped.model.provider === model.provider && scoped.model.id === model.id)
					?.thinkingLevel;
			return { model, thinkingLevel };
		});
		const prepared: PreparedItem[] = [];
		try {
			items.forEach((item, index) => {
				const { task } = item;
				const { timeoutSeconds } = limits;
				const started = fresh[index];
				if (started) prepared.push({ ...started, task, timeoutSeconds });
				else prepared.push({ ...sessions.checkout(item.resume!), task, timeoutSeconds, resumeId: item.resume });
			});
		} catch (error: unknown) {
			for (const { model, session, resumeId } of prepared) {
				if (session !== undefined) sessions.put({ model, session }, resumeId);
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

	/** Cover the main thread with one subagent's live thread until the operator leaves it. */
	const openThread = (ctx: ExtensionContext, runId: string): Promise<void> =>
		ctx.ui.custom<void>(
			(tui, theme, _keybindings, done) =>
				new ThreadView({
					tui,
					theme,
					cwd: ctx.cwd,
					runs: () => runRegistry.list(),
					runId,
					cancel: (id) => runRegistry.cancel(id),
					close: () => done(),
				}),
			{ overlay: true, overlayOptions: { width: "100%", maxHeight: "100%", anchor: "top-left" } },
		);

	pi.registerCommand("agents", {
		description: "Open a running subagent's thread to watch, steer or cancel it; /agents cancel <run-id> also cancels",
		handler: async (args, ctx) => {
			const requestedId = args.trim();
			const now = Date.now();
			try {
				const [verb, targetId, ...rest] = requestedId.split(/\s+/);
				if (verb === "cancel") {
					if (!targetId || rest.length > 0) throw new Error("Usage: /agents cancel <run-id>");
					const run = runRegistry.get(targetId);
					runRegistry.cancel(run.runId);
					ctx.ui.notify(`Cancelling subagent ${run.runId.slice(0, 8)}; the rest of its batch keeps running.`, "info");
					return;
				}
				if (verb === "interrupt") {
					const message = rest.join(" ");
					if (!targetId || !message) throw new Error("Usage: /agents interrupt <run-id> <message>");
					const run = runRegistry.get(targetId);
					if (!run.interrupt) throw new Error("This subagent has no session yet; try again in a moment");
					run.interrupt(message);
					ctx.ui.notify(`Interrupting subagent ${run.runId.slice(0, 8)} with your message.`, "info");
					return;
				}
				if (requestedId) {
					if (/\s/.test(requestedId))
						throw new Error("Usage: /agents [run-id] | /agents cancel <run-id> | /agents interrupt <run-id> <message>");
					const run = runRegistry.get(requestedId);
					if (ctx.mode === "tui") await openThread(ctx, run.runId);
					else ctx.ui.notify(formatRunDetails(run, now).join("\n"), "info");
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
				// With one run there is nothing to choose between.
				const selected =
					runs.length === 1 ? summaries[0] : await ctx.ui.select("Subagents — Enter to open, Esc to close", summaries);
				if (!selected) return;
				const selectedIndex = summaries.indexOf(selected);
				if (selectedIndex < 0) return;
				await openThread(ctx, runs[selectedIndex].runId);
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
			"Use narrow, focused work packages with clear instructions. Avoid running expensive operations, such as builds, in parallel.",
			"Each result carries a subagent id; pass it as resume (in place of model) with a new task to continue that subagent with its context, within an hour of its last use.",
			`A final handoff over ${FINAL_HANDOFF_MAX_BYTES} bytes, or the largest ones in a parallel batch over ${COMBINED_HANDOFF_MAX_BYTES} bytes, is truncated, with the full text saved to a file named in the output.`,
			`A subagent that runs past ${DEFAULT_TIMEOUT_SECONDS / 60} minutes, or shows no activity for ${STALL_TIMEOUT_SECONDS / 60} minutes, is interrupted and asked for a status report, which is returned as its failed result; resume it or start a narrower task.`,
			"Omit optional parameters to use their defaults.",
		].join(" "),
		parameters: SubagentParams,

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const cwd = validateChildCwd(ctx.cwd, ctx.isProjectTrusted(), CONFIG_DIR_NAME);

			const hasTasks = (params.tasks?.length ?? 0) > 0;
			const hasSingle = Boolean(params.task);
			if (Number(hasTasks) + Number(hasSingle) !== 1) {
				throw new Error("Provide exactly one subagent mode: single or parallel");
			}
			if (hasTasks && params.resume !== undefined) {
				throw new Error("In parallel mode, put resume on the task it applies to");
			}

			const startedAt = performance.now();
			const makeDetails =
				(mode: "single" | "parallel") =>
				(results: SingleResult[], sanitize = sanitizeResultForDetails): SubagentDetails => ({
					mode,
					results: results.map(sanitize),
					elapsedMs: performance.now() - startedAt,
				});
			const context = {
				cwd,
				sdkServices: async () => ({ ...(await sdkServices()), parentModelRegistry: ctx.modelRegistry }),
				runRegistry,
				signal,
				stallSeconds: limits.stallSeconds,
				reportSeconds: limits.reportSeconds,
			};
			if (params.tasks && params.tasks.length > 0) {
				const tasks = prepare(params.tasks, ctx, params);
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
									details: makeDetails("parallel")(currentResults, progressRow),
								});
							}
						: undefined,
				});
				settleResumes(results, tasks);
				return {
					content: [{ type: "text", text: formatParallelHandoff(results) }],
					isError: results.some(isFailedResult),
					details: makeDetails("parallel")(results),
					usage: aggregateNestedUsage(results.map((item) => item.usage)),
				};
			}

			const [single] = prepare([{ ...params, task: params.task! }], ctx);
			const result = await runSingleAgent(
				context,
				single,
				onUpdate
					? (currentResult) =>
							onUpdate({
								content: [
									{
										type: "text",
										text: boundFinalHandoff(getCurrentOutput(currentResult) || "(running...)"),
									},
								],
								details: makeDetails("single")([currentResult]),
							})
					: undefined,
			);
			settleResumes([result], [single]);
			return {
				content: [{ type: "text", text: finalHandoffText(result) }],
				isError: isFailedResult(result),
				details: makeDetails("single")([result]),
				usage: aggregateNestedUsage([result.usage]),
			};
		},

		renderCall(args, theme, _context) {
			const target = (item: { model?: string; resume?: string }): string =>
				item.resume ? `resume ${item.resume}` : item.model || "current model";
			if (args.tasks && args.tasks.length > 0) {
				let text =
					theme.fg("toolTitle", theme.bold("subagent ")) + theme.fg("accent", `parallel (${args.tasks.length} tasks)`);
				for (const t of args.tasks.slice(0, 3)) {
					const task = t.task ?? "";
					const preview = task.length > 40 ? `${task.slice(0, 40)}...` : task;
					text += `\n  ${theme.fg("accent", target({ ...t, model: t.model ?? args.model }))}${theme.fg("dim", ` ${preview}`)}`;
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

		renderResult: renderDispatchResult,
	});
}
