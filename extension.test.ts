import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fauxProvider, fauxAssistantMessage, getCurrentTools, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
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
import { renderAdvancedDispatchResult, renderCompactDispatchResult } from "./renderers.ts";
import { parseAgentDefinition, loadAgentsFromDir } from "./agents.ts";
import { boundWithSpill, formatParallelHandoff } from "./handoffs.ts";
import {
	collectSdkTask,
	createEmptyUsage,
	COMBINED_HANDOFF_MAX_BYTES,
	COMBINED_HANDOFF_MAX_LINES,
} from "./sdk-runner-core.ts";
import type { SingleResult } from "./sdk-orchestration-core.ts";

function result(agent: string, text: string, failed = false): SingleResult {
	return {
		state: failed ? "failed" : "succeeded",
		agent,
		agentSource: "user",
		task: "test",
		exitCode: failed ? 1 : 0,
		messages: [{ role: "assistant", content: [{ type: "text", text }] }],
		stderr: "",
		usage: createEmptyUsage(),
		timedOut: false,
		aborted: false,
		timeoutSeconds: 1,
		timing: { totalMs: 0, setupMs: 0, timedOut: false },
	};
}

test("parallel handoffs retain every agent status and stay within the combined budget", () => {
	for (const count of [1, 8, 20]) {
		const spilled: string[] = [];
		const results = Array.from({ length: count }, (_, i) =>
			result(`agent-${i}`, `finding-${i}\n` + "😀".repeat(30_000), i === count - 1),
		);
		const output = formatParallelHandoff(results, (text) => `/spill/${spilled.push(text)}`);
		for (let i = 0; i < count; i++) {
			assert.match(output, new RegExp(`agent-${i}:`));
			assert.match(output, new RegExp(`finding-${i}\n`));
			assert.match(output, new RegExp(`\\[Output truncated\\. Full output: /spill/${i + 1}\\]`));
		}
		assert.deepEqual(
			spilled,
			results.map((r) => (r.messages[0].content as Array<{ text: string }>)[0].text),
		);
		assert.match(output, new RegExp(`agent-${count - 1}: failed`));
		assert.ok(Buffer.byteLength(output) <= COMBINED_HANDOFF_MAX_BYTES);
		assert.ok(output.split("\n").length <= COMBINED_HANDOFF_MAX_LINES);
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

test("parallel handoffs share the budget by what each result needs after its own cap", () => {
	// Three many-line reports shrink to about 9 KB each at the line cap, leaving room for a 20 KiB one-liner.
	const manyLines = Array.from({ length: 1500 }, (_, i) => `line ${i} xxxxx`).join("\n");
	const oneLine = "o".repeat(20 * 1024);
	const spilled: string[] = [];
	const output = formatParallelHandoff(
		[result("a", manyLines), result("b", manyLines), result("c", manyLines), result("wide", oneLine)],
		(text) => `/spill/${spilled.push(text)}`,
	);
	assert.ok(output.includes(oneLine));
	assert.deepEqual(spilled, [manyLines, manyLines, manyLines]);
	assert.ok(Buffer.byteLength(output) <= COMBINED_HANDOFF_MAX_BYTES);
});

test("a failed spill keeps the bounded output and says why", () => {
	const bounded = boundWithSpill("x".repeat(1000), { maxBytes: 200, maxLines: 10 }, () => {
		throw new Error("ENOSPC: no space left on device");
	});
	assert.match(
		bounded,
		/^x+\n\n\[Output truncated\. Saving the full output failed: ENOSPC: no space left on device\]$/,
	);
	assert.ok(Buffer.byteLength(bounded) <= 200);
});

test("single handoffs spill to a readable file only when over budget", () => {
	const bounds = { maxBytes: 200, maxLines: 10 };
	assert.equal(boundWithSpill("short", bounds), "short");
	const full = "x".repeat(1000);
	const bounded = boundWithSpill(full, bounds);
	const spillPath = /\[Output truncated\. Full output: (.+)\]$/.exec(bounded)?.[1];
	assert.ok(spillPath);
	try {
		assert.equal(readFileSync(spillPath, "utf8"), full);
		assert.ok(Buffer.byteLength(bounded) <= bounds.maxBytes);
	} finally {
		rmSync(dirname(spillPath), { recursive: true });
	}
});

test("frontmatter validates runtime types and distinguishes empty and omitted tools", () => {
	const parse = (extra = "") =>
		parseAgentDefinition(
			`---\nname: scout\ndescription: Read-only scout\n${extra}---\nInspect code.`,
			"/agents/scout.md",
			"user",
		);
	assert.equal(parse().tools, undefined);
	assert.deepEqual(parse("tools: []\n").tools, []);
	assert.deepEqual(parse('tools: ""\n').tools, []);
	assert.deepEqual(parse("tools: [read, grep]\n").tools, ["read", "grep"]);
	assert.throws(() => parse("model: 42\n"), /scout.md.*model/);
	assert.throws(() => parse("tools: [read, invalid]\n"), /scout.md.*tools/);
	assert.throws(() => parse("tools: 12\n"), /scout.md.*tools/);
	assert.throws(() => parseAgentDefinition("---\nname: [broken\n---", "bad.md", "user"), /bad.md/);
});

test("duplicate definitions warn and keep the first source", () => {
	const root = mkdtempSync(join(tmpdir(), "subagent-agents-"));
	try {
		const content = "---\nname: duplicate\ndescription: test\n---\n";
		const firstPath = join(root, "a.md");
		const duplicatePath = join(root, "b.md");
		writeFileSync(firstPath, content);
		writeFileSync(duplicatePath, content);
		const warnings: string[] = [];
		const agents = loadAgentsFromDir(root, "user", (warning) => warnings.push(warning));
		assert.deepEqual(
			agents.map((agent) => agent.filePath),
			[firstPath],
		);
		assert.equal(warnings.length, 1);
		assert.match(warnings[0], /Duplicate agent name "duplicate"/);
		assert.ok(warnings[0].includes(firstPath));
		assert.ok(warnings[0].includes(duplicatePath));
	} finally {
		rmSync(root, { recursive: true, force: true });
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
		let active: string[] = ["read", "subagent", "load_subagents", "subagent_advanced"];
		const pi = {
			on: (name: string, handler: (...args: any[]) => any) => events.set(name, handler),
			registerTool: (tool: ToolDefinition<any>) => tools.set(tool.name, tool),
			registerCommand: (name: string, command: { handler: (args: string, ctx: any) => Promise<void> }) =>
				commands.set(name, command),
			getActiveTools: () => active,
			setActiveTools: (names: string[]) => {
				active = names;
			},
		} as unknown as ExtensionAPI;
		try {
			mkdirSync(join(root, "agents"));
			writeFileSync(
				join(root, "agents", "test.md"),
				"---\nname: test\ndescription: Test agent\nmodel: offline/faux\ntools: []\n---\nKeep answers short.",
			);
			const malformedPath = join(root, "agents", "malformed.md");
			writeFileSync(malformedPath, "---\nname: [broken\n---\n");
			mkdirSync(join(root, "extensions"));
			writeFileSync(join(root, "extensions", "forbidden.ts"), 'throw new Error("Child loaded extensions");');
			const modelRuntime = await ModelRuntime.create({
				credentials: new InMemoryCredentialStore(),
				modelsPath: null,
				modelsStorePath: join(root, "models-store.json"),
				allowModelNetwork: false,
				refreshOnCreate: false,
			});
			const faux = fauxProvider({ provider: "offline", models: [{ id: "faux" }], tokensPerSecond: Infinity });
			modelRuntime.registerNativeProvider(faux.provider);
			const parent = SessionManager.create(root, join(root, "parent"));
			parent.appendMessage({ role: "user", content: "parent", timestamp: Date.now() });
			parent.appendMessage(fauxAssistantMessage("parent ready"));
			const notifications: Array<{ message: string; level: string | undefined }> = [];
			const ctx = {
				cwd: root,
				isProjectTrusted: () => true,
				sessionManager: parent,
				hasUI: true,
				ui: { notify: (message: string, level?: string) => notifications.push({ message, level }) },
			} as unknown as ExtensionToolContext;
			register(pi, async () => ({ modelRuntime }));
			for (const name of ["load_subagents", "subagent", "subagent_advanced"]) {
				assert.equal(tools.get(name)!.exposure, "model-only");
			}
			assert.equal(events.has("tool_result"), false);
			await events.get("session_start")!({}, ctx);
			const startupWarning = notifications.find(({ message }) => message.includes(malformedPath));
			assert.ok(startupWarning, `missing startup warning for ${malformedPath}`);
			assert.equal(startupWarning.level, "warning");
			notifications.length = 0;
			let diagnostic = "";
			await commands.get("implement-review")!.handler("test", {
				...ctx,
				ui: {
					notify: (message: string) => {
						diagnostic = message;
					},
				},
			});
			assert.match(diagnostic, /Missing workflow agent "implementor"/);
			assert.deepEqual(active, ["read", "load_subagents"]);
			const invoke = async (name: string, args: Record<string, unknown>) =>
				tools.get(name)!.execute("call", args, undefined, undefined, ctx);
			const loaded = await invoke("load_subagents", {});
			assert.ok(active.includes("subagent"), `compact tool not activated: ${active}`);
			assert.ok(active.includes("subagent_advanced"), `advanced tool not activated: ${active}`);
			assert.match(JSON.stringify(loaded.content), /Available agents:/);
			assert.deepEqual((loaded.details as any).added.sort(), ["subagent", "subagent_advanced"]);
			const alreadyLoaded = await invoke("load_subagents", {});
			assert.match(JSON.stringify(alreadyLoaded.content), /already enabled/);
			assert.deepEqual((alreadyLoaded.details as any).added, []);
			assert.match(tools.get("load_subagents")!.promptSnippet ?? "", /on demand/);
			// Tree navigation before the loader call hides the dispatch tools again.
			await events.get("session_tree")!({ type: "session_tree", newLeafId: null, oldLeafId: null }, ctx);
			assert.deepEqual(active, ["read", "load_subagents"]);
			parent.appendMessage({
				role: "toolResult",
				toolCallId: "load",
				toolName: "load_subagents",
				content: [{ type: "text", text: "Enabled subagent and subagent_advanced." }],
				details: { added: ["subagent", "subagent_advanced"] },
				isError: false,
				timestamp: Date.now(),
			});
			await events.get("session_tree")!({ type: "session_tree", newLeafId: null, oldLeafId: null }, ctx);
			assert.deepEqual(active, ["read", "load_subagents", "subagent", "subagent_advanced"]);
			const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as Theme;
			assert.doesNotThrow(() => tools.get("subagent")!.renderCall!({}, theme, {} as never).render(80));
			const compactSchema = tools.get("subagent")!.parameters as { properties: Record<string, unknown> };
			assert.deepEqual(Object.keys(compactSchema.properties).sort(), ["agent", "cwd", "resume", "task"]);
			const advancedSchema = tools.get("subagent_advanced")!.parameters as { properties: Record<string, unknown> };
			assert.ok(!("chain" in advancedSchema.properties));
			assert.ok(!("continuation" in advancedSchema.properties));

			const parentTranscripts = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((file) =>
				file.endsWith(".jsonl"),
			);
			assert.equal(parentTranscripts.length, 1);
			faux.setResponses([
				(context) => {
					assert.equal(getCurrentTools(context.messages).length, 0);
					return fauxAssistantMessage("fresh result");
				},
			]);
			const fresh = await invoke("subagent", { agent: "test", task: "fresh task" });
			assert.match(JSON.stringify(fresh.content), /fresh result/);
			assert.equal(fresh.isError, false);
			assert.ok(fresh.usage);
			const freshId = (fresh.details as any).results[0].resumeId;
			assert.match(freshId, /^[a-f0-9]{6}$/);
			assert.ok(JSON.stringify(fresh.content).endsWith(`[Subagent id: ${freshId}]"}]`), JSON.stringify(fresh.content));
			assert.ok(
				notifications.some(({ message, level }) => level === "warning" && message.includes(malformedPath)),
				`missing dispatch warning for ${malformedPath}`,
			);
			assert.deepEqual(
				readdirSync(root, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".jsonl")),
				parentTranscripts,
			);

			const transcripts = () =>
				readdirSync(root, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".jsonl"));
			faux.setResponses([fauxAssistantMessage("remember the codeword walnut")]);
			const created = await invoke("subagent_advanced", { agent: "test", task: "Remember walnut" });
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
			const resumed = await invoke("subagent_advanced", { resume: id, task: "What was the codeword?" });
			assert.equal(resumed.isError, false);
			assert.match(JSON.stringify(resumed.content), /walnut/);
			assert.equal((resumed.details as any).results[0].resumeId, id);
			assert.equal((resumed.details as any).results[0].agent, "test");

			// A parallel batch can mix a resumed subagent with a new one, and the compact tool resumes too.
			faux.setResponses([
				(context) =>
					fauxAssistantMessage(JSON.stringify(context.messages).includes("walnut") ? "still walnut" : "new agent"),
				(context) =>
					fauxAssistantMessage(JSON.stringify(context.messages).includes("walnut") ? "still walnut" : "new agent"),
			]);
			const batch = await invoke("subagent_advanced", {
				tasks: [
					{ resume: id, task: "Repeat the codeword" },
					{ agent: "test", task: "Say hello" },
				],
			});
			assert.equal(batch.isError, false);
			const batchText = (batch.content[0] as { text: string }).text;
			assert.match(batchText, new RegExp(`1\\. test \\[id: ${id}\\]: completed`));
			assert.match(batchText, /### Result 1\n\nstill walnut/);
			assert.match(batchText, /### Result 2\n\nnew agent/);
			const secondId = (batch.details as any).results[1].resumeId;
			assert.match(batchText, new RegExp(`2\\. test \\[id: ${secondId}\\]: completed`));
			faux.setResponses([
				(context) => {
					assert.match(JSON.stringify(context.messages), /Say hello/);
					return fauxAssistantMessage("compact resume");
				},
			]);
			const compactResumed = await invoke("subagent", { resume: secondId, task: "Again" });
			assert.match(JSON.stringify(compactResumed.content), /compact resume/);

			// A rejected call leaves the sessions it named resumable.
			await assert.rejects(invoke("subagent_advanced", { resume: id, agent: "other", task: "x" }), /is agent "test"/);
			await assert.rejects(invoke("subagent_advanced", { resume: id, cwd: root, task: "x" }), /keeps its cwd/);
			await assert.rejects(
				invoke("subagent_advanced", {
					tasks: [
						{ resume: id, task: "x" },
						{ resume: "nope", task: "y" },
					],
				}),
				/Unknown subagent id "nope"/,
			);
			await assert.rejects(
				invoke("subagent_advanced", {
					tasks: [
						{ resume: id, task: "x" },
						{ resume: id, task: "y" },
					],
				}),
				/still running/,
			);
			await assert.rejects(invoke("subagent_advanced", { tasks: [{ task: "x" }] }), /Provide agent/);
			await assert.rejects(
				invoke("subagent_advanced", { resume: id, tasks: [{ agent: "test", task: "x" }] }),
				/put resume on the task/,
			);
			await assert.rejects(invoke("subagent", { resume: id, cwd: "/nonexistent", task: "x" }), /keeps its cwd/);
			faux.setResponses([fauxAssistantMessage("walnut once more")]);
			const afterRejections = await invoke("subagent_advanced", { resume: id, task: "And again?" });
			assert.match(JSON.stringify(afterRejections.content), /walnut once more/);

			// A child still stopping after a timeout keeps its id, which reads as running until it settles.
			let finishSlowReply!: () => void;
			faux.setResponses([
				() => new Promise((resolve) => (finishSlowReply = () => resolve(fauxAssistantMessage("too late")))),
			]);
			const slow = await invoke("subagent_advanced", { agent: "test", task: "Take your time", timeoutSeconds: 0.05 });
			assert.equal(slow.isError, true);
			assert.equal((slow.details as any).results[0].timedOut, true);
			const slowId = (slow.details as any).results[0].resumeId;
			assert.match(slowId, /^[a-f0-9]{6}$/);
			await assert.rejects(invoke("subagent_advanced", { resume: slowId, task: "Anything yet?" }), /still running/);
			finishSlowReply();
			faux.setResponses([fauxAssistantMessage("recovered")]);
			let recovered;
			for (let attempt = 0; recovered === undefined; attempt++) {
				try {
					recovered = await invoke("subagent_advanced", { resume: slowId, task: "What did you find?" });
				} catch (error: unknown) {
					if (attempt > 200 || !/still running/.test(String(error))) throw error;
					await new Promise((resolve) => setTimeout(resolve, 10));
				}
			}
			assert.match(JSON.stringify(recovered.content), /recovered/);

			// Nothing about a child is written to disk, and a reload drops every session.
			assert.deepEqual(transcripts(), parentTranscripts);
			await events.get("session_shutdown")!({}, ctx);
			register(pi, async () => ({ modelRuntime }));
			await events.get("session_start")!({ reason: "reload" }, ctx);
			await assert.rejects(
				invoke("subagent_advanced", { resume: id, task: "What was the codeword?" }),
				/Unknown subagent id/,
			);

			const failure = await invoke("subagent", { agent: "missing", task: "test" });
			assert.equal(failure.isError, true);
			assert.equal((failure.details as any).results[0].state, "failed");
			assert.ok(failure.usage);
			const advancedFailure = await invoke("subagent_advanced", { agent: "missing", task: "test" });
			assert.equal(advancedFailure.isError, true);
			assert.deepEqual(advancedFailure.content, [
				{ type: "text", text: 'Agent failed: Unknown agent: "missing". Available agents: "test".' },
			]);
			assert.equal((advancedFailure.details as any).results[0].resumeId, undefined);
			assert.equal((advancedFailure.details as any).mode, "single");
			assert.equal((advancedFailure.details as any).results[0].state, "failed");
			assert.deepEqual((advancedFailure.details as any).results[0].usage, createEmptyUsage());
			assert.deepEqual(advancedFailure.usage, failure.usage);
			faux.setResponses([fauxAssistantMessage("parallel success")]);
			const mixed = await invoke("subagent_advanced", {
				tasks: [
					{ agent: "test", task: "test" },
					{ agent: "missing", task: "test" },
				],
			});
			assert.equal(mixed.isError, true);
			assert.deepEqual(
				(mixed.details as any).results.map((item: any) => item.state),
				["succeeded", "failed"],
			);
			assert.ok(mixed.usage);
			await assert.rejects(
				invoke("subagent_advanced", { agent: "test", task: "one", tasks: [{ agent: "test", task: "two" }] }),
				/exactly one/,
			);
			await assert.rejects(
				invoke("subagent_advanced", { chain: [{ agent: "test", task: "one" }] }),
				/chain mode is no longer supported/i,
			);
			await assert.rejects(
				invoke("subagent_advanced", { agent: "test", task: "one", chain: [] }),
				/chain mode is no longer supported/i,
			);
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
			const names = ["load_subagents", "subagent", "subagent_advanced"];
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
						assert.ok(declared.includes("load_subagents"));
						assert.ok(!declared.includes("subagent"));
						assert.ok(!declared.includes("subagent_advanced"));
						return call("load_subagents");
					},
					(context) => {
						const declared = getCurrentTools(context.messages).map((tool) => tool.name);
						for (const name of names) assert.ok(declared.includes(name), name);
						return call("probe");
					},
					call("subagent", { agent: "missing", task: "test" }),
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
				assert.ok(failure.usage);
				assert.match(JSON.stringify(failure.content), /Unknown agent/);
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
						agent: {
							name: "test",
							description: "test",
							source: "user",
							filePath: join(root, "test.md"),
							systemPrompt: "",
						},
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

test("renderers show active state and render completed output only once", () => {
	initTheme("dark", false);
	const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as Theme;
	const running = { ...result("test", ""), state: "running" as const, toolCalls: [] };
	const partial = {
		content: [{ type: "text" as const, text: "working" }],
		details: { mode: "single" as const, agentScope: "user" as const, projectAgentsDir: null, results: [running] },
	};
	assert.match(renderCompactDispatchResult(partial, false, true, theme).render(80).join("\n"), /⏳/);
	assert.match(
		renderAdvancedDispatchResult(partial, { expanded: false, isPartial: true }, theme).render(80).join("\n"),
		/⏳/,
	);
	const parallel = { ...partial, details: { ...partial.details, mode: "parallel" as const } };
	const lines = renderAdvancedDispatchResult(parallel, { expanded: false, isPartial: true }, theme)
		.render(80)
		.join("\n");
	assert.match(lines, /0\/1 done, 1 running/);
	const final = {
		...partial,
		content: [{ type: "text" as const, text: "unique final output" }],
		details: { ...partial.details, results: [{ ...running, state: "succeeded" as const }] },
	};
	const expanded = renderAdvancedDispatchResult(final, { expanded: true, isPartial: false }, theme)
		.render(80)
		.join("\n");
	assert.equal(expanded.split("unique final output").length - 1, 1);
});
