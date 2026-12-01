export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/** A model a subagent can run on. Structurally a pi `Model`, passed through to the SDK unchanged. */
export interface ChildModel {
	provider: string;
	id: string;
}

export function modelReference(model: ChildModel): string {
	return `${model.provider}/${model.id}`;
}

export function formatModelList(models: readonly ChildModel[]): string {
	return models.map(modelReference).join(", ") || "none";
}

/** Resolve a name such as "opus" to the one enabled model it identifies. */
export function resolveChildModel(name: string, models: readonly ChildModel[]): ChildModel {
	const wanted = name.trim().toLowerCase();
	const references = models.map((model) => modelReference(model).toLowerCase());
	const exact = models.filter((model, index) => references[index] === wanted || model.id.toLowerCase() === wanted);
	const matches = exact.length > 0 ? exact : models.filter((_, index) => wanted && references[index].includes(wanted));
	if (matches.length === 1) return matches[0];
	if (matches.length === 0) throw new Error(`Unknown model "${name}". Enabled models: ${formatModelList(models)}.`);
	throw new Error(
		`Model "${name}" matches several enabled models: ${formatModelList(matches)}. Use a more specific name.`,
	);
}
