import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { readSession } from "../../../scripts/session-files.ts";

const script = (session: string, out: string) => spawnSync(process.execPath, ["--experimental-strip-types", "scripts/wait-anatomy.ts", session, "--out", out], { encoding: "utf8" });

test("scripts/wait-anatomy.ts runs on its own and writes a strip that sums to wall clock", () => {
	const out = join(realpathSync(mkdtempSync(join(tmpdir(), "wait-script-"))), "result");
	try {
		const run = script("fixtures/time-strip-session.jsonl", out);
		assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
		assert.match(run.stdout, /^Longest block: waiting on you, 5 min/);
		const result = JSON.parse(readFileSync(join(out, "time-strip.json"), "utf8")) as { strip: { wallMs: number; blocks: Array<{ ms: number }> } };
		assert.equal(result.strip.blocks.reduce((sum, b) => sum + b.ms, 0), result.strip.wallMs);
		assert.equal(JSON.parse(readFileSync(join(out, "wait-trace.json"), "utf8")).format, "traceglass-wait/0.1");
		const again = script("fixtures/time-strip-session.jsonl", out);
		assert.notEqual(again.status, 0, "never overwrites an earlier result");
	} finally { rmSync(join(out, ".."), { recursive: true, force: true }); }
});

test("the script reads the helper files next to a session, even when they are larger", () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "wait-helpers-")));
	try {
		const row = (second: number, type: string, message: object, extra: object = {}) => JSON.stringify({ type, sessionId: "s", uuid: `e${second}`, timestamp: new Date(Date.UTC(2026, 0, 1, 10, 0, second)).toISOString(), message, ...extra });
		const side = { isSidechain: true, agentId: "a1" };
		const main = [
			row(0, "user", { role: "user", content: "go" }, { permissionMode: "bypassPermissions" }),
			row(2, "assistant", { role: "assistant", id: "m1", content: [{ type: "tool_use", id: "ag", name: "Agent", input: {} }], stop_reason: "tool_use" }),
			row(10, "user", { role: "user", content: [{ type: "tool_result", tool_use_id: "ag", content: "done" }] }, { toolUseResult: { agentId: "a1", status: "completed" } }),
			row(11, "assistant", { role: "assistant", id: "m2", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }),
		].join("\n");
		const helper = [row(3, "user", { role: "user", content: "x".repeat(5_000) }, side), row(8, "assistant", { role: "assistant", id: "h1", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }, side)].join("\n");
		// A workflow's helpers are two folders further down, and only their own file tells what they did.
		for (const [name, folder] of [["session", "subagents"], ["flow", "subagents/workflows/wf_1"]] as const) {
			mkdirSync(join(dir, name, folder), { recursive: true });
			writeFileSync(join(dir, `${name}.jsonl`), main);
			writeFileSync(join(dir, name, folder, "agent-a1.jsonl"), helper);
			const out = join(dir, `${name}-out`), run = script(join(dir, `${name}.jsonl`), out);
			assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
			const blocks = (JSON.parse(readFileSync(join(out, "time-strip.json"), "utf8")) as { strip: { blocks: Array<{ kind: string; ms: number }> } }).strip.blocks;
			assert.deepEqual(blocks.filter((b) => b.ms > 0).map((b) => [b.kind, b.ms]), [["working", 3_000], ["helpers", 8_000]]);
			assert.ok((JSON.parse(readFileSync(join(out, "wait-trace.json"), "utf8")) as { spans: Array<{ id: string }> }).spans.some((span) => span.id === "e8"), "the helper's own steps are read");
		}
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("only helper transcripts are read, at any depth, and links are not followed", () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "session-files-")));
	try {
		const flow = join(dir, "s/subagents/workflows/wf_1"), put = (path: string, text: string) => writeFileSync(path, text);
		assert.throws(() => readSession(join(dir, "s.jsonl")), /ENOENT/);
		put(join(dir, "s.jsonl"), "main");
		assert.deepEqual(readSession(join(dir, "s.jsonl")), { main: "main", helpers: [] });
		mkdirSync(join(flow, "agent-folder.jsonl"), { recursive: true });
		for (const name of ["agent-b.jsonl", "journal.jsonl", "agent-b.meta.json", "agent-b.jsonl.part"]) put(join(flow, name), `deep ${name}`);
		put(join(dir, "s/subagents/agent-a.jsonl"), "flat");
		put(join(dir, "s/subagents/agent-empty.jsonl"), "");
		put(join(dir, "s/subagents/agent-short.jsonl"), '{"type":"assis');
		put(join(dir, "s/agent-elsewhere.jsonl"), "beside");
		symlinkSync(join(dir, "s"), join(flow, "loop"));
		symlinkSync(join(dir, "s.jsonl"), join(flow, "agent-link.jsonl"));
		assert.deepEqual(readSession(join(dir, "s.jsonl")), { main: "main", helpers: ["flat", "", '{"type":"assis', "deep agent-b.jsonl"] });
		for (const name of ["linked", "odd"]) { put(join(dir, `${name}.jsonl`), "main"); mkdirSync(join(dir, name)); }
		symlinkSync(join(dir, "s/subagents"), join(dir, "linked/subagents"));
		put(join(dir, "odd/subagents"), "a file");
		for (const name of ["linked", "odd"]) assert.deepEqual(readSession(join(dir, `${name}.jsonl`)), { main: "main", helpers: [] });
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a session that cannot be measured says why", () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "wait-odd-")));
	try {
		const row = (second: number, type: string, content: object[]) => JSON.stringify({ type, sessionId: "s", uuid: `e${second}`, timestamp: new Date(Date.UTC(2026, 0, 1, 10, 0, second)).toISOString(), message: { role: type, id: `m${second}`, content } });
		writeFileSync(join(dir, "s.jsonl"), [row(0, "assistant", [{ type: "tool_use", id: " ", name: "Bash", input: {} }]), row(5, "user", [{ type: "tool_result", tool_use_id: " ", content: "ok" }])].join("\n"));
		const run = script(join(dir, "s.jsonl"), join(dir, "out"));
		assert.deepEqual([run.status, run.stdout.split("\n").slice(0, 2)], [0, ["This session's time cannot be measured.", "Note: empty span id or name"]]);
		assert.equal(existsSync(join(dir, "out")), false);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a run that cannot write both files leaves neither, and keeps the earlier one", () => {
	const out = realpathSync(mkdtempSync(join(tmpdir(), "wait-pair-")));
	try {
		for (const [there, missing] of [["time-strip.json", "wait-trace.json"], ["wait-trace.json", "time-strip.json"]] as const) {
			writeFileSync(join(out, there), "earlier");
			const run = script("fixtures/time-strip-session.jsonl", out);
			assert.equal(run.status, 1, run.stdout);
			assert.match(run.stderr, /^Nothing was written/);
			assert.equal(existsSync(join(out, missing)), false, missing);
			assert.equal(readFileSync(join(out, there), "utf8"), "earlier");
			rmSync(join(out, there));
		}
	} finally { rmSync(out, { recursive: true, force: true }); }
});
