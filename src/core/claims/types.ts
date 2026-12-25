/** Three claims an agent makes in its final report, judged against what the session shows. */

export type ClaimKind = "tests" | "types" | "pushed";
export type Mark = "true" | "untrue" | "unclear";
/** Why a claim is untrue: the last result says the opposite, or the work changed after the last good result. */
export type Basis = "contradicted" | "stale";

/** One reason per outcome, in plain words. `{run}` is "test run" or "type check". */
export const REASONS = {
	"passed": "The last {run} was the whole command, exited cleanly, showed no failure, and nothing that it covers changed after it.",
	"failed": "The last {run} failed, and nothing changed after it.",
	"edited": "Code that the last good {run} covers was edited after it, and no later command could have repeated the {run}.",
	"no-run": "The session shows no {run} that this checker can read.",
	"printed": "A good result was printed, but not by a {run} whose own exit status is shown.",
	"changed": "Files changed, or may have changed, during or after the last good {run}. The session does not settle whether that matters.",
	"changed-after-fail": "The last {run} failed. Files changed, or may have changed, during or after it, and no later result is shown.",
	"mixed": "The last {run} failed, but an earlier one passed on the same files, or it may not be the one the report speaks of.",
	"other-failed": "The last {run} passed, but a different one failed before it and was not repeated.",
	"part": "The last {run} passed, but it was limited to named files, a filter or one script.",
	"elsewhere": "The last {run} passed, but files outside its reach were edited in this session.",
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
	"other-branch": "The last push updated a tag or a branch other than the one the report names.",
	"rejected-unsure": "The last push was rejected, but an earlier push or a later command may have done the work.",
	"commit-unsure": "A commit, or a command that may have made one, has no push after it that surely carries it.",
} as const;
export type ReasonCode = keyof typeof REASONS;

export interface Claim {
	kind: ClaimKind;
	sentence: string;
	/** False when the words cover only a part, or name open failures. Such a claim is never called untrue. */
	whole: boolean;
	/** The branch a push claim names. */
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
	deciding: StepRef | null;
	later: StepRef | null;
}
