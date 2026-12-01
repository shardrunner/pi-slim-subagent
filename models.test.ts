import assert from "node:assert/strict";
import test from "node:test";
import { resolveChildModel } from "./models.ts";

const enabled = [
	{ provider: "anthropic", id: "claude-opus-5-5" },
	{ provider: "anthropic", id: "claude-fable-5-2" },
	{ provider: "openai", id: "gpt-6.2-sol" },
	{ provider: "openai", id: "gpt-6.2-sol-mini" },
];

test("a short name resolves to the one enabled model that contains it", () => {
	assert.equal(resolveChildModel("opus", enabled), enabled[0]);
	assert.equal(resolveChildModel(" Fable ", enabled), enabled[1]);
	assert.equal(resolveChildModel("anthropic/claude-opus-5-5", enabled), enabled[0]);
});

test("an exact id or reference wins over a longer id that contains it", () => {
	assert.equal(resolveChildModel("gpt-6.2-sol", enabled), enabled[2]);
	assert.equal(resolveChildModel("openai/gpt-6.2-sol", enabled), enabled[2]);
});

test("ambiguous and unknown names fail with the candidates", () => {
	assert.throws(
		() => resolveChildModel("sol", enabled),
		/Model "sol" matches several enabled models: openai\/gpt-6\.2-sol, openai\/gpt-6\.2-sol-mini\./,
	);
	assert.throws(
		() => resolveChildModel("haiku", enabled),
		/Unknown model "haiku"\. Enabled models: anthropic\/claude-opus-5-5, /,
	);
	assert.throws(() => resolveChildModel("", enabled), /Unknown model ""/);
	assert.throws(() => resolveChildModel("opus", []), /Enabled models: none\./);
	// Without enabledModels the candidates are every available model, and the error says how to name one.
	assert.throws(
		() => resolveChildModel("haiku", enabled, false),
		/Unknown model "haiku"\. No enabledModels are set in pi settings; name an available model as provider\/id, such as anthropic/,
	);
	assert.throws(() => resolveChildModel("sol", enabled, false), /matches several available models/);
});

test("an exact provider/id wins over another provider's id of the same spelling", () => {
	const direct = { provider: "anthropic", id: "claude-opus-5-5" };
	const routed = { provider: "openrouter", id: "anthropic/claude-opus-5-5" };
	assert.equal(resolveChildModel("anthropic/claude-opus-5-5", [routed, direct]), direct);
	assert.equal(resolveChildModel("openrouter/anthropic/claude-opus-5-5", [routed, direct]), routed);
});

test("a long candidate list is cut short", () => {
	const many = Array.from({ length: 30 }, (_, index) => ({ provider: "router", id: `model-${index}` }));
	assert.throws(
		() => resolveChildModel("missing", many),
		(error: Error) => error.message.endsWith("router/model-9, and 20 more.") && !error.message.includes("model-10"),
	);
});
