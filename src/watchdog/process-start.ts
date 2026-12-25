/** Which process is meant by a number: its start time tells it apart from a later one with the same number. */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

/** False only when the system says that no such process exists. */
export function processExists(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

/**
 * When a process started, as text that stays the same for as long as it runs. Compare it only
 * for equality and within one boot. Undefined when the system does not say.
 */
export function readProcessStart(pid: number, platform: string = process.platform): string | undefined {
	try {
		if (platform === "linux") {
			// Field 22, in ticks since the boot. The name in field 2 may hold spaces and brackets.
			const line = readFileSync(`/proc/${pid}/stat`, "utf8");
			return line.slice(line.lastIndexOf(")") + 2).split(" ")[19] || undefined;
		}
		return execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
			encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"],
			env: { LC_ALL: "C", TZ: "UTC" }, // two readers must get the same text
		}).trim() || undefined;
	} catch {
		return undefined;
	}
}
