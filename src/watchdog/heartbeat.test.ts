import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
	chmodSync, closeSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync,
	renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync, writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { heartbeatPath, heartbeatWriter, noBeatBecause, readBootId, writeWhole } from "./heartbeat.ts";

const BOOT = "00000000-0000-4000-8000-000000000000";
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

function folder(): { root: string; clean: () => void } {
	const root = mkdtempSync(join(tmpdir(), "watchdog-heartbeat-"));
	return { root, clean: () => rmSync(root, { recursive: true, force: true }) };
}

test("a beat holds the time, the process id and the boot id, and nothing else", () => {
	const { root, clean } = folder();
	try {
		const state = join(root, "state", "state.json");
		const path = heartbeatPath(state);
		heartbeatWriter(state, assert.fail, () => BOOT, 4321)(new Date("2026-12-24T20:00:00Z"));
		assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), {
			observed_at: "2026-12-24T20:00:00.000Z",
			pid: 4321,
			boot_id: BOOT,
		});
		assert.equal(statSync(path).mode & 0o777, 0o600);
		assert.deepEqual(readdirSync(join(root, "state")), ["state.json.heartbeat"]);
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
		const beat = heartbeatWriter(join(root, "state.json"), assert.fail, () => BOOT, 7);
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
		const state = join(blocked, "state.json");
		const path = heartbeatPath(state);
		mkdirSync(path);
		const warnings: string[] = [];
		const beat = heartbeatWriter(state, (line) => warnings.push(line), () => BOOT, 7);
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
		const aliased = join(root, "alias", "state.json");
		const path = heartbeatPath(aliased);
		assert.equal(path, join(root, "alias", "state.json.heartbeat"));
		heartbeatWriter(aliased, assert.fail, () => BOOT, 7)(new Date());
		for (const file of others) assert.equal(readFileSync(file, "utf8"), "kept");
		assert.equal(readdirSync(real).length, others.length + 1);
	} finally {
		clean();
	}
});

/** One beat, and what the writer had to say about it. */
function beatOnce(state: string): string[] {
	const warnings: string[] = [];
	heartbeatWriter(state, (line) => warnings.push(line), () => BOOT, 7)(new Date());
	return warnings;
}

test("only an earlier heartbeat or an empty file is written over", () => {
	const { root, clean } = folder();
	try {
		const state = join(root, "state.json");
		const path = heartbeatPath(state);
		const good = { observed_at: "2026-12-24T20:00:00.000Z", pid: 1, boot_id: BOOT };
		const foreign: unknown[] = [
			{ version: 1, alerts: { a: 1 } }, { ...good, more: 1 }, [], null, { "boot_id,observed_at,pid": 1 },
			{ ...good, pid: 0 }, { ...good, pid: "1" }, { ...good, pid: 1.5 }, { ...good, boot_id: "y" },
			{ ...good, observed_at: "x" }, { ...good, observed_at: "2026-12-24" }, { ...good, observed_at: 1 },
		];
		for (const kept of foreign.map((value) => JSON.stringify(value))) {
			writeFileSync(path, kept);
			assert.match(beatOnce(state).join(), /left alone/, kept);
			assert.equal(readFileSync(path, "utf8"), kept);
		}
		for (const earlier of ["", JSON.stringify(good), `${JSON.stringify(good).padEnd(900)}\n`]) {
			writeFileSync(path, earlier);
			assert.deepEqual(beatOnce(state), []);
			assert.equal(JSON.parse(readFileSync(path, "utf8")).pid, 7);
			assert.equal(statSync(path).size, 192);
		}
		assert.deepEqual(readdirSync(root), ["state.json.heartbeat"]);
	} finally {
		clean();
	}
});

test("no heartbeat when the state file is a link, wherever it leads", () => {
	const { root, clean } = folder();
	try {
		const state = join(root, "state.json");
		const path = heartbeatPath(state);
		for (const target of [path, "state.json.heartbeat", "STATE.json.heartbeat", state, join(root, "elsewhere")]) {
			symlinkSync(target, state);
			assert.match(beatOnce(state).join(), /is a link/, target);
			assert.deepEqual(readdirSync(root), ["state.json"], target);
			rmSync(state);
		}
		// The path is read as the state file's own code reads it, however it is spelled.
		mkdirSync(join(root, "real", "deep"), { recursive: true });
		symlinkSync(join(root, "real", "deep"), join(root, "alias"));
		symlinkSync(path, state);
		for (const spelling of [`${state}/`, `${root}/alias/../state.json`, `${root}/./state.json`]) {
			assert.match(beatOnce(spelling).join(), /is a link/, spelling);
			assert.equal(existsSync(path), false, spelling);
		}
		rmSync(state);
		writeFileSync(path, "");
		linkSync(path, state);
		assert.match(beatOnce(state).join(), /left alone/);
		assert.equal(readFileSync(path, "utf8"), "");
	} finally {
		clean();
	}
});

test("a write in pieces is finished, and one that cannot be finished leaves an empty file", () => {
	const { root, clean } = folder();
	const file = openSync(join(root, "beat"), "w+");
	const content = () => {
		const bytes = Buffer.alloc(100);
		return bytes.toString("utf8", 0, readSync(file, bytes, 0, bytes.length, 0));
	};
	try {
		const inPieces = ((to: number, bytes: Buffer, from: number, length: number, at: number) =>
			writeSync(to, bytes, from, Math.min(length, 5), at)) as typeof writeSync;
		writeWhole(file, "a whole beat\n", inPieces);
		assert.equal(content(), "a whole beat\n");
		for (const last of [() => 0, () => { throw new Error("no space"); }]) {
			let calls = 0;
			const stops = ((to: number, bytes: Buffer, from: number, length: number, at: number) =>
				(calls += 1) > 1 ? last() : inPieces(to, bytes, from, length, at)) as typeof writeSync;
			assert.throws(() => writeWhole(file, "another beat\n", stops), /no more|no space/);
			assert.equal(content(), "");
		}
	} finally {
		closeSync(file);
		clean();
	}
});

test("a file put at the path between two rounds is never touched", () => {
	const { root, clean } = folder();
	try {
		const state = join(root, "state.json");
		const path = heartbeatPath(state);
		const warnings: string[] = [];
		const beat = heartbeatWriter(state, (line) => warnings.push(line), () => BOOT, 7);
		beat(new Date(1000));
		const foreign = "not ours\n".repeat(200);
		const other = join(root, "other");
		const ways: Record<string, () => void> = {
			"moved there": () => { writeFileSync(other, foreign); renameSync(other, path); },
			"written into the same file": () => writeFileSync(path, foreign),
		};
		for (const [way, put] of Object.entries(ways)) {
			put();
			beat(new Date(2000));
			beat(new Date(3000));
			assert.equal(readFileSync(path, "utf8"), foreign, way);
			assert.equal(warnings.splice(0).length, 1, way);
			rmSync(path);
			beat(new Date(3500));
			assert.equal(JSON.parse(readFileSync(path, "utf8")).pid, 7);
		}
		// A second name given to the file is not written through either.
		linkSync(path, other);
		const copy = readFileSync(other, "utf8");
		beat(new Date(3800));
		assert.equal(readFileSync(other, "utf8"), copy);
		rmSync(other);
		beat(new Date(4000));
		assert.equal(JSON.parse(readFileSync(path, "utf8")).observed_at, new Date(4000).toISOString());
		assert.deepEqual(readdirSync(root), ["state.json.heartbeat"]);
	} finally {
		clean();
	}
});

test("a link, a pipe or a huge file at the path is left alone without waiting", () => {
	const { root, clean } = folder();
	try {
		const state = join(root, "state.json");
		const path = heartbeatPath(state);
		const beside = join(root, "beside");
		const strange: Record<string, () => void> = {
			"dangling link": () => symlinkSync(join(root, "nowhere"), path),
			"link to an empty file": () => { writeFileSync(beside, ""); symlinkSync(beside, path); },
			"link to a device": () => symlinkSync("/dev/null", path),
			pipe: () => { execFileSync("mkfifo", [path]); },
			"huge file": () => { writeFileSync(path, ""); truncateSync(path, 2 ** 30); },
			"blank lines": () => writeFileSync(path, "\n \n"),
			"second name of a file": () => { writeFileSync(beside, ""); linkSync(beside, path); },
		};
		// In a process of its own: a writer that waits for the pipe is ended after five seconds.
		const program = `
			import { heartbeatWriter } from ${JSON.stringify(new URL("./heartbeat.ts", import.meta.url).href)};
			heartbeatWriter(process.argv[1], (line) => console.log(line), () => "${BOOT}", 7)(new Date());
		`;
		for (const [name, make] of Object.entries(strange)) {
			make();
			const before = lstatSync(path);
			const said = execFileSync(process.execPath, [
				"--experimental-strip-types", "--input-type=module", "--eval", program, state,
			], { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"] });
			assert.equal(said.trim().split("\n").length, 1, name);
			assert.match(said, /cannot write heartbeat/, name);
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

test("only a round that succeeded with both session folders beats", () => {
	assert.equal(noBeatBecause("succeeded"), undefined);
	assert.equal(noBeatBecause("succeeded", []), undefined);
	assert.match(noBeatBecause("succeeded", ["/a", "/b"]) ?? "", /cannot be listed: \/a, \/b$/);
	for (const state of ["partial", "failed", "skipped"]) assert.match(noBeatBecause(state) ?? "", new RegExp(`ended ${state}`));
});

test("the real loop does not beat after a round that missed something, and says so once", { timeout: 90_000, skip: process.getuid?.() === 0 }, async () => {
	const { root, clean } = folder();
	const children: { child: ChildProcess; closed: Promise<void> }[] = [];
	const start = (name: string, ...flags: string[]) => {
		const home = join(root, name), codex = join(home, ".codex", "sessions"), projects = join(home, ".claude", "projects");
		for (const dir of [codex, join(projects, "fixture")]) mkdirSync(dir, { recursive: true });
		const state = join(home, "state.json");
		const child = spawn(process.execPath, [
			"--experimental-strip-types", fileURLToPath(new URL("./main.ts", import.meta.url)), "--interval", "0.1",
			"--adapter", join(root, "no-adapter"), "--receipts", join(root, "receipts"), "--state", state, ...flags,
		], { env: { HOME: home, PATH: process.env.PATH ?? "" }, stdio: ["ignore", "pipe", "pipe"] });
		children.push({ child, closed: new Promise<void>((done) => child.once("close", () => done())) });
		const run = { codex, project: join(projects, "fixture"), beat: `${state}.heartbeat`, errors: "", rounds: 0 };
		createInterface({ input: child.stdout }).on("line", (line) => { if (line.startsWith("automation_completion: ")) run.rounds += 1; });
		child.stderr.on("data", (chunk) => { run.errors += chunk; });
		return run;
	};
	const until = async (what: string, condition: () => boolean) => {
		const deadline = Date.now() + 20_000;
		while (!condition()) {
			if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
			await pause(20);
		}
	};
	try {
		const loop = start("loop"), dry = start("dry", "--dry-run");
		const text = () => existsSync(loop.beat) ? readFileSync(loop.beat, "utf8") : "";
		const count = (words: string) => loop.errors.split(words).length - 1;
		await until("a beat with empty folders", () => text() !== "");
		await until("a dry round", () => dry.rounds > 0);
		let said = 0;
		for (const [words, hide, show] of [
			["cannot be listed", (run: typeof loop) => rmSync(run.codex, { recursive: true }), (run: typeof loop) => mkdirSync(run.codex)],
			["the round ended partial", (run: typeof loop) => chmodSync(run.project, 0), (run: typeof loop) => chmodSync(run.project, 0o700)],
		] as const) {
			for (const run of [loop, dry]) hide(run);
			await until(`${words} is noticed`, () => count(`no heartbeat while`) > said);
			assert.equal(count(words) > 0, true);
			const old = text(), at = loop.rounds, dryAt = dry.rounds;
			await until("three more rounds", () => loop.rounds > at + 3 && dry.rounds > dryAt + 3);
			assert.equal(text(), old, `${words}: must not beat`);
			said += 1;
			assert.equal(count("no heartbeat while"), said, "said once");
			for (const run of [loop, dry]) show(run);
			await until("beats again and says so", () => text() !== old && count("heartbeat goes on") === said);
		}
		// The folder is back, but the beat cannot be written yet: that is no recovery.
		rmSync(loop.codex, { recursive: true });
		await until("the missing folder is noticed", () => count("no heartbeat while") > said);
		const stale = text();
		chmodSync(loop.beat, 0o400);
		mkdirSync(loop.codex);
		await until("the write fails", () => count("cannot write heartbeat") === 1);
		const failedAt = loop.rounds;
		await until("three more rounds without a write", () => loop.rounds > failedAt + 3);
		assert.equal(text(), stale, "the file stayed old");
		assert.equal(count("heartbeat goes on"), said, "no recovery before a write succeeds");
		chmodSync(loop.beat, 0o600);
		said += 1;
		await until("the write succeeds and is said", () => text() !== stale && count("heartbeat goes on") >= said);
		const wroteAt = loop.rounds;
		await until("three more rounds with a write", () => loop.rounds > wroteAt + 3);
		assert.equal(count("heartbeat goes on"), said, "the recovery is said once");
		assert.equal(count("no heartbeat while"), said, "the stop is said once");
		const dryAt = dry.rounds;
		await until("a dry round after that", () => dry.rounds > dryAt + 1);
		assert.doesNotMatch(dry.errors, /heartbeat/, "a dry run has no heartbeat to speak of");
	} finally {
		for (const { child, closed } of children) { child.kill("SIGKILL"); await closed; }
		clean();
	}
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
		const run = { child, state, beat: `${state}.heartbeat`, rounds: 0, failed: 0, stops: 0, recoveries: 0 };
		createInterface({ input: child.stdout }).on("line", (line) => {
			if (line.startsWith("automation_completion: ")) run.rounds += 1;
		});
		createInterface({ input: child.stderr }).on("line", (line) => {
			if (line.startsWith("watchdog: tick crashed")) run.failed += 1;
			if (line.startsWith("watchdog: no heartbeat while")) run.stops += 1;
			if (line === "watchdog: heartbeat goes on") run.recoveries += 1;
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
		await until("first beat", () => existsSync(loop.beat) && readFileSync(loop.beat, "utf8") !== "");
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
		assert.deepEqual([loop.stops, loop.recoveries], [1, 0], "crashed rounds say once that the beat stopped");
		rmSync(lock);
		await until("beats after the lock is gone", () => time(loop.beat) !== before);
		await until("the recovery is said", () => loop.recoveries > 0);
		const after = loop.rounds;
		await until("three more rounds", () => loop.rounds > after + 3);
		assert.deepEqual([loop.stops, loop.recoveries], [1, 1], "one stop and one recovery");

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
