import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boundText, COMBINED_HANDOFF_MAX_BYTES, FINAL_HANDOFF_MAX_BYTES } from "./sdk-runner-core.ts";
import { formatResultStatus, getCurrentOutput, isFailedResult, type SingleResult } from "./sdk-orchestration-core.ts";

/** Smallest share a parallel result is shrunk to; it must hold the spill pointer. */
const MIN_SHARE_BYTES = 512;

type SpillHandoff = (text: string) => string;

/** Persist an over-budget handoff where the parent can read it, and return its path. */
function spillHandoff(text: string): string {
	const file = join(mkdtempSync(join(tmpdir(), "pi-subagent-handoff-")), "handoff.md");
	writeFileSync(file, text, { encoding: "utf8", mode: 0o600 });
	return file;
}

/** The untruncated text a result hands back to the parent. */
export function getHandoffText(result: SingleResult): string {
	const output = result.fullOutput ?? getCurrentOutput(result);
	if (!isFailedResult(result)) return output || "(no output)";
	// A cleanup failure after the child replied must not replace what the child reported.
	if (output && result.cleanupError !== undefined && result.errorMessage === result.cleanupError) {
		return `${output}\n\n[Cleanup error: ${result.cleanupError}]`;
	}
	return result.errorMessage || output || "(no output)";
}

/** Tells the parent why a result may differ from the task it delegated. Nothing when the operator left the child alone. */
export function interventionNote(result: SingleResult): string | undefined {
	return result.operatorIntervened ? "the human operator manually redirected it while it ran" : undefined;
}

/** Bound text for the parent; anything cut is spilled to a file named in the truncation marker. */
export function boundWithSpill(text: string, maxBytes: number, spill: SpillHandoff = spillHandoff): string {
	const bounds = { maxBytes };
	if (boundText(text, bounds) === text) return text;
	let marker: string;
	try {
		marker = `[Output truncated. Full output: ${spill(text)}]`;
	} catch (error: unknown) {
		// A full or unwritable temp directory must not cost the parent the finished results.
		marker = `[Output truncated. Saving the full output failed: ${error instanceof Error ? error.message : String(error)}]`;
	}
	return boundText(text, bounds, marker);
}

/** Largest per-item cap that keeps the total within budget while leaving smaller items whole. */
function sharedCap(sizes: readonly number[], budget: number): number {
	const ascending = [...sizes].sort((a, b) => a - b);
	let remaining = budget;
	for (let i = 0; i < ascending.length; i++) {
		const share = Math.floor(remaining / (ascending.length - i));
		if (ascending[i] > share) return share;
		remaining -= ascending[i];
	}
	return Number.MAX_SAFE_INTEGER;
}

/**
 * One section per subagent, in task order, headed by its index, id and any failure. Only the results
 * that exceed the shared output budget are shrunk. `transcripts` tells the parent where the ids' transcripts are.
 */
export function formatParallelHandoff(
	results: readonly SingleResult[],
	spill: SpillHandoff = spillHandoff,
	transcripts?: string,
): string {
	if (results.length === 0) throw new Error("Parallel handoff requires at least one result");
	const headers = results.map((r, i) => {
		const id = r.resumeId === undefined ? "" : ` [id: ${r.resumeId}]`;
		const status = formatResultStatus(r);
		const failure = !isFailedResult(r)
			? ""
			: status === undefined || status === "failed"
				? " failed"
				: ` failed: ${boundText(status, { maxBytes: 128, maxLines: 1 })}`;
		const note = interventionNote(r);
		return `### ${i + 1}${id}${failure}${note === undefined ? "" : ` (${note})`}\n\n`;
	});
	const located = transcripts !== undefined && results.some((r) => r.resumeId !== undefined);
	const summary = `Parallel: ${results.filter((r) => !isFailedResult(r)).length}/${results.length} succeeded${located ? `. Transcripts: ${transcripts}` : ""}\n\n`;
	const outputs = results.map((r) => getHandoffText(r));
	const overhead = summary + headers.join("") + "\n\n".repeat(results.length - 1);
	const maxBytes = Math.max(
		MIN_SHARE_BYTES,
		Math.min(
			FINAL_HANDOFF_MAX_BYTES,
			sharedCap(
				outputs.map((output) => Buffer.byteLength(output, "utf8")),
				COMBINED_HANDOFF_MAX_BYTES - Buffer.byteLength(overhead),
			),
		),
	);
	return summary + outputs.map((output, i) => headers[i] + boundWithSpill(output, maxBytes, spill)).join("\n\n");
}
