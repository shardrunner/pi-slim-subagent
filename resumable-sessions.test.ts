import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ResumableSessions, type ResumableSession } from "./resumable-sessions.ts";

function entry(): ResumableSession & { disposed: number } {
	const value = {
		disposed: 0,
		model: { provider: "test", id: "scout" },
		session: {
			subscribe: () => () => undefined,
			prompt: async () => undefined,
			abort: async () => undefined,
			dispose: () => {
				value.disposed++;
			},
		},
	};
	return value;
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("a stored session is checked out once and keeps its id when put back", () => {
	const sessions = new ResumableSessions();
	const first = entry();
	const id = sessions.put(first);
	assert.match(id ?? "", /^[a-f0-9]{6}$/);
	assert.equal(sessions.checkout(id!), first);
	assert.throws(() => sessions.checkout(id!), /still running/);
	assert.equal(sessions.put(first, id), id);
	assert.equal(sessions.checkout(id!), first);
	sessions.shutdown();
});

test("an unknown id fails loudly and a reserved id reads as running until stored", () => {
	const sessions = new ResumableSessions();
	assert.throws(() => sessions.checkout("nope"), /Unknown subagent id "nope"/);
	const id = sessions.reserve();
	assert.throws(() => sessions.checkout(id), /still running/);
	const late = entry();
	assert.equal(sessions.put(late, id), id);
	assert.equal(sessions.checkout(id), late);
	sessions.shutdown();
});

test("new ids never collide with stored or running sessions", () => {
	const ids = ["a", "a", "b", "b", "c"];
	const sessions = new ResumableSessions({ createId: () => ids.shift()! });
	assert.equal(sessions.put(entry()), "a");
	const running = sessions.put(entry());
	assert.equal(running, "b");
	sessions.checkout("b");
	assert.equal(sessions.put(entry()), "c");
	sessions.shutdown();
});

test("an unused session expires and is disposed", async () => {
	const sessions = new ResumableSessions({ ttlMs: 5 });
	const expiring = entry();
	const id = sessions.put(expiring)!;
	await new Promise((resolve) => setTimeout(resolve, 20));
	await settle();
	assert.equal(expiring.disposed, 1);
	assert.throws(() => sessions.checkout(id), /Unknown subagent id/);
});

test("a transcript is named by its subagent id and is deleted with the session", async () => {
	const transcriptDir = mkdtempSync(join(tmpdir(), "pi-subagent-test-"));
	const sessions = new ResumableSessions({ ttlMs: 5, transcriptDir });
	const expiringId = sessions.reserve();
	const expiring = sessions.transcriptFile(expiringId)!;
	assert.equal(expiring, join(transcriptDir, `${expiringId}.jsonl`));
	writeFileSync(expiring, "{}\n");
	sessions.put(entry(), expiringId);
	const keptId = sessions.reserve();
	writeFileSync(sessions.transcriptFile(keptId)!, "{}\n");
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(existsSync(expiring), false);
	assert.equal(existsSync(sessions.transcriptFile(keptId)!), true, "a running subagent keeps its transcript");

	sessions.shutdown();
	assert.equal(existsSync(transcriptDir), false);
	assert.equal(sessions.transcriptFile(sessions.reserve()), undefined);
	assert.equal(existsSync(transcriptDir), false);
	assert.equal(new ResumableSessions().transcriptFile("abc123"), undefined);
});

test("a released id is unknown again", () => {
	const sessions = new ResumableSessions();
	const id = sessions.reserve();
	sessions.release(id);
	assert.throws(() => sessions.checkout(id), /Unknown subagent id/);
});

test("shutdown disposes idle sessions and any session returned afterwards", async () => {
	const sessions = new ResumableSessions();
	const idle = entry();
	const running = entry();
	sessions.put(idle);
	const runningId = sessions.put(running)!;
	sessions.checkout(runningId);
	sessions.shutdown();
	await settle();
	assert.equal(idle.disposed, 1);
	assert.equal(running.disposed, 0);
	assert.equal(sessions.put(running, runningId), undefined);
	await settle();
	assert.equal(running.disposed, 1);
});
