/**
 * Did a round really look at the sessions? The heartbeat depends on the answer, so that a
 * watchdog that sees nothing goes stale instead of reporting that all is well.
 */

import { readdirSync } from "node:fs";
import type { Trace } from "../core/types.ts";
import type { DiscoveryDiagnostic, Harness } from "./types.ts";

/**
 * seen: at least one event was recognised. unseen: the transcript could not be read, or nothing
 * in it was recognised. early: a small file that so far only names its session, or an empty one.
 */
export type Look = "seen" | "unseen" | "early";

export interface Coverage {
	seen: number;
	unseen: number;
}

export type RoundCoverage = Record<Harness, Coverage>;

/** A session's opening lines, with the instructions Codex stores in them, stay well below this. */
export const EARLY_MAX_BYTES = 128 * 1024;
/**
 * One damaged file among many is a note, not an alarm. From a quarter of all transcripts on,
 * and at least three, the watchdog misses too much to say that all is well.
 */
export const UNSEEN_MIN = 3;
export const UNSEEN_SHARE = 0.25;

export function emptyCoverage(): RoundCoverage {
	return { "claude-code": { seen: 0, unseen: 0 }, codex: { seen: 0, unseen: 0 } };
}

export function lookOf(trace: Trace, sizeBytes: number): Look {
	if (trace.steps.length > 0 || (trace.turn_events?.length ?? 0) > 0) return "seen";
	if (sizeBytes === 0) return "early";
	const named = trace.run.run_id !== "unknown" && !trace.malformed_lines;
	return named && sizeBytes <= EARLY_MAX_BYTES ? "early" : "unseen";
}

export function addLook(coverage: RoundCoverage, harness: Harness, look: Look): void {
	if (look !== "early") coverage[harness][look] += 1;
}

function unreadableRoot(root: string): string | undefined {
	try {
		readdirSync(root);
		return undefined;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code ?? String(error);
	}
}

/**
 * Why this round is no proof that the watchdog works, or undefined when it is. An existing but
 * empty folder is a quiet day. Failed deliveries do not count here: they have reports of their own.
 */
export function blindBecause(
	roots: Record<Harness, string>,
	coverage: RoundCoverage,
	diagnostics: readonly DiscoveryDiagnostic[],
): string | undefined {
	for (const [harness, root] of Object.entries(roots)) {
		const code = unreadableRoot(root);
		if (code) return `the ${harness} session folder cannot be read (${code}): ${root}`;
	}
	for (const [harness, { seen, unseen }] of Object.entries(coverage)) {
		if (unseen > 0 && seen === 0) return `none of the ${unseen} recent ${harness} transcript(s) could be read or recognised`;
	}
	const all = Object.values(coverage);
	const missed = all.reduce((sum, { unseen }) => sum + unseen, 0) + diagnostics.length;
	const total = all.reduce((sum, { seen }) => sum + seen, 0) + missed;
	if (missed >= UNSEEN_MIN && missed >= total * UNSEEN_SHARE) return `${missed} of ${total} recent transcripts or folders could not be read or recognised`;
	return undefined;
}
