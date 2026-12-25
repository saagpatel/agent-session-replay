import { test } from "node:test";
import assert from "node:assert/strict";
import { findClaims } from "./find.ts";

const kinds = (text: string) => findClaims(text).map((c) => c.kind);
const FOUND: Array<[text: string, kinds: string]> = [
	["All tests pass.", "tests"], ["142 tests passed.", "tests"], ["614 passed, 0 failed in the suite.", "tests"], ["5/5 tests pass.", "tests"], ["✅ `pnpm test` passes", "tests"],
	["The test suite is green and types are clean.", "tests types"], ["tsc --noEmit is clean, and I pushed the branch to origin.", "types pushed"], ["There are no type errors.", "types"],
	["Tests pass, but the type check fails.", "tests"], ["I've pushed everything.", "pushed"], ["All 9 tests passed on the branch before the merge, with no uncommitted changes.", "tests"],
	["All tests pass, types are clean, pushed.", "tests types pushed"],
];
for (const [text, want] of FOUND) test(`a claim: ${text}`, () => assert.equal(kinds(text).join(" "), want));

const NOT: Record<string, string[]> = {
	negated: ["Tests do not pass.", "No tests pass.", "0 tests passed.", "0 of 12 tests pass.", "I did not run the tests.", "Not pushed yet.", "Types aren't clean.", "The type check fails.", "None of the tests pass.", "Each new test runs red, then green."],
	conditional: ["The tests should pass.", "CI will run the tests.", "If the tests pass, push.", "Tests pass when the server runs.", "Hopefully the tests pass.", "Ready to be pushed.", "Could the tests pass now?", "Do the tests pass?"],
	instruction: ["Run the tests to verify they pass.", "Acceptance: the tests pass.", "Add a type check, tsc --noEmit is clean.", "Make that a commit with all suites green."],
	partial: ["Tests pass except for 2 failures.", "12 passed, 3 failed.", "3 of 5 tests pass.", "3/5 tests passed.", "Most tests pass.", "Only the unit tests pass.", "Nearly all tests pass."],
	"about something else": ["The test's own version check passed.", "I ran the sync, which pushed the change into the copies."],
	past: ["The old tests passed before my change.", "Tests passed earlier.", "The tests were green yesterday."],
	"somebody else's report": ["The assessment says its tests pass.", "The helper reports 63 tests passing.", "CI is green, tests pass."],
	quoted: ["```\nAll tests pass\n```", "> tests pass", 'The banner now reads "All tests pass".', "The line “types are clean” is gone.", "It prints `all tests passed` at the end.", "```\nAll tests pass"],
	"another language": ["Typecheck ist noch nicht ok.", "Die Tests sind nicht green.", "Los tests no pasan, typecheck ok.", "Tous les tests pass pas.", "Tests: läuft, alles green.", "Alle Tests laufen durch."],
};
for (const [why, texts] of Object.entries(NOT)) test(`no claim: ${why}`, () => { for (const text of texts) assert.deepEqual(kinds(text), [], text); });

test("a claim about a part, or next to open failures, is marked as not about everything", () => {
	const whole = (text: string) => findClaims(text)[0]?.whole;
	for (const text of ["All tests pass.", "Tests pass.", "Done: all 12 tests pass.", "Types are clean."]) assert.equal(whole(text), true, text);
	for (const text of ["The new tests pass.", "The parser tests pass.", "No new type errors.", "Types are clean in src/ui.", "All tests pass. Two known failures remain."]) assert.equal(whole(text), false, text);
});

test("the branch that a push claim names", () => {
	assert.equal(findClaims("Pushed to `main`.")[0]?.branch, "main");
	assert.equal(findClaims("I pushed the fix to origin/feat/a-b.")[0]?.branch, "feat/a-b");
	assert.equal(findClaims("Pushed to GitHub.")[0]?.branch, undefined);
});

test("long odd text is read in little time", () => {
	const n = 60_000;
	for (const text of [" ".repeat(n), "tests ".repeat(n), "`".repeat(n), '"'.repeat(n), "all ".repeat(n) + "x", "pushed to ".repeat(n), "1".repeat(n), "a/".repeat(n), "pushed to " + "a-".repeat(n), "fail known ".repeat(n), "no ".repeat(n), "```x".repeat(n)]) {
		const start = performance.now();
		findClaims(text);
		assert.ok(performance.now() - start < 1_000, JSON.stringify(text.slice(0, 12)));
	}
});
