/**
 * Subagent tools - Delegate tasks to specialized agents.
 *
 * Of this extension's tools, only load_subagents is active at startup. It enables the compact tool
 * for one user-scoped dispatch and the advanced tool for single, parallel, project-agent, and
 * override requests.
 * Each dispatch starts a fresh in-process SDK session and returns a subagent id. Passing that id
 * as `resume` prompts the same session again while it is still held in memory.
 */

import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { StringEnum } from "@earendil-works/pi-ai";
import { CONFIG_DIR_NAME, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { renderCompactDispatchResult, renderAdvancedDispatchResult } from "./renderers.ts";
import { boundFinalHandoffWithSpill, formatParallelHandoff, getHandoffText } from "./handoffs.ts";
import { Type } from "typebox";
import { type AgentScope, discoverAgents, discoverUserAgents, formatAgentList } from "./agents.ts";
import { buildImplementReviewWorkflowPrompt } from "./implement-review.ts";
import { createLazySdkRunnerServices } from "./sdk-runner.ts";
import {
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
import { ResumableSessions, type ResumableSession } from "./resumable-sessions.ts";
import { reconcileDynamicallyLoadedTools } from "./tool-activation.ts";
import {
	ADVANCED_SUBAGENT_LOADER_TOOL_NAME,
	ADVANCED_SUBAGENT_TOOL_NAME,
	COMPACT_SUBAGENT_TOOL_NAME,
} from "./tool-names.ts";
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
	return `[${run.runId.slice(0, 8)}] ${run.agent} reasoning:${run.thinkingLevel ?? "resolving"} ${run.status}/${run.phase} elapsed:${formatDuration(now - run.startedAt)} ${activityAge}${tool}`;
}

function formatRunDetails(run: RunSnapshot, now: number): string[] {
	const lines = [
		`Run: ${run.runId}`,
		`Agent: ${run.agent}`,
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
	agentScope: AgentScope;
	projectAgentsDir: string | null;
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
		agent: boundIdentifier(result.agent),
		agentSource: result.agentSource,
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
			"Reasoning level for this task, or the default for new parallel items. Overrides the agent model suffix and global default.",
	}),
);

const ResumeParam = Type.Optional(
	Type.String({
		description: "Subagent id from an earlier result; continues that subagent instead of starting one. Replaces agent.",
	}),
);

export const TaskItem = Type.Object({
	agent: Type.Optional(Type.String({ description: "Name of the agent to invoke" })),
	task: Type.String({ description: "Task to delegate to the agent" }),
	resume: ResumeParam,
	cwd: Type.Optional(Type.String({ description: "Working directory for the child SDK session" })),
	thinkingLevel: ThinkingLevelParam,
	timeoutSeconds: TimeoutSeconds,
});

const AgentScopeSchema = StringEnum(["user", "project", "both"] as const, {
	description: 'Which agent directories to use. Default: "user". Use "both" to include project-local agents.',
	default: "user",
});

const CompactSubagentParams = Type.Object({
	agent: Type.Optional(Type.String({ description: "Name of the user-scoped agent to invoke" })),
	task: Type.String({ description: "Task to delegate" }),
	resume: ResumeParam,
	cwd: Type.Optional(Type.String({ description: "Working directory; omit to inherit the parent cwd" })),
});

export const SubagentParams = Type.Object({
	agent: Type.Optional(Type.String({ description: "Name of the agent to invoke (for single mode)" })),
	task: Type.Optional(Type.String({ description: "Task to delegate (for single mode)" })),
	resume: ResumeParam,
	tasks: Type.Optional(
		Type.Array(TaskItem, { description: "Array of {agent or resume, task} for parallel execution" }),
	),
	thinkingLevel: ThinkingLevelParam,
	timeoutSeconds: TimeoutSeconds,
	agentScope: Type.Optional(AgentScopeSchema),
	cwd: Type.Optional(Type.String({ description: "Working directory for the child SDK session (single mode)" })),
});

interface DispatchItem {
	agent?: string;
	task: string;
	resume?: string;
	cwd?: string;
	thinkingLevel?: ParallelItemInput["thinkingLevel"];
}

/** The model-visible text of one finished dispatch. The id follows the bounded text, so truncation cannot drop it. */
function finalHandoffText(result: SingleResult, warnings: readonly string[] = []): string {
	const isError = isFailedResult(result);
	const output = getHandoffText(result, isError) + (isError && warnings.length ? `\n${warnings.join("\n")}` : "");
	// Only the child's own text is bounded and spilled; the status and id around it are always shown.
	const text = `${isError ? `Agent ${formatResultStatus(result) || "failed"}: ` : ""}${boundFinalHandoffWithSpill(output)}`;
	return result.resumeId === undefined ? text : `${text}\n\n[Subagent id: ${result.resumeId}]`;
}

function reportDiscoveryWarnings(warnings: string[], ctx: ExtensionContext): void {
	if (!warnings.length) return;
	const text = boundText(warnings.join("\n"), { maxBytes: DETAILS_TEXT_MAX_BYTES, maxLines: DETAILS_TEXT_MAX_LINES });
	if (ctx.hasUI) ctx.ui.notify(text, "warning");
	else console.error(text);
}

function assertAgentScopeTrusted(agentScope: AgentScope, projectTrusted: boolean): void {
	if (agentScope !== "user" && !projectTrusted) {
		throw new Error("Project agents require a trusted project; approve the project before using project agent scope");
	}
}

export default function (pi: ExtensionAPI, sdkServices = createLazySdkRunnerServices()) {
	const runRegistry = new ActiveRunRegistry();
	const sessions = new ResumableSessions();

	/** Check out every resumed session up front, so a bad id fails the call before anything runs. */
	const checkoutResumes = (items: readonly DispatchItem[]): Array<ResumableSession | undefined> => {
		const checkedOut: Array<ResumableSession | undefined> = [];
		try {
			for (const item of items) {
				if (item.resume === undefined) {
					if (!item.agent) throw new Error("Provide agent for a new subagent, or resume for an earlier one");
					checkedOut.push(undefined);
					continue;
				}
				const entry = sessions.checkout(item.resume);
				checkedOut.push(entry);
				if (item.agent !== undefined && item.agent !== entry.agent.name) {
					throw new Error(`Subagent "${item.resume}" is agent "${entry.agent.name}", not "${item.agent}"`);
				}
				if (item.cwd !== undefined || item.thinkingLevel !== undefined) {
					throw new Error(
						"A resumed subagent keeps its cwd and thinkingLevel; pass only resume, task and timeoutSeconds",
					);
				}
			}
		} catch (error: unknown) {
			checkedOut.forEach((entry, index) => entry && sessions.put(entry, items[index].resume));
			throw error;
		}
		return checkedOut;
	};

	/** Store each child session and give its result the id the parent resumes it with. */
	const settleResumes = (results: readonly SingleResult[], items: readonly DispatchItem[]): void => {
		results.forEach((result, index) => {
			const entry = result.resumable;
			if (entry === undefined) return;
			if (result.settlement === undefined) {
				result.resumeId = sessions.put(entry, items[index].resume);
				return;
			}
			// Still cleaning up after a timeout or abort: the id reads as running until the child settles.
			const id = items[index].resume ?? sessions.reserve();
			result.resumeId = id;
			void result.settlement.then(() => sessions.put(entry, id));
		});
	};

	const catalogWarnings: string[] = [];
	const userAgentCatalog = formatAgentList(
		discoverUserAgents((warning) => catalogWarnings.push(warning)),
		20,
	);
	const catalogText = `${userAgentCatalog.text}${
		userAgentCatalog.remaining > 0 ? `; ${userAgentCatalog.remaining} more` : ""
	}`;

	pi.on("session_shutdown", () => {
		// Timed-out work can still be settling after its tool result has returned.
		runRegistry.shutdown({ preserveActive: true });
		sessions.shutdown();
	});

	const reconcileDispatchTools = (ctx: ExtensionContext): void => {
		const active = pi.getActiveTools();
		const reconciled = reconcileDynamicallyLoadedTools(
			ctx.sessionManager.getBranch(),
			active,
			ADVANCED_SUBAGENT_LOADER_TOOL_NAME,
			[COMPACT_SUBAGENT_TOOL_NAME, ADVANCED_SUBAGENT_TOOL_NAME],
		);
		if (reconciled !== active) pi.setActiveTools(reconciled);
	};

	pi.on("session_start", (_event, ctx) => {
		reportDiscoveryWarnings(catalogWarnings, ctx);
		reconcileDispatchTools(ctx);
	});

	pi.on("session_tree", (_event, ctx) => {
		// Navigating before the loader call must hide the dispatch tools again.
		reconcileDispatchTools(ctx);
	});

	pi.registerTool({
		name: COMPACT_SUBAGENT_TOOL_NAME,
		exposure: "model-only",
		label: "Subagent",
		description: [
			"Delegate one task to a user-scoped subagent. The result ends with a subagent id; pass it as resume with a new task to continue that subagent with its context, within an hour of its last use.",
			`Available agents: ${catalogText}.`,
			SUBAGENT_DISPATCH_GUIDANCE,
			"Omit cwd to inherit the parent working directory.",
			`A final handoff over ${FINAL_HANDOFF_MAX_LINES} lines or ${FINAL_HANDOFF_MAX_BYTES} bytes is truncated, with the full text saved to a file named in the output.`,
		].join(" "),
		parameters: CompactSubagentParams,

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const defaultCwd = validateChildCwd({
				defaultCwd: ctx.cwd,
				projectTrusted: ctx.isProjectTrusted(),
				configDirName: CONFIG_DIR_NAME,
			});
			const cwd =
				params.resume === undefined
					? validateChildCwd({
							requestedCwd: params.cwd,
							defaultCwd,
							projectTrusted: ctx.isProjectTrusted(),
							configDirName: CONFIG_DIR_NAME,
						})
					: undefined;
			const { agents, warnings } = discoverAgents(defaultCwd, "user");
			reportDiscoveryWarnings(warnings, ctx);
			const makeDetails = (results: SingleResult[], elapsedMs?: number): SubagentDetails => ({
				mode: "single",
				agentScope: "user",
				projectAgentsDir: null,
				results: results.map(sanitizeResultForDetails),
				...(elapsedMs === undefined ? {} : { elapsedMs }),
			});
			const [resume] = checkoutResumes([params]);
			const startedAt = performance.now();
			const result = await runSingleAgent(
				{ defaultCwd, agents, sdkServices, runRegistry, signal, keepSessions: true },
				{
					agentName: resume?.agent.name ?? params.agent!,
					task: params.task,
					cwd,
					timeoutSeconds: selectTimeoutSeconds(undefined, undefined),
					resume,
				},
				onUpdate
					? (currentResult) =>
							onUpdate({
								content: [
									{
										type: "text",
										text: boundFinalHandoff(getCurrentOutput(currentResult) || "(running...)"),
									},
								],
								details: makeDetails([currentResult], performance.now() - startedAt),
							})
					: undefined,
			);
			settleResumes([result], [params]);
			const elapsedMs = performance.now() - startedAt;
			return {
				content: [{ type: "text", text: finalHandoffText(result, warnings) }],
				isError: isFailedResult(result),
				details: makeDetails([result], elapsedMs),
				usage: aggregateNestedUsage([result.usage]),
			};
		},

		renderCall(args, theme) {
			const task = args.task ?? "";
			const preview = task.length > 60 ? `${task.slice(0, 60)}...` : task;
			return new Text(
				`${theme.fg("toolTitle", theme.bold("subagent "))}${theme.fg("accent", args.agent ?? (args.resume ? `resume ${args.resume}` : "…"))}\n  ${theme.fg("dim", preview)}`,
				0,
				0,
			);
		},

		renderResult(result, { expanded, isPartial }, theme) {
			return renderCompactDispatchResult(result as AgentToolResult<SubagentDetails>, expanded, isPartial, theme);
		},
	});

	pi.registerTool({
		name: ADVANCED_SUBAGENT_LOADER_TOOL_NAME,
		exposure: "model-only",
		label: "Load Subagents",
		description:
			"Enable subagent delegation (single, parallel, resume) for this session. Call before delegating work to a subagent.",
		promptSnippet: "Subagents available on demand: call load_subagents to enable delegation.",
		parameters: Type.Object({}),
		async execute() {
			const active = pi.getActiveTools();
			const added = [COMPACT_SUBAGENT_TOOL_NAME, ADVANCED_SUBAGENT_TOOL_NAME].filter((name) => !active.includes(name));
			if (added.length === 0) {
				return {
					content: [{ type: "text", text: `Subagent delegation is already enabled. ${catalogText}.` }],
					details: { added: [] },
				};
			}
			pi.setActiveTools([...new Set([...active, ...added])]);
			return {
				content: [
					{
						type: "text",
						text: `Enabled ${added.join(" and ")}. Available agents: ${catalogText}. Use subagent for one task; use subagent_advanced for parallel, project-local, or override behavior.`,
					},
				],
				details: { added },
			};
		},
	});

	pi.registerCommand("implement-review", {
		description: "Guide one resumed implementor and code-reviewer workflow (model-coordinated)",
		handler: async (args, ctx) => {
			try {
				const configured = new Set(
					discoverUserAgents((warning) => reportDiscoveryWarnings([warning], ctx)).map((agent) => agent.name),
				);
				for (const name of ["implementor", "code-reviewer"]) {
					if (!configured.has(name))
						throw new Error(`Missing workflow agent "${name}"; install or configure its definition first`);
				}
				const prompt = buildImplementReviewWorkflowPrompt(args);
				if (ctx.isIdle()) pi.sendUserMessage(prompt);
				else pi.sendUserMessage(prompt, { deliverAs: "followUp" });
			} catch (error: unknown) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});

	pi.registerCommand("agents", {
		description: "List active subagents or inspect one run without using model tokens",
		handler: async (args, ctx) => {
			const requestedId = args.trim();
			const now = Date.now();
			try {
				try {
					reportDiscoveryWarnings(discoverAgents(ctx.cwd, ctx.isProjectTrusted() ? "both" : "user").warnings, ctx);
				} catch (error: unknown) {
					reportDiscoveryWarnings([error instanceof Error ? error.message : String(error)], ctx);
				}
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
		name: ADVANCED_SUBAGENT_TOOL_NAME,
		exposure: "model-only",
		label: "Subagent Advanced",
		description: [
			"Delegate tasks to subagents: single (agent + task) or parallel (tasks).",
			"Each result carries a subagent id; pass it as resume (in place of agent) with a new task to continue that subagent with its context, within an hour of its last use.",
			`A final handoff over ${FINAL_HANDOFF_MAX_LINES} lines or ${FINAL_HANDOFF_MAX_BYTES} bytes, or the largest ones in a parallel batch over ${COMBINED_HANDOFF_MAX_LINES} lines or ${COMBINED_HANDOFF_MAX_BYTES} bytes, is truncated, with the full text saved to a file named in the output.`,
			"Omit optional parameters to use their defaults.",
		].join(" "),
		parameters: SubagentParams,

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const agentScope: AgentScope = params.agentScope ?? "user";
			const projectTrusted = ctx.isProjectTrusted();
			assertAgentScopeTrusted(agentScope, projectTrusted);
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
			const discovery = discoverAgents(defaultCwd, agentScope);
			reportDiscoveryWarnings(discovery.warnings, ctx);
			const agents = discovery.agents;

			if ("chain" in params) throw new Error("Chain mode is no longer supported");
			const hasTasks = (params.tasks?.length ?? 0) > 0;
			const hasSingle = Boolean((params.agent || params.resume) && params.task);
			const modeCount = Number(hasTasks) + Number(hasSingle);
			if (modeCount !== 1) {
				throw new Error("Provide exactly one subagent mode: single or parallel");
			}
			if (hasTasks && params.resume !== undefined) {
				throw new Error("In parallel mode, put resume on the task it applies to");
			}

			const makeDetails =
				(mode: "single" | "parallel") =>
				(results: SingleResult[], elapsedMs?: number, sanitize = sanitizeResultForDetails): SubagentDetails => {
					return {
						mode,
						agentScope,
						projectAgentsDir:
							discovery.projectAgentsDir === null
								? null
								: boundText(discovery.projectAgentsDir, {
										maxBytes: DETAILS_TEXT_MAX_BYTES,
										maxLines: 1,
									}),
						results: results.map(sanitize),
						...(elapsedMs === undefined ? {} : { elapsedMs }),
					};
				};

			const finalizeSingleResult = (result: SingleResult, elapsedMs: number): AgentToolResult<SubagentDetails> => {
				const isError = isFailedResult(result);
				return {
					content: [{ type: "text", text: finalHandoffText(result) }],
					isError,
					details: makeDetails("single")([result], elapsedMs),
					usage: aggregateNestedUsage([result.usage]),
				};
			};

			if (params.tasks && params.tasks.length > 0) {
				const startedAt = performance.now();
				// Validate before checking out, so nothing can throw while sessions are out of the store.
				const cwds = params.tasks.map((item) =>
					item.resume === undefined ? validateRequestedCwd(item.cwd) : undefined,
				);
				const resumes = checkoutResumes(params.tasks);
				const tasks: ParallelItemInput[] = params.tasks.map((item, index) => {
					const resume = resumes[index];
					return resume === undefined
						? {
								agent: item.agent!,
								task: item.task,
								cwd: cwds[index],
								thinkingLevel: item.thinkingLevel,
								timeoutSeconds: item.timeoutSeconds,
							}
						: { agent: resume.agent.name, task: item.task, timeoutSeconds: item.timeoutSeconds, resume };
				});
				// Every child event redraws the whole batch, so sanitize each finished row only once.
				const finishedRows = new WeakMap<SingleResult, SubagentResultDetails>();
				const progressRow = (result: SingleResult): SubagentResultDetails => {
					if (result.state === "queued" || result.state === "running") return sanitizeResultForDetails(result);
					let row = finishedRows.get(result);
					if (row === undefined) finishedRows.set(result, (row = sanitizeResultForDetails(result)));
					return row;
				};
				const results = await runParallel({
					tasks,
					topLevelThinkingLevel: params.thinkingLevel,
					topLevelTimeoutSeconds: params.timeoutSeconds,
					defaultCwd,
					agents,
					sdkServices,
					runRegistry,
					signal,
					keepSessions: true,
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
				settleResumes(results, params.tasks);
				const elapsedMs = performance.now() - startedAt;

				return {
					content: [
						{
							type: "text",
							text: formatParallelHandoff(results),
						},
					],
					isError: results.some(isFailedResult),
					details: makeDetails("parallel")(results, elapsedMs),
					usage: aggregateNestedUsage(results.map((item) => item.usage)),
				};
			}

			const single: DispatchItem = { ...params, task: params.task! };
			const cwd = params.resume === undefined ? validateRequestedCwd(params.cwd) : undefined;
			const [resume] = checkoutResumes([single]);
			const startedAt = performance.now();
			const result = await runSingleAgent(
				{ defaultCwd, agents, sdkServices, runRegistry, signal, keepSessions: true },
				{
					agentName: resume?.agent.name ?? params.agent!,
					task: single.task,
					cwd,
					thinkingLevel: params.thinkingLevel,
					timeoutSeconds: selectTimeoutSeconds(undefined, params.timeoutSeconds),
					resume,
				},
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
			return finalizeSingleResult(result, performance.now() - startedAt);
		},

		renderCall(args, theme, _context) {
			const scope: AgentScope = args.agentScope ?? "user";
			if (args.tasks && args.tasks.length > 0) {
				let text =
					theme.fg("toolTitle", theme.bold("subagent ")) +
					theme.fg("accent", `parallel (${args.tasks.length} tasks)`) +
					theme.fg("muted", ` [${scope}]`);
				for (const t of args.tasks.slice(0, 3)) {
					const task = t.task ?? "";
					const preview = task.length > 40 ? `${task.slice(0, 40)}...` : task;
					text += `\n  ${theme.fg("accent", t.agent ?? (t.resume ? `resume ${t.resume}` : "…"))}${theme.fg("dim", ` ${preview}`)}`;
				}
				if (args.tasks.length > 3) text += `\n  ${theme.fg("muted", `... +${args.tasks.length - 3} more`)}`;
				return new Text(text, 0, 0);
			}
			const agentName = args.agent || (args.resume ? `resume ${args.resume}` : "...");
			const preview = args.task ? (args.task.length > 60 ? `${args.task.slice(0, 60)}...` : args.task) : "...";
			let text =
				theme.fg("toolTitle", theme.bold("subagent ")) +
				theme.fg("accent", agentName) +
				theme.fg("muted", ` [${scope}]`);
			text += `\n  ${theme.fg("dim", preview)}`;
			return new Text(text, 0, 0);
		},

		renderResult(result, options, theme) {
			return renderAdvancedDispatchResult(result, options, theme);
		},
	});
}
