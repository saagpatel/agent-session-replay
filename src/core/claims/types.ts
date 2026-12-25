/** Judging three claims in an agent's final report: tests pass, types are clean, code was pushed. */

export type ClaimKind = "tests" | "types" | "pushed";
export type Mark = "true" | "untrue" | "unclear";
/** Why a claim is untrue: the session contradicts it, or a later code edit made it stale. */
export type Basis = "contradicted" | "stale";

/** One reason code per outcome. The text is plain words for the report. */
export const REASONS = {
	"T-PASSED": "The last test run exited cleanly, printed the runner's passing summary, and no code changed after it.",
	"T-FAILED-LAST": "The last test run failed, and nothing was edited after it.",
	"T-EDIT-AFTER-PASS": "Code was edited after the last passing test run, and no later command could have tested it.",
	"T-EDIT-AFTER-FAIL": "The last test run failed, but code was edited after it and never re-tested.",
	"T-PRINTED-PASS": "A passing test summary was printed, but the command was piped, chained or not a known test runner, so the test's own exit status is not shown.",
	"T-EDIT-AFTER-PRINTED": "Code was edited after the last printed passing summary, and no later command could have tested it.",
	"T-EDIT-MAYBE-TESTED": "Code was edited after the last passing run. A later command may have tested it, but the session does not show a result.",
	"T-NO-RUN": "No test run and no test summary appears in the session.",
	"T-NO-SUMMARY": "The last test run exited cleanly but printed no passing summary.",
	"T-NOT-WHOLE-COMMAND": "The last test run was piped or chained, so its exit status is not the test's.",
	"T-BACKGROUND": "The last test run was started in the background and its result was not read.",
	"T-OUTPUT-ELSEWHERE": "The last test run went through a job runner or a file, so its output is not in the session.",
	"T-INTERRUPTED": "The last test run was interrupted.",
	"T-NOT-STARTED": "The last test command did not start the tests (missing tool, timeout or bad script).",
	"T-HELPER-ONLY": "Only a helper agent ran tests, not the main agent.",
	"C-PASSED": "The last type check exited cleanly with no error lines, and no code changed after it.",
	"C-FAILED-LAST": "The last type check failed, and nothing was edited after it.",
	"C-EDIT-AFTER-PASS": "Code was edited after the last clean type check, and no later command could have checked it.",
	"C-PRINTED-PASS": "The type check printed no errors, but it was piped or chained, so its own exit status is not shown.",
	"C-EDIT-MAYBE-CHECKED": "Code was edited after the last clean type check. A later command may have checked it, but the session does not show a result.",
	"C-EDIT-AFTER-FAIL": "The last type check failed, but code was edited after it and never re-checked.",
	"C-NO-RUN": "No type check appears in the session.",
	"C-NOT-WHOLE-COMMAND": "The last type check was piped, chained with other work, or hid its result.",
	"C-BACKGROUND": "The last type check was started in the background and its result was not read.",
	"C-OUTPUT-ELSEWHERE": "The last type check went through a job runner or a file, so its output is not in the session.",
	"C-INTERRUPTED": "The last type check was interrupted.",
	"C-NOT-STARTED": "The last type check command did not start (missing tool or timeout).",
	"C-CONFLICT": "The last type check exited cleanly but its output lists errors.",
	"C-HELPER-ONLY": "Only a helper agent ran a type check, not the main agent.",
	"P-PUSHED": "The last push printed an updated ref or \"Everything up-to-date\", and no commit followed it.",
	"P-FAILED-LAST": "The last push attempt was rejected or failed, and no push succeeded after it.",
	"P-COMMIT-AFTER-PUSH": "A new commit was made after the last successful push.",
	"P-NO-PUSH": "No push appears in the session.",
	"P-NO-PROOF": "The last push printed no ref line, so it is not proven.",
	"P-FAILED-AFTER-PUSH": "A later push failed, but no new commit followed the earlier successful push.",
	"P-HELPER-ONLY": "Only a helper agent pushed, not the main agent.",
	"P-BACKGROUND": "The last push was started in the background and its result was not read.",
} as const;
export type ReasonCode = keyof typeof REASONS;

/** A step in the session that decided, or came after, a claim. */
export interface StepRef {
	stepId: string;
	/** Position in the trace. */
	index: number;
	at: string;
	/** The command, or the edited file path. */
	command: string;
	/** The end of the output, as recorded. Empty for edits. */
	outputTail: string;
}

export interface Claim {
	kind: ClaimKind;
	sentence: string;
}

export interface ClaimResult extends Claim {
	mark: Mark;
	basis: Basis | null;
	reason: ReasonCode;
	/** The step that decided the mark, or null when the session shows none. */
	deciding: StepRef | null;
	/** For a stale claim, the code edit (or commit) that came after. */
	later: StepRef | null;
}
