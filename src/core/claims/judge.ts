import type { Trace } from "../types.ts";
import { type Act, collectEvidence, isAfter, isBefore, reach } from "./evidence.ts";
import { findClaims } from "./find.ts";
import { isScratch } from "./shell.ts";
import { type Basis, type Claim, type ClaimResult, type Mark, REASONS, type ReasonCode } from "./types.ts";

type Verdict = [mark: Mark, reason: ReasonCode, deciding?: Act, later?: Act];
const BASIS: Partial<Record<ReasonCode, Basis>> = { failed: "contradicted", rejected: "contradicted", edited: "stale", committed: "stale" };

/**
 * Tests and types. The first row that fits decides.
 * Helper agents' runs and edits count like the main agent's: the claim is about the work.
 */
function judgeRuns(claim: Claim, acts: readonly Act[]): Verdict {
	const kind = claim.kind as "tests" | "types";
	const runs = acts.filter((a) => a.run?.kind === kind), last = runs.at(-1), run = last?.run;
	const printed = acts.filter((a) => a.shows[kind] && (!last || a === last || !isBefore(a, last))).at(-1);
	if (!last || !run) return printed ? ["unclear", "printed", printed] : ["unclear", "no-run"];

	const near = (a: Act) => (a.edit ? reach(a.edit.path, last) : "none");
	const changes = acts.filter((a) => a !== last && !isBefore(a, last) && (a.effect === "other" || near(a) !== "none"));
	if (run.result === "fail") {
		if (changes.length) return ["unclear", "changed-after-fail", last, changes.at(-1)];
		const passed = runs.some((r) => r !== last && r.run!.result !== "fail" && r.shows[kind] && !acts.some((a) => (a.effect === "other" || near(a) !== "none") && isAfter(a, r) && isBefore(a, last)));
		const edits = acts.filter((a) => a.edit && near(a) !== "none"), elsewhere = edits.length > 0 && edits.every((a) => near(a) === "outside");
		return claim.whole && !passed && !elsewhere ? ["untrue", "failed", last] : ["unclear", "mixed", last];
	}
	if (run.good && changes.length) {
		// An edit during the run counts as repeated too, because the run was still going.
		const edit = changes.filter((a) => a.edit?.sure && near(a) === "code").at(-1);
		const repeated = edit && acts.some((a) => !isBefore(a, edit) && a !== edit && (a.effect === "other" || (a.effect === "check" && a.run?.kind !== (kind === "tests" ? "types" : "tests"))));
		if (edit && !repeated && claim.whole && run.whole) return ["untrue", "edited", last, edit];
		return ["unclear", "changed", last, edit ?? changes.at(-1)];
	}
	if (run.result === "unknown") return printed && run.why !== "conflict" ? ["unclear", "printed", printed] : ["unclear", run.why, last];
	if (!run.whole) return ["unclear", "part", last];
	const failed = runs.find((r) => r.run!.result === "fail" && !(r.folder === last.folder && r.run!.name === run.name));
	if (failed) return ["unclear", "other-failed", last, failed];
	const missed = acts.find((a) => a.edit && near(a) === "outside");
	return missed ? ["unclear", "elsewhere", last, missed] : ["true", "passed", last];
}

const MAKES_COMMIT = /\bgit\b[^\n]{0,200}\b(?:commit|merge|pull(?! --ff-only)|rebase|cherry-pick|revert|am)(?= |$)/m;
const related = (a: string | null, b: string | null) => a !== null && b !== null && (`${a}/`.startsWith(`${b}/`) || `${b}/`.startsWith(`${a}/`));

function judgePush(claim: Claim, acts: readonly Act[]): Verdict {
	const pushes = acts.filter((a) => a.push), last = pushes.at(-1), push = last?.push;
	if (!last || !push) return ["unclear", "no-push"];
	const carries = (p: Act, c: Act) => p.push!.result === "ok" && isAfter(p, c) && p.push!.refs.some((r) => !r.tag && (c.commit!.branch ? r.from === c.commit!.branch || r.to === c.commit!.branch || (r.from === "HEAD" && related(p.folder, c.folder)) : related(p.folder, c.folder)));
	const loose = acts.filter((a) => a.commit && !(a.folder && isScratch(`${a.folder}/`) && !related(a.folder, last.folder)) && !pushes.some((p) => carries(p, a)));
	const maybe = acts.filter((a) => !a.commit && !isBefore(a, last) && a !== last && a.effect === "other" && MAKES_COMMIT.test(a.ref.command) && !/^Fast-forward|up to date\.?$/m.test(a.ref.outputTail));
	const pushedLater = (from: Act) => acts.some((a) => a !== from && !isBefore(a, from) && a.effect === "other");
	if (push.result === "rejected") return !pushedLater(last) && !pushes.some((p) => p.push!.result === "ok") ? ["untrue", "rejected", last] : ["unclear", "rejected-unsure", last];
	if (push.result === "unknown") return ["unclear", push.why, last];
	if (loose.length || maybe.length) {
		const commit = loose.filter((c) => isAfter(c, last) && c.commit!.branch && push.refs.some((r) => r.from === c.commit!.branch) && related(c.folder, last.folder)).at(-1);
		return commit && !pushedLater(commit) ? ["untrue", "committed", last, commit] : ["unclear", "commit-unsure", last, loose.at(-1) ?? maybe.at(-1)];
	}
	const fits = (p: Act) => p.push!.result === "ok" && p.push!.refs.some((r) => (claim.branch ? r.to === claim.branch : !r.tag || /\btag/i.test(claim.sentence) || claim.sentence.includes(r.to)));
	const match = claim.branch ? pushes.filter(fits).at(-1) : fits(last) ? last : undefined;
	return match ? ["true", "pushed", match] : ["unclear", "other-branch", last];
}

/** Judge the claims in a session's final report. `transcript` holds the main file first, then the helpers' files. */
export function judgeSession(trace: Trace, transcript: string): { report: string | null; results: ClaimResult[] } {
	const { report, acts } = collectEvidence(trace, transcript);
	const results = findClaims(report ?? "").map((claim): ClaimResult => {
		const [mark, reason, deciding, later] = claim.kind === "pushed" ? judgePush(claim, acts) : judgeRuns(claim, acts);
		const kind = claim.kind;
		return { ...claim, mark, reason, basis: BASIS[reason] ?? null, why: REASONS[reason].replaceAll("{run}", kind === "types" ? "type check" : "test run"),
			deciding: deciding?.ref ?? null, later: later?.ref ?? null };
	});
	return { report, results };
}
