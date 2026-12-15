import type {
	AgentSession as PiAgentSession,
	DefaultResourceLoader,
	ModelRegistry,
	ModelRuntime,
	SettingsManager as SettingsManagerType,
} from "@earendil-works/pi-coding-agent";
import {
	SUBAGENT_CONTEXT_SYSTEM_PROMPT,
	collectSdkTask,
	createEmptyUsage,
	createSdkTaskCancellation,
	disableSkills,
	normalizeStallSeconds,
	normalizeTimeoutSeconds,
	subscribeUsage,
} from "./sdk-runner-core.ts";
import { modelReference } from "./models.ts";
import type {
	AgentSession,
	SdkRunnerServices as CoreSdkRunnerServices,
	SdkTaskCancellation,
	SdkTaskRequest,
	SdkTaskResult,
	SdkTaskUpdateCallback,
	SdkTimerApi,
} from "./sdk-runner-core.ts";

export type SdkRunnerServices = CoreSdkRunnerServices<ModelRuntime> & {
	/** The parent's registry, whose extension-registered native providers a child may reuse. */
	parentModelRegistry?: Pick<ModelRegistry, "getRegisteredNativeProvider">;
};
export type SdkRunnerServicesSource =
	| SdkRunnerServices
	| PromiseLike<SdkRunnerServices>
	| (() => SdkRunnerServices | PromiseLike<SdkRunnerServices>);

type PiCodingAgentModule = typeof import("@earendil-works/pi-coding-agent");
let piCodingAgentModule: Promise<PiCodingAgentModule> | undefined;

function loadPiCodingAgent(): Promise<PiCodingAgentModule> {
	return (piCodingAgentModule ??= import("@earendil-works/pi-coding-agent"));
}

export async function createSdkRunnerServices(): Promise<SdkRunnerServices> {
	const { ModelRuntime } = await loadPiCodingAgent();
	return { modelRuntime: await ModelRuntime.create() };
}

/** Create a cached service getter without starting SDK initialization yet. */
export function createLazySdkRunnerServices(
	factory: () => SdkRunnerServices | PromiseLike<SdkRunnerServices> = createSdkRunnerServices,
): () => Promise<SdkRunnerServices> {
	let initialization: Promise<SdkRunnerServices> | undefined;
	return () => {
		if (initialization === undefined) {
			initialization = Promise.resolve().then(factory);
			// Preserve the rejection for the dispatch that awaits it, but mark this
			// shared promise handled even if a caller abandons that dispatch.
			void initialization.catch(() => undefined);
		}
		return initialization;
	};
}

export async function createChildResourceLoader(options: {
	cwd: string;
	agentDir: string;
	settingsManager: SettingsManagerType;
}): Promise<DefaultResourceLoader> {
	const { DefaultResourceLoader } = await loadPiCodingAgent();
	return new DefaultResourceLoader({
		cwd: options.cwd,
		agentDir: options.agentDir,
		settingsManager: options.settingsManager,
		// Child sessions are leaf agents: retain context discovery, but expose no skills.
		noExtensions: true,
		skillsOverride: (current) => disableSkills(current),
		appendSystemPromptOverride: (base) => [...base, SUBAGENT_CONTEXT_SYSTEM_PROMPT],
	});
}

export type SdkSessionFactory = (request: SdkTaskRequest, services: SdkRunnerServices) => Promise<AgentSession>;

export interface SdkRunnerOptions {
	createSession?: SdkSessionFactory;
	timerApi?: SdkTimerApi;
	now?: () => number;
	streamingUpdateDelayMs?: number;
	cleanupGraceMs?: number;
	onCleanupDiagnostic?: (message: string) => void;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function observeServiceSource(source: SdkRunnerServicesSource): void {
	if (typeof source === "function") return;
	void Promise.resolve(source).catch(() => undefined);
}

function resolveServiceSource(source: SdkRunnerServicesSource): Promise<SdkRunnerServices> {
	return Promise.resolve().then(() => (typeof source === "function" ? source() : source));
}

export function preferCurrentStreamingText(finalizedText: string, streamingText?: string): string {
	if (streamingText && streamingText !== finalizedText) return streamingText;
	return finalizedText || streamingText || "";
}

function setupFailure(
	startedAt: number,
	setupMs: number,
	error: unknown,
	request: SdkTaskRequest,
	cancellation?: SdkTaskCancellation,
	now: () => number = () => performance.now(),
): SdkTaskResult {
	const cause = cancellation?.cause;
	const aborted = cause === "aborted" || (cause === undefined && (request.signal?.aborted ?? false));
	const timedOut = cause === "timedOut" || cause === "stalled";
	return {
		exitCode: 1,
		messages: [],
		trace: [],
		usage: createEmptyUsage(),
		...(error === undefined ? {} : { errorMessage: errorText(error) }),
		stopReason: timedOut ? "timeout" : aborted ? "aborted" : "error",
		timedOut,
		...(cause === "stalled" ? { stalledAfterSeconds: normalizeStallSeconds(request.stallSeconds) } : {}),
		aborted,
		timing: {
			setupMs,
			totalMs: Math.max(0, now() - startedAt),
			timedOut,
		},
	};
}

function appendCleanupErrors(result: SdkTaskResult, errors: readonly string[]): void {
	if (errors.length === 0) return;
	result.cleanupError = result.cleanupError ? `${result.cleanupError}; ${errors.join("; ")}` : errors.join("; ");
	if (!result.errorMessage) result.errorMessage = result.cleanupError;
	if (!result.stopReason || result.stopReason === "stop") result.stopReason = "error";
	result.exitCode = 1;
}

function freezeCancelledSetupResult(result: SdkTaskResult): SdkTaskResult {
	return Object.freeze({
		...result,
		messages: Object.freeze([...result.messages]),
		trace: Object.freeze([...result.trace]),
		usage: Object.freeze({ ...result.usage }),
		timing: Object.freeze({ ...result.timing }),
		...(result.progress === undefined ? {} : { progress: Object.freeze({ ...result.progress }) }),
	}) as unknown as SdkTaskResult;
}

const defaultCleanupDiagnostic = (message: string): void => {
	console.error(`[subagent] Late setup cleanup failure: ${message}`);
};

function safeDiagnosticErrorText(error: unknown): string {
	try {
		return errorText(error);
	} catch {
		return "[unprintable diagnostic error]";
	}
}

function reportLateCleanupDiagnostic(message: string, sink: (message: string) => void): void {
	try {
		sink(message);
		return;
	} catch (error: unknown) {
		const fallback = `cleanup diagnostic sink failed: ${safeDiagnosticErrorText(error)}; original cleanup error: ${message}`;
		try {
			defaultCleanupDiagnostic(fallback);
		} catch {
			// A replaced console may also throw. Keep the late cleanup settled.
			try {
				process.stderr.write(`[subagent] Late setup cleanup failure: ${fallback}\n`);
			} catch {
				// There is no further reporting channel available.
			}
		}
	}
}

function observeLateSetup(
	setupPromise: Promise<AgentSession>,
	cancellation: SdkTaskCancellation,
	onCleanupDiagnostic: (message: string) => void,
): Promise<void> {
	let handled = false;
	const continuation = setupPromise.then(
		async (session) => {
			if (handled) return;
			handled = true;
			const cleanupErrorCount = cancellation.cleanupErrors.length;
			try {
				await cancellation.disposeSession(session);
			} finally {
				for (const error of cancellation.cleanupErrors.slice(cleanupErrorCount)) {
					reportLateCleanupDiagnostic(error, onCleanupDiagnostic);
				}
			}
		},
		() => {
			handled = true;
		},
	);
	return continuation.catch(() => undefined);
}

function throwIfSetupAborted(request: SdkTaskRequest): void {
	if (request.signal?.aborted) throw new Error("Subagent was aborted");
}

async function createSdkSession(request: SdkTaskRequest, services: SdkRunnerServices): Promise<AgentSession> {
	const { createAgentSession, getAgentDir, ModelRuntime, SessionManager, SettingsManager } = await loadPiCodingAgent();
	const agentDir = getAgentDir();
	const { provider, id } = request.model;
	let modelRuntime = services.modelRuntime;
	if (modelRuntime.getModel(provider, id) === undefined) {
		// Children load no extensions, so a provider one of them registered is taken from the parent.
		const registration = services.parentModelRegistry?.getRegisteredNativeProvider(provider);
		if (registration !== undefined) {
			// A runtime of its own: in the shared one the registration would affect other dispatches.
			modelRuntime = await ModelRuntime.create({ refreshOnCreate: false });
			throwIfSetupAborted(request);
			modelRuntime.registerNativeProvider(registration);
		}
	}
	const model = modelRuntime.getModel(provider, id);
	if (model === undefined) {
		throw new Error(
			`Model ${modelReference(request.model)} is not available to subagents; pass model to choose another`,
		);
	}
	// Without a transcript file the session stays in memory. The file appears with the child's first reply.
	const sessionManager =
		request.transcriptFile === undefined
			? SessionManager.inMemory(request.cwd)
			: SessionManager.open(request.transcriptFile, undefined, request.cwd);
	const settingsManager = SettingsManager.create(request.cwd, agentDir);
	const loader = await createChildResourceLoader({
		cwd: request.cwd,
		agentDir,
		settingsManager,
	});
	throwIfSetupAborted(request);
	await loader.reload();
	throwIfSetupAborted(request);

	// No tool list: a child gets the default tools from pi settings. An unset thinking level falls back to them too.
	const { session } = await createAgentSession({
		cwd: request.cwd,
		agentDir,
		modelRuntime,
		model,
		thinkingLevel: request.thinkingLevel,
		resourceLoader: loader,
		sessionManager,
		settingsManager,
	} as unknown as Parameters<PiCodingAgentModule["createAgentSession"]>[0]);
	// Configured tools that come from extensions, such as codemode, do not exist in a child.
	if (settingsManager.getDefaultTools()?.length && session.getActiveToolNames().length === 0) {
		session.setActiveToolsByName(["read", "bash", "edit", "write"]);
	}
	return session as AgentSession;
}

async function runSdkTaskImpl(
	request: SdkTaskRequest,
	services: SdkRunnerServicesSource,
	onUpdate?: SdkTaskUpdateCallback,
	options: SdkRunnerOptions = {},
): Promise<SdkTaskResult> {
	const now = options.now ?? (() => performance.now());
	const startedAt = now();
	observeServiceSource(services);
	try {
		normalizeTimeoutSeconds(request.timeoutSeconds);
		normalizeStallSeconds(request.stallSeconds);
	} catch (error: unknown) {
		return setupFailure(startedAt, 0, error, request, undefined, now);
	}

	if (request.signal?.aborted) {
		return {
			...setupFailure(startedAt, 0, new Error("Subagent was aborted"), request, undefined, now),
			errorMessage: undefined,
			stopReason: "aborted",
		};
	}

	const resumedSession = request.session as (AgentSession & Pick<PiAgentSession, "setThinkingLevel">) | undefined;
	// Before any timer starts: a resumed session runs at a newly requested level from this prompt on.
	// Pi clamps it to the model and records the change in the child's transcript.
	if (resumedSession !== undefined && request.thinkingLevel !== undefined) {
		resumedSession.setThinkingLevel(request.thinkingLevel);
	}

	let cancellation: SdkTaskCancellation;
	try {
		cancellation = createSdkTaskCancellation(request, options.timerApi);
	} catch (error: unknown) {
		return setupFailure(startedAt, 0, error, request, undefined, now);
	}

	const sessionSetupStartedAt = now();
	const setupPromise =
		resumedSession !== undefined
			? Promise.resolve(resumedSession)
			: Promise.resolve().then(async () => {
					const resolvedServices = await resolveServiceSource(services);
					const session = await (options.createSession ?? createSdkSession)(request, resolvedServices);
					if (request.onUsage) subscribeUsage(session, request.model, request.onUsage);
					return session;
				});
	// A resumed session needs no setup, so it must not race (and be disposed by) a cancellation.
	const setupOutcome =
		resumedSession !== undefined
			? { kind: "session" as const, session: resumedSession }
			: await Promise.race([
					setupPromise.then(
						(session) => ({ kind: "session" as const, session }),
						(error: unknown) => ({ kind: "error" as const, error }),
					),
					cancellation.cancellation.then((cause) => ({ kind: "cancelled" as const, cause })),
				]);

	if (setupOutcome.kind === "cancelled") {
		cancellation.cleanup();
		const settlement = observeLateSetup(
			setupPromise,
			cancellation,
			options.onCleanupDiagnostic ?? defaultCleanupDiagnostic,
		);
		const result = setupFailure(
			startedAt,
			Math.max(0, now() - sessionSetupStartedAt),
			undefined,
			request,
			cancellation,
			now,
		);
		result.settlement = settlement;
		appendCleanupErrors(result, [...cancellation.cleanupErrors]);
		return freezeCancelledSetupResult(result);
	}

	if (setupOutcome.kind === "error") {
		cancellation.cleanup();
		const result = setupFailure(
			startedAt,
			Math.max(0, now() - sessionSetupStartedAt),
			setupOutcome.error,
			request,
			cancellation,
			now,
		);
		appendCleanupErrors(result, cancellation.cleanupErrors);
		return result;
	}

	const session = setupOutcome.session;
	try {
		cancellation.attachSession(session);
	} catch (error: unknown) {
		cancellation.cleanup();
		let disposeError: unknown;
		try {
			// A resumed session was not touched and stays with its owner.
			if (request.session === undefined) await session.dispose();
		} catch (errorDuringDispose: unknown) {
			disposeError = errorDuringDispose;
		}
		const result = setupFailure(
			startedAt,
			Math.max(0, now() - sessionSetupStartedAt),
			error,
			request,
			cancellation,
			now,
		);
		appendCleanupErrors(result, cancellation.cleanupErrors);
		if (disposeError !== undefined) appendCleanupErrors(result, [`session.dispose(): ${errorText(disposeError)}`]);
		return result;
	}

	return collectSdkTask(request, session, onUpdate, {
		startedAt,
		setupMs: Math.max(0, now() - sessionSetupStartedAt),
		cancellation,
		timerApi: options.timerApi,
		now,
		streamingUpdateDelayMs: options.streamingUpdateDelayMs,
		cleanupGraceMs: options.cleanupGraceMs,
		onCleanupDiagnostic: options.onCleanupDiagnostic,
	});
}

export async function runSdkTask(
	request: SdkTaskRequest,
	services: SdkRunnerServicesSource,
	onUpdate?: SdkTaskUpdateCallback,
	options: SdkRunnerOptions = {},
): Promise<SdkTaskResult> {
	const startedAt = performance.now();
	observeServiceSource(services);
	try {
		return await runSdkTaskImpl(request, services, onUpdate, options);
	} catch (error) {
		return setupFailure(startedAt, 0, error, request);
	}
}
