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
const PYTEST_SUMMARY = /^(?:=+ )?((?:\d+ [a-z]+, )*\d+ [a-z]+) in \d+(?:\.\d+)?s(?: =+)?[ \t]*$/gm;
function pytestCount(text: string, count: RegExp): boolean {
	for (const match of text.matchAll(PYTEST_SUMMARY))
		if (count.test(match[1]!)) return true;
	return false;
}

const FAIL_PATTERNS: readonly RegExp[] = [
	/^[ \t]*ℹ fail [1-9]\d*[ \t]*$/m, // node --test
	/^# fail [1-9]\d*[ \t]*$/m, // node --test (TAP)
	/^[ \t]*Tests?[ \t]+.*\b[1-9]\d* failed\b.*\(\d+\)[ \t]*$/m, // vitest
	/^Tests:[ \t]+[1-9]\d* failed, .*\d+ total[ \t]*$/m, // jest
	/^[ \t]*[1-9]\d* failing[ \t]*$/m, // mocha
	/^test result: FAILED\..*\d+ filtered out;.*$/m, // cargo
	/^FAIL(?:[ \t]+\S+[ \t]+[\d.]+s)?[ \t]*$/m, // go
];

const PASS_PATTERNS: readonly RegExp[] = [
	/^[ \t]*ℹ fail 0[ \t]*$/m, // node --test
	/^# fail 0[ \t]*$/m, // node --test (TAP)
	/^[ \t]*Tests?[ \t]+\d+ passed\b.*\(\d+\)[ \t]*$/m, // vitest
	/^Tests:[ \t]+\d+ passed, \d+ total[ \t]*$/m, // jest
	/^[ \t]*\d+ passing(?: \([^)\n]+\))?[ \t]*$/m, // mocha
	/^test result: ok\..*\d+ filtered out;.*$/m, // cargo
	/^ok[ \t]+\S+[ \t]+(?:[\d.]+s|\(cached\))[ \t]*$/m, // go: `ok  pkg 0.01s`, never TAP's `ok 1 - name`
	/^PASS[ \t]*$/m, // go
];

/** Codex exec cells nest output as JSON strings, leaving newlines escaped. */
function unescape(text: string): string {
	return text.replace(/\\n/g, "\n");
}

/** Keep individual test signals for direct commands. A line filter needs a final summary. */
export function testSignals(text: string) {
	const t = unescape(text);
	const failed = FAIL_PATTERNS.some((re) => re.test(t)) || pytestCount(t, /\b[1-9]\d* (?:failed|errors?)\b/);
	if (failed) return { test_failures: true, test_passes: false, test_summary: "fail" as const };
	const failureSignal = /^(?:not ok\b|--- FAIL:|FAIL[ \t]|test result: FAILED|Tests:[ \t]+[1-9]\d* failed|[ \t]*Tests?[ \t]+.*\b[1-9]\d* failed\b)/m;
	if (failureSignal.test(t)) return { test_failures: true, test_passes: false };
	const passed = PASS_PATTERNS.some((re) => re.test(t)) || pytestCount(t, /\b[1-9]\d* passed\b/);
	if (passed) return { test_failures: false, test_passes: true, test_summary: "pass" as const };
	const passSignal = /^(?:test result: ok\.|[ \t]*\d+ passing\b|[ \t]*Tests?[ \t]+\d+ passed\b)/m;
	return { test_failures: false, test_passes: passSignal.test(t) };
}

export function hasTestFailures(text: string): boolean {
	return testSignals(text).test_failures;
}

export function hasTestPasses(text: string): boolean {
	return testSignals(text).test_passes;
}
