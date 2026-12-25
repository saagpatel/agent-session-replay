import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { processExists, readProcessStart } from "./process-start.ts";
import { acquireTickLock, type LockSystem } from "./tick-lock.ts";

const BOOT = "00000000-0000-4000-8000-000000000001";
const OTHER_BOOT = "00000000-0000-4000-8000-000000000002";

function folder(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "watchdog-tick-lock-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const state = join(root, "state.json");
	return { root, state, lock: `${state}.lock` };
}

/** A made-up machine: the running processes and when each started. */
function machine(pid: number, running: Record<number, string>, bootId = BOOT) {
	const logged: string[] = [];
	const system: LockSystem = {
		pid,
		exists: (asked) => asked in running,
		startOf: (asked) => running[asked],
		bootId: () => bootId,
		log: (message) => logged.push(message),
	};
	return { system, logged };
}

const left = (owner: Record<string, unknown>) => `${JSON.stringify({ ...owner, startedAt: "2026-01-02T03:04:05.000Z", token: "t" })}\n`;

test("a lock is whole, names its owner, and is gone after the round", (t) => {
	const { root, state, lock } = folder(t);
	const release = acquireTickLock(state, machine(7, { 7: "start 7" }).system);
	const { pid, processStart, bootId } = JSON.parse(readFileSync(lock, "utf8"));
	assert.deepEqual({ pid, processStart, bootId }, { pid: 7, processStart: "start 7", bootId: BOOT });
	assert.deepEqual(readdirSync(root), ["state.json.lock"], "no draft stays behind");
	release();
	assert.deepEqual(readdirSync(root), []);
});

for (const [name, owner, reason] of [
	["whose process is gone", { pid: 5, processStart: "start 5", bootId: BOOT }, /no longer runs/],
	["of an older release whose process is gone", { pid: 5 }, /no longer runs/],
	["whose number now belongs to another process", { pid: 8, processStart: "an earlier start", bootId: BOOT }, /another process/],
	["with this process's own number from an earlier process", { pid: 7, processStart: "an earlier start", bootId: BOOT }, /another process/],
	["from before a restart, although number and start look alike", { pid: 8, processStart: "start 8", bootId: OTHER_BOOT }, /restarted/],
] as const) {
	test(`a leftover lock ${name} is replaced, with one log line`, (t) => {
		const { root, state, lock } = folder(t);
		writeFileSync(lock, left(owner));
		const { system, logged } = machine(7, { 7: "start 7", 8: "start 8" });
		const release = acquireTickLock(state, system);
		assert.equal(JSON.parse(readFileSync(lock, "utf8")).pid, 7);
		assert.equal(logged.length, 1);
		assert.match(logged[0]!, reason);
		release();
		assert.deepEqual(readdirSync(root), []);
	});
}

for (const [name, contents] of [
	["of a running process", left({ pid: 8, processStart: "start 8", bootId: BOOT })],
	["of an older release whose number is in use", left({ pid: 8 })],
	["whose owner's start cannot be read", left({ pid: 9, processStart: "start 9", bootId: BOOT })],
	["that is empty", ""],
	["that is not a lock", "something else"],
	["with an impossible number", left({ pid: -1 })],
] as const) {
	test(`a lock ${name} stays and stops the round`, (t) => {
		const { root, state, lock } = folder(t);
		writeFileSync(lock, contents);
		const { system, logged } = machine(7, { 7: "start 7", 8: "start 8" });
		system.exists = (pid) => pid === 9 || pid === 8 || pid === 7; // 9 runs, but its start is unknown
		assert.throws(() => acquireTickLock(state, system), /already owns state path/);
		assert.equal(readFileSync(lock, "utf8"), contents);
		assert.deepEqual(readdirSync(root), ["state.json.lock"]);
		assert.deepEqual(logged, []);
	});
}

test("the slower of two rounds that found the same leftover does not remove the faster one's lock", (t) => {
	const { state, lock } = folder(t);
	writeFileSync(lock, left({ pid: 5 }));
	const running = { 7: "start 7", 8: "start 8" };
	const fast = machine(7, running);
	const slow = machine(8, running);
	const ask = slow.system.exists;
	let release: (() => void) | undefined;
	slow.system.exists = (pid) => {
		// The slow round has read the leftover. Before it goes on, the fast one takes over.
		release ??= acquireTickLock(state, fast.system);
		return ask(pid);
	};
	assert.throws(() => acquireTickLock(state, slow.system), /already owns state path/);
	assert.equal(JSON.parse(readFileSync(lock, "utf8")).pid, 7);
	assert.deepEqual(slow.logged, []);
	release!();
	assert.equal(existsSync(lock), false);
});

test("a kill in the middle of a takeover does not block the next round", (t) => {
	const { root, state, lock } = folder(t);
	writeFileSync(lock, left({ pid: 5 }));
	writeFileSync(`${lock}.takeover`, left({ pid: 6 }));
	const { system, logged } = machine(7, { 7: "start 7" });
	acquireTickLock(state, system)();
	assert.equal(logged.length, 2);
	assert.deepEqual(readdirSync(root), []);
});

test("a takeover that is running now stops the round", (t) => {
	const { state, lock } = folder(t);
	writeFileSync(lock, left({ pid: 5 }));
	writeFileSync(`${lock}.takeover`, left({ pid: 8, processStart: "start 8", bootId: BOOT }));
	assert.throws(() => acquireTickLock(state, machine(7, { 7: "start 7", 8: "start 8" }).system), /already owns state path/);
	assert.equal(JSON.parse(readFileSync(lock, "utf8")).pid, 5);
});

test("a system that does not say when processes started still gets a lock", (t) => {
	const { state, lock } = folder(t);
	const { system } = machine(7, {});
	system.bootId = () => { throw new Error("no boot id"); };
	const release = acquireTickLock(state, system);
	assert.equal(JSON.parse(readFileSync(lock, "utf8")).processStart, undefined);
	release();
});

test("the real system: frozen owners keep their lock, killed ones lose it", { timeout: 60_000 }, async (t) => {
	const { state, lock } = folder(t);
	const source = `import { acquireTickLock } from ${JSON.stringify(new URL("./tick-lock.ts", import.meta.url).href)};
acquireTickLock(process.env.STATE);
console.log("locked");
setInterval(() => {}, 1000);`;
	const owner: ChildProcess = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", source], {
		env: { STATE: state, PATH: process.env.PATH ?? "" }, stdio: ["ignore", "pipe", "inherit"],
	});
	const closed = new Promise<void>((done) => owner.once("close", () => done()));
	t.after(async () => { owner.kill("SIGKILL"); await closed; });
	await new Promise<void>((ready, failed) => {
		owner.stdout!.once("data", () => ready());
		owner.once("close", () => failed(new Error("the owner ended early")));
	});
	const pid = owner.pid!;
	assert.equal(processExists(pid), true);
	assert.ok(readProcessStart(pid));
	assert.equal(readProcessStart(pid), JSON.parse(readFileSync(lock, "utf8")).processStart, "both sides read the same start");

	owner.kill("SIGSTOP");
	assert.throws(() => acquireTickLock(state), /already owns state path/);
	owner.kill("SIGKILL");
	await closed;
	assert.equal(processExists(pid), false);
	assert.equal(readProcessStart(pid), undefined);

	const errors: string[] = [];
	t.mock.method(console, "error", (line: string) => errors.push(line));
	const release = acquireTickLock(state);
	assert.equal(JSON.parse(readFileSync(lock, "utf8")).pid, process.pid);
	assert.equal(errors.length, 1);
	assert.match(errors[0]!, new RegExp(`process ${pid} left behind`));
	release();
	assert.equal(existsSync(lock), false);
});

test("many processes that find one leftover never work at the same time", { timeout: 60_000 }, async (t) => {
	const { root, state, lock } = folder(t);
	writeFileSync(lock, left({ pid: 2 ** 22 + 1 })); // above every number macOS or a default Linux hands out
	const inside = join(root, "inside");
	const start = join(root, "start");
	const source = `import { closeSync, existsSync, openSync, unlinkSync } from "node:fs";
import { acquireTickLock } from ${JSON.stringify(new URL("./tick-lock.ts", import.meta.url).href)};
const nap = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
console.log("ready");
while (!existsSync(process.env.START)) nap();
for (let got = 0, tries = 0; got < 3 && tries < 4000; tries++) {
	let release;
	try { release = acquireTickLock(process.env.STATE); } catch (error) {
		if (!/already owns/.test(String(error))) throw error;
		nap(); continue;
	}
	closeSync(openSync(process.env.INSIDE, "wx")); // fails when another one is inside
	nap();
	unlinkSync(process.env.INSIDE);
	release();
	got++;
}`;
	const runs = Array.from({ length: 4 }, () => {
		const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", source], {
			env: { STATE: state, INSIDE: inside, START: start, PATH: process.env.PATH ?? "" }, stdio: ["ignore", "pipe", "pipe"],
		});
		let errors = "";
		child.stderr.on("data", (chunk) => { errors += chunk; });
		return {
			child,
			ready: new Promise<void>((done) => child.stdout.once("data", () => done())),
			ended: new Promise<{ code: number | null; errors: string }>((done) => child.once("close", (code) => done({ code, errors }))),
		};
	});
	t.after(() => { for (const { child } of runs) child.kill("SIGKILL"); });
	await Promise.all(runs.map((run) => Promise.race([run.ready, run.ended])));
	writeFileSync(start, "");
	const ends = await Promise.all(runs.map((run) => run.ended));
	assert.deepEqual(ends.map(({ code }) => code), [0, 0, 0, 0], ends.map(({ errors }) => errors).join("\n"));
	assert.equal(ends.map(({ errors }) => errors).join("").split("left behind").length - 1, 1, "one takeover");
	assert.equal(existsSync(lock), false);
});
