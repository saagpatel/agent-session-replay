import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { heartbeatPath, heartbeatWriter, readBootId, writeHeartbeat } from "./heartbeat.ts";

const BOOT = "00000000-0000-4000-8000-000000000000";
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

function folder(): { root: string; clean: () => void } {
	const root = mkdtempSync(join(tmpdir(), "watchdog-heartbeat-"));
	return { root, clean: () => rmSync(root, { recursive: true, force: true }) };
}

test("a beat holds the time, the process id and the boot id, and nothing else", () => {
	const { root, clean } = folder();
	try {
		const path = join(root, "state", "heartbeat.json");
		heartbeatWriter(path, assert.fail, () => BOOT, 4321)(new Date("2026-12-24T20:00:00Z"));
		assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), {
			observed_at: "2026-12-24T20:00:00.000Z",
			pid: 4321,
			boot_id: BOOT,
		});
		assert.equal(statSync(path).mode & 0o777, 0o600);
		assert.deepEqual(readdirSync(join(root, "state")), ["heartbeat.json"]);
	} finally {
		clean();
	}
});

test("a leftover from a crash costs one round, then beats go on", () => {
	const { root, clean } = folder();
	try {
		const path = join(root, "heartbeat.json");
		writeHeartbeat(path, { observed_at: "first", pid: 7, boot_id: BOOT });
		writeFileSync(join(root, ".heartbeat-7.tmp"), '{"observed_at":"ha');
		const warnings: string[] = [];
		const beat = heartbeatWriter(path, (line) => warnings.push(line), () => BOOT, 7);
		beat(new Date(1000));
		assert.equal(JSON.parse(readFileSync(path, "utf8")).observed_at, "first");
		beat(new Date(2000));
		assert.equal(JSON.parse(readFileSync(path, "utf8")).observed_at, new Date(2000).toISOString());
		assert.equal(warnings.length, 1);
	} finally {
		clean();
	}
});

test("a failing write warns once, never throws, and warns again after a recovery", () => {
	const { root, clean } = folder();
	try {
		const blocked = join(root, "blocked");
		mkdirSync(blocked);
		const path = join(blocked, "heartbeat.json");
		mkdirSync(path);
		const warnings: string[] = [];
		const beat = heartbeatWriter(path, (line) => warnings.push(line), () => BOOT, 7);
		beat(new Date());
		beat(new Date());
		assert.equal(warnings.length, 1);
		rmSync(path, { recursive: true });
		beat(new Date());
		assert.equal(existsSync(path), true);
		rmSync(path);
		mkdirSync(path);
		beat(new Date());
		assert.equal(warnings.length, 2);
	} finally {
		clean();
	}
});

test("the path defaults to the state file's folder and never is the state file", () => {
	assert.equal(heartbeatPath("/a/b/state.json"), "/a/b/heartbeat.json");
	assert.equal(heartbeatPath("/a/b/state.json", "/c/beat.json"), "/c/beat.json");
	assert.throws(() => heartbeatPath("/a/b/state.json", "/a/b/../b/state.json"), /state file/);
});

test("this machine gives a boot id that stays the same", () => {
	assert.equal(readBootId(), readBootId());
});

test("the real loop beats while it turns, stops when frozen, and goes on after", { timeout: 40_000 }, async () => {
	const { root, clean } = folder();
	const children: ChildProcess[] = [];
	const start = (name: string, ...flags: string[]) => {
		const state = join(root, name, "state.json");
		for (const dir of [".claude/projects", ".codex/sessions"]) mkdirSync(join(root, "home", dir), { recursive: true });
		const child = spawn(process.execPath, [
			"--experimental-strip-types", fileURLToPath(new URL("./main.ts", import.meta.url)),
			"--interval", "0.1", "--adapter", join(root, "no-adapter"), "--receipts", join(root, "receipts"),
			"--state", state, ...flags,
		], { env: { HOME: join(root, "home"), PATH: process.env.PATH ?? "" }, stdio: "ignore" });
		children.push(child);
		return { child, beat: join(root, name, "heartbeat.json") };
	};
	const time = (path: string) => (JSON.parse(readFileSync(path, "utf8")) as { observed_at: string }).observed_at;
	const until = async (what: string, condition: () => boolean) => {
		const deadline = Date.now() + 10_000;
		while (!condition()) {
			if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
			await pause(20);
		}
	};
	const closed = (child: ChildProcess) => new Promise<number | null>((done) => {
		if (child.exitCode !== null || child.signalCode !== null) done(child.exitCode);
		else child.once("close", (code) => done(code));
	});
	try {
		const loop = start("loop");
		const quiet = start("quiet", "--dry-run");
		const once = start("once", "--once");
		await until("first beat", () => existsSync(loop.beat));
		const first = time(loop.beat);
		await until("the time moves", () => time(loop.beat) !== first);
		assert.equal(JSON.parse(readFileSync(loop.beat, "utf8")).pid, loop.child.pid);

		loop.child.kill("SIGSTOP");
		await pause(200);
		const frozen = time(loop.beat);
		await pause(700);
		assert.equal(time(loop.beat), frozen, "a frozen loop must not beat");
		loop.child.kill("SIGCONT");
		await until("beats after the freeze", () => time(loop.beat) !== frozen);

		loop.child.kill("SIGKILL");
		await closed(loop.child);
		assert.ok(time(loop.beat), "a killed loop leaves a whole file");

		await closed(once.child);
		assert.equal(existsSync(once.beat), false, "--once must not beat");
		assert.equal(existsSync(quiet.beat), false, "--dry-run must not beat");
	} finally {
		for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		await Promise.all(children.map(closed));
		clean();
	}
});
