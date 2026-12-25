import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { tick } from "./watchdog.ts";

const line = (event: unknown) => `${JSON.stringify(event)}\n`;
const PROMPT = line({ type: "user", sessionId: "made-up", uuid: "u1", timestamp: "2026-01-02T03:04:05.000Z", message: { role: "user", content: "hello" } });

function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "watchdog-seen-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const errors: string[] = [];
	t.mock.method(console, "error", (text: string) => errors.push(text));
	const project = join(root, "projects", "fixture"), codex = join(root, "codex");
	for (const dir of [project, codex]) mkdirSync(dir, { recursive: true });
	const run = async (now = Date.now()) => (await tick({
		claudeProjectsDir: join(root, "projects"), codexSessionsDir: codex, localAdapterPath: join(root, "no-adapter"),
		localReceiptStore: join(root, "receipts"), windowMinutes: 30, stallQuietSeconds: 600, maxSessionBytes: 1_000_000,
		statePath: join(root, "state.json"), dryRun: false,
	}, now));
	return { project, codex, run, errors };
}

test("a round counts what it recognised, and an unchanged transcript keeps its verdict", async (t) => {
	const { project, codex, run, errors } = fixture(t);
	writeFileSync(join(project, "good.jsonl"), PROMPT);
	writeFileSync(join(project, "strange.jsonl"), line({ kind: "new" }));
	writeFileSync(join(project, "empty.jsonl"), "");
	writeFileSync(join(codex, "opening.jsonl"), line({ type: "session_meta", payload: { id: "made-up" } }));
	const expected = { "claude-code": { seen: 1, unseen: 1 }, codex: { seen: 0, unseen: 0 } };
	const first = await run();
	assert.deepEqual(first.coverage, expected);
	const second = await run();
	assert.deepEqual(second.coverage, expected);
	assert.equal(second.skippedUnchanged, 1, "only the recognised one is skipped");
	assert.equal(errors.filter((text) => /no known event in .*strange/.test(text)).length, 1, "named once");
});

test("a transcript that cannot be opened is unseen", { skip: process.getuid?.() === 0 }, async (t) => {
	const { codex, run } = fixture(t);
	const path = join(codex, "closed.jsonl");
	writeFileSync(path, PROMPT);
	chmodSync(path, 0);
	const report = await run();
	assert.equal(report.parseFailures, 1);
	assert.deepEqual(report.coverage?.codex, { seen: 0, unseen: 1 });
});

test("a small file in a new format is not taken for a session that has just begun", async (t) => {
	const { project, codex, run } = fixture(t);
	const opening = line({ type: "session_meta", payload: { id: "made-up" } });
	writeFileSync(join(codex, "new.jsonl"), opening + line({ type: "new_kind", payload: {} }).repeat(5));
	writeFileSync(join(project, "new.jsonl"), line({ type: "new_kind", sessionId: "made-up" }).repeat(6).trimEnd());
	writeFileSync(join(codex, "begun.jsonl"), opening + line({ type: "new_kind", payload: {} }).repeat(4));
	assert.deepEqual((await run()).coverage, { "claude-code": { seen: 0, unseen: 1 }, codex: { seen: 0, unseen: 1 } });
});
