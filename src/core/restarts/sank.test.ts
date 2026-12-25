import { test } from "node:test";
import assert from "node:assert/strict";
import { isRestartReport, parseRestartReport, sankAt } from "./sank.ts";

const report = (colors: string, over: object = {}) => JSON.stringify({
	format: "sank/1", session: "s", project: "app", model: "model-x", made_at: "2026-12-25T03:59:20Z", verdict: "Step 3 sank it (Bash).",
	lamps: colors.split(",").map((tries, i) => ({ step: i + 1, tool: "Edit", tries: [...tries].map((c) => ({ passed: c === "G", seconds: 9.2, turns: 3, cost_usd: 0.04, trouble: null, kept: null })), passes: 99, green: true })), ...over,
});

test("a report is recognized, and a session file is not", () => {
	assert.equal(isRestartReport(report("G,R")), true);
	assert.equal(isRestartReport(JSON.stringify({ type: "user", text: '"format": "sank/1"' })), false);
	assert.equal(isRestartReport('{"format":"sank/1"'), false);
});

test("passes are counted from the restarts, not taken from the file", () => {
	const { lamps } = parseRestartReport(report("GGG,GRR,RRR"));
	assert.deepEqual(lamps.map((lamp) => [lamp.step, lamp.passes, lamp.green]), [[1, 3, true], [2, 1, false], [3, 0, false]]);
});

test("the edge is marked only when green turns red once", () => {
	const at = (colors: string) => sankAt(parseRestartReport(report(colors)).lamps);
	assert.deepEqual(["G,G,R,R", "G,G", "R,R", "G,R,G", "R,G"].map(at), [2, null, null, null, null]);
});

test("damaged and newer files are refused in plain words", () => {
	assert.throws(() => parseRestartReport(report("G", { format: "sank/2" })), /newer version/);
	assert.throws(() => parseRestartReport(report("G", { lamps: [] })), /no lamps/);
	assert.throws(() => parseRestartReport(report("G", { lamps: [{ step: 1, tool: "Edit", tries: [{}] }] })), /whether it passed/);
	assert.throws(() => parseRestartReport(report("G", { verdict: 3 })), /verdict is missing/);
});
