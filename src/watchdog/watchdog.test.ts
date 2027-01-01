import assert from "node:assert/strict";
import fs from "node:fs";
import {
	appendFileSync,
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { detect } from "../core/detect/engine.ts";
import { parseClaudeCodeTranscript } from "../core/parsers/claude-code.ts";
import { buildEvent, eventIdFor } from "./policy.ts";
import { TickFailure } from "./progress.ts";
import { terminalStateForFailure, terminalStateForReport } from "./terminal.ts";
import {
	hasAlerted, loadState, MAX_PENDING_PAYLOAD_BYTES, MAX_RETAINED_PAYLOAD_BYTES,
	pendingPayloadFor, retainPendingPayload, retainedPayloadStats, saveState,
	STATE_MAX_AGE_MS, type WatchdogState,
} from "./state.ts";
import type { NotificationEvent, WatchdogConfig } from "./types.ts";
import { tick } from "./watchdog.ts";

function failedTerminal(error: unknown, config: WatchdogConfig) {
	return terminalStateForFailure(error, config.localAdapterPath, "2026-01-01T00:00:00Z", 1);
}

function reportTerminal(report: Awaited<ReturnType<typeof tick>>, config: WatchdogConfig) {
	return terminalStateForReport(report, config.localAdapterPath, false, "2026-01-01T00:00:00Z", 1);
}

/* ---------- fixture transcripts ---------- */

let clock = 0;
function ts(): string {
	clock += 1;
	const m = String(Math.floor(clock / 60) % 60).padStart(2, "0");
	const s = String(clock % 60).padStart(2, "0");
	return `2026-07-10T10:${m}:${s}.000Z`;
}

/** CC transcript whose assistant grinds two tools long enough to trip grind_loop. */
function ccGrindTranscript(calls: number): string {
	const lines: string[] = [];
	for (let i = 0; i < calls; i++) {
		lines.push(
			JSON.stringify({
				type: "assistant",
				sessionId: "sess-grind",
				uuid: `u${i}`,
				timestamp: ts(),
				cwd: "/fixture/bridge-db",
				message: {
					role: "assistant",
					content: [
						{
							type: "tool_use",
							id: `tu${i}`,
							name: i % 2 === 0 ? "Bash" : "Write",
							input: {},
						},
					],
				},
			}),
		);
	}
	return `${lines.join("\n")}\n`;
}

/** Codex rollout that completes without a single tool call: the silent no-op. */
function codexStallTranscript(): string {
	const evs = [
		{
			timestamp: ts(),
			type: "session_meta",
			payload: { id: "run-stall", cwd: "/w/p", cli_version: "0.142.0" },
		},
		{
			timestamp: ts(),
			type: "response_item",
			payload: {
				type: "message",
				role: "assistant",
				content: [{ type: "output_text", text: "All done, looks great!" }],
			},
		},
		{
			timestamp: ts(),
			type: "event_msg",
			payload: { type: "task_complete", last_agent_message: "done" },
		},
	];
	return `${evs.map((e) => JSON.stringify(e)).join("\n")}\n`;
}

/* ---------- harness ---------- */

interface Fixture {
	config: WatchdogConfig;
	claudeRoot: string;
	codexRoot: string;
}

function fixture(over: Partial<WatchdogConfig> = {}, failFirst = false): Fixture {
	const base = mkdtempSync(join(tmpdir(), "watchdog-tick-"));
	const claudeRoot = join(base, "projects");
	const codexRoot = join(base, "sessions");
	mkdirSync(claudeRoot, { recursive: true });
	mkdirSync(codexRoot, { recursive: true });
	const adapterPath = join(base, "local_notification_adapter.cjs");
	writeFileSync(adapterPath, `#!/usr/bin/env node
let text = "";
process.stdin.on("data", (chunk) => text += chunk).on("end", () => {
  const payload = JSON.parse(text);
  const store = process.argv[3];
  const counter = store + ".count";
  const fs = require("node:fs");
  const count = Number(fs.existsSync(counter) ? fs.readFileSync(counter, "utf8") : "0") + 1;
  fs.writeFileSync(counter, String(count));
  if (store.includes("fail-first") && count === 1) {
    console.error(JSON.stringify({state: "rejected", error: "fixture failure"}));
    process.exitCode = 2;
    return;
  }
  fs.appendFileSync(store + ".events", JSON.stringify(payload) + "\\n");
  console.log(JSON.stringify({state: "accepted_by_os", stable_event_id: payload.event_id}));
});
`, { mode: 0o700 });
	chmodSync(adapterPath, 0o700);
	return {
		claudeRoot,
		codexRoot,
		config: {
			claudeProjectsDir: claudeRoot,
			codexSessionsDir: codexRoot,
			localAdapterPath: adapterPath,
			localReceiptStore: join(base, failFirst ? "fail-first-receipts.sqlite3" : "receipts.sqlite3"),
			windowMinutes: 30,
			stallQuietSeconds: 600,
			maxSessionBytes: 64 * 1024 * 1024,
			statePath: join(base, "state.json"),
			dryRun: false,
			...over,
		},
	};
}

function postedEvents(config: WatchdogConfig): NotificationEvent[] {
	try {
		return readFileSync(config.localReceiptStore + ".events", "utf8")
			.trim().split("\n").filter(Boolean).map((line: string) => JSON.parse(line) as NotificationEvent);
	} catch {
		return [];
	}
}

function writeCcSession(claudeRoot: string, text: string): string {
	const proj = join(claudeRoot, "-Users-x-Projects-bridge-db");
	mkdirSync(proj, { recursive: true });
	const path = join(proj, "sess-grind.jsonl");
	writeFileSync(path, text);
	return path;
}

function writeCodexSession(codexRoot: string, text: string): string {
	const day = join(codexRoot, "2026", "07", "10");
	mkdirSync(day, { recursive: true });
	const path = join(day, "rollout-stall.jsonl");
	writeFileSync(path, text);
	return path;
}

/* ---------- tests ---------- */

test("expected missing discovery roots stay silent in tick and terminal state", async () => {
	const { config } = fixture();
	config.claudeProjectsDir = join(tmpdir(), `missing-claude-${Date.now()}`);
	config.codexSessionsDir = join(tmpdir(), `missing-codex-${Date.now()}`);
	const report = await tick(config, Date.now());
	assert.deepEqual(report.discoveryDiagnostics, []);
	assert.deepEqual(report.missingRoots, [config.claudeProjectsDir, config.codexSessionsDir]);
	assert.equal(reportTerminal(report, config).state, "succeeded");
});

test("a grinding CC session posts one grind_loop alert; the next tick skips the unchanged file", async () => {
	const { config, claudeRoot } = fixture();
	const path = writeCcSession(claudeRoot, ccGrindTranscript(320));

	const first = await tick(config, Date.now());
	assert.equal(first.alertsPosted, 1);
	assert.equal(first.acceptedEventIds.length, 1);
	const event = postedEvents(config)[0];
	if (!event) throw new Error("expected a posted event");
	assert.equal(event.source, "cc");
	assert.equal(event.level, "normal");
	assert.equal(event.context["detector"], "grind_loop");
	assert.equal(event.event_id, first.acceptedEventIds[0]);
	assert.equal(event.project, "bridge-db");
	assert.ok(event.title.length <= 200);

	// Unchanged mtime + nothing pending -> the session is not even re-parsed.
	const second = await tick(config, Date.now());
	assert.equal(second.alertsPosted, 0);
	assert.deepEqual(second.acceptedEventIds, []);
	assert.equal(second.skippedUnchanged, 1);
	assert.equal(second.scannedSessions, 0);
	assert.equal(postedEvents(config).length, 1);

	// A new write re-opens the session, and dedupe (not skip) suppresses the
	// already-alerted finding.
	appendFileSync(path, ccGrindTranscript(2));
	const third = await tick(config, Date.now());
	assert.equal(third.scannedSessions, 1);
	assert.equal(third.alertsPosted, 0);
	assert.ok(third.alertsDeduped >= 1);
	assert.equal(postedEvents(config).length, 1);
});

test("concurrent ticks sharing state serialize so a later session cannot be overwritten", async (t) => {
	const { config, claudeRoot } = fixture();
	cleanupFixture(t, config);
	const firstPath = writeCcSession(claudeRoot, ccGrindTranscript(320));
	const countPath = config.localReceiptStore + ".count";
	const gatePath = (attempt: number) => config.localReceiptStore + `.gate${attempt}`;
	writeFileSync(config.localAdapterPath, `#!/usr/bin/env node
const fs = require("node:fs");
let text = "";
process.stdin.on("data", chunk => text += chunk).on("end", () => {
	const event = JSON.parse(text), store = process.argv[3], countFile = store + ".count";
	const count = Number(fs.existsSync(countFile) ? fs.readFileSync(countFile, "utf8") : "0") + 1;
	fs.writeFileSync(countFile, String(count));
	const timer = setInterval(() => {
		if (!fs.existsSync(store + ".gate" + count)) return;
		clearInterval(timer);
		fs.appendFileSync(store + ".events", JSON.stringify(event) + "\\n");
		console.log(JSON.stringify({ state: "accepted_by_os", stable_event_id: event.event_id }));
	}, 5);
});
`, { mode: 0o700 });
	chmodSync(config.localAdapterPath, 0o700);

	const waitUntil = async (condition: () => boolean) => {
		const deadline = Date.now() + 5000;
		while (!condition()) {
			if (Date.now() >= deadline) throw new Error("timed out waiting for synthetic adapter");
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
	};
	const first = tick(config, Date.now());
	await waitUntil(() => existsSync(countPath) && readFileSync(countPath, "utf8") === "1");
	const secondProject = join(claudeRoot, "-Users-x-Projects-second");
	mkdirSync(secondProject, { recursive: true });
	const secondPath = join(secondProject, "sess-second.jsonl");
	writeFileSync(secondPath, ccGrindTranscript(320));
	const second = tick(config, Date.now());
	await new Promise((resolve) => setTimeout(resolve, 75));
	assert.equal(readFileSync(countPath, "utf8"), "1", "second adapter attempt waits for first tick");

	writeFileSync(gatePath(1), "");
	const firstReport = await first;
	await waitUntil(() => readFileSync(countPath, "utf8") === "2");
	writeFileSync(gatePath(2), "");
	const secondReport = await second;

	assert.equal(firstReport.alertsPosted, 1);
	assert.equal(secondReport.alertsPosted, 1);
	assert.ok(loadState(config.statePath).sessions[firstPath]);
	assert.ok(loadState(config.statePath).sessions[secondPath]);
	assert.equal(postedEvents(config).length, 2);
});

test("incomplete_run on a live session is suppressed entirely", async () => {
	const { config, claudeRoot } = fixture();
	// Small clean session: parses fine, live (just written), no clean end_turn.
	writeCcSession(claudeRoot, ccGrindTranscript(5));
	const report = await tick(config, Date.now());
	assert.equal(report.alertsPosted, 0);
	assert.equal(postedEvents(config).length, 0);
});

test("non-approved findings remain detected and counted without adapter attempts", async () => {
	const { config, claudeRoot } = fixture();
	const lines = ccGrindTranscript(5).trim().split("\n");
	const results = Array.from({ length: 5 }, (_, i) => JSON.stringify({
		type: "user",
		uuid: `result-${i}`,
		timestamp: ts(),
		message: { content: [{
			type: "tool_result",
			tool_use_id: `tu${i}`,
			is_error: true,
			content: "Blocked (bash-egress): fixture destination denied",
		}] },
	}));
	const transcript = [...lines, ...results].join("\n") + "\n";
	const findings = detect(parseClaudeCodeTranscript(transcript));
	assert.ok(findings.some((finding) => finding.kind === "guard_trip_cluster"));
	writeCcSession(claudeRoot, transcript);
	const report = await tick(config, Date.now());
	assert.equal(report.findings, findings.length);
	assert.equal(report.alertsPosted, 0);
	assert.equal(report.postFailures, 0);
	assert.equal(postedEvents(config).length, 0);
	const repeat = await tick(config, Date.now());
	assert.equal(repeat.skippedUnchanged, 1);
});

test("a settled codex no-op run posts a silent_stall; a fresh one is held", async () => {
	const fresh = fixture();
	writeCodexSession(fresh.codexRoot, codexStallTranscript());

	// Fresh: written moments ago -> held, not posted.
	const held = await tick(fresh.config, Date.now());
	assert.equal(held.alertsPosted, 0);
	assert.ok(held.alertsHeld >= 1);

	// Settled: pretend 11 minutes elapsed with no further writes.
	const settled = await tick(fresh.config, Date.now() + 11 * 60 * 1000);
	assert.equal(settled.alertsPosted, 1);
	assert.equal(settled.acceptedEventIds.length, 1);
	const event = postedEvents(fresh.config)[0];
	if (!event) throw new Error("expected a posted event");
	assert.equal(event.source, "codex");
	assert.equal(event.context["detector"], "silent_stall");
});

test("a failed adapter result is retried on the next tick (nothing marked alerted)", async () => {
	const { config, claudeRoot } = fixture({}, true);
	writeCcSession(claudeRoot, ccGrindTranscript(320));

	const first = await tick(config, Date.now());
	assert.equal(first.postFailures, 1);
	assert.equal(first.alertsPosted, 0);

	const second = await tick(config, Date.now());
	assert.equal(second.alertsPosted, 1);
	assert.equal(second.acceptedEventIds.length, 1);
	assert.equal(postedEvents(config).length, 1);
});

/** Store the attempt before losing the first receipt; enforce notifier hash equality. */
function loseFirstReceipt(t: TestContext, config: WatchdogConfig, failAcknowledgementWrite = false): void {
	t.after(() => rmSync(join(config.statePath, ".."), { recursive: true, force: true }));
	writeFileSync(config.localAdapterPath, `#!/usr/bin/env node
const fs = require("node:fs");
const crypto = require("node:crypto");
let text = "";
process.stdin.on("data", chunk => text += chunk).on("end", () => {
  const event = JSON.parse(text);
  const store = process.argv[3];
  const statePath = ${JSON.stringify(config.statePath)};
  const saved = JSON.parse(fs.readFileSync(statePath, "utf8"));
  const retained = saved.sessions[event.context.transcript_path].pendingPayloads;
  // Pre-send durability is part of the contract, including a daemon restart.
  if (!Object.values(retained).includes(text)) throw new Error("payload not saved before send");
  fs.appendFileSync(store + ".attempts", JSON.stringify(text) + "\\n");
  const hash = crypto.createHash("sha256").update(text).digest("hex");
  if (!fs.existsSync(store)) {
    fs.writeFileSync(store, JSON.stringify({event_id: event.event_id, payload_hash: hash}));
    // The adapter stored the event, but the watchdog cannot acknowledge it.
    if (${failAcknowledgementWrite}) {
      console.log(JSON.stringify({state: "accepted_by_os", stable_event_id: event.event_id}));
    } else {
      console.log("lost receipt");
    }
    return;
  }
  const prior = JSON.parse(fs.readFileSync(store, "utf8"));
  if (prior.event_id !== event.event_id || prior.payload_hash !== hash) {
    console.error(JSON.stringify({state: "rejected", error: "conflicts with prior attempt"}));
    process.exitCode = 2;
    return;
  }
  console.log(JSON.stringify({state: "deduped", stable_event_id: event.event_id}));
});
`);
}

function attemptedPayloads(config: WatchdogConfig): string[] {
	return readFileSync(config.localReceiptStore + ".attempts", "utf8")
		.trim().split("\n").map(line => JSON.parse(line) as string);
}

test("lost adapter receipt replays identical JSON bytes after transcript growth and drops acknowledged payload", async (t) => {
	const { config, claudeRoot } = fixture();
	loseFirstReceipt(t, config);
	const path = writeCcSession(claudeRoot, ccGrindTranscript(320));
	const key = "grind_loop@warning";
	const first = await tick(config, Date.now());
	assert.equal(first.postFailures, 1);
	assert.equal(first.alertsPosted, 0);
	const original = attemptedPayloads(config)[0]!;
	assert.equal(pendingPayloadFor(loadState(config.statePath), path, key), original);

	appendFileSync(path, ccGrindTranscript(2));
	const trace = parseClaudeCodeTranscript(readFileSync(path, "utf8"));
	const finding = detect(trace).find(f => f.kind === "grind_loop")!;
	const rebuilt = buildEvent(finding, {
		harness: "claude-code", path, subagentPaths: [], mtimeMs: 0, sizeBytes: 0,
	}, trace.run.workspace?.cwd);
	assert.notEqual(rebuilt.event_id, JSON.parse(original).event_id, "changed content gets its own ID");
	assert.notEqual(JSON.stringify(rebuilt), original, "fixture must change the live payload");

	const second = await tick(config, Date.now());
	assert.equal(second.alertsPosted, 1);
	assert.equal(second.postFailures, 0);
	assert.deepEqual(attemptedPayloads(config), [original, original]);
	assert.deepEqual(second.acceptedEventIds, [JSON.parse(original).event_id]);
	assert.equal(loadState(config.statePath).sessions[path]?.pendingPayloads, undefined);
	assert.equal((await tick(config, Date.now())).skippedUnchanged, 1);
});

test("a finding that disappears and returns replays its original payload", async (t) => {
	const { config, claudeRoot } = fixture();
	loseFirstReceipt(t, config);
	const path = writeCcSession(claudeRoot, ccGrindTranscript(320));
	assert.equal((await tick(config, Date.now())).postFailures, 1);
	const original = attemptedPayloads(config)[0]!;
	writeFileSync(path, ccGrindTranscript(5));
	const resolved = await tick(config, Date.now());
	assert.equal(resolved.alertsPosted, 0);
	assert.equal(resolved.postFailures, 0);
	assert.equal(attemptedPayloads(config).length, 1);
	assert.equal(pendingPayloadFor(loadState(config.statePath), path, "grind_loop@warning"), original,
		"an unacknowledged payload survives its finding disappearing");
	writeFileSync(path, ccGrindTranscript(322));
	const returned = await tick(config, Date.now());
	assert.equal(returned.alertsPosted, 1);
	assert.equal(returned.postFailures, 0);
	assert.deepEqual(attemptedPayloads(config), [original, original]);
	assert.equal(loadState(config.statePath).sessions[path]?.pendingPayloads, undefined);
});

test("failed acknowledgement state write leaves the pre-send payload durable for retry", async (t) => {
	const { config, claudeRoot } = fixture();
	loseFirstReceipt(t, config, true);
	const path = writeCcSession(claudeRoot, ccGrindTranscript(320));
	const nativeOpen = fs.openSync;
	let failedAcknowledgement = false;
	t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
		// Fail staging only after the adapter has recorded the first attempt.
		if (!failedAcknowledgement && typeof args[0] === "string" &&
			args[0].startsWith(config.statePath + ".") && args[1] === "wx" &&
			existsSync(config.localReceiptStore + ".attempts")) {
			failedAcknowledgement = true;
			throw Object.assign(new Error("synthetic acknowledgement staging failure"), { code: "EACCES" });
		}
		return nativeOpen(...args);
	});
	syncBuiltinESMExports();
	t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
	await assert.rejects(tick(config, Date.now()));
	assert.equal(failedAcknowledgement, true);
	const original = attemptedPayloads(config)[0]!;
	assert.equal(pendingPayloadFor(loadState(config.statePath), path, "grind_loop@warning"), original);
	t.mock.restoreAll();
	syncBuiltinESMExports();
	appendFileSync(path, ccGrindTranscript(2));
	const retry = await tick(config, Date.now());
	assert.equal(retry.alertsPosted, 1);
	assert.equal(retry.postFailures, 0);
	assert.deepEqual(attemptedPayloads(config), [original, original]);
	assert.equal(loadState(config.statePath).sessions[path]?.pendingPayloads, undefined);
});

test("a budget alert retries its retained payload when the configured ceiling changes", async (t) => {
	const { config, claudeRoot } = fixture({ maxSessionBytes: 32 });
	loseFirstReceipt(t, config);
	const path = writeCcSession(claudeRoot, JSON.stringify({ body: "x".repeat(128) }));
	assert.equal((await tick(config, Date.now())).postFailures, 1);
	const original = attemptedPayloads(config)[0]!;
	const retry = await tick({ ...config, maxSessionBytes: 48 }, Date.now());
	assert.equal(retry.alertsPosted, 1);
	assert.equal(retry.postFailures, 0);
	assert.deepEqual(attemptedPayloads(config), [original, original]);
	assert.equal(loadState(config.statePath).sessions[path]?.pendingPayloads, undefined);
	assert.equal((await tick(config, Date.now())).skippedOversize, 1);
});

test("a failed pre-send state write never invokes the adapter", async (t) => {
	const { config, claudeRoot } = fixture();
	t.after(() => rmSync(join(config.statePath, ".."), { recursive: true, force: true }));
	writeCcSession(claudeRoot, ccGrindTranscript(320));
	// A directory at the state path makes the atomic rename fail deterministically.
	mkdirSync(config.statePath);
	await assert.rejects(tick(config, Date.now()));
	assert.deepEqual(postedEvents(config), []);
	assert.equal(existsSync(config.localReceiptStore + ".count"), false);
});

test("dry-run logs and dedupes but never invokes the adapter", async () => {
	const { config, claudeRoot } = fixture({
		dryRun: true,
	});
	writeCcSession(claudeRoot, ccGrindTranscript(320));

	const report = await tick(config, Date.now());
	assert.equal(report.alertsPosted, 1);
	assert.deepEqual(report.acceptedEventIds, []);
	assert.equal(report.postFailures, 0);
	assert.equal(postedEvents(config).length, 0);
});

test("dry-run leaves a live unacknowledged payload untouched", async (t) => {
	const { config, claudeRoot } = fixture();
	loseFirstReceipt(t, config);
	const path = writeCcSession(claudeRoot, ccGrindTranscript(320));
	assert.equal((await tick(config, Date.now())).postFailures, 1);
	const original = attemptedPayloads(config)[0]!;
	appendFileSync(path, ccGrindTranscript(2));
	const dry = await tick({ ...config, dryRun: true }, Date.now());
	assert.equal(dry.alertsPosted, 0);
	assert.equal(pendingPayloadFor(loadState(config.statePath), path, "grind_loop@warning"), original);
	const live = await tick(config, Date.now());
	assert.equal(live.alertsPosted, 1);
	assert.deepEqual(attemptedPayloads(config), [original, original]);
});

test("oversize transcripts scan a bounded recent JSONL window", async () => {
	const transcript = ccGrindTranscript(800);
	const { config, claudeRoot } = fixture({
		maxSessionBytes: Math.floor(Buffer.byteLength(transcript) / 2),
	});
	writeCcSession(claudeRoot, transcript);
	const report = await tick(config, Date.now());
	assert.equal(report.skippedOversize, 0);
	assert.equal(report.scannedSessions, 1);
	assert.equal(report.windowedSessions, 1);
	assert.equal(report.alertsPosted, 1);
	assert.equal(report.acceptedEventIds.length, 1);
	assert.equal(postedEvents(config)[0]?.context["detector"], "grind_loop");
	const repeat = await tick(config, Date.now());
	assert.equal(repeat.alertsPosted, 0);
	assert.equal(repeat.skippedUnchanged, 1);
});

test("a giant JSONL event with no bounded line boundary still fails closed", async () => {
	const { config, claudeRoot } = fixture({ maxSessionBytes: 32 });
	writeCcSession(claudeRoot, JSON.stringify({ body: "x".repeat(128) }));
	const report = await tick(config, Date.now());
	assert.equal(report.skippedOversize, 1);
	assert.equal(report.windowedSessions, 0);
	assert.equal(report.alertsPosted, 1);
	assert.equal(report.acceptedEventIds.length, 1);
	assert.equal(postedEvents(config)[0]?.level, "urgent");
	assert.equal(postedEvents(config)[0]?.context["detector"], "transcript_budget_exceeded");
	assert.equal(postedEvents(config)[0]?.event_id, report.acceptedEventIds[0]);
});

function cleanupFixture(t: TestContext, config: WatchdogConfig): void {
	t.after(() => rmSync(join(config.statePath, ".."), { recursive: true, force: true }));
}

/** A bounded protocol fixture; status never reads or binds a new event. */
function outcomeAdapter(
	config: WatchdogConfig, postState = "delivered",
	statuses: Record<string, string> = {}, defaultStatus = "not_found",
): void {
	writeFileSync(config.localAdapterPath, `#!/usr/bin/env node
const fs = require("node:fs");
const store = process.argv[3];
if (process.argv[4] === "--status") {
  const id = process.argv[5];
  fs.appendFileSync(store + ".queries", id + "\\n");
  const state = ${JSON.stringify(statuses)}[id] ?? ${JSON.stringify(defaultStatus)};
  if (state === "lookup_failed") {
    console.error(JSON.stringify({state: "rejected", error: "stable event id was reused with a changed payload"}));
    process.exitCode = 2;
  } else if (state === "invalid") {
    console.log("not a receipt");
  } else {
    console.log(JSON.stringify({state: state === "wrong_id" ? "not_found" : state,
      stable_event_id: state === "wrong_id" ? "wrong-id" : id}));
  }
} else {
  let text = "";
  process.stdin.on("data", chunk => text += chunk).on("end", () => {
    const event = JSON.parse(text);
    fs.appendFileSync(store + ".attempts", JSON.stringify(text) + "\\n");
    if (${JSON.stringify(postState)} === "changed_payload") {
      console.error(JSON.stringify({state: "rejected", error: "stable event id was reused with a changed payload"}));
      process.exitCode = 2;
    } else {
      console.log(JSON.stringify({state: ${JSON.stringify(postState)}, stable_event_id: event.event_id}));
    }
  });
}
`);
}

function retainedEvent(path: string, key = "grind_loop@warning", body = "original"): string {
	return JSON.stringify({
		event_id: eventIdFor(path, key), source: "cc", level: "normal",
		title: "fixture", body, intent: "needs_attention",
		context: { detector: key.split("@")[0], transcript_path: path },
	});
}

for (const oversize of [false, true]) {
	for (const state of ["abandoned_no_retry", "changed_payload"]) {
		test(`${oversize ? "budget" : "finding"} alert releases terminal ${state} payload and never retries`, async (t) => {
			const { config, claudeRoot } = fixture(oversize ? { maxSessionBytes: 32 } : {});
			cleanupFixture(t, config);
			const errors = t.mock.method(console, "error", () => {});
			outcomeAdapter(config, state);
			const path = writeCcSession(claudeRoot, oversize
				? JSON.stringify({ body: "x".repeat(128) }) : ccGrindTranscript(320));
			const key = oversize ? "transcript_budget_exceeded@critical" : "grind_loop@warning";
			const first = await tick(config, Date.now());
			assert.equal(first.terminalFailures, 1);
			assert.equal(first.postFailures, 0);
			assert.equal(first.alertsPosted, 0);
			assert.equal(first.retainedPayloads, 0);
			assert.equal(first.retainedPayloadBytes, 0);
			assert.ok(hasAlerted(loadState(config.statePath), path, key));
			assert.equal(pendingPayloadFor(loadState(config.statePath), path, key), undefined);
			assert.match(String(errors.mock.calls[0]?.arguments[0]), /TERMINAL.*state=/);
			appendFileSync(path, oversize ? " " : ccGrindTranscript(2));
			assert.equal((await tick(config, Date.now())).terminalFailures, 0);
			assert.equal(attemptedPayloads(config).length, 1);
		});
	}
}

const MINUTE = 60_000;
/** Offers of single alerts, without the summary; the stand-in adapter writes one line for each. */
function singleAlerts(config: WatchdogConfig): string[] {
	if (!existsSync(config.localReceiptStore + ".attempts")) return [];
	return attemptedPayloads(config).filter(payload => !payload.includes("agent_watchdog.summary"));
}
function offers(config: WatchdogConfig): number {
	return singleAlerts(config).length;
}
/** Ticks at the given minutes after `start` and says how many offers had been made after each. */
async function offersAt(config: WatchdogConfig, start: number, minutes: number[]): Promise<number[]> {
	const counts: number[] = [];
	for (const minute of minutes) {
		await tick(config, start + minute * MINUTE);
		counts.push(offers(config));
	}
	return counts;
}

for (const oversize of [false, true]) {
	const setUp = (t: TestContext, over: Partial<WatchdogConfig> = {}) => {
		const { config, claudeRoot } = fixture({ windowMinutes: 1e6, ...(oversize ? { maxSessionBytes: 32 } : {}), ...over });
		cleanupFixture(t, config);
		const errors = t.mock.method(console, "error", () => {});
		const path = writeCcSession(claudeRoot, oversize
			? JSON.stringify({ body: "x".repeat(128) }) : ccGrindTranscript(320));
		const key = oversize ? "transcript_budget_exceeded@critical" : "grind_loop@warning";
		const said = () => errors.mock.calls.map(call => String(call.arguments[0])).join("\n");
		return { config, path, key, said };
	};
	const kind = oversize ? "budget" : "finding";

	test(`${kind} alert that was not shown is offered again with growing pauses, then given up aloud`, async (t) => {
		const { config, path, key, said } = setUp(t);
		outcomeAdapter(config, "failed");
		const start = Date.now();
		const first = await tick(config, start);
		assert.deepEqual([first.postFailures, first.terminalFailures, first.retainedPayloads], [1, 0, 1]);
		assert.equal(reportTerminal(first, config).state, "partial");
		assert.match(said(), /was not shown; next offer in 15 min \(1 of at most 5\)/);
		const waiting = await tick(config, start + MINUTE);
		assert.deepEqual([waiting.alertsHeld, waiting.postFailures, waiting.retainedPayloads], [1, 0, 1]);
		// Pauses of 15, 30, 60, 120 and 240 minutes, each checked just before and at its end.
		assert.deepEqual(await offersAt(config, start, [14, 15, 44, 45, 104, 105, 224, 225]), [1, 2, 2, 3, 3, 4, 4, 5]);
		assert.equal(hasAlerted(loadState(config.statePath), path, key), false);
		const before = await tick(config, start + 464 * MINUTE);
		assert.equal(before.terminalFailures, 0);
		const last = await tick(config, start + 465 * MINUTE);
		assert.deepEqual([last.terminalFailures, last.retainedPayloads, offers(config)], [1, 0, 6]);
		assert.match(said(), /TERMINAL.*state=failed/);
		assert.ok(hasAlerted(loadState(config.statePath), path, key));
		assert.equal(loadState(config.statePath).sessions[path]?.retries, undefined);
		assert.deepEqual(await offersAt(config, start, [2000]), [6]);
		assert.equal(new Set(singleAlerts(config)).size, 1, "always the same event, so the adapter can tell");
	});

	test(`${kind} alert is shown once when notifications work again`, async (t) => {
		const { config, path } = setUp(t);
		outcomeAdapter(config, "failed");
		const start = Date.now();
		await tick(config, start);
		outcomeAdapter(config, "accepted_by_os");
		assert.deepEqual(await offersAt(config, start, [14]), [1]);
		assert.equal((await tick(config, start + 15 * MINUTE)).alertsPosted, 1);
		assert.equal(loadState(config.statePath).sessions[path]?.retries, undefined);
		assert.deepEqual(await offersAt(config, start, [16, 100, 1000]), [2, 2, 2]);
	});

	test(`${kind} alert with an unknown delivery is offered once more and never a third time`, async (t) => {
		const { config, path, key, said } = setUp(t);
		outcomeAdapter(config, "unknown");
		const start = Date.now();
		assert.equal((await tick(config, start)).postFailures, 1);
		assert.match(said(), /may not have been shown; next offer in 15 min/);
		assert.deepEqual(await offersAt(config, start, [14]), [1]);
		assert.equal((await tick(config, start + 15 * MINUTE)).terminalFailures, 1);
		assert.match(said(), /TERMINAL.*state=unknown/);
		assert.ok(hasAlerted(loadState(config.statePath), path, key));
		assert.deepEqual(await offersAt(config, start, [1000]), [2]);
	});
}

test("an unknown delivery stays in doubt when the next answer is failed", async (t) => {
	const { config, claudeRoot } = fixture({ windowMinutes: 1e6 });
	cleanupFixture(t, config);
	t.mock.method(console, "error", () => {});
	writeCcSession(claudeRoot, ccGrindTranscript(320));
	const start = Date.now();
	outcomeAdapter(config, "unknown");
	await tick(config, start);
	outcomeAdapter(config, "failed");
	await tick(config, start + 15 * MINUTE);
	outcomeAdapter(config, "unknown");
	assert.equal((await tick(config, start + 45 * MINUTE)).terminalFailures, 1);
	assert.equal(offers(config), 3);
});

test("a due alert of a session that left the scan is still offered, and only once it is due", async (t) => {
	const { config, claudeRoot } = fixture();
	cleanupFixture(t, config);
	t.mock.method(console, "error", () => {});
	const path = writeCcSession(claudeRoot, ccGrindTranscript(320));
	const start = Date.now();
	outcomeAdapter(config, "failed");
	assert.deepEqual(await offersAt(config, start, [0, 15]), [1, 2]);
	const away = await tick(config, start + 44 * MINUTE);
	assert.deepEqual([away.scannedSessions, offers(config)], [0, 2]);
	assert.equal((await tick({ ...config, dryRun: true }, start + 45 * MINUTE)).alertsPosted, 0);
	assert.equal(offers(config), 2);
	const failed = await tick(config, start + 45 * MINUTE);
	assert.deepEqual([failed.postFailures, offers(config)], [1, 3]);
	outcomeAdapter(config, "accepted_by_os");
	assert.equal((await tick(config, start + 105 * MINUTE)).alertsPosted, 1);
	assert.ok(hasAlerted(loadState(config.statePath), path, "grind_loop@warning"));
	assert.deepEqual(await offersAt(config, start, [1000]), [4]);
});

test("a broken adapter does not get an alert outside the scan on every tick", async (t) => {
	const { config, claudeRoot } = fixture();
	cleanupFixture(t, config);
	t.mock.method(console, "error", () => {});
	const path = writeCcSession(claudeRoot, ccGrindTranscript(320));
	const start = Date.now();
	outcomeAdapter(config, "failed");
	assert.deepEqual(await offersAt(config, start, [0, 15]), [1, 2]);
	outcomeAdapter(config, "no such state");
	assert.deepEqual(await offersAt(config, start, [45, 46, 104, 105, 225, 465, 466, 2000]), [3, 3, 3, 4, 5, 6, 6, 6]);
	const entry = loadState(config.statePath).sessions[path]!;
	assert.equal(entry.retries, undefined);
	assert.equal(Object.keys(entry.pendingPayloads!).length, 1, "nobody said it was shown or not, so it stays");
});

/** What the version before retries leaves behind: it reads every other field and writes no plan. */
function asWrittenByOlderVersion(config: WatchdogConfig): void {
	const saved = JSON.parse(readFileSync(config.statePath, "utf8")) as { sessions: Record<string, { retries?: unknown }> };
	for (const entry of Object.values(saved.sessions)) delete entry.retries;
	writeFileSync(config.statePath, JSON.stringify(saved));
}

test("hundreds of alerts settled by an older version are never offered, also after going back and forward", async (t) => {
	const { config, claudeRoot } = fixture({ windowMinutes: 1e6 });
	cleanupFixture(t, config);
	t.mock.method(console, "error", () => {});
	const start = Date.now();
	const day = 24 * 60 * MINUTE;
	const text = ccGrindTranscript(320);
	const project = join(claudeRoot, "old");
	mkdirSync(project);
	const sessions: Record<string, unknown> = {};
	for (let i = 0; i < 300; i++) {
		const path = join(project, `s${i}.jsonl`);
		// A few still show their finding and are read again; the others are long gone.
		if (i < 6) writeFileSync(path, text);
		sessions[path] = { findings: ["grind_loop@warning", "silent_stall@critical"], updatedMs: start - (i % 60) * day, pending: i % 2 === 0 };
	}
	writeFileSync(config.statePath, JSON.stringify({ sessions }));
	outcomeAdapter(config, "failed", {}, "failed");
	for (const minute of [0, 1, 15, 45, 500]) await tick(config, start + minute * MINUTE);
	asWrittenByOlderVersion(config);
	for (const minute of [501, 516, 1000, 2000]) await tick(config, start + minute * MINUTE);
	assert.equal(offers(config), 0);
	assert.equal(existsSync(config.localReceiptStore + ".queries"), false, "nothing is even asked");
});

test("an alert first offered by an older version gets no retries", async (t) => {
	for (const answer of ["failed", "unknown"]) {
		const { config, claudeRoot } = fixture();
		cleanupFixture(t, config);
		t.mock.method(console, "error", () => {});
		const path = writeCcSession(claudeRoot, ccGrindTranscript(320));
		const start = Date.now();
		outcomeAdapter(config, answer);
		await tick(config, start);
		asWrittenByOlderVersion(config);
		// Outside the scan it stays where it is. Inside, an open alert is settled with one offer, as before.
		assert.deepEqual(await offersAt(config, start, [100, 1000]), [1, 1]);
		assert.equal((await tick(config, start + MINUTE)).terminalFailures, 1);
		assert.ok(hasAlerted(loadState(config.statePath), path, "grind_loop@warning"));
		assert.deepEqual(await offersAt(config, start, [20, 1000]), [2, 2]);
	}
});

/** Runs `during` while nobody can list `folder`. The clean-up after the test needs it readable again. */
async function whileUnlistable<T>(folder: string, during: () => Promise<T>): Promise<T> {
	mkdirSync(folder, { recursive: true });
	chmodSync(folder, 0o000);
	try {
		return await during();
	} finally {
		chmodSync(folder, 0o755);
	}
}

/** A loop whose last call was at `endMs`. */
function grindUntil(calls: number, endMs: number): string {
	let left = calls;
	return ccGrindTranscript(calls).replace(/"timestamp":"[^"]*"/g, () => `"timestamp":"${new Date(endMs - --left * 1000).toISOString()}"`);
}

/** One alert whose first offer was answered with `answer`, for a session that ends 30 minutes after `start`. */
async function undeliveredAlert(t: TestContext, answer = "failed", over: Partial<WatchdogConfig> = {}) {
	const { config, claudeRoot } = fixture(over);
	cleanupFixture(t, config);
	const errors = t.mock.method(console, "error", () => {});
	const path = writeCcSession(claudeRoot, ccGrindTranscript(320));
	const start = Date.now();
	const write = (file: string, text: string, minute: number) => {
		writeFileSync(file, text);
		const at = (start + minute * MINUTE) / 1000;
		fs.utimesSync(file, at, at);
	};
	write(path, readFileSync(path, "utf8"), 0);
	outcomeAdapter(config, answer);
	await tick(config, start);
	assert.equal(offers(config), 1);
	const plan = () => loadState(config.statePath).sessions[path]?.retries?.["grind_loop@warning"];
	const said = () => errors.mock.calls.map(call => String(call.arguments[0])).join("\n");
	return { config, path, start, write, plan, said };
}

for (const answer of ["failed", "unknown"]) {
	test(`a finding that is gone ends the offers after ${answer}, also outside the scan`, async (t) => {
		const { config, path, start, write, plan, said } = await undeliveredAlert(t, answer);
		write(path, ccGrindTranscript(2), 1);
		await tick(config, start + 2 * MINUTE);
		assert.equal(plan()!.gone, true);
		assert.match(said(), /not offered again: the session no longer shows it/);
		assert.notEqual(pendingPayloadFor(loadState(config.statePath), path, "grind_loop@warning"), undefined, "a late receipt can still be matched");
		assert.deepEqual(await offersAt(config, start, [20, 60, 500]), [1, 1, 1]);
		assert.equal(said().match(/not offered again/g)?.length, 1, "said once, not in every round");
	});
}

test("a finding that comes back is offered again as the same event, after the running pause", async (t) => {
	const { config, path, start, write, plan } = await undeliveredAlert(t);
	write(path, ccGrindTranscript(2), 1);
	await tick(config, start + 2 * MINUTE);
	write(path, ccGrindTranscript(320), 3);
	assert.deepEqual(await offersAt(config, start, [4, 14, 15]), [1, 1, 2]);
	assert.equal(plan()!.attempts, 1, "a new plan");
	assert.equal(new Set(attemptedPayloads(config)).size, 1);
});

test("one unknown answer still counts when the finding comes back", async (t) => {
	const { config, path, start, write } = await undeliveredAlert(t, "unknown");
	write(path, ccGrindTranscript(2), 1);
	await tick(config, start + 2 * MINUTE);
	write(path, ccGrindTranscript(320), 3);
	assert.equal((await tick(config, start + 15 * MINUTE)).terminalFailures, 1);
	assert.deepEqual(await offersAt(config, start, [1000]), [2]);
});

test("a reading that failed, saw only a part or left out sidechains ends no offers", async (t) => {
	const first = await undeliveredAlert(t);
	first.write(first.path, ccGrindTranscript(2), 1);
	await tick({ ...first.config, maxSessionBytes: 1 }, first.start + 2 * MINUTE);
	assert.equal(first.plan()!.gone, undefined, "failed");
	const lines = ccGrindTranscript(320).split("\n").slice(0, 320);
	first.write(first.path, `${lines.join("\n")}\n`, 3);
	await tick({ ...first.config, maxSessionBytes: 2000 }, first.start + 4 * MINUTE);
	assert.equal(first.plan()!.gone, undefined, "only the end was read");

	const second = await undeliveredAlert(t);
	const helpers = join(second.path.slice(0, -6), "subagents");
	mkdirSync(helpers, { recursive: true });
	second.write(join(helpers, "agent-a.jsonl"), ccGrindTranscript(2), -60);
	second.write(second.path, ccGrindTranscript(2), 1);
	await tick(second.config, second.start + 2 * MINUTE);
	assert.equal(second.plan()!.gone, undefined, "an older sidechain was left out");
	assert.deepEqual(await offersAt(second.config, second.start, [60]), [1], "the check outside the scan reads it too");
	assert.equal(second.plan()!.gone, true);

	const third = await undeliveredAlert(t);
	third.write(third.path, ccGrindTranscript(2), 1);
	await whileUnlistable(join(third.path.slice(0, -6), "subagents"), () => tick(third.config, third.start + 2 * MINUTE));
	assert.equal(third.plan()!.gone, undefined, "the sidechains could not be listed");
	await tick(third.config, third.start + 3 * MINUTE);
	assert.equal(third.plan()!.gone, true);
});

test("a session folder that cannot be listed ends no offers", async (t) => {
	const { config, path, start, plan } = await undeliveredAlert(t);
	const report = await whileUnlistable(join(path, ".."), () => tick(config, start + 60 * MINUTE));
	assert.ok(report.discoveryDiagnostics.length > 0);
	assert.equal(offers(config), 2);
	assert.equal(plan()!.gone, undefined);
});

test("a due stall alert waits until its session has been quiet long enough", async (t) => {
	const { config, codexRoot } = fixture();
	cleanupFixture(t, config);
	t.mock.method(console, "error", () => {});
	const path = writeCodexSession(codexRoot, codexStallTranscript());
	const start = Date.now();
	fs.utimesSync(path, start / 1000 - 660, start / 1000 - 660);
	outcomeAdapter(config, "failed");
	assert.deepEqual(await offersAt(config, start, [0]), [1]);
	assert.deepEqual(await offersAt({ ...config, stallQuietSeconds: 7200 }, start, [60]), [1]);
	assert.deepEqual(await offersAt(config, start, [61]), [2]);
});

test("a failed reading outside the scan keeps the offer, a deleted or changed session ends it", async (t) => {
	const kept = await undeliveredAlert(t);
	await tick({ ...kept.config, maxSessionBytes: 1 }, kept.start + 60 * MINUTE);
	assert.equal(offers(kept.config), 2);

	const deleted = await undeliveredAlert(t);
	rmSync(deleted.path);
	assert.deepEqual(await offersAt(deleted.config, deleted.start, [60, 500]), [1, 1]);
	assert.match(deleted.said(), /no longer there/);

	const changed = await undeliveredAlert(t);
	// Written while no watchdog was running, and already outside the scan when it starts again.
	changed.write(changed.path, ccGrindTranscript(2), 10);
	assert.deepEqual(await offersAt(changed.config, changed.start, [60, 500]), [1, 1]);
	assert.equal(changed.plan()!.gone, true);
});

test("a finding that got worse ends the offers of the milder alert", async (t) => {
	const { config, path, start, write, plan } = await undeliveredAlert(t);
	write(path, ccGrindTranscript(5000), 1);
	await tick(config, start + 2 * MINUTE);
	const events = attemptedPayloads(config).map(text => (JSON.parse(text) as NotificationEvent).context.severity);
	assert.deepEqual(events, ["warning", "critical"]);
	assert.equal(plan()!.gone, true);
});

test("a late receipt ends the offers", async (t) => {
	const { config, path, start } = await undeliveredAlert(t);
	outcomeAdapter(config, "failed", {}, "accepted_by_os");
	const state = loadState(config.statePath);
	state.sessions[path]!.updatedMs = start - STATE_MAX_AGE_MS;
	saveState(config.statePath, state);
	await tick(config, start + 60 * MINUTE);
	assert.ok(hasAlerted(loadState(config.statePath), path, "grind_loop@warning"));
	assert.equal(offers(config), 1);
});

test("an adapter that was broken from the first offer gets the alert once it works", async (t) => {
	for (const works of [true, false]) {
		const { config, start, plan, said } = await undeliveredAlert(t, "no such state");
		assert.deepEqual(await offersAt(config, start, [1, 10, 29]), [2, 3, 4]);
		assert.equal(plan()!.attempts, 0);
		if (works) {
			outcomeAdapter(config, "accepted_by_os");
			assert.equal((await tick(config, start + 60 * MINUTE)).alertsPosted, 1);
			assert.deepEqual(await offersAt(config, start, [1000]), [5]);
			continue;
		}
		assert.deepEqual(await offersAt(config, start, [60, 61, 75, 105, 165, 285]), [5, 5, 6, 7, 8, 9]);
		assert.doesNotMatch(said(), /not offered again/);
		const last = await tick(config, start + 525 * MINUTE);
		assert.equal(reportTerminal(last, config).state, "partial");
		assert.match(said(), /not offered again: the adapter gave no usable answer/);
		assert.deepEqual(await offersAt(config, start, [2000]), [10]);
	}
});

test("one round outside the scan makes five offers at most, and one after an unusable answer", async (t) => {
	const { config, claudeRoot } = fixture();
	cleanupFixture(t, config);
	t.mock.method(console, "error", () => {});
	const text = ccGrindTranscript(320);
	mkdirSync(join(claudeRoot, "many"));
	for (let i = 0; i < 7; i++) writeFileSync(join(claudeRoot, "many", `s${i}.jsonl`), text);
	const start = Date.now();
	outcomeAdapter(config, "failed");
	assert.deepEqual(await offersAt(config, start, [0, 60, 61, 62]), [7, 12, 14, 14]);
	outcomeAdapter(config, "no such state");
	assert.deepEqual(await offersAt(config, start, [200, 201]), [15, 16]);
});

test("an answer that the adapter only repeats uses up no offer, for a day", async (t) => {
	const { config, start, plan, said } = await undeliveredAlert(t);
	const stored = readFileSync(config.localAdapterPath, "utf8")
		.replace('state: "failed", stable_event_id', 'updated_at: 1, state: "failed", stable_event_id');
	assert.match(stored, /updated_at: 1/);
	writeFileSync(config.localAdapterPath, stored);
	assert.deepEqual(await offersAt(config, start, [15, 44, 45]), [2, 2, 3]);
	assert.deepEqual([plan()!.attempts, plan()!.untried], [1, 2]);
	assert.match(said(), /the adapter tried nothing this time/);
	outcomeAdapter(config, "accepted_by_os");
	assert.equal((await tick(config, start + 75 * MINUTE)).alertsPosted, 1);

	const long = await undeliveredAlert(t);
	writeFileSync(long.config.localAdapterPath, stored);
	for (let i = 0; i < 48; i++) await tick(long.config, long.start + (15 + i * 30) * MINUTE);
	assert.deepEqual([long.plan()!.attempts, long.plan()!.untried], [1, 48]);
	await tick(long.config, long.start + (15 + 48 * 30) * MINUTE);
	assert.equal(long.plan()!.attempts, 2, "then it counts");
});

test("a finding that got worse outside the scan gets its critical alert", async (t) => {
	const { config, path, start, write, plan, said } = await undeliveredAlert(t);
	write(path, grindUntil(5000, start + MINUTE), 1);
	const severities = () => attemptedPayloads(config).map(text => (JSON.parse(text) as NotificationEvent).context.severity);
	await tick(config, start + 60 * MINUTE);
	assert.deepEqual(severities(), ["warning", "critical"]);
	assert.equal(plan()!.gone, true);
	assert.match(said(), /grind_loop@warning was not delivered and is not offered again: it got worse/);
	assert.deepEqual(await offersAt(config, start, [74]), [2]);
	outcomeAdapter(config, "accepted_by_os");
	assert.equal((await tick(config, start + 75 * MINUTE)).alertsPosted, 1);
	assert.ok(hasAlerted(loadState(config.statePath), path, "grind_loop@critical"));
	assert.deepEqual(await offersAt(config, start, [1000]), [3]);
	assert.deepEqual(severities(), ["warning", "critical", "critical"]);
});

test("a worse finding that was told already ends the old alert, and one without room leaves it due", async (t) => {
	const told = await undeliveredAlert(t);
	told.write(told.path, grindUntil(5000, told.start + MINUTE), 1);
	const state = loadState(told.config.statePath);
	state.sessions[told.path]!.findings.push("grind_loop@critical");
	saveState(told.config.statePath, state);
	assert.deepEqual(await offersAt(told.config, told.start, [60]), [1]);
	assert.equal(told.plan()!.gone, true);

	const full = await undeliveredAlert(t);
	full.write(full.path, grindUntil(5000, full.start + MINUTE), 1);
	const crowded = loadState(full.config.statePath);
	// Six alerts without room come first. They must not use up the five offers of the round.
	for (let i = 0; i < 5; i++) {
		const same = join(full.path, "..", `same${i}.jsonl`);
		full.write(same, grindUntil(5000, full.start + MINUTE), 1);
		retainPendingPayload(crowded, same, "grind_loop@warning", retainedEvent(same), full.start);
		crowded.sessions[same]!.retries!["grind_loop@warning"]!.attempts = 1;
	}
	for (let i = 0; retainedPayloadStats(crowded).retainedPayloadBytes < MAX_RETAINED_PAYLOAD_BYTES - 1000; i++) {
		const other = `/elsewhere/${i}.jsonl`;
		const room = MAX_RETAINED_PAYLOAD_BYTES - retainedPayloadStats(crowded).retainedPayloadBytes;
		retainPendingPayload(crowded, other, "grind_loop@warning", retainedEvent(other, "grind_loop@warning", "x".repeat(Math.max(0, Math.min(15_000, room - 700)))), full.start);
		crowded.sessions[other]!.retries!["grind_loop@warning"]!.gone = true;
	}
	saveState(full.config.statePath, crowded);
	// Listed after the one without room, and due as well. Its session cannot be checked, so it is offered.
	crowded.sessions["/elsewhere/0.jsonl"]!.retries!["grind_loop@warning"] = { attempts: 1, nextMs: 0, unknown: false };
	saveState(full.config.statePath, crowded);
	capAdapter(full.config, "lookup_failed", "failed");
	const report = await tick(full.config, full.start + 60 * MINUTE);
	assert.deepEqual([report.postFailures, offers(full.config)], [7, 2], "the other alert still had its turn");
	assert.equal(full.plan()!.gone, undefined);
});

test("an older critical loop does not take the place of a due alert, told or not", async (t) => {
	for (const toldBefore of [false, true]) {
		const { config, path, start, write, plan } = await undeliveredAlert(t);
		const helpers = join(path.slice(0, -6), "subagents");
		mkdirSync(helpers, { recursive: true });
		// The loop ended before the alert was first offered. Its file was touched later.
		write(join(helpers, "agent-a.jsonl"), grindUntil(5000, start - 60 * MINUTE).replaceAll('"type":"assistant"', '"type":"assistant","isSidechain":true,"agentId":"a"'), 1);
		if (toldBefore) {
			const state = loadState(config.statePath);
			state.sessions[path]!.findings.push("grind_loop@critical");
			saveState(config.statePath, state);
		}
		assert.deepEqual(await offersAt(config, start, [60]), [2]);
		assert.deepEqual(attemptedPayloads(config).map(text => (JSON.parse(text) as NotificationEvent).context.severity), ["warning", "warning"]);
		assert.equal(plan()!.gone, undefined);
	}
});

test("a critical alert that was set aside starts again when its loop is back", async (t) => {
	const { config, path, start, write, plan } = await undeliveredAlert(t);
	const state = loadState(config.statePath);
	retainPendingPayload(state, path, "grind_loop@critical", retainedEvent(path, "grind_loop@critical"), start);
	state.sessions[path]!.retries!["grind_loop@critical"]!.gone = true;
	saveState(config.statePath, state);
	write(path, grindUntil(5000, start + MINUTE), 1);
	assert.deepEqual(await offersAt(config, start, [60, 61]), [2, 2]);
	assert.equal(plan()!.gone, true);
	assert.equal((JSON.parse(attemptedPayloads(config)[1]!) as NotificationEvent).context.detector, "grind_loop");
	assert.equal(JSON.parse(attemptedPayloads(config)[1]!).event_id, eventIdFor(path, "grind_loop@critical"));
});

test("a missing session folder does not end the offers", async (t) => {
	const { config, claudeRoot } = fixture();
	cleanupFixture(t, config);
	t.mock.method(console, "error", () => {});
	const path = writeCcSession(claudeRoot, ccGrindTranscript(320));
	const start = Date.now();
	outcomeAdapter(config, "failed");
	await tick(config, start);
	fs.renameSync(claudeRoot, `${claudeRoot}-away`);
	assert.deepEqual(await offersAt(config, start, [60]), [2]);
	assert.equal(loadState(config.statePath).sessions[path]!.retries!["grind_loop@warning"]!.gone, undefined);
});

test("a due alert from an older sidechain is offered while the main session goes on, and ends when it is gone", async (t) => {
	const { config, claudeRoot } = fixture();
	cleanupFixture(t, config);
	t.mock.method(console, "error", () => {});
	const path = writeCcSession(claudeRoot, ccGrindTranscript(2));
	const helpers = join(path.slice(0, -6), "subagents");
	mkdirSync(helpers, { recursive: true });
	const helper = join(helpers, "agent-a.jsonl");
	writeFileSync(helper, ccGrindTranscript(320));
	const start = Date.now();
	const touch = (file: string, minute: number) => fs.utimesSync(file, start / 1000 + minute * 60, start / 1000 + minute * 60);
	outcomeAdapter(config, "failed");
	touch(helper, 0);
	assert.deepEqual(await offersAt(config, start, [0]), [1]);
	touch(path, 60);
	assert.deepEqual(await offersAt(config, start, [60, 61]), [2, 2]);
	writeFileSync(helper, ccGrindTranscript(2));
	touch(helper, 61);
	touch(path, 120);
	assert.deepEqual(await offersAt(config, start, [120]), [2]);
	assert.ok(Object.values(loadState(config.statePath).sessions[path]!.retries!).every(retry => retry.gone));
});

test("a budget alert does not end because the unreadable sidechain got old", async (t) => {
	const { config, claudeRoot } = fixture({ maxSessionBytes: 1000 });
	cleanupFixture(t, config);
	t.mock.method(console, "error", () => {});
	const path = writeCcSession(claudeRoot, ccGrindTranscript(1));
	const helpers = join(path.slice(0, -6), "subagents");
	mkdirSync(helpers, { recursive: true });
	writeFileSync(join(helpers, "agent-a.jsonl"), JSON.stringify({ body: "x".repeat(5000) }));
	const start = Date.now();
	outcomeAdapter(config, "failed");
	assert.deepEqual(await offersAt(config, start, [0]), [1]);
	fs.utimesSync(path, start / 1000 + 3600, start / 1000 + 3600);
	assert.deepEqual(await offersAt(config, start, [60]), [2]);
	assert.equal(loadState(config.statePath).sessions[path]!.retries!["transcript_budget_exceeded@critical"]!.gone, undefined);
});

test("a budget alert ends once the transcript can be read again", async (t) => {
	const { config, claudeRoot } = fixture({ maxSessionBytes: 32 });
	cleanupFixture(t, config);
	t.mock.method(console, "error", () => {});
	const path = writeCcSession(claudeRoot, JSON.stringify({ body: "x".repeat(128) }));
	const start = Date.now();
	outcomeAdapter(config, "failed");
	await tick(config, start);
	await tick({ ...config, maxSessionBytes: 1e6 }, start + MINUTE);
	assert.equal(loadState(config.statePath).sessions[path]!.retries!["transcript_budget_exceeded@critical"]!.gone, true);
	assert.deepEqual(await offersAt({ ...config, maxSessionBytes: 1e6 }, start, [60]), [1]);
});

test("a budget alert ends when the end of the transcript can be read, not when sidechains are hidden, and starts again", async (t) => {
	const key = "transcript_budget_exceeded@critical";
	for (const hidden of [false, true]) {
		const { config, claudeRoot } = fixture({ maxSessionBytes: 32 });
		cleanupFixture(t, config);
		t.mock.method(console, "error", () => {});
		const path = writeCcSession(claudeRoot, JSON.stringify({ body: "x".repeat(128) }));
		const gone = () => loadState(config.statePath).sessions[path]!.retries![key]!.gone;
		const start = Date.now();
		outcomeAdapter(config, "failed");
		await tick(config, start);
		appendFileSync(path, "\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n");
		const read = () => tick(config, start + MINUTE);
		const report = hidden ? await whileUnlistable(join(path.slice(0, -6), "subagents"), read) : await read();
		assert.equal(report.windowedSessions, 1);
		assert.equal(gone(), hidden ? undefined : true);
		if (hidden) continue;
		appendFileSync(path, JSON.stringify({ body: "x".repeat(128) }));
		await tick(config, start + 2 * MINUTE);
		assert.equal(gone(), undefined, "it cannot be read again");
	}
});

for (const oversize of [false, true]) {
	test(`dry ${oversize ? "budget" : "finding"} tick neither creates state nor overwrites a concurrent live save`, async (t) => {
		const { config, claudeRoot } = fixture({ dryRun: true, ...(oversize ? { maxSessionBytes: 32 } : {}) });
		cleanupFixture(t, config);
		writeCcSession(claudeRoot, oversize
			? JSON.stringify({ body: "x".repeat(128) }) : ccGrindTranscript(320));
		await tick(config, Date.now());
		assert.equal(existsSync(config.statePath), false, "dry runs never create state");
		const liveState: WatchdogState = { sessions: {} };
		const path = join(claudeRoot, "another-live-session.jsonl");
		retainPendingPayload(liveState, path, "grind_loop@critical",
			retainedEvent(path, "grind_loop@critical"), Date.now());
		// Interleave a live writer after the dry tick has read its starting state.
		t.mock.method(console, "log", () => saveState(config.statePath, liveState));
		await tick(config, Date.now());
		assert.deepEqual(loadState(config.statePath), liveState);
		assert.equal(existsSync(config.localReceiptStore + ".count"), false);
	});
}

test("dry budget tick preserves a live retained payload and the exact on-disk state", async (t) => {
	const { config, claudeRoot } = fixture({ maxSessionBytes: 32 });
	loseFirstReceipt(t, config);
	const path = writeCcSession(claudeRoot, JSON.stringify({ body: "x".repeat(128) }));
	assert.equal((await tick(config, Date.now())).postFailures, 1);
	const before = readFileSync(config.statePath, "utf8");
	const dry = await tick({ ...config, dryRun: true }, Date.now());
	assert.equal(dry.alertsPosted, 0);
	assert.equal(dry.retainedPayloads, 1);
	assert.equal(dry.retainedPayloadBytes, Buffer.byteLength(attemptedPayloads(config)[0]!));
	assert.equal(readFileSync(config.statePath, "utf8"), before);
	assert.equal(loadState(config.statePath).sessions[path]?.pending, true);
	assert.equal((await tick(config, Date.now())).alertsPosted, 1);
});

test("budget branch logs transient exit status and rejection error", async (t) => {
	const { config, claudeRoot } = fixture({ maxSessionBytes: 32 }, true);
	cleanupFixture(t, config);
	const errors = t.mock.method(console, "error", () => {});
	writeCcSession(claudeRoot, JSON.stringify({ body: "x".repeat(128) }));
	const report = await tick(config, Date.now());
	assert.equal(report.postFailures, 1);
	assert.equal(report.retainedPayloads, 1);
	assert.match(String(errors.mock.calls[0]?.arguments[0]), /post failed \(2\): fixture failure/);
});

test("weekly eviction checks obsolete IDs and preserves uncertain adapter bindings", async (t) => {
	const { config, claudeRoot } = fixture();
	cleanupFixture(t, config);
	t.mock.method(console, "error", () => {});
	const now = Date.now();
	const state: WatchdogState = { sessions: {} };
	const statuses: Record<string, string> = {};
	const paths: Record<string, string> = {};
	const states = ["not_found", "delivered", "accepted_by_os", "deduped", "held_for_digest",
		"suppressed_quiet_hours", "suppressed_hourly_cap", "failed", "unknown", "abandoned_no_retry",
		"attempting", "lookup_failed", "invalid", "wrong_id"];
	for (const receipt of states) {
		const path = paths[receipt] = join(claudeRoot, receipt + ".jsonl");
		retainPendingPayload(state, path, "grind_loop@warning", retainedEvent(path), now - STATE_MAX_AGE_MS - 1);
		statuses[eventIdFor(path, "grind_loop@warning")] = receipt;
	}
	saveState(config.statePath, state);
	outcomeAdapter(config, "delivered", statuses);
	const report = await tick(config, now);
	const back = loadState(config.statePath);
	assert.equal(back.sessions[paths.not_found!], undefined);
	for (const receipt of states.slice(1, 10)) {
		assert.ok(hasAlerted(back, paths[receipt]!, "grind_loop@warning"), receipt);
		assert.equal(pendingPayloadFor(back, paths[receipt]!, "grind_loop@warning"), undefined);
	}
	for (const receipt of states.slice(10)) {
		assert.equal(pendingPayloadFor(back, paths[receipt]!, "grind_loop@warning"), retainedEvent(paths[receipt]!));
	}
	assert.equal(report.alertsPosted, 6);
	assert.deepEqual(report.progress?.accepted_event_ids, report.acceptedEventIds);
	assert.equal(report.progress?.send_requests, 0);
	assert.equal(report.progress?.status_requests, states.length);
	assert.equal(report.terminalFailures, 3);
	assert.deepEqual(retainedPayloadStats(back), {
		retainedPayloads: report.retainedPayloads, retainedPayloadBytes: report.retainedPayloadBytes,
	});
	assert.equal(report.retainedPayloads, 4);
	assert.equal(readFileSync(config.localReceiptStore + ".queries", "utf8").trim().split("\n").length, states.length);
});

test("weekly eviction checks a vanished finding in an unchanged in-window session", async (t) => {
	const { config, claudeRoot } = fixture();
	cleanupFixture(t, config);
	const path = writeCcSession(claudeRoot, ccGrindTranscript(5));
	const now = Date.now();
	const state: WatchdogState = { sessions: {} };
	retainPendingPayload(state, path, "grind_loop@warning", retainedEvent(path), now - STATE_MAX_AGE_MS - 1);
	state.sessions[path]!.processedMtimeMs = statSync(path).mtimeMs;
	state.sessions[path]!.pending = false;
	saveState(config.statePath, state);
	outcomeAdapter(config);
	const report = await tick(config, now);
	assert.equal(report.skippedUnchanged, 1);
	assert.equal(report.retainedPayloads, 0);
	assert.equal(loadState(config.statePath).sessions[path], undefined);
});

test("weekly eviction cannot infer a vanished finding from an unverifiable transcript window", async (t) => {
	const { config, claudeRoot } = fixture({ maxSessionBytes: 32 });
	cleanupFixture(t, config);
	const path = writeCcSession(claudeRoot, JSON.stringify({ body: "x".repeat(128) }));
	const now = Date.now();
	const state: WatchdogState = { sessions: {} };
	retainPendingPayload(state, path, "grind_loop@warning", retainedEvent(path), now - STATE_MAX_AGE_MS - 1);
	state.sessions[path]!.processedMtimeMs = statSync(path).mtimeMs;
	state.sessions[path]!.pending = false;
	saveState(config.statePath, state);
	outcomeAdapter(config);
	const report = await tick(config, now);
	assert.equal(report.retainedPayloads, 1);
	assert.equal(pendingPayloadFor(loadState(config.statePath), path, "grind_loop@warning"), retainedEvent(path));
	assert.equal(existsSync(config.localReceiptStore + ".queries"), false);
});

function fullRetention(config: WatchdogConfig, now: number): WatchdogState {
	const state: WatchdogState = { sessions: {} };
	let i = 0;
	while (true) {
		const path = join(config.claudeProjectsDir, "retained-project", `unscanned-${i++}.jsonl`);
		const base = retainedEvent(path, "grind_loop@warning", "");
		const remaining = MAX_RETAINED_PAYLOAD_BYTES - retainedPayloadStats(state).retainedPayloadBytes;
		if (remaining < Buffer.byteLength(base)) break;
		const body = "x".repeat(Math.min(MAX_PENDING_PAYLOAD_BYTES, remaining) - Buffer.byteLength(base));
		assert.equal(retainPendingPayload(state, path, "grind_loop@warning", retainedEvent(path, "grind_loop@warning", body), now), true);
	}
	assert.equal(retainedPayloadStats(state).retainedPayloadBytes, MAX_RETAINED_PAYLOAD_BYTES);
	return state;
}

// These full-store cases issue dozens of identical lookups. Keep the real
// process and pipe boundary without starting a JS runtime per status query.
// Posts still use the full JSON adapter and record every attempt.
function capAdapter(config: WatchdogConfig, status: "not_found" | "lookup_failed", post = "delivered"): void {
	outcomeAdapter(config, post);
	config.localAdapterPath += ".sh";
	writeFileSync(config.localAdapterPath, `#!/bin/sh
set -eu
if [ "$#" -ne 4 ] || [ "$1" != "--store" ] || [ "$3" != "--status" ]; then
  exec "\${0%.sh}" "$@"
fi
printf '%s\\n' "$4" >> "$2.queries"
if [ "${status}" = lookup_failed ]; then
  echo '{"state":"rejected","error":"stable event id was reused with a changed payload"}' >&2
  exit 2
fi
printf '{"state":"not_found","stable_event_id":"%s"}\\n' "$4"
`, { mode: 0o700 });
}

test("cap eviction checks vanished and out-of-window findings, keeping still-present payloads", async (t) => {
	const { config, claudeRoot } = fixture();
	cleanupFixture(t, config);
	const path = writeCcSession(claudeRoot, ccGrindTranscript(320));
	const now = Date.now();
	const state = fullRetention(config, now);
	const [vanished, active] = Object.keys(state.sessions);
	mkdirSync(join(claudeRoot, "retained-project"), { recursive: true });
	writeFileSync(vanished!, ccGrindTranscript(5));
	writeFileSync(active!, ccGrindTranscript(320));
	state.sessions[active!]!.processedMtimeMs = statSync(active!).mtimeMs;
	state.sessions[active!]!.pending = false;
	saveState(config.statePath, state);
	capAdapter(config, "not_found");
	const report = await tick(config, now);
	assert.equal(report.alertsPosted, 1);
	assert.equal(report.postFailures, 0);
	assert.equal(report.retentionCapReached, false);
	assert.equal(report.retainedPayloads, 1);
	assert.ok(hasAlerted(loadState(config.statePath), path, "grind_loop@warning"));
	assert.equal(pendingPayloadFor(loadState(config.statePath), vanished!, "grind_loop@warning"), undefined);
	assert.equal(pendingPayloadFor(loadState(config.statePath), active!, "grind_loop@warning"),
		state.sessions[active!]!.pendingPayloads!["grind_loop@warning"]);
	const queries = readFileSync(config.localReceiptStore + ".queries", "utf8");
	assert.ok(queries.includes(eventIdFor(vanished!, "grind_loop@warning")));
	assert.ok(!queries.includes(eventIdFor(active!, "grind_loop@warning")));
	assert.equal(queries.trim().split("\n").length, Object.keys(state.sessions).length - 1);
});

test("cap pressure keeps failed status lookups, reports retention, and logs one operator line", async (t) => {
	const { config, claudeRoot, codexRoot } = fixture({ stallQuietSeconds: 0 });
	cleanupFixture(t, config);
	const errors = t.mock.method(console, "error", () => {});
	writeCcSession(claudeRoot, ccGrindTranscript(320));
	writeCodexSession(codexRoot, codexStallTranscript());
	const now = Date.now() + 1000; // scan time is after filesystem mtime rounding
	const state = fullRetention(config, now);
	saveState(config.statePath, state);
	capAdapter(config, "lookup_failed");
	const report = await tick(config, now);
	assert.equal(report.postFailures, 2);
	assert.equal(report.terminalFailures, 0);
	assert.equal(report.retentionCapReached, true);
	assert.deepEqual(retainedPayloadStats(state), {
		retainedPayloads: report.retainedPayloads, retainedPayloadBytes: report.retainedPayloadBytes,
	});
	const back = loadState(config.statePath);
	for (const path of Object.keys(state.sessions)) {
		assert.equal(pendingPayloadFor(back, path, "grind_loop@warning"), state.sessions[path]!.pendingPayloads!["grind_loop@warning"]);
	}
	assert.equal(existsSync(config.localReceiptStore + ".attempts"), false);
	const lines = errors.mock.calls.map(call => String(call.arguments[0]));
	assert.equal(lines.filter(line => /operator action required/.test(line)).length, 1);
	assert.equal(lines.filter(line => /post failed.*retention cap reached/.test(line)).length, 2);
	const queries = readFileSync(config.localReceiptStore + ".queries", "utf8").trim().split("\n");
	assert.equal(new Set(queries).size, queries.length, "each ID is queried at most once per tick");
	assert.equal(queries.length, Object.keys(state.sessions).length);
});

test("a full retained store reports operator action even without a new send", async (t) => {
	const { config } = fixture({ dryRun: true });
	cleanupFixture(t, config);
	const errors = t.mock.method(console, "error", () => {});
	const now = Date.now();
	saveState(config.statePath, fullRetention(config, now));
	const before = readFileSync(config.statePath, "utf8");
	const report = await tick(config, now);
	assert.equal(report.retentionCapReached, true);
	assert.equal(report.retainedPayloadBytes, MAX_RETAINED_PAYLOAD_BYTES);
	assert.equal(errors.mock.calls.length, 1);
	assert.equal(readFileSync(config.statePath, "utf8"), before);
	assert.equal(existsSync(config.localReceiptStore + ".queries"), false);
});

test("new severity escalation escapes the adapter policy group while old payloads replay unchanged", async (t) => {
	const { config, claudeRoot } = fixture();
	cleanupFixture(t, config);
	writeFileSync(config.localAdapterPath, `#!/usr/bin/env node
const fs = require("node:fs");
const store = process.argv[3];
let text = "";
process.stdin.on("data", chunk => text += chunk).on("end", () => {
  const event = JSON.parse(text);
  const groups = fs.existsSync(store) ? JSON.parse(fs.readFileSync(store, "utf8")) : [];
  const group = JSON.stringify(["watchdog." + event.context.detector, event.source, event.dedupe_key]);
  const state = groups.includes(group) ? "deduped" : "delivered";
  groups.push(group);
  fs.writeFileSync(store, JSON.stringify(groups));
  fs.appendFileSync(store + ".events", JSON.stringify({...event, receiptState: state}) + "\\n");
  fs.appendFileSync(store + ".attempts", JSON.stringify(text) + "\\n");
  console.log(JSON.stringify({state, stable_event_id: event.event_id}));
});
`);
	const path = writeCcSession(claudeRoot, ccGrindTranscript(320));
	// Seed a pre-R5 event without a dedupe_key: it must retain its original bytes.
	const trace = parseClaudeCodeTranscript(readFileSync(path, "utf8"));
	const finding = detect(trace).find(f => f.kind === "grind_loop")!;
	const oldEvent = buildEvent(finding, { harness: "claude-code", path, subagentPaths: [], mtimeMs: 0, sizeBytes: 0 }, null);
	delete oldEvent.dedupe_key;
	oldEvent.event_id = eventIdFor(path, "grind_loop@warning"); // pre-content-ID identity
	const original = JSON.stringify(oldEvent, null, " ");
	const state: WatchdogState = { sessions: {} };
	retainPendingPayload(state, path, "grind_loop@warning", original, Date.now());
	saveState(config.statePath, state);
	assert.equal((await tick(config, Date.now())).alertsPosted, 1);
	assert.equal(attemptedPayloads(config)[0], original);
	writeFileSync(path, ccGrindTranscript(1000));
	assert.equal((await tick(config, Date.now())).alertsPosted, 1);
	const events = postedEvents(config) as (NotificationEvent & { receiptState: string })[];
	assert.deepEqual(events.map(event => event.receiptState), ["delivered", "delivered"]);
	assert.equal(events[1]!.context.severity, "critical");
	assert.ok(events[1]!.dedupe_key);
	// Warning and critical built by R5 also occupy separate policy groups.
	const warning = buildEvent(finding, { harness: "claude-code", path, subagentPaths: [], mtimeMs: 0, sizeBytes: 0 }, null);
	assert.notEqual(warning.dedupe_key, events[1]!.dedupe_key);
	const newPath = join(path, "..", "new-session.jsonl");
	writeFileSync(newPath, ccGrindTranscript(320));
	assert.equal((await tick(config, Date.now())).alertsPosted, 1);
	writeFileSync(newPath, ccGrindTranscript(1000));
	assert.equal((await tick(config, Date.now())).alertsPosted, 1);
	const newEvents = postedEvents(config).slice(2) as (NotificationEvent & { receiptState: string })[];
	assert.deepEqual(newEvents.map(event => event.context.severity), ["warning", "critical"]);
	assert.deepEqual(newEvents.map(event => event.receiptState), ["delivered", "delivered"]);
});

/** Mirror the notifier contract: an event id is bound forever to its first payload bytes. */
function enforceStableIdPayload(config: WatchdogConfig): void {
	writeFileSync(config.localAdapterPath, `#!/usr/bin/env node
const fs = require("node:fs");
const crypto = require("node:crypto");
let text = "";
process.stdin.on("data", chunk => text += chunk).on("end", () => {
  const event = JSON.parse(text);
  const store = process.argv[3];
  const seen = fs.existsSync(store) ? JSON.parse(fs.readFileSync(store, "utf8")) : {};
  const hash = crypto.createHash("sha256").update(text).digest("hex");
  if (seen[event.event_id] !== undefined && seen[event.event_id] !== hash) {
    console.error(JSON.stringify({state: "rejected", error: "stable event id was reused with a changed payload"}));
    process.exitCode = 2;
    return;
  }
  seen[event.event_id] = hash;
  fs.writeFileSync(store, JSON.stringify(seen));
  fs.appendFileSync(store + ".events", text + "\\n");
  console.log(JSON.stringify({state: "delivered", stable_event_id: event.event_id}));
});
`);
}

test("a changed finding after lost dedupe state gets a new event id instead of a terminal rejection", async () => {
	const { config, claudeRoot } = fixture();
	enforceStableIdPayload(config);
	const path = writeCcSession(claudeRoot, ccGrindTranscript(320));
	const first = await tick(config, Date.now());
	assert.equal(first.alertsPosted, 1);

	// A release cutover or state reset forgets the alert while the session keeps grinding.
	rmSync(config.statePath);
	appendFileSync(path, ccGrindTranscript(40));
	const second = await tick(config, Date.now());
	assert.equal(second.terminalFailures, 0);
	assert.equal(second.postFailures, 0);
	assert.equal(second.alertsPosted, 1);
	const [before, after] = postedEvents(config);
	assert.notEqual(after!.body, before!.body, "fixture must change the payload");
	assert.notEqual(after!.event_id, before!.event_id);
	assert.equal(after!.dedupe_key, before!.dedupe_key, "adapter still groups the repeat");
	assert.ok(hasAlerted(loadState(config.statePath), path, "grind_loop@warning"));
});

test("quiet success neither publishes state nor invokes the adapter", async (t) => {
	const { config } = fixture(); cleanupFixture(t, config);
	const original = '{\n  "sessions": {}\n}\n'; writeFileSync(config.statePath, original);
	const report = await tick(config, Date.now());
	assert.equal(readFileSync(config.statePath, "utf8"), original);
	assert.equal(postedEvents(config).length, 0);
	assert.equal(report.progress?.adapter_requests, 0);
	assert.equal(report.progress?.state_publication.completed_writes, 0);
	assert.equal(reportTerminal(report, config).state, "succeeded");
	assert.equal(reportTerminal(report, config).mutation_count_certainty, "exact");
});

test("first exclusive-open failure preserves exact zero adapter handling", async (t) => {
	const { config, claudeRoot } = fixture(); cleanupFixture(t, config);
	const original = '{\n  "sessions": {}\n}\n'; writeFileSync(config.statePath, original);
	writeCcSession(claudeRoot, ccGrindTranscript(300));
	const rawOpen = fs.openSync;
	const cause = Object.assign(new Error("synthetic initial open failure"), { code: "EIO" });
	t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
		if (String(args[0]) === config.statePath + ".owned-stage.tmp") throw cause;
		return rawOpen(...args);
	});
	t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); }); syncBuiltinESMExports();
	let failure: unknown;
	try { await tick(config, Date.now()); } catch (error) { failure = error; }
	assert.ok(failure instanceof TickFailure);
	assert.equal(failure.cause, cause);
	assert.equal(failure.code, "EIO");
	assert.equal(readFileSync(config.statePath, "utf8"), original);
	assert.equal(existsSync(config.statePath + ".owned-stage.tmp"), false);
	assert.equal(postedEvents(config).length, 0);
	const terminal = failedTerminal(failure, config);
	assert.equal(terminal.mutation_count, 0);
	assert.equal(terminal.mutation_count_certainty, "exact");
	assert.equal(terminal.destination_readback.evidence.write_result, "not_performed");
	assert.deepEqual(failure.progress.state_publication, { attempted_writes: 1, completed_writes: 0, last_attempt: "failed" });
});

test("accepted success publishes both pending and acknowledged state", async (t) => {
	const { config, claudeRoot } = fixture(); cleanupFixture(t, config);
	const path = writeCcSession(claudeRoot, ccGrindTranscript(300));
	const report = await tick(config, Date.now());
	assert.equal(report.progress?.send_requests, 1);
	assert.equal(report.progress?.status_requests, 0);
	assert.deepEqual(report.progress?.accepted_event_ids, report.acceptedEventIds);
	assert.equal(report.progress?.state_publication.completed_writes, 2);
	assert.equal(hasAlerted(loadState(config.statePath), path, "grind_loop@warning"), true);
	const terminal = reportTerminal(report, config);
	assert.equal(terminal.state, "succeeded");
	assert.equal(terminal.mutation_count, 1);
	assert.equal(terminal.mutation_count_certainty, "exact");
});

test("accepted then final-rename failure preserves receipt and pending publication", async (t) => {
	const { config, claudeRoot } = fixture(); cleanupFixture(t, config);
	const path = writeCcSession(claudeRoot, ccGrindTranscript(300));
	const rawRename = fs.renameSync; let renames = 0;
	const cause = Object.assign(new Error("synthetic final rename failure"), { code: "EIO" });
	t.mock.method(fs, "renameSync", (...args: Parameters<typeof fs.renameSync>) => {
		if (String(args[1]) === config.statePath && ++renames === 2) throw cause;
		return rawRename(...args);
	});
	t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); }); syncBuiltinESMExports();
	let failure: unknown;
	try { await tick(config, Date.now()); } catch (error) { failure = error; }
	assert.ok(failure instanceof TickFailure);
	const id = postedEvents(config)[0]!.event_id;
	assert.deepEqual(failure.progress.accepted_event_ids, [id]);
	assert.deepEqual(failure.progress.state_publication, { attempted_writes: 2, completed_writes: 1, last_attempt: "failed" });
	assert.equal(hasAlerted(loadState(config.statePath), path, "grind_loop@warning"), false);
	assert.ok(pendingPayloadFor(loadState(config.statePath), path, "grind_loop@warning"));
	const staged = JSON.parse(readFileSync(config.statePath + ".owned-stage.tmp", "utf8"));
	assert.deepEqual(staged.sessions[path].findings, ["grind_loop@warning"]);
	const terminal = failedTerminal(failure, config);
	assert.equal(terminal.state, "failed"); assert.equal(terminal.completed, false);
	assert.equal(terminal.operator_action_required, true); assert.equal(terminal.exit_code, 1);
	assert.equal(terminal.mutation_count, 1); assert.equal(terminal.mutation_count_certainty, "exact");
	assert.equal(terminal.destination_readback.required, true);
	assert.equal(terminal.destination_readback.verified, false);
	assert.equal(terminal.destination_readback.evidence.write_result, "succeeded");
	assert.equal(terminal.destination_readback.evidence.adapter_handled, true);
	assert.deepEqual(terminal.destination_readback.evidence.accepted_event_ids, [id]);
});

test("handled receipt is captured before a logging failure", async (t) => {
	const { config, claudeRoot } = fixture(); cleanupFixture(t, config);
	writeCcSession(claudeRoot, ccGrindTranscript(300));
	const rawLog = console.log;
	t.mock.method(console, "log", (...args: unknown[]) => {
		if (String(args[0]).startsWith("watchdog: handled")) throw new Error("synthetic logging failure");
		rawLog(...args);
	});
	let failure: unknown;
	try { await tick(config, Date.now()); } catch (error) { failure = error; }
	assert.ok(failure instanceof TickFailure);
	assert.equal(failure.progress.accepted_event_ids.length, 1);
	assert.equal(failure.progress.state_publication.completed_writes, 1);
	assert.equal(failedTerminal(failure, config).mutation_count, 1);
});

test("unresolved status lookup makes returned report partial without post failure counters", async (t) => {
	const { config } = fixture(); cleanupFixture(t, config);
	const now = Date.now(); const missing = join(config.claudeProjectsDir, "absent.jsonl");
	const state: WatchdogState = { sessions: {} };
	retainPendingPayload(state, missing, "grind_loop@warning", retainedEvent(missing), now - STATE_MAX_AGE_MS - 1);
	saveState(config.statePath, state); outcomeAdapter(config, "delivered", {}, "unrecognized");
	const report = await tick(config, now);
	assert.equal(report.postFailures, 0); assert.equal(report.terminalFailures, 0);
	assert.equal(report.progress?.send_requests, 0); assert.equal(report.progress?.status_requests, 1);
	assert.equal(report.progress?.unresolved_adapter_requests, 1);
	const terminal = reportTerminal(report, config);
	assert.equal(terminal.state, "partial"); assert.equal(terminal.mutation_count_certainty, "lower_bound");
	assert.equal(terminal.destination_readback.evidence.write_result, "unknown");
	assert.equal(terminal.destination_readback.evidence.adapter_handled, null);
});

test("status-handled reconciliation survives final publication failure", async (t) => {
	const { config } = fixture(); cleanupFixture(t, config);
	const now = Date.now(); const missing = join(config.claudeProjectsDir, "absent.jsonl");
	const state: WatchdogState = { sessions: {} };
	retainPendingPayload(state, missing, "grind_loop@warning", retainedEvent(missing), now - STATE_MAX_AGE_MS - 1);
	saveState(config.statePath, state); outcomeAdapter(config, "delivered", {}, "delivered");
	t.mock.method(fs, "renameSync", () => { throw new Error("synthetic status acknowledgement publication failure"); });
	t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); }); syncBuiltinESMExports();
	let failure: unknown;
	try { await tick(config, now); } catch (error) { failure = error; }
	assert.ok(failure instanceof TickFailure);
	assert.equal(failure.progress.send_requests, 0); assert.equal(failure.progress.status_requests, 1);
	assert.deepEqual(failure.progress.accepted_event_ids, [eventIdFor(missing, "grind_loop@warning")]);
	assert.equal(failedTerminal(failure, config).mutation_count, 1);
});

function codexToolThenStallTranscript(): { text: string; tail: string } {
	const rec = (r: unknown): string => `${JSON.stringify(r)}\n`;
	const tail = rec({ timestamp: ts(), type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "All done." }] } }) +
		rec({ timestamp: ts(), type: "event_msg", payload: { type: "task_complete", last_agent_message: "done" } });
	const head = rec({ timestamp: ts(), type: "session_meta", payload: { id: "run-tail", cwd: "/w/p", cli_version: "0.142.0" } }) +
		rec({ timestamp: ts(), type: "response_item", payload: { type: "function_call", name: "exec_command", arguments: "{}", call_id: "c1" } }) +
		rec({ timestamp: ts(), type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "x".repeat(200) }] } });
	return { text: head + tail, tail };
}

test("a windowed codex tail never raises silent_stall", async () => {
	const { text, tail } = codexToolThenStallTranscript();
	for (const maxSessionBytes of [64 * 1024 * 1024, Buffer.byteLength(tail) + 8]) {
		const { config, codexRoot } = fixture({ maxSessionBytes });
		writeCodexSession(codexRoot, text);
		const report = await tick(config, Date.now() + 11 * 60 * 1000);
		assert.equal(report.windowedSessions, maxSessionBytes < 1024 ? 1 : 0);
		assert.equal(postedEvents(config).filter((e) => e.context["detector"] === "silent_stall").length, 0);
	}
});

test("activity appended during the read holds a quiescent stall alert", async () => {
	const { config, codexRoot } = fixture();
	const path = writeCodexSession(codexRoot, codexStallTranscript());
	const quiet = (Date.now() - 11 * 60 * 1000) / 1000;
	fs.utimesSync(path, quiet, quiet);
	const original = fs.readSync;
	let appended = false;
	(fs as { readSync: unknown }).readSync = ((...args: unknown[]) => {
		const n = (original as (...a: unknown[]) => number)(...args);
		if (!appended) {
			appended = true;
			appendFileSync(path, `${JSON.stringify({ timestamp: ts(), type: "event_msg", payload: { type: "task_started" } })}\n`);
		}
		return n;
	});
	syncBuiltinESMExports();
	let report: Awaited<ReturnType<typeof tick>>;
	try {
		report = await tick(config, Date.now());
	} finally {
		(fs as { readSync: unknown }).readSync = original;
		syncBuiltinESMExports();
	}
	assert.ok(appended);
	assert.equal(report.alertsPosted, 0);
	assert.ok(report.alertsHeld >= 1, "the stall must stay pending for the next tick");
});

test("a state read error fails the tick and keeps the retained ledger", async () => {
	const { config, claudeRoot } = fixture({}, true);
	const grind = writeCcSession(claudeRoot, ccGrindTranscript(320));
	const first = await tick(config, Date.now());
	assert.equal(first.postFailures, 1);
	assert.equal(retainedPayloadStats(loadState(config.statePath)).retainedPayloads, 1);

	// The grinding session leaves the window; a new quiet session arrives.
	const old = (Date.now() - 60 * 60 * 1000) / 1000;
	fs.utimesSync(grind, old, old);
	const proj = join(claudeRoot, "-Users-x-Projects-quiet");
	mkdirSync(proj, { recursive: true });
	writeFileSync(join(proj, "quiet.jsonl"), "{}\n");
	const before = readFileSync(config.statePath, "utf8");

	const original = fs.readFileSync;
	(fs as { readFileSync: unknown }).readFileSync = ((path: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
		if (String(path) === config.statePath)
			throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" });
		return (original as (...args: unknown[]) => unknown)(path, ...rest);
	});
	syncBuiltinESMExports();
	try {
		await assert.rejects(tick(config, Date.now()), /EIO/);
	} finally {
		(fs as { readFileSync: unknown }).readFileSync = original;
		syncBuiltinESMExports();
	}
	assert.equal(readFileSync(config.statePath, "utf8"), before);
	assert.equal(retainedPayloadStats(loadState(config.statePath)).retainedPayloads, 1);
});

test("a transcript removed between discovery and parse is not a coverage failure", async () => {
	const { config, codexRoot } = fixture();
	const victim = writeCodexSession(codexRoot, codexStallTranscript());
	const original = fs.openSync;
	(fs as { openSync: unknown }).openSync = ((path: fs.PathLike, ...rest: unknown[]) => {
		if (String(path) === victim && existsSync(victim)) rmSync(victim);
		return (original as (...args: unknown[]) => number)(path, ...rest);
	});
	syncBuiltinESMExports();
	let report: Awaited<ReturnType<typeof tick>>;
	try {
		report = await tick(config, Date.now());
	} finally {
		(fs as { openSync: unknown }).openSync = original;
		syncBuiltinESMExports();
	}
	assert.equal(report.parseFailures, 0);
	assert.equal(reportTerminal(report, config).state, "succeeded");
});

test("a sidechain that could not be listed is examined once it recovers", async (t) => {
	const { config, claudeRoot } = fixture();
	const main = writeCcSession(claudeRoot, "{}\n");
	const subs = join(main.slice(0, -6), "subagents");
	mkdirSync(subs, { recursive: true });
	const side = join(subs, "agent-a.jsonl");
	writeFileSync(side, ccGrindTranscript(320));
	const earlier = (Date.now() - 5 * 60 * 1000) / 1000;
	fs.utimesSync(side, earlier, earlier); // the main transcript is newer than its sidechain

	chmodSync(subs, 0o000);
	t.after(() => chmodSync(subs, 0o755));
	const blocked = await tick(config, Date.now());
	assert.equal(blocked.discoveryDiagnostics.length, 1);
	assert.equal(reportTerminal(blocked, config).state, "partial");
	chmodSync(subs, 0o755);

	const recovered = await tick(config, Date.now());
	assert.equal(recovered.skippedUnchanged, 0);
	assert.equal(postedEvents(config).filter((e) => e.context["detector"] === "grind_loop").length, 1);
});

test("a sidechain discovery failure re-reads a session that was already cached as done", async (t) => {
	const { config, claudeRoot } = fixture();
	const main = writeCcSession(claudeRoot, "{}\n");
	const cached = await tick(config, Date.now());
	assert.equal(cached.scannedSessions, 1);

	const subs = join(main.slice(0, -6), "subagents");
	mkdirSync(subs, { recursive: true });
	const side = join(subs, "agent-a.jsonl");
	writeFileSync(side, ccGrindTranscript(320));
	const earlier = (Date.now() - 5 * 60 * 1000) / 1000;
	fs.utimesSync(side, earlier, earlier); // older than the cached main mtime

	chmodSync(subs, 0o000);
	t.after(() => chmodSync(subs, 0o755));
	const blocked = await tick(config, Date.now());
	assert.equal(blocked.discoveryDiagnostics.length, 1);
	assert.equal(blocked.skippedUnchanged, 0);
	chmodSync(subs, 0o755);

	const recovered = await tick(config, Date.now());
	assert.equal(recovered.skippedUnchanged, 0);
	assert.equal(postedEvents(config).filter((e) => e.context["detector"] === "grind_loop").length, 1);
});

test("a cached session stays pending when discovery and the main read both fail", async (t) => {
	const { config, claudeRoot } = fixture();
	const main = writeCcSession(claudeRoot, "{}\n");
	const cached = await tick(config, Date.now());
	assert.equal(cached.scannedSessions, 1);

	const subs = join(main.slice(0, -6), "subagents");
	mkdirSync(subs, { recursive: true });
	const side = join(subs, "agent-a.jsonl");
	writeFileSync(side, ccGrindTranscript(320));
	const earlier = (Date.now() - 5 * 60 * 1000) / 1000;
	fs.utimesSync(side, earlier, earlier); // older than the cached main mtime

	chmodSync(subs, 0o000);
	chmodSync(main, 0o000);
	t.after(() => { chmodSync(subs, 0o755); chmodSync(main, 0o644); });
	const blocked = await tick(config, Date.now());
	assert.equal(blocked.discoveryDiagnostics.length, 1);
	assert.equal(blocked.parseFailures, 1);
	chmodSync(subs, 0o755);
	chmodSync(main, 0o644);

	const recovered = await tick(config, Date.now());
	assert.equal(recovered.skippedUnchanged, 0);
	assert.equal(postedEvents(config).filter((e) => e.context["detector"] === "grind_loop").length, 1);
});

test("a read with a skipped line does not prove a finding gone, and counts as partly read", async (t) => {
	const { config, claudeRoot } = fixture();
	loseFirstReceipt(t, config);
	const grind = ccGrindTranscript(320);
	const path = writeCcSession(claudeRoot, grind);
	assert.equal((await tick(config, Date.now())).postFailures, 1);

	// The same calls are gone from view, and one line is of a kind nothing reads.
	writeFileSync(path, `${ccGrindTranscript(5)}${JSON.stringify({ type: "brand-new-kind", sessionId: "sess-grind" })}\n`);
	const partly = await tick(config, Date.now());
	assert.equal(partly.partlyReadSessions, 1);
	const retry = loadState(config.statePath).sessions[path]?.retries?.["grind_loop@warning"];
	assert.ok(retry && !retry.gone, "the retry is still planned");
});

test("a session whose older helper files were left out counts as partly read", async () => {
	const { config, claudeRoot } = fixture();
	const path = writeCcSession(claudeRoot, ccGrindTranscript(5));
	const side = join(path.slice(0, -6), "subagents");
	mkdirSync(side, { recursive: true });
	const helper = join(side, "agent-old.jsonl");
	writeFileSync(helper, ccGrindTranscript(1));
	const old = (Date.now() - 3 * 60 * 60_000) / 1000;
	fs.utimesSync(helper, old, old);

	assert.equal((await tick(config, Date.now())).partlyReadSessions, 1);
});

const unknownLine = `${JSON.stringify({ timestamp: "2026-07-10T11:00:00.000Z", type: "brand_new_kind", payload: {} })}\n`;

test("a tool call seen on a partial read still ends the retry of a silent stall", async () => {
	const { config, codexRoot } = fixture({}, true);
	const path = writeCodexSession(codexRoot, codexStallTranscript());
	const start = Date.now();
	assert.equal((await tick(config, start + 11 * 60_000)).postFailures, 1);

	const call = [
		{ timestamp: ts(), type: "response_item", payload: { type: "function_call", call_id: "f1", name: "exec_command", arguments: "{\"cmd\":\"true\"}" } },
		{ timestamp: ts(), type: "response_item", payload: { type: "function_call_output", call_id: "f1", output: "Process exited with code 0\nOutput:\n" } },
	];
	appendFileSync(path, `${call.map((row) => JSON.stringify(row)).join("\n")}\n${unknownLine}`);
	await tick(config, start + 45 * 60_000);

	assert.deepEqual(postedEvents(config), [], "the disproven alert is not offered again");
	assert.equal(loadState(config.statePath).sessions[path]?.retries?.["silent_stall@warning"]?.gone, true);
});

test("a session read only in part by the late retry is counted once", async () => {
	const { config, claudeRoot } = fixture({}, true);
	const path = writeCcSession(claudeRoot, ccGrindTranscript(320));
	const start = Date.now();
	assert.equal((await tick(config, start)).postFailures, 1);

	appendFileSync(path, `${JSON.stringify({ type: "brand-new-kind", sessionId: "sess-grind" })}\n`);
	const late = await tick(config, start + 45 * 60_000);

	assert.equal(late.scannedSessions, 0, "the session is outside the scan by now");
	assert.equal(late.partlyReadSessions, 1);
});

test("a silent stall is not offered again once a partial read no longer shows it", async () => {
	const { config, codexRoot } = fixture({}, true);
	const path = writeCodexSession(codexRoot, codexStallTranscript());
	const start = Date.now();
	assert.equal((await tick(config, start + 11 * 60_000)).postFailures, 1);

	const aborted = ["task_started", "turn_aborted"].map((type) => JSON.stringify({ timestamp: ts(), type: "event_msg", payload: { type } }));
	appendFileSync(path, `${aborted.join("\n")}\n${unknownLine}`);
	await tick(config, start + 45 * 60_000);

	assert.deepEqual(postedEvents(config), []);
});

test("a partly read stall retry is not sent when its folder is gone", async () => {
	const { config, codexRoot } = fixture({}, true);
	const path = writeCodexSession(codexRoot, codexStallTranscript());
	const start = Date.now();
	assert.equal((await tick(config, start + 11 * 60_000)).postFailures, 1);

	appendFileSync(path, unknownLine);
	await tick(config, start + 45 * 60_000);
	rmSync(codexRoot, { recursive: true, force: true });
	await tick(config, start + 90 * 60_000);

	assert.deepEqual(postedEvents(config), []);
});

test("a stall seen only in the tail of a long session is not sent late", async () => {
	const { config, codexRoot } = fixture({}, true);
	const path = writeCodexSession(codexRoot, codexStallTranscript());
	const start = Date.now();
	assert.equal((await tick(config, start + 11 * 60_000)).postFailures, 1);

	// A call early on, then enough later lines that only the tail is read.
	const row = (type: string, payload: object) => JSON.stringify({ timestamp: ts(), type, payload });
	const call = row("response_item", { type: "function_call", call_id: "f1", name: "exec_command", arguments: "{}" });
	const filler = Array.from({ length: 400 }, () => row("world_state", { note: "x".repeat(200) })).join("\n");
	writeFileSync(path, `${row("session_meta", { id: "run-stall" })}\n${call}\n${filler}\n${codexStallTranscript().split("\n").slice(1).join("\n")}`);
	config.maxSessionBytes = 20_000;
	const late = await tick(config, start + 45 * 60_000);

	assert.equal(late.partlyReadSessions, 1);
	assert.deepEqual(postedEvents(config), []);
});
