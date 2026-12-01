export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
	return (
		value === "off" ||
		value === "minimal" ||
		value === "low" ||
		value === "medium" ||
		value === "high" ||
		value === "xhigh" ||
		value === "max"
	);
}

/** A model a subagent can run on. Structurally a pi `Model`, passed through to the SDK unchanged. */
export interface ChildModel {
	provider: string;
	id: string;
}

export function modelReference(model: ChildModel): string {
	return `${model.provider}/${model.id}`;
}

export function formatModelList(models: readonly ChildModel[]): string {
	// Without enabledModels the candidates are every available model, which can be hundreds.
	const shown = models.slice(0, 10).map(modelReference).join(", ") || "none";
	return models.length > 10 ? `${shown}, and ${models.length - 10} more` : shown;
}

/**
 * Resolve a name such as "opus" to the one candidate model it identifies. `enabled` says whether the
 * candidates are pi's enabledModels or, with none configured, every available model.
 */
export function resolveChildModel(name: string, models: readonly ChildModel[], enabled = true): ChildModel {
	const wanted = name.trim().toLowerCase();
	const references = models.map((model) => modelReference(model).toLowerCase());
	// Most specific first: provider/id, then a bare id, then any part of the reference.
	const tiers = [
		models.filter((_, index) => references[index] === wanted),
		models.filter((model) => model.id.toLowerCase() === wanted),
		models.filter((_, index) => wanted && references[index].includes(wanted)),
	];
	const matches = tiers.find((tier) => tier.length > 0) ?? [];
	if (matches.length === 1) return matches[0];
	if (matches.length === 0) {
		throw new Error(
			enabled
				? `Unknown model "${name}". Enabled models: ${formatModelList(models)}.`
				: `Unknown model "${name}". No enabledModels are set in pi settings; name an available model as provider/id, such as ${formatModelList(models)}.`,
		);
	}
	throw new Error(
		`Model "${name}" matches several ${enabled ? "enabled" : "available"} models: ${formatModelList(matches)}. Use a more specific name.`,
	);
}
