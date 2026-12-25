import { test } from "node:test";
import assert from "node:assert/strict";
import { ATTR, type Trace } from "../types.ts";
import { buildCausalGraph, findPath } from "./causal.ts";
import { generateReplayFixtures } from "./fixtures/generate.ts";
import { validateExport } from "./index.ts";
import { traceDigest } from "./manifest.ts";
import { buildSidecar, renderSidecarMarkdown, validateSidecar } from "./sidecar.ts";

test("sidecar validator rejects omitted coverage and incorrect counts", () => {
	const { trace, faithful } = generateReplayFixtures().sessions[0]!;
	const original = buildSidecar(faithful, trace, validateExport(faithful, trace));
	for (const [change, reason] of [
		[(sidecar: typeof original) => { sidecar.scenes.pop(); }, /Scene coverage/],
		[(sidecar: typeof original) => { sidecar.scenes[0]!.steps.pop(); }, /Played step coverage/],
		[(sidecar: typeof original) => { sidecar.scenes[0]!.steps.reverse(); }, /Played step coverage/],
		[(sidecar: typeof original) => { sidecar.scenes[0]!.captions.pop(); }, /Caption coverage/],
		[(sidecar: typeof original) => { sidecar.scenes[0]!.range.from = sidecar.scenes.at(-1)!.range.to; }, /Range does not match/],
		[(sidecar: typeof original) => { sidecar.scenes[0]!.range.to = null; }, /Range does not match/],
		[(sidecar: typeof original) => { sidecar.scenes[0]!.range.from!.index++; }, /mismatched source step/],
		[(sidecar: typeof original) => { sidecar.counts.sourceSteps--; }, /Counts/],
	] as const) {
		const sidecar = structuredClone(original);
		change(sidecar);
		const result = validateSidecar(sidecar, faithful, trace);
		assert.equal(result.ok, false);
		assert.match(result.errors.join("; "), reason);
	}
});

test("all generated sidecars retain scene and caption evidence", () => {
	for (const { trace, faithful } of generateReplayFixtures().sessions) {
		const sidecar = buildSidecar(faithful, trace, validateExport(faithful, trace));
		assert.deepEqual(validateSidecar(sidecar, faithful, trace), { ok: true, errors: [] });
		const markdown = renderSidecarMarkdown(sidecar);
		for (const [i, scene] of faithful.scenes.entries()) {
			assert.deepEqual(sidecar.scenes[i]!.steps.map((s) => s.id), scene.steps);
			assert.equal(sidecar.scenes[i]!.range.from?.id, scene.range.from);
			assert.equal(sidecar.scenes[i]!.range.to?.id, scene.range.to);
			assert.ok(markdown.includes(`## Scene ${i + 1} of ${faithful.scenes.length} · ${scene.id}`));
		}
		for (const caption of faithful.captions) {
			const actual = sidecar.scenes.flatMap((s) => s.captions).find((c) => c.id === caption.id)!;
			assert.deepEqual(actual.refs.map((s) => s.id), caption.kind === "shows" ? caption.refs : [caption.cause, caption.effect]);
			assert.deepEqual(actual.refs.map((ref) => ref.step?.id), actual.refs.map((ref) => ref.id));
			assert.deepEqual(actual.refs.map((ref) => ref.role), caption.kind === "shows" ? caption.refs.map(() => undefined) : ["cause", "effect"]);
			assert.ok(markdown.includes(caption.text));
		}
		assert.ok(markdown.split("\n").every((line) => line.length < 120 && !line.trimStart().startsWith("{")));
		assert.match(markdown, /Plays at 0:03\.5 for .*source steps #\d+–#\d+/);
		assert.match(markdown, /shows #\d+[^\n]*\n✓/);
		assert.match(markdown, /because cause: #\d+ → effect: #\d+ \(path: #\d+[^\n]*\n✓/);
		assert.match(markdown, /- #\d+ Read .* · ok · worker a/);
	}
});

test("failing captions retain kind, known step references and causal path before the verdict", () => {
	const { trace, faithful } = generateReplayFixtures().sessions[0]!;
	faithful.source.digest = "mismatched";
	const sidecar = buildSidecar(faithful, trace, validateExport(faithful, trace));
	const markdown = renderSidecarMarkdown(sidecar);
	const captions = sidecar.scenes.flatMap((scene) => scene.captions);
	assert.ok(captions.some((caption) => caption.kind === "shows"));
	assert.ok(captions.some((caption) => caption.kind === "because" && caption.path.length > 0));
	for (const caption of captions) {
		assert.equal(caption.ok, false);
		const refs = caption.refs.map((ref) => `${ref.role ? `${ref.role}: ` : ""}#${ref.step!.index + 1}`);
		const detail = caption.kind === "shows" ? `shows ${refs.join(", ")}` :
			`because ${refs.join(" → ")} (path: ${caption.path.map((step) => `#${step.index + 1}`).join(" → ")})`;
		assert.ok(markdown.includes(`> “${caption.text}”\n${detail}\n✗ ${caption.reasons[0]}`), markdown);
	}
});

test("sidecar because paths use the evidenced path when a competing route is ambiguous", () => {
	const step = (step_id: string, extra: Partial<Trace["steps"][number]> = {}) => ({
		step_id, kind: "agent" as const, started_at: "2026-01-01T00:00:00Z", ended_at: "2026-01-01T00:00:10Z",
		status: "ok" as const, attributes: {}, ...extra,
	});
	const trace: Trace = {
		plumbline_version: "1",
		run: { run_id: "synthetic-ambiguous-path", harness: { name: "synthetic" }, started_at: "2026-01-01T00:00:00Z" },
		steps: [
			step("cause", { attributes: { [ATTR.AGENT_SPAWNS]: "worker" } }),
			step("duplicate-spawn", { attributes: { [ATTR.AGENT_SPAWNS]: "worker" } }),
			step("ambiguous", { subagent_id: "worker", caused_by: "cause", started_at: "2026-01-01T00:00:02Z" }),
			step("supported", { kind: "decision", caused_by: "cause" }),
			step("effect", { kind: "decision", caused_by: "ambiguous", parent_step_id: "supported" }),
		],
	};
	const manifest = {
		version: 1 as const,
		source: { runId: trace.run.run_id, stepCount: trace.steps.length, digest: traceDigest(trace) },
		title: "Synthetic competing paths",
		scenes: [{ id: "scene", range: { from: "cause", to: "effect" }, steps: trace.steps.map((item) => item.step_id) }],
		captions: [{ id: "claim", sceneId: "scene", kind: "because" as const, text: "The cause supports the effect.", cause: "cause", effect: "effect" }],
	};
	const validation = validateExport(manifest, trace);
	assert.equal(validation.ok, true);
	assert.ok(validation.warnings.some((warning) => warning.reason === "ambiguous-subagent-invocation"));
	assert.deepEqual(findPath(buildCausalGraph(trace), "cause", "effect"), ["cause", "ambiguous", "effect"]);
	const sidecar = buildSidecar(manifest, trace, validation);
	assert.deepEqual(sidecar.scenes[0]!.captions[0]!.path.map((item) => item.id), ["cause", "supported", "effect"]);
});

test("sidecar validator rejects a reference outside the export", () => {
	const { trace, faithful } = generateReplayFixtures().sessions[0]!;
	const sidecar = buildSidecar(faithful, trace, validateExport(faithful, trace));
	const missing = trace.steps.find((s) => !faithful.scenes.some((scene) => scene.steps.includes(s.step_id)))!;
	sidecar.scenes[0]!.captions[0]!.refs.push({ id: missing.step_id, step: { id: missing.step_id, label: "test", status: "unknown", index: trace.steps.indexOf(missing), timestamp: missing.started_at } });
	assert.equal(validateSidecar(sidecar, faithful, trace).ok, false);
});

test("labels use recorded details and invalid captions report their reason", () => {
	const { trace, faithful } = generateReplayFixtures().sessions[0]!;
	const agent = trace.steps.find((step) => step.kind === "agent")!;
	const decision = trace.steps.find((step) => step.kind === "decision")!;
	agent.attributes.description = "Inspect the parser";
	decision.attributes.text = "Choose a bounded fix";
	const invalid = structuredClone(faithful);
	const caption = invalid.captions.find((item) => item.kind === "shows")!;
	if (caption.kind !== "shows") throw new Error("Expected shows caption");
	caption.refs = ["missing-step"];
	const sidecar = buildSidecar(invalid, trace, validateExport(invalid, trace));
	assert.match(sidecar.scenes.flatMap((scene) => scene.steps).find((step) => step.id === agent.step_id)!.label, /^Agent worker-/);
	assert.match(sidecar.scenes.flatMap((scene) => scene.steps).find((step) => step.id === decision.step_id)!.label, /^Decision: Choose a bounded fix/);
	assert.match(renderSidecarMarkdown(sidecar), /✗ validation-incomplete: Caption validation could not be completed\./);
	assert.match(renderSidecarMarkdown(sidecar), /shows unknown \(id missing-step\)/);
});

for (const role of ["cause", "effect"] as const) {
	test(`missing ${role} retains its position and ID in caption evidence and Markdown`, () => {
		const { trace, faithful } = generateReplayFixtures().sessions[0]!;
		const caption = faithful.captions.find((item) => item.kind === "because")!;
		if (caption.kind !== "because") throw new Error("Expected because caption");
		caption[role] = `missing-${role}`;
		const sidecar = buildSidecar(faithful, trace, validateExport(faithful, trace));
		const actual = sidecar.scenes.flatMap((scene) => scene.captions).find((item) => item.id === caption.id)!;
		assert.equal(sidecar.verdict, "INVALID");
		assert.equal(actual.ok, false);
		assert.deepEqual(actual.refs.map((ref) => [ref.role, ref.id, ref.step?.id ?? null]), [
			["cause", caption.cause, role === "cause" ? null : caption.cause],
			["effect", caption.effect, role === "effect" ? null : caption.effect],
		]);
		const known = actual.refs.find((ref) => ref.step !== null)!;
		assert.ok(renderSidecarMarkdown(sidecar).includes(role === "cause" ?
			`because cause: unknown (id missing-cause) → effect: #${known.step!.index + 1}` :
			`because cause: #${known.step!.index + 1} → effect: unknown (id missing-effect)`));
		const swapped = structuredClone(sidecar);
		const refs = swapped.scenes.flatMap((scene) => scene.captions).find((item) => item.id === caption.id)!.refs;
		refs.reverse();
		assert.equal(validateSidecar(swapped, faithful, trace).ok, false);
	});
}

test("evidence written before the film showed reading times is still valid", () => {
	const { trace, faithful } = generateReplayFixtures().sessions[0]!;
	const sidecar = buildSidecar(faithful, trace, validateExport(faithful, trace));
	assert.equal(sidecar.title, faithful.title);
	assert.match(renderSidecarMarkdown(sidecar), /^Title: /m);
	assert.equal(validateSidecar({ ...sidecar, title: "Another film" }, faithful, trace).ok, false);
	delete sidecar.title;
	assert.deepEqual(validateSidecar(JSON.parse(JSON.stringify(sidecar)), faithful, trace), { ok: true, errors: [] });
	assert.doesNotMatch(renderSidecarMarkdown(sidecar), /Title|undefined/);
});

test("reading times must cover every card, in order, with time enough in whole frames", () => {
	const { trace, faithful } = generateReplayFixtures().sessions[0]!;
	const sidecar = buildSidecar(faithful, trace, validateExport(faithful, trace));
	const cards = ["title", ...faithful.scenes.flatMap((scene, i) => i === 0 ? [1, 2].map((page) => `scene ${scene.id}, page ${page} of 2`) : [`scene ${scene.id}, page 1 of 1`]), "evidence summary"]
		.map((card) => ({ card, neededMs: 5950, givenMs: 5960 }));
	assert.deepEqual(validateSidecar({ ...sidecar, cards }, faithful, trace), { ok: true, errors: [] });
	assert.match(renderSidecarMarkdown({ ...sidecar, cards }), /^- title: needs 5\.95 s, gets 5\.96 s$/m);
	const first = (change: object) => [{ ...cards[0]!, ...change }, ...cards.slice(1)];
	for (const [wrong, reason] of [
		[42, /Invalid reading times/], [null, /Invalid reading times/], [[], /do not match the scenes/], [[null], /Invalid reading times/],
		[first({ card: 7 }), /Invalid reading times/], [first({ neededMs: -50 }), /Invalid reading times/], [first({ neededMs: "5950" }), /Invalid reading times/], [first({ givenMs: 5960.5 }), /Invalid reading times/],
		[first({ givenMs: Infinity }), /Invalid reading times/], [first({ givenMs: 5920 }), /Too little reading time: title/], [first({ givenMs: 5970 }), /whole number of frames/],
		[cards.slice(1), /do not match the scenes/], [[...cards].reverse(), /do not match the scenes/], [cards.filter((_, i) => i !== 2), /do not match the scenes/],
		[[...cards, cards.at(-1)!], /do not match the scenes/],
	] as const) assert.match(validateSidecar({ ...sidecar, cards: wrong }, faithful, trace).errors.join("; "), reason);
});

test("reading times are read at each scene's own place, whatever the scenes are called", () => {
	const { trace, faithful } = generateReplayFixtures().sessions[0]!;
	const [first] = faithful.scenes;
	faithful.scenes = ["a, page 1 of 2", "a"].map((id) => ({ ...first!, id }));
	faithful.captions = [];
	const sidecar = buildSidecar(faithful, trace, validateExport(faithful, trace));
	const check = (...names: string[]) => validateSidecar({ ...sidecar, cards: ["title", ...names, "evidence summary"].map((card) => ({ card, neededMs: 5950, givenMs: 5960 })) }, faithful, trace).errors;
	const named = "scene a, page 1 of 2, page 1 of 1";
	assert.deepEqual(check(named, "scene a, page 1 of 1"), []);
	assert.deepEqual(check(named, "scene a, page 1 of 2", "scene a, page 2 of 2"), []);
	for (const count of ["99", "2", "0", "-3", "1.5", "NaN", "Infinity", "4294967296", "", "01"]) {
		assert.deepEqual(check(named, `scene a, page 1 of ${count}`), ["Reading times do not match the scenes."], `page 1 of ${count}`);
	}
});

test("evidence.md rounds a time up to the next minute and never cuts through an emoji", () => {
	const { trace, faithful } = generateReplayFixtures().sessions[0]!;
	const family = "👨‍👩‍👧‍👦";
	faithful.title = family.repeat(30);
	const sidecar = buildSidecar(faithful, trace, validateExport(faithful, trace));
	sidecar.scenes[0]!.positionMs = 59_960;
	const markdown = renderSidecarMarkdown(sidecar);
	assert.match(markdown, /^Plays at 1:00\.0 for /m);
	const title = /^Title:\n([\s\S]*?)\nVerdict:/m.exec(markdown)![1]!.split("\n");
	assert.equal(title.join(""), faithful.title);
	assert.ok(title.length > 1 && title.every((line) => line.length <= 116 && line.replaceAll(family, "") === ""));
	const marks = renderSidecarMarkdown({ ...sidecar, title: `e${"\u0301".repeat(300)}` });
	assert.ok(marks.split("\n").every((line) => line.length <= 116), "one letter longer than a line is still wrapped");
});
