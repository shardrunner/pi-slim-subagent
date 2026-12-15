import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	fauxProvider,
	fauxAssistantMessage,
	getCurrentTools,
	InMemoryCredentialStore,
	validateToolArguments,
} from "@earendil-works/pi-ai";
import {
	ModelRegistry,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	DefaultResourceLoader,
	createAgentSession,
	createCodemodeExtension,
	initTheme,
	type ExtensionAPI,
	type ExtensionToolContext,
	type ToolDefinition,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import register from "./index.ts";
import { renderDispatchResult } from "./renderers.ts";
import { boundWithSpill, formatParallelHandoff, interventionNote } from "./handoffs.ts";
import { collectSdkTask, createEmptyUsage, COMBINED_HANDOFF_MAX_BYTES } from "./sdk-runner-core.ts";
import type { SingleResult } from "./sdk-orchestration-core.ts";

function result(requestedModel: string, text: string, failed = false): SingleResult {
	return {
		state: failed ? "failed" : "succeeded",
		requestedModel,
		task: "test",
		exitCode: failed ? 1 : 0,
		messages: [{ role: "assistant", content: [{ type: "text", text }] }],
		usage: createEmptyUsage(),
		timedOut: false,
		aborted: false,
		timeoutSeconds: 1,
		timing: { totalMs: 0, setupMs: 0, timedOut: false },
	};
}

test("a handoff says that the human operator intervened, and nothing more when they did not", () => {
	const steered = { ...result("agent-0", "used the mock clock"), operatorIntervened: true as const };
	const output = formatParallelHandoff([steered, result("agent-1", "plain")], () => "/spill");
	assert.equal(
		output,
		"Parallel: 2/2 succeeded\n\n### 1 (the human operator manually redirected it while it ran)\n\nused the mock clock\n\n### 2\n\nplain",
	);
	assert.equal(interventionNote(result("agent-1", "plain")), undefined);
});

test("parallel handoffs retain every agent status and stay within the combined budget", () => {
	for (const count of [1, 8, 20]) {
		const spilled: string[] = [];
		const results = Array.from({ length: count }, (_, i) =>
			result(`agent-${i}`, `finding-${i}\n` + "😀".repeat(30_000), i === count - 1),
		);
		const output = formatParallelHandoff(results, (text) => `/spill/${spilled.push(text)}`);
		for (let i = 0; i < count; i++) {
			assert.match(output, new RegExp(`### ${i + 1}( failed)?\n\nfinding-${i}\n`));
			assert.match(output, new RegExp(`finding-${i}\n`));
			assert.match(output, new RegExp(`\\[Output truncated\\. Full output: /spill/${i + 1}\\]`));
		}
		assert.deepEqual(
			spilled,
			results.map((r) => (r.messages[0].content as Array<{ text: string }>)[0].text),
		);
		assert.match(output, new RegExp(`### ${count} failed\n`));
		assert.ok(Buffer.byteLength(output) <= COMBINED_HANDOFF_MAX_BYTES);
	}
});

test("parallel handoffs only shrink the results that exceed the shared budget", () => {
	const small = Array.from({ length: 19 }, (_, i) => result(`small-${i}`, `small finding ${i} ` + "s".repeat(500)));
	const big = result("big", "big finding\n" + "b".repeat(100_000));
	const spilled: string[] = [];
	const output = formatParallelHandoff([...small, big], (text) => `/spill/${spilled.push(text)}`);
	for (let i = 0; i < small.length; i++) assert.ok(output.includes(`small finding ${i} ` + "s".repeat(500)));
	assert.equal(spilled.length, 1);
	assert.match(output, /big finding\nb{20000,}\n\n\[Output truncated\. Full output: \/spill\/1\]/);
	assert.ok(Buffer.byteLength(output) <= COMBINED_HANDOFF_MAX_BYTES);
});

test("parallel handoffs spill the untruncated child output", () => {
	const full = "f".repeat(40_000);
	const truncated = { ...result("big", "f".repeat(100)), fullOutput: full };
	const spilled: string[] = [];
	const output = formatParallelHandoff([truncated], (text) => `/spill/${spilled.push(text)}`);
	assert.deepEqual(spilled, [full]);
	assert.match(output, /\[Output truncated\. Full output: \/spill\/1\]$/);
});

test("a cleanup failure does not replace what the child reported", () => {
	const reported = { ...result("agent-0", "report: halfway through", true), timedOut: true };
	const unsettled = { ...reported, errorMessage: "abort(): still running", cleanupError: "abort(): still running" };
	assert.equal(
		formatParallelHandoff([unsettled], () => "/spill", "/t/<id>.jsonl"),
		"Parallel: 0/1 succeeded\n\n### 1 failed: timed out after 1s\n\nreport: halfway through\n\n[Cleanup error: abort(): still running]",
	);
	// Any other error is the result; a transcript location is named only when a result has an id.
	const errored = { ...reported, errorMessage: "provider error", resumeId: "abc123" };
	assert.equal(
		formatParallelHandoff([errored], () => "/spill", "/t/<id>.jsonl"),
		"Parallel: 0/1 succeeded. Transcripts: /t/<id>.jsonl\n\n### 1 [id: abc123] failed: timed out after 1s\n\nprovider error",
	);
});

test("a failed spill keeps the bounded output and says why", () => {
	const bounded = boundWithSpill("x".repeat(1000), 200, () => {
		throw new Error("ENOSPC: no space left on device");
	});
	assert.match(
		bounded,
		/^x+\n\n\[Output truncated\. Saving the full output failed: ENOSPC: no space left on device\]$/,
	);
	assert.ok(Buffer.byteLength(bounded) <= 200);
});

test("single handoffs spill to a readable file only when over budget", () => {
	const bounds = 200;
	assert.equal(boundWithSpill("short", bounds), "short");
	const full = "x".repeat(1000);
	const bounded = boundWithSpill(full, bounds);
	const spillPath = /\[Output truncated\. Full output: (.+)\]$/.exec(bounded)?.[1];
	assert.ok(spillPath);
	try {
		assert.equal(readFileSync(spillPath, "utf8"), full);
		assert.ok(Buffer.byteLength(bounded) <= bounds);
	} finally {
		rmSync(dirname(spillPath), { recursive: true });
	}
});

test(
	"registered tools execute with the real SDK and resume in-memory sessions until reload",
	{ timeout: 15_000 },
	async () => {
		const root = mkdtempSync(join(tmpdir(), "subagent-integration-"));
		const oldDir = process.env.PI_CODING_AGENT_DIR;
		const oldHome = process.env.HOME;
		const oldOffline = process.env.PI_OFFLINE;
		process.env.PI_CODING_AGENT_DIR = root;
		process.env.HOME = root;
		process.env.PI_OFFLINE = "1";
		const events = new Map<string, (...args: any[]) => any>();
		const tools = new Map<string, ToolDefinition<any>>();
		const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
		const billed: { note?: string }[] = [];
		const pi = {
			appendUsage: (record: { note?: string }) => billed.push(record),
			on: (name: string, handler: (...args: any[]) => any) => events.set(name, handler),
			registerTool: (tool: ToolDefinition<any>) => tools.set(tool.name, tool),
			registerCommand: (name: string, command: { handler: (args: string, ctx: any) => Promise<void> }) =>
				commands.set(name, command),
		} as unknown as ExtensionAPI;
		try {
			writeFileSync(join(root, "settings.json"), JSON.stringify({ defaultTools: ["codemode"] }));
			mkdirSync(join(root, "extensions"));
			writeFileSync(join(root, "extensions", "forbidden.ts"), 'throw new Error("Child loaded extensions");');
			const modelRuntime = await ModelRuntime.create({
				credentials: new InMemoryCredentialStore(),
				modelsPath: null,
				modelsStorePath: join(root, "models-store.json"),
				allowModelNetwork: false,
				refreshOnCreate: false,
			});
			const faux = fauxProvider({
				provider: "offline",
				models: [{ id: "faux", reasoning: true }],
				tokensPerSecond: Infinity,
			});
			modelRuntime.registerNativeProvider(faux.provider);
			const parent = SessionManager.create(root, join(root, "parent"));
			parent.appendMessage({ role: "user", content: "parent", timestamp: Date.now() });
			parent.appendMessage(fauxAssistantMessage("parent ready"));
			const ctx = {
				cwd: root,
				isProjectTrusted: () => true,
				sessionManager: parent,
				scopedModels: [{ model: faux.getModel() }],
				modelRegistry: { getAvailable: () => [], getRegisteredNativeProvider: () => undefined },
			} as unknown as ExtensionToolContext;
			const limits: { timeoutSeconds?: number; stallSeconds?: number } = {};
			register(pi, async () => ({ modelRuntime }), limits);
			assert.equal(tools.get("subagent")!.exposure, "model-only");
			assert.deepEqual([...tools.keys()], ["subagent"]);
			assert.equal(events.has("tool_result"), false);
			const invoke = async (name: string, args: Record<string, unknown>) =>
				tools.get(name)!.execute("call", args, undefined, undefined, ctx);
			const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as Theme;
			// Arguments arrive piece by piece while the call streams in.
			for (const partial of [{}, { tasks: [{}] }, { tasks: [{ resume: "abc123" }, {}] }]) {
				assert.doesNotThrow(() => tools.get("subagent")!.renderCall!(partial, theme, {} as never).render(80));
			}
			const schema = tools.get("subagent")!.parameters as { properties: Record<string, unknown> };
			assert.deepEqual(Object.keys(schema.properties).sort(), ["tasks"]);

			const parentTranscripts = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((file) =>
				file.endsWith(".jsonl"),
			);
			assert.equal(parentTranscripts.length, 1);
			faux.setResponses([
				(context) => {
					// The parent's extension-only default tools do not exist in a child; it falls back to pi's built-ins.
					assert.deepEqual(
						getCurrentTools(context.messages).map((tool) => tool.name),
						["read", "bash", "edit", "write"],
					);
					assert.match(JSON.stringify(context.messages), /You are running as a subagent\./);
					return fauxAssistantMessage("fresh result");
				},
			]);
			const fresh = await invoke("subagent", { tasks: [{ model: "faux", task: "fresh task" }] });
			assert.match(JSON.stringify(fresh.content), /fresh result/);
			assert.equal(fresh.isError, false);
			assert.equal(fresh.usage, undefined);
			const freshId = (fresh.details as any).results[0].resumeId;
			assert.match(freshId, /^[a-f0-9]{6}$/);
			assert.deepEqual(
				billed.map((record) => record.note),
				[freshId],
			);
			// The result names the child's transcript, after the id.
			const freshText = (fresh.content[0] as { text: string }).text;
			const transcriptFile = new RegExp(`\\n\\n\\[Subagent id: ${freshId}; transcript: (\\S+)\\]$`).exec(freshText)![1];
			const transcriptDir = dirname(transcriptFile);
			assert.equal(transcriptFile, join(transcriptDir, `${freshId}.jsonl`));
			assert.match(readFileSync(transcriptFile, "utf8"), /fresh task[\s\S]*fresh result/);
			// The declaration is the same in every session: no per-session path.
			assert.doesNotMatch(tools.get("subagent")!.description, /transcript|tmp/);
			const transcripts = () =>
				readdirSync(root, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".jsonl"));
			faux.setResponses([fauxAssistantMessage("remember the codeword walnut")]);
			const created = await invoke("subagent", { tasks: [{ model: "faux", task: "Remember walnut" }] });
			assert.equal(created.isError, false);
			const id = (created.details as any).results[0].resumeId;
			assert.match(id, /^[a-f0-9]{6}$/);
			assert.notEqual(id, freshId);
			faux.setResponses([
				(context) => {
					assert.match(JSON.stringify(context.messages), /remember the codeword walnut/);
					return fauxAssistantMessage("walnut");
				},
			]);
			const resumed = await invoke("subagent", { tasks: [{ resume: id, task: "What was the codeword?" }] });
			assert.equal(resumed.isError, false);
			assert.match(JSON.stringify(resumed.content), /walnut/);
			assert.equal((resumed.details as any).results[0].resumeId, id);
			assert.equal((resumed.details as any).results[0].requestedModel, "offline/faux");
			// A resumed child keeps billing under its id.
			assert.equal(billed.filter((record) => record.note === id).length, 2);

			// A parallel batch can mix a resumed subagent with a new one, and either can be resumed afterwards.
			faux.setResponses([
				(context) =>
					fauxAssistantMessage(JSON.stringify(context.messages).includes("walnut") ? "still walnut" : "new agent"),
				(context) =>
					fauxAssistantMessage(JSON.stringify(context.messages).includes("walnut") ? "still walnut" : "new agent"),
			]);
			const batch = await invoke("subagent", {
				tasks: [
					{ resume: id, task: "Repeat the codeword" },
					{ model: "faux", task: "Say hello" },
				],
			});
			assert.equal(batch.isError, false);
			const batchText = (batch.content[0] as { text: string }).text;
			const secondId = (batch.details as any).results[1].resumeId;
			assert.equal(
				batchText,
				`Parallel: 2/2 succeeded. Transcripts: ${join(transcriptDir, "<id>.jsonl")}\n\n### 1 [id: ${id}]\n\nstill walnut\n\n### 2 [id: ${secondId}]\n\nnew agent`,
			);
			faux.setResponses([
				(context) => {
					assert.match(JSON.stringify(context.messages), /Say hello/);
					return fauxAssistantMessage("second resume");
				},
			]);
			const secondResumed = await invoke("subagent", { tasks: [{ resume: secondId, task: "Again" }] });
			assert.match(JSON.stringify(secondResumed.content), /second resume/);

			// A rejected call leaves the sessions it named resumable.
			const twoModels = {
				...ctx,
				scopedModels: [{ model: faux.getModel() }, { model: { provider: "offline", id: "other" } }],
			};
			await assert.rejects(
				tools
					.get("subagent")!
					.execute(
						"call",
						{ tasks: [{ resume: id, model: "other", task: "x" }] },
						undefined,
						undefined,
						twoModels as never,
					),
				new RegExp(
					`Subagent "${id}" runs on offline/faux and keeps its model; omit model, or start a new subagent on offline/other`,
				),
			);
			// Naming the model it already runs on is accepted.
			faux.setResponses([fauxAssistantMessage("same model")]);
			const sameModel = await invoke("subagent", { tasks: [{ resume: id, model: "faux", task: "x" }] });
			assert.match(JSON.stringify(sameModel.content), /same model/);
			await assert.rejects(
				invoke("subagent", {
					tasks: [
						{ resume: id, task: "x" },
						{ resume: "nope", task: "y" },
					],
				}),
				/Unknown subagent id "nope"/,
			);
			await assert.rejects(
				invoke("subagent", {
					tasks: [
						{ resume: id, task: "x" },
						{ resume: id, task: "y" },
					],
				}),
				/still running/,
			);
			// Without a model, a subagent runs on the parent's current model.
			faux.setResponses([fauxAssistantMessage("default model result")]);
			const defaulted = await tools
				.get("subagent")!
				.execute("call", { tasks: [{ task: "x" }] }, undefined, undefined, { ...ctx, model: faux.getModel() } as never);
			assert.match(JSON.stringify(defaulted.content), /default model result/);
			assert.equal((defaulted.details as any).results[0].requestedModel, "offline/faux");
			await assert.rejects(invoke("subagent", { tasks: [{ task: "x" }] }), /no current model/);
			// A :level suffix in enabledModels is the default thinking level; the dispatch can override it.
			const leveled = { ...ctx, scopedModels: [{ model: faux.getModel(), thinkingLevel: "low" }] };
			const seen: unknown[] = [];
			const recordLevel = (_context: unknown, options: { reasoning?: unknown } | undefined) => {
				seen.push(options?.reasoning);
				return fauxAssistantMessage("leveled");
			};
			faux.setResponses([recordLevel, recordLevel]);
			const run = (args: Record<string, unknown>) =>
				tools.get("subagent")!.execute("call", args, undefined, undefined, leveled as never);
			await run({ tasks: [{ model: "faux", task: "x" }] });
			await run({ tasks: [{ model: "faux", task: "x", thinkingLevel: "high" }] });
			assert.deepEqual(seen, ["low", "high"]);
			// A provider that a parent extension registered is reused by the child, without loading that extension.
			const parentRuntime = await ModelRuntime.create({
				credentials: new InMemoryCredentialStore(),
				modelsPath: null,
				modelsStorePath: join(root, "parent-models-store.json"),
				allowModelNetwork: false,
				refreshOnCreate: false,
			});
			const extension = fauxProvider({ provider: "claude-code", models: [{ id: "faux" }], tokensPerSecond: Infinity });
			parentRuntime.registerNativeProvider(extension.provider);
			const inheriting = { ...ctx, model: extension.getModel(), modelRegistry: new ModelRegistry(parentRuntime) };
			extension.setResponses([fauxAssistantMessage("inherited provider result")]);
			const inherited = await tools
				.get("subagent")!
				.execute("call", { tasks: [{ task: "x" }] }, undefined, undefined, inheriting as never);
			assert.match(JSON.stringify(inherited.content), /inherited provider result/);
			assert.equal((inherited.details as any).results[0].requestedModel, "claude-code/faux");
			// The registration stays out of the shared runtime.
			assert.equal(modelRuntime.getModel("claude-code", "faux"), undefined);
			// A model that neither the child runtime nor a parent-registered provider knows cannot run.
			const foreign = await tools.get("subagent")!.execute("call", { tasks: [{ task: "x" }] }, undefined, undefined, {
				...ctx,
				model: { provider: "claude-code", id: "faux" },
			} as never);
			assert.equal(foreign.isError, true);
			assert.match(JSON.stringify(foreign.content), /claude-code\/faux is not available to subagents; pass model/);
			assert.equal((foreign.details as any).results[0].resumeId, undefined);
			// A thinking level given with resume applies from that prompt on; later resumes keep it.
			assert.notEqual((created.details as any).results[0].thinkingLevel, "low");
			const resumedLevels: unknown[] = [];
			const recordResumedLevel =
				(reply: string) => (_context: unknown, options: { reasoning?: unknown } | undefined) => {
					resumedLevels.push(options?.reasoning);
					return fauxAssistantMessage(reply);
				};
			faux.setResponses([recordResumedLevel("relevelled"), recordResumedLevel("walnut once more")]);
			const relevelled = await invoke("subagent", { tasks: [{ resume: id, thinkingLevel: "low", task: "x" }] });
			assert.equal(relevelled.isError, false);
			assert.equal((relevelled.details as any).results[0].thinkingLevel, "low");
			const afterRejections = await invoke("subagent", { tasks: [{ resume: id, task: "And again?" }] });
			assert.match(JSON.stringify(afterRejections.content), /walnut once more/);
			assert.equal((afterRejections.details as any).results[0].thinkingLevel, "low");
			assert.deepEqual(resumedLevels, ["low", "low"]);

			// A child still stopping after a timeout keeps its id, which reads as running until it settles.
			let finishSlowReply!: () => void;
			faux.setResponses([
				() => new Promise((resolve) => (finishSlowReply = () => resolve(fauxAssistantMessage("too late")))),
			]);
			limits.timeoutSeconds = 0.05;
			const slow = await invoke("subagent", { tasks: [{ model: "faux", task: "Take your time" }] });
			delete limits.timeoutSeconds;
			assert.equal(slow.isError, true);
			assert.equal((slow.details as any).results[0].timedOut, true);
			const slowId = (slow.details as any).results[0].resumeId;
			assert.match(slowId, /^[a-f0-9]{6}$/);
			await assert.rejects(invoke("subagent", { tasks: [{ resume: slowId, task: "Anything yet?" }] }), /still running/);
			finishSlowReply();
			faux.setResponses([fauxAssistantMessage("recovered")]);
			let recovered;
			for (let attempt = 0; recovered === undefined; attempt++) {
				try {
					recovered = await invoke("subagent", { tasks: [{ resume: slowId, task: "What did you find?" }] });
				} catch (error: unknown) {
					if (attempt > 200 || !/still running/.test(String(error))) throw error;
					await new Promise((resolve) => setTimeout(resolve, 10));
				}
			}
			assert.match(JSON.stringify(recovered.content), /recovered/);

			// A child that goes quiet is interrupted, and its status report comes back as the failed result.
			faux.setResponses([
				(_context, options) =>
					new Promise((_resolve, reject) =>
						options?.signal?.addEventListener("abort", () => reject(new Error("provider aborted"))),
					),
				fauxAssistantMessage("report: halfway through"),
			]);
			limits.stallSeconds = 0.05;
			const stalled = await invoke("subagent", { tasks: [{ model: "faux", task: "Go quiet" }] });
			delete limits.stallSeconds;
			assert.equal(stalled.isError, true);
			assert.equal((stalled.details as any).results[0].stalledAfterSeconds, 0.05);
			assert.match(
				JSON.stringify(stalled.content),
				/Agent stalled: no activity for 0\.05s: report: halfway through.*Subagent id: [a-f0-9]{6}/,
			);

			// A child writes nothing into the parent's session directory, and a reload drops every session.
			assert.deepEqual(transcripts(), parentTranscripts);
			await events.get("session_shutdown")!({}, ctx);
			assert.equal(existsSync(transcriptDir), false);
			register(pi, async () => ({ modelRuntime }));
			await assert.rejects(
				invoke("subagent", { tasks: [{ resume: id, task: "What was the codeword?" }] }),
				/Unknown subagent id/,
			);

			// An unknown model fails the whole call before any child starts.
			const callsBefore = faux.state.callCount;
			await assert.rejects(
				invoke("subagent", { tasks: [{ model: "missing", task: "test" }] }),
				/Unknown model "missing"\. Enabled models: offline\/faux\./,
			);
			await assert.rejects(
				invoke("subagent", {
					tasks: [
						{ model: "faux", task: "test" },
						{ model: "missing", task: "test" },
					],
				}),
				/Unknown model "missing"/,
			);
			await assert.rejects(invoke("subagent", { tasks: [{ model: "", task: "test" }] }), /Unknown model ""/);
			assert.equal(faux.state.callCount, callsBefore);
			// Without enabledModels, any available model can be named.
			const unscoped = {
				...ctx,
				scopedModels: [],
				modelRegistry: { getAvailable: () => [faux.getModel()], getRegisteredNativeProvider: () => undefined },
			};
			faux.setResponses([fauxAssistantMessage("unscoped result")]);
			const unscopedResult = await tools
				.get("subagent")!
				.execute("call", { tasks: [{ model: "offline/faux", task: "test" }] }, undefined, undefined, unscoped as never);
			assert.match(JSON.stringify(unscopedResult.content), /unscoped result/);
			await assert.rejects(
				tools
					.get("subagent")!
					.execute("call", { tasks: [{ model: "missing", task: "test" }] }, undefined, undefined, unscoped as never),
				/Unknown model "missing"\. No enabledModels are set in pi settings; name an available model as provider\/id, such as offline\/faux\./,
			);
			// The schema rejects what execute would otherwise run on defaults: misplaced or misspelt fields and empty tasks.
			const validate = (args: Record<string, unknown>) =>
				validateToolArguments(tools.get("subagent")! as never, {
					type: "toolCall",
					id: "call",
					name: "subagent",
					arguments: args as never,
				});
			assert.deepEqual(validate({ tasks: [{ task: "x", model: "faux" }] }), { tasks: [{ task: "x", model: "faux" }] });
			assert.throws(() => validate({ model: "faux", tasks: [{ task: "x" }] }), /model/);
			assert.throws(() => validate({ tasks: [{ task: "x", models: "faux" }] }), /models/);
			assert.throws(() => validate({ tasks: [{ task: "" }] }), /task/);
			assert.throws(() => validate({ tasks: [] }), /tasks/);
			await assert.rejects(invoke("subagent", { tasks: [] }), /at least one task/);
			await events.get("session_shutdown")!({}, ctx);
		} finally {
			for (const [key, value] of Object.entries({
				PI_CODING_AGENT_DIR: oldDir,
				HOME: oldHome,
				PI_OFFLINE: oldOffline,
			})) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			rmSync(root, { recursive: true, force: true });
		}
	},
);

test(
	"codemode-only keeps orchestration direct and native failures survive the SDK pipeline",
	{ timeout: 15_000 },
	async () => {
		const root = mkdtempSync(join(tmpdir(), "subagent-exposure-"));
		const oldDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = root;
		try {
			const modelRuntime = await ModelRuntime.create({
				credentials: new InMemoryCredentialStore(),
				modelsPath: null,
				modelsStorePath: join(root, "models-store.json"),
				allowModelNetwork: false,
				refreshOnCreate: false,
			});
			const faux = fauxProvider({ provider: "exposure-test", tokensPerSecond: Infinity });
			modelRuntime.registerNativeProvider(faux.provider);
			const names = ["subagent"];
			const settingsManager = SettingsManager.inMemory({ defaultTools: ["codemode"], compaction: { enabled: false } });
			const loader = new DefaultResourceLoader({
				cwd: root,
				agentDir: root,
				settingsManager,
				noExtensions: true,
				noSkills: true,
				extensionFactories: [
					(pi) => {
						register(pi, async () => {
							throw new Error("Must not start a child");
						});
						pi.registerTool({
							name: "probe",
							label: "Probe",
							description: "Test nested exposure",
							exposure: "model-only",
							parameters: Type.Object({}),
							async execute(_id, _params, _signal, _update, ctx) {
								for (const name of names) {
									assert.ok(!ctx.tools.some((tool) => tool.name === name));
									const outcome = await ctx.executeTool(name, {});
									assert.equal(outcome.isError, true);
								}
								return { content: [{ type: "text", text: "nested calls rejected" }], details: undefined };
							},
						});
					},
					createCodemodeExtension({ mode: "only" }),
				],
			});
			await loader.reload();
			const { session } = await createAgentSession({
				cwd: root,
				agentDir: root,
				modelRuntime,
				model: faux.getModel(),
				settingsManager,
				resourceLoader: loader,
				sessionManager: SessionManager.inMemory(root),
			});
			try {
				await session.bindExtensions({});
				assert.ok(session.getActiveToolNames().includes("codemode"));
				const call = (name: string, args = {}) =>
					fauxAssistantMessage([{ type: "toolCall", id: name, name, arguments: args }]);
				faux.setResponses([
					(context) => {
						const declared = getCurrentTools(context.messages).map((tool) => tool.name);
						for (const name of names) assert.ok(declared.includes(name), name);
						return call("probe");
					},
					call("subagent", { tasks: [{ model: faux.getModel().id, task: "test" }] }),
					fauxAssistantMessage("done"),
				]);
				await session.prompt("Test orchestration without children");
				const probe = session.messages.find((message) => message.role === "toolResult" && message.toolName === "probe");
				assert.ok(probe && probe.role === "toolResult");
				assert.equal(probe.isError, false, JSON.stringify(probe.content));
				assert.match(JSON.stringify(probe.content), /nested calls rejected/);
				const failure = session.messages.find(
					(message) => message.role === "toolResult" && message.toolName === "subagent",
				);
				assert.ok(failure && failure.role === "toolResult");
				assert.equal(failure.isError, true);
				assert.equal((failure.details as any).results[0].state, "failed");
				assert.equal(failure.usage, undefined);
				assert.match(JSON.stringify(failure.content), /Must not start a child/);
			} finally {
				session.dispose();
			}
		} finally {
			if (oldDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = oldDir;
			rmSync(root, { recursive: true, force: true });
		}
	},
);

test(
	"real SDK does not start a run when authentication finishes after cancellation",
	{ timeout: 15_000 },
	async (t) => {
		const root = mkdtempSync(join(tmpdir(), "subagent-preflight-"));
		let finishPreparation!: () => void;
		const prepared = new Promise<void>((resolve) => {
			finishPreparation = resolve;
		});
		try {
			const modelRuntime = await ModelRuntime.create({
				credentials: new InMemoryCredentialStore(),
				modelsPath: null,
				modelsStorePath: join(root, "models-store.json"),
				allowModelNetwork: false,
				refreshOnCreate: false,
			});
			const faux = fauxProvider({ provider: "preflight-test", tokensPerSecond: Infinity });
			modelRuntime.registerNativeProvider(faux.provider);
			faux.setResponses([fauxAssistantMessage("must not run")]);
			const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false } });
			const loader = new DefaultResourceLoader({
				cwd: root,
				agentDir: root,
				settingsManager,
				noExtensions: true,
				noSkills: true,
			});
			await loader.reload();
			const { session } = await createAgentSession({
				cwd: root,
				agentDir: root,
				modelRuntime,
				model: faux.getModel(),
				tools: [],
				resourceLoader: loader,
				settingsManager,
				sessionManager: SessionManager.inMemory(root),
			});
			try {
				const auth = await modelRuntime.checkAuth(faux.provider.id);
				assert.ok(auth);
				let startPreparation!: () => void;
				const preparing = new Promise<void>((resolve) => {
					startPreparation = resolve;
				});
				t.mock.method(modelRuntime, "hasConfiguredAuth", () => false);
				t.mock.method(modelRuntime, "checkAuth", async () => {
					startPreparation();
					await prepared;
					return auth;
				});
				let starts = 0;
				session.subscribe((event) => {
					if (event.type === "agent_start") starts++;
				});
				const controller = new AbortController();
				const pending = collectSdkTask(
					{
						model: faux.getModel(),
						task: "must not run",
						cwd: root,
						signal: controller.signal,
						timeoutSeconds: 0,
					},
					session,
					undefined,
					{ cleanupGraceMs: 0 },
				);
				await preparing;
				controller.abort();
				const result = await pending;
				assert.equal(result.aborted, true);
				assert.ok(result.settlement);
				finishPreparation();
				await result.settlement;
				assert.equal(starts, 0);
				assert.equal(faux.state.callCount, 0);
				assert.deepEqual(session.messages, []);
			} finally {
				finishPreparation();
				session.dispose();
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	},
);

test(
	"a child's usage is billed to the parent session by model as it happens, not on the tool result",
	{ timeout: 15_000 },
	async () => {
		const root = mkdtempSync(join(tmpdir(), "subagent-usage-"));
		const old = {
			PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
			HOME: process.env.HOME,
			PI_OFFLINE: process.env.PI_OFFLINE,
		};
		Object.assign(process.env, { PI_CODING_AGENT_DIR: root, HOME: root, PI_OFFLINE: "1" });
		try {
			const modelRuntime = await ModelRuntime.create({
				credentials: new InMemoryCredentialStore(),
				modelsPath: null,
				modelsStorePath: join(root, "models-store.json"),
				allowModelNetwork: false,
				refreshOnCreate: false,
			});
			const faux = fauxProvider({ provider: "usage-test", tokensPerSecond: Infinity });
			modelRuntime.registerNativeProvider(faux.provider);
			const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false } });
			const loader = new DefaultResourceLoader({
				cwd: root,
				agentDir: root,
				settingsManager,
				noExtensions: true,
				noSkills: true,
				extensionFactories: [(pi) => register(pi, async () => ({ modelRuntime }))],
			});
			await loader.reload();
			const { session } = await createAgentSession({
				cwd: root,
				agentDir: root,
				modelRuntime,
				model: faux.getModel(),
				resourceLoader: loader,
				settingsManager,
				sessionManager: SessionManager.inMemory(root),
			});
			try {
				await session.bindExtensions({});
				faux.setResponses([
					fauxAssistantMessage([
						{ type: "toolCall", id: "s", name: "subagent", arguments: { tasks: [{ task: "child task" }] } },
					]),
					fauxAssistantMessage([{ type: "toolCall", id: "r", name: "read", arguments: { path: "missing.txt" } }]),
					fauxAssistantMessage("child done"),
					fauxAssistantMessage("parent done"),
				]);
				await session.prompt("delegate");
				const entries = session.sessionManager.getEntries();
				const usage = entries.flatMap((entry) => (entry.type === "usage" ? [entry] : []));
				const toolResult = entries.find(
					(entry) =>
						entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "subagent",
				);
				assert.ok(toolResult?.type === "message" && toolResult.message.role === "toolResult");
				assert.equal(toolResult.message.usage, undefined);
				const id = /\[Subagent id: ([a-f0-9]{6})/.exec(JSON.stringify(toolResult.message.content))![1];
				// One entry per child reply, attributed to the child's model and named by its id.
				assert.deepEqual(
					usage.map((entry) => [entry.kind, entry.provider, entry.model, entry.note]),
					[
						["subagent", "usage-test", faux.getModel().id, id],
						["subagent", "usage-test", faux.getModel().id, id],
					],
				);
				const parentTokens = entries.reduce(
					(sum, entry) =>
						sum +
						(entry.type === "message" && entry.message.role === "assistant" ? entry.message.usage.totalTokens : 0),
					0,
				);
				const childTokens = usage.reduce((sum, entry) => sum + entry.usage.totalTokens, 0);
				assert.ok(childTokens > 0);
				assert.equal(session.getSessionStats().tokens.total, parentTokens + childTokens);
				// Billed while the child ran, before its tool result.
				assert.ok(entries.indexOf(usage.at(-1)!) < entries.indexOf(toolResult));
				assert.match(JSON.stringify(session.messages.at(-1)), /parent done/);
			} finally {
				session.dispose();
			}
		} finally {
			for (const [key, value] of Object.entries(old)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			rmSync(root, { recursive: true, force: true });
		}
	},
);

test("renderers show active state and render completed output only once", () => {
	initTheme("dark", false);
	const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as Theme;
	const running = { ...result("test", ""), state: "running" as const, toolCalls: [] };
	const partial = {
		content: [{ type: "text" as const, text: "working" }],
		details: { mode: "single" as const, results: [running] },
	};
	assert.match(renderDispatchResult(partial, { expanded: false, isPartial: true }, theme).render(80).join("\n"), /⏳/);
	const parallel = { ...partial, details: { ...partial.details, mode: "parallel" as const } };
	const lines = renderDispatchResult(parallel, { expanded: false, isPartial: true }, theme).render(80).join("\n");
	assert.match(lines, /0\/1 done, 1 running/);
	const clocked = {
		...parallel,
		details: {
			...parallel.details,
			results: [
				{ ...running, thinkingLevel: "high" as const, startedAt: Date.now() - 75_000, lastTurnAt: Date.now() - 4_000 },
			],
		},
	};
	assert.match(
		renderDispatchResult(clocked, { expanded: false, isPartial: true }, theme).render(120).join("\n"),
		/─── test ⏳ high · 1m 15s · last turn 4s ago/,
	);
	const final = {
		...partial,
		content: [{ type: "text" as const, text: "unique final output" }],
		details: { ...partial.details, results: [{ ...running, state: "succeeded" as const }] },
	};
	const expanded = renderDispatchResult(final, { expanded: true, isPartial: false }, theme).render(80).join("\n");
	assert.equal(expanded.split("unique final output").length - 1, 1);
});
