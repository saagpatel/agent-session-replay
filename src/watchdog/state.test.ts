import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { Finding } from "../core/detect/types.ts";
import { eventIdFor } from "./policy.ts";
import {
	canSkip,
	findingKey,
	FIRST_RETRY_PAUSE_MS,
	hasAlerted,
	loadState,
	markAlerted,
	markProcessed,
	MAX_PENDING_PAYLOAD_BYTES,
	MAX_RETAINED_PAYLOAD_BYTES,
	pendingPayloadFor,
	pendingPayloadError,
	planRetry,
	resumeRetry,
	pruneState,
	retainPendingPayload,
	retainedPayloadStats,
	retryWaits,
	saveState,
	type WatchdogState,
} from "./state.ts";

const dir = () => mkdtempSync(join(tmpdir(), "watchdog-state-"));

function finding(id: string, severity: Finding["severity"]): Finding {
	return {
		id,
		kind: "grind_loop",
		severity,
		title: "t",
		detail: "d",
		step_ids: [],
		score: 1,
	};
}

test("state round-trips through save and load", () => {
	const path = join(dir(), "nested", "state.json");
	const state = loadState(path); // missing file -> clean state
	markAlerted(state, "/s/a.jsonl", "grind_loop@warning", 1000);
	saveState(path, state);
	const back = loadState(path);
	assert.ok(hasAlerted(back, "/s/a.jsonl", "grind_loop@warning"));
	assert.ok(!hasAlerted(back, "/s/a.jsonl", "grind_loop@critical"));
	assert.ok(!hasAlerted(back, "/s/b.jsonl", "grind_loop@warning"));
});

test("a corrupt state file loads as a clean slate instead of crashing", () => {
	const path = join(dir(), "state.json");
	writeFileSync(path, "{ not json");
	assert.deepEqual(loadState(path), { sessions: {} });
	writeFileSync(path, '"a string"');
	assert.deepEqual(loadState(path), { sessions: {} });
	writeFileSync(path, '{"sessions":[]}');
	assert.deepEqual(loadState(path), { sessions: {} });
});

test("malformed nested entries are dropped while valid dedupe state survives", () => {
	const path = join(dir(), "state.json");
	writeFileSync(
		path,
		JSON.stringify({
			sessions: {
				"/valid.jsonl": {
					findings: ["grind_loop@warning"],
					updatedMs: 1000,
					processedMtimeMs: 500,
					pending: false,
					extra: "ignored for forward compatibility",
				},
				"/bad-findings.jsonl": {
					findings: "grind_loop@warning",
					updatedMs: 1000,
				},
				"/bad-time.jsonl": {
					findings: [],
					updatedMs: "yesterday",
				},
				"/bad-pending.jsonl": {
					findings: [],
					updatedMs: 1000,
					pending: "no",
				},
			},
		}),
	);

	const state = loadState(path);
	assert.deepEqual(Object.keys(state.sessions), ["/valid.jsonl"]);
	assert.deepEqual(state.sessions["/valid.jsonl"], {
		findings: ["grind_loop@warning"],
		updatedMs: 1000,
		processedMtimeMs: 500,
		pending: false,
	});
	assert.ok(hasAlerted(state, "/valid.jsonl", "grind_loop@warning"));
	assert.doesNotThrow(() =>
		markAlerted(state, "/bad-findings.jsonl", "grind_loop@warning", 2000),
	);
});

test("saveState writes valid JSON atomically (no partial tmp left behind)", () => {
	const path = join(dir(), "state.json");
	const state = loadState(path);
	markAlerted(state, "/s/a.jsonl", "k@warning", 5);
	// A legacy shared temp path must not interfere with this process's save.
	mkdirSync(path + ".tmp");
	saveState(path, state);
	assert.doesNotThrow(() => JSON.parse(readFileSync(path, "utf8")));
	assert.deepEqual(readdirSync(join(path, "..")).sort(), ["state.json", "state.json.tmp"]);
	assert.equal(existsSync(path + ".tmp"), true);
});

test("findingKey carries severity so an escalation re-alerts", () => {
	assert.notEqual(
		findingKey(finding("grind_loop", "warning")),
		findingKey(finding("grind_loop", "critical")),
	);
});

test("pruneState drops sessions untouched for over a week, keeps fresh ones", () => {
	const state = loadState(join(dir(), "none.json"));
	const now = 10 * 24 * 60 * 60 * 1000;
	markAlerted(state, "/old.jsonl", "k@warning", now - 8 * 24 * 60 * 60 * 1000);
	markAlerted(state, "/new.jsonl", "k@warning", now - 60 * 1000);
	const removed = pruneState(state, now);
	assert.equal(removed, 1);
	assert.ok(!hasAlerted(state, "/old.jsonl", "k@warning"));
	assert.ok(hasAlerted(state, "/new.jsonl", "k@warning"));
});

test("canSkip requires an identical mtime and nothing pending from last pass", () => {
	const state = loadState(join(dir(), "none.json"));
	assert.ok(!canSkip(state, "/s.jsonl", 100)); // never processed
	markProcessed(state, "/s.jsonl", 100, false, 1000);
	assert.ok(canSkip(state, "/s.jsonl", 100));
	assert.ok(!canSkip(state, "/s.jsonl", 200)); // file advanced
	markProcessed(state, "/s.jsonl", 200, true, 2000); // held/failed work pending
	assert.ok(!canSkip(state, "/s.jsonl", 200));
});

test("markProcessed reports whether the entry actually changed", () => {
	const state = loadState(join(dir(), "none.json"));
	assert.equal(markProcessed(state, "/s.jsonl", 100, false, 1000), true);
	assert.equal(markProcessed(state, "/s.jsonl", 100, false, 2000), false);
	assert.equal(markProcessed(state, "/s.jsonl", 100, true, 3000), true);
	assert.equal(markProcessed(state, "/s.jsonl", 300, true, 4000), true);
});

function payloadFor(path: string, key = "grind_loop@warning", body = "first payload"): string {
	// Whitespace is intentional: persistence must preserve the serialized bytes.
	return JSON.stringify({
		event_id: eventIdFor(path, key), source: "cc", level: "normal",
		title: "fixture", body, context: { detector: "grind_loop", score: 320 },
	}, null, " ");
}

test("retained payload bytes round-trip and acknowledgement removes them", () => {
	const path = join(dir(), "state.json");
	const session = "/s/pending.jsonl";
	const key = "grind_loop@warning";
	const payload = payloadFor(session);
	const state = loadState(path);
	assert.equal(retainPendingPayload(state, session, key, payload, 1000), true);
	saveState(path, state);
	const back = loadState(path);
	assert.deepEqual(back, state);
	assert.equal(pendingPayloadFor(back, session, key), payload);
	assert.equal(retainPendingPayload(back, session, key, payloadFor(session, key, "changed"), 2000), false);
	assert.equal(pendingPayloadFor(back, session, key), payload);
	markAlerted(back, session, key, 2000);
	assert.equal(back.sessions[session]?.pendingPayloads, undefined);
	saveState(path, back);
	assert.equal(pendingPayloadFor(loadState(path), session, key), undefined);
});

test("malformed retained payload state is rejected like other malformed session entries", () => {
	const path = join(dir(), "state.json");
	const session = "/s/pending.jsonl";
	const key = "grind_loop@warning";
	const payload = payloadFor(session);
	const valid = { findings: [], updatedMs: 1000, pending: true, pendingPayloads: { [key]: payload } };
	for (const invalid of [
		{ pendingPayloads: [] },
		{ pendingPayloads: { [key]: {} } },
		{ pendingPayloads: { [key]: "not-json" } },
		{ pendingPayloads: { [key]: "null" } },
		{ pendingPayloads: { [key]: payloadFor("/wrong-session.jsonl") } },
		{ pendingPayloads: { [key]: payloadFor(session, "grind_loop@critical") } },
		{ pendingPayloads: { [key]: JSON.stringify({ ...JSON.parse(payload), body: 12 }) } },
		{ pendingPayloads: { [key]: JSON.stringify({ ...JSON.parse(payload), context: { score: {} } }) } },
		{ pendingPayloads: { [key]: JSON.stringify({ ...JSON.parse(payload), dedupe_key: "" }) } },
		{ pendingPayloads: { [key]: JSON.stringify({ ...JSON.parse(payload), dedupe_key: 123 }) } },
		{ pendingPayloads: { [key]: JSON.stringify({ ...JSON.parse(payload), dedupe_key: "x".repeat(201) }) } },
		{ pendingPayloads: { [key]: payloadFor(session, key, "x".repeat(MAX_PENDING_PAYLOAD_BYTES)) } },
		{ findings: [key] },
	]) {
		writeFileSync(path, JSON.stringify({ sessions: {
			[session]: { ...valid, ...invalid },
			"/valid.jsonl": { findings: [key], updatedMs: 1000 },
		} }));
		assert.deepEqual(Object.keys(loadState(path).sessions), ["/valid.jsonl"]);
	}
	// A payload outlives its pending finding until acknowledged.
	writeFileSync(path, JSON.stringify({ sessions: { [session]: { ...valid, pending: false } } }));
	assert.equal(loadState(path).sessions[session]?.pendingPayloads?.[key], payload);
});

test("a completed scan keeps distinct retry plans and payloads until each attempt is acknowledged", () => {
	const path = join(dir(), "state.json");
	const state = loadState(path);
	const session = "/s/pending.jsonl";
	const warning = "grind_loop@warning";
	const critical = "grind_loop@critical";
	const first = payloadFor(session, warning);
	const second = payloadFor(session, critical, "escalation");
	assert.equal(retainPendingPayload(state, session, warning, first, 1000), true);
	const warningPlan = { attempts: 1, nextMs: 1000 + FIRST_RETRY_PAUSE_MS, unknown: false, sinceMs: 1000 };
	assert.deepEqual(planRetry(state, session, warning, "failed", 1000), warningPlan);
	assert.equal(retainPendingPayload(state, session, critical, second, 2000), true);
	const criticalPlan = { attempts: 1, nextMs: 2000 + FIRST_RETRY_PAUSE_MS, unknown: true, sinceMs: 2000 };
	assert.deepEqual(planRetry(state, session, critical, "unknown", 2000), criticalPlan);
	markProcessed(state, session, 100, false, 2000);
	saveState(path, state);
	const back = loadState(path);
	assert.equal(canSkip(back, session, 100), true);
	assert.deepEqual(back.sessions[session]?.pendingPayloads, { [warning]: first, [critical]: second });
	assert.deepEqual(back.sessions[session]?.retries, { [warning]: warningPlan, [critical]: criticalPlan });
	const between = FIRST_RETRY_PAUSE_MS + 1500;
	assert.equal(retryWaits(back, session, warning, between), false);
	assert.equal(retryWaits(back, session, critical, between), true);
	markAlerted(back, session, warning, between);
	saveState(path, back);
	const remaining = loadState(path);
	assert.deepEqual(remaining.sessions[session]?.pendingPayloads, { [critical]: second });
	assert.deepEqual(remaining.sessions[session]?.retries, { [critical]: criticalPlan });
	markAlerted(remaining, session, critical, criticalPlan.nextMs);
	saveState(path, remaining);
	const done = loadState(path).sessions[session]!;
	assert.equal(done.pendingPayloads, undefined);
	assert.equal(done.retries, undefined);
});

test("retention caps refuse new payloads without evicting an unknown attempt", () => {
	const path = join(dir(), "state.json");
	const state = loadState(path);
	const key = "grind_loop@warning";
	const body = "x".repeat(MAX_PENDING_PAYLOAD_BYTES - 512);
	let bytes = 0;
	let i = 0;
	while (true) {
		const session = `/s/${i++}.jsonl`;
		const payload = payloadFor(session, key, body);
		if (bytes + Buffer.byteLength(payload) > MAX_RETAINED_PAYLOAD_BYTES) {
			assert.equal(retainPendingPayload(state, session, key, payload, 1000), false);
			assert.equal(pendingPayloadError(state, session, key, payload), "retention cap reached");
			assert.equal(state.sessions[session], undefined);
			break;
		}
		assert.equal(retainPendingPayload(state, session, key, payload, 1000), true);
		bytes += Buffer.byteLength(payload);
	}
	assert.equal(retainPendingPayload(state, "/too-big.jsonl", key,
		payloadFor("/too-big.jsonl", key, "x".repeat(MAX_PENDING_PAYLOAD_BYTES)), 1000), false);
	assert.equal(pendingPayloadError(state, "/too-big.jsonl", key,
		payloadFor("/too-big.jsonl", key, "x".repeat(MAX_PENDING_PAYLOAD_BYTES))), "payload invalid");
	assert.deepEqual(retainedPayloadStats(state), {
		retainedPayloads: i - 1, retainedPayloadBytes: bytes,
	});
	assert.equal(pendingPayloadFor(state, "/s/0.jsonl", key), payloadFor("/s/0.jsonl", key, body));
	saveState(path, state);
	assert.deepEqual(loadState(path), state);
});

test("a retry plan round-trips, damaged plans are left out, and a clock set back does not hold an alert", () => {
	const statePath = join(dir(), "state.json");
	const key = "grind_loop@warning";
	const make = (): WatchdogState => {
		const state: WatchdogState = { sessions: {} };
		assert.equal(retainPendingPayload(state, "/s.jsonl", key, payloadFor("/s.jsonl", key), 1000), true);
		return state;
	};
	const state = make();
	assert.equal(planRetry(state, "/other.jsonl", key, "failed", 1000), undefined);
	assert.deepEqual(planRetry(state, "/s.jsonl", key, "failed", 1000),
		{ attempts: 1, nextMs: 1000 + FIRST_RETRY_PAUSE_MS, unknown: false, sinceMs: 1000 });
	saveState(statePath, state);
	assert.deepEqual(loadState(statePath), state);
	assert.equal(retryWaits(state, "/s.jsonl", key, 1000), true);
	assert.equal(retryWaits(state, "/s.jsonl", key, 1000 + FIRST_RETRY_PAUSE_MS), false);
	const fine = state.sessions["/s.jsonl"]!.retries![key]!;
	for (const retries of [[], "x", { other: fine }, { [key]: null }, { [key]: { ...fine, attempts: -1 } },
		{ [key]: { ...fine, nextMs: "soon" } }, { [key]: { ...fine, unknown: 1 } }, { [key]: { ...fine, untried: "x" } }, { [key]: { ...fine, gone: 1 } }, { [key]: { ...fine, sinceMs: "x" } }]) {
		const damaged = make();
		(damaged.sessions["/s.jsonl"] as { retries: unknown }).retries = retries;
		saveState(statePath, damaged);
		const back = loadState(statePath);
		assert.equal(back.sessions["/s.jsonl"]!.retries, undefined, JSON.stringify(retries));
		assert.deepEqual(back.sessions["/s.jsonl"]!.pendingPayloads, make().sessions["/s.jsonl"]!.pendingPayloads);
		assert.equal(planRetry(back, "/s.jsonl", key, "failed", 1000), undefined);
	}
	fine.nextMs = 1e12;
	assert.equal(retryWaits(state, "/s.jsonl", key, 1000), false);
});

test("repeated answers keep the doubt and stay counted, and a plan that starts again stands again", () => {
	const key = "grind_loop@warning";
	const state: WatchdogState = { sessions: {} };
	retainPendingPayload(state, "/s.jsonl", key, payloadFor("/s.jsonl", key), 1000);
	const repeated = planRetry(state, "/s.jsonl", key, "unknown", 1000, true)!;
	assert.deepEqual([repeated.attempts, repeated.untried, repeated.unknown], [0, 1, true]);
	const counted = planRetry(state, "/s.jsonl", key, "failed", 2000)!;
	assert.deepEqual([counted.attempts, counted.untried, counted.unknown], [1, 1, true]);
	assert.equal(resumeRetry(state, "/s.jsonl", key), false, "it was never set aside");
	counted.gone = true;
	assert.equal(resumeRetry(state, "/s.jsonl", key), true);
	assert.deepEqual([counted.attempts, counted.gone], [0, undefined]);
});

test("weekly pruning keeps a session that holds an unacknowledged payload", () => {
	const session = "/s/resumed.jsonl";
	const key = "grind_loop@warning";
	const state: WatchdogState = { sessions: {
		[session]: { findings: [], updatedMs: 0, pendingPayloads: { [key]: payloadFor(session) } },
		"/s/old.jsonl": { findings: [key], updatedMs: 0 },
	} };
	assert.equal(pruneState(state, 30 * 24 * 60 * 60 * 1000), 1);
	assert.deepEqual(Object.keys(state.sessions), [session]);
});
