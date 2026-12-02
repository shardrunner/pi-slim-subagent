import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	AssistantMessageComponent,
	getMarkdownTheme,
	ToolExecutionComponent,
	UserMessageComponent,
	type Theme,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
	Container,
	Input,
	matchesKey,
	truncateToWidth,
	type Component,
	type Focusable,
	type TUI,
} from "@earendil-works/pi-tui";
import type { RunSnapshot } from "./run-registry.ts";
import type { AgentMessage, AgentSessionEvent, SessionLike } from "./sdk-runner-core.ts";

/** What the view needs from a live child session beyond what running it needs. */
interface ThreadSession extends SessionLike {
	readonly messages: readonly AgentMessage[];
	readonly isStreaming: boolean;
	steer(text: string): Promise<unknown>;
	/** Steered text the child has not taken yet; it takes it once its current tool calls finish. */
	getSteeringMessages(): readonly string[];
	getToolDefinition?(name: string): ToolDefinition | undefined;
}

function isThreadSession(session: SessionLike | undefined): session is ThreadSession {
	const candidate = session as Partial<ThreadSession> | undefined;
	return (
		Array.isArray(candidate?.messages) &&
		typeof candidate?.steer === "function" &&
		typeof candidate?.getSteeringMessages === "function"
	);
}

export interface ThreadViewOptions {
	tui: TUI;
	theme: Pick<Theme, "fg" | "bold">;
	/** Working directory of the children, for tool renderers that shorten paths. */
	cwd: string;
	/** The active runs, oldest first. Read again on every refresh, so finished runs drop out. */
	runs: () => RunSnapshot[];
	runId: string;
	cancel: (runId: string) => void;
	close: () => void;
	now?: () => number;
}

const HINTS =
	"enter steer · alt+enter interrupt and send · pgup/pgdn scroll · tab next · ctrl+o tools · ctrl+x cancel · esc back";
const MIN_ROWS = 8;

export function formatDuration(milliseconds: number): string {
	const seconds = Math.max(0, Math.floor(milliseconds / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
	const hours = Math.floor(minutes / 60);
	return `${hours}h ${minutes % 60}m`;
}

function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part): part is { type: "text"; text: string } => part?.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join("");
}

/**
 * A full-screen view of one running subagent, drawn like the main thread: its messages, thinking and
 * tool calls as they happen, with an input line that steers it. It only reads the child session and
 * queues steering messages; the run itself stays owned by the dispatch that started it.
 */
export class ThreadView implements Component, Focusable {
	readonly #options: ThreadViewOptions;
	readonly #now: () => number;
	readonly #input = new Input({ prompt: "> " });
	readonly #refresh: ReturnType<typeof setInterval>;
	#transcript = new Container();
	#tools = new Map<string, ToolExecutionComponent>();
	#allTools: ToolExecutionComponent[] = [];
	#streaming: AssistantMessageComponent | undefined;
	#runId: string;
	#run: RunSnapshot | undefined;
	#session: ThreadSession | undefined;
	#unsubscribe: (() => void) | undefined;
	/** First visible transcript line, or undefined to follow the newest output. */
	#scrollTop: number | undefined;
	#maxTop = 0;
	#bodyHeight = 0;
	#toolsExpanded = false;
	#cancelArmed = false;
	#notice = "";

	constructor(options: ThreadViewOptions) {
		this.#options = options;
		this.#now = options.now ?? Date.now;
		this.#runId = options.runId;
		this.#input.onSubmit = (text) => this.#steer(text);
		this.#show(options.runId);
		// Elapsed times move without events, and a run can finish or get its session while this is open.
		this.#refresh = setInterval(() => {
			this.#syncRun();
			options.tui.requestRender();
		}, 1000);
		this.#refresh.unref();
	}

	get focused(): boolean {
		return this.#input.focused;
	}
	set focused(value: boolean) {
		this.#input.focused = value;
	}

	dispose(): void {
		clearInterval(this.#refresh);
		this.#unsubscribe?.();
		this.#unsubscribe = undefined;
	}

	invalidate(): void {
		this.#transcript.invalidate();
		this.#input.invalidate();
	}

	handleInput(data: string): void {
		const cancelKey = matchesKey(data, "ctrl+x");
		if (!cancelKey) this.#cancelArmed = false;
		this.#notice = "";
		if (matchesKey(data, "escape")) return this.#options.close();
		if (cancelKey) this.#cancel();
		else if (matchesKey(data, "alt+enter")) this.#interrupt();
		else if (matchesKey(data, "pageUp")) this.#scroll(-Math.max(1, this.#bodyHeight - 2));
		else if (matchesKey(data, "pageDown")) this.#scroll(Math.max(1, this.#bodyHeight - 2));
		else if (matchesKey(data, "tab")) this.#cycle(1);
		else if (matchesKey(data, "shift+tab")) this.#cycle(-1);
		else if (matchesKey(data, "ctrl+o")) {
			this.#toolsExpanded = !this.#toolsExpanded;
			for (const tool of this.#allTools) tool.setExpanded(this.#toolsExpanded);
		} else this.#input.handleInput(data);
		this.#options.tui.requestRender();
	}

	render(width: number): string[] {
		const { theme, tui } = this.#options;
		const rows = Math.max(MIN_ROWS, tui.terminal.rows);
		const border = theme.fg("borderMuted", "─".repeat(width));
		const header = [this.#headerLine(), border];
		const footer = [
			border,
			...this.#input.render(width),
			theme.fg(this.#notice ? "warning" : "dim", this.#notice || HINTS),
		];
		this.#bodyHeight = Math.max(1, rows - header.length - footer.length);

		// Queued steering lives in the session, not the thread, so it survives closing and reopening this view.
		const queued = this.#session?.getSteeringMessages() ?? [];
		const transcript = this.#session
			? [
					...this.#transcript.render(width),
					...(queued.length > 0 ? [""] : []),
					...queued.map((text) => theme.fg("dim", ` Steering: ${text}`)),
				]
			: [theme.fg("muted", this.#run ? "(starting: no session yet)" : "(this subagent has finished)")];
		this.#maxTop = Math.max(0, transcript.length - this.#bodyHeight);
		const top = Math.min(this.#scrollTop ?? this.#maxTop, this.#maxTop);
		const body = transcript.slice(top, top + this.#bodyHeight);
		while (body.length < this.#bodyHeight) body.push("");
		// Every row is padded to the full width so nothing of the main thread shows through.
		return [...header, ...body, ...footer].map((line) => truncateToWidth(line, width, "", true));
	}

	#headerLine(): string {
		const { theme } = this.#options;
		const runs = this.#options.runs();
		const position = runs.findIndex((run) => run.runId === this.#runId);
		const title = theme.fg("accent", theme.bold(`Subagent ${this.#runId.slice(0, 8)}`));
		const run = this.#run;
		if (!run) return `${title} ${theme.fg("warning", "finished — its result is in the main thread")}`;
		const now = this.#now();
		const parts = [
			runs.length > 1 ? `${position + 1}/${runs.length}` : "",
			run.model,
			`${run.phase}${run.currentTool ? `: ${run.currentTool}` : ""}`,
			`running ${formatDuration(now - run.startedAt)}`,
			`last event ${formatDuration(now - run.lastEventAt)} ago`,
			this.#scrollTop === undefined ? "" : "scrolled",
		];
		return `${title} ${theme.fg("dim", parts.filter(Boolean).join(" · "))}`;
	}

	#syncRun(): void {
		this.#run = this.#options.runs().find((run) => run.runId === this.#runId);
		// Setup creates the session some time after the run is listed.
		if (this.#session === undefined && isThreadSession(this.#run?.session)) this.#attach(this.#run.session);
	}

	#show(runId: string): void {
		this.#unsubscribe?.();
		this.#unsubscribe = undefined;
		this.#session = undefined;
		this.#runId = runId;
		this.#scrollTop = undefined;
		this.#notice = "";
		this.#syncRun();
	}

	#attach(session: ThreadSession): void {
		this.#session = session;
		this.#transcript = new Container();
		this.#tools = new Map();
		this.#allTools = [];
		this.#streaming = undefined;
		for (const message of session.messages) this.#addMessage(message);
		// The messages hold only finished results; output a running call printed before the view opened is kept by the run.
		for (const [id, partial] of this.#run?.partialResults ?? []) this.#showPartial(id, partial);
		this.#unsubscribe = session.subscribe((event) => {
			this.#handleEvent(event);
			this.#options.tui.requestRender();
		});
	}

	#addTool(id: string, name: string, args: unknown): ToolExecutionComponent {
		const tool = new ToolExecutionComponent(
			name,
			id,
			args,
			{ showImages: false },
			this.#session?.getToolDefinition?.(name),
			this.#options.tui,
			this.#options.cwd,
		);
		tool.setExpanded(this.#toolsExpanded);
		this.#transcript.addChild(tool);
		this.#tools.set(id, tool);
		this.#allTools.push(tool);
		return tool;
	}

	#addMessage(message: AgentMessage): void {
		if (message.role === "user") {
			this.#transcript.addChild(new UserMessageComponent(messageText(message.content), getMarkdownTheme()));
		} else if (message.role === "assistant") {
			this.#transcript.addChild(
				new AssistantMessageComponent(message as unknown as AssistantMessage, false, getMarkdownTheme()),
			);
			for (const part of Array.isArray(message.content) ? message.content : []) {
				if (part?.type !== "toolCall" || typeof part.id !== "string") continue;
				const tool = this.#addTool(part.id, String(part.name), part.arguments);
				tool.setArgsComplete();
				tool.markExecutionStarted();
			}
		} else if (message.role === "toolResult" && typeof message.toolCallId === "string") {
			this.#finishTool(message.toolCallId, message, message.isError === true);
		}
	}

	#finishTool(id: string, result: unknown, isError: boolean): void {
		const record = (result ?? {}) as { content?: unknown; details?: unknown; durationMs?: number };
		this.#tools.get(id)?.updateResult({
			content: Array.isArray(record.content) ? record.content : [],
			details: record.details,
			isError,
			...(typeof record.durationMs === "number" ? { durationMs: record.durationMs } : {}),
		});
		this.#tools.delete(id);
	}

	#showPartial(id: string, partialResult: unknown): void {
		const tool = this.#tools.get(id);
		if (!tool) return;
		const partial = (partialResult ?? {}) as { content?: unknown; details?: unknown };
		const content = Array.isArray(partial.content) ? partial.content : [];
		tool.updateResult({ content, details: partial.details, isError: false }, true);
	}

	/** The same event handling as pi's main thread, reduced to what a child session emits. */
	#handleEvent(event: AgentSessionEvent): void {
		const message = event.message as AgentMessage | undefined;
		switch (event.type) {
			case "message_start":
				if (message?.role === "user") this.#addMessage(message);
				return;
			case "message_update":
			case "message_end": {
				if (message?.role !== "assistant") return;
				// Opened mid-reply, the view never saw this message start.
				if (!this.#streaming) {
					this.#streaming = new AssistantMessageComponent(undefined, false, getMarkdownTheme());
					this.#transcript.addChild(this.#streaming);
				}
				const ended = event.type === "message_end";
				this.#streaming.updateContent(message as unknown as AssistantMessage, !ended);
				for (const part of Array.isArray(message.content) ? message.content : []) {
					if (part?.type !== "toolCall" || typeof part.id !== "string") continue;
					const tool = this.#tools.get(part.id);
					if (tool) tool.updateArgs(part.arguments);
					else this.#addTool(part.id, String(part.name), part.arguments);
				}
				if (!ended) return;
				this.#streaming = undefined;
				const failed = message.stopReason === "aborted" || message.stopReason === "error";
				for (const [id, tool] of this.#tools) {
					if (!failed) tool.setArgsComplete();
					else {
						const text = typeof message.errorMessage === "string" ? message.errorMessage : "Operation aborted";
						this.#finishTool(id, { content: [{ type: "text", text }] }, true);
					}
				}
				return;
			}
			case "tool_execution_start": {
				if (typeof event.toolCallId !== "string" || event.parentToolCallId) return;
				const tool =
					this.#tools.get(event.toolCallId) ?? this.#addTool(event.toolCallId, String(event.toolName), event.args);
				tool.markExecutionStarted();
				return;
			}
			case "tool_execution_update":
				this.#showPartial(String(event.toolCallId), event.partialResult);
				return;
			case "tool_execution_end":
				this.#finishTool(
					String(event.toolCallId),
					{ ...(event.result as object), durationMs: event.durationMs },
					event.isError === true,
				);
				return;
		}
	}

	#scroll(delta: number): void {
		const top = Math.max(0, (this.#scrollTop ?? this.#maxTop) + delta);
		// Reaching the end resumes following new output.
		this.#scrollTop = top >= this.#maxTop ? undefined : top;
	}

	#cycle(step: number): void {
		const runs = this.#options.runs();
		if (runs.length === 0) return;
		const current = runs.findIndex((run) => run.runId === this.#runId);
		const next = runs[(Math.max(0, current) + step + runs.length) % runs.length];
		if (next.runId !== this.#runId) this.#show(next.runId);
	}

	#cancel(): void {
		if (!this.#run) {
			this.#notice = "This subagent has already finished.";
		} else if (!this.#cancelArmed) {
			this.#cancelArmed = true;
			this.#notice = "Press ctrl+x again to cancel this subagent; any other key keeps it running.";
		} else {
			this.#cancelArmed = false;
			try {
				this.#options.cancel(this.#runId);
				this.#notice = "Cancelling; the rest of the batch keeps running.";
			} catch (error: unknown) {
				this.#notice = error instanceof Error ? error.message : String(error);
			}
		}
	}

	/** Stop what the subagent is doing right now and give it the typed message instead. */
	#interrupt(): void {
		const message = this.#input.getValue().trim();
		if (!message) this.#notice = "Type the message to interrupt this subagent with first.";
		else if (!this.#run?.interrupt) this.#notice = "Not sent: this subagent is not running.";
		else {
			try {
				this.#run.interrupt(message);
				this.#input.setValue("");
				this.#notice = "Interrupting the current turn; your message is sent as soon as it has stopped.";
			} catch (error: unknown) {
				this.#notice = error instanceof Error ? error.message : String(error);
			}
		}
	}

	#steer(text: string): void {
		const message = text.trim();
		if (!message) return;
		const session = this.#session;
		const steer = this.#run?.steer;
		if (!steer || !session) this.#notice = "Not sent: this subagent is not running.";
		else if (!session.isStreaming) this.#notice = "Not sent: the subagent is between turns. Try again in a moment.";
		else {
			this.#input.setValue("");
			this.#notice = "Queued; shown below the thread until the current tool calls finish.";
			steer(message).catch((error: unknown) => {
				this.#notice = `Not sent: ${error instanceof Error ? error.message : String(error)}`;
				this.#options.tui.requestRender();
			});
		}
	}
}
