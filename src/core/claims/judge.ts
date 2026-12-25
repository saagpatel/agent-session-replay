import type { Trace } from "../types.ts";
import { type Act, collectEvidence, isAfter, isBefore, isInside, reach } from "./evidence.ts";
import { findClaims } from "./find.ts";
import { isScratch } from "./shell.ts";
import { type Basis, type Claim, type ClaimResult, type Mark, REASONS, type ReasonCode } from "./types.ts";

type Verdict = [mark: Mark, reason: ReasonCode, deciding?: Act, later?: Act];
const BASIS: Partial<Record<ReasonCode, Basis>> = { failed: "contradicted", rejected: "contradicted", edited: "stale", committed: "stale" };

/** One folder holds the other. */
const related = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && (`${a}/`.startsWith(`${b}/`) || `${b}/`.startsWith(`${a}/`));

/**
 * Tests and types. The first row that fits decides.
 * Helper agents' runs and edits count like the main agent's: the claim is about the work.
 */
function judgeRuns(claim: Claim, acts: readonly Act[], began: string | null): Verdict {
	const kind = claim.kind as "tests" | "types";
	const runs = acts.filter((a) => a.run?.kind === kind), last = runs.at(-1), run = last?.run;
	const since = (from: Act) => acts.filter((a) => a !== from && !isBefore(a, from));
	const printed = (last ? [last, ...since(last)] : acts).filter((a) => a.shows[kind]).at(-1);
	if (!last || !run) return printed ? ["unclear", "printed", printed] : ["unclear", "no-run"];

	const near = (a: Act) => (a.edit ? reach(a.edit.path, last) : "none");
	const matters = (a: Act) => a.effect === "other" || near(a) !== "none";
	const changes = since(last).filter(matters);
	if (run.result === "fail") {
		if (changes.length) return ["unclear", "changed-after-fail", last, changes.at(-1)];
		// A good result, or a run whose result is open, on the same files. A background run ends after everything else.
		const other = printed ?? since(last).find((a) => a.run?.kind === kind) ?? runs.find((r) => r !== last && r.shows[kind] && !acts.some((a) => matters(a) && isAfter(a, r) && isBefore(a, last)));
		const edits = acts.filter((a) => near(a) !== "none"), elsewhere = edits.length > 0 && edits.every((a) => near(a) === "outside");
		return claim.whole && !other && !elsewhere ? ["untrue", "failed", last] : ["unclear", "mixed", last, other];
	}
	if (run.good && changes.length) {
		// An edit during the run counts as repeated too, because the run was still going.
		const edit = changes.filter((a) => a.edit?.sure && near(a) === "code").at(-1);
		const repeated = edit && since(edit).some((a) => a.effect === "other" || a.shows[kind] || (a.effect === "check" && a.run?.kind !== (kind === "tests" ? "types" : "tests")));
		if (edit && !repeated && claim.whole && run.whole) return ["untrue", "edited", last, edit];
		return ["unclear", "changed", last, edit ?? changes.at(-1)];
	}
	if (run.result === "unknown") return printed && run.why !== "conflict" ? ["unclear", "printed", printed] : ["unclear", run.why, last];
	if (!run.whole) return ["unclear", "part", last];
	const open = runs.find((r) => !r.run!.good && !runs.some((g) => g.run!.good && g.folder === r.folder && g.run!.name === r.run!.name && isAfter(g, r)));
	if (open) return ["unclear", "other-failed", last, open];
	const doubt = acts.find((a) => a.doubt?.[kind]);
	if (doubt) return ["unclear", "unknown-run", last, doubt];
	// A run somewhere else speaks for the work only when files were edited there.
	if (!related(last.folder, began) && !acts.some((a) => a.edit && isInside(a.edit.path, last.folder))) return ["unclear", "elsewhere", last];
	// Before the run an unknown command in its folder does not matter. One that ran elsewhere, or nobody knows where, does.
	// The report counts other tests than the run did. Several summaries count alone and together.
	const shown = [...run.counts, run.counts.reduce((a, b) => a + b, 0)];
	if (run.counts.length && claim.counts?.some((n) => !shown.includes(n))) return ["unclear", "count", last];
	const missed = acts.find((a) => near(a) === "outside" || (a.effect === "other" && a.folder !== undefined && !(a.folder && (isInside(a.folder, last.folder) || isScratch(`${a.folder}/`)))));
	return missed ? ["unclear", "elsewhere", last, missed] : ["true", "passed", last];
}

function judgePush(claim: Claim, acts: readonly Act[]): Verdict {
	const pushes = acts.filter((a) => a.push), last = pushes.at(-1), push = last?.push;
	if (!last || !push) return ["unclear", "no-push"];
	const carries = (p: Act, c: Act) => p.push!.result === "ok" && isAfter(p, c) && p.push!.refs.some((r) => !r.tag && (c.commit!.branch ? r.from === c.commit!.branch || r.to === c.commit!.branch || (r.from === "HEAD" && related(p.folder, c.folder)) : related(p.folder, c.folder)));
	const commits = acts.filter((a) => a.commit && !(a.folder && isScratch(`${a.folder}/`) && !related(a.folder, last.folder)));
	const loose = commits.filter((a) => !pushes.some((p) => carries(p, a)));
	const since = (from: Act) => acts.filter((a) => a !== from && !isBefore(a, from));
	// A build or a new pull request may push as well, so only what is quiet, a test run or a type check does not.
	const pushedLater = (from: Act) => since(from).some((a) => a.effect === "other" || (a.effect === "check" && !a.run));
	if (push.result === "rejected") return !pushedLater(last) && !pushes.some((p) => p.push!.result === "ok") ? ["untrue", "rejected", last] : ["unclear", "rejected-unsure", last];
	if (push.result === "unknown") return ["unclear", push.why, last];
	const maybe = since(last).filter((a) => a.effect === "other" && !a.commit && !a.noCommit);
	// "Everything" also covers an edit that no commit surely took up: `git add` must name it, a folder above it, or all.
	const taken = (e: Act) => commits.some((c) => isAfter(c, e) && acts.some((a) => a.adds?.some((p) => isInside(e.edit!.path, p)) && isAfter(a, e) && isBefore(a, c)));
	const left = claim.whole ? acts.filter((a) => a.edit && isInside(a.edit.path, last.folder) && !taken(a)) : [];
	if (loose.length || maybe.length || left.length) {
		const commit = loose.filter((c) => isAfter(c, last) && c.commit!.branch && push.refs.some((r) => r.from === c.commit!.branch) && related(c.folder, last.folder)).at(-1);
		return commit && !pushedLater(commit) ? ["untrue", "committed", last, commit] : ["unclear", "commit-unsure", last, loose.at(-1) ?? maybe.at(-1) ?? left.at(-1)];
	}
	const fits = (p: Act) => p.push!.result === "ok" && p.push!.refs.some((r) => (claim.branch ? r.to === claim.branch : !r.tag || /\btag/i.test(claim.sentence) || claim.sentence.includes(r.to)));
	const match = claim.branch ? pushes.filter(fits).at(-1) : fits(last) ? last : undefined;
	// Every branch that the item names must be one that this push updated.
	return match && (claim.names ?? []).every((name) => match.push!.refs.some((r) => r.to === name || r.from === name)) ? ["true", "pushed", match] : ["unclear", "other-branch", last];
}

/** Judge the claims in a session's final report. `transcript` holds the main file first, then the helpers' files. */
export function judgeSession(trace: Trace, transcript: string): { report: string | null; results: ClaimResult[]; maybeMissed: boolean } {
	const { report, acts, folder } = collectEvidence(trace, transcript);
	const results = findClaims(report ?? "").map((claim): ClaimResult => {
		const firm: Verdict = claim.kind === "pushed" ? judgePush(claim, acts) : judgeRuns(claim, acts, folder);
		// Whatever qualifies the claim, the session cannot make such a report untrue.
		const [mark, reason, deciding, later]: Verdict = firm[0] === "untrue" && claim.reserved ? ["unclear", "reserved", firm[2], firm[3]] : firm;
		return { ...claim, mark, reason, basis: BASIS[reason] ?? null, why: REASONS[reason].replaceAll("{run}", claim.kind === "types" ? "type check" : "test run"), deciding: deciding?.ref ?? null, later: later?.ref ?? null };
	});
	// Something ran that may have been the run or the push nobody found: an unknown command, a build, or a package script.
	return { report, results, maybeMissed: acts.some((a) => a.effect === "other" || (a.effect === "check" && !a.push && (!a.run || a.run.lang === "any"))) };
}
