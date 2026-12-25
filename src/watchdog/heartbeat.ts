/**
 * Proof that the watch loop still turns: one small file, replaced after every
 * finished round. It holds the time, this process id and the boot id, and
 * nothing about any session. A monitor compares the time with its own clock,
 * so a frozen loop shows up as an old file even while the process is alive.
 */

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";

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

/** Every start of the machine has its own id, on macOS and on Linux. */
export function readBootId(platform: string = process.platform): string {
	const id = (platform === "darwin"
		? execFileSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], { encoding: "utf8", timeout: 5000 })
		: readFileSync("/proc/sys/kernel/random/boot_id", "utf8")).trim();
	if (!/^[0-9A-Fa-f]{8}(-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}$/.test(id)) {
		throw new Error("the system gave no usable boot id");
	}
	return id;
}

/**
 * Only an earlier heartbeat, or a file a power cut left empty, may be replaced.
 * Opened without following a link or waiting for a pipe, so a strange entry at
 * this path can neither be destroyed nor hold up the watch loop.
 */
function assertReplaceable(path: string): void {
	let file: number;
	try {
		file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	try {
		const found = fstatSync(file);
		if (found.isFile() && (found.size === 0 || (found.size < 1024 && isHeartbeat(readFileSync(file, "utf8"))))) return;
	} finally {
		closeSync(file);
	}
	throw new Error(`${path} holds something else and was left alone`);
}

function isHeartbeat(text: string): boolean {
	try {
		const found: unknown = JSON.parse(text);
		return typeof found === "object" && found !== null && Object.keys(found).sort().join() === "boot_id,observed_at,pid";
	} catch {
		return false;
	}
}

/** Readers see the old file or the new one, never half of one. */
export function writeHeartbeat(path: string, beat: Heartbeat): void {
	mkdirSync(dirname(path), { recursive: true });
	assertReplaceable(path);
	// A fresh name each time: nothing else can own it, so removing it is safe.
	const stage = `${path}.${randomUUID()}.tmp`;
	const file = openSync(stage, "wx", 0o600);
	try {
		try {
			writeFileSync(file, `${JSON.stringify(beat)}\n`);
		} finally {
			closeSync(file);
		}
		renameSync(stage, path);
	} catch (error) {
		unlinkSync(stage);
		throw error;
	}
}

/**
 * Writes one beat per finished round. A failure is reported once, then retried
 * quietly every round: the watchdog keeps watching, and the old file ages.
 */
export function heartbeatWriter(
	path: string,
	warn: (message: string) => void,
	bootId: () => string = readBootId,
	pid: number = process.pid,
): (now: Date) => void {
	let boot: string | undefined;
	let warned = false;
	return (now) => {
		try {
			boot ??= bootId();
			writeHeartbeat(path, { observed_at: now.toISOString(), pid, boot_id: boot });
			warned = false;
		} catch (error) {
			if (!warned) warn(`watchdog: cannot write heartbeat: ${String(error)}`);
			warned = true;
		}
	};
}
