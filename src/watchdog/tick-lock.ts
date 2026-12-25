import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { readBootId } from "./heartbeat.ts";
import { processExists, readProcessStart } from "./process-start.ts";

/** What the lock asks the system. Tests replace it. */
export interface LockSystem {
	pid: number;
	exists: (pid: number) => boolean;
	startOf: (pid: number) => string | undefined;
	bootId: () => string;
	log: (message: string) => void;
}

const realSystem: LockSystem = {
	pid: process.pid,
	exists: processExists,
	startOf: readProcessStart,
	bootId: readBootId,
	log: (message) => console.error(message),
};

interface Owner {
	pid: number;
	/** Missing in locks of older releases, or when the system did not say. */
	processStart?: string;
	bootId?: string;
}

/** A lock on a takeover can be left over too. More than this many in a row is not a crash any more. */
const MAX_TAKEOVER_DEPTH = 3;

const identities = new WeakMap<LockSystem, Owner>();

/** Asked once per process. Without an answer the lock still works, it only proves less later. */
function ownIdentity(system: LockSystem): Owner {
	let own = identities.get(system);
	if (!own) {
		const processStart = system.startOf(system.pid);
		let bootId: string | undefined;
		try { bootId = system.bootId(); } catch { /* the lock then goes without it */ }
		own = { pid: system.pid, ...(processStart && { processStart }), ...(bootId && { bootId }) };
		identities.set(system, own);
	}
	return own;
}

function readOwner(contents: string): Owner | undefined {
	try {
		const { pid, processStart, bootId } = JSON.parse(contents) as Record<string, unknown>;
		if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid < 1) return undefined;
		return {
			pid,
			...(typeof processStart === "string" && { processStart }),
			...(typeof bootId === "string" && { bootId }),
		};
	} catch {
		return undefined;
	}
}

/** Why the owner surely no longer runs. Undefined when it runs, or when anything is in doubt. */
function goneBecause(owner: Owner | undefined, system: LockSystem): string | undefined {
	if (!owner) return undefined;
	const now = ownIdentity(system);
	if (owner.bootId && now.bootId && owner.bootId !== now.bootId) return "the machine was restarted since";
	if (!system.exists(owner.pid)) return "that process no longer runs";
	if (!owner.processStart) return undefined;
	const start = owner.pid === now.pid ? now.processStart : system.startOf(owner.pid);
	return start && start !== owner.processStart ? "that number now belongs to another process" : undefined;
}

function readIfThere(path: string): string | undefined {
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

/** Creates the lock with its whole content in one step, so nobody ever reads half a lock. */
function create(path: string, contents: string, token: string): boolean {
	const draft = `${path}.${token}`;
	try {
		const file = openSync(draft, "wx", 0o600);
		try {
			writeFileSync(file, contents, "utf8");
			fsyncSync(file); // a power cut must not leave an empty lock, which nobody may remove
		} finally {
			closeSync(file);
		}
		try {
			linkSync(draft, path);
			return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
			throw error;
		}
	} finally {
		try { unlinkSync(draft); } catch { /* never created, or a leftover that blocks nobody */ }
	}
}

function acquire(path: string, system: LockSystem, depth: number): () => void {
	const token = randomUUID();
	const contents = `${JSON.stringify({ ...ownIdentity(system), startedAt: new Date().toISOString(), token })}\n`;
	const owned = (): Error => new Error(`watchdog tick already owns state path; inspect ${path}`);

	if (!create(path, contents, token)) {
		const found = readIfThere(path);
		if (depth >= MAX_TAKEOVER_DEPTH || (found !== undefined && !goneBecause(readOwner(found), system))) throw owned();
		// Two rounds may find the same leftover. Without this second lock, the slower one could
		// remove the lock that the faster one has just taken.
		const endTakeover = acquire(`${path}.takeover`, system, depth + 1);
		try {
			const left = readIfThere(path);
			if (left !== undefined) {
				const owner = readOwner(left);
				const reason = goneBecause(owner, system);
				if (!reason) throw owned();
				unlinkSync(path);
				system.log(`watchdog: removed the lock that process ${owner!.pid} left behind (${reason}): ${path}`);
			}
			if (!create(path, contents, token)) throw owned();
		} finally {
			endTakeover();
		}
	}
	return () => {
		// Do not unlink a path whose ownership changed while this tick ran.
		let current: string | undefined;
		try {
			current = readIfThere(path);
		} catch { /* reported below */ }
		if (current !== contents) {
			throw new Error("watchdog tick lost state lock ownership before release");
		}
		unlinkSync(path);
	};
}

/**
 * Own the state-path lock for one tick. A lock whose owner surely no longer runs, as after a
 * hard kill, is removed with a log line. "Surely" means: another boot, no process with that
 * number, or a process with that number that started at another time. A lock that cannot be
 * read, or whose owner cannot be checked, stays and stops the tick: an operator must look.
 */
export function acquireTickLock(statePath: string, system: LockSystem = realSystem): () => void {
	const lockPath = `${resolve(statePath)}.lock`;
	mkdirSync(dirname(lockPath), { recursive: true });
	return acquire(lockPath, system, 0);
}
