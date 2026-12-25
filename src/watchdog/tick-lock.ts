import {
	closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const LOCK_MAX_BYTES = 1024;
const TOKEN = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

const owned = (path: string): Error => new Error(`watchdog tick already owns state path; inspect ${path}`);

function ifThere<T>(read: () => T): T | undefined {
	try {
		return read();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

/**
 * Hold the guard for this process. SQLite takes a file lock that the system itself releases when
 * the process ends, however it ends, so there is never a leftover to judge. Nothing is stored:
 * the database stays empty and stays in place, in a folder of its own. Removing it while a
 * watchdog runs would break the lock.
 */
function holdGuard(folder: string): () => void {
	try {
		mkdirSync(folder, { mode: 0o700 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	const path = join(folder, "db");
	const foreign = (what: string): Error => new Error(`${what} is not the watchdog's and was left alone`);
	if (!lstatSync(folder).isDirectory()) throw foreign(folder);
	// SQLite deletes files with these names when the database is empty. This code never makes one.
	const side = readdirSync(folder).find((name) => name.toLowerCase().startsWith("db-"));
	if (side) throw foreign(join(folder, side));
	// Checked by name: opening and closing the file here could release a lock this process holds.
	const found = ifThere(() => lstatSync(path));
	if (found && (!found.isFile() || found.size > 0)) throw foreign(path);
	const guard = new DatabaseSync(path);
	try {
		guard.exec("PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE"); // no journal file beside it
	} catch (error) {
		guard.close();
		if ((error as { errcode?: number }).errcode === 5) throw owned(folder); // SQLITE_BUSY
		throw error;
	}
	return () => guard.close();
}

/** The lock file's text. Never follows a link, waits for a pipe or reads a large file. */
function readLock(path: string): string | undefined {
	const file = ifThere(() => openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK));
	if (file === undefined) return undefined;
	try {
		const found = fstatSync(file);
		if (!found.isFile() || found.size > LOCK_MAX_BYTES) throw new Error(`${path} is not a lock and was left alone`);
		const bytes = Buffer.alloc(LOCK_MAX_BYTES);
		return bytes.toString("utf8", 0, readSync(file, bytes, 0, LOCK_MAX_BYTES, 0));
	} finally {
		closeSync(file);
	}
}

/** The process id in a lock that a holder of the guard wrote. Undefined for anything else, also for an earlier release's lock. */
function guardedOwner(contents: string): number | undefined {
	try {
		const lock = JSON.parse(contents) as Record<string, unknown>;
		const { pid, startedAt, token, guarded } = lock;
		return Object.keys(lock).length === 4 && guarded === true
			&& typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0
			&& typeof startedAt === "string" && new Date(startedAt).toISOString() === startedAt
			&& typeof token === "string" && TOKEN.test(token) ? pid : undefined;
	} catch {
		return undefined;
	}
}

/** Creates the lock with its whole content in one step, so a kill never leaves half a lock. */
function createLock(path: string, contents: string, token: string): void {
	// Not named after the state file: its name may already be close to the system's limit.
	const draft = join(dirname(path), `.lock-${token}`);
	const file = openSync(draft, "wx", 0o600); // from here on the draft is ours to remove
	try {
		try {
			writeFileSync(file, contents, "utf8");
			fsyncSync(file); // nor does a power cut
		} finally {
			closeSync(file);
		}
		linkSync(draft, path); // never replaces a file
	} catch (error) {
		throw (error as NodeJS.ErrnoException).code === "EEXIST" ? owned(path) : error;
	} finally {
		try { unlinkSync(draft); } catch { /* a leftover draft blocks nobody */ }
	}
}

/**
 * Own the state path for one tick. The guard decides between watchdogs on this machine. The lock
 * file beside it is for earlier releases, which know only that file: it keeps them out during the
 * tick, and theirs keeps this one out.
 *
 * Only a holder of the guard writes a guarded lock or removes another one's. So a guarded lock
 * found while holding the guard is left over from a tick that ended without cleaning up, and
 * nobody else can replace it before it is removed. Any other lock stays and stops the tick: an
 * operator must confirm that its process is gone. `step` lets tests act between two steps.
 */
export function acquireTickLock(statePath: string, step: (name: "found" | "removed") => void = () => {}): () => void {
	const lockPath = `${resolve(statePath)}.lock`;
	mkdirSync(dirname(lockPath), { recursive: true });
	const releaseGuard = holdGuard(`${resolve(statePath)}.guard`);
	const token = randomUUID();
	const contents = `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), token, guarded: true })}\n`;
	try {
		const left = readLock(lockPath);
		if (left !== undefined) {
			const pid = guardedOwner(left);
			if (pid === undefined) throw owned(lockPath);
			step("found");
			unlinkSync(lockPath);
			console.error(`watchdog: removed the lock that process ${pid} left behind: ${lockPath}`);
			step("removed");
		}
		createLock(lockPath, contents, token);
	} catch (error) {
		releaseGuard();
		throw error;
	}
	return () => {
		try {
			// Do not unlink a path whose ownership changed while this tick ran.
			let current: string | undefined;
			try {
				current = readLock(lockPath);
			} catch { /* reported below */ }
			if (current !== contents) {
				throw new Error("watchdog tick lost state lock ownership before release");
			}
			unlinkSync(lockPath);
		} finally {
			releaseGuard(); // last, so nobody else acts on the lock file before it is gone
		}
	};
}
