import {
	closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { readBootId } from "./heartbeat.ts";

const UUID = /^[0-9A-Fa-f]{8}(-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}$/;

/** Which start of which machine this is. */
export interface Boot {
	host: string;
	boot_id: string;
}

let thisBoot: Boot | undefined;
/** Null when the system does not say. Then no lock is ever removed. */
function currentBoot(): Boot | null {
	try {
		return thisBoot ??= { host: hostname(), boot_id: readBootId() };
	} catch {
		return null;
	}
}

/** The text of a lock file, or undefined for anything else. Never follows a link or waits for a pipe. */
function readLock(path: string): string | undefined {
	let file: number | undefined;
	try {
		file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		const found = fstatSync(file);
		return found.isFile() && found.size <= 1024 ? readFileSync(file, "utf8") : undefined;
	} catch {
		return undefined;
	} finally {
		if (file !== undefined) closeSync(file);
	}
}

function fieldsOf(text: string | undefined): Record<string, unknown> {
	try {
		return Object(JSON.parse(text ?? "")) as Record<string, unknown>;
	} catch {
		return {};
	}
}

/**
 * Remove a lock that this machine wrote before its last restart: no process survives one, so
 * nobody owns it. Two ticks may find the same lock. Only the one that creates the second name
 * for it may remove it, and only if that name shows the very lock that was judged. Nobody else
 * removes such a lock, so it cannot be a newer one. Returns false when the lock stays.
 */
function removeLockFromBeforeRestart(path: string, now: Boot | null): boolean {
	const judged = readLock(path);
	const { pid, token, host, boot_id: boot } = fieldsOf(judged);
	if (!now || host !== now.host || typeof boot !== "string" || !UUID.test(boot) || boot === now.boot_id
		|| typeof pid !== "number" || typeof token !== "string" || !UUID.test(token)) return false;
	const claim = `${path}.old`;
	try {
		linkSync(path, claim);
	} catch {
		return false; // another tick is at it, or the lock is gone: the next tick looks again
	}
	try {
		if (readLock(claim) !== judged) return false;
		unlinkSync(path);
	} finally {
		unlinkSync(claim);
	}
	console.error(`watchdog: removed the lock of process ${pid} from before the last restart: ${path}`);
	return true;
}

/** Says in one sentence what to do about a lock that stays. */
function lockStays(path: string): Error {
	const { pid } = fieldsOf(readLock(path));
	const owner = typeof pid === "number" ? `process ${pid} is a running watchdog` : "a watchdog is running";
	return new Error(`watchdog tick already owns state path; unless ${owner}, delete ${path}`);
}

/**
 * Own the state-path lock for one tick. Only a lock from before the last restart is removed
 * automatically. After any other hard kill an operator must confirm that the process is no
 * longer running before deleting the leftover `.lock` file.
 */
export function acquireTickLock(statePath: string, now: Boot | null = currentBoot()): () => void {
	const lockPath = `${resolve(statePath)}.lock`;
	mkdirSync(dirname(lockPath), { recursive: true });
	const token = randomUUID();
	const contents = `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), token, ...now })}\n`;
	const open = (): number | undefined => {
		try {
			return openSync(lockPath, "wx", 0o600);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") return undefined;
			throw error;
		}
	};
	const fd = open() ?? (removeLockFromBeforeRestart(lockPath, now) ? open() : undefined);
	if (fd === undefined) throw lockStays(lockPath);
	let createdIdentity: ReturnType<typeof fstatSync> | undefined;
	try {
		createdIdentity = fstatSync(fd);
		writeFileSync(fd, contents, "utf8");
		fsyncSync(fd); // a power cut must not leave an empty lock, which says nothing about its owner
		closeSync(fd);
	} catch (error) {
		try { closeSync(fd); } catch { /* already closed or descriptor state unknown */ }
		if (createdIdentity) {
			try {
				const current = lstatSync(lockPath);
				if (current.dev === createdIdentity.dev && current.ino === createdIdentity.ino) {
					unlinkSync(lockPath);
				}
			} catch { /* preserve the original failure; an unknown lock stays fail-closed */ }
		}
		throw error;
	}
	return () => {
		// Do not unlink a path whose ownership changed while this tick ran.
		let current: string;
		try {
			current = readFileSync(lockPath, "utf8");
		} catch {
			throw new Error("watchdog tick lost state lock ownership before release");
		}
		if (current !== contents) {
			throw new Error("watchdog tick lost state lock ownership before release");
		}
		unlinkSync(lockPath);
	};
}
