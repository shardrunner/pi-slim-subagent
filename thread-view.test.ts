import assert from "node:assert/strict";
import test from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { ActiveRunRegistry } from "./run-registry.ts";
import type { AgentMessage, AgentSessionEvent, SessionLike } from "./sdk-runner-core.ts";
import { ThreadView } from "./thread-view.ts";

initTheme("dark", false);

class ChildSession implements SessionLike {
	messages: AgentMessage[] = [];
	isStreaming = true;
	steered: string[] = [];
	listeners = new Set<(event: AgentSessionEvent) => void>();
	subscribe(listener: (event: AgentSessionEvent) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}
	emit(event: AgentSessionEvent): void {
		for (const listener of this.listeners) listener(event);
	}
	async steer(text: string): Promise<void> {
		this.steered.push(text);
	}
	/** Like pi's session: steered text waits here until the current tool calls finish. */
	getSteeringMessages(): readonly string[] {
		return this.steered.filter((text) => !this.messages.some((m) => m.role === "user" && m.content === text));
	}
	deliver(text: string): void {
		const message = { role: "user", content: text };
		this.messages.push(message);
		this.emit({ type: "message_start", message });
	}
	async prompt(): Promise<void> {}
	async abort(): Promise<void> {}
	dispose(): void {}
}

const ROWS = 30;
const CTRL_X = "\x18";
const ESCAPE = "\x1b";
const PAGE_UP = "\x1b[5~";

function open(registry: ActiveRunRegistry, runId: string) {
	let closed = 0;
	const tui = { terminal: { rows: ROWS, columns: 100 }, requestRender: () => {} } as unknown as TUI;
	const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
	const view = new ThreadView({
		tui,
		theme: theme as never,
		cwd: "/work",
		runs: () => registry.list(),
		runId,
		cancel: (id) => registry.cancel(id),
		close: () => closed++,
	});
	const screen = () => view.render(100).join("\n");
	return { view, screen, closed: () => closed };
}

function startRun(registry: ActiveRunRegistry, task: string) {
	const session = new ChildSession();
	session.messages.push({ role: "user", content: `Task: ${task}` });
	const run = registry.start({ model: "test/luna", task, timeoutSeconds: 3300 });
	const interrupts: string[] = [];
	run.attachSession(session, {
		interrupt: (text) => void interrupts.push(text),
		steer: (text) => session.steer(text),
	});
	return { run, session, interrupts };
}

test("shows a running child's thread as it happens: thinking, tool commands and their output", () => {
	const registry = new ActiveRunRegistry();
	const { run, session } = startRun(registry, "fix the flaky test");
	session.messages.push(
		{
			role: "assistant",
			content: [
				{ type: "text", text: "Looking at the test first." },
				{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "npm test -- flaky" } },
			],
			stopReason: "toolUse",
		},
		{ role: "toolResult", toolCallId: "call-1", toolName: "bash", content: [{ type: "text", text: "1 failing" }] },
	);
	const { view, screen } = open(registry, run.runId);

	const opened = screen();
	assert.equal(view.render(100).length, ROWS);
	assert.match(opened, new RegExp(`Subagent ${run.runId.slice(0, 8)}.*test/luna`));
	for (const expected of ["Task: fix the flaky test", "Looking at the test first.", "npm test -- flaky", "1 failing"]) {
		assert.ok(opened.includes(expected), `missing ${expected}`);
	}

	// Opened mid-reply: the next events carry a message the view never saw start.
	const reply = (text: string, extra: unknown[] = []) => ({
		role: "assistant",
		content: [{ type: "thinking", thinking: "the timer is not mocked" }, { type: "text", text }, ...extra],
	});
	session.emit({ type: "message_update", message: reply("Found") });
	session.emit({
		type: "message_end",
		message: {
			...reply("Found it.", [{ type: "toolCall", id: "call-2", name: "bash", arguments: { command: "sleep 600" } }]),
			stopReason: "toolUse",
		},
	});
	session.emit({
		type: "tool_execution_start",
		toolCallId: "call-2",
		toolName: "bash",
		args: { command: "sleep 600" },
	});
	session.emit({
		type: "tool_execution_update",
		toolCallId: "call-2",
		toolName: "bash",
		partialResult: { content: [{ type: "text", text: "still sleeping" }] },
	});
	const live = screen();
	for (const expected of ["the timer is not mocked", "Found it.", "sleep 600", "still sleeping"]) {
		assert.ok(live.includes(expected), `missing ${expected}`);
	}
	assert.equal(live.split("Found").length, 2, "one reply is drawn once");
	view.dispose();
	assert.equal(session.listeners.size, 1, "only the run's own listener is left");
	run.finish();
	assert.equal(session.listeners.size, 0);
});

test("opened while a tool runs, shows the output it has printed so far without waiting for more", () => {
	const registry = new ActiveRunRegistry();
	const { run, session } = startRun(registry, "count");
	const call = { type: "toolCall", id: "call-1", name: "bash", arguments: { command: "count slowly" } };
	const message = { role: "assistant", content: [call], stopReason: "toolUse" };
	session.emit({ type: "message_end", message });
	session.messages.push(message);
	session.emit({ type: "tool_execution_start", toolCallId: "call-1", toolName: "bash", args: call.arguments });
	session.emit({
		type: "tool_execution_update",
		toolCallId: "call-1",
		toolName: "bash",
		partialResult: { content: [{ type: "text", text: "1\n2\n3" }] },
	});

	const { view, screen } = open(registry, run.runId);
	assert.match(screen(), /count slowly[\s\S]* 1 [\s\S]* 2 [\s\S]* 3 /);

	session.emit({
		type: "tool_execution_end",
		toolCallId: "call-1",
		toolName: "bash",
		result: { content: [{ type: "text", text: "done counting" }] },
	});
	view.dispose();
	const reopened = open(registry, run.runId);
	assert.doesNotMatch(reopened.screen(), /done counting/, "a finished call's output comes from its result message");
	reopened.view.dispose();
});

test("typed text steers the child, ctrl+x twice cancels only it, and escape returns to the main thread", () => {
	const registry = new ActiveRunRegistry();
	const first = startRun(registry, "first task");
	const second = startRun(registry, "second task");
	const { view, screen, closed } = open(registry, first.run.runId);

	for (const key of "use the mock clock") view.handleInput(key);
	view.handleInput("\r");
	assert.deepEqual(first.session.steered, ["use the mock clock"]);
	assert.match(screen(), /Queued/);

	first.session.isStreaming = false;
	for (const key of "too late") view.handleInput(key);
	view.handleInput("\r");
	assert.deepEqual(first.session.steered, ["use the mock clock"]);
	assert.match(screen(), /too late.*Not sent/s, "an unsent message stays in the input");

	// alt+enter does not wait for the running tool call: it replaces the current turn with the message.
	view.handleInput("\x1b\r");
	assert.deepEqual(first.interrupts, ["too late"]);
	assert.match(screen(), /Interrupting/);
	view.handleInput("\x1b\r");
	assert.deepEqual(first.interrupts, ["too late"], "nothing is sent without a message");

	view.handleInput(CTRL_X);
	assert.equal(first.run.signal.aborted, false);
	assert.match(screen(), /ctrl\+x again/);
	view.handleInput("x");
	view.handleInput(CTRL_X);
	assert.equal(first.run.signal.aborted, false, "another key disarms the cancel");
	view.handleInput(CTRL_X);
	assert.equal(first.run.signal.aborted, true);
	assert.equal(second.run.signal.aborted, false);

	view.handleInput("\t");
	assert.match(screen(), new RegExp(`Subagent ${second.run.runId.slice(0, 8)}.*[12]/2`));
	assert.ok(screen().includes("Task: second task"));
	assert.ok(!screen().includes("Task: first task"));

	view.handleInput(ESCAPE);
	assert.equal(closed(), 1);
	view.dispose();
});

test("a steered message stays visible as queued, after reopening too, until the child takes it", () => {
	const registry = new ActiveRunRegistry();
	const { run, session } = startRun(registry, "slow task");
	const first = open(registry, run.runId);
	for (const key of "use the mock clock") first.view.handleInput(key);
	first.view.handleInput("\r");
	first.view.handleInput(ESCAPE);
	first.view.dispose();

	const reopened = open(registry, run.runId);
	assert.match(reopened.screen(), /Steering: use the mock clock/);
	session.deliver("use the mock clock");
	assert.doesNotMatch(reopened.screen(), /Steering:/);
	assert.equal(reopened.screen().split("use the mock clock").length, 2, "delivered, it is drawn once, in the thread");
	reopened.view.dispose();
});

test("scrolls back through a long thread and follows new output again at the end", () => {
	const registry = new ActiveRunRegistry();
	const { run, session } = startRun(registry, "long task");
	for (let i = 0; i < 40; i++) {
		session.messages.push({ role: "assistant", content: [{ type: "text", text: `finding number ${i}` }] });
	}
	const { view, screen } = open(registry, run.runId);

	assert.ok(screen().includes("finding number 39"));
	assert.ok(!screen().includes("Task: long task"));
	for (let i = 0; i < 20; i++) view.handleInput(PAGE_UP);
	assert.ok(screen().includes("Task: long task"));
	assert.match(screen(), /scrolled/);
	for (let i = 0; i < 20; i++) view.handleInput("\x1b[6~");
	assert.ok(screen().includes("finding number 39"));
	assert.doesNotMatch(screen(), /scrolled/);
	view.dispose();
});

test("says so when the run it shows has finished", () => {
	const registry = new ActiveRunRegistry();
	const { run } = startRun(registry, "short task");
	run.finish();
	const { view, screen } = open(registry, run.runId);
	assert.match(screen(), /finished/);
	for (const key of "hello") view.handleInput(key);
	view.handleInput("\r");
	assert.match(screen(), /Not sent/);
	view.dispose();
});
