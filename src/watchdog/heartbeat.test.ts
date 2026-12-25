import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
	existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync,
	truncateSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { heartbeatPath, heartbeatWriter, readBootId } from "./heartbeat.ts";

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

test("leftovers and strange files beside the beat are neither used nor removed", () => {
	const { root, clean } = folder();
	try {
		const path = join(root, "state.json.heartbeat");
		const strange = [`${path}.tmp`, `${path}.7.tmp`, join(root, ".heartbeat-7.tmp")];
		for (const file of strange) writeFileSync(file, "not ours");
		const beat = heartbeatWriter(path, assert.fail, () => BOOT, 7);
		beat(new Date(1000));
		beat(new Date(2000));
		assert.equal(JSON.parse(readFileSync(path, "utf8")).observed_at, new Date(2000).toISOString());
		for (const file of strange) assert.equal(readFileSync(file, "utf8"), "not ours");
		assert.equal(readdirSync(root).length, strange.length + 1);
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

test("the beat has its own name beside the state file, its lock and its stage", () => {
	const { root, clean } = folder();
	try {
		const real = join(root, "real");
		mkdirSync(real);
		symlinkSync(real, join(root, "alias"));
		const state = join(real, "state.json");
		const others = [state, `${state}.lock`, `${state}.owned-stage.tmp`];
		for (const file of others) writeFileSync(file, "kept");
		const path = heartbeatPath(join(root, "alias", "state.json"));
		assert.equal(path, join(root, "alias", "state.json.heartbeat"));
		heartbeatWriter(path, assert.fail, () => BOOT, 7)(new Date());
		for (const file of others) assert.equal(readFileSync(file, "utf8"), "kept");
		assert.equal(readdirSync(real).length, others.length + 1);
	} finally {
		clean();
	}
});

test("a file that is not a heartbeat is never replaced", () => {
	const { root, clean } = folder();
	try {
		const path = join(root, "state.json.heartbeat");
		symlinkSync(path, join(root, "state.json"));
		for (const kept of ['{"version":1,"alerts":{"a":1}}', '{"observed_at":"x","pid":1,"boot_id":"y","more":1}', "[]", "null"]) {
			writeFileSync(path, kept);
			const warnings: string[] = [];
			heartbeatWriter(path, (line) => warnings.push(line), () => BOOT, 7)(new Date());
			assert.equal(readFileSync(path, "utf8"), kept);
			assert.match(warnings.join(), /left alone/);
			assert.equal(readdirSync(root).length, 2, "no staging file stays behind");
		}
		writeFileSync(path, "");
		heartbeatWriter(path, assert.fail, () => BOOT, 7)(new Date());
		assert.equal(JSON.parse(readFileSync(path, "utf8")).pid, 7);
	} finally {
		clean();
	}
});

test("a link, a pipe or a huge file at the path is left alone without waiting", { timeout: 5_000 }, () => {
	const { root, clean } = folder();
	try {
		const path = join(root, "state.json.heartbeat");
		const beside = join(root, "beside");
		const strange: Record<string, () => void> = {
			"dangling link": () => symlinkSync(join(root, "nowhere"), path),
			"link to an empty file": () => { writeFileSync(beside, ""); symlinkSync(beside, path); },
			"link to a device": () => symlinkSync("/dev/null", path),
			pipe: () => { execFileSync("mkfifo", [path]); },
			"huge file": () => { writeFileSync(path, ""); truncateSync(path, 2 ** 30); },
			"blank lines": () => writeFileSync(path, "\n \n"),
		};
		for (const [name, make] of Object.entries(strange)) {
			make();
			const before = lstatSync(path);
			const warnings: string[] = [];
			heartbeatWriter(path, (line) => warnings.push(line), () => BOOT, 7)(new Date());
			assert.equal(warnings.length, 1, name);
			assert.deepEqual([lstatSync(path).ino, lstatSync(path).size], [before.ino, before.size], name);
			rmSync(path);
			rmSync(beside, { force: true });
			assert.deepEqual(readdirSync(root), [], `${name}: nothing stays behind`);
		}
	} finally {
		clean();
	}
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
		], { env: { HOME: join(root, "home"), PATH: process.env.PATH ?? "" }, stdio: ["ignore", "pipe", "pipe"] });
		children.push(child);
		const run = { child, state, beat: `${state}.heartbeat`, rounds: 0, failed: 0 };
		createInterface({ input: child.stdout }).on("line", (line) => {
			if (line.startsWith("automation_completion: ")) run.rounds += 1;
		});
		createInterface({ input: child.stderr }).on("line", (line) => {
			if (line.startsWith("watchdog: tick crashed")) run.failed += 1;
		});
		return run;
	};
	const time = (path: string) => (JSON.parse(readFileSync(path, "utf8")) as { observed_at: string }).observed_at;
	const until = async (what: string, condition: () => boolean) => {
		const deadline = Date.now() + 10_000;
		while (!condition()) {
			if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
			await pause(20);
		}
	};
	const holdLock = (path: string) => {
		try {
			writeFileSync(path, "held by the test", { flag: "wx" });
			return true;
		} catch {
			return false; // a round is using it right now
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

		// A lock held by a live process makes every round crash while the loop goes on.
		const lock = `${loop.state}.lock`;
		const failures = loop.failed;
		await until("the lock is taken", () => holdLock(lock));
		await until("a crashed round", () => loop.failed > failures);
		const before = time(loop.beat);
		await until("three more crashed rounds", () => loop.failed > failures + 3);
		assert.equal(time(loop.beat), before, "a crashed round must not beat");
		rmSync(lock);
		await until("beats after the lock is gone", () => time(loop.beat) !== before);

		loop.child.kill("SIGKILL");
		await closed(loop.child);
		assert.ok(time(loop.beat), "a killed loop leaves a whole file");

		assert.equal(await closed(once.child), 0);
		assert.equal(once.rounds, 1);
		assert.equal(existsSync(once.beat), false, "--once must not beat");
		await until("two finished dry-run rounds", () => quiet.rounds >= 2);
		assert.equal(existsSync(quiet.beat), false, "--dry-run must not beat");
	} finally {
		for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		await Promise.all(children.map(closed));
		clean();
	}
});
