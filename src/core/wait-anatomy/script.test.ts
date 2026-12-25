import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

test("scripts/wait-anatomy.ts runs on its own and writes a strip that sums to wall clock", () => {
	const out = join(realpathSync(mkdtempSync(join(tmpdir(), "wait-script-"))), "result");
	try {
		const run = spawnSync(process.execPath, ["--experimental-strip-types", "scripts/wait-anatomy.ts", "fixtures/time-strip-session.jsonl", "--out", out], { encoding: "utf8", env: { ...process.env, TRACEGLASS_ROOT: undefined } });
		assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
		assert.match(run.stdout, /^Longest block: waiting on you, 5 min/);
		const result = JSON.parse(readFileSync(join(out, "time-strip.json"), "utf8")) as { strip: { wallMs: number; blocks: Array<{ ms: number }> } };
		assert.equal(result.strip.blocks.reduce((sum, b) => sum + b.ms, 0), result.strip.wallMs);
		assert.equal(JSON.parse(readFileSync(join(out, "wait-trace.json"), "utf8")).format, "traceglass-wait/0.1");
		const again = spawnSync(process.execPath, ["--experimental-strip-types", "scripts/wait-anatomy.ts", "fixtures/time-strip-session.jsonl", "--out", out], { encoding: "utf8" });
		assert.notEqual(again.status, 0, "never overwrites an earlier result");
	} finally { rmSync(join(out, ".."), { recursive: true, force: true }); }
});
