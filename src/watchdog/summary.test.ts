import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { eventIdFor } from "./policy.ts";
import { loadState, saveState, type WatchdogState } from "./state.ts";
import { HELD_MAX_AGE_MS, holdAlert, MAX_HELD_ALERTS, parseHeldBack, refreshHeldBack, summaryEvent, summaryIsDue, type HeldBack } from "./summary.ts";
import type { SummaryEvent, WatchdogConfig } from "./types.ts";
import { tick } from "./watchdog.ts";

const MINUTE = 60_000, HOUR = 60 * MINUTE;
/** 11:05 PM of a made-up day, in a zone whose hours are full hours of the epoch. */
const NIGHT = Date.UTC(2026, 0, 2, 23, 5);
const at = (hours: number, minutes = 0) => Date.UTC(2026, 0, 2, 0, 0) + hours * HOUR + minutes * MINUTE;

const loop = (calls = 320) => Array.from({ length: calls }, (_, i) => `${JSON.stringify({
	type: "assistant", sessionId: "made-up", uuid: `u${i}`, timestamp: new Date(at(20) + i * 1000).toISOString(),
	message: { role: "assistant", content: [{ type: "tool_use", id: `t${i}`, name: i % 2 ? "Write" : "Bash", input: {} }] },
})}\n`).join("");

function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "watchdog-loop-summary-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const logged: string[] = [];
	for (const name of ["log", "error"] as const) t.mock.method(console, name, (line: string) => logged.push(line));
	const project = join(root, "projects", "fixture"), codex = join(root, "codex"), store = join(root, "receipts");
	for (const dir of [project, codex]) mkdirSync(dir, { recursive: true });
	const adapter = join(root, "adapter.cjs");
	// Answers alerts and summaries as the test says, and keeps what it was sent and the state file at that time.
	writeFileSync(adapter, `#!${process.execPath}
const fs = require("node:fs");
let text = "";
if (process.argv[4] === "--status") {
	fs.appendFileSync(process.argv[3] + ".lookup", "1\\n");
	console.log(JSON.stringify({ state: "suppressed_quiet_hours", stable_event_id: process.argv[5], updated_at: 1 }));
	return;
}
process.stdin.on("data", (chunk) => text += chunk).on("end", () => {
	const event = JSON.parse(text);
	const kind = event.event_type ? "summary" : "alert";
	fs.appendFileSync(process.argv[3] + "." + kind, text + "\\n");
	if (kind === "summary") fs.copyFileSync(${JSON.stringify(join(root, "state.json"))}, process.argv[3] + ".state");
	const state = JSON.parse(fs.readFileSync(process.argv[3] + ".mode", "utf8"))[kind];
	if (state === "refused") { console.error(JSON.stringify({ state: "rejected", error: "not approved" })); process.exitCode = 2; return; }
	console.log(JSON.stringify({ state, stable_event_id: event.event_id, updated_at: Date.now() / 1000 + 5 }));
});
`, { mode: 0o700 });
	const config: WatchdogConfig = {
		claudeProjectsDir: join(root, "projects"), codexSessionsDir: codex, localAdapterPath: adapter, localReceiptStore: store,
		windowMinutes: 1e7, stallQuietSeconds: 600, maxSessionBytes: 64_000_000, statePath: join(root, "state.json"), dryRun: false,
	};
	const sent = <T>(kind: string): T[] => existsSync(`${store}.${kind}`)
		? readFileSync(`${store}.${kind}`, "utf8").trim().split("\n").map((line) => JSON.parse(line) as T) : [];
	return {
		root, config, logged, store, session: join(project, "loop.jsonl"),
		answers: (alert: string, summary: string) => writeFileSync(`${store}.mode`, JSON.stringify({ alert, summary })),
		alerts: () => sent<unknown>("alert").length,
		summaries: () => sent<SummaryEvent>("summary"),
		held: () => loadState(config.statePath).heldBack,
		run: async (...times: number[]) => { for (const time of times) await tick(config, time); },
	};
}

test("an alert of the night arrives in one summary when quiet hours end, and only once", async (t) => {
	const { session, answers, alerts, summaries, held, run, root, logged } = fixture(t);
	writeFileSync(session, loop());
	writeFileSync(join(dirname(session), "other.jsonl"), loop(330));
	answers("suppressed_quiet_hours", "suppressed_quiet_hours");
	await run(NIGHT, NIGHT + 10 * MINUTE);
	assert.equal(alerts(), 2);
	assert.equal(summaries().length, 0, "not before the next half hour");
	for (let minutes = 30; minutes < 9 * 60; minutes += 10) await run(at(23, minutes));
	const inTheNight = summaries().length;
	assert.equal(inTheNight, 17, "one offer for each half hour");
	assert.equal(held()?.alerts.length, 2);
	answers("accepted_by_os", "accepted_by_os");
	await run(at(32), at(32, 1), at(40), at(56));
	assert.equal(alerts(), 2);
	const shown = summaries().slice(inTheNight);
	assert.equal(shown.length, 1, "at 8 AM and never again");
	assert.deepEqual(shown[0]!.context, { kinds: [{ kind: "grind_loop", count: 2 }], undelivered: 0, dropped: 0 });
	assert.equal(new Set(summaries().map(({ event_id }) => event_id)).size, inTheNight + 1);
	assert.doesNotMatch(JSON.stringify(summaries()), new RegExp(`${root}|jsonl|made-up`));
	assert.equal(held(), undefined);
	assert.ok(logged.some((line) => line.includes("in the summary: ") && line.includes(session)), "the log names the sessions");
});

test("what the hourly cap holds back comes as soon as the cap allows", async (t) => {
	const { session, answers, summaries, held, run } = fixture(t);
	writeFileSync(session, loop());
	answers("suppressed_hourly_cap", "suppressed_hourly_cap");
	const noon = at(12);
	await run(noon, noon + 5 * MINUTE, noon + 10 * MINUTE, noon + 15 * MINUTE);
	assert.equal(summaries().length, 1);
	assert.equal(held()?.doubts, 0);
	answers("accepted_by_os", "accepted_by_os");
	await run(noon + 20 * MINUTE, noon + 40 * MINUTE);
	assert.equal(summaries().length, 2);
});

test("474 alerts that were settled before this change are never sent", async (t) => {
	const { session, answers, alerts, summaries, held, run, config, store } = fixture(t);
	answers("accepted_by_os", "accepted_by_os");
	const state: WatchdogState = { sessions: {} };
	for (let i = 0; i < 474; i++) {
		const path = join(dirname(session), `old-${i}.jsonl`);
		if (i % 100 === 0) writeFileSync(path, loop()); // some are still there and are read again
		state.sessions[path] = { findings: ["grind_loop@warning", "grind_loop@critical"], updatedMs: NIGHT - HOUR, processedMtimeMs: 1, pending: false };
	}
	// This one never got an answer. After a week the watchdog looks its answer up.
	const lost = join(dirname(session), "lost.jsonl"), key = "grind_loop@warning";
	state.sessions[lost] = {
		findings: [], updatedMs: NIGHT - HELD_MAX_AGE_MS - HOUR,
		pendingPayloads: { [key]: JSON.stringify({ event_id: eventIdFor(lost, key), source: "cc", level: "normal", title: "t", body: "b", intent: "needs_attention", context: { detector: "grind_loop" } }) },
	};
	writeFileSync(lost, loop());
	utimesSync(lost, 1, 1); // still there, but long out of the scan
	saveState(config.statePath, state);
	await run(NIGHT, at(24), at(32), at(32, 10), at(33), at(56));
	assert.equal(alerts(), 0);
	assert.equal(summaries().length, 0);
	assert.equal(held(), undefined);
	assert.ok(existsSync(`${store}.lookup`), "the old answer was looked up");
	assert.equal(Object.keys(loadState(config.statePath).sessions).length, 475);
});

test("an alert that failed to the end goes into the summary as undelivered, one that may have been shown does not", async (t) => {
	for (const [answer, expected] of [["failed", 1], ["unknown", 0]] as const) {
		const { session, answers, summaries, run } = fixture(t);
		writeFileSync(session, loop());
		answers(answer, "accepted_by_os");
		for (let minutes = 0; minutes < 16 * 60; minutes += 15) await run(at(9, minutes));
		assert.equal(summaries().length, expected, answer);
		if (expected) assert.deepEqual(summaries()[0]!.context, { kinds: [{ kind: "grind_loop", count: 1 }], undelivered: 1, dropped: 0 });
	}
});

test("an alert given up after its session left the scan goes into the summary too", async (t) => {
	const { session, answers, summaries, config, logged } = fixture(t);
	writeFileSync(session, loop());
	utimesSync(session, at(12) / 1000, at(12) / 1000);
	answers("no such state", "accepted_by_os");
	for (let minutes = 1; minutes < 14 * 60; minutes += 15) await tick({ ...config, windowMinutes: 30 }, at(12, minutes));
	assert.ok(logged.some((line) => line.includes("the adapter gave no usable answer")));
	assert.deepEqual(summaries().map(({ context }) => context), [{ kinds: [{ kind: "grind_loop", count: 1 }], undelivered: 1, dropped: 0 }]);
});

test("a summary with an unknown answer is offered once more and never a third time", async (t) => {
	const { session, answers, summaries, held, run, store, logged } = fixture(t);
	writeFileSync(session, loop());
	answers("suppressed_hourly_cap", "unknown");
	await run(at(12), at(12, 10));
	assert.equal(JSON.parse(readFileSync(`${store}.state`, "utf8")).heldBack.doubts, 1, "the doubt is on disk before sending");
	for (let minutes = 20; minutes < 600; minutes += 10) await run(at(12, minutes));
	assert.equal(summaries().length, 2);
	assert.equal(held(), undefined);
	assert.ok(logged.some((line) => line.includes("not offered again")));
});

test("a summary that was cut off twice while sending is given up aloud", async (t) => {
	const { session, answers, summaries, held, run, config, logged } = fixture(t);
	writeFileSync(session, loop());
	answers("suppressed_hourly_cap", "accepted_by_os");
	await run(at(12));
	const state = loadState(config.statePath);
	state.heldBack!.doubts = 2;
	saveState(config.statePath, state);
	await run(at(13));
	assert.equal(summaries().length, 0);
	assert.equal(held(), undefined);
	assert.ok(logged.some((line) => line.includes("may not have been shown and is not offered again")));
});

for (const answer of ["failed", "refused"]) {
	test(`a summary that was ${answer} stays on the list and is offered with growing pauses`, async (t) => {
		const { session, answers, summaries, held, run } = fixture(t);
		writeFileSync(session, loop());
		answers("suppressed_hourly_cap", answer);
		for (let minutes = 0; minutes <= 20 * 60; minutes += 5) await run(at(9, minutes));
		// After 10 minutes, then after 15, 30, 60, 120 and every 240 minutes.
		assert.equal(summaries().length, 9);
		assert.equal(held()?.alerts.length, 1);
		answers("accepted_by_os", "accepted_by_os");
		await run(at(34));
		assert.equal(held(), undefined);
	});
}

test("an alert leaves the list when its finding or its session is gone, but not when the folder is", async (t) => {
	const { session, answers, summaries, held, run, config } = fixture(t);
	const other = join(dirname(session), "other.jsonl");
	writeFileSync(session, loop());
	writeFileSync(other, loop());
	answers("suppressed_quiet_hours", "suppressed_quiet_hours");
	await run(NIGHT);
	assert.equal(held()?.alerts.length, 2);
	renameSync(config.claudeProjectsDir, `${config.claudeProjectsDir}.away`);
	await run(NIGHT + MINUTE);
	assert.equal(held()?.alerts.length, 2, "a missing folder proves nothing");
	renameSync(`${config.claudeProjectsDir}.away`, config.claudeProjectsDir);
	writeFileSync(session, loop(3));
	await run(NIGHT + 2 * MINUTE);
	assert.deepEqual(held()?.alerts.map(({ path }) => path), [other]);
	rmSync(other);
	await run(NIGHT + 3 * MINUTE);
	assert.equal(held(), undefined);
	answers("accepted_by_os", "accepted_by_os");
	await run(at(32));
	assert.equal(summaries().length, 0);
});

test("a dry run neither sends nor changes the list", async (t) => {
	const { session, answers, summaries, held, run, config } = fixture(t);
	writeFileSync(session, loop());
	answers("suppressed_hourly_cap", "accepted_by_os");
	await run(at(12));
	const before = held();
	await tick({ ...config, dryRun: true }, at(13));
	assert.equal(summaries().length, 0);
	assert.deepEqual(held(), before);
});

const payload = (kind: string, level = "normal") => JSON.stringify({ level, context: { detector: kind } });

test("the list is limited: the oldest leaves first, urgent ones last, and the summary counts them", () => {
	let held: HeldBack | undefined;
	held = holdAlert(held, payload("grind_loop", "urgent"), { path: "/first", key: "k" }, "hourly cap", 0);
	for (let i = 0; i < MAX_HELD_ALERTS + 4; i++) held = holdAlert(held, payload("silent_stall"), { path: `/${i}`, key: "k" }, "hourly cap", i);
	assert.equal(held.alerts.length, MAX_HELD_ALERTS);
	assert.equal(held.alerts[0]!.path, "/first");
	assert.equal(held.alerts[1]!.path, "/5");
	const { context, level } = summaryEvent(held, 0);
	assert.deepEqual(context, { kinds: [{ kind: "grind_loop", count: 1 }, { kind: "silent_stall", count: 199 }], undelivered: 0, dropped: 5 });
	assert.equal(level, "urgent");
	const later = holdAlert(held, payload("grind_loop"), { path: "/new", key: "k" }, "hourly cap", HELD_MAX_AGE_MS + 1000);
	const rest = refreshHeldBack(later, () => false, HELD_MAX_AGE_MS + 1000)!;
	assert.deepEqual(rest.alerts.map(({ path }) => path), ["/new"]);
	assert.equal(rest.dropped, 5 + 1 + 199);
});

test("the same finding is on the list once, and a clock set back does not block the summary", () => {
	const where = { path: "/a", key: "k" };
	const once = holdAlert(undefined, payload("grind_loop"), where, "hourly cap", at(12));
	const twice = holdAlert(once, payload("grind_loop"), where, "undelivered", at(12, 5));
	assert.equal(twice.alerts.length, 1);
	assert.equal(summaryIsDue(twice, at(12, 9)), false);
	assert.equal(summaryIsDue(twice, at(12, 10)), true);
	assert.equal(summaryIsDue(twice, at(2)), true);
});

test("a damaged list keeps what is readable and counts the rest", () => {
	const alert = { path: "/a", key: "k", kind: "grind_loop", urgent: true, atMs: 5, undelivered: false };
	for (const nothing of [undefined, null, 1, "x", [], {}, { alerts: {} }]) assert.equal(parseHeldBack(nothing), undefined);
	assert.deepEqual(parseHeldBack({ alerts: [alert, null, 3, { ...alert, atMs: "5" }, { ...alert, path: 1 }], dropped: -1, nextMs: "x", doubts: 1.5 }),
		{ alerts: [alert], dropped: 4, nextMs: 0, failures: 0, doubts: 0 });
});
