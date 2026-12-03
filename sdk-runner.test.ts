import { ActiveRunRegistry } from "./run-registry.ts";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import assert from "node:assert/strict";
import test from "node:test";
import {
	formatResultStatus,
	formatTimingFooter,
	runParallel,
	runSingleAgent,
	selectTimeoutSeconds,
	type SingleResult,
} from "./sdk-orchestration-core.ts";
import type { ChildModel } from "./models.ts";
import { isForbiddenPiJsonModeArgv } from "./sdk-smoke.ts";
import {
	billedUsage,
	subscribeUsage,
	boundText,
	collectSdkTask,
	createEmptyUsage,
	createSdkTaskCancellation,
	disableSkills,
	normalizeDispatchTimeoutSeconds,
	normalizeTimeoutSeconds,
	sanitizeAssistantMessage,
	truncateUtf8AtByteLimit,
	validateChildCwd,
	type AgentSessionEvent,
	type SessionLike,
	type SdkRunControl,
	type SdkTaskRequest,
	type SdkTaskResult,
	type SdkTaskUpdate,
} from "./sdk-runner-core.ts";
import {
	createLazySdkRunnerServices,
	preferCurrentStreamingText,
	runSdkTask,
	type SdkRunnerServices,
} from "./sdk-runner.ts";

test("prefers current streaming text without duplicating finalized output", () => {
	assert.equal(preferCurrentStreamingText("first turn", "second turn"), "second turn");
	assert.equal(preferCurrentStreamingText("same output", "same output"), "same output");
	assert.equal(preferCurrentStreamingText("final output", undefined), "final output");
});

test("validates child cwd before protected project resources can load", () => {
	const root = mkdtempSync(path.join(os.tmpdir(), "pi-subagent-cwd-"));
	try {
		const parent = path.join(root, "parent");
		const trustedChild = path.join(parent, "child");
		const plainExternal = path.join(root, "plain-external");
		mkdirSync(path.join(trustedChild, ".pi"), { recursive: true });
		writeFileSync(path.join(trustedChild, ".pi", "settings.json"), "{}", "utf8");
		mkdirSync(plainExternal, { recursive: true });

		assert.equal(validateChildCwd(trustedChild, true), realpathSync.native(trustedChild));
		assert.throws(() => validateChildCwd(trustedChild, false), /protected project resources.*not trusted/i);
		assert.equal(validateChildCwd(plainExternal, false), realpathSync.native(plainExternal));
		assert.throws(() => validateChildCwd(path.join(root, "missing"), true), /does not exist/i);
		const file = path.join(root, "file");
		writeFileSync(file, "not a directory", "utf8");
		assert.throws(() => validateChildCwd(file, true), /not a directory/i);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("bounds text by aggregate UTF-8 byte and line budgets", () => {
	const boundedByBytes = boundText(`${"a".repeat(95)}€tail`, { maxBytes: 100, maxLines: 10 });
	assert.equal(Buffer.byteLength(boundedByBytes, "utf8") <= 100, true);
	assert.equal(boundedByBytes.endsWith("[Output truncated.]"), true);
	assert.equal(boundedByBytes.includes("€"), false);

	const boundedByLines = boundText(Array.from({ length: 20 }, (_, index) => `line-${index}`).join("\n"), {
		maxBytes: 1024,
		maxLines: 5,
	});
	assert.equal(boundedByLines.split("\n").length <= 5, true);
	assert.equal(boundedByLines.endsWith("[Output truncated.]"), true);
});

test("a child's failed attempts that billed nothing are not recorded", () => {
	let listener!: (event: { type: string; [key: string]: unknown }) => void;
	const session = { subscribe: (l: typeof listener) => ((listener = l), () => {}) } as never;
	const records: unknown[] = [];
	subscribeUsage(session, { provider: "p", id: "m" } as never, (record) => records.push(record));
	const usage = (tokens: number) => ({
		input: tokens,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: tokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	});
	const reply = (tokens: number) => ({
		type: "message_end",
		message: { role: "assistant", provider: "p", model: "m", usage: usage(tokens) },
	});
	listener(reply(0));
	listener(reply(5));
	assert.deepEqual(records, [{ provider: "p", model: "m", usage: usage(5) }]);
});

test("bills what pi counts in a child session: replies, compaction summaries and usage entries", () => {
	const usage = {
		input: 10,
		output: 4,
		cacheRead: 3,
		cacheWrite: 2,
		totalTokens: 19,
		cost: { input: 0.1, output: 0.2, cacheRead: 0.03, cacheWrite: 0.02, total: 0.35 },
	};
	const model = { provider: "router", id: "auto" } as never;
	const reply = { role: "assistant", provider: "router", model: "auto", usage };
	assert.deepEqual(billedUsage({ type: "message_end", message: reply }, model), {
		provider: "router",
		model: "auto",
		usage,
	});
	// A router names the model that actually answered.
	assert.equal(
		billedUsage({ type: "message_end", message: { ...reply, responseModel: "claude" } }, model)?.model,
		"claude",
	);
	assert.deepEqual(billedUsage({ type: "compaction_end", result: { summary: "s", usage } }, model), {
		provider: "router",
		model: "auto",
		usage,
	});
	const warm = { type: "usage", kind: "cache_warm", provider: "router", model: "claude", usage };
	assert.deepEqual(billedUsage({ type: "entry_appended", entry: warm }, model), {
		provider: "router",
		model: "claude",
		usage,
	});
	for (const event of [
		{ type: "message_end", message: { role: "user", content: "hi" } },
		{ type: "message_end", message: { role: "toolResult", usage } },
		{ type: "message_update", message: reply },
		{ type: "compaction_end", result: undefined, aborted: true },
		{ type: "entry_appended", entry: { type: "custom", data: {} } },
	])
		assert.equal(billedUsage(event, model), undefined);
});

test("retains assistant text and tool calls with their arguments, not thinking or provider metadata", () => {
	const sanitized = sanitizeAssistantMessage({
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "private reasoning" },
			{ type: "text", text: "safe final text" },
			{ type: "toolCall", name: "read", arguments: { path: "/secret", token: "credential" } },
		],
		providerMetadata: { secret: "metadata" },
	});

	assert.deepEqual(sanitized, {
		role: "assistant",
		content: [
			{ type: "text", text: "safe final text" },
			{ type: "toolCall", name: "read", arguments: { path: "/secret", token: "credential" } },
		],
	});
});

test("detects standalone and node/bun-wrapped Pi JSON invocations by argv", () => {
	const flags = ["--mode", "json", "-p", "--no-session"];
	assert.equal(isForbiddenPiJsonModeArgv(["pi", ...flags]), true);
	assert.equal(isForbiddenPiJsonModeArgv(["/usr/local/bin/pi", "--mode=json", "-p", "--no-session"]), true);
	assert.equal(isForbiddenPiJsonModeArgv(["node", "/opt/pi/dist/cli.js", ...flags]), true);
	assert.equal(isForbiddenPiJsonModeArgv(["bun", "/opt/pi/dist/cli.js", ...flags]), true);
	assert.equal(isForbiddenPiJsonModeArgv(["node", "/opt/not-pi/dist/cli.js", ...flags]), false);
	assert.equal(isForbiddenPiJsonModeArgv(["node", "/opt/pi/dist/cli.js", "--mode json", "-p", "--no-session"]), false);
});

test("rejects Pi-helper executable and wrapped-script lookalikes", () => {
	const flags = ["--mode", "json", "-p", "--no-session"];
	assert.equal(isForbiddenPiJsonModeArgv(["/usr/bin/pi-helper", ...flags]), false);
	assert.equal(isForbiddenPiJsonModeArgv(["node", "/tmp/pi-helper.js", ...flags]), false);
});

test("normalizes internal timeouts while dispatches enforce a finite positive bound", () => {
	assert.equal(normalizeTimeoutSeconds(0), 0);
	assert.equal(normalizeDispatchTimeoutSeconds(undefined), 3300);
	assert.equal(normalizeDispatchTimeoutSeconds(0.2), 0.2);
	assert.equal(normalizeDispatchTimeoutSeconds(45), 45);
	assert.equal(normalizeDispatchTimeoutSeconds(3300), 3300);
	assert.throws(() => normalizeDispatchTimeoutSeconds(0), /positive/);
	assert.throws(() => normalizeDispatchTimeoutSeconds(-1), /non-negative/);
	assert.throws(() => normalizeDispatchTimeoutSeconds(Number.NaN), /finite/);
	assert.throws(() => normalizeDispatchTimeoutSeconds(3300.001), /supported maximum.*3300/);
});

test("selects item timeout before top-level timeout and rejects disabled deadlines", () => {
	assert.equal(selectTimeoutSeconds(undefined, undefined), 3300);
	assert.equal(selectTimeoutSeconds(undefined, 30), 30);
	assert.equal(selectTimeoutSeconds(7, 30), 7);
	assert.throws(() => selectTimeoutSeconds(0, 30), /positive/);
	assert.throws(() => selectTimeoutSeconds(-1, 30), /non-negative/);
	assert.throws(() => selectTimeoutSeconds(Number.POSITIVE_INFINITY, 30), /finite/);
	assert.throws(() => selectTimeoutSeconds(undefined, Number.NaN), /finite/);
});

test("finds a UTF-8-safe prefix for parallel output", () => {
	const cap = 50 * 1024;
	const prefix = "a".repeat(cap - 1);
	const output = `${prefix}€tail`;
	const truncated = truncateUtf8AtByteLimit(output, cap);

	assert.equal(truncated.text, prefix);
	assert.equal(truncated.byteLength, cap - 1);
	assert.equal(truncated.text.includes("€"), false);
});

test("shares the empty usage initializer for new result boundaries", () => {
	assert.deepEqual(createEmptyUsage(), {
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
	});
});

test("rolls back the parent listener when deadline timer setup throws", () => {
	const controller = new AbortController();
	const instrumentation = instrumentSignal(controller.signal);
	try {
		assert.throws(
			() =>
				createSdkTaskCancellation(request({ signal: controller.signal, timeoutSeconds: 1 }), {
					setTimeout: () => {
						throw new Error("timer setup failed");
					},
					clearTimeout: () => undefined,
				}),
			/timer setup failed/,
		);
		assert.equal(instrumentation.addCalls(), 1);
		assert.equal(instrumentation.removeCalls(), 1);
	} finally {
		instrumentation.restore();
	}
});

test("reports a parent listener rollback failure alongside timer setup failure", () => {
	const controller = new AbortController();
	const signal = controller.signal as AbortSignal & { removeEventListener: (...args: any[]) => void };
	const originalRemove = signal.removeEventListener;
	signal.removeEventListener = (() => {
		throw new Error("listener rollback failed");
	}) as typeof signal.removeEventListener;
	try {
		assert.throws(
			() =>
				createSdkTaskCancellation(request({ signal, timeoutSeconds: 1 }), {
					setTimeout: () => {
						throw new Error("timer setup failed");
					},
					clearTimeout: () => undefined,
				}),
			/timer setup failed.*removeEventListener\(\).*listener rollback failed/s,
		);
	} finally {
		signal.removeEventListener = originalRemove;
	}
});

test("formats timeout, abort, existing failure, and timing statuses", () => {
	assert.equal(
		formatResultStatus({ timedOut: true, aborted: false, timeoutSeconds: 1200, stopReason: "timeout" } as SingleResult),
		"timed out after 1200s",
	);
	assert.equal(
		formatResultStatus({ timedOut: false, aborted: true, timeoutSeconds: 30, stopReason: "aborted" } as SingleResult),
		"aborted",
	);
	assert.equal(
		formatResultStatus({ timedOut: false, aborted: false, timeoutSeconds: 30, stopReason: "length" } as SingleResult),
		"length",
	);
	assert.equal(
		formatTimingFooter({ setupMs: 1, totalMs: 2600, firstTextDeltaMs: 1400, timedOut: false }),
		"total:2.6s ttft:1.4s",
	);
});

class FakeSession implements SessionLike {
	listeners = new Set<(event: AgentSessionEvent) => void>();
	retainedListeners: Array<(event: AgentSessionEvent) => void> = [];
	unsubscribeCalls = 0;
	promptCalls: string[] = [];
	abortCalls = 0;
	disposeCalls = 0;
	promptImpl: ((text: string) => Promise<void>) | undefined;
	abortImpl: (() => Promise<void>) | undefined;
	disposeImpl: (() => void) | undefined;

	subscribe(listener: (event: AgentSessionEvent) => void): () => void {
		this.listeners.add(listener);
		this.retainedListeners.push(listener);
		return () => {
			this.unsubscribeCalls++;
			this.listeners.delete(listener);
		};
	}

	emit(event: AgentSessionEvent): void {
		for (const listener of [...this.retainedListeners]) listener(event);
	}

	prompt(text: string): Promise<void> {
		this.promptCalls.push(text);
		return this.promptImpl?.(text) ?? Promise.resolve();
	}

	abort(): Promise<void> {
		this.abortCalls++;
		return this.abortImpl?.() ?? Promise.resolve();
	}

	dispose(): void {
		this.disposeCalls++;
		this.disposeImpl?.();
	}
}

function request(overrides: Partial<SdkTaskRequest> = {}): SdkTaskRequest {
	return {
		model: childModel("luna"),
		task: "say hi",
		cwd: "/tmp",
		...overrides,
	};
}

function childModel(id: string): ChildModel {
	return { provider: "test", id };
}

function sdkResult(text: string, overrides: Partial<SdkTaskResult> = {}): SdkTaskResult {
	return {
		exitCode: 0,
		trace: [],
		messages: [
			{
				role: "assistant",
				content: [{ type: "text", text }],
				stopReason: "stop",
			},
		],
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			cost: 0,
			costInput: 0,
			costOutput: 0,
			costCacheRead: 0,
			costCacheWrite: 0,
			contextTokens: 1,
			turns: 1,
		},
		timedOut: false,
		aborted: false,
		timing: { setupMs: 1, totalMs: 2, firstTextDeltaMs: 1, timedOut: false },
		...overrides,
	};
}

function deferred<T = void>(): {
	promise: Promise<T>;
	resolve: (value?: T) => void;
	reject: (error: unknown) => void;
} {
	let resolvePromise!: (value: T | PromiseLike<T>) => void;
	let rejectPromise!: (error: unknown) => void;
	const promise = new Promise<T>((resolve, reject) => {
		resolvePromise = resolve;
		rejectPromise = reject;
	});
	return {
		promise,
		resolve: (value?: T) => resolvePromise(value as T),
		reject: rejectPromise,
	};
}

async function waitForCondition(condition: () => boolean, timeoutMs = 200): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 1));
	assert.equal(condition(), true);
}

function instrumentSignal(signal: AbortSignal): {
	addCalls: () => number;
	removeCalls: () => number;
	restore: () => void;
} {
	const signalWithMethods = signal as AbortSignal & {
		addEventListener: (...args: any[]) => void;
		removeEventListener: (...args: any[]) => void;
	};
	const originalAdd = signalWithMethods.addEventListener.bind(signal);
	const originalRemove = signalWithMethods.removeEventListener.bind(signal);
	let addCalls = 0;
	let removeCalls = 0;
	signalWithMethods.addEventListener = ((...args: any[]) => {
		addCalls++;
		return originalAdd(...args);
	}) as typeof signalWithMethods.addEventListener;
	signalWithMethods.removeEventListener = ((...args: any[]) => {
		removeCalls++;
		return originalRemove(...args);
	}) as typeof signalWithMethods.removeEventListener;
	return {
		addCalls: () => addCalls,
		removeCalls: () => removeCalls,
		restore: () => {
			signalWithMethods.addEventListener = originalAdd as typeof signalWithMethods.addEventListener;
			signalWithMethods.removeEventListener = originalRemove as typeof signalWithMethods.removeEventListener;
		},
	};
}

function instrumentDeadlineTimers(delayMs: number): {
	created: () => number;
	cleared: () => number;
	restore: () => void;
} {
	const originalSetTimeout = globalThis.setTimeout.bind(globalThis);
	const originalClearTimeout = globalThis.clearTimeout.bind(globalThis);
	const handles = new Set<unknown>();
	let created = 0;
	let cleared = 0;
	globalThis.setTimeout = ((callback: (...args: any[]) => void, delay?: number, ...args: any[]) => {
		const handle = originalSetTimeout(callback, delay, ...args);
		if (delay === delayMs) {
			created++;
			handles.add(handle);
		}
		return handle;
	}) as typeof globalThis.setTimeout;
	globalThis.clearTimeout = ((handle: unknown) => {
		if (handles.delete(handle)) cleared++;
		return originalClearTimeout(handle as ReturnType<typeof setTimeout>);
	}) as typeof globalThis.clearTimeout;
	return {
		created: () => created,
		cleared: () => cleared,
		restore: () => {
			globalThis.setTimeout = originalSetTimeout as typeof globalThis.setTimeout;
			globalThis.clearTimeout = originalClearTimeout as typeof globalThis.clearTimeout;
		},
	};
}

test("collects finalized assistant messages and streams text deltas", async () => {
	const session = new FakeSession();
	const updates: SdkTaskUpdate[] = [];
	session.promptImpl = async () => {
		session.emit({ type: "agent_start" });
		session.emit({ type: "message_start", message: { role: "assistant", content: [] } });
		session.emit({
			type: "message_update",
			message: { role: "assistant", content: [{ type: "text", text: "Hi" }] },
			assistantMessageEvent: { type: "text_delta", delta: "Hi" },
		});
		session.emit({
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "Hi" }],
				model: "luna-max",
				stopReason: "stop",
				usage: {
					input: 11,
					output: 7,
					cacheRead: 3,
					cacheWrite: 2,
					totalTokens: 18,
					cost: { input: 0.1, output: 0.12, cacheRead: 0.02, cacheWrite: 0.01, total: 0.25 },
				},
			},
		});
		session.emit({ type: "agent_end", messages: [] });
	};

	const result = await collectSdkTask(request(), session, (update) => updates.push(update));

	assert.deepEqual(session.promptCalls, ["Task: say hi"]);
	assert.equal(result.messages.length, 1);
	assert.equal(result.messages[0].role, "assistant");
	assert.equal(
		updates.some((update) => update.text === "Hi"),
		true,
	);
	assert.deepEqual(result.usage, {
		input: 11,
		output: 7,
		cacheRead: 3,
		cacheWrite: 2,
		cost: 0.25,
		costInput: 0.1,
		costOutput: 0.12,
		costCacheRead: 0.02,
		costCacheWrite: 0.01,
		contextTokens: 18,
		turns: 1,
	});
	assert.equal(result.model, "luna-max");
	assert.equal(result.stopReason, "stop");
	assert.equal(result.exitCode, 0);
	assert.equal(typeof result.timing.firstEventMs, "number");
	assert.equal(typeof result.timing.firstTextDeltaMs, "number");
	assert.equal(session.disposeCalls, 0);
});

test("traces reasoning, tool calls with what they act on, and assistant activity without private thinking", async () => {
	const session = new FakeSession();
	const events: Array<{ phase: string; toolName?: string; clearTool?: boolean }> = [];
	const output: string[] = [];
	const traces: string[] = [];
	session.promptImpl = async () => {
		session.emit({ type: "agent_start" });
		session.emit({ type: "message_start", message: { role: "assistant", content: [] } });
		session.emit({
			type: "message_update",
			assistantMessageEvent: { type: "thinking_delta", delta: "private reasoning" },
		});
		session.emit({
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", delta: "visible" },
		});
		session.emit({ type: "tool_execution_start", toolName: "read", toolCallId: "call-1", args: { path: "/src/a.ts" } });
		session.emit({ type: "tool_execution_update", toolName: "read", toolCallId: "call-1", partialResult: {} });
		session.emit({ type: "tool_execution_end", toolName: "read", toolCallId: "call-1", result: { secret: true } });
		session.emit({ type: "agent_end", messages: [] });
	};

	const result = await collectSdkTask(
		request({
			observer: {
				observeEvent: (event) => events.push(event),
				appendOutput: (delta) => output.push(delta),
				appendTrace: (entry) => traces.push(entry),
			},
		}),
		session,
	);

	assert.deepEqual(output, ["visible"]);
	assert.equal(output.join("").includes("private reasoning"), false);
	assert.equal(
		traces.some((entry) => entry.includes("reasoning active")),
		true,
	);
	assert.equal(
		traces.some((entry) => entry === "tool started: read — /src/a.ts"),
		true,
	);
	assert.doesNotMatch(traces.join("\n"), /updated/);
	assert.equal(
		traces.some((entry) => entry === "tool completed: read"),
		true,
	);
	assert.equal(traces.join("\n").includes("private reasoning"), false);
	assert.deepEqual(result.trace, traces);
	assert.equal(
		events.some((event) => event.phase === "tool" && event.toolName === "read"),
		true,
	);
	assert.equal(
		events.some((event) => event.clearTool === true),
		true,
	);
	assert.equal(events.at(-1)?.phase, "cleanup");
});

test("observes finalized assistant output when a provider emits no text deltas", async () => {
	const session = new FakeSession();
	const output: string[] = [];
	session.promptImpl = async () => {
		session.emit({ type: "message_start", message: { role: "assistant", content: [] } });
		session.emit({
			type: "message_end",
			message: { role: "assistant", content: [{ type: "text", text: "final only" }], stopReason: "stop" },
		});
	};
	await collectSdkTask(
		request({
			observer: { observeEvent: () => {}, appendOutput: (delta) => output.push(delta) },
		}),
		session,
	);
	assert.deepEqual(output, ["final only"]);
});

test("reports latest context size while accumulating billable usage", async () => {
	const session = new FakeSession();
	session.promptImpl = async () => {
		for (const [text, totalTokens] of [
			["first", 10],
			["second", 24],
		] as const) {
			session.emit({
				type: "message_end",
				message: {
					role: "assistant",
					content: [{ type: "text", text }],
					stopReason: "stop",
					usage: { input: 8, output: 2, cacheRead: 1, cacheWrite: 0, totalTokens },
				},
			});
		}
	};

	const result = await collectSdkTask(request(), session);

	assert.equal(result.usage.input, 16);
	assert.equal(result.usage.output, 4);
	assert.equal(result.usage.cacheRead, 2);
	assert.equal(result.usage.turns, 2);
	assert.equal(result.usage.contextTokens, 24);
});

test("reports the session's live thinking level to the result and the run observer", async () => {
	const session = Object.assign(new FakeSession(), { thinkingLevel: "medium" });
	const observed: unknown[] = [];
	const result = await collectSdkTask(
		request({
			observer: { observeEvent: (update) => observed.push(update.thinkingLevel), appendOutput: () => {} },
		}),
		session,
	);

	assert.equal(result.thinkingLevel, "medium");
	assert.equal(observed[0], "medium");
});

test("coalesces cumulative text updates and flushes the latest text before completion", async () => {
	const session = new FakeSession();
	const updates: SdkTaskUpdate[] = [];
	let scheduled: (() => void) | undefined;
	let cleared = 0;
	session.promptImpl = async () => {
		session.emit({ type: "message_start", message: { role: "assistant", content: [] } });
		for (const delta of ["a", "b", "c", "d"]) {
			session.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta } });
		}
	};

	const result = await collectSdkTask(request({ timeoutSeconds: 0 }), session, (update) => updates.push(update), {
		streamingUpdateDelayMs: 10,
		timerApi: {
			setTimeout: (callback) => {
				scheduled = callback;
				return scheduled;
			},
			clearTimeout: () => {
				cleared++;
				scheduled = undefined;
			},
		},
	});

	assert.equal(result.streamingText, "abcd");
	assert.deepEqual(updates.map((update) => update.text).filter(Boolean), ["a", "abcd"]);
	assert.equal(scheduled, undefined);
	assert.equal(cleared, 1);
});

test("does not emit a coalesced update after cancellation cleanup", async () => {
	const controller = new AbortController();
	const session = new FakeSession();
	const updates: SdkTaskUpdate[] = [];
	let scheduled: (() => void) | undefined;
	let releasePrompt: (() => void) | undefined;
	session.promptImpl = () => {
		session.emit({ type: "message_start", message: { role: "assistant", content: [] } });
		session.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "a" } });
		session.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "b" } });
		return new Promise<void>((resolve) => (releasePrompt = resolve));
	};
	session.abortImpl = async () => releasePrompt?.();

	const running = collectSdkTask(
		request({ signal: controller.signal, timeoutSeconds: 0 }),
		session,
		(update) => updates.push(update),
		{
			streamingUpdateDelayMs: 10,
			timerApi: {
				setTimeout: (callback) => {
					scheduled = callback;
					return scheduled;
				},
				clearTimeout: () => undefined,
			},
		},
	);
	await waitForCondition(() => scheduled !== undefined);
	controller.abort();
	const updateCount = updates.length;
	assert.ok(scheduled);
	scheduled();
	const result = await running;

	assert.equal(result.aborted, true);
	assert.equal(updates.length, updateCount);
});

test("keeps the full text of an over-budget final message for spilling", async () => {
	const big = Array.from({ length: 3000 }, (_, index) => `finding ${index}`).join("\n");
	for (const [text, expected] of [
		[big, big],
		["short", undefined],
	] as const) {
		const session = new FakeSession();
		session.promptImpl = async () => {
			session.emit({ type: "message_start", message: { role: "assistant", content: [] } });
			session.emit({
				type: "message_end",
				message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" },
			});
		};
		const result = await collectSdkTask(request(), session, undefined, { startedAt: 0, setupMs: 0 });
		assert.equal(result.fullOutput, expected);
	}
});

test("measures model-phase timings from the prompt timestamp", async () => {
	const session = new FakeSession();
	const updates: SdkTaskUpdate[] = [];
	let currentTime = 100;
	session.promptImpl = async () => {
		currentTime = 110;
		session.emit({ type: "agent_start" });
		currentTime = 120;
		session.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Hi" } });
		currentTime = 145;
		session.emit({
			type: "message_end",
			message: { role: "assistant", content: [{ type: "text", text: "Hi" }], stopReason: "stop" },
		});
	};

	const result = await collectSdkTask(request(), session, (update) => updates.push(update), {
		startedAt: 0,
		setupMs: 100,
		now: () => currentTime,
	});

	assert.equal(result.timing.setupMs, 100);
	assert.equal(result.timing.firstEventMs, 10);
	assert.equal(result.timing.firstTextDeltaMs, 20);
	assert.equal(result.timing.completionMs, 45);
	assert.equal(result.timing.totalMs, 145);
});

test("retains only the current partial assistant text across turns", async () => {
	const session = new FakeSession();
	const updates: SdkTaskUpdate[] = [];
	session.promptImpl = async () => {
		session.emit({ type: "message_start", message: { role: "assistant", content: [] } });
		session.emit({
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", delta: "first" },
		});
		session.emit({
			type: "message_end",
			message: { role: "assistant", content: [{ type: "text", text: "first" }], stopReason: "stop" },
		});
		session.emit({ type: "message_start", message: { role: "assistant", content: [] } });
		session.emit({
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", delta: "second" },
		});
	};

	const result = await collectSdkTask(request(), session, (update) => updates.push(update));

	assert.equal(result.streamingText, "second");
	assert.equal(updates.at(-1)?.text, "second");
});

test("drops finalized tool-result payloads and ignores late events after cleanup", async () => {
	const session = new FakeSession();
	const updates: SdkTaskUpdate[] = [];
	session.promptImpl = async () => {
		session.emit({ type: "tool_execution_start", toolCallId: "call-1", toolName: "read", args: {} });
		session.emit({
			type: "tool_execution_update",
			toolCallId: "call-1",
			toolName: "read",
			args: {},
			partialResult: { content: [{ type: "text", text: "progress" }] },
		});
		session.emit({
			type: "message_end",
			message: {
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "read",
				content: [{ type: "text", text: "file" }],
				isError: false,
			},
		});
		session.emit({
			type: "tool_result_end",
			message: {
				role: "toolResult",
				toolCallId: "call-2",
				toolName: "read",
				content: [{ type: "text", text: "second file" }],
				isError: false,
			},
		});
	};

	const result = await collectSdkTask(request({ task: "read it" }), session, (update) => updates.push(update));
	const updatesBeforeLateEvent = updates.length;
	session.emit({
		type: "message_end",
		message: { role: "assistant", content: [{ type: "text", text: "late" }] },
	});

	assert.deepEqual(result.messages, []);
	assert.equal(JSON.stringify(result).includes("second file"), false);
	assert.equal(JSON.stringify(result).includes('"file"'), false);
	assert.equal(result.progress?.partialResult, undefined);
	assert.equal(result.progress?.args, undefined);
	assert.equal(
		updates.some((update) => update.progress?.toolName === "read"),
		true,
	);
	assert.equal(updates.length, updatesBeforeLateEvent);
	assert.equal(session.unsubscribeCalls, 1);
	assert.equal(session.listeners.size, 0);
	assert.equal(session.retainedListeners.length, 1);
	assert.equal(session.disposeCalls, 0);
});

test("aborts an already-cancelled parent before prompting", async () => {
	const controller = new AbortController();
	controller.abort();
	const session = new FakeSession();

	const result = await collectSdkTask(request({ signal: controller.signal }), session);

	assert.equal(session.promptCalls.length, 0);
	assert.equal(session.abortCalls, 1);
	assert.equal(result.aborted, true);
	assert.equal(result.timedOut, false);
	assert.equal(result.stopReason, "aborted");
	assert.equal(session.disposeCalls, 0);
});

test("cooperatively aborts a running prompt and cleans up the parent listener", async () => {
	const controller = new AbortController();
	const signalInstrumentation = instrumentSignal(controller.signal);
	const session = new FakeSession();
	let releasePrompt: (() => void) | undefined;
	session.promptImpl = () => new Promise<void>((resolve) => (releasePrompt = resolve));
	session.abortImpl = async () => releasePrompt?.();

	try {
		const running = collectSdkTask(request({ signal: controller.signal, timeoutSeconds: 0 }), session);
		controller.abort();
		const result = await running;

		assert.equal(session.abortCalls, 1);
		assert.equal(result.aborted, true);
		assert.equal(result.timedOut, false);
		assert.equal(result.exitCode, 1);
		controller.abort();
		assert.equal(session.abortCalls, 1);
		assert.equal(session.unsubscribeCalls, 1);
		assert.equal(signalInstrumentation.addCalls(), 1);
		assert.equal(signalInstrumentation.removeCalls(), 1);
		assert.equal(session.disposeCalls, 0);
	} finally {
		releasePrompt?.();
		signalInstrumentation.restore();
	}
});

/** A session whose task prompt hangs until aborted and whose next prompt is answered by `report`. */
function interruptibleSession(report: (session: FakeSession) => Promise<void>): FakeSession {
	const session = new FakeSession();
	let release: (() => void) | undefined;
	session.promptImpl = (text) =>
		text.startsWith("Task:") ? new Promise<void>((resolve) => (release = resolve)) : report(session);
	session.abortImpl = async () => release?.();
	return session;
}

async function replyWith(session: FakeSession, text: string): Promise<void> {
	session.emit({ type: "message_start", message: { role: "assistant", content: [] } });
	session.emit({
		type: "message_end",
		message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" },
	});
}

test("aborts once at the deadline and returns the child's status report as a timeout", async () => {
	const session = interruptibleSession((s) => replyWith(s, "half done: wrote a.ts"));

	const result = await collectSdkTask(request({ timeoutSeconds: 0.01 }), session);

	assert.equal(session.abortCalls, 1);
	assert.match(session.promptCalls[1], /interrupted: the task passed its 0\.01 second limit.*status report/);
	assert.deepEqual(result.messages.at(-1)?.content, [{ type: "text", text: "half done: wrote a.ts" }]);
	assert.equal(result.errorMessage, undefined);
	assert.equal(result.timedOut, true);
	assert.equal(result.stalledAfterSeconds, undefined);
	assert.equal(result.aborted, false);
	assert.equal(result.stopReason, "timeout");
	assert.equal(result.exitCode, 1);
	assert.equal(session.disposeCalls, 0);
});

test("an operator interrupt aborts the current turn, delivers the message and lets the run finish", async () => {
	const session = interruptibleSession((s) => replyWith(s, "switched to the mock clock"));
	const traces: string[] = [];
	let control!: SdkRunControl;
	const pending = collectSdkTask(
		request({
			observer: {
				observeEvent: () => {},
				appendOutput: () => {},
				appendTrace: (entry) => traces.push(entry),
				attachSession: (_session, attached) => (control = attached),
			},
		}),
		session,
	);
	await new Promise((resolve) => setTimeout(resolve, 5));
	control.interrupt("stop waiting");
	control.interrupt("use the mock clock");
	const result = await pending;

	assert.deepEqual(session.promptCalls, ["Task: say hi", "stop waiting\n\nuse the mock clock"]);
	assert.equal(session.abortCalls, 1);
	assert.ok(traces.includes("interrupted by the user"));
	assert.equal(result.exitCode, 0);
	assert.equal(result.aborted, false);
	assert.deepEqual(result.messages.at(-1)?.content, [{ type: "text", text: "switched to the mock clock" }]);
	assert.equal(result.operatorIntervened, true);
	assert.throws(() => control.interrupt("too late"), /stopping/);
});

test("a steering message goes to the session and marks the result as intervened; an untouched run is not marked", async () => {
	const steered: string[] = [];
	const session = Object.assign(new FakeSession(), { steer: async (text: string) => void steered.push(text) });
	let control!: SdkRunControl;
	session.promptImpl = () => control.steer("use the mock clock");
	const result = await collectSdkTask(
		request({
			observer: {
				observeEvent: () => {},
				appendOutput: () => {},
				attachSession: (_session, attached) => (control = attached),
			},
		}),
		session,
	);

	assert.deepEqual(steered, ["use the mock clock"]);
	assert.equal(result.operatorIntervened, true);
	assert.equal((await collectSdkTask(request(), new FakeSession())).operatorIntervened, undefined);
});

test("an interrupt that arrives as the turn ends by itself is still delivered", async () => {
	const session = new FakeSession();
	let control!: SdkRunControl;
	session.promptImpl = async (text) => {
		if (text.startsWith("Task:")) control.interrupt("one more thing");
	};
	const result = await collectSdkTask(
		request({
			observer: {
				observeEvent: () => {},
				appendOutput: () => {},
				attachSession: (_session, attached) => (control = attached),
			},
		}),
		session,
	);

	assert.deepEqual(session.promptCalls, ["Task: say hi", "one more thing"]);
	assert.equal(result.exitCode, 0);
});

test("interrupts a child that emits nothing for the stall limit and asks for a report", async () => {
	const session = interruptibleSession((s) => replyWith(s, "was waiting on the build"));

	const result = await collectSdkTask(request({ stallSeconds: 0.03 }), session);

	assert.match(session.promptCalls[1], /nothing happened for 0\.03 seconds/);
	assert.equal(result.timedOut, true);
	assert.equal(result.stalledAfterSeconds, 0.03);
	assert.equal(formatResultStatus({ ...result, timeoutSeconds: 3300 }), "stalled: no activity for 0.03s");
	assert.deepEqual(result.messages.at(-1)?.content, [{ type: "text", text: "was waiting on the build" }]);
});

test("does not treat a slow child that keeps emitting events as stalled", async () => {
	const session = new FakeSession();
	session.promptImpl = async () => {
		for (let i = 0; i < 8; i++) {
			await new Promise((resolve) => setTimeout(resolve, 15));
			session.emit({ type: "tool_execution_update", toolName: "bash", toolCallId: "call-1" });
		}
	};

	const result = await collectSdkTask(request({ stallSeconds: 0.06 }), session);

	assert.equal(result.timedOut, false);
	assert.equal(session.abortCalls, 0);
	assert.equal(result.exitCode, 0);
});

test("aborts a status report that overruns its own limit and still returns the timeout", async () => {
	let releaseReport: (() => void) | undefined;
	const session = interruptibleSession(() => new Promise<void>((resolve) => (releaseReport = resolve)));
	const abortTask = session.abortImpl!;
	session.abortImpl = async () => {
		await abortTask();
		releaseReport?.();
	};

	const result = await collectSdkTask(request({ timeoutSeconds: 0.01, reportSeconds: 0.02 }), session);

	assert.equal(session.promptCalls.length, 2);
	assert.equal(session.abortCalls, 2);
	assert.equal(result.timedOut, true);
	assert.equal(result.settlement, undefined);
});

test("asks for no status report after a parent abort or when reports are disabled", async () => {
	const controller = new AbortController();
	const aborted = interruptibleSession((s) => replyWith(s, "unwanted"));
	const pending = collectSdkTask(request({ signal: controller.signal }), aborted);
	await new Promise((resolve) => setTimeout(resolve, 5));
	controller.abort();
	assert.equal((await pending).aborted, true);
	assert.equal(aborted.promptCalls.length, 1);

	const disabled = interruptibleSession((s) => replyWith(s, "unwanted"));
	const result = await collectSdkTask(request({ timeoutSeconds: 0.01, reportSeconds: 0 }), disabled);
	assert.equal(result.timedOut, true);
	assert.equal(disabled.promptCalls.length, 1);
});

test("does not create a deadline when timeoutSeconds is zero", async () => {
	const session = new FakeSession();
	session.promptImpl = async () => {
		await new Promise((resolve) => setTimeout(resolve, 20));
	};

	const result = await collectSdkTask(request({ timeoutSeconds: 0 }), session);
	await new Promise((resolve) => setTimeout(resolve, 25));

	assert.equal(result.timedOut, false);
	assert.equal(session.abortCalls, 0);
	assert.equal(session.disposeCalls, 0);
});

test("closes cancellation sources once the prompt completes", async () => {
	const controller = new AbortController();
	const signalInstrumentation = instrumentSignal(controller.signal);
	const session = new FakeSession();

	try {
		const result = await collectSdkTask(request({ signal: controller.signal, timeoutSeconds: 0 }), session);

		assert.equal(result.aborted, false);
		assert.equal(result.timedOut, false);
		assert.equal(result.exitCode, 0);
		assert.equal(session.abortCalls, 0);
		assert.equal(signalInstrumentation.removeCalls(), 1);
		assert.equal(session.disposeCalls, 0);
	} finally {
		signalInstrumentation.restore();
	}
});

test("records completion when prompt settles after agent_end", async () => {
	const session = new FakeSession();
	session.promptImpl = async () => {
		session.emit({ type: "agent_end" });
		await new Promise((resolve) => setTimeout(resolve, 20));
	};

	const result = await collectSdkTask(request(), session);

	assert.ok((result.timing.completionMs ?? 0) >= 15);
});

test("clears a transient retry error after the latest assistant succeeds", async () => {
	const session = new FakeSession();
	session.promptImpl = async () => {
		session.emit({
			type: "message_end",
			message: {
				role: "assistant",
				content: [],
				stopReason: "error",
				errorMessage: "transient retry failure",
			},
		});
		session.emit({
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "recovered" }],
				stopReason: "stop",
			},
		});
	};

	const result = await collectSdkTask(request(), session);

	assert.equal(result.errorMessage, undefined);
	assert.equal(result.stopReason, "stop");
	assert.equal(result.exitCode, 0);
});

test("preserves the primary prompt error and keeps the session after failure", async () => {
	const session = new FakeSession();
	session.promptImpl = async () => {
		throw new Error("model failed");
	};

	const result = await collectSdkTask(request(), session);

	assert.equal(result.errorMessage, "model failed");
	assert.equal(result.stopReason, "error");
	assert.equal(result.exitCode, 1);
	assert.equal(typeof result.timing.completionMs, "number");
	assert.equal(session.disposeCalls, 0);
});

test("returns promptly when cancelled setup never settles", async () => {
	const controller = new AbortController();
	const neverSettles = new Promise<SessionLike>(() => undefined);
	const running = runSdkTask(
		request({ signal: controller.signal, timeoutSeconds: 0 }),
		{} as SdkRunnerServices,
		undefined,
		{ createSession: async () => neverSettles },
	);

	controller.abort();
	const result = await Promise.race([
		running,
		new Promise<never>((_, reject) => setTimeout(() => reject(new Error("cancelled setup did not return")), 100)),
	]);
	assert.equal(result.aborted, true);
	assert.equal(result.timedOut, false);
	assert.equal(result.messages.length, 0);
});

test("returns promptly with timeout classification when setup never settles", async () => {
	const neverSettles = new Promise<SessionLike>(() => undefined);
	const running = runSdkTask(request({ timeoutSeconds: 0.01 }), {} as SdkRunnerServices, undefined, {
		createSession: async () => neverSettles,
	});

	const result = await Promise.race([
		running,
		new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timed-out setup did not return")), 100)),
	]);
	assert.equal(result.timedOut, true);
	assert.equal(result.aborted, false);
	assert.equal(result.stopReason, "timeout");
});

test("returns promptly when lazy service initialization never settles and the parent aborts", async () => {
	const controller = new AbortController();
	const neverSettles = new Promise<SdkRunnerServices>(() => undefined);
	let factoryCalls = 0;
	const running = runSingleAgent(
		{
			cwd: "/parent",
			sdkServices: () => {
				factoryCalls++;
				return neverSettles;
			},
			signal: controller.signal,
		},
		{ model: childModel("luna"), task: "wait for services", timeoutSeconds: 1200 },
	);

	await waitForCondition(() => factoryCalls === 1);
	controller.abort();
	const result = await Promise.race([
		running,
		new Promise<never>((_, reject) => setTimeout(() => reject(new Error("service wait did not abort")), 100)),
	]);

	assert.equal(result.aborted, true);
	assert.equal(result.timedOut, false);
	assert.equal(result.stopReason, "aborted");
});

test("returns promptly with timeout classification when lazy service initialization never settles", async () => {
	const neverSettles = new Promise<SdkRunnerServices>(() => undefined);
	let factoryCalls = 0;
	const running = runSingleAgent(
		{
			cwd: "/parent",
			sdkServices: () => {
				factoryCalls++;
				return neverSettles;
			},
		},
		{ model: childModel("luna"), task: "wait for services", timeoutSeconds: 0.01 },
	);

	await waitForCondition(() => factoryCalls === 1);
	const result = await Promise.race([
		running,
		new Promise<never>((_, reject) => setTimeout(() => reject(new Error("service wait did not time out")), 100)),
	]);

	assert.equal(result.aborted, false);
	assert.equal(result.timedOut, true);
	assert.equal(result.stopReason, "timeout");
});

test("classifies an already-aborted dispatch before a rejecting shared service", async () => {
	const controller = new AbortController();
	controller.abort();
	const initialization = deferred<SdkRunnerServices>();
	const running = runSingleAgent(
		{
			cwd: "/parent",
			sdkServices: initialization.promise,
			signal: controller.signal,
		},
		{ model: childModel("luna"), task: "already cancelled" },
	);

	const result = await running;
	const snapshot = JSON.stringify(result);
	initialization.reject(new Error("shared service rejected after abort"));
	await new Promise((resolve) => setTimeout(resolve, 5));

	assert.equal(result.aborted, true);
	assert.equal(result.timedOut, false);
	assert.equal(result.stopReason, "aborted");
	assert.equal(JSON.stringify(result), snapshot);
});

test("shares one pending lazy service initialization across timed-out first callers", async () => {
	let factoryCalls = 0;
	const initialization = deferred<SdkRunnerServices>();
	const getServices = createLazySdkRunnerServices(() => {
		factoryCalls++;
		return initialization.promise;
	});
	const context = {
		cwd: "/parent",
		sdkServices: getServices,
	};
	const first = runSingleAgent(context, { model: childModel("luna"), task: "first", timeoutSeconds: 0.01 });
	const second = runSingleAgent(context, { model: childModel("luna"), task: "second", timeoutSeconds: 0.01 });

	await waitForCondition(() => factoryCalls === 1);
	const timeoutGuard = () =>
		new Promise<never>((_, reject) => setTimeout(() => reject(new Error("shared wait did not time out")), 100));
	const results = await Promise.all([Promise.race([first, timeoutGuard()]), Promise.race([second, timeoutGuard()])]);
	const snapshots = results.map((result) => JSON.stringify(result));

	assert.equal(factoryCalls, 1);
	assert.ok(results.every((result) => result.timedOut && !result.aborted && result.stopReason === "timeout"));
	initialization.reject(new Error("late shared service rejection"));
	await new Promise((resolve) => setTimeout(resolve, 5));
	assert.deepEqual(
		results.map((result) => JSON.stringify(result)),
		snapshots,
	);
});

test("keeps a cancelled result stable after late shared service resolution and session cleanup", async () => {
	const controller = new AbortController();
	const initialization = deferred<SdkRunnerServices>();
	const services = {} as SdkRunnerServices;
	let factoryCalls = 0;
	const session = new FakeSession();
	let receivedServices: SdkRunnerServices | undefined;
	const running = runSdkTask(
		request({ signal: controller.signal, timeoutSeconds: 0 }),
		() => {
			factoryCalls++;
			return initialization.promise;
		},
		undefined,
		{
			createSession: async (_request, resolvedServices) => {
				receivedServices = resolvedServices;
				return session;
			},
		},
	);

	await waitForCondition(() => factoryCalls === 1);
	controller.abort();
	const result = await running;
	const snapshot = JSON.stringify(result);
	initialization.resolve(services);
	await waitForCondition(() => session.disposeCalls === 1);

	assert.strictEqual(receivedServices, services);
	assert.equal(session.abortCalls, 1);
	assert.equal(JSON.stringify(result), snapshot);
});

test("observes a late shared service rejection without mutating a cancelled result", async () => {
	const controller = new AbortController();
	const initialization = deferred<SdkRunnerServices>();
	let factoryCalls = 0;
	const running = runSdkTask(
		request({ signal: controller.signal, timeoutSeconds: 0 }),
		() => {
			factoryCalls++;
			return initialization.promise;
		},
		undefined,
		{ createSession: async () => new FakeSession() },
	);

	await waitForCondition(() => factoryCalls === 1);
	controller.abort();
	const result = await running;
	const snapshot = JSON.stringify(result);
	initialization.reject(new Error("late shared service failure"));
	await new Promise((resolve) => setTimeout(resolve, 5));

	assert.equal(result.aborted, true);
	assert.equal(JSON.stringify(result), snapshot);
});

test("isolates a throwing late cleanup sink and reports every failure through fallback", async () => {
	const controller = new AbortController();
	const session = new FakeSession();
	session.abortImpl = async () => {
		throw new Error("late abort failed");
	};
	session.disposeImpl = () => {
		throw new Error("late dispose failed");
	};
	const setup = deferred<SessionLike>();
	const sinkCalls: string[] = [];
	const fallbackCalls: string[] = [];
	const originalConsoleError = console.error;
	console.error = ((...args: unknown[]) => fallbackCalls.push(args.join(" "))) as typeof console.error;
	try {
		const running = runSdkTask(
			request({ signal: controller.signal, timeoutSeconds: 0 }),
			{} as SdkRunnerServices,
			undefined,
			{
				createSession: async () => setup.promise,
				onCleanupDiagnostic: (message) => {
					sinkCalls.push(message);
					throw new Error("diagnostic sink failed");
				},
			},
		);

		controller.abort();
		const result = await running;
		setup.resolve(session);
		await waitForCondition(() => session.disposeCalls === 1);

		assert.equal(result.aborted, true);
		assert.deepEqual(sinkCalls, ["session.abort(): late abort failed", "session.dispose(): late dispose failed"]);
		assert.equal(fallbackCalls.length, 2);
		assert.match(fallbackCalls[0], /diagnostic sink failed/);
		assert.match(fallbackCalls[0], /session\.abort\(\): late abort failed/);
		assert.match(fallbackCalls[1], /session\.dispose\(\): late dispose failed/);
	} finally {
		console.error = originalConsoleError;
	}
});

test("reports late abort and dispose cleanup failures without mutating the cancelled result", async () => {
	const controller = new AbortController();
	const session = new FakeSession();
	session.abortImpl = async () => {
		throw new Error("late abort failed");
	};
	session.disposeImpl = () => {
		throw new Error("late dispose failed");
	};
	const setup = deferred<SessionLike>();
	const diagnostics: string[] = [];
	const running = runSdkTask(
		request({ signal: controller.signal, timeoutSeconds: 0 }),
		{} as SdkRunnerServices,
		undefined,
		{
			createSession: async () => setup.promise,
			onCleanupDiagnostic: (message) => diagnostics.push(message),
		},
	);

	controller.abort();
	const result = await running;
	const snapshot = JSON.stringify(result);
	setup.resolve(session);
	await waitForCondition(() => session.disposeCalls === 1);

	assert.deepEqual(diagnostics, ["session.abort(): late abort failed", "session.dispose(): late dispose failed"]);
	assert.equal(session.abortCalls, 1);
	assert.equal(session.disposeCalls, 1);
	assert.equal(JSON.stringify(result), snapshot);
});

test("cleans up a late session exactly once without mutating the returned result", async () => {
	const controller = new AbortController();
	const session = new FakeSession();
	const setup = deferred<SessionLike>();
	const running = runSdkTask(
		request({ signal: controller.signal, timeoutSeconds: 0 }),
		{} as SdkRunnerServices,
		undefined,
		{ createSession: async () => setup.promise },
	);

	controller.abort();
	const result = await running;
	const snapshot = JSON.stringify(result);
	assert.equal(result.aborted, true);
	assert.equal(session.abortCalls, 0);
	assert.equal(session.disposeCalls, 0);

	setup.resolve(session);
	await waitForCondition(() => session.disposeCalls === 1);
	assert.equal(session.abortCalls, 1);
	assert.equal(session.disposeCalls, 1);
	await new Promise((resolve) => setTimeout(resolve, 5));
	assert.equal(JSON.stringify(result), snapshot);
});

test("observes a late setup rejection without mutating the returned result", async () => {
	const controller = new AbortController();
	const setup = deferred<SessionLike>();
	const running = runSdkTask(
		request({ signal: controller.signal, timeoutSeconds: 0 }),
		{} as SdkRunnerServices,
		undefined,
		{ createSession: async () => setup.promise },
	);

	controller.abort();
	const result = await running;
	const snapshot = JSON.stringify(result);
	setup.reject(new Error("late setup failure"));
	await new Promise((resolve) => setTimeout(resolve, 5));
	assert.equal(result.cleanupError, undefined);
	assert.equal(JSON.stringify(result), snapshot);
});

test("continues collecting a final assistant message and usage after parent abort", async () => {
	const controller = new AbortController();
	const session = new FakeSession();
	let releasePrompt: (() => void) | undefined;
	session.promptImpl = () =>
		new Promise<void>((resolve) => {
			releasePrompt = resolve;
			session.emit({ type: "message_start", message: { role: "assistant", content: [] } });
			session.emit({
				type: "message_update",
				assistantMessageEvent: { type: "text_delta", delta: "partial" },
			});
		});
	session.abortImpl = async () => {
		session.emit({
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "final after abort" }],
				model: "test-model",
				stopReason: "stop",
				usage: { input: 4, output: 3, cacheRead: 2, cacheWrite: 1, totalTokens: 7, cost: { total: 0.5 } },
			},
		});
		releasePrompt?.();
	};

	const updates: SdkTaskUpdate[] = [];
	const running = collectSdkTask(request({ signal: controller.signal, timeoutSeconds: 0 }), session, (update) =>
		updates.push(update),
	);
	controller.abort();
	const result = await running;

	assert.equal(result.aborted, true);
	assert.equal(result.messages.length, 1);
	assert.equal((result.messages[0].content as Array<{ text: string }>)[0]?.text, "final after abort");
	assert.equal(result.usage.output, 3);
	assert.equal(result.model, "test-model");
	assert.equal(result.stopReason, "aborted");
	assert.equal(
		updates.some((update) => update.text === "final after abort"),
		false,
	);
});

test("retains an abort cleanup error without replacing a primary error", async () => {
	const controller = new AbortController();
	const session = new FakeSession();
	session.promptImpl = async () => {
		await new Promise((resolve) => setTimeout(resolve, 1));
		throw new Error("model failed");
	};
	session.abortImpl = async () => {
		throw new Error("abort failed");
	};

	const running = collectSdkTask(request({ signal: controller.signal }), session);
	controller.abort();
	const result = await running;

	assert.equal(result.errorMessage, "model failed");
	assert.match(result.cleanupError ?? "", /abort failed/);
	assert.equal(session.abortCalls, 1);
	assert.equal(session.disposeCalls, 0);
});

test("covers setup deadline cancellation without prompting a session created afterward", async () => {
	const session = new FakeSession();
	const setup = deferred();
	const setupSession = setup.promise.then(() => session);
	const timerInstrumentation = instrumentDeadlineTimers(15);
	const cancellation = createSdkTaskCancellation(request({ timeoutSeconds: 0.015 }));

	try {
		await new Promise((resolve) => setTimeout(resolve, 25));
		assert.equal(timerInstrumentation.created(), 1);
		assert.equal(cancellation.cause, "timedOut");
		assert.equal(session.promptCalls.length, 0);

		setup.resolve();
		const lateSession = await setupSession;
		const result = await collectSdkTask(request({ timeoutSeconds: 0.015 }), lateSession, undefined, { cancellation });
		assert.equal(result.timedOut, true);
		assert.equal(result.aborted, false);
		assert.equal(result.stopReason, "timeout");
		assert.equal(session.promptCalls.length, 0);
		assert.equal(session.abortCalls, 1);
		assert.equal(session.disposeCalls, 0);
		assert.equal(timerInstrumentation.cleared(), 1);
	} finally {
		setup.resolve();
		cancellation.cleanup();
		timerInstrumentation.restore();
	}
});

test("installs parent cancellation during setup and classifies it without prompting", async () => {
	const controller = new AbortController();
	const signalInstrumentation = instrumentSignal(controller.signal);
	const session = new FakeSession();
	const setup = deferred();
	const setupSession = setup.promise.then(() => session);
	const cancellation = createSdkTaskCancellation(request({ signal: controller.signal, timeoutSeconds: 0 }));

	try {
		assert.equal(signalInstrumentation.addCalls(), 1);
		controller.abort();
		assert.equal(cancellation.cause, "aborted");
		setup.resolve();
		const lateSession = await setupSession;
		const result = await collectSdkTask(
			request({ signal: controller.signal, timeoutSeconds: 0 }),
			lateSession,
			undefined,
			{ cancellation },
		);

		assert.equal(result.aborted, true);
		assert.equal(result.timedOut, false);
		assert.equal(result.stopReason, "aborted");
		assert.equal(session.promptCalls.length, 0);
		assert.equal(session.abortCalls, 1);
		assert.equal(session.disposeCalls, 0);
		assert.equal(signalInstrumentation.removeCalls(), 1);
	} finally {
		setup.resolve();
		cancellation.cleanup();
		signalInstrumentation.restore();
	}
});

test("first cancellation source wins when abort and timeout fire together", async () => {
	const runRace = async (parentFirst: boolean) => {
		const controller = new AbortController();
		const session = new FakeSession();
		const originalSetTimeout = globalThis.setTimeout.bind(globalThis);
		const originalClearTimeout = globalThis.clearTimeout.bind(globalThis);
		let deadline: (() => void) | undefined;
		const fakeHandle = {};
		globalThis.setTimeout = ((callback: (...args: any[]) => void, delay?: number, ...args: any[]) => {
			if (delay === 10) {
				deadline = () => callback(...args);
				return fakeHandle as ReturnType<typeof setTimeout>;
			}
			return originalSetTimeout(callback, delay, ...args);
		}) as typeof globalThis.setTimeout;
		globalThis.clearTimeout = ((handle: unknown) => {
			if (handle === fakeHandle) return;
			return originalClearTimeout(handle as ReturnType<typeof setTimeout>);
		}) as typeof globalThis.clearTimeout;
		session.promptImpl = async () => {
			assert.ok(deadline);
			if (parentFirst) {
				controller.abort();
				deadline();
			} else {
				deadline();
				controller.abort();
			}
		};

		try {
			return await collectSdkTask(request({ signal: controller.signal, timeoutSeconds: 0.01 }), session);
		} finally {
			globalThis.setTimeout = originalSetTimeout as typeof globalThis.setTimeout;
			globalThis.clearTimeout = originalClearTimeout as typeof globalThis.clearTimeout;
		}
	};

	const parentFirst = await runRace(true);
	assert.equal(parentFirst.aborted, true);
	assert.equal(parentFirst.timedOut, false);
	assert.equal(parentFirst.stopReason, "aborted");
	const timeoutFirst = await runRace(false);
	assert.equal(timeoutFirst.aborted, false);
	assert.equal(timeoutFirst.timedOut, true);
	assert.equal(timeoutFirst.stopReason, "timeout");
});

test("starts and finishes run tracking around every dispatch", async () => {
	const lifecycle: string[] = [];
	let observedRequest: SdkTaskRequest | undefined;
	const result = await runSingleAgent(
		{
			cwd: "/tmp",
			sdkServices: {} as SdkRunnerServices,
			runRegistry: {
				start(input) {
					lifecycle.push(`start:${input.model}:${input.timeoutSeconds}:${input.thinkingLevel}`);
					return {
						runId: "run-1",
						observeEvent: () => {},
						appendOutput: () => {},
						finish: () => lifecycle.push("finish"),
					};
				},
			},
			runTask: async (taskRequest) => {
				observedRequest = taskRequest;
				throw new Error("provider failed");
			},
		},
		{ model: childModel("luna"), task: "inspect", thinkingLevel: "xhigh", timeoutSeconds: 33 },
	);

	assert.deepEqual(lifecycle, ["start:test/luna:33:xhigh", "finish"]);
	assert.equal(observedRequest?.observer !== undefined, true);
	assert.equal(observedRequest?.thinkingLevel, "xhigh");
	assert.equal(result.exitCode, 1);
	assert.match(result.errorMessage ?? "", /provider failed/);
});

test("hands the child session back to the caller without disposing it", async () => {
	const session = new FakeSession();
	const result = await collectSdkTask(request(), session, undefined, { startedAt: 0, setupMs: 0 });
	assert.equal(result.session, session);
	assert.equal(session.disposeCalls, 0);
	assert.equal(session.listeners.size, 0);
});

test("keeps a timed-out or failed child session once it has settled", async () => {
	const timedOut = interruptibleSession(async () => {});
	const timeoutResult = await collectSdkTask(request({ timeoutSeconds: 0.01 }), timedOut);
	assert.equal(timeoutResult.timedOut, true);
	assert.equal(timeoutResult.session, timedOut);
	assert.equal(timedOut.disposeCalls, 0);

	const failed = new FakeSession();
	failed.promptImpl = async () => {
		throw new Error("provider failed");
	};
	const failedResult = await collectSdkTask(request(), failed);
	assert.equal(failedResult.errorMessage, "provider failed");
	assert.equal(failedResult.session, failed);
});

test("returns a child session that is still stopping together with its settlement", async () => {
	const slow = new FakeSession();
	let finishPrompt!: () => void;
	slow.promptImpl = () => new Promise<void>((resolve) => (finishPrompt = resolve));
	const result = await collectSdkTask(request({ timeoutSeconds: 0.01 }), slow, undefined, {
		cleanupGraceMs: 5,
	});
	assert.equal(result.timedOut, true);
	assert.equal(result.session, slow);
	let settled = false;
	void result.settlement!.then(() => (settled = true));
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(settled, false);
	finishPrompt();
	await result.settlement;
	assert.equal(slow.disposeCalls, 0);
});

test("resumes an existing child session without creating or disposing one", async () => {
	const session = new FakeSession();
	session.promptImpl = async (text) => {
		session.emit({
			type: "message_end",
			message: { role: "assistant", content: [{ type: "text", text: `answer to ${text}` }], stopReason: "stop" },
		});
	};
	let created = 0;
	const options = {
		createSession: async () => {
			created++;
			return session as never;
		},
	};
	const first = await runSdkTask(request({ task: "one" }), {} as SdkRunnerServices, undefined, options);
	const second = await runSdkTask(
		request({ task: "two", session: first.session }),
		{} as SdkRunnerServices,
		undefined,
		options,
	);

	assert.equal(created, 1);
	assert.deepEqual(session.promptCalls, ["Task: one", "Task: two"]);
	assert.equal((second.messages[0].content as Array<{ text: string }>)[0].text, "answer to Task: two");
	assert.equal(second.messages.length, 1);
	assert.equal(second.session, session);
	assert.equal(session.disposeCalls, 0);
});

test("orchestration returns each child session and prompts a given one again", async () => {
	const session = new FakeSession();
	const requests: SdkTaskRequest[] = [];
	const context = {
		cwd: "/parent",
		sdkServices: {} as SdkRunnerServices,
		runTask: async (taskRequest: SdkTaskRequest) => {
			requests.push(taskRequest);
			return sdkResult("done", { session });
		},
	};

	const first = await runSingleAgent(context, { model: childModel("luna"), task: "first" });
	assert.deepEqual(first.resumable, { model: childModel("luna"), session });
	assert.equal(first.requestedModel, "test/luna");

	const resumed = await runSingleAgent(context, { ...first.resumable!, task: "second" });
	assert.equal(requests[1].session, session);
	assert.equal(requests[1].cwd, "/parent");
	assert.deepEqual(requests[1].model, childModel("luna"));
	assert.deepEqual(resumed.resumable, first.resumable);
	assert.equal(resumed.state, "succeeded");
});

test("orchestration hands back a resumed session when the runner returns none", async () => {
	const session = new FakeSession();
	const resume = { model: childModel("luna"), session };
	const run = (runTask: () => Promise<SdkTaskResult>, signal?: AbortSignal) =>
		runSingleAgent(
			{ cwd: "/parent", sdkServices: {} as SdkRunnerServices, signal, runTask },
			{ ...resume, task: "second" },
		);

	const controller = new AbortController();
	controller.abort();
	let ran = false;
	const queued = await run(async () => {
		ran = true;
		return sdkResult("unreachable");
	}, controller.signal);
	assert.equal(ran, false);
	assert.equal(queued.aborted, true);
	assert.deepEqual(queued.resumable, resume);

	// The runner returns no session when it fails before prompting.
	const early = await run(async () => sdkResult("", { exitCode: 1, stopReason: "error", errorMessage: "bad timeout" }));
	assert.deepEqual(early.resumable, resume);
});

test("carries injected tool progress through SingleResult details without changing final content", async () => {
	const progress = {
		type: "tool_execution_update" as const,
		toolCallId: "call-1",
		toolName: "bash",
		partialResult: "half done",
	};
	const updates: SingleResult[] = [];
	const result = await runSingleAgent(
		{
			cwd: "/parent",
			sdkServices: {} as SdkRunnerServices,
			runTask: async (_request, _services, onUpdate) => {
				const update = sdkResult("final answer", { progress });
				onUpdate?.(update);
				return update;
			},
		},
		{ model: childModel("luna"), task: "run it" },
		(current) => updates.push(current),
	);

	assert.equal(updates[0].progress?.toolName, "bash");
	assert.equal(updates[0].progress?.type, "tool_execution_update");
	assert.equal(updates[0].progress?.partialResult, "half done");
	assert.equal(result.progress?.toolName, "bash");
	assert.equal((result.messages[0].content as Array<{ text: string }>)[0]?.text, "final answer");
});

test("keeps a run's start, latest turn end, and thinking level for the operator's display", async () => {
	const updates: SingleResult[] = [];
	const before = Date.now();
	const result = await runSingleAgent(
		{
			cwd: "/parent",
			sdkServices: {} as SdkRunnerServices,
			runTask: async (_request, _services, onUpdate) => {
				const first = sdkResult("", { usage: { ...sdkResult("").usage, turns: 0 } });
				onUpdate?.(first);
				// The session reports the level it actually runs at.
				return sdkResult("done", { thinkingLevel: "medium" });
			},
		},
		{ model: childModel("luna"), task: "run it", thinkingLevel: "high" },
		(current) => updates.push(current),
	);

	assert.equal(updates[0].thinkingLevel, "high");
	assert.ok(updates[0].startedAt !== undefined && updates[0].startedAt >= before);
	assert.equal(updates[0].lastTurnAt, undefined);
	assert.equal(result.thinkingLevel, "medium");
	assert.equal(result.startedAt, updates[0].startedAt);
	assert.ok(result.lastTurnAt !== undefined && result.lastTurnAt >= result.startedAt!);
});

test("disables all child skills while retaining discovery diagnostics", () => {
	const diagnostics = [{ path: "/root/skills", message: "warning" }];
	const filtered = disableSkills({
		skills: [
			{ name: "pi", filePath: "/root/skills/pi/SKILL.md" },
			{ name: "ordinary", filePath: "/root/skills/ordinary/SKILL.md" },
		],
		diagnostics,
	});

	assert.deepEqual(filtered.skills, []);
	assert.strictEqual(filtered.diagnostics, diagnostics);
});

test("adapts a rejected shared service into an explicit single failure", async () => {
	const result = await runSingleAgent(
		{
			cwd: "/parent",
			sdkServices: Promise.reject(new Error("shared service rejected")),
		},
		{ model: childModel("luna"), task: "single" },
	);

	assert.equal(result.exitCode, 1);
	assert.equal(result.stopReason, "error");
	assert.equal(result.errorMessage, "shared service rejected");
});

test("constructs lazy orchestration without initializing services and adapts first-dispatch rejection", async () => {
	let factoryCalls = 0;
	const getServices = createLazySdkRunnerServices(async () => {
		factoryCalls++;
		throw new Error("lazy service rejected");
	});
	const context = {
		cwd: "/parent",
		sdkServices: getServices,
	};

	assert.equal(factoryCalls, 0);
	const result = await runSingleAgent(context, { model: childModel("luna"), task: "first dispatch" });

	assert.equal(factoryCalls, 1);
	assert.equal(result.requestedModel, "test/luna");
	assert.equal(result.task, "first dispatch");
	assert.equal(result.exitCode, 1);
	assert.equal(result.stopReason, "error");
	assert.equal(result.errorMessage, "lazy service rejected");
	assert.deepEqual(result.messages, []);
});

test("shares concurrent first-dispatch service initialization", async () => {
	let factoryCalls = 0;
	const initialization = deferred<SdkRunnerServices>();
	const getServices = createLazySdkRunnerServices(() => {
		factoryCalls++;
		return initialization.promise;
	});
	const context = {
		cwd: "/parent",
		sdkServices: getServices,
	};
	const first = runSingleAgent(context, { model: childModel("luna"), task: "first" });
	const second = runSingleAgent(context, { model: childModel("luna"), task: "second" });

	await waitForCondition(() => factoryCalls === 1);
	assert.equal(factoryCalls, 1);
	initialization.reject(new Error("concurrent service rejected"));
	const results = await Promise.all([first, second]);

	assert.deepEqual(
		results.map((result) => result.task),
		["first", "second"],
	);
	assert.ok(results.every((result) => result.exitCode === 1 && result.stopReason === "error"));
	assert.deepEqual(
		results.map((result) => result.errorMessage),
		["concurrent service rejected", "concurrent service rejected"],
	);
});

test("adapts a throwing runner into an explicit single failure", async () => {
	const result = await runSingleAgent(
		{
			cwd: "/parent",
			sdkServices: {} as SdkRunnerServices,
			runTask: async () => {
				throw new Error("runner exploded");
			},
		},
		{ model: childModel("luna"), task: "single" },
	);

	assert.equal(result.exitCode, 1);
	assert.equal(result.stopReason, "error");
	assert.equal(result.errorMessage, "runner exploded");
});

test("adapts a rejected shared service for every parallel result in stable order", async () => {
	const tasks = ["first", "second", "third"].map((task, index) => ({ model: childModel(`agent-${index}`), task }));
	const results = await runParallel({
		tasks,
		cwd: "/parent",
		sdkServices: Promise.reject(new Error("parallel services rejected")),
	});

	assert.deepEqual(
		results.map((result) => result.task),
		tasks.map((task) => task.task),
	);
	assert.deepEqual(
		results.map((result) => result.errorMessage),
		tasks.map(() => "parallel services rejected"),
	);
	assert.ok(results.every((result) => result.exitCode === 1 && result.stopReason === "error"));
});

test("adapts a throwing runner for every parallel result in stable order", async () => {
	const tasks = ["first", "second", "third"].map((task, index) => ({ model: childModel(`agent-${index}`), task }));
	const results = await runParallel({
		tasks,
		cwd: "/parent",
		sdkServices: {} as SdkRunnerServices,
		runTask: async (request) => {
			throw new Error(`runner failed: ${request.task}`);
		},
	});

	assert.deepEqual(
		results.map((result) => result.task),
		tasks.map((task) => task.task),
	);
	assert.deepEqual(
		results.map((result) => result.errorMessage),
		tasks.map((task) => `runner failed: ${task.task}`),
	);
	assert.ok(results.every((result) => result.exitCode === 1 && result.stopReason === "error"));
});

test("parallel keeps stable order, propagates timeout, and starts every task at once", async () => {
	const tasks = Array.from({ length: 8 }, (_, index) => ({
		model: childModel(`agent-${index}`),
		task: `task-${index}`,
		...(index === 3 ? { timeoutSeconds: 4, thinkingLevel: "low" as const } : {}),
	}));
	const calls: SdkTaskRequest[] = [];
	let active = 0;
	let maximumActive = 0;
	const results = await runParallel({
		tasks,
		topLevelTimeoutSeconds: 30,
		cwd: "/parent",
		sdkServices: {} as SdkRunnerServices,
		runTask: async (request) => {
			calls.push(request);
			active++;
			maximumActive = Math.max(maximumActive, active);
			await new Promise((resolve) => setTimeout(resolve, 5));
			active--;
			return sdkResult(request.task);
		},
	});

	assert.equal(maximumActive, tasks.length);
	assert.deepEqual(
		results.map((result) => (result.messages[0] as any).content[0].text),
		tasks.map((task) => task.task),
	);
	const callByTask = new Map(calls.map((call) => [call.task, call]));
	for (const task of tasks) {
		assert.equal(callByTask.get(task.task)?.cwd, "/parent");
		assert.equal(callByTask.get(task.task)?.timeoutSeconds, task.timeoutSeconds ?? 30);
		assert.equal(callByTask.get(task.task)?.thinkingLevel, task.thinkingLevel);
	}
});

test("parallel awaits active runner cleanup after parent cancellation", async () => {
	const controller = new AbortController();
	const started = deferred<void>();
	const releases: Array<() => void> = [];
	let startedCount = 0;
	let settledCount = 0;
	let abortNoticeCount = 0;
	const running = runParallel({
		tasks: Array.from({ length: 4 }, (_, index) => ({ model: childModel(`agent-${index}`), task: `task-${index}` })),
		topLevelTimeoutSeconds: 1200,
		cwd: "/parent",
		signal: controller.signal,
		sdkServices: {} as SdkRunnerServices,
		runTask: async (request) => {
			startedCount++;
			if (startedCount === 4) started.resolve();
			request.signal?.addEventListener("abort", () => abortNoticeCount++, { once: true });
			return new Promise<SdkTaskResult>((resolve) => {
				releases.push(() => {
					settledCount++;
					resolve(sdkResult(request.task));
				});
			});
		},
	});

	await started.promise;
	controller.abort();
	await new Promise((resolve) => setTimeout(resolve, 5));
	assert.equal(abortNoticeCount, 4);
	assert.equal(settledCount, 0);
	for (const release of releases) release();
	await running;
	assert.equal(settledCount, 4);
});

test("cancelling one run stops only that child of a parallel batch", async () => {
	const registry = new ActiveRunRegistry();
	const started = deferred<void>();
	let startedCount = 0;
	const releases = new Map<string, () => void>();
	const running = runParallel({
		tasks: ["stuck", "fine"].map((task) => ({ model: childModel(task), task })),
		cwd: "/parent",
		sdkServices: {} as SdkRunnerServices,
		runRegistry: registry,
		runTask: (request) =>
			new Promise<SdkTaskResult>((resolve) => {
				releases.set(request.task, () => resolve(sdkResult(`${request.task} done`)));
				request.signal?.addEventListener("abort", () =>
					resolve(sdkResult("partial", { aborted: true, stopReason: "aborted", exitCode: 1 })),
				);
				if (++startedCount === 2) started.resolve();
			}),
	});

	await started.promise;
	const stuck = registry.list().find((run) => run.taskPreview === "stuck")!;
	registry.cancel(stuck.runId.slice(0, 8));
	releases.get("fine")!();
	const [cancelled, finished] = await running;

	assert.equal(cancelled.state, "cancelled");
	assert.equal(cancelled.errorMessage, "Cancelled manually by the human operator.");
	assert.equal(finished.state, "succeeded");
	assert.deepEqual(registry.list(), []);
});
