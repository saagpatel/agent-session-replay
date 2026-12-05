import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { WatchdogConfig } from "./types.ts";
import { boundedReadSnapshotIsValid, tick } from "./watchdog.ts";

function boundedFixture(maxSessionBytes: number): {
	config: WatchdogConfig;
	claudeRoot: string;
} {
	const root = mkdtempSync(join(tmpdir(), "watchdog-bounded-"));
	const claudeRoot = join(root, "claude");
	const codexRoot = join(root, "codex");
	mkdirSync(claudeRoot, { recursive: true });
	mkdirSync(codexRoot, { recursive: true });
	return {
		claudeRoot,
		config: {
			claudeProjectsDir: claudeRoot,
			codexSessionsDir: codexRoot,
			localAdapterPath: join(root, "unused-adapter"),
			localReceiptStore: join(root, "receipts.sqlite3"),
			windowMinutes: 30,
			stallQuietSeconds: 600,
			maxSessionBytes,
			statePath: join(root, "state.json"),
			dryRun: true,
		},
	};
}

test("controlled dry run scans newline-aligned windows at the aggregate ceiling", async () => {
	const { config, claudeRoot } = boundedFixture(96);
	const project = join(claudeRoot, "fixture-project");
	const main = join(project, "session.jsonl");
	const sidechains = join(project, "session", "subagents");
	mkdirSync(sidechains, { recursive: true });
	writeFileSync(main, "{}\n".repeat(30));
	writeFileSync(join(sidechains, "agent-current.jsonl"), "{}\n".repeat(30));

	const report = await tick(config, Date.now());

	assert.equal(report.scannedSessions, 1);
	assert.equal(report.windowedSessions, 1);
	assert.equal(report.skippedOversize, 0);
	assert.equal(report.alertsPosted, 0);
	assert.equal(report.postFailures, 0);
	assert.deepEqual(report.acceptedEventIds, []);
});

test("bounded reads accept only same-inode append growth", () => {
	const before = { dev: 1, ino: 2, size: 100, mtimeMs: 10 };

	assert.equal(
		boundedReadSnapshotIsValid(
			before,
			{ dev: 1, ino: 2, size: 120, mtimeMs: 11 },
			100,
		),
		true,
	);
	assert.equal(
		boundedReadSnapshotIsValid(
			before,
			{ dev: 1, ino: 2, size: 120, mtimeMs: 11 },
			50,
			50,
		),
		true,
	);
	assert.equal(
		boundedReadSnapshotIsValid(
			before,
			{ dev: 1, ino: 3, size: 120, mtimeMs: 11 },
			100,
		),
		false,
	);
	assert.equal(
		boundedReadSnapshotIsValid(
			before,
			{ dev: 1, ino: 2, size: 90, mtimeMs: 11 },
			90,
		),
		false,
	);
	assert.equal(
		boundedReadSnapshotIsValid(
			before,
			{ dev: 1, ino: 2, size: 100, mtimeMs: 11 },
			100,
		),
		false,
	);
});

test("a session whose components fit the ceiling together is parsed whole", async () => {
	const { config, claudeRoot } = boundedFixture(1000);
	const project = join(claudeRoot, "fixture-project");
	const sidechains = join(project, "session", "subagents");
	mkdirSync(sidechains, { recursive: true });
	writeFileSync(join(project, "session.jsonl"), "{}\n".repeat(200));
	for (const name of ["a", "b", "c"]) writeFileSync(join(sidechains, `agent-${name}.jsonl`), "{}\n");

	const report = await tick(config, Date.now());

	assert.equal(report.scannedSessions, 1);
	assert.equal(report.windowedSessions, 0);
	assert.equal(report.skippedOversize, 0);
});

test("a fitting session with a long last record never raises the budget alert", async () => {
	const { config, claudeRoot } = boundedFixture(1000);
	const project = join(claudeRoot, "fixture-project");
	const sidechains = join(project, "session", "subagents");
	mkdirSync(sidechains, { recursive: true });
	writeFileSync(join(project, "session.jsonl"), `{}\n${JSON.stringify({ x: "a".repeat(400) })}\n`);
	for (const name of ["a", "b", "c"]) writeFileSync(join(sidechains, `agent-${name}.jsonl`), "{}\n");

	const report = await tick(config, Date.now());

	assert.equal(report.skippedOversize, 0);
	assert.equal(report.windowedSessions, 0);
	assert.equal(report.alertsPosted, 0);
});
