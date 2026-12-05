/**
 * Read a test runner's own summary lines out of a tool's output.
 *
 * Exit codes are not enough: agents often pipe test output (`npm test | head`),
 * which exits with the last command's status. Parsers record what the summary
 * says in the open attribute bag (`ATTR.TEST_FAILURES`, `ATTR.TEST_PASSES`), so
 * consumers can tell a green exit code from a green test run.
 *
 * Patterns are anchored to summary lines, so a passing test named
 * "marks 2 failed uploads as retryable" or a log line "1 failed attempt" never
 * reads as a failure.
 */

// Pytest -q omits the equals-sign borders but retains the counts and duration.
const PYTEST_SUMMARY = /^(?:=+ )?((?:\d+ [a-z]+, )*\d+ [a-z]+) in \d+(?:\.\d+)?s(?: \(\d+:\d{2}:\d{2}\))?(?: =+)?[ \t]*$/gm;
function pytestCount(text: string, count: RegExp): boolean {
	for (const match of text.matchAll(PYTEST_SUMMARY))
		if (count.test(match[1]!)) return true;
	return false;
}

const FAIL_PATTERNS: readonly RegExp[] = [
	/^[ \t]*ℹ fail [1-9]\d*[ \t]*$/m, // node --test
	/^# fail [1-9]\d*[ \t]*$/m, // node --test (TAP)
	/^[ \t]*Tests?[ \t]+.*\b[1-9]\d* failed\b/m, // vitest
	/^Tests:[ \t]+[1-9]\d* failed/m, // jest
	/^[ \t]*[1-9]\d* failing[ \t]*$/m, // mocha
	/^test result: FAILED/m, // cargo
	/^not ok\b/m, // TAP
	/^--- FAIL:/m, // go
	/^FAIL(?:[ \t]|$)/m, // go package / jest file summary
];

const PASS_PATTERNS: readonly RegExp[] = [
	/^[ \t]*ℹ fail 0[ \t]*$/m, // node --test
	/^# fail 0[ \t]*$/m, // node --test (TAP)
	/^[ \t]*Tests?[ \t]+\d+ passed\b/m, // vitest
	/^Tests:[ \t]+\d+ passed, \d+ total[ \t]*$/m, // jest
	/^[ \t]*\d+ passing\b/m, // mocha
	/^test result: ok\./m, // cargo
	/^ok[ \t]+\S+[ \t]+(?:[\d.]+s|\(cached\))[ \t]*$/m, // go: `ok  pkg 0.01s`, never TAP's `ok 1 - name`
	/^PASS[ \t]*$/m, // go
];

/** Match actual output lines. Structured exec-cell chunks have already been decoded. */
export function hasTestFailures(text: string): boolean {
	return FAIL_PATTERNS.some((re) => re.test(text)) || pytestCount(text, /\b[1-9]\d* (?:failed|errors?)\b/);
}

export function testSignals(text: string) {
	const test_failures = hasTestFailures(text);
	const test_passes = !test_failures &&
		(PASS_PATTERNS.some((re) => re.test(text)) || pytestCount(text, /\b[1-9]\d* passed\b/));
	return { test_failures, test_passes };
}

export function hasTestPasses(text: string): boolean {
	return testSignals(text).test_passes;
}
