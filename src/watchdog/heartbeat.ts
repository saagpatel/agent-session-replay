/**
 * Proof that the watch loop still turns: one small file, replaced after every
 * finished round. It holds the time, this process id and the boot id, and
 * nothing about any session. A monitor compares the time with its own clock,
 * so a frozen loop shows up as an old file even while the process is alive.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export type Heartbeat = {
	observed_at: string;
	pid: number;
	boot_id: string;
};

/** The heartbeat sits beside the state file unless a path is given. */
export function heartbeatPath(statePath: string, chosen?: string): string {
	const path = resolve(chosen ?? join(dirname(statePath), "heartbeat.json"));
	if (path === resolve(statePath)) {
		throw new Error("--heartbeat must not be the state file");
	}
	return path;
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

/** Readers see the old file or the new one, never half of one. */
export function writeHeartbeat(path: string, beat: Heartbeat): void {
	mkdirSync(dirname(path), { recursive: true });
	const stage = join(dirname(path), `.heartbeat-${beat.pid}.tmp`);
	try {
		// "wx" never follows a link or reuses a file someone else put there.
		writeFileSync(stage, `${JSON.stringify(beat)}\n`, { flag: "wx", mode: 0o600 });
		renameSync(stage, path);
	} catch (error) {
		// A leftover from an earlier crash with the same pid must not block the next round.
		try {
			unlinkSync(stage);
		} catch {
			// Nothing was staged.
		}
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
