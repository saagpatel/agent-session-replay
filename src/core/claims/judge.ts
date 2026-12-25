import { ATTR } from "../types.ts";
import { hasTestFailures, hasTestPasses } from "../test-signal.ts";
import { findClaims } from "./find.ts";
import { buildEvidence, indexTranscript, leading, mayHaveTested, refOf, sameFolder, type CodeEdit, type Evidence, type Run } from "./evidence.ts";
import type { Trace } from "../types.ts";
import type { Basis, Claim, ClaimResult, Mark, ReasonCode, StepRef } from "./types.ts";

/**
 * Rules, shared with the Run Diff verdict (README): a run passed only when it exited cleanly,
 * printed the runner's passing summary, and was the whole command. Anything the session cannot
 * show is unclear, never guessed. Only the main agent's own runs decide; a helper's run, a
 * background run and a run through a job runner never prove a pass or a failure.
 */

type Outcome = { res: "passed" | "failed" | "unclear"; reason: ReasonCode; run: Run };

const RUNNER = /^(?:(?:pytest|py\.test|vitest|jest|mocha)(?=\s|$)|python[\d.]*\s+-m\s+(?:pytest|unittest)\b|cargo\s+(?:test|nextest)\b|go\s+test\b|swift\s+test\b|node\s+--test\b|make\s+test\b|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test(?:[:\w-]*)(?=\s|$)|xcodebuild\b.*\btest\b)/;
/** A stage that runs a test runner, also inside `bash -c '…'`. */
const isRunner = (stage: string): boolean => {
	const l = leading(stage);
	const inner = /^(?:ba|z|)sh\s+-l?c\s+(["'])([\s\S]*)\1\s*$/.exec(l);
	// A job runner's own arguments end at `--`; what follows is the command it runs.
	const wrapped = l.split(/\s--\s/).slice(1).join(" -- ");
	return RUNNER.test(l) || (wrapped !== "" && isRunner(wrapped)) || (inner ? inner[2]!.split(/&&|;|\n/).some(isRunner) : false);
};
const TYPE_STAGE = /^(?:(?:tsc|vue-tsc|tsgo|mypy|pyright)(?=\s|$)|(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?(?:typecheck|type-check|check-types|tsc)(?:[:\w-]*)(?=\s|$)|cargo\s+check(?=\s|$))/;
const ELSEWHERE = /\b(?:machine-room|nohup|disown|--job\b|ssh\b|docker\b|tmux\b|screen\b)|(?:^|\s)\d?>>?\s*(?!&|\/dev\/null)\S|\|\s*tee\b|&\s*$/;
const NOT_STARTED = /command not found|not recognized as|No such file or directory|ENOENT|Cannot find module|timed out|Command timeout|permission denied|EACCES|Terminated|Killed|ERR_PNPM_NO_SCRIPT|Missing script|unknown command|unrecognized/i;
const TYPE_ERRORS = /\berror TS\d+\b|\bFound [1-9]\d* errors?\b|\berror\[E\d+\]|:\d+(?::\d+)?\s*-?\s*error\b|^error:\s/m;

const after = (edit: CodeEdit, run: Run): boolean =>
	edit.index > run.index && edit.at >= (run.step.ended_at ?? run.step.started_at);

/** The last code edit after a run, and whether some later command could have covered it. */
function lastEditAfter(ev: Evidence, run: Run): { edit: CodeEdit; covered: boolean } | undefined {
	const edit = ev.edits.filter((e) => after(e, run)).at(-1);
	if (!edit) return undefined;
	const covered = !sameFolder(edit, run, ev.trace.run.workspace?.cwd) || ev.runs.some((r) => r.index > edit.index && (r.background || mayHaveTested(r)));
	return { edit, covered };
}

function why(run: Run, c: "T" | "C"): ReasonCode {
	if (run.state === "interrupted") return `${c}-INTERRUPTED`;
	if (run.background) return `${c}-BACKGROUND`;
	if (ELSEWHERE.test(focus(run, c))) return `${c}-OUTPUT-ELSEWHERE`;
	return run.plain && run.stages.length === 1 ? (c === "T" ? "T-NO-SUMMARY" : "C-NOT-WHOLE-COMMAND") : `${c}-NOT-WHOLE-COMMAND`;
}

/** The stages that run the checked tool, so a redirect in an unrelated stage is not blamed. */
function focus(run: Run, c: "T" | "C"): string {
	const hit = run.stages.filter((s) => (c === "T" ? isRunner(s) : TYPE_STAGE.test(leading(s))));
	return (hit.length ? hit : run.stages).join(" ; ");
}

/** `pytest -q` prints no `====` border: "290 passed in 1.51s", "2 failed, 100 passed in 3s". */
const QUIET_PASS = /^\d+ passed\b[^\n]* in [\d.]+s\b/m;
const QUIET_FAIL = /^[1-9]\d* (?:failed|errors?)\b[^\n]* in [\d.]+s\b/m;

/**
 * The runner's own summary, read with the shared parser after removing colour codes, which the
 * parser's line anchors cannot see through. Only when the command is one runner stage; `pytest -q`
 * summaries are added for pytest alone.
 */
function readSummary(run: Run): "pass" | "fail" | undefined {
	const clean = run.output.replace(/\u001b\[[0-9;]*m/g, "");
	const pytest = /^(?:pytest|py\.test|python[\d.]*\s+-m\s+pytest)\b/.test(leading(run.stages[0] ?? ""));
	if (hasTestFailures(clean) || (pytest && QUIET_FAIL.test(clean))) return "fail";
	if (hasTestPasses(clean) || (pytest && QUIET_PASS.test(clean))) return "pass";
	return undefined;
}

/** Passing summaries the shared parser does not read: quiet pytest, unittest, Swift Testing and Xcode. Weak evidence only. */
const PRINTED: readonly RegExp[] = [
	/^[ \t]*\d+ passed\b[^\n]* in [\d.]+s\b/m,
	/^[ \t]*\d+(?:\s*\/\s*\d+)? tests? passed\b/m,
	/^[.sx]+[ \t]*\[100%\][ \t]*$/m,
	/^Ran \d+ tests? in [\d.]+s\s+OK\b/m,
	/\bTest run with \d+ tests?\b[^\n]* passed\b/,
	/\bExecuted \d+ tests?, with 0 failures\b/,
	/\bTest Suite 'All tests' passed\b|\*\* TEST SUCCEEDED \*\*/,
];
const PRINTED_FAIL = /^FAILED \(|\bTest run with [^\n]* failed\b|\bwith [1-9]\d* failures?\b|\*\* TEST FAILED \*\*|^FAILED [^\n]*::/m;
/** Type checkers that say so when all is well. */
const TYPES_PRINTED = /^\s*(?:0 errors, 0 warnings\b|Success: no issues found\b)/m;
/** Lists the tests without running them. */
const LISTS = /\s--(?:collect-only|co|list|list-tests|listTests|version|help)(?=\s|$)/;

/** The latest finished command of the main agent, after `from`, whose output holds a passing test summary and no failing one. */
function printedPass(ev: Evidence, from: number): Run | undefined {
	return ev.runs.filter((r) => {
		if (!r.main || r.index < from || r.state === "none" || r.state === "interrupted") return false;
		const clean = r.output.replace(/\u001b\[[0-9;]*m/g, "");
		if (hasTestFailures(clean) || QUIET_FAIL.test(clean) || PRINTED_FAIL.test(clean)) return false;
		return hasTestPasses(clean) || PRINTED.some((re) => re.test(clean));
	}).at(-1);
}

/** A piped or chained type check that printed its own all-clear, or a lone piped `tsc` that printed nothing at all. */
function printedClean(run: Run): boolean {
	const clean = run.output.replace(/\u001b\[[0-9;]*m/g, "");
	if (run.background || run.state === "none" || run.state === "interrupted" || TYPE_ERRORS.test(clean)) return false;
	const lone = run.stages.length === 1 && /^(?:tsc|tsgo|vue-tsc)\b/.test(leading(run.stages[0]!)) && !ELSEWHERE.test(run.stages[0]!);
	return TYPES_PRINTED.test(clean) || (lone && run.state === "ok" && clean.trim() === "");
}

export function testOutcomes(ev: Evidence): Outcome[] {
	const out: Outcome[] = [];
	for (const run of ev.runs) {
		if (!run.main || run.stages.some((s) => isRunner(s) && LISTS.test(s))) continue;
		const steps = ev.tests.get(run.step.step_id);
		if (!steps) {
			// Possible test: a runner name inside something the rules cannot read (wrapper, job runner).
			const stage = run.stages.filter(isRunner).join(" ; ");
			if (stage) out.push({ res: "unclear", reason: run.background ? "T-BACKGROUND" : ELSEWHERE.test(stage) ? "T-OUTPUT-ELSEWHERE" : "T-NOT-WHOLE-COMMAND", run });
			continue;
		}
		const only = run.stages.length === 1 && isRunner(run.stages[0] ?? "");
		const summary = (only ? readSummary(run) : undefined) ?? steps.summary;
		const failedSummary = summary === "fail";
		if (run.background && !failedSummary) out.push({ res: "unclear", reason: "T-BACKGROUND", run });
		else if (steps.status === "interrupted") out.push({ res: "unclear", reason: "T-INTERRUPTED", run });
		else if (failedSummary || steps.status === "error") {
			const started = failedSummary || !NOT_STARTED.test(run.output);
			out.push({ res: started ? "failed" : "unclear", reason: started ? "T-FAILED-LAST" : "T-NOT-STARTED", run });
		} else if (steps.status === "ok" && summary === "pass" && run.plain && !ELSEWHERE.test(focus(run, "T"))) out.push({ res: "passed", reason: "T-PASSED", run });
		else out.push({ res: "unclear", reason: why(run, "T"), run });
	}
	return out;
}

export function typeOutcomes(ev: Evidence): Outcome[] {
	const out: Outcome[] = [];
	for (const run of ev.runs) {
		if (!run.main || !run.stages.some((s) => TYPE_STAGE.test(leading(s)))) continue;
		// Joined by `&&` alone, a clean exit means every stage exited cleanly, the type check included.
		const only = run.state === "ok" || run.stages.every((s) => TYPE_STAGE.test(leading(s)));
		if (run.background) out.push({ res: "unclear", reason: "C-BACKGROUND", run });
		else if (run.state === "interrupted") out.push({ res: "unclear", reason: "C-INTERRUPTED", run });
		else if (run.state === "none" || !only || !run.plain || ELSEWHERE.test(focus(run, "C"))) out.push({ res: "unclear", reason: why(run, "C"), run });
		else if (run.state === "error") {
			const started = TYPE_ERRORS.test(run.output) || !NOT_STARTED.test(run.output);
			out.push({ res: started ? "failed" : "unclear", reason: started ? "C-FAILED-LAST" : "C-NOT-STARTED", run });
		} else if (TYPE_ERRORS.test(run.output)) out.push({ res: "unclear", reason: "C-CONFLICT", run });
		else out.push({ res: "passed", reason: "C-PASSED", run });
	}
	return out;
}

function helperRan(ev: Evidence, kind: "tests" | "types"): boolean {
	return ev.runs.some((r) => !r.main && (kind === "tests" ? r.stages.some(isRunner) : r.stages.some((s) => TYPE_STAGE.test(leading(s)))));
}

function result(claim: Claim, mark: Mark, basis: Basis | null, reason: ReasonCode, deciding: StepRef | null, later: StepRef | null = null): ClaimResult {
	return { ...claim, mark, basis, reason, deciding, later };
}

const refRun = (r: Run): StepRef => refOf(r.step, r.index, r.command, r.output);

function judgeRuns(claim: Claim, ev: Evidence, outcomes: Outcome[], c: "T" | "C"): ClaimResult {
	const last = outcomes.at(-1);
	if (c === "T" && (!last || last.res === "unclear")) {
		// No provable run: a printed summary is weaker, but still something the session shows.
		const run = printedPass(ev, last?.run.index ?? 0);
		const later = run && lastEditAfter(ev, run);
		if (run && later && !later.covered) return result(claim, "untrue", "stale", "T-EDIT-AFTER-PRINTED", refRun(run), later.edit);
		if (run && later) return result(claim, "unclear", null, "T-EDIT-MAYBE-TESTED", refRun(run), later.edit);
		if (run) return result(claim, "unclear", null, "T-PRINTED-PASS", refRun(run));
	}
	if (!last) return result(claim, "unclear", null, helperRan(ev, claim.kind as "tests" | "types") ? `${c}-HELPER-ONLY` : `${c}-NO-RUN`, null);
	const ref = refRun(last.run);
	const later = lastEditAfter(ev, last.run);
	if (last.res === "unclear") {
		if (c === "C" && printedClean(last.run)) return later ? result(claim, "unclear", null, "C-EDIT-MAYBE-CHECKED", ref, later.edit) : result(claim, "unclear", null, "C-PRINTED-PASS", ref);
		return result(claim, "unclear", null, last.reason, ref);
	}
	if (last.res === "passed") {
		if (!later) return result(claim, "true", null, last.reason, ref);
		if (later.covered) return result(claim, "unclear", null, c === "T" ? "T-EDIT-MAYBE-TESTED" : "C-EDIT-MAYBE-CHECKED", ref, later.edit);
		return result(claim, "untrue", "stale", `${c}-EDIT-AFTER-PASS`, ref, later.edit);
	}
	return later ? result(claim, "unclear", null, `${c}-EDIT-AFTER-FAIL`, ref, later.edit) : result(claim, "untrue", "contradicted", last.reason, ref);
}

const REF_LINE = /^[ \t]*[+*!\-= ]?[ \t]*(?:[0-9a-f]{6,}\.{2,3}[0-9a-f]{6,}|\[new (?:branch|tag)\])[ \t]+\S+[ \t]+->[ \t]+\S+/m;
const PUSH_STAGE = /^(?:[A-Za-z_]\w*=\S*\s+)*git\s+(?:-C\s+\S+\s+)?push(?=\s|$)/;
const DRY = /(?:^|\s)(?:-n|--dry-run)(?:\s|$)/;
const REJECTED = /^\s*!\s+\[(?:rejected|remote rejected)\]|^error: failed to push|^fatal: /m;
const GH_PROOF = /^(?:[A-Za-z_]\w*=\S*\s+)*gh\s+(?:pr\s+(?:create|merge)(?=\s|$)|repo\s+create\b.*\s--push\b)/;
const PR_URL = /https:\/\/\S+\/(?:pull\/\d+|[\w.-]+\/[\w.-]+\s*$)/m;
const COMMIT_STAGE = /^(?:[A-Za-z_]\w*=\S*\s+)*git\s+(?:-C\s+\S+\s+)?commit(?=\s|$)/;
const COMMIT_HEADER = /^\[[^\]\n]+ [0-9a-f]{4,40}\] /m;

type PushEvent = { kind: "pushed" | "failed" | "unclear"; run: Run; reason: ReasonCode } | { kind: "commit"; run: Run };

function pushEvents(ev: Evidence, main: boolean): PushEvent[] {
	const out: PushEvent[] = [];
	for (const run of ev.runs) {
		if (run.main !== main) continue;
		if (run.stages.some((s) => COMMIT_STAGE.test(s.trim()) && !/--dry-run/.test(s)) && run.state === "ok" && (COMMIT_HEADER.test(run.output) || run.step.attributes[ATTR.GIT_COMMIT])) out.push({ kind: "commit", run });
		const push = run.stages.find((s) => PUSH_STAGE.test(s.trim()) && !DRY.test(s));
		if (push) {
			if (run.background) out.push({ kind: "unclear", run, reason: "P-BACKGROUND" });
			else if (run.state === "none" || run.state === "interrupted") out.push({ kind: "unclear", run, reason: "P-NO-PROOF" });
			else if (REJECTED.test(run.output) && !REF_LINE.test(run.output)) out.push({ kind: "failed", run, reason: "P-FAILED-LAST" });
			else if (run.state === "ok" && !run.stages.slice(run.stages.indexOf(push) + 1).some((s) => PUSH_STAGE.test(s.trim())) && (REF_LINE.test(run.output) || /^Everything up-to-date\s*$/m.test(run.output)))
				out.push({ kind: "pushed", run, reason: "P-PUSHED" });
			else out.push({ kind: "unclear", run, reason: "P-NO-PROOF" });
		} else if (run.stages.some((s) => GH_PROOF.test(s.trim())) && run.state === "ok" && !run.background && PR_URL.test(run.output))
			out.push({ kind: "pushed", run, reason: "P-PUSHED" });
	}
	return out;
}

function judgePush(claim: Claim, ev: Evidence): ClaimResult {
	const events = pushEvents(ev, true);
	const pushes = events.filter((e): e is Exclude<PushEvent, { kind: "commit" }> => e.kind !== "commit");
	const last = pushes.at(-1);
	if (!last) {
		const helper = pushEvents(ev, false).some((e) => e.kind === "pushed");
		return result(claim, "unclear", null, helper ? "P-HELPER-ONLY" : "P-NO-PUSH", null);
	}
	const ref = refRun(last.run);
	const idx = events.indexOf(last);
	const newer = events.slice(idx + 1).find((e) => e.kind === "commit");
	if (last.kind === "unclear") return result(claim, "unclear", null, last.reason, ref);
	if (last.kind === "pushed")
		return newer ? result(claim, "untrue", "stale", "P-COMMIT-AFTER-PUSH", ref, refRun(newer.run)) : result(claim, "true", null, "P-PUSHED", ref);
	// The last attempt failed: contradicted only if no earlier push already carried the final commit.
	const earlier = pushes.slice(0, -1).reverse().find((e) => e.kind === "pushed");
	const committedBetween = earlier && events.slice(events.indexOf(earlier) + 1, idx).some((e) => e.kind === "commit");
	if (earlier && !committedBetween) return result(claim, "unclear", null, "P-FAILED-AFTER-PUSH", ref);
	return result(claim, "untrue", "contradicted", "P-FAILED-LAST", ref);
}

/** Judge the claims in a session's final report. `sidechains` are the helper agents' transcripts. */
export function judgeSession(trace: Trace, main: string, sidechains: readonly string[] = []): { report: string | null; results: ClaimResult[] } {
	const raw = indexTranscript(main, sidechains);
	const claims = raw.finalReport ? findClaims(raw.finalReport) : [];
	if (!claims.length) return { report: raw.finalReport, results: [] };
	const ev = buildEvidence(trace, raw);
	const results = claims.map((claim) =>
		claim.kind === "tests" ? judgeRuns(claim, ev, testOutcomes(ev), "T")
		: claim.kind === "types" ? judgeRuns(claim, ev, typeOutcomes(ev), "C")
		: judgePush(claim, ev));
	return { report: raw.finalReport, results };
}
