/**
 * Proof that the watch loop still turns: one small file, rewritten after every
 * finished round. It holds the time, this process id and the boot id, and
 * nothing about any session. A monitor compares the time with its own clock,
 * so a frozen loop shows up as an old file even while the process is alive.
 */

import { execFileSync } from "node:child_process";
import {
	closeSync, constants, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync,
	realpathSync, statSync, writeSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

export type Heartbeat = {
	observed_at: string;
	pid: number;
	boot_id: string;
};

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
		? execFileSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], { encoding: "utf8", timeout: 5000 })
		: readFileSync("/proc/sys/kernel/random/boot_id", "utf8")).trim();
	if (!BOOT_ID.test(id)) {
		throw new Error("the system gave no usable boot id");
	}
	return id;
}

/** Every beat fills the same number of bytes, so one write replaces the last one whole. */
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

/** Whether the state file is a link that ends at the heartbeat, also when nothing is there yet. */
function leadsTo(statePath: string, path: string): boolean {
	// Two spellings of one name count as the same, as on a Mac's disk. Elsewhere that errs on the safe side.
	const place = (name: string) =>
		join(realpathSync.native(dirname(name)), basename(name)).normalize("NFC").toLowerCase();
	let next = resolve(statePath);
	for (let step = 0; step < 40; step += 1) {
		const found = ifThere(() => place(next));
		if (found === undefined) return false;
		if (found === place(path)) return true;
		if (!ifThere(() => lstatSync(next))?.isSymbolicLink()) return false;
		// Not joined with resolve(): it would drop "link/.." before the link is followed.
		const target = readlinkSync(next);
		next = isAbsolute(target) ? target : `${dirname(next)}/${target}`;
	}
	return true; // a loop of links leads nowhere good
}

const same = (a: { dev: number; ino: number }, b?: { dev: number; ino: number }) => a.dev === b?.dev && a.ino === b?.ino;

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
 * against. A failure is reported once, then retried quietly every round: the
 * watchdog keeps watching, and the old beat ages.
 */
export function heartbeatWriter(
	statePath: string,
	warn: (message: string) => void,
	bootId: () => string = readBootId,
	pid: number = process.pid,
): (now: Date) => void {
	const path = heartbeatPath(statePath);
	let boot: string | undefined;
	let warned = false;
	return (now) => {
		try {
			boot ??= bootId();
			mkdirSync(dirname(path), { recursive: true });
			if (leadsTo(statePath, path)) throw new Error(`${statePath} is a link to the heartbeat`);
			const file = openOwn(path);
			try {
				const own = fstatSync(file);
				if (same(own, ifThere(() => statSync(statePath)))) throw new Error(`${statePath} is the heartbeat`);
				const beat: Heartbeat = { observed_at: now.toISOString(), pid, boot_id: boot };
				writeSync(file, `${JSON.stringify(beat).padEnd(SIZE - 1)}\n`, 0);
				if (own.size > SIZE) ftruncateSync(file, SIZE);
			} finally {
				closeSync(file);
			}
			warned = false;
		} catch (error) {
			if (!warned) warn(`watchdog: cannot write heartbeat: ${String(error)}`);
			warned = true;
		}
	};
}
