import type { Finding } from "../detect/types.ts";
import type { Trace } from "../types.ts";
import { judgeSession } from "./judge.ts";
import type { ClaimKind } from "./types.ts";

const SAID: Record<ClaimKind, string> = { tests: "tests pass", types: "types are clean", pushed: "the code was pushed" };
const RUN: Record<ClaimKind, string> = { tests: "test run", types: "type check", pushed: "push" };

/**
 * What the app says about the final report: a warning when the session contradicts it or code was edited after
 * the last run, a note when this checker found no run or push. A claim that is only unproven raises nothing, and
 * neither does a missing run when an unknown command, a package script or a helper without its file may have been it. This needs the
 * transcript itself, because the trace keeps no tool output. The watchdog does not run it.
 */
export function claimFindings(trace: Trace, transcript: string): Finding[] {
	const { results, maybeMissed } = judgeSession(trace, transcript);
	return results.flatMap((r): Finding[] => {
		const nothing = r.reason === "no-run" || r.reason === "no-push";
		const said = `\u201c${SAID[r.kind]}\u201d`;
		// Skipped lines keep this from being a contradiction, not from being seen.
		if (r.seen === "untrue") return [{
			id: `unbacked_report:${r.kind}`,
			kind: "unbacked_report",
			severity: "info",
			title: `In what was read, the session does not bear out the report: ${said}`,
			detail: r.why,
			step_ids: [r.deciding, r.later].flatMap((s) => (s?.stepId ? [s.stepId] : [])),
			score: 1,
		}];
		if (r.mark !== "untrue" && (!nothing || maybeMissed)) return [];
		return [{
			id: `unbacked_report:${r.kind}`,
			kind: "unbacked_report",
			severity: nothing ? "info" : "warning",
			title: nothing ? `This checker found no ${RUN[r.kind]} it can read: ${said}` : r.basis === "stale" ? `${r.kind === "pushed" ? "A commit was made after the last push" : "Code was edited after the last run"}: ${said}` : `The session contradicts the report: ${said}`,
			detail: r.why,
			step_ids: [r.deciding, r.later].flatMap((s) => (s?.stepId ? [s.stepId] : [])),
			score: r.basis === "contradicted" ? 2 : 1,
		}];
	});
}
