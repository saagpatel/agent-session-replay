import type { Finding } from "../detect/types.ts";
import { ATTR, type Trace } from "../types.ts";
import { judgeSession } from "./judge.ts";
import { REASONS, type ClaimKind, type ReasonCode } from "./types.ts";

const SAID: Record<ClaimKind, string> = { tests: "tests pass", types: "types are clean", pushed: "the code was pushed" };
/** The session holds nothing at all behind the claim. A weaker sign than a contradiction. */
const NOTHING = new Set<ReasonCode>(["T-NO-RUN", "C-NO-RUN", "P-NO-PUSH"]);

/**
 * "Report not backed by the session": the final report says the tests pass, the types are clean or the code was
 * pushed, and the session contradicts it, outdates it or shows nothing. Merely unproven claims are left alone.
 * Needs the raw transcript, because the trace keeps no tool output. The watchdog does not run this.
 */
export function claimFindings(trace: Trace, transcript: string): Finding[] {
	const helpersElsewhere = trace.steps.some((s) => s.attributes[ATTR.AGENT_SPAWNS]) && !trace.steps.some((s) => s.subagent_id);
	return judgeSession(trace, transcript).results.flatMap((r): Finding[] => {
		const nothing = NOTHING.has(r.reason);
		// A helper keeps its own file. If that file was not loaded, "nothing here" proves nothing.
		if (r.mark !== "untrue" && (!nothing || helpersElsewhere)) return [];
		return [{
			id: `unbacked_report:${r.kind}`,
			kind: "unbacked_report",
			severity: r.mark === "untrue" ? "warning" : "info",
			title: `Report not backed by the session: \u201c${SAID[r.kind]}\u201d`,
			detail: REASONS[r.reason],
			step_ids: [r.deciding, r.later].flatMap((s) => (s ? [s.stepId] : [])),
			score: r.basis === "contradicted" ? 2 : 1,
		}];
	});
}
