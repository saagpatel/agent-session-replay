/** Three claims an agent makes in its final report, judged against what the session shows. */

export type ClaimKind = "tests" | "types" | "pushed";
export type Mark = "true" | "untrue" | "unclear";
/** Why a claim is untrue: the last result says the opposite, or the work changed after the last good result. */
export type Basis = "contradicted" | "stale";

/** One reason per outcome, in plain words. `{run}` is "test run" or "type check". */
export const REASONS = {
	"passed": "The last {run} was the whole command, exited cleanly, showed no failure, and no change that matters to it is shown after it.",
	"failed": "The last {run} failed, and no change that matters to it is shown after it.",
	"edited": "Code was edited after the last good {run}, and no later command could have repeated it.",
	"unread": "Part of the session was skipped, so what happened in those lines is not known.",
	"no-run": "The session shows no {run} that this checker can read.",
	"printed": "A good result was printed, but not by a {run} whose own exit status is shown.",
	"changed": "Files changed, or may have changed, during or after the last good {run}. The session does not settle whether that matters.",
	"changed-after-fail": "The last {run} failed. Files changed, or may have changed, during or after it, and no later result is shown.",
	"mixed": "The last {run} failed, but another one passed or has no result yet, or it may not be the one the report speaks of.",
	"other-failed": "The last {run} passed, but another one failed or shows no result, and was not repeated.",
	"unknown-run": "The last {run} passed, but a command that this checker does not know failed, or may have been a {run} as well.",
	"count": "The last {run} passed, but it shows another number of passed tests than the report names.",
	"reserved": "The session speaks against the report, but the report itself makes a reservation.",
	"named": "The report names a runner, a language, a suite or a place, or has another sentence about it that may say less, and no good {run} is shown that surely fits all of that.",
	"part": "The last {run} passed, but it covered a part only, or had options or variables that this checker does not know.",
	"elsewhere": "The last {run} passed, but not where the session worked, or files outside its reach were, or may have been, changed.",
	"not-whole": "The last {run} was piped, chained or wrapped, so its own exit status is not shown.",
	"background": "The last {run} went on in the background. Its result is not tied to it here.",
	"no-result": "The last {run} has no usable result: it did not start, was stopped, or ended with an error that is not a listed failure.",
	"no-summary": "The last {run} exited cleanly but printed no summary with a passed test.",
	"conflict": "The last {run} exited cleanly, but its output lists failures.",
	"pushed": "The last push printed the updated branch, and no commit is left without a push.",
	"rejected": "The last push was rejected, and no later command could have pushed.",
	"committed": "A commit was made on the same branch after the last push, and no later command could have pushed it.",
	"no-push": "The session shows no git push that this checker can read.",
	"no-proof": "The last push shows no updated branch, or no result.",
	"other-branch": "The last push updated a tag, or not surely every branch that the report names, or the report has another sentence about pushing that may say less.",
	"rejected-unsure": "The last push was rejected, but an earlier push or a later command may have done the work.",
	"commit-unsure": "A commit, an edit, another push, or a command that may have made a commit is not surely carried by a push, or the push ran outside the work that the session shows.",
} as const;
export type ReasonCode = keyof typeof REASONS;

export interface Claim {
	kind: ClaimKind;
	sentence: string;
	/** The words speak about everything, not about a part or a place. Any other claim is never called untrue. For a push: it says that everything was pushed. */
	whole: boolean;
	/** The report has a word somewhere that may qualify the claim. Such a claim is never called untrue. */
	reserved: boolean;
	/** The runners that a report with a claim about tests or types names anywhere. "?" stands for a language, a suite, a place, a command that cannot be compared, or another sentence about it that is no plain claim. */
	about?: string[];
	/** A push claim about the branch as it is: it names no single thing, and the report speaks of no other commit. */
	bare?: boolean;
	/** The numbers of tests that the claim names, each with the runner when its sentence names one alone. */
	counts?: Array<[count: number, runner?: string]>;
	/** Every branch-like name in the items or lines of push claims, or at the start of another sentence, and "?" for a sentence about pushing that is no plain claim. */
	names?: string[];
	/** The branch a push claim names, or "?" when it names a target that this checker cannot read. */
	branch?: string;
}

/** A step of the session: the one that decided, or the change that came after it. */
export interface StepRef {
	stepId: string;
	/** Position in the trace. */
	index: number;
	/** The command, or the path of the edited file. */
	command: string;
	/** The end of the output. Empty for edits. */
	outputTail: string;
}

export interface ClaimResult extends Claim {
	mark: Mark;
	basis: Basis | null;
	reason: ReasonCode;
	/** The reason as a sentence. */
	why: string;
	/** What the lines that were read would say, when skipped ones keep it from being said. */
	seen?: Mark;
	/** A good result of the kind of the claim, whichever one it was, is shown before the report. */
	shown?: boolean;
	deciding: StepRef | null;
	later: StepRef | null;
}
