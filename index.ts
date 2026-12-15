/**
 * Subagent tool - Delegate tasks to child agent sessions running on a chosen model.
 *
 * The subagent tool runs one task or a parallel batch. Each dispatch starts a fresh in-process SDK
 * session and returns a subagent id; passing that id as `resume` prompts the same session again while
 * it is still held in memory.
 */

import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG_DIR_NAME, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { renderDispatchResult } from "./renderers.ts";
import { boundWithSpill, formatParallelHandoff, getHandoffText, interventionNote } from "./handoffs.ts";
import { Type } from "typebox";
import { modelReference, resolveChildModel, type ChildModel, type ThinkingLevel } from "./models.ts";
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
	boundFinalHandoff,
	boundText,
	FINAL_HANDOFF_MAX_BYTES,
	type UsageCallback,
	validateChildCwd,
} from "./sdk-runner-core.ts";
import { ActiveRunRegistry, type RunSnapshot } from "./run-registry.ts";
import { ResumableSessions } from "./resumable-sessions.ts";
import { formatDuration, ThreadView } from "./thread-view.ts";

const SUBAGENT_TOOL_NAME = "subagent";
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
		...(result.operatorIntervened ? { operatorIntervened: true as const } : {}),
		timeoutSeconds: result.timeoutSeconds,
		timing: { ...result.timing },
		...(result.thinkingLevel === undefined ? {} : { thinkingLevel: result.thinkingLevel }),
		...(result.startedAt === undefined ? {} : { startedAt: result.startedAt }),
		...(result.lastTurnAt === undefined ? {} : { lastTurnAt: result.lastTurnAt }),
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

const SubagentParams = Type.Object(
	{
		tasks: Type.Array(
			Type.Object(
				{
					task: Type.String({ minLength: 1 }),
					model: Type.Optional(
						Type.String({
							description: 'Name identifying one enabled model, such as "opus". Default: your own model.',
						}),
					),
					resume: Type.Optional(Type.String()),
					thinkingLevel: Type.Optional(
						Type.Unsafe<ThinkingLevel>({
							type: "string",
							enum: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
						}),
					),
				},
				// Without this a misplaced field, such as a top-level model, is dropped and the call runs on defaults.
				{ additionalProperties: false },
			),
			{ minItems: 1 },
		),
	},
	{ additionalProperties: false },
);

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
type PreparedItem = SingleAgentRunRequest & { resumeId: string };

/** The model-visible text of one finished dispatch. The id follows the bounded text, so truncation cannot drop it. */
function finalHandoffText(result: SingleResult, transcriptFile?: string): string {
	const isError = isFailedResult(result);
	// Only the child's own text is bounded and spilled; the status and id around it are always shown.
	const text = `${isError ? `Agent ${formatResultStatus(result) || "failed"}: ` : ""}${boundWithSpill(getHandoffText(result), FINAL_HANDOFF_MAX_BYTES)}`;
	const note = interventionNote(result);
	const noted = note === undefined ? text : `${text}\n\n[Note: ${note}]`;
	if (result.resumeId === undefined) return noted;
	const transcript = transcriptFile === undefined ? "" : `; transcript: ${transcriptFile}`;
	return `${noted}\n\n[Subagent id: ${result.resumeId}${transcript}]`;
}

/** The models a subagent may run on: pi's enabled models, or every available model when none are configured. */
function enabledModels(ctx: ExtensionContext): readonly ChildModel[] {
	return ctx.scopedModels.length > 0
		? ctx.scopedModels.map((scoped) => scoped.model)
		: ctx.modelRegistry.getAvailable();
}

export default function (pi: ExtensionAPI, sdkServices = createLazySdkRunnerServices(), limits: SubagentLimits = {}) {
	const runRegistry = new ActiveRunRegistry();
	// Children write their transcripts here, so the parent can search what a subagent did.
	const transcriptDir = join(tmpdir(), `pi-subagent-transcripts-${randomBytes(8).toString("hex")}`);
	const sessions = new ResumableSessions({ transcriptDir });
	// Children can outlive the parent session that started them; their usage must not reach the next one.
	let parentGeneration = 0;
	/** Add a child's usage to the parent session's footer cost and /session, by model, as it is billed. */
	const billTo = (resumeId: string): UsageCallback => {
		const generation = parentGeneration;
		return (record) => {
			if (generation === parentGeneration) pi.appendUsage({ kind: "subagent", ...record, note: resumeId });
		};
	};

	/** Validate every item, then check out the resumed sessions, so a bad call fails before anything runs. */
	const prepare = (items: readonly DispatchItem[], ctx: ExtensionContext): PreparedItem[] => {
		const models = enabledModels(ctx);
		const scoped = ctx.scopedModels.length > 0;
		const fresh = items.map((item) => {
			if (item.resume !== undefined) {
				// Naming the model it already runs on is harmless. Another model must fail: dropping it
				// would let the parent believe a different model did the work. An unknown id fails at checkout.
				const held = item.model === undefined ? undefined : sessions.modelOf(item.resume);
				if (held !== undefined) {
					const others = models.filter((model) => modelReference(model) !== modelReference(held));
					const named = resolveChildModel(item.model!, [held, ...others], scoped);
					if (named !== held) {
						throw new Error(
							`Subagent "${item.resume}" runs on ${modelReference(held)} and keeps its model; omit model, or start a new subagent on ${modelReference(named)}`,
						);
					}
				}
				return undefined;
			}
			const model: ChildModel | undefined =
				item.model === undefined ? ctx.model : resolveChildModel(item.model, models, scoped);
			if (model === undefined) throw new Error("The parent has no current model; provide model");
			// The item's own level, then a :level suffix in enabledModels. Unset leaves it to pi settings.
			const thinkingLevel =
				item.thinkingLevel ??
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
				if (started) {
					const resumeId = sessions.reserve();
					const transcriptFile = sessions.transcriptFile(resumeId);
					prepared.push({ ...started, task, timeoutSeconds, resumeId, transcriptFile, onUsage: billTo(resumeId) });
				} else {
					// A given thinking level is applied to the resumed session; unset, it keeps its current one.
					const { thinkingLevel } = item;
					prepared.push({
						...sessions.checkout(item.resume!),
						task,
						timeoutSeconds,
						thinkingLevel,
						resumeId: item.resume!,
					});
				}
			});
		} catch (error: unknown) {
			for (const { model, session, resumeId } of prepared) {
				if (session !== undefined) sessions.put({ model, session }, resumeId);
				else sessions.release(resumeId);
			}
			throw error;
		}
		return prepared;
	};

	/** Store each child session and give its result the id the parent resumes it with. */
	const settleResumes = (results: readonly SingleResult[], items: readonly PreparedItem[]): void => {
		results.forEach((result, index) => {
			const entry = result.resumable;
			const id = items[index].resumeId;
			if (entry === undefined) {
				sessions.release(id);
				return;
			}
			if (result.settlement === undefined) {
				result.resumeId = sessions.put(entry, id);
				return;
			}
			// Still cleaning up after a timeout or abort: the id reads as running until the child settles.
			result.resumeId = id;
			void result.settlement.then(() => sessions.put(entry, id));
		});
	};

	pi.on("session_shutdown", () => {
		parentGeneration++;
		// Timed-out work can still be settling after its tool result has returned.
		runRegistry.shutdown({ preserveActive: true });
		sessions.shutdown();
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
			"Delegate focused, self-contained tasks to subagents; several tasks run in parallel.",
			"Do not run expensive operations such as builds in parallel.",
			"To continue a subagent with its context, pass the id from its result as resume with a new task, within 55 minutes of its last use; it keeps its model, and a given thinkingLevel applies from then on.",
			"Omit optional parameters to use their defaults.",
		].join(" "),
		parameters: SubagentParams,

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const cwd = validateChildCwd(ctx.cwd, ctx.isProjectTrusted(), CONFIG_DIR_NAME);

			if (params.tasks.length === 0) throw new Error("Provide at least one task");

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
			if (params.tasks.length > 1) {
				const tasks = prepare(params.tasks, ctx);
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
					content: [
						{ type: "text", text: formatParallelHandoff(results, undefined, join(transcriptDir, "<id>.jsonl")) },
					],
					isError: results.some(isFailedResult),
					details: makeDetails("parallel")(results),
				};
			}

			const [single] = prepare(params.tasks, ctx);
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
				content: [
					{
						type: "text",
						text: finalHandoffText(result, result.resumeId && join(transcriptDir, `${result.resumeId}.jsonl`)),
					},
				],
				isError: isFailedResult(result),
				details: makeDetails("single")([result]),
			};
		},

		renderCall(args, theme, _context) {
			const target = (item: { model?: string; resume?: string }): string =>
				item.resume ? `resume ${item.resume}` : item.model || "current model";
			// Arguments are partial while the call streams in.
			const tasks = args.tasks ?? [];
			if (tasks.length > 1) {
				let text =
					theme.fg("toolTitle", theme.bold("subagent ")) + theme.fg("accent", `parallel (${tasks.length} tasks)`);
				for (const t of tasks.slice(0, 3)) {
					const task = t.task ?? "";
					const preview = task.length > 40 ? `${task.slice(0, 40)}...` : task;
					text += `\n  ${theme.fg("accent", target(t))}${theme.fg("dim", ` ${preview}`)}`;
				}
				if (tasks.length > 3) text += `\n  ${theme.fg("muted", `... +${tasks.length - 3} more`)}`;
				return new Text(text, 0, 0);
			}
			const single: Partial<DispatchItem> = tasks[0] ?? {};
			const preview = single.task ? (single.task.length > 60 ? `${single.task.slice(0, 60)}...` : single.task) : "...";
			return new Text(
				`${theme.fg("toolTitle", theme.bold("subagent "))}${theme.fg("accent", target(single))}\n  ${theme.fg("dim", preview)}`,
				0,
				0,
			);
		},

		renderResult: renderDispatchResult,
	});
}
