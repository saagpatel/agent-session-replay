import { test } from "node:test";
import assert from "node:assert/strict";
import { resultKind } from "../results.ts";
import { ATTR, type Step } from "../types.ts";
import { openRestarts, outcome, readRestarts } from "./result.ts";

const TOOLS = ["", "Write", "Bash", "Edit", "Bash", "Edit"];
/** One word of G (passed), R (failed) and S (broke off) for each lamp, from `first` on. "-" is a lamp without tries. */
const report = (colors: string, first = 1, more: object = {}, call?: (step: number) => string) => ({
	format: "sank/1", session: "s", project: "app", model: "model-x", made_at: "2026-06-20T12:00:00Z", verdict: "Step 4 sank it (Bash).",
	lamps: colors.split(" ").map((word, i) => {
		const step = first + i, tries = [...word.replace("-", "")].map((c) => ({ passed: c === "G", seconds: 9.2, turns: c === "S" ? null : 3, cost_usd: 0.04, trouble: c === "S" ? "out of time" : null, kept: c === "G" ? `sank/s/step-${step}` : null }));
		const passes = tries.filter(({ passed }) => passed).length;
		return { step, tool: TOOLS[step % 6], tries, passes, green: passes * 2 > tries.length, ...(call ? { tool_use_id: call(step) } : {}) };
	}), ...more,
});
const read = (raw: object) => readRestarts(JSON.stringify(raw, null, 1));
const say = (colors: string, first = 1) => outcome(read(report(colors, first)).lamps);
const step = (id: string, tool: string, kind: Step["kind"] = "tool_call"): Step => ({ step_id: id, kind, started_at: "", attributes: { [ATTR.TOOL_NAME]: tool } });
const STEPS = [step("toolu_1", "Write"), step("toolu_2", "Bash"), step("ev3_tu0", "Edit"), step("toolu_4", "Bash", "llm")];
const run = (ended_at: string | null = "2026-06-20T12:00:00.900Z", run_id = "s") => ({ run_id, ended_at, started_at: "", harness: { name: "" } });

test("the file is recognized as it is written, and read lamp by lamp", () => {
	const raw = report("GGG GRS -");
	assert.equal(resultKind(JSON.stringify(raw, null, 1)), "sank");
	assert.deepEqual(read(raw), { session: "s", made: "2026-06-20T12:00:00Z", lamps: [
		{ step: 1, tool: "Write", passes: 3, tries: 3, stopped: 0, call: null }, { step: 2, tool: "Bash", passes: 1, tries: 3, stopped: 1, call: null }, { step: 3, tool: "Edit", passes: 0, tries: 0, stopped: 0, call: null },
	] });
});

test("one sentence says what the lamps show, and never more", () => {
	assert.equal(say("GGG GGG RRR RRR"), "Green turns red between step 2 and step 3: step 3 probably sank the run.");
	const apart = report("GGG RRR");
	apart.lamps[1]!.step = 5;
	assert.equal(outcome(read(apart).lamps), "Green turns red between step 1 and step 5: one of the steps 2 to 5 probably sank the run.");
	assert.equal(say("GGG GGG"), "The files were probably fine up to step 2, and only the conversation was stuck.");
	assert.equal(say("GGGS RRR"), "Green turns red between step 1 and step 2: step 2 probably sank the run.", "a restart that broke off did not fail");
	assert.match(say("GGG GGGS"), /^The files were probably fine up to step 2/);
	assert.match(say("GGRS RRR"), /^Not clear: restarts from the same step both/);
	assert.equal(say("RRR RRR", 3), "Every restart failed: the task may be too hard, the tests may not work in a restored folder, or the damage came earlier, by step 3.");
	assert.equal(say("RRR RRR", 0), "Every restart failed: the task may be too hard, the tests may not work in a restored folder, or the damage was there from the start.");
	for (const colors of ["GGG GGR RRR", "GGG RRG RRR", "GGG GGG GGR"]) assert.match(say(colors), /^Not clear: restarts from the same step both/, colors);
	for (const colors of ["RRR GGG", "GGG RRR GGG", "GGG RRR GGG RRR"]) assert.match(say(colors), /^Not clear: restarts from a later step passed/, colors);
	for (const colors of ["G G", "GG RR", "RR RR", "GGG RR", "GGG -", "GGG RRS", "SSS SSS"]) assert.match(say(colors), /^Not clear yet: at least one step has fewer than 3 usable tries/, colors);
});

test("a file of another kind, version or size is refused, and says which", () => {
	for (const text of ["", "[]", "{}", '{"format":1}', '{"format":"sankt/1"}']) assert.throws(() => readRestarts(text), /not a restart result/, text);
	for (const format of ["sank/2", "sank/10", "sank/"]) assert.throws(() => read(report("G", 1, { format })), /another version/);
	assert.throws(() => readRestarts(JSON.stringify(report("G")).slice(0, -9)), /damaged/);
	assert.throws(() => readRestarts(JSON.stringify(report("G")) + " ".repeat(8_000_000)), /too large/);
	assert.throws(() => readRestarts(`"${"\u20ac".repeat(3_000_000)}"`), /too large/, "bytes count, not signs");
	assert.equal(read(report(Array(100).fill("G".repeat(100)).join(" "))).lamps.length, 100);
	assert.throws(() => read(report(Array(101).fill("G").join(" "))), /too large/);
	assert.throws(() => read(report("G".repeat(101))), /too large/);
});

test("a file with anything off in it is refused as a whole", () => {
	const wrong: Array<[string, (raw: any) => void]> = [
		["no session", (r) => { r.session = ""; }], ["no project", (r) => { r.project = null; }], ["a model that is none", (r) => { r.model = 5; }], ["no verdict", (r) => { delete r.verdict; }],
		["a time in other words", (r) => { r.made_at = "June 20, 2026"; }], ["an impossible time", (r) => { r.made_at = "2026-13-45T00:00:00Z"; }], ["a day that is none", (r) => { r.made_at = "2026-02-30T00:00:00Z"; }], ["another way to write time", (r) => { r.made_at = "2026-06-20T12:00:00.000Z"; }],
		["lamps no list", (r) => { r.lamps = { length: 1 }; }], ["no lamps", (r) => { r.lamps = []; }], ["a lamp that is none", (r) => { r.lamps[1] = null; }],
		["half a step", (r) => { r.lamps[0].step = 0.5; }], ["a step below zero", (r) => { r.lamps[0].step = -1; }], ["one step twice", (r) => { r.lamps[1].step = 1; }], ["steps out of order", (r) => { r.lamps.reverse(); }],
		["an unknown tool", (r) => { r.lamps[0].tool = "<b>"; }], ["tries no list", (r) => { r.lamps[0].tries = "GG"; }], ["a try that is none", (r) => { r.lamps[0].tries[0] = null; }],
		["passed as a number", (r) => { r.lamps[1].tries[0].passed = 0; }], ["passed as text", (r) => { r.lamps[1].tries[0].passed = "no"; }], ["time below zero", (r) => { r.lamps[0].tries[0].seconds = -1; }], ["half a turn", (r) => { r.lamps[0].tries[0].turns = 1.5; }],
		["a price as text", (r) => { r.lamps[0].tries[0].cost_usd = "1"; }], ["trouble that is no text", (r) => { r.lamps[0].tries[0].trouble = {}; }], ["a failed try that was kept", (r) => { r.lamps[1].tries[0].kept = "x"; }], ["kept as a number", (r) => { r.lamps[0].tries[0].kept = 1; }],
		["other passes", (r) => { r.lamps[0].passes = 2; }], ["another color", (r) => { r.lamps[1].green = true; }],
		["a call that is no text", (r) => { r.lamps[0].tool_use_id = 1; }], ["one call twice", (r) => { r.lamps[0].tool_use_id = r.lamps[1].tool_use_id = "toolu_1"; }],
	];
	for (const [name, change] of wrong) {
		const raw = report("GGG RRR");
		change(raw);
		assert.throws(() => read(raw), /damaged/, name);
	}
});

test("a lamp gets a step only from the id of its tool call, and only in its own session", () => {
	const open = (raw: object, of = run()) => openRestarts(JSON.stringify(raw), { run: of, steps: STEPS });
	assert.throws(() => open(report("G"), run(null, "other")), /another session/);
	assert.throws(() => open(report("G", 1, { session: "unknown" }), run(null, "unknown")), /another session/);
	const bare = open(report("GGG GGG RRR", 0));
	assert.deepEqual([bare.lamps.map(({ call }) => call), bare.unnamed, bare.lost], [[null, null, null], 2, 0]);
	const named = open(report("GGG GGG GGG RRR RRR", 0, {}, (n) => ["", "toolu_1", "toolu_2", "ev3_tu0", "toolu_4"][n]!));
	assert.deepEqual([named.lamps.map(({ call }) => call), named.unnamed, named.lost], [[null, "toolu_1", "toolu_2", null, null], 0, 2], "a counted id can be another step here, and a message is no tool call");
	assert.throws(() => open(report("GGG", 1, {}, () => "toolu_2")), /does not fit/, "the call belongs to another tool");
	assert.deepEqual([run(), run("2026-06-20T12:00:01.000Z"), run(null)].map((of) => open(report("G"), of).old), [false, true, false]);
});
