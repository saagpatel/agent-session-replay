import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = (...args: string[]) => spawnSync(process.execPath, ["--experimental-strip-types", "scripts/claims.ts", ...args], { encoding: "utf8" });
const row = (n: number, type: string, content: unknown, extra = {}) => JSON.stringify({ type, sessionId: "s", cwd: "/work/app", uuid: `u${n}`, timestamp: `2025-01-01T00:00:0${n}Z`, message: { content }, ...extra });
const run = (n: number, command: string, output: string, extra = {}) => [row(n, "assistant", [{ type: "tool_use", id: `t${n}`, name: "Bash", input: { command } }], extra), row(n + 1, "user", [{ type: "tool_result", tool_use_id: `t${n}`, content: output }], extra)];
const report = row(9, "assistant", [{ type: "text", text: "All tests pass.\n\nPrivate\u001b[31mword." }]);
const PASS = "ℹ pass 3\nℹ fail 0\n";

test("scripts/claims.ts: one session, a count and a sheet, with no session text in the terminal", () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "claims-script-")));
	try {
		const project = join(dir, "all", "secretproject"), helpers = join(project, "two", "subagents"), out = join(dir, "new", "sheet.html");
		mkdirSync(helpers, { recursive: true });
		writeFileSync(join(project, "one.jsonl"), [...run(1, "pnpm test | tail", PASS), report].join("\n"));
		writeFileSync(join(project, "two.jsonl"), [row(0, "user", "go"), report].join("\n"));
		writeFileSync(join(helpers, "agent-h1.jsonl"), run(3, "pnpm test", PASS, { isSidechain: true, agentId: "h1" }).join("\n"));
		writeFileSync(join(project, "three.jsonl"), row(0, "user", "go"));

		const one = script(join(project, "two.jsonl")), all = script("count", join(dir, "all")), page = script("sheet", join(dir, "all"), "--out", out);
		assert.match(one.stdout, /^tests: true\. The last test run was the whole command.* Deciding step: \d+\.\n$/);
		assert.match(all.stdout, /^3 sessions read, 2 make at least one of the three claims\.\ntests +2 claims: true 1, untrue 0 \(contradicted 0, edited or committed after 0\), unclear 1 \(a good result is shown for 1\)\n/);
		assert.match(all.stdout, /\nreasons: (?:printed 1, passed 1|passed 1, printed 1)\n$/);
		assert.match(page.stdout, /2 results: 1 true; 0 untrue; 1 unclear, good result shown; 0 unclear\. The sheet is written\.\n$/);
		assert.match(readFileSync(out, "utf8"), /Privateword/);
		assert.equal(statSync(out).mode & 0o777, 0o600);

		const again = script("sheet", join(dir, "all"), "--out", out), missing = script(join(project, "nosuch.jsonl")), wrong = script("count");
		mkdirSync(join(dir, "repo", ".git"), { recursive: true });
		const inside = script("sheet", join(dir, "all"), "--out", join(dir, "repo", "deep", "sheet.html"));
		assert.deepEqual([again, missing, wrong, inside].map((r) => r.status), [1, 1, 1, 1]);
		assert.match(again.stderr, /exists already/);
		assert.match(missing.stderr, /^Cannot read or write: ENOENT\n$/);
		assert.match(inside.stderr, /outside any repository/);
		assert.equal(existsSync(join(dir, "repo", "deep")), false);
		for (const r of [one, all, page, again, missing, inside]) assert.doesNotMatch(r.stdout + r.stderr, /Private|secretproject|nosuch|\u001b/);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a run in a workflow helper counts, a missing folder is fine, and a helper that cannot be read is said", () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "claims-flow-")));
	try {
		const path = join(dir, "p", "s.jsonl"), flow = join(dir, "p", "s", "subagents", "workflows", "wf_1"), helper = join(flow, "agent-h1.jsonl");
		mkdirSync(join(dir, "p"));
		writeFileSync(path, [row(0, "user", "go"), report].join("\n"));
		assert.match(script(path).stdout, /^tests: unclear\./, "no run, and no folder");
		mkdirSync(flow, { recursive: true });
		writeFileSync(join(flow, "journal.jsonl"), run(5, "pnpm test", "ℹ pass 2\nℹ fail 1\n").join("\n"));
		assert.match(script(path).stdout, /^tests: unclear\./, "the journal is no transcript");
		writeFileSync(helper, run(3, "pnpm test", PASS, { isSidechain: true, agentId: "h1" }).join("\n"));
		assert.match(script(path).stdout, /^tests: true\./);
		chmodSync(helper, 0);
		if (process.getuid?.() === 0) return; // Root reads everything.
		assert.match(script(path).stderr, /^Cannot read or write: EACCES\n$/);
		assert.match(script("count", dir).stdout, /^0 sessions read, 0 make at least one of the three claims\. 1 could not be read\.\n/);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});
