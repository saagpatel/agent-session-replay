/**
 * Proof that the watch loop still turns: one small file, rewritten after every
 * finished round. It holds the time, this process id and the boot id, and
 * nothing about any session. A monitor compares the time with its own clock,
 * so a frozen loop shows up as an old file even while the process is alive.
 */

import { execFileSync } from "node:child_process";
import {
	closeSync, constants, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, readFileSync, writeSync,
} from "node:fs";
import { dirname, resolve } from "node:path";

export type Heartbeat = {
	observed_at: string;
	pid: number;
	boot_id: string;
};

/** Why a finished round is no proof that the watchdog works. Undefined when it is one. */
export function noBeatBecause(state: string, missingRoots: readonly string[] = []): string | undefined {
	if (state !== "succeeded") return `the round ended ${state}`;
	return missingRoots.length > 0 ? `these session folders cannot be listed: ${missingRoots.join(", ")}` : undefined;
}

/**
 * The state file's name with an ending of its own, in the same folder. It is
 * not configurable, so it can never be the state file, its lock or its stage.
 */
export function heartbeatPath(statePath: string): string {
	return `${resolve(statePath)}.heartbeat`;
}

const BOOT_ID = /^[0-9A-Fa-f]{8}(-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}$/;

/** Every start of the machine has its own id, on macOS and on Linux. */
export function readBootId(platform: string = process.platform): string {
	const id = (platform === "darwin"
		? execFileSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], {
			encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"], // its complaint goes into the one warning
		})
		: readFileSync("/proc/sys/kernel/random/boot_id", "utf8")).trim();
	if (!BOOT_ID.test(id)) {
		throw new Error("the system gave no usable boot id");
	}
	return id;
}

/** Every beat fills the same number of bytes, so it replaces the last one whole. */
const SIZE = 192;

function isHeartbeat(text: string): boolean {
	try {
		const found: unknown = JSON.parse(text);
		if (typeof found !== "object" || found === null || Object.keys(found).length !== 3) return false;
		const { observed_at: time, pid, boot_id: boot } = found as Record<string, unknown>;
		return typeof time === "string" && new Date(time).toISOString() === time
			&& typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0
			&& typeof boot === "string" && BOOT_ID.test(boot);
	} catch {
		return false;
	}
}

function ifThere<T>(read: () => T): T | undefined {
	try {
		return read();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

/** The whole beat, also when the system takes it in pieces. A write that cannot be finished leaves an empty file. */
export function writeWhole(file: number, text: string, write: typeof writeSync = writeSync): void {
	const bytes = Buffer.from(text);
	try {
		for (let done = 0; done < bytes.length;) {
			const more = write(file, bytes, done, bytes.length - done, done);
			if (more < 1) throw new Error("the disk took no more");
			done += more;
		}
	} catch (error) {
		ftruncateSync(file, 0); // half a beat would look like a strange file for ever
		throw error;
	}
}

/**
 * Opens the watchdog's own file: a new one, an earlier heartbeat, or a file a
 * power cut left empty. Never follows a link or waits for a pipe. Whatever else
 * is at this path stays as it is.
 */
function openOwn(path: string): number {
	const safe = constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK;
	const file = ifThere(() => openSync(path, safe))
		?? openSync(path, safe | constants.O_CREAT | constants.O_EXCL, 0o600);
	try {
		const found = fstatSync(file);
		if (found.isFile() && found.nlink === 1
			&& (found.size === 0 || (found.size < 1024 && isHeartbeat(readFileSync(file, "utf8"))))) return file;
		throw new Error(`${path} holds something else and was left alone`);
	} catch (error) {
		closeSync(file);
		throw error;
	}
}

/**
 * Writes one beat per finished round into the watchdog's own file. The file is
 * opened, checked and closed again each round. Anything found there but an
 * empty file or a valid heartbeat is left alone, and nothing is renamed,
 * replaced or removed. A process that writes after the check is not guarded
 * against. If the state file is a link, there is no heartbeat. A failure is
 * reported once, then retried quietly every round: the watchdog keeps watching,
 * and the old beat ages, or the file is empty if a write broke off. Returns
 * whether this beat was written.
 */
export function heartbeatWriter(
	statePath: string,
	warn: (message: string) => void,
	bootId: () => string = readBootId,
	pid: number = process.pid,
): (now: Date) => boolean {
	const state = resolve(statePath); // read as the lock and the save read it
	const path = heartbeatPath(state);
	let boot: string | undefined;
	let warned = false;
	return (now) => {
		try {
			boot ??= bootId();
			mkdirSync(dirname(path), { recursive: true });
			// A link could lead to the heartbeat itself. Without one the two names always differ.
			if (ifThere(() => lstatSync(state))?.isSymbolicLink()) throw new Error(`${state} is a link`);
			const file = openOwn(path);
			try {
				const beat: Heartbeat = { observed_at: now.toISOString(), pid, boot_id: boot };
				writeWhole(file, `${JSON.stringify(beat).padEnd(SIZE - 1)}\n`);
				ftruncateSync(file, SIZE);
			} finally {
				closeSync(file);
			}
			warned = false;
			return true;
		} catch (error) {
			if (!warned) warn(`watchdog: cannot write heartbeat: ${String(error)}`);
			warned = true;
			return false;
		}
	};
}
