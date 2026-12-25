import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parseClaudeCodeTranscript } from "../core/parsers/claude-code.ts";
import { parseCodexTranscript } from "../core/parsers/codex.ts";
import { addLook, blindBecause, EARLY_MAX_LINES, emptyCoverage, lookOf } from "./coverage.ts";

const AT = "2026-01-02T03:04:05.000Z";
const lines = (...events: unknown[]) => events.map((event) => `${JSON.stringify(event)}\n`).join("");

const claude = lines({ type: "user", sessionId: "made-up", uuid: "u1", timestamp: AT, message: { role: "user", content: "hello" } });
const claudeOpening = lines({ type: "file-history-snapshot", sessionId: "made-up" });
const codexOpening = lines({ type: "session_meta", timestamp: AT, payload: { id: "made-up", cwd: "/fixture" } });
const codex = codexOpening + lines({ type: "turn_context", timestamp: AT, payload: { model: "m", approval_policy: "never" } });
const strange = lines({ kind: "a-new-format", body: "text" });

for (const [name, look, trace, count] of [
	["one Claude Code prompt", "seen", parseClaudeCodeTranscript(claude), 1],
	["one Codex turn", "seen", parseCodexTranscript(codex), 2],
	["an empty file", "early", parseCodexTranscript(""), 0],
	["a Codex file with only its opening line", "early", parseCodexTranscript(codexOpening), 1],
	["a Claude Code file that only names its session", "early", parseClaudeCodeTranscript(claudeOpening), EARLY_MAX_LINES],
	["a longer file that only names its session", "unseen", parseCodexTranscript(codexOpening), EARLY_MAX_LINES + 1],
	["an unknown format for Claude Code", "unseen", parseClaudeCodeTranscript(strange), 1],
	["an unknown format for Codex", "unseen", parseCodexTranscript(strange), 1],
	["text that is no JSON", "unseen", parseClaudeCodeTranscript("not json\n"), 1],
] as const) {
	test(`${name} is ${look}`, () => assert.equal(lookOf(trace, count), look));
}

function roots(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "watchdog-coverage-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const found = { "claude-code": join(root, "claude"), codex: join(root, "codex") };
	for (const path of Object.values(found)) mkdirSync(path);
	return found;
}

function coverage(claudeSeen: number, claudeUnseen: number, codexSeen = 0, codexUnseen = 0) {
	const found = emptyCoverage();
	for (const [harness, look, count] of [
		["claude-code", "seen", claudeSeen], ["claude-code", "unseen", claudeUnseen],
		["codex", "seen", codexSeen], ["codex", "unseen", codexUnseen],
	] as const) for (let i = 0; i < count; i++) addLook(found, harness, look);
	addLook(found, "codex", "early");
	return found;
}

test("empty folders on a quiet day are fine", (t) => {
	assert.equal(blindBecause(roots(t), coverage(0, 0), []), undefined);
});

test("a missing root folder, or a file in its place, is a failure although the other one works", (t) => {
	const found = roots(t);
	rmSync(found.codex, { recursive: true });
	assert.match(blindBecause(found, coverage(20, 0), []) ?? "", /codex session folder cannot be read \(ENOENT\)/);
	writeFileSync(found.codex, "");
	assert.match(blindBecause(found, coverage(20, 0), []) ?? "", /ENOTDIR/);
});

test("a harness of which nothing is recognised is a failure although the other one works", (t) => {
	assert.match(blindBecause(roots(t), coverage(200, 0, 0, 1), []) ?? "", /none of the 1 recent codex/);
});

test("single damaged files are a note, a quarter of all is a failure", (t) => {
	const found = roots(t);
	assert.equal(blindBecause(found, coverage(300, 1), []), undefined);
	assert.equal(blindBecause(found, coverage(1, 1), []), undefined);
	assert.equal(blindBecause(found, coverage(2, 2), []), undefined);
	assert.equal(blindBecause(found, coverage(10, 3), []), undefined);
	assert.match(blindBecause(found, coverage(9, 3), []) ?? "", /3 of 12/);
	const gap = { operation: "readdir" as const, code: "EACCES", path: "/fixture", message: "made up" };
	assert.equal(blindBecause(found, coverage(300, 0), [gap]), undefined);
	assert.match(blindBecause(found, coverage(3, 0), [gap, gap, gap]) ?? "", /3 of 6/);
});
