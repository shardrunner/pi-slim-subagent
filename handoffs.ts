import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	boundText,
	COMBINED_HANDOFF_MAX_BYTES,
	COMBINED_HANDOFF_MAX_LINES,
	FINAL_HANDOFF_MAX_BYTES,
	FINAL_HANDOFF_MAX_LINES,
	type TextBounds,
} from "./sdk-runner-core.ts";
import { formatResultStatus, getCurrentOutput, isFailedResult, type SingleResult } from "./sdk-orchestration-core.ts";

/** Smallest share a parallel result is shrunk to; it must hold the spill pointer. */
const MIN_SHARE_BYTES = 512;
const MIN_SHARE_LINES = 8;

export type SpillHandoff = (text: string) => string;

/** Persist an over-budget handoff where the parent can read it, and return its path. */
export function spillHandoff(text: string): string {
	const file = join(mkdtempSync(join(tmpdir(), "pi-subagent-handoff-")), "handoff.md");
	writeFileSync(file, text, { encoding: "utf8", mode: 0o600 });
	return file;
}

/** The untruncated text a result hands back to the parent. */
export function getHandoffText(result: SingleResult, isError = isFailedResult(result)): string {
	const output = result.fullOutput ?? getCurrentOutput(result);
	return (isError ? result.errorMessage || result.stderr || output : output) || "(no output)";
}

/** Bound text for the parent; anything cut is spilled to a file named in the truncation marker. */
export function boundWithSpill(text: string, bounds: TextBounds, spill: SpillHandoff = spillHandoff): string {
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

export function boundFinalHandoffWithSpill(text: string, spill: SpillHandoff = spillHandoff): string {
	return boundWithSpill(text, { maxBytes: FINAL_HANDOFF_MAX_BYTES, maxLines: FINAL_HANDOFF_MAX_LINES }, spill);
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

/** Reserve every subagent's status, then shrink only the results that exceed the shared output budget. */
export function formatParallelHandoff(results: readonly SingleResult[], spill: SpillHandoff = spillHandoff): string {
	if (results.length === 0) throw new Error("Parallel handoff requires at least one result");
	const labels = results.map((r, i) => {
		const model = boundText(r.requestedModel, { maxBytes: 256, maxLines: 1 });
		const id = r.resumeId === undefined ? "" : ` [id: ${r.resumeId}]`;
		const status = isFailedResult(r)
			? `failed (${boundText(formatResultStatus(r) ?? "failed", { maxBytes: 128, maxLines: 1 })})`
			: "completed";
		return `${i + 1}. ${model}${id}: ${status}`;
	});
	const summary = `Parallel: ${results.filter((r) => !isFailedResult(r)).length}/${results.length} succeeded\n${labels.join("\n")}\n\n`;
	// Each output section adds a short index header and separators; all model names are above.
	const overhead = results.map((_, i) => `### Result ${i + 1}\n\n\n\n`).join("");
	const outputs = results.map((r) => getHandoffText(r));
	// Share the batch budget by what each result needs once it has its own cap applied.
	const previews = outputs.map((output) =>
		boundText(output, { maxBytes: FINAL_HANDOFF_MAX_BYTES, maxLines: FINAL_HANDOFF_MAX_LINES }),
	);
	const bounds: TextBounds = {
		maxBytes: Math.max(
			MIN_SHARE_BYTES,
			Math.min(
				FINAL_HANDOFF_MAX_BYTES,
				sharedCap(
					previews.map((preview) => Buffer.byteLength(preview, "utf8")),
					COMBINED_HANDOFF_MAX_BYTES - Buffer.byteLength(summary + overhead),
				),
			),
		),
		maxLines: Math.max(
			MIN_SHARE_LINES,
			Math.min(
				FINAL_HANDOFF_MAX_LINES,
				sharedCap(
					previews.map((preview) => preview.split("\n").length),
					COMBINED_HANDOFF_MAX_LINES - summary.split("\n").length - results.length * 5,
				),
			),
		),
	};
	return (
		summary + outputs.map((output, i) => `### Result ${i + 1}\n\n${boundWithSpill(output, bounds, spill)}`).join("\n\n")
	);
}
