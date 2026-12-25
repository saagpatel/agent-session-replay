import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readBootId } from "./heartbeat.ts";
import { acquireTickLock } from "./tick-lock.ts";

const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const NOW = { host: "fixture", boot_id: id(2) };
const lockText = (change: Record<string, unknown> = {}) =>
	`${JSON.stringify({ pid: 5, startedAt: "2026-01-02T03:04:05.000Z", token: id(3), host: "fixture", boot_id: id(1), ...change })}\n`;
const OLD = lockText();
const STAYS = /already owns state path.*pause the watchdog's job, make sure no round is running on any machine .*, then delete \S*state\.json\.lock( and \S*state\.json\.lock\.old)?$/;

function folder(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "watchdog-tick-lock-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const logged: string[] = [];
	t.mock.method(console, "error", (line: string) => logged.push(line));
	return { root, state: join(root, "state.json"), lock: join(root, "state.json.lock"), logged };
}

/** Runs `act` once, just before the code under test makes the given call. */
function before(t: TestContext, name: "linkSync" | "unlinkSync", at: (path: string) => boolean, act: () => void): void {
	const real = fs[name] as (...args: unknown[]) => void;
	let done = false;
	const undo = () => { t.mock.restoreAll(); syncBuiltinESMExports(); };
	t.after(undo);
	t.mock.method(fs, name, (...args: unknown[]) => {
		if (!done && at(String(args[0]))) { done = true; act(); }
		real(...args);
	});
	syncBuiltinESMExports();
}

test("a lock from before the restart is removed once, with one log line", (t) => {
	const { root, state, lock, logged } = folder(t);
	writeFileSync(lock, OLD);
	const release = acquireTickLock(state, NOW);
	assert.equal(JSON.parse(readFileSync(lock, "utf8")).boot_id, NOW.boot_id);
	assert.deepEqual(readdirSync(root), ["state.json.lock"]);
	assert.equal(logged.length, 1);
	assert.match(logged[0]!, /process 5 from before the last restart/);
	release();
	assert.deepEqual(readdirSync(root), []);
});

test("without a given boot the lock names this start of this machine", (t) => {
	const { state, lock } = folder(t);
	const release = acquireTickLock(state);
	const { pid, host, boot_id } = JSON.parse(readFileSync(lock, "utf8"));
	assert.deepEqual({ pid, host, boot_id }, { pid: process.pid, host: hostname(), boot_id: readBootId() });
	assert.throws(() => acquireTickLock(state), STAYS);
	release();
});

for (const [name, contents, now] of [
	["of this boot, although its process is gone", lockText({ boot_id: id(2), pid: 2 ** 22 + 1 }), NOW],
	["of another machine", lockText({ host: "other" }), NOW],
	["of an earlier release", lockText({ host: undefined, boot_id: undefined }), NOW],
	["with a strange boot id", lockText({ boot_id: "before" }), NOW],
	["without a process id", lockText({ pid: undefined }), NOW],
	["without a token", lockText({ token: undefined }), NOW],
	["that is empty", "", NOW],
	["that is null", "null", NOW],
	["that is no JSON", "something else", NOW],
	["that is too large", OLD + " ".repeat(2000), NOW],
	["when the system does not say which boot this is", OLD, null],
] as const) {
	test(`a lock ${name} stays, and the message says what to do`, (t) => {
		const { root, state, lock, logged } = folder(t);
		writeFileSync(lock, contents);
		assert.throws(() => acquireTickLock(state, now), STAYS);
		assert.equal(readFileSync(lock, "utf8"), contents);
		assert.deepEqual(readdirSync(root), ["state.json.lock"]);
		assert.deepEqual(logged, []);
	});
}

test("the slower of two ticks that found the same old lock leaves the faster one's lock alone", (t) => {
	const { root, state, lock } = folder(t);
	writeFileSync(lock, OLD);
	let release: (() => void) | undefined;
	// The slow tick has judged the old lock. Before it claims it, the fast one is through.
	before(t, "linkSync", (path) => path === lock, () => { release = acquireTickLock(state, NOW); });
	assert.throws(() => acquireTickLock(state, NOW), STAYS);
	assert.equal(JSON.parse(readFileSync(lock, "utf8")).pid, process.pid);
	assert.deepEqual(readdirSync(root), ["state.json.lock"]);
	release!();
	assert.equal(existsSync(lock), false);
});

test("while one tick removes an old lock, another one stays out", (t) => {
	const { state, lock, logged } = folder(t);
	writeFileSync(lock, OLD);
	let tried = false;
	before(t, "unlinkSync", (path) => path === lock, () => {
		tried = true;
		assert.throws(() => acquireTickLock(state, NOW), STAYS);
		assert.equal(readFileSync(lock, "utf8"), OLD);
	});
	acquireTickLock(state, NOW)();
	assert.equal(tried, true);
	assert.equal(logged.length, 1);
});

test("a tick that enters right after the removal keeps its lock", (t) => {
	const { state, lock } = folder(t);
	writeFileSync(lock, OLD);
	const real = fs.unlinkSync;
	t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
	t.mock.method(fs, "unlinkSync", (path: string) => {
		real(path);
		if (path === lock) writeFileSync(lock, lockText({ pid: 6 }), { flag: "wx" });
	});
	syncBuiltinESMExports();
	assert.throws(() => acquireTickLock(state, NOW), /locked by process 6 on "fixture"/);
	assert.equal(JSON.parse(readFileSync(lock, "utf8")).pid, 6);
});

test("a file that already has the second name keeps its content", (t) => {
	const { state, lock } = folder(t);
	writeFileSync(lock, OLD);
	writeFileSync(`${lock}.old`, "notes");
	assert.throws(() => acquireTickLock(state, NOW), /then delete .*state\.json\.lock and .*state\.json\.lock\.old$/);
	assert.equal(readFileSync(`${lock}.old`, "utf8"), "notes");
	assert.equal(readFileSync(lock, "utf8"), OLD);
});

test("a link or a pipe in the lock's place stops the tick at once and stays", { timeout: 60_000 }, (t) => {
	const { root, state, lock } = folder(t);
	const target = join(root, "target");
	writeFileSync(target, OLD);
	symlinkSync(target, lock);
	assert.throws(() => acquireTickLock(state, NOW), STAYS);
	assert.equal(readFileSync(target, "utf8"), OLD);
	rmSync(lock);
	assert.equal(spawnSync("mkfifo", [lock]).status, 0);
	assert.throws(() => acquireTickLock(state, NOW), STAYS);
	assert.ok(fs.lstatSync(lock).isFIFO());
});

test("the message names the machine and process a lock records, but not as a proof", (t) => {
	const { state, lock } = folder(t);
	for (const [change, words] of [
		[{ host: "other" }, /, locked by process 5 on "other"\. If this stays:/],
		[{ host: undefined }, /, locked by process 5\. If this stays:/],
		[{ host: undefined, pid: undefined }, /state path\. If this stays:/],
		[{ host: "a\nb" }, /on "a\\nb"\. If/],
	] as const) {
		writeFileSync(lock, lockText(change));
		assert.throws(() => acquireTickLock(state, NOW), (error: Error) => {
			assert.match(error.message, words);
			assert.match(error.message, STAYS);
			return true;
		});
	}
});

for (const [name, at] of [["written", "fsyncSync"], ["published", "linkSync"]] as const) {
	test(`a kill before the lock is ${name} leaves no lock, and the next tick goes on`, (t) => {
		const { root, state, lock } = folder(t);
		const run = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
fs.${at} = () => process.kill(process.pid, "SIGKILL");
syncBuiltinESMExports();
const { acquireTickLock } = await import(${JSON.stringify(new URL("./tick-lock.ts", import.meta.url).href)});
acquireTickLock(process.env.STATE);`], { env: { STATE: state, PATH: process.env.PATH ?? "" }, timeout: 30_000 });
		assert.equal(run.signal, "SIGKILL");
		assert.equal(existsSync(lock), false);
		assert.match(readdirSync(root).join(), /^\.lock-[0-9a-f-]{36}$/);
		const release = acquireTickLock(state, NOW);
		assert.equal(JSON.parse(readFileSync(lock, "utf8")).pid, process.pid);
		release();
	});
}

test("a write that fails leaves nothing behind", (t) => {
	const { root, state } = folder(t);
	t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
	t.mock.method(fs, "fsyncSync", () => { throw new Error("disk full"); });
	syncBuiltinESMExports();
	assert.throws(() => acquireTickLock(state, NOW), /disk full/);
	assert.deepEqual(readdirSync(root), []);
});
