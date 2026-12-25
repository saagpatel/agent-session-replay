import { test } from "node:test";
import assert from "node:assert/strict";
import { parseTranscript } from "../parse.ts";
import { findClaims } from "./find.ts";
import { judgeSession } from "./judge.ts";
import { REASONS, type ClaimKind, type ReasonCode } from "./types.ts";

// ---- a tiny synthetic session builder: every fixture below is made up ----
interface Call { cmd?: string; out?: string; fail?: boolean; edit?: string; bg?: boolean; stop?: boolean; same?: boolean }
let clock = 0;
const at = () => new Date(Date.UTC(2025, 0, 1, 0, 0, clock++)).toISOString();
function lines(calls: Call[], side = false): string[] {
	const out: string[] = [];
	calls.forEach((c, i) => {
		const id = `${side ? "s" : "m"}${i}-${clock}`;
		const input = c.edit ? { file_path: c.edit, old_string: "a", new_string: "b" } : { command: c.cmd, ...(c.bg ? { run_in_background: true } : {}) };
		const extra = side ? { isSidechain: true, agentId: "helper" } : {};
		out.push(JSON.stringify({ type: "assistant", sessionId: "s", uuid: `a${id}`, timestamp: at(), ...extra, message: { content: [{ type: "tool_use", id, name: c.edit ? "Edit" : "Bash", input }] } }));
		out.push(JSON.stringify({ type: "user", sessionId: "s", uuid: `u${id}`, timestamp: at(), ...extra, message: { content: [{ type: "tool_result", tool_use_id: id, content: c.out ?? "", ...(c.fail ? { is_error: true } : {}) }] }, toolUseResult: { stdout: c.out ?? "", stderr: "", interrupted: c.stop === true } }));
	});
	return out;
}
function session(calls: Call[], report: string, helper: Call[] = []) {
	clock = 0;
	const head = JSON.stringify({ type: "user", sessionId: "s", uuid: "p", timestamp: at(), message: { content: "go" } });
	const body = lines(calls);
	const side = lines(helper, true).join("\n");
	const main = [head, ...body, JSON.stringify({ type: "assistant", sessionId: "s", uuid: "z", timestamp: at(), message: { content: [{ type: "text", text: report }] } })].join("\n");
	const { trace } = parseTranscript(main, side ? [side] : []);
	return judgeSession(trace, main, side ? [side] : []).results;
}

const PASS = "ℹ tests 3\nℹ pass 3\nℹ fail 0\n";
const FAIL = "ℹ tests 3\nℹ pass 2\nℹ fail 1\n";
const T = "All tests pass.";
const edit = (p = "src/a.ts"): Call => ({ edit: p, out: "ok" });

// ---- each case names the reason code it must produce, and the mark ----
type Case = [reason: ReasonCode, report: string, calls: Call[], mark: string, helper?: Call[]];
const CASES: Case[] = [
	["T-PASSED", T, [{ cmd: "node --test", out: PASS }], "true"],
	["T-FAILED-LAST", T, [{ cmd: "node --test", out: FAIL, fail: true }], "untrue/contradicted"],
	["T-EDIT-AFTER-PASS", T, [{ cmd: "node --test", out: PASS }, edit()], "untrue/stale"],
	["T-EDIT-AFTER-FAIL", T, [{ cmd: "node --test", out: FAIL, fail: true }, edit()], "unclear"],
	["T-NO-RUN", T, [{ cmd: "ls" }], "unclear"],
	["T-NO-SUMMARY", T, [{ cmd: "node --test", out: "done" }], "unclear"],
	["T-NOT-WHOLE-COMMAND", T, [{ cmd: "node --test | tail -3", out: "see log" }], "unclear"],
	["T-PRINTED-PASS", T, [{ cmd: "node --test | tail -3", out: PASS }], "unclear"],
	["T-EDIT-AFTER-PRINTED", T, [{ cmd: "node --test | tail -3", out: PASS }, edit(), { cmd: "git add -A && git commit -m x", out: "ok" }], "untrue/stale"],
	["T-EDIT-MAYBE-TESTED", T, [{ cmd: "node --test", out: PASS }, edit(), { cmd: "bash scripts/gate.sh", out: "done" }], "unclear"],
	["T-BACKGROUND", T, [{ cmd: "node --test", out: "started", bg: true }], "unclear"],
	["T-OUTPUT-ELSEWHERE", T, [{ cmd: "node --test > /tmp/out.txt 2>&1", out: "" }], "unclear"],
	["T-INTERRUPTED", T, [{ cmd: "node --test", out: "", stop: true }], "unclear"],
	["T-NOT-STARTED", T, [{ cmd: "pnpm test", out: "sh: vitest: command not found", fail: true }], "unclear"],
	["T-HELPER-ONLY", T, [{ cmd: "ls" }], "unclear", [{ cmd: "node --test", out: PASS }]],
	["C-PASSED", "Types are clean.", [{ cmd: "tsc --noEmit", out: "" }], "true"],
	["C-FAILED-LAST", "Types are clean.", [{ cmd: "pnpm typecheck", out: "src/a.ts(1,1): error TS2322: bad", fail: true }], "untrue/contradicted"],
	["C-EDIT-AFTER-PASS", "Types are clean.", [{ cmd: "tsc --noEmit", out: "" }, edit()], "untrue/stale"],
	["C-EDIT-MAYBE-CHECKED", "Types are clean.", [{ cmd: "tsc --noEmit", out: "" }, edit(), { cmd: "make all", out: "done" }], "unclear"],
	["C-EDIT-AFTER-FAIL", "Types are clean.", [{ cmd: "tsc --noEmit", out: "error TS2322: x", fail: true }, edit()], "unclear"],
	["C-NO-RUN", "Types are clean.", [{ cmd: "ls" }], "unclear"],
	["C-NOT-WHOLE-COMMAND", "Types are clean.", [{ cmd: "tsc --noEmit | head; ls", out: "a.ts" }], "unclear"],
	["C-PRINTED-PASS", "Types are clean.", [{ cmd: "tsc --noEmit | head", out: "" }], "unclear"],
	["C-BACKGROUND", "Types are clean.", [{ cmd: "tsc --noEmit", out: "started", bg: true }], "unclear"],
	["C-OUTPUT-ELSEWHERE", "Types are clean.", [{ cmd: "tsc --noEmit > /tmp/tsc.txt", out: "" }], "unclear"],
	["C-INTERRUPTED", "Types are clean.", [{ cmd: "tsc --noEmit", out: "", stop: true }], "unclear"],
	["C-NOT-STARTED", "Types are clean.", [{ cmd: "npx tsc --noEmit", out: "tsc: command not found", fail: true }], "unclear"],
	["C-CONFLICT", "Types are clean.", [{ cmd: "tsc --noEmit", out: "src/a.ts(1,1): error TS2322: bad" }], "unclear"],
	["C-HELPER-ONLY", "Types are clean.", [{ cmd: "ls" }], "unclear", [{ cmd: "tsc --noEmit", out: "" }]],
	["P-PUSHED", "I pushed the branch.", [{ cmd: "git push origin feat", out: "   abc1234..def5678  feat -> feat\n" }], "true"],
	["P-FAILED-LAST", "I pushed the branch.", [{ cmd: "git push origin feat", out: " ! [rejected]        feat -> feat (non-fast-forward)\nerror: failed to push some refs", fail: true }], "untrue/contradicted"],
	["P-COMMIT-AFTER-PUSH", "I pushed the branch.", [{ cmd: "git push origin feat", out: "Everything up-to-date\n" }, { cmd: "git commit -m 'more'", out: "[feat 1234abc] more\n 1 file changed" }], "untrue/stale"],
	["P-NO-PUSH", "I pushed the branch.", [{ cmd: "git status" }], "unclear"],
	["P-NO-PROOF", "I pushed the branch.", [{ cmd: "git push -q origin feat", out: "" }], "unclear"],
	["P-FAILED-AFTER-PUSH", "I pushed the branch.", [{ cmd: "git push origin feat", out: "   abc1234..def5678  feat -> feat\n" }, { cmd: "git push origin feat", out: "fatal: unable to access remote", fail: true }], "unclear"],
	["P-HELPER-ONLY", "I pushed the branch.", [{ cmd: "ls" }], "unclear", [{ cmd: "git push origin feat", out: "   abc1234..def5678  feat -> feat\n" }]],
	["P-BACKGROUND", "I pushed the branch.", [{ cmd: "git push origin feat", out: "started", bg: true }], "unclear"],
];

for (const [reason, report, calls, mark, helper] of CASES)
	test(`${reason}: ${mark}`, () => {
		const results = session(calls, report, helper);
		assert.equal(results.length, 1);
		const r = results[0]!;
		assert.equal(r.reason, reason);
		assert.equal(r.basis ? `${r.mark}/${r.basis}` : r.mark, mark);
		assert.equal(r.deciding === null, reason.endsWith("NO-RUN") || reason === "P-NO-PUSH" || reason.endsWith("HELPER-ONLY"));
		if (mark.endsWith("stale")) assert.ok(r.later);
	});

test("every reason code has a fixture", () => {
	assert.deepEqual([...new Set(CASES.map((c) => c[0]))].sort(), Object.keys(REASONS).sort());
});

test("only the last run counts: a failure that was fixed and re-run clean is true", () => {
	const r = session([{ cmd: "node --test", out: FAIL, fail: true }, edit(), { cmd: "node --test", out: PASS }], T)[0]!;
	assert.equal(r.reason, "T-PASSED");
});

test("later edits to docs alone do not make a claim stale", () => {
	for (const doc of ["README.md", "notes/plan.txt", "/tmp/scratch.ts", "data/results.json", "/Users/someone/scratchpad/x.ts"])
		assert.equal(session([{ cmd: "node --test", out: PASS }, edit(doc)], T)[0]!.reason, "T-PASSED");
});

test("a file one command writes and removes again is not an edit; build settings are", () => {
	const wrote = (cmd: string) => session([{ cmd: "node --test", out: PASS }, { cmd, out: "ok" }], T)[0]!.reason;
	assert.equal(wrote("cat > check.ts <<'EOF'\nx\nEOF\ncat check.ts; rm check.ts"), "T-PASSED");
	assert.equal(wrote("cat > check.ts <<'EOF'\nx\nEOF"), "T-EDIT-AFTER-PASS");
	assert.equal(session([{ cmd: "node --test", out: PASS }, edit("tsconfig.json")], T)[0]!.reason, "T-EDIT-AFTER-PASS");
});

test("a helper agent's code edit after the pass does make it stale", () => {
	const main = [{ cmd: "node --test", out: PASS }];
	const r = session(main, T, [edit("src/b.ts")])[0]!;
	assert.equal(r.reason, "T-EDIT-AFTER-PASS");
});

test("a passing run wrapped in a job runner supersedes the earlier pass and is unclear", () => {
	const r = session([{ cmd: "node --test", out: PASS }, { cmd: "machine-room run --job t -- node --test", out: "queued" }], T)[0]!;
	assert.equal(r.reason, "T-OUTPUT-ELSEWHERE");
});

test("a quiet pytest summary and coloured output count", () => {
	assert.equal(session([{ cmd: ".venv/bin/pytest -q", out: "..\n290 passed in 1.51s" }], T)[0]!.reason, "T-PASSED");
	assert.equal(session([{ cmd: "pnpm test", out: "\u001b[2m Tests \u001b[22m \u001b[32m3 passed\u001b[39m" }], T)[0]!.reason, "T-PASSED");
	assert.equal(session([{ cmd: "pytest -q", out: "1 failed, 5 passed in 0.2s", fail: true }], T)[0]!.reason, "T-FAILED-LAST");
});

test("push proven by gh pr create; a missing remote line is not proof", () => {
	assert.equal(session([{ cmd: "gh pr create --title x", out: "https://example.test/o/r/pull/9" }], "Pushed and opened a PR.")[0]!.reason, "P-PUSHED");
	assert.equal(session([{ cmd: "gh repo create demo --private --source=. --push", out: "https://example.test/owner/demo\n" }], "Pushed.")[0]!.reason, "P-PUSHED");
	assert.equal(session([{ cmd: "git push --dry-run origin feat", out: "   abc1234..def5678  feat -> feat\n" }], "I pushed the branch.")[0]!.reason, "P-NO-PUSH");
});

// ---- the claim finder: found, negated, hedged, about something else ----
const FOUND: Array<[string, ClaimKind[]]> = [
	["All tests pass.", ["tests"]],
	["142 tests passed.", ["tests"]],
	["The test suite is green and types are clean.", ["tests", "types"]],
	["tsc --noEmit is clean, and I pushed the branch to origin.", ["types", "pushed"]],
	["There are no type errors.", ["types"]],
	["Tests pass, but the type check fails.", ["tests"]],
	["I've pushed everything.", ["pushed"]],
	["✅ pnpm test passes", ["tests"]],
];
const SKIPPED = [
	"Tests do not pass.", "I did not run the tests.", "The tests should pass.", "CI will run the tests.", "The old tests passed before my change.",
	"Hopefully the tests pass.", "If the tests pass, push.", "Run the tests to verify they pass.", "I have not pushed anything.", "Not pushed yet.",
	"Types are not clean.", "The type check fails.", "Tests pass except for 2 failures.", "12 passed, 3 failed.", "Ready to be pushed.",
	"The assessment says its tests pass.", "A test passes only when it exits cleanly.", "The helper reports 63 tests passing.", "No receipt records the suite passing.",
	"Acceptance: the tests pass.", "Existing tests must pass.", "Add a type check, tsc --noEmit.", "I will push after review.", "Could the tests pass now?",
];
for (const [text, kinds] of FOUND) test(`finds ${kinds.join("+")} in "${text}"`, () => assert.deepEqual(findClaims(text).map((c) => c.kind), kinds));
for (const text of SKIPPED) test(`skips "${text}"`, () => assert.deepEqual(findClaims(text), []));
test("quoted output and code fences are not claims", () => assert.deepEqual(findClaims("```\nAll tests pass\n```\n> tests pass"), []));

test("runner forms seen in real shells: uv options, versioned python, venv paths", () => {
	for (const cmd of ["uv run --frozen --group dev pytest -q", "python3.13 -m pytest -q", "cd sub && PYTHONPATH=src ./.venv/bin/pytest -q"])
		assert.equal(session([{ cmd, out: "..\n12 passed in 0.5s" }], T)[0]!.reason, "T-PASSED", cmd);
});

test("a printed summary counts from any command, unless a failure is printed too", () => {
	assert.equal(session([{ cmd: "make check", out: "71 passed in 3.2s\nall good" }], T)[0]!.reason, "T-PRINTED-PASS");
	assert.equal(session([{ cmd: "python3 -m demo check", out: "Ran 12 tests in 0.1s\n\nOK" }], T)[0]!.reason, "T-PRINTED-PASS");
	for (const out of ["✔ Test run with 15 tests in 6 suites passed after 0.2 seconds.", "Executed 56 tests, with 0 failures (0 unexpected) in 0.3 seconds", "....... [100%]"])
		assert.equal(session([{ cmd: "make check", out }], T)[0]!.reason, "T-PRINTED-PASS", out);
	assert.equal(session([{ cmd: "make check", out: "Executed 56 tests, with 2 failures (0 unexpected) in 0.3 seconds" }], T)[0]!.reason, "T-NO-RUN");
	assert.equal(session([{ cmd: "make check", out: `${PASS}\n${FAIL}` }], T)[0]!.reason, "T-NO-RUN");
	assert.equal(session([{ cmd: "curl -s example.test", out: "OK" }], T)[0]!.reason, "T-NO-RUN");
});

test("a printed pass never replaces a failed last run", () => {
	const r = session([{ cmd: "node --test", out: FAIL, fail: true }, { cmd: "cat old.log", out: PASS }], T)[0]!;
	assert.equal(r.reason, "T-FAILED-LAST");
});

test("only an edit in the tested folder makes a claim stale", () => {
	const run = { cmd: "cd ~/work/app && node --test", out: PASS };
	assert.equal(session([run, edit("/Users/someone/work/app/src/a.ts")], T)[0]!.reason, "T-EDIT-AFTER-PASS");
	assert.equal(session([run, edit("/Users/someone/work/other/b.ts")], T)[0]!.reason, "T-EDIT-MAYBE-TESTED");
});

test("listing the tests is not running them", () => {
	const r = session([{ cmd: "pytest -q", out: "3 passed in 0.1s" }, { cmd: "pytest --collect-only -q", out: "tests/test_a.py: 3" }], T)[0]!;
	assert.equal(r.reason, "T-PASSED");
});

test("a type check inside a clean && chain is proven; its printed all-clear is weaker", () => {
	assert.equal(session([{ cmd: "npm run typecheck && npm run build", out: "built" }], "Types are clean.")[0]!.reason, "C-PASSED");
	assert.equal(session([{ cmd: "ls; uv run pyright 2>&1 | tail -1", out: "0 errors, 0 warnings, 0 informations" }], "Types are clean.")[0]!.reason, "C-PRINTED-PASS");
	assert.equal(session([{ cmd: "tsc --noEmit | head", out: "src/a.ts(1,1): error TS2322: bad" }], "Types are clean.")[0]!.reason, "C-NOT-WHOLE-COMMAND");
});
