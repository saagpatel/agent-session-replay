import { readWhole } from "../integrity.ts";
import type { Trace } from "../types.ts";
import { type Act, collectEvidence, isAfter, isBefore, isInside, isUnder, reach } from "./evidence.ts";
import { findClaims } from "./find.ts";
import { isScratch } from "./shell.ts";
import { type Basis, type Claim, type ClaimResult, type Mark, REASONS, type ReasonCode } from "./types.ts";

type Verdict = [mark: Mark, reason: ReasonCode, deciding?: Act, later?: Act];
const BASIS: Partial<Record<ReasonCode, Basis>> = { failed: "contradicted", rejected: "contradicted", edited: "stale", committed: "stale" };

/** One folder holds the other. */
const related = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && (isUnder(a, b) || isUnder(b, a));
/** The step ran where the session began, or where it edited files. */
const atWork = (a: Act, acts: readonly Act[], began: string | null) => related(a.folder, began) || acts.some((e) => e.edit && isInside(e.edit.path, a.folder));

/** Tests and types. A claim that names runners needs a good run of each, and a run of another one proves and disproves nothing. */
function judgeRuns(claim: Claim, acts: readonly Act[], began: string | null): Verdict {
	const about = claim.about ?? [], names = about.filter((n) => n !== "?"), runs = acts.filter((a) => a.run?.kind === claim.kind), latest = runs.at(-1);
	let verdict: Verdict;
	if (!latest || !names.length) verdict = judgeLast(claim, acts, began, runs, runs);
	else if (latest.run!.result === "fail" && !names.includes(latest.run!.name)) return ["unclear", "mixed", latest];
	else {
		const each = names.map((name): Verdict => { const own = runs.filter((r) => r.run!.name === name); return own.length ? judgeLast(claim, acts, began, runs, own) : ["unclear", "named", latest]; });
		verdict = each.find((v) => v[0] === "untrue") ?? each.find((v) => v[0] === "unclear") ?? each.at(-1)!;
	}
	// A language, a suite or a place: nothing in the session shows which run would be the one.
	return about.includes("?") && verdict[0] !== "unclear" ? ["unclear", "named", verdict[2]] : verdict;
}

/**
 * The first row that fits decides. `own` are the runs that the claim is about, `runs` are all of its kind.
 * Helper agents' runs and edits count like the main agent's: the claim is about the work.
 */
function judgeLast(claim: Claim, acts: readonly Act[], began: string | null, runs: readonly Act[], own: readonly Act[]): Verdict {
	const kind = claim.kind as "tests" | "types", last = own.at(-1), run = last?.run;
	const since = (from: Act) => acts.filter((a) => a !== from && !isBefore(a, from));
	const printed = (last ? [last, ...since(last)] : acts).filter((a) => a.shows[kind]).at(-1);
	if (!last || !run) return printed ? ["unclear", "printed", printed] : ["unclear", "no-run"];

	const near = (a: Act) => (a.edit ? reach(a.edit.path, last) : "none");
	const matters = (a: Act) => a.effect === "other" || near(a) !== "none";
	const changes = since(last).filter(matters), edits = acts.filter((a) => near(a) !== "none");
	// Only the main agent's run, in the one folder where the work was, can make a report untrue. Any other may be a comparison.
	const isWork = !last.helper && !!last.folder && (last.folder === began || edits.some((a) => isInside(a.edit!.path, last.folder)))
		&& runs.every((r) => r.folder === last.folder) && edits.every((a) => isInside(a.edit!.path, last.folder));
	if (run.result === "fail") {
		if (changes.length) return ["unclear", "changed-after-fail", last, changes.at(-1)];
		// A good result, or a run whose result is open, on the same files. A background run ends after everything else.
		const other = printed ?? since(last).find((a) => a.run?.kind === kind) ?? runs.find((r) => r !== last && r.shows[kind] && !acts.some((a) => matters(a) && isAfter(a, r) && isBefore(a, last)));
		const elsewhere = edits.length > 0 && edits.every((a) => near(a) === "outside");
		return claim.whole && isWork && !other && !elsewhere ? ["untrue", "failed", last] : ["unclear", "mixed", last, other];
	}
	if (run.good && changes.length) {
		// An edit during the run counts as repeated too, because the run was still going.
		const edit = changes.filter((a) => a.edit?.sure && near(a) === "code").at(-1);
		const repeated = edit && since(edit).some((a) => a.effect === "other" || a.shows[kind] || (a.effect === "check" && a.run?.kind !== (kind === "tests" ? "types" : "tests")));
		if (edit && !repeated && claim.whole && run.whole && isWork) return ["untrue", "edited", last, edit];
		return ["unclear", "changed", last, edit ?? changes.at(-1)];
	}
	if (run.result === "unknown") return printed && run.why !== "conflict" ? ["unclear", "printed", printed] : ["unclear", run.why, last];
	if (!run.whole) return ["unclear", "part", last];
	const open = runs.find((r) => !r.run!.good && !runs.some((g) => g.run!.good && g.folder === r.folder && g.run!.name === r.run!.name && isAfter(g, r)));
	if (open) return ["unclear", "other-failed", last, open];
	const doubt = acts.find((a) => a.doubt?.[kind]);
	if (doubt) return ["unclear", "unknown-run", last, doubt];
	// A run somewhere else speaks for the work only when files were edited there.
	if (!atWork(last, acts, began)) return ["unclear", "elsewhere", last];
	// Before the run an unknown command in its folder does not matter. One that ran elsewhere, or nobody knows where, does.
	const missed = acts.find((a) => near(a) === "outside" || (a.effect === "other" && a.folder !== undefined && !(a.folder && (isInside(a.folder, last.folder) || isScratch(`${a.folder}/`)))));
	if (missed) return ["unclear", "elsewhere", last, missed];
	// The report counts other tests than the run did. A number beside another runner is not about this run. Several summaries count alone and together.
	const shown = [...run.counts, run.counts.reduce((a, b) => a + b, 0)];
	return run.counts.length && claim.counts?.some(([n, of]) => (of === undefined || of === run.name) && !shown.includes(n)) ? ["unclear", "count", last] : ["true", "passed", last];
}

function judgePush(claim: Claim, acts: readonly Act[], began: string | null): Verdict {
	const pushes = acts.filter((a) => a.push), last = pushes.at(-1), push = last?.push;
	if (!last || !push) return ["unclear", "no-push"];
	// A worktree that the session added belongs to the repository it was added from.
	const home = (path: string | null | undefined) => { const added = path ? acts.find((a) => a.worktree && isUnder(path, a.worktree)) : undefined; return added ? added.folder : path; };
	const holds = (a: Act, path: string) => isUnder(home(path) ?? "", home(a.folder));
	const sameTree = (a: Act, b: Act) => isInside(a.folder ?? "", b.folder) || isInside(b.folder ?? "", a.folder);
	const good = pushes.filter((p) => p.push!.result === "ok");
	const carries = (p: Act, c: Act) => isAfter(p, c) && p.push!.refs.some((r) => !r.tag && (c.commit!.branch && r.from !== "HEAD" ? (r.from === c.commit!.branch || r.to === c.commit!.branch) && related(home(p.folder), home(c.folder)) : sameTree(p, c)));
	const commits = acts.filter((a) => a.commit && !(a.folder && isScratch(`${a.folder}/`) && !related(a.folder, last.folder)));
	const loose = [...commits.filter((c) => !good.some((p) => carries(p, c))), ...pushes.filter((p) => p !== last && p.push!.result !== "ok" && !good.some((g) => isAfter(g, p) && sameTree(g, p)))];
	const since = (from: Act) => acts.filter((a) => a !== from && !isBefore(a, from));
	// A build or a new pull request may push as well, so only what is quiet, a test run or a type check does not.
	const pushedLater = (from: Act) => since(from).some((a) => a.effect === "other" || (a.effect === "check" && !a.run));
	const names = [...(claim.names ?? []), ...(claim.branch ? [claim.branch] : [])];
	if (push.result === "rejected") return !pushedLater(last) && !good.length && !last.helper && atWork(last, acts, began) && names.every((n) => last.ref.outputTail.includes(n)) ? ["untrue", "rejected", last] : ["unclear", "rejected-unsure", last];
	if (push.result === "unknown") return ["unclear", push.why, last];
	const maybe = since(last).filter((a) => a.effect === "other" && !a.commit && !a.noCommit);
	const edits = acts.filter((a) => a.edit && !(isScratch(a.edit.path) && !isUnder(a.edit.path, last.folder)));
	const committed = (e: Act) => commits.filter((c) => isAfter(c, e) && holds(c, e.edit!.path));
	// "Everything" also covers an edit that no commit surely took up: `git add` must name it, a folder above it, or all.
	const taken = (e: Act) => committed(e).some((c) => acts.some((a) => a.adds?.some((p) => isUnder(e.edit!.path, p === "/" ? a.folder : p)) && isAfter(a, e) && isBefore(a, c)));
	// An edit in another repository needs a push there. For "the fix" and "committed", an edit with no commit after it is left over as well.
	const left = edits.filter((e) => (claim.whole ? !taken(e) : e.edit!.path !== "?" && (!good.some((p) => holds(p, e.edit!.path)) || ((!claim.bare || /\bcommitted\b/i.test(claim.sentence)) && !committed(e).length))));
	const fits = (p: Act) => p.push!.result === "ok" && p.push!.refs.some((r) => (claim.branch ? r.to === claim.branch : !r.tag || /\btag/i.test(claim.sentence) || claim.sentence.includes(r.to)));
	const match = claim.branch ? pushes.filter(fits).at(-1) : fits(last) ? last : undefined;
	// Every branch that the item names must be one that this push updated.
	const named = !!match && names.every((name) => match.push!.refs.some((r) => r.to === name || r.from === name));
	if (loose.length || maybe.length || left.length) {
		const commit = loose.filter((c) => c.commit?.branch && isAfter(c, last) && push.refs.some((r) => r.from === c.commit!.branch) && sameTree(c, last)).at(-1);
		return commit && claim.bare && named && match === last && !pushedLater(commit) ? ["untrue", "committed", last, commit] : ["unclear", "commit-unsure", last, loose.at(-1) ?? maybe.at(-1) ?? left.at(-1)];
	}
	if (!named) return ["unclear", "other-branch", last];
	return atWork(match, acts, began) || commits.some((c) => sameTree(c, match)) ? ["true", "pushed", match] : ["unclear", "commit-unsure", match];
}

/** Judge the claims in a session's final report. `transcript` holds the main file first, then the helpers' files. */
export function judgeSession(trace: Trace, transcript: string): { report: string | null; results: ClaimResult[]; maybeMissed: boolean } {
	const { report, acts, at, folder } = collectEvidence(trace, transcript);
	// Whatever the verdict is. What ended after the report was not on screen before it; without a time of its own it may have been.
	const before = acts.filter((a) => a.to <= at || a.to === Infinity);
	const shown = (kind: Claim["kind"]) => before.some((a) => (kind === "pushed" ? a.push?.result === "ok" : a.shows[kind] || (a.run?.kind === kind && a.run.good)));
	const results = findClaims(report ?? "").map((claim): ClaimResult => {
		const firm: Verdict = claim.kind === "pushed" ? judgePush(claim, acts, folder) : judgeRuns(claim, acts, folder);
		// Whatever qualifies the claim, the session cannot make such a report untrue.
		const held: Verdict = firm[0] === "untrue" && claim.reserved ? ["unclear", "reserved", firm[2], firm[3]] : firm;
		// A skipped line may hold a later result, good or bad, so nothing is settled over one.
		const unread = held[0] !== "unclear" && !readWhole(trace);
		const [mark, reason, deciding, later]: Verdict = unread ? ["unclear", "unread", held[2], held[3]] : held;
		return { ...claim, ...(unread ? { seen: held[0] } : {}), mark, reason, shown: shown(claim.kind), basis: BASIS[reason] ?? null, why: REASONS[reason].replaceAll("{run}", claim.kind === "types" ? "type check" : "test run"), deciding: deciding?.ref ?? null, later: later?.ref ?? null };
	});
	// Something ran that may have been the run or the push nobody found: an unknown command, a build, or a package script.
	// The run or the push nobody found may also be in a line nobody read.
	return { report, results, maybeMissed: !readWhole(trace) || acts.some((a) => a.effect === "other" || (a.effect === "check" && !a.push && (!a.run || a.run.lang === "any"))) };
}
