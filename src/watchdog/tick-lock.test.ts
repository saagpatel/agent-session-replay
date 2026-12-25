import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { acquireTickLock } from "./tick-lock.ts";

const AT = "2026-01-02T03:04:05.000Z";
const TOKEN = "00000000-0000-4000-8000-000000000001";
const lockText = (fields: Record<string, unknown>) => `${JSON.stringify({ pid: 5, startedAt: AT, token: TOKEN, ...fields })}\n`;
const LEFT = lockText({ guarded: true });
const OWNED = /already owns state path/;
const MODULE = JSON.stringify(new URL("./tick-lock.ts", import.meta.url).href);
const NODE = ["--experimental-strip-types", "--input-type=module", "-e"];

function folder(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "watchdog-tick-lock-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const state = join(root, "state.json");
	return { root, state, lock: `${state}.lock`, guard: join(`${state}.guard`, "db") };
}

function quiet(t: TestContext): string[] {
	const logged: string[] = [];
	t.mock.method(console, "error", (line: string) => logged.push(line));
	return logged;
}

/** Another process tries to run a tick, and says how that went. */
function otherProcess(state: string): string {
	const run = spawnSync(process.execPath, [...NODE, `import { acquireTickLock } from ${MODULE};
try { acquireTickLock(process.env.STATE)(); console.log("entered"); } catch (error) { console.log(error.message); }`],
	{ env: { STATE: state, PATH: process.env.PATH ?? "" }, encoding: "utf8", timeout: 30_000 });
	return run.stdout.trim();
}

/** What an earlier release does to enter: it creates the lock file, or fails when there is one. */
function earlierRelease(lock: string): boolean {
	try {
		writeFileSync(lock, lockText({ pid: 6 }), { flag: "wx" });
		return true;
	} catch {
		return false;
	}
}

test("during a tick nobody else enters, neither this release nor an earlier one", (t) => {
	const { root, state, lock, guard } = folder(t);
	const release = acquireTickLock(state);
	assert.deepEqual(readdirSync(root).sort(), ["state.json.guard", "state.json.lock"], "no draft and no journal");
	assert.equal(JSON.parse(readFileSync(lock, "utf8")).pid, process.pid);
	assert.throws(() => acquireTickLock(state), OWNED);
	assert.match(otherProcess(state), OWNED);
	assert.equal(earlierRelease(lock), false);
	release();
	assert.deepEqual(readdirSync(root), ["state.json.guard"]);
	assert.equal(statSync(guard).size, 0);
	assert.equal(otherProcess(state), "entered");
});

test("a leftover lock is replaced, and nobody gets in between the steps", (t) => {
	const { state, lock } = folder(t);
	const logged = quiet(t);
	writeFileSync(lock, LEFT);
	const seen: string[] = [];
	const release = acquireTickLock(state, (name) => {
		seen.push(name);
		assert.match(otherProcess(state), OWNED, `another watchdog must stay out: ${name}`);
		if (name === "found") {
			assert.equal(earlierRelease(lock), false);
			assert.equal(readFileSync(lock, "utf8"), LEFT, "nobody replaced what is about to be removed");
		}
	});
	assert.deepEqual(seen, ["found", "removed"]);
	assert.equal(JSON.parse(readFileSync(lock, "utf8")).pid, process.pid);
	assert.equal(logged.length, 1);
	assert.match(logged[0]!, /process 5 left behind/);
	release();
	assert.equal(existsSync(lock), false);
});

test("an earlier release that enters right after the removal keeps its lock", (t) => {
	const { root, state, lock } = folder(t);
	quiet(t);
	writeFileSync(lock, LEFT);
	assert.throws(() => acquireTickLock(state, (name) => { if (name === "removed") assert.equal(earlierRelease(lock), true); }), OWNED);
	assert.equal(JSON.parse(readFileSync(lock, "utf8")).pid, 6);
	assert.deepEqual(readdirSync(root).sort(), ["state.json.guard", "state.json.lock"]);
	rmSync(lock);
	assert.equal(otherProcess(state), "entered", "the guard is free after a failed attempt");
});

for (const [name, contents] of [
	["of an earlier release", lockText({})],
	["with only a process id", '{"pid":5}'],
	["with only a process id and the mark", '{"pid":5,"guarded":true}'],
	["with an impossible process id", lockText({ guarded: true, pid: -1 })],
	["with a strange time", lockText({ guarded: true, startedAt: "yesterday" })],
	["with a strange token", lockText({ guarded: true, token: "t" })],
	["with one field too many", lockText({ guarded: true, more: 1 })],
	["with a different mark", lockText({ guarded: "true" })],
	["that is empty", ""],
	["that is no JSON", "something else"],
	["that is too large", LEFT + " ".repeat(2000)],
] as const) {
	test(`a lock ${name} stays and stops the tick`, (t) => {
		const { state, lock } = folder(t);
		const logged = quiet(t);
		writeFileSync(lock, contents);
		assert.throws(() => acquireTickLock(state), /already owns state path|is not a lock/);
		assert.equal(readFileSync(lock, "utf8"), contents);
		assert.deepEqual(logged, []);
	});
}

test("a link or a pipe at either path stops the tick at once and stays", { timeout: 60_000 }, (t) => {
	for (const which of ["lock", "guard"] as const) {
		const { root, state, ...paths } = folder(t);
		const target = join(root, "target");
		mkdirSync(`${state}.guard`);
		writeFileSync(target, which === "lock" ? LEFT : "");
		symlinkSync(target, paths[which]);
		assert.notEqual(otherProcess(state), "entered");
		assert.ok(existsSync(paths[which]) && existsSync(target));
		rmSync(paths[which]);
		assert.equal(spawnSync("mkfifo", [paths[which]]).status, 0);
		assert.match(otherProcess(state), /left alone/); // empty when it hangs until the time limit
		assert.ok(statSync(paths[which]).isFIFO());
	}
});

test("a guard path with something else in it is left alone", (t) => {
	const { root, state, guard, lock } = folder(t);
	mkdirSync(`${state}.guard`);
	writeFileSync(guard, "notes");
	assert.throws(() => acquireTickLock(state), /left alone/);
	assert.equal(readFileSync(guard, "utf8"), "notes");
	assert.equal(existsSync(lock), false);
	for (const make of [
		(path: string) => writeFileSync(path, "notes"),
		(path: string) => symlinkSync(root, path),
	]) {
		rmSync(`${state}.guard`, { recursive: true });
		make(`${state}.guard`);
		assert.throws(() => acquireTickLock(state), /left alone/);
		assert.equal(existsSync(lock), false);
		assert.equal(existsSync(join(root, "db")), false);
	}
});

for (const ending of ["-journal", "-wal", "-shm"]) {
	test(`a file that SQLite would take for its own (${ending}) keeps its content`, (t) => {
		const { state, guard } = folder(t);
		const beside = `${state}.guard${ending}`; // next to the folder it is nobody's business
		writeFileSync(beside, "notes");
		acquireTickLock(state)();
		assert.equal(readFileSync(beside, "utf8"), "notes");
		writeFileSync(`${guard}${ending}`, "notes");
		assert.throws(() => acquireTickLock(state), /left alone/);
		assert.equal(readFileSync(`${guard}${ending}`, "utf8"), "notes");
	});
}

test("another file in the guard folder, as the Finder leaves one, is no obstacle", (t) => {
	const { state } = folder(t);
	mkdirSync(`${state}.guard`);
	writeFileSync(join(`${state}.guard`, ".DS_Store"), "x");
	acquireTickLock(state)();
	assert.deepEqual(readdirSync(`${state}.guard`).sort(), [".DS_Store", "db"]);
});

test("a state file with a very long name works", (t) => {
	const { root } = folder(t);
	const name = "s".repeat(220);
	const release = acquireTickLock(join(root, name));
	assert.deepEqual(readdirSync(root).sort(), [`${name}.guard`, `${name}.lock`]);
	release();
});

test("a draft name that is taken stays as it is", (t) => {
	const { root, state, lock } = folder(t);
	const taken = join(root, `.lock-${TOKEN}`);
	writeFileSync(taken, "notes");
	t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
	t.mock.method(crypto, "randomUUID", () => TOKEN);
	syncBuiltinESMExports();
	assert.throws(() => acquireTickLock(state), /EEXIST/);
	assert.equal(readFileSync(taken, "utf8"), "notes");
	assert.equal(existsSync(lock), false);
});

test("a frozen owner keeps its lock, a killed one loses it", { timeout: 60_000 }, async (t) => {
	const { state, lock } = folder(t);
	const owner: ChildProcess = spawn(process.execPath, [...NODE, `import { acquireTickLock } from ${MODULE};
const release = acquireTickLock(process.env.STATE);
console.log("locked");
setInterval(() => release, 1000);`], { env: { STATE: state, PATH: process.env.PATH ?? "" }, stdio: ["ignore", "pipe", "ignore"] });
	const closed = new Promise<void>((done) => owner.once("close", () => done()));
	t.after(async () => { owner.kill("SIGKILL"); await closed; });
	await new Promise<void>((ready, failed) => {
		owner.stdout!.once("data", () => ready());
		owner.once("close", () => failed(new Error("the owner ended early")));
	});
	owner.kill("SIGSTOP");
	assert.throws(() => acquireTickLock(state), OWNED);
	assert.equal(JSON.parse(readFileSync(lock, "utf8")).pid, owner.pid);
	owner.kill("SIGKILL");
	await closed;
	const logged = quiet(t);
	const release = acquireTickLock(state);
	assert.match(logged.join(), new RegExp(`process ${owner.pid} left behind`));
	release();
	assert.equal(existsSync(lock), false);
});

test("a tick that lost its lock file says so and still frees the guard", (t) => {
	const { state, lock } = folder(t);
	const release = acquireTickLock(state);
	writeFileSync(lock, lockText({ pid: 6 }));
	assert.throws(release, /lost state lock ownership/);
	assert.equal(JSON.parse(readFileSync(lock, "utf8")).pid, 6);
	rmSync(lock);
	acquireTickLock(state)();
});

test("a folder that takes no lock file frees the guard again", { skip: process.getuid?.() === 0 }, (t) => {
	const { root, state } = folder(t);
	acquireTickLock(state)(); // the guard exists from now on
	chmodSync(root, 0o500);
	try {
		assert.throws(() => acquireTickLock(state), /EACCES/);
	} finally {
		chmodSync(root, 0o700);
	}
	acquireTickLock(state)();
});
