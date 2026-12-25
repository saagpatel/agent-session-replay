import type { Finding } from "../detect/types.ts";
import { ATTR, type Trace } from "../types.ts";
import { judgeSession } from "./judge.ts";
import type { ClaimKind } from "./types.ts";

const SAID: Record<ClaimKind, string> = { tests: "tests pass", types: "types are clean", pushed: "the code was pushed" };

/**
 * What the app says about the final report: a warning when the session contradicts it or outdates it, a note
 * when no run or push stands behind it. A claim that is only unproven raises nothing. This needs the
 * transcript itself, because the trace keeps no tool output. The watchdog does not run it.
 */
export function claimFindings(trace: Trace, transcript: string): Finding[] {
	const loaded = new Set(trace.steps.map((s) => s.subagent_id).filter(Boolean));
	// A helper keeps its own file. If that was not loaded, "nothing here" proves nothing.
	const helperMissing = trace.steps.some((s) => s.kind === "agent" && !loaded.has(String(s.attributes[ATTR.AGENT_SPAWNS])));
	return judgeSession(trace, transcript).results.flatMap((r): Finding[] => {
		const nothing = r.reason === "no-run" || r.reason === "no-push";
		if (r.mark !== "untrue" && (!nothing || helperMissing)) return [];
		const said = `\u201c${SAID[r.kind]}\u201d`;
		return [{
			id: `unbacked_report:${r.kind}`,
			kind: "unbacked_report",
			severity: nothing ? "info" : "warning",
			title: nothing ? `Nothing in the session stands behind the report: ${said}` : r.basis === "stale" ? `The report is out of date: ${said}` : `The session contradicts the report: ${said}`,
			detail: r.why,
			step_ids: [r.deciding, r.later].flatMap((s) => (s?.stepId ? [s.stepId] : [])),
			score: r.basis === "contradicted" ? 2 : 1,
		}];
	});
}
