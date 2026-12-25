import { test } from "node:test";
import assert from "node:assert/strict";
import { findClaims } from "./find.ts";

const kinds = (text: string) => findClaims(text).map((c) => c.kind);
const FOUND: Array<[text: string, kinds: string]> = [
	["All tests pass.", "tests"], ["142 tests passed.", "tests"], ["614 passed, 0 failed in the suite.", "tests"], ["5/5 tests pass.", "tests"], ["✅ `pnpm test` passes", "tests"],
	["The test suite is green and types are clean.", "tests types"], ["tsc --noEmit is clean, and I pushed the branch to origin.", "types pushed"], ["There are no type errors.", "types"],
	["Tests pass, but the type check fails.", "tests"], ["I've pushed everything.", "pushed"], ["All 9 tests passed on the branch before the merge, with no uncommitted changes.", "tests"],
	["All tests pass, types are clean, pushed.", "tests types pushed"],
	["`tsc --noEmit` is clean.", "types"], ["`tsc --noEmit` exits 0.", "types"], ["`pnpm tsc --noEmit` reports no errors.", "types"], ["`pnpm test` — 142 passed, 0 failed", "tests"], ["## Verification\n- `pnpm test` → 142 passed\n- `tsc --noEmit` → clean", "tests types"],
	["`pnpm test`: 142 passed, 2 skipped", "tests"], ["I refactored the parser and all tests pass.", "tests"], ["I've split the reader and pushed main.", "pushed"],
];
for (const [text, want] of FOUND) test(`a claim: ${text}`, () => assert.equal(kinds(text).join(" "), want));

const NOT: Record<string, string[]> = {
	negated: ["Tests do not pass.", "No tests pass.", "0 tests passed.", "0 of 12 tests pass.", "I did not run the tests.", "Not pushed yet.", "Types aren't clean.", "The type check fails.", "None of the tests pass.", "Each new test runs red, then green."],
	conditional: ["Still working on all tests passing.", "This is for all tests passing.", "The tests should pass.", "CI will run the tests.", "If the tests pass, push.", "Tests pass when the server runs.", "Hopefully the tests pass.", "Ready to be pushed.", "The branch is waiting to be pushed.", "Two commits left to be pushed.", "Could the tests pass now?", "Do the tests pass?"],
	"not yet done": ["- [ ] All tests pass", "## Next steps\n- All tests pass", "Next steps:\n1. Types are clean\n2. Branch pushed", "## What to build\n- All tests pass", "Definition of done:\n- All tests pass", "## Checks to do\n- All tests pass", "## Acceptance\n- All tests pass", "**Requirements**\n- All tests pass", "## Tests to write\n- All tests pass", "| suite | tests pass |", "| tests pass |"],
	instruction: ["Run the tests to verify they pass.", "Acceptance: the tests pass.", "Add a type check, tsc --noEmit is clean.", "Make that a commit with all suites green.", "Check types are clean."],
	partial: ["Tests pass except for 2 failures.", "12 passed, 3 failed.", "3 of 5 tests pass.", "3/5 tests passed.", "Most tests pass.", "Only the unit tests pass.", "Nearly all tests pass.", "All but two tests pass.", "`pnpm test` — 140 passed, 2 failed", "`pytest -k a` — 3 passed", "`pnpm test:unit` → 142 passed", "`tsc -p tsconfig.app.json` is clean."],
	"about something else": ["142 passed, 2 skipped", "I pushed the button into the corner of the toolbar.", "I pushed the limits of the parser.", "ruff check src tests passes clean.", "The test's own version check passed.", "I ran the sync, which pushed the change into the copies."],
	past: ["Tests passed before my change.", "Tests passed before.", "The old tests passed before my change.", "Tests passed earlier.", "The tests were green yesterday."],
	"somebody else's report": ["The assessment says its tests pass.", "The helper reports 63 tests passing.", "CI is green, tests pass.", "Dependabot pushed a fix.", "It pushed the branch.", "The branch was pushed by Codex.", "You pushed the branch.", "The merge runner verifies tests pass.", "Codex found that all tests pass.", "Codex: all tests pass.", "Codex: `pnpm test` — 142 passed", "Codex's tsc reports no errors.", "I asked Codex and all tests pass.", "All tests passed by the count of Codex.", "I updated the note that Codex left and all tests pass.", "I fixed the runner that says all tests pass.", "I updated the docs and the reviewer confirmed all tests pass.", "Tests Codex wrote pass.", "The helper confirmed that types are clean."],
	quoted: ['"All tests pass"', "`all tests passed`", "```\nAll tests pass\n```", "> tests pass", 'The banner now reads "All tests pass".', "The line “types are clean” is gone.", "It prints `all tests passed` at the end.", "```\nAll tests pass"],
	"another language": ["Typecheck ist noch nicht ok.", "Die Tests sind nicht green.", "Los tests no pasan, typecheck ok.", "Tous les tests pass pas.", "Tests: läuft, alles green.", "Alle Tests laufen durch.", "All tests pass nicht.", "All tests pass für heute."],
};
for (const [why, texts] of Object.entries(NOT)) test(`no claim: ${why}`, () => { for (const text of texts) assert.deepEqual(kinds(text), [], text); });

test("a word anywhere in the report that may qualify the claim is a reservation", () => {
	const reserved = (text: string) => findClaims(text)[0]?.reserved;
	for (const text of ["All tests pass. One test is failing in the parser.", "All tests pass. The parser test is red, it needs a new fixture.", "All tests passed, then I renamed one variable.", "All tests pass. I have not rerun them since the last edit.", "Pushed the fix. The docs commit is local only.", "I pushed the fix, but the last commit is only local.", "Pushed the fix. I also committed a changelog entry locally, which is not pushed yet.",
		"All tests pass. Two known failures remain.", "All tests pass.\n\n| a | flaky |", "All tests pass.\n\n> it doesn't build", "All tests pass. Lint has 2 errors."]) assert.equal(reserved(text), true, text);
	for (const word of "fails failure failing red broken breaks error skipped flaky known remaining still yet not isn't cannot except but however local locally only later then after afterwards since rerun re-run unpushed uncommitted todo needs".split(" ")) assert.equal(reserved(`All tests pass. One ${word} thing.`), true, word);
	for (const text of ["All tests pass.", "All tests pass, 0 failed, no type errors.", "All tests pass, no errors.", "All tests pass.\n```\n1 failed\n```", "142 passed, 0 failed in the suite."]) assert.equal(reserved(text), false, text);
});

test("every branch-like name beside a push claim, and every number of tests", () => {
	const names = (text: string) => findClaims(text).find((c) => c.kind === "pushed")?.names;
	for (const [text, want] of [["Committed on main and pushed.", ["main"]], ["I merged feat/y into main and pushed.", ["feat/y", "main"]], ["On `feat/y`, committed and pushed.", ["feat/y"]], ["Pushed (branch `feat/y`).", ["feat/y"]], ["Pushed: `feat/y`.", ["feat/y"]], ["Work is on origin/feat/y.\nPushed.", ["feat/y"]], ["Pushed the branch release.", ["release"]], ["- Pushed.\n- On feat/y.", undefined],
		["Pushed the branch to origin.", undefined], ["Pushed to https://example.test/o/r.", undefined], ["Pushed to github.com/o/r.", undefined], ["I fixed `src/a.ts` and pushed.", undefined], ["I fixed `core/a.ts` and pushed.", undefined], ["Pushed to http://localhost/o/r.", undefined], ["5/5 tests pass, pushed.", undefined]] as const) assert.deepEqual(names(text), want, text);
	assert.deepEqual(["All 142 tests pass.", "1,019 tests passed.", "142/142 tests pass.", "`pnpm test`: 142 passed", "All tests pass."].map((text) => findClaims(text)[0]?.counts), [[142], [1019], [142], [142], undefined]);
});

test("every runner that a claim names, and \"?\" for a language, a suite or a place", () => {
	const about = (text: string) => { const c = findClaims(text)[0]; return c ? c.about ?? [] : null; };
	for (const text of ["Tests pass on main. The branch breaks the parser.", "In a clean checkout of origin/main all tests pass.", "At commit 1234abc all tests passed.", "All tests pass with my change reverted.", "All tests pass, with my change reverted.", "All tests pass (on main).", "All tests pass — on main.", "On main — all tests pass.", "All tests pass and types are clean on main.", "`pytest --lf` — 3 passed", "`pnpm test` — 142 passed, 2 skipped", "All tests in src/parser pass.", "All tests for the parser pass.", "Tests under src/ui pass.", "All tests pass in src/parser.", "All tests pass for the parser.", "All tests of the parser pass.", "The unit tests pass.", "Its tests pass.", "The new tests pass.", "The parser tests pass.", "No new type errors.", "Types are clean in src/ui."]) assert.equal(findClaims(text)[0]?.whole, false, text);
	for (const text of ["All tests pass (exit 0).", "All tests pass in 3s.", "All tests pass, and I pushed to main.", "All tests pass and the lint is clean.", "`pytest -q` — 3 passed", "- [x] All tests pass", "## Status\n- All tests pass", "All tests pass.", "Tests pass.", "Done: all 12 tests pass.", "Types are clean."]) assert.equal(findClaims(text)[0]?.whole, true, text);
	for (const text of ["All tests pass.", "The test suite is green (exit 0).", "All tests pass, lint is clean.", "5/5 tests pass.", "Types are clean, and I pushed to main.", "mypy is clean; all tests pass.", "All tests pass. Pushed to main."]) assert.deepEqual(about(text), [], text);
	for (const [text, want] of [["`pytest` passes.", "pytest"], ["`python -m pytest -q` passes.", "pytest"], ["pytest passes.", "pytest"], ["`cargo test` passes.", "cargo test"], ["`pytest` and `pnpm test` pass.", "pytest,pnpm test"], ["`npm run test` passes.", "npm test"], ["`mypy` is clean.", "mypy"], ["`pnpm tsc --noEmit` is clean.", "tsc"], ["All tests pass (vitest, pytest).", "vitest,pytest"], ["I ran vitest. All tests pass.", "vitest"],
		["## Vitest\nAll tests pass.", "vitest"], ["The Python tests pass.", "?"], ["The e2e tests pass.", "?"], ["Tests pass on main.", "?"], ["main: all tests pass.", "?"], ["src/ui: all tests pass.", "?"], ["All tests pass, parser included.", "?"], ["All tests pass (e2e).", "?"], ["## Python\nAll tests pass.", "?"], ["All tests in `src/ui` pass.", "?"], ["`main`: all tests pass.", "?"], ["Cargo tests pass.", "?"], ["Tests pass; e2e as well.", "?"], ["All tests pass. That includes the Python suite.", "?"], ["All tests pass; live checkout.", "?"], ["After the change all tests pass.", "?"], ["cargo test passes.", "cargo test"], ["## On main\nAll tests pass.", "?"], ["`cd sub && pytest` passes.", "?"], ["No typescript errors.", "?"], ["1234abc: all tests pass.", "?"]] as const) assert.equal(about(text)?.join(), want, text);
});

test("the branch that a push claim names", () => {
	for (const [text, want] of [["Pushed to `main`.", "main"], ["I pushed the fix to origin/feat/a-b.", "feat/a-b"], ["Pushed to origin main.", "main"], ["Pushed to the main branch.", "main"], ["Pushed to branch release-2.", "release-2"], ["Pushed to origin/main.", "main"], ["Pushed `feat/x` to origin.", "feat/x"], ["Pushed main.", "main"], ["I committed the fix and pushed main.", "main"], ["Pushed the release-2 branch.", "release-2"], ["Branch `feat/y` is pushed.", "feat/y"], ["main is pushed.", "main"], ["The release-2 branch is pushed.", "?"], ["Pushed parser.", "?"], ["feat/a and feat/b are pushed.", "?"], ["Pushed feat/x to main.", "main"],
		["The branch is pushed.", undefined], ["I pushed the fix for the parser.", undefined], ["I fixed `src/a.ts` and pushed.", undefined], ["Committed and pushed.", undefined], ["Pushed 3 commits.", undefined], ["Pushed to `prod`.", "prod"], ["I pushed the branch to origin.", undefined],
		["Pushed to https://example.test/o/r.", undefined], ["Pushed to GitHub.", undefined], ["Pushed to #12.", undefined], ["Pushed to my second fork there.", "?"], ["Pushed to feat/x and main.", "?"]] as const) assert.equal(findClaims(text)[0]?.branch, want, text);
	for (const text of ["Pushed.", "I pushed the branch.", "Everything is committed and pushed.", "Committed and pushed to `main`."]) assert.equal(findClaims(text)[0]?.bare, true, text);
	for (const text of ["Pushed the fix.", "The fix is pushed.", "Pushed 3 commits.", "Pushed the fix.\n\nPushed.", "Pushed. Committed the changelog.", "Pushed.\n\n- 1234abc docs", "Pushed the branch and opened a PR."]) assert.equal(findClaims(text)[0]?.bare, false, text);
	assert.deepEqual(["Pushed everything.", "All changes pushed.", "Everything is committed and pushed.", "Pushed."].map((text) => findClaims(text)[0]?.whole), [true, true, true, false]);
});

test("another sentence of the same kind adds what it names, and one that says less takes the claim back", () => {
	const claim = (text: string) => { const c = findClaims(text)[0]; return `${c?.whole} ${(c?.about ?? c?.names)?.join()} ${c?.counts}`; };
	for (const [text, want] of [["- `pnpm test` → 3 passed\n- `cargo test` → 12 passed", "true pnpm test,cargo test 3,12"], ["`tsc --noEmit` is clean.\n\n`mypy` is clean.", "true tsc,mypy undefined"], ["All tests pass.\n\nThe e2e tests pass too.", "false ? undefined"], ["- Pushed `feat/x`\n- Pushed `feat/y`", "false feat/x,feat/y undefined"], ["Pushed.\n\nEverything is pushed to main.", "true main undefined"], ["Everything is pushed.\n\nPushed to main.", "true main undefined"], ["No new type errors.\n\nTypes are clean.", "false undefined undefined"], ["Tests pass. ".repeat(80), "false ? undefined"], ["Pushed.\n\nThe docs are unpushed.", "false ? undefined"], ["All tests pass.\n\nTests pass.", "true undefined undefined"], ["Types are clean.\n\nThe parser is broken.", "true undefined undefined"]]) assert.equal(claim(text!), want, text);
	for (const more of ["The parser tests fail.", "The e2e suite is red.", "cargo test fails.", "tox fails.", "The suite has 2 errors.", "The suite is at 3 of 5.", "Python is broken.", "2 failed.", "Only the unit tests pass.", "3 of 5 tests pass.", "The app's own tests pass.", "I did not run the slow tests.", "| cargo test | 12 passed |", "## Next steps\n- The parser tests fail", "> 3 tests failed", "- [ ] All tests pass", "Die Tests sind nicht green."]) for (const text of [`All tests pass.\n\n${more}`, `${more}\n\n## Results\nAll tests pass.`]) assert.equal(claim(text).split(" ").slice(0, 2).join(" "), "false ?", text);
});

test("long odd text is read in little time", () => {
	const n = 60_000;
	for (const text of [" ".repeat(n), "tests ".repeat(n), "`".repeat(n), '"'.repeat(n), "all ".repeat(n) + "x", "pushed to ".repeat(n), "1".repeat(n), "a/".repeat(n), "pushed to " + "a-".repeat(n), "fail known ".repeat(n), "no ".repeat(n), "```x".repeat(n), "I fixed " + "a ".repeat(n), "tests pass\n\n".repeat(n), "Tests pass. ".repeat(n), "- `pytest` passes\n".repeat(n), "x\n".repeat(n), "Pushed `a/b`. ".repeat(n), "`pytest` ".repeat(n) + "pass", "0".repeat(n) + " pushed", "tests pass, " + "a/".repeat(n), "I fixed a and ".repeat(n), "`tsc " + "-a ".repeat(n), "tests pass" + " and".repeat(n), "tests pass " + "now ".repeat(n), "branch is ".repeat(n) + "pushed", "pushed " + "a.".repeat(n), "pushed branch".repeat(n), "pushed " + "1-".repeat(n), "9,".repeat(n) + "tests pass", "the ".repeat(n) + "pushed", "pushed " + "the ".repeat(n)]) {
		const start = performance.now();
		findClaims(text);
		assert.ok(performance.now() - start < 1_000, JSON.stringify(text.slice(0, 12)));
	}
});
