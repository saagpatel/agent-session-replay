import { test } from "node:test";
import assert from "node:assert/strict";
import { parseTranscript } from "../parse.ts";
import { pushResult, readOutput } from "./evidence.ts";
import { judgeSession } from "./judge.ts";
import { readCommand } from "./shell.ts";
import { REASONS } from "./types.ts";

/** Milliseconds of processor time, not of the clock. */
const cpu = () => process.cpuUsage().user / 1_000;
// ---- a small made-up session: calls one after the other, then the final report ----
interface Call { cmd?: string; out?: string; fail?: boolean; edit?: string; bg?: boolean; stop?: boolean; helper?: boolean; tool?: string; cwd?: string; extra?: object; at?: number; until?: number; open?: boolean; say?: string }
const APP = "/work/app";
const time = (n: number) => (Number.isNaN(n) ? "" : new Date(Date.UTC(2025, 0, 1) + n * 1_000).toISOString());
function rows(calls: Call[]): string[] {
	return calls.flatMap((c, i) => {
		const id = `call${i}`, start = c.at ?? 10 + i * 10, base = { sessionId: "s", cwd: c.cwd ?? APP, ...(c.helper ? { isSidechain: true, agentId: "h1" } : {}) };
		if (c.say) return [JSON.stringify({ type: "assistant", uuid: `t${i}`, timestamp: time(start), ...base, message: { id: `m${i}`, content: [{ type: "text", text: c.say }] } })];
		const name = c.tool ?? (c.edit ? "Edit" : "Bash"), input = c.edit ? { file_path: c.edit } : { command: c.cmd, ...(c.bg ? { run_in_background: true } : {}) };
		const call = JSON.stringify({ type: "assistant", uuid: `a${i}`, timestamp: time(start), ...base, message: { id: `m${i}`, content: [{ type: "tool_use", id, name, input }] } });
		const result = JSON.stringify({ type: "user", uuid: `u${i}`, timestamp: time(c.until ?? start + 5), ...base, message: { content: [{ type: "tool_result", tool_use_id: id, content: c.out ?? "", ...(c.fail ? { is_error: true } : {}) }] }, toolUseResult: { interrupted: c.stop === true, ...c.extra } });
		return c.open ? [call] : [call, result];
	});
}
const session = (calls: Call[], report: string): string => [JSON.stringify({ type: "user", sessionId: "s", uuid: "p", timestamp: time(0), message: { content: "go" } }), ...rows([...calls, { say: report, at: 5_000 }])].join("\n");
const judge = (text: string) => judgeSession(parseTranscript(text).trace, text).results;
const verdict = (calls: Call[], report = "All tests pass.") => { const [r] = judge(session(calls, report)); return r ? `${r.mark}: ${r.reason}` : "no claim"; };

const PASS = "ℹ tests 3\nℹ pass 3\nℹ fail 0\n", FAIL = "ℹ tests 3\nℹ pass 2\nℹ fail 1\n", BAD = "src/a.ts(1,1): error TS2322: bad", ONE = " Tests  3 passed (3)";
const REF = "To example.test:o/r.git\n   abc1234..def5678  feat/x -> feat/x\n", COMMIT = "[feat/x 1234abc] more\n 1 file changed\n", NO = "To example.test:o/r.git\n ! [rejected]        feat/x -> feat/x (non-fast-forward)\nerror: failed to push some refs";
const edit = (path = `${APP}/src/a.ts`, more: Call = {}): Call => ({ edit: path, out: "ok", ...more }), sh = (cmd: string, out = "", more: Call = {}): Call => ({ cmd, out, ...more });
const ok = sh("pnpm test", PASS), bad = sh("pnpm test", FAIL, { fail: true }), piped = sh("npx vitest run | tail -3", ONE), vitest = sh("npx vitest run", ONE), tsc = sh("npx tsc --noEmit"), push = sh("git push", REF), pytest = sh("pytest", "=== 3 passed in 1s ==="), toMain = sh("git push origin main", REF.replaceAll("feat/x", "main"));
const TYPES = "Types are clean.", PUSHED = "I pushed the branch.";

type Case = [name: string, want: string, calls: Call[], report?: string];
const CASES: Case[] = [
	// the decision table for tests
	["a clean whole run", "true: passed", [edit(), ok]],
	["the last run failed", "untrue: failed", [edit(), bad]],
	["a covered file was edited after the pass", "untrue: edited", [vitest, edit()]],
	["failed, fixed and run again", "true: passed", [bad, edit(), ok]],
	["a quiet failure", "untrue: failed", [sh("pytest -q", "1 failed, 5 passed in 0.2s", { fail: true })]],
	...["One test is failing in the parser.", "The parser test is red, it needs a new fixture.", "I have not rerun them since the last edit."].map((more, i): Case => [`a report that adds: ${more}`, i === 2 ? "unclear: reserved" : "unclear: mixed", [edit(), bad], `All tests pass. ${more}`]),
	["the same after an edit", "unclear: reserved", [vitest, edit()], "All tests passed, then I renamed one variable."], ["a reservation never changes what is proven", "true: passed", [ok], "All tests pass. One known issue remains."],
	["another number of tests", "unclear: count", [ok], "All 142 tests pass."], ["the same number", "true: passed", [ok], "All 3 tests pass."], ["two summaries together", "true: passed", [sh("cargo test", "test result: ok. 3 passed; 0 failed\ntest result: ok. 4 passed; 0 failed")], "All 7 tests pass."], ["the number of unittest", "unclear: count", [sh("python3 -m unittest", "Ran 3 tests in 0.1s\n\nOK")], "All 5 tests pass."], ["a run that shows no number", "true: passed", [sh("go test ./...", "ok  \tpkg\t0.1s")], "All 7 tests pass."],
	["no run", "unclear: no-run", [sh("ls")]],
	["a printed summary from another program", "unclear: printed", [sh("make check", PASS)]],
	["failed, then edited", "unclear: changed-after-fail", [bad, edit()]],
	["passed and failed on the same files, as in a deliberate check", "unclear: mixed", [ok, sh("BROKEN=1 pnpm test", FAIL, { fail: true })]],
	["a failure in another folder than the work", "unclear: mixed", [edit(), sh("cd /work/base && pnpm test", FAIL, { fail: true })]],
	["another runner failed and was not repeated", "unclear: other-failed", [sh("pytest", "=== 1 failed ===", { fail: true }), ok]],
	["one file, while the claim says all", "unclear: part", [sh("npx vitest run src/a.test.ts", ONE)]],
	["a filter", "unclear: part", [sh("pytest --lf", "=== 3 passed in 1s ===")]], ["an option that filters nothing", "true: passed", [sh("pytest -n 4", "=== 3 passed in 1s ===")]],
	["one script of several", "unclear: part", [sh("pnpm test:unit", PASS)]],
	["an edit in another repository", "unclear: elsewhere", [edit("/work/other/a.ts"), ok]],
	["an edit in a worktree below the tested folder", "unclear: elsewhere", [edit(`${APP}/.worktrees/x/src/a.ts`), ok]],
	["a Python edit and a JavaScript runner", "unclear: elsewhere", [edit(`${APP}/tool.py`), sh("npx vitest run", ONE)]],
	["went on in the background", "unclear: background", [sh("pnpm test", "", { bg: true })]],
	["moved to the background by the harness", "unclear: background", [sh("npx tsc --noEmit", "Command running in background with ID: b1")], TYPES],
	["a background run whose summary is read later", "unclear: printed", [sh("pnpm test", "", { bg: true }), sh("cat /tmp/b1.output", PASS)]],
	["a summary from before the last run", "unclear: background", [sh("make check", PASS), sh("pnpm test", "", { bg: true })]],
	["stopped", "unclear: no-result", [sh("pnpm test", "", { stop: true })]],
	["cut off before the result", "unclear: no-result", [{ ...ok, open: true }]],
	["did not start", "unclear: no-result", [sh("pnpm test", "sh: vitest: command not found", { fail: true })]],
	["refused by a hook", "unclear: no-result", [sh("pnpm test", "Blocked (guard): no", { fail: true })]],
	["no summary", "unclear: no-summary", [sh("pnpm test", "done")]],
	["no test ran", "unclear: no-summary", [sh("node --test", "ℹ tests 0\nℹ pass 0\nℹ fail 0\n")]],
	["a clean exit that lists failures", "unclear: conflict", [sh("pnpm test", FAIL)]],
	["a good result printed after the failure", "unclear: mixed", [bad, sh("cat /tmp/b1.output", PASS)]],
	["a run that is still going when the last one fails", "unclear: mixed", [sh("npx vitest run", "", { bg: true }), bad]],
	["another runner crashed", "unclear: other-failed", [sh("pytest", "Traceback", { fail: true }), ok]], ["another runner was stopped", "unclear: other-failed", [sh("pytest", "", { stop: true }), ok]],
	["another runner is still going", "unclear: other-failed", [sh("pytest", "", { bg: true }), ok]], ["the same run is still going elsewhere", "unclear: other-failed", [sh("pnpm test", "", { bg: true }), ok]], ["another runner crashed and was repeated", "true: passed", [sh("pytest", "Traceback", { fail: true }), sh("pytest", "=== 3 passed in 1s ==="), ok]],
	["an unknown test command that failed", "unclear: unknown-run", [sh("npx playwright test", "1 failed", { fail: true }), ok]], ["or whose result is hidden", "unclear: unknown-run", [sh("./gradlew test | tail"), ok]], ["or that has an option it does not know", "unclear: unknown-run", [sh("pnpm -r test"), ok]],
	["an unknown command that failed", "unclear: unknown-run", [sh("python3 fix.py", "", { fail: true }), ok]], ["a hidden failure in its output", "unclear: unknown-run", [sh("tox 2>&1 | tail -3", "1 failed, 5 passed"), ok]], ["the same behind another command", "unclear: unknown-run", [sh("just ci; echo done", "=== 1 failed ===\ndone"), ok]], ["a hidden type error", "unclear: unknown-run", [sh("./ci.sh | tail", BAD), ok]], ["make check with a failure", "unclear: unknown-run", [sh("make check | tail", FAIL), ok]],
	["an unknown tool that names tests", "unclear: unknown-run", [{ tool: "mcp__ide__run_tests" }, ok]], ["a branch named after tests is no run", "true: passed", [sh("git merge feat/tests"), ok]], ["an unknown command that failed, before a type check", "unclear: unknown-run", [sh("python3 fix.py", "", { fail: true }), tsc], TYPES], ["a type check after a test command", "true: passed", [sh("npx playwright test"), tsc], TYPES],
	["a run somewhere else", "unclear: elsewhere", [sh("cd /work/other && pnpm test", PASS)]], ["a run nobody knows where", "unclear: elsewhere", [sh("cd $DIR && pnpm test", PASS)]], ["a run somewhere else, where the work was", "true: passed", [edit("/work/other/a.ts"), sh("cd /work/other && pnpm test", PASS)]],
	["an unknown command in another folder", "unclear: elsewhere", [sh("cd /work/other && python3 fix.py"), ok]], ["an unknown command nobody knows where", "unclear: elsewhere", [sh("cd $X && make"), ok]], ["an unknown command in the tested folder, before the run", "true: passed", [sh("python3 fix.py"), ok]],
	["jest with skipped tests", "true: passed", [sh("npx jest", "Tests:       2 skipped, 3 passed, 5 total")]],
	// how a command is put together
	["cd and &&", "true: passed", [sh(`cd ${APP} && pnpm typecheck && pnpm test`, PASS)]],
	["a silent script", "true: passed", [sh("pnpm -s test", PASS)]],
	["the runner's folder and wrappers", "true: passed", [sh("CI=1 uv run --frozen --group dev .venv/bin/pytest -q", "..\n12 passed in 0.5s")]],
	["a pipe", "unclear: printed", [piped]], ["tee", "unclear: printed", [sh("pnpm test | tee out.log", PASS)]], ["|| true", "unclear: printed", [sh("pnpm test || true", PASS)]],
	[";", "unclear: printed", [sh("pnpm test; echo done", PASS)]], ["a turned exit status", "unclear: printed", [sh("! pnpm test", PASS)]], ["a subshell", "unclear: printed", [sh("(pnpm test)", PASS)]], ["&", "unclear: background", [sh("pnpm test &")]],
	["output to a file", "unclear: no-summary", [sh("pnpm test > /tmp/out.txt 2>&1")]],
	["a pipe that shows a failure", "untrue: failed", [sh("pnpm test 2>&1 | tail -3", FAIL)]],
	["an old log next to the run proves nothing", "unclear: printed", [sh("cat old.log && pnpm test", PASS)]],
	["nor does an unknown command before it", "unclear: printed", [sh("bash x.sh && pnpm test", PASS)]],
	["an old log next to the run contradicts nothing", "unclear: not-whole", [sh("cat old.log; pnpm test", FAIL)]],
	["an echo of a result word", "unclear: printed", [sh("npx vitest run && echo PASS", "No test files found\nPASS\n1 passed")]], ["an echo of nothing", "true: passed", [sh("pnpm test && echo done", `${PASS}done`)]],
	["a variable that may choose tests", "unclear: part", [sh("export PYTEST_ADDOPTS='-k fast' && pytest", "=== 3 passed in 1s ===")]], ["a fix by variable after the pass", "unclear: changed", [ok, sh("FIX=1 pnpm build")]],
	["listing the tests is no run", "true: passed", [sh("pytest", "=== 3 passed in 1s ==="), sh("pytest --collect-only", "3 tests")]],
	// pipefail keeps the exit status, and tail the end of the output
	...["set -o pipefail && pnpm test | tail -5", "set -eo pipefail && pnpm test 2>&1 | tail -n 30", `set -euo pipefail && cd ${APP} && pnpm typecheck | tail -3 && pnpm test 2>&1 | tail -n30`].map((cmd): Case => [cmd, "true: passed", [sh(cmd, PASS)]]),
	...["set -o pipefail; pnpm test | tail -5", "set -o pipefail && pnpm test | tail -5; echo done", "set -o pipefail && pnpm test | tail -5 || true", "set -o pipefail && pnpm test | head -5", "set -o pipefail && pnpm test | grep pass", "set -o pipefail && pnpm test | sed -n '1,5p'", "set -o pipefail && pnpm test | tee /tmp/x", "set -o pipefail && pnpm test | grep pass | tail -5", "set -o pipefail && pnpm test | tail -5 | head -1", "set -o pipefail && pnpm test | tail", "set -o pipefail && pnpm test | tail -f", "set -o pipefail && pnpm test | tail -n +5", "set -o pipefail && pnpm test | tail -c 500", "set -o pipefail && pnpm test | tail -5 old.log", "set -o pipefail && pnpm test | tail 5", "set -o pipefail && set +o pipefail && pnpm test | tail -5", "set -o pipefail && pnpm test | tail -5 && set +o pipefail", "set +o pipefail && pnpm test | tail -5", "set -e && pnpm test | tail -5", "set -o errexit && pnpm test | tail -5", "set -o pipefail | cat && pnpm test | tail -5", "echo set -o pipefail && pnpm test | tail -5", "pnpm test | tail -5 && set -o pipefail", "(set -o pipefail && pnpm test | tail -5)", "set -o pipefail && (pnpm test | tail -5)"].map((cmd): Case => [cmd, "unclear: printed", [sh(cmd, PASS)]]),
	["|& after pipefail", "unclear: printed", [sh("set -o pipefail && pnpm test |& tail -5", PASS)]], ["pipefail in an earlier call", "unclear: printed", [sh("set -o pipefail"), sh("pnpm test | tail -5", PASS)]], ["pipefail, but no summary in the lines shown", "unclear: no-summary", [sh("set -o pipefail && pnpm test | tail -1", "done in 3s")]], ["pipefail and a failure", "untrue: failed", [sh("set -o pipefail && pnpm test | tail -5", FAIL, { fail: true })]], ["pipefail and a part", "unclear: part", [sh("set -o pipefail && pytest --lf | tail -5", "=== 3 passed in 1s ===")]], ["pipefail and a silent check", "true: passed", [sh("set -o pipefail && npx tsc --noEmit | tail -5")], TYPES],
	// more words, the same rules
	...["3 tests, 0 failures.", "`pnpm test` — 3/3 PASS", "All 3 tests and the build pass.", "The gap is closed, and all 3 tests pass."].flatMap((report): Case[] => [[report, "true: passed", [ok], report], [`${report} After a failure`, "untrue: failed", [bad], report], [`${report} Without a run`, "unclear: no-run", [], report], [`${report} In a pipe`, "unclear: printed", [sh("pnpm test | tail -5", PASS)], report]]),
	...["3 tests, 0 failures.", "`pnpm test` — 3/3 PASS", "All 3 tests and the build pass.", "The gap is closed, and all 3 tests pass.", "`ruff check src tests` clean, `pnpm test` 3 passed."].map((report): Case => [`${report} And a runner that did not run`, "unclear: named", [ok], `${report}\n\nThe hook calls \`pytest\`.`]),
	...["`pnpm test` — 3/3 PASS", "`ruff check src tests` clean, `pnpm test` 3 passed."].map((report): Case => [`${report} And a failed runner that is only mentioned`, "unclear: changed", [ok, edit(`${APP}/a.py`), sh("pytest", "=== 1 failed ===", { fail: true })], `${report}\n\nThe hook calls \`pytest\`.`]),
	["another number in a list", "unclear: count", [ok], "All 95 tests and the build pass."], ["a gate is never proven", "unclear: named", [ok], "`make check` passes with 3 tests."], ["nor untrue", "unclear: mixed", [bad], "`make check` passes with 3 tests."], ["a loop that only reads, after the run", "true: passed", [ok, sh("for f in a b; do cat $f; done")]], ["a loop that writes", "unclear: changed", [ok, sh("for f in a b; do python3 $f; done")]],
	// what came after
	["docs only", "true: passed", [ok, edit(`${APP}/README.md`), sh("git add -A && git commit -m x", COMMIT)]],
	["scratch files", "true: passed", [ok, edit("/tmp/x.ts"), sh("rm -rf /tmp/x.ts")]],
	["data that a test may read", "unclear: changed", [ok, edit(`${APP}/fixtures/a.json`)]],
	["sed -i", "unclear: changed", [ok, sh("sed -i '' s/a/b/ src/a.ts")]], ["a formatter", "unclear: changed", [ok, sh("npx prettier --write .")]], ["a linter that fixes", "unclear: changed", [ok, sh("npx eslint --fix .")]], ["rm", "unclear: changed", [ok, sh("rm src/a.ts")]], ["a merge on GitHub that switches the branch", "unclear: changed", [ok, sh("gh pr merge 1 -d")]],
	["git checkout", "unclear: changed", [ok, sh("git checkout main")]], ["git pull", "unclear: changed", [ok, sh("git pull")]], ["git merge", "unclear: changed", [ok, sh("git merge main")]],
	["a new branch, read-only git and git options", "true: passed", [ok, sh("git checkout -b feat/y"), sh('echo "$(git rev-parse HEAD)"'), sh("git -c user.name=x commit -m x", COMMIT)]],
	["a script nobody can read", "unclear: changed", [ok, sh("python3 fix.py")]],
	["another server's tool that reads", "true: passed", [ok, { tool: "mcp__commander__read_file" }]], ["and one that runs", "unclear: changed", [ok, { tool: "mcp__files__start_process" }]], ...["sync", "search_and_replace", "query_and_update", "session_run", "ask_agent"].map((name): Case => [`and one named ${name}`, "unclear: changed", [ok, { tool: `mcp__files__${name}` }]]),
	["a file written by the shell", "untrue: edited", [vitest, sh("echo x > src/a.ts")]],
	["a file the harness saw a command change", "untrue: edited", [vitest, sh("python3 fix.py", "", { extra: { bashEditDiff: { files: [{ filePath: `${APP}/src/a.ts` }] } } })]],
	["what a package script tests is not shown", "unclear: changed", [ok, edit()]], ["edited, then a good result read from a file", "unclear: changed", [vitest, edit(), sh("cat /tmp/b1.output", PASS)]],
	["a file that was perhaps written", "unclear: changed", [vitest, sh("ls; echo x > src/a.ts")]],
	["an unknown git verb", "unclear: changed", [ok, sh("git co main")]], ["an option that writes", "unclear: changed", [ok, sh("sort -o src/a.ts src/a.ts")]],
	["hooks in a command with more stages", "unclear: changed", [ok, sh("git add -A && git commit -m x && git push", `prettier: formatted 2 files\n${COMMIT}${REF}`)]], ["hooks before a log", "unclear: changed", [ok, sh("git commit -m x && git log --oneline -1", `prettier: formatted 2 files\n${COMMIT}1234abc more`)]],
	["a push hook that formats", "unclear: changed", [ok, sh("git push", `prettier: formatted 2 files\n${REF}`)]], ["a rejected push", "true: passed", [ok, sh("git push", NO, { fail: true })]], ["a snapshot update", "unclear: changed", [ok, sh("npx jest -u --listTests")]], ["tsc --init", "unclear: changed", [ok, sh("npx tsc --init")]], ["a worktree inside the project", "unclear: changed", [ok, sh("git worktree add wt/x")]], ["a worktree elsewhere", "true: passed", [ok, sh("git worktree add ../x")]],
	["a commit, a push and a log without hooks", "true: passed", [ok, sh("git add -A && git commit -m x && git push && git log --oneline -1 && echo done", `${COMMIT}${REF}1234abc more\ndone`)]],
	["a removed file", "unclear: changed", [ok, sh("rm -rf /tmp/../work/app/src")]], ["the folder above it is gone", "unclear: changed", [{ ...ok, cwd: "/tmp/w/app" }, sh("rm -rf /tmp/w")]], ["a folder named scratch in the project", "unclear: changed", [ok, edit(`${APP}/src/scratch/x.ts`)]],
	["a formatter in the same command, after the run", "unclear: changed", [sh("pnpm test && npx prettier --write .", PASS)]],
	["an edit in the same command, before the run", "true: passed", [sh("echo x > src/a.ts && pnpm test", PASS, { extra: { bashEditDiff: { files: [{ filePath: `${APP}/src/a.ts` }] } } })]],
	["edited, then a command that may have tested", "unclear: changed", [vitest, edit(), sh("bash gate.sh", "done")]],
	["edited, then a commit whose hooks may have tested", "unclear: changed", [vitest, edit(), sh("git commit -am x", `hook: running\n${COMMIT}`)]],
	["edited, then a quiet commit", "untrue: edited", [vitest, edit(), sh("git commit -am x", COMMIT)]],
	["edited after a piped pass", "untrue: edited", [piped, edit()]],
	["edited after a run of one file", "unclear: changed", [sh("npx vitest run src/a.test.ts", ONE), edit()]],
	["a failed edit changes nothing", "true: passed", [ok, edit(undefined, { fail: true })]],
	["an edit while the tests ran", "unclear: changed", [{ ...ok, until: 100 }, edit(undefined, { at: 50 })]],
	["an edit without a time", "unclear: changed", [vitest, edit(undefined, { at: NaN })]],
	["a claim about a part is never untrue after an edit", "unclear: changed", [vitest, edit()], "The parser tests pass."],
	["a claim about a part is never untrue", "unclear: mixed", [bad], "The parser tests pass."],
	// helpers
	["a helper's run counts for the work", "true: passed", [edit(), { ...ok, helper: true }]],
	["so does a helper's edit", "untrue: edited", [vitest, edit(undefined, { helper: true })]],
	["a helper whose file is missing", "unclear: changed", [ok, { tool: "Agent", out: "done", extra: { agentId: "h9" } }]],
	["a helper's edit after the report", "true: passed", [ok, edit(undefined, { helper: true, at: 6_000 })]],
	// types
	["silent and clean", "true: passed", [edit(), tsc], TYPES], ["type errors", "untrue: failed", [{ ...tsc, out: BAD, fail: true }], TYPES], ["a linter's error is not the type checker's", "unclear: no-result", [sh("npx tsc --noEmit && npx eslint src", "/work/app/src/a.ts\n  1:1  error  bad  no-x\n\n1 error, 0 warnings\nFound 1 error.", { fail: true })], TYPES], ["its own error next to a linter", "untrue: failed", [sh("npx tsc --noEmit && npx eslint src", BAD, { fail: true })], TYPES],
	["a build that may have printed the error", "unclear: not-whole", [sh("npx tsc --noEmit && pnpm build", BAD, { fail: true })], TYPES], ["a clean exit covers a silent check", "true: passed", [sh("cat a && npx tsc --noEmit", "x")], TYPES], ["errors in a pipe", "untrue: failed", [sh("npx tsc --noEmit | head", BAD)], TYPES],
	["a silent pipe", "unclear: not-whole", [sh("npx tsc --noEmit | head")], TYPES], ["one project of several", "unclear: part", [sh("tsc -p tsconfig.app.json")], TYPES],
	["edited after the check", "untrue: edited", [tsc, edit()], TYPES], ["a test run repeats no type check", "untrue: edited", [tsc, edit(), ok], TYPES],
	// which run a claim is about
	...[["`pytest` passes.", vitest], ["`cargo test` passes.", ok], ["`pytest` and `pnpm test` pass.", ok], ["The Python tests pass.", vitest], ["The e2e tests pass.", ok], ["Tests pass on main.", ok], ["`mypy` is clean.", tsc], ["vitest passes.", ok]].map(([report, run]): Case => [`${report as string} after another run`, "unclear: named", [run as Call], report as string]),
	["the runner it names", "true: passed", [vitest], "`vitest` passes."], ["both that it names", "true: passed", [pytest, ok], "`pytest` and `pnpm test` pass."], ["one of the two after a change", "unclear: changed", [vitest, edit(`${APP}/a.json`), ok], "`vitest` and `pnpm test` pass."], ["the named runner failed", "untrue: failed", [sh("pytest", "=== 1 failed ===", { fail: true })], "`pytest` passes."], ["a named one, edited after", "untrue: edited", [vitest, edit()], "`vitest` passes."], ["one of two failed", "untrue: failed", [sh("npx vitest run", "", { stop: true }), sh("pytest", "=== 1 failed ===", { fail: true })], "`vitest` and `pytest` pass."], ["another one, edited after", "unclear: named", [tsc, edit()], "`mypy` is clean."],
	["another runner failed later", "unclear: mixed", [ok, edit(`${APP}/a.py`), sh("pytest", "=== 1 failed ===", { fail: true })], "`pnpm test` passes."], ["another checker failed later", "unclear: mixed", [tsc, edit(`${APP}/a.py`), sh("mypy .", "a.py:1: error: bad [x]\nFound 1 error in 1 file", { fail: true })], "`tsc` is clean."],
	["a failure in a comparison copy", "unclear: mixed", [ok, sh("cd /work/base && pnpm test", FAIL, { fail: true })]], ["in a copy where files were edited", "unclear: mixed", [ok, edit("/work/base/a.ts"), sh("cd /work/base && pnpm test", FAIL, { fail: true })]], ["in a copy, without any other run", "unclear: mixed", [sh("cd /work/base && pnpm test", FAIL, { fail: true })]], ["in a copy below the project", "unclear: mixed", [sh("cd copy && pnpm test", FAIL, { fail: true })]],
	["a failure with work in two places", "unclear: mixed", [edit(), edit("/work/lib/a.ts"), bad]], ["a failure of a runner that cannot see the edit", "unclear: mixed", [edit(`${APP}/a.py`), sh("npx vitest run", " Tests  1 failed (1)", { fail: true })]],
	["a helper's failure in its worktree", "unclear: mixed", [edit("/work/w/a.ts", { helper: true, cwd: "/work/w" }), { ...bad, helper: true, cwd: "/work/w" }]], ["a helper's failure in the project", "unclear: mixed", [edit(), { ...bad, helper: true }]], ["an edit in a copy after its run", "unclear: changed", [vitest, sh("cd /work/base && npx vitest run", ONE), edit("/work/base/a.ts")]],
	// every sentence of the same kind
	["a second runner that did not run", "unclear: named", [ok], "- `pnpm test` → 3 passed\n- `cargo test` → 12 passed"], ["the same without numbers", "unclear: named", [ok], "- `pnpm test` passes\n- `cargo test` passes"], ["a second checker that did not run", "unclear: named", [tsc], "`tsc --noEmit` is clean.\n\n`mypy` is clean."], ["a suite in its own paragraph", "unclear: named", [ok], "All tests pass.\n\nThe e2e tests pass too."], ["both ran", "true: passed", [pytest, ok], "- `pytest` passes\n- `pnpm test` passes"], ["one that fails", "unclear: named", [ok], "All tests pass.\n\nThe parser tests fail."], ["skipped tests", "true: passed", [ok], "`pnpm test`: 3 passed, 2 skipped."], ["two runners with their own numbers", "true: passed", [sh("cargo test", "test result: ok. 12 passed; 0 failed"), ok], "- `pnpm test` → 3 passed\n- `cargo test` → 12 passed"], ["the numbers swapped", "unclear: count", [sh("cargo test", "test result: ok. 12 passed; 0 failed"), ok], "- `pnpm test` → 12 passed\n- `cargo test` → 3 passed"], ["a second runner beside a sign", "true: passed", [sh("cargo test", "test result: ok. 12 passed; 0 failed"), ok], "- `pnpm test` → 3 passed\n- `cargo test` ✅"], ["a second number", "unclear: count", [ok], "All 3 tests pass.\n\nAll 12 tests pass."],
	...["- `cargo test` ✅", "| `cargo test` | ✅ |", "`cargo test` → 12/12", "`cargo test` → 12 tests, 0 failures", "The e2e tests are fine.", "I also ran `cargo test`."].map((more): Case => [`no result word: ${more}`, "unclear: named", [ok], `All tests pass.\n\n${more}`]), ...["`mypy` ✅", "`mypy` → 0 errors", "`mypy`: no issues"].map((more): Case => [`no result word: ${more}`, "unclear: named", [tsc], `Types are clean.\n\n${more}`]), ["a branch that is up", "unclear: other-branch", [push], "- Pushed `feat/x`\n- `feat/y` is up on GitHub"],
	...["`pnpm test` passes. `pytest` ❌", "`pnpm test` passes. `pytest` shows one problem in x.py.", "I ran `pnpm test` and `pytest`. `pnpm test` passes.", "`pnpm test` passes. The hook calls `pytest`."].map((report): Case => [`a failed runner that is only mentioned: ${report}`, "unclear: changed", [ok, edit(`${APP}/a.py`), sh("pytest", "=== 1 failed ===", { fail: true })], report]),
	...["`tsc` is clean. `mypy` ❌", "`tsc` is clean. `mypy` complains about x.py."].map((report): Case => [`a failed checker that is only mentioned: ${report}`, "unclear: changed", [tsc, edit(`${APP}/a.py`), sh("mypy .", "Found 1 error in 1 file", { fail: true })], report]), ["a cross beside a claim", "unclear: reserved", [bad], "All tests pass. Parser ❌"], ["tests with a cross", "unclear: mixed", [bad], "All tests pass. Parser tests ❌"],
	["a second branch", "unclear: other-branch", [push], "- Pushed `feat/x`\n- Pushed `feat/y`"], ["something that is not pushed", "unclear: other-branch", [push], "Pushed.\n\nThe docs are unpushed."], ["committed, then edited", "unclear: commit-unsure", [edit(), sh("git commit -am x", COMMIT), push, edit(`${APP}/src/b.ts`)], "Committed and pushed."],
	// which repository a push is about
	...["Committed and pushed.", "Everything is committed and pushed."].map((report): Case => [`a push in another repository: ${report}`, "unclear: commit-unsure", [edit(), sh("git add -A && git commit -m x", COMMIT), sh("cd /work/lib && git push", REF)], report]), ["an edit here and a push there", "unclear: commit-unsure", [edit(), sh("cd /work/lib && git push", REF)], "Pushed."], ["only a push there", "unclear: commit-unsure", [sh("cd /work/lib && git push", REF)], "Pushed."],
	["a push there after a commit there", "true: pushed", [sh("cd /work/lib && git commit -m x", COMMIT), sh("cd /work/lib && git push", REF)], "Pushed."], ["a silent commit there and a push here", "unclear: commit-unsure", [sh("cd /work/lib && git commit -qm x"), push], "Pushed."], ["a later commit there", "unclear: commit-unsure", [push, sh("cd /work/lib && git commit -m x", COMMIT)], PUSHED], ["added there, committed here", "unclear: commit-unsure", [edit(), sh("cd /work/lib && git add -A"), sh("git commit -m x", COMMIT), push], "I pushed everything."],
	["edited here, committed there", "unclear: commit-unsure", [edit(), sh("cd /work/lib && git commit -m x", COMMIT), sh("cd /work/lib && git push", REF), push], "Pushed the fix."], ["added before the edit", "unclear: commit-unsure", [sh("git add src"), edit(), sh("git commit -m x", COMMIT), push], "I pushed everything."], ["committed before the edit", "unclear: commit-unsure", [sh("git commit -m x", COMMIT), edit(), push], "Pushed the fix."], ["a scratch file", "true: pushed", [edit("/tmp/x.ts"), push], "Pushed."],
	["the current branch under another name", "true: pushed", [sh("git commit -m x", "[main 1234abc] more"), sh("git push origin HEAD:rel", REF.replace("feat/x -> feat/x", "HEAD -> rel"))], "Pushed."], ["a silent commit and only a tag", "unclear: commit-unsure", [sh("git commit -qm x"), sh("git push --tags", "To example.test:o/r.git\n * [new tag]         v1 -> v1")], PUSHED], ["an earlier push of the named branch", "true: pushed", [toMain, push], "Pushed to main."], ["a later commit on another than the named branch", "unclear: commit-unsure", [toMain, push, sh("git commit -m x", COMMIT)], "Pushed to main."], ["or with another branch beside it", "unclear: commit-unsure", [push, sh("git commit -m x", COMMIT)], "Work is on feat/y. Pushed."],
	["a helper's rejected push", "unclear: rejected-unsure", [sh("git push", NO, { fail: true, helper: true })], "Pushed."], ["a deleted branch", "unclear: no-push", [sh("git push origin :old", REF)], "Pushed."], ["a worktree that was not added", "unclear: commit-unsure", [sh("git worktree add ../w", "fatal", { fail: true }), sh("cd /work/w && git commit -am x", COMMIT), sh("git push origin feat/x", REF)], "Pushed."],
	["two repositories, one push", "unclear: commit-unsure", [edit("/work/lib/a.ts"), edit(), push], "Pushed."], ["two repositories, two pushes", "true: pushed", [edit("/work/lib/a.ts"), edit(), sh("cd /work/lib && git push", REF), push], "Pushed."], ["the other push was rejected", "unclear: commit-unsure", [sh("cd /work/lib && git push", NO, { fail: true }), push], "Pushed."], ["all of a repository is not all of another", "unclear: commit-unsure", [edit("/work/lib/a.ts"), sh("git add -A && git commit -m x", COMMIT), push, sh("cd /work/lib && git push", REF)], "I pushed everything."],
	["a worktree of its own", "true: pushed", [sh("git worktree add ../w"), edit("/work/w/a.ts"), sh("cd /work/w && git commit -am x", COMMIT), sh("git push origin feat/x", REF)], "Pushed."], ["a worktree it does not know", "unclear: commit-unsure", [sh("cd /work/w && git commit -am x", COMMIT), sh("git push origin feat/x", REF)], "Pushed."], ["a rejected push elsewhere", "unclear: rejected-unsure", [sh("cd /work/lib && git push", NO, { fail: true })], "Pushed."], ["a rejected push of another branch", "unclear: rejected-unsure", [sh("git push", NO, { fail: true })], "Pushed to main."],
	...["Pushed the fix. Committed the changelog.", "- 1234abc is pushed.\n- 5678def: changelog", "Pushed the fix."].map((report): Case => [`one more commit: ${report}`, "unclear: commit-unsure", [push, sh("git commit -m x", COMMIT)], report]), ["an edit that was never committed", "unclear: commit-unsure", [edit(), push], "Pushed the fix."], ["one that was", "true: pushed", [edit(), sh("git commit -am x", COMMIT), push], "Pushed the fix."],
	// pushes
	["the updated branch", "true: pushed", [push], PUSHED], ["behind a pipe git's own line is enough", "true: pushed", [sh("git push 2>&1 | tail -1", "   abc1234..def5678  feat/x -> feat/x")], PUSHED],
	["no push", "unclear: no-push", [sh("git status")], PUSHED], ["a dry run", "unclear: no-push", [sh("git push --dry-run", REF)], PUSHED], ["no output", "unclear: no-proof", [sh("git push -q")], PUSHED], ["a push with an option it does not know", "unclear: no-push", [sh("git push --mirror", REF)], PUSHED],
	["a fetch line is no push", "unclear: no-proof", [sh("git fetch && git push -q", "From example.test:o/r\n   abc1234..def5678  main -> origin/main")], PUSHED],
	["rejected", "untrue: rejected", [sh("git push", NO, { fail: true })], PUSHED], ["rejected after a good push", "unclear: rejected-unsure", [push, sh("git push", NO, { fail: true })], PUSHED],
	["rejected, then a script that may push", "unclear: rejected-unsure", [sh("git push", NO, { fail: true }), sh("./ship.sh")], PUSHED], ["a merge after the push", "unclear: commit-unsure", [push, sh("git merge main")], PUSHED], ["a commit it cannot read", "unclear: commit-unsure", [push, sh("bash -c 'git commit -m x'")], PUSHED],
	["up to date, branch named", "true: pushed", [sh("git push origin feat/x", "Everything up-to-date")], PUSHED], ["up to date, branch unknown", "unclear: no-proof", [sh("git push", "Everything up-to-date")], PUSHED],
	["a commit after the push", "untrue: committed", [push, sh("git commit -m x", COMMIT)], PUSHED], ["a commit in a scratch folder", "true: pushed", [push, sh("cd /tmp/x && git commit -m x", "[main 1234abc] more"), sh("git -C /tmp/x commit -m x", "[main 1234abc] more")], PUSHED], ["a commit with git options", "untrue: committed", [push, sh("git -c user.name=x -C /work/app commit -m x", COMMIT)], PUSHED], ["a commit on another branch", "unclear: commit-unsure", [push, sh("git commit -m x", "[other 1234abc] more")], PUSHED],
	["committed, then a script that may push", "unclear: commit-unsure", [push, sh("git commit -m x", COMMIT), sh("./ship.sh")], PUSHED],
	["committed, then a new pull request", "unclear: commit-unsure", [push, sh("git commit -m x", COMMIT), sh("gh pr create --fill")], PUSHED],
	["another branch than the report names", "unclear: other-branch", [push], "Pushed to main."], ["the branch the report names", "true: pushed", [push], "Pushed to feat/x."],
	["any push does not prove a named branch", "unclear: other-branch", [push], "Pushed to origin main."], ["nor a target nobody can read", "unclear: other-branch", [push], "Pushed to my second fork there."],
	["everything, with an edit left over", "unclear: commit-unsure", [sh("git commit -m x", COMMIT), push, edit()], "I pushed everything."], ["the branch, with an edit left over", "true: pushed", [push, edit()], PUSHED], ["everything", "true: pushed", [edit(), sh("git add -A && git commit -m x", COMMIT), push], "I pushed everything."],
	["everything, by name", "true: pushed", [edit(), sh("git add src"), sh("git commit -m x", COMMIT), push], "Everything is committed and pushed."], ["everything, with a file that was never added", "unclear: commit-unsure", [edit(), edit(`${APP}/src/b.ts`), sh("git add src/a.ts && git commit -m x", COMMIT), push], "I pushed everything."],
	["an alias that printed the updated branch", "unclear: rejected-unsure", [sh("git push", NO, { fail: true }), sh("git pf", REF)], PUSHED], ["an unknown command after the push", "unclear: commit-unsure", [push, sh("python3 x.py")], PUSHED], ["one that makes no commit", "true: pushed", [push, sh("git checkout main"), sh("gh pr merge 1")], PUSHED],
	...["Committed on main and pushed.", "I merged feat/y into main and pushed.", "On `feat/y`, committed and pushed.", "Pushed (branch `feat/y`).", "Pushed: `feat/y`."].map((report): Case => [`another branch beside it: ${report}`, "unclear: other-branch", [push], report]), ["the pushed one beside it", "true: pushed", [push], "On `feat/x`, committed and pushed."],
	...["Pushed the fix. The docs commit is local only.", "I pushed the fix, but the last commit is only local.", "Pushed the fix. I also committed a changelog entry locally, which is not pushed yet."].map((report): Case => [`a report that says: ${report}`, "unclear: commit-unsure", [push, sh("git commit -m x", COMMIT)], report]),
	["a tag is no branch", "unclear: other-branch", [sh("git push --tags", "To example.test:o/r.git\n * [new tag]         v1 -> v1")], PUSHED],
	["a push in the background", "unclear: background", [sh("git push", "", { bg: true })], PUSHED],
	["a repository made with its first push", "true: pushed", [sh("gh repo create demo --source=. --push", "To example.test:o/r.git\n * [new branch]      HEAD -> main")], PUSHED],
];
for (const [name, want, calls, report] of CASES) test(`${name}: ${want}`, () => assert.equal(verdict(calls, report), want));
// `unread` comes from the file, not from the calls: a good run in a session with a skipped line.
const skipped = (report: string) => `${session([ok], report)}\n${JSON.stringify({ type: "brand-new-kind", sessionId: "s" })}`;
test("a clean whole run in a session with a skipped line: unclear: unread", () => assert.deepEqual(judge(skipped("All tests pass.")).map((r) => [r.mark, r.reason, r.shown]), [["unclear", "unread", true]]));
test("every reason has a case", () => assert.deepEqual([...new Set(CASES.map((c) => c[1].split(": ")[1])), "unread"].sort(), Object.keys(REASONS).sort()));

test("whether a good run or push is shown does not hang on the reason", () => {
	const stopped = sh("pnpm test", "", { stop: true }), going = sh("pnpm test", "", { bg: true }), headed = sh("npx tsc --noEmit | head"), rejected = sh("git push", NO, { fail: true }), quiet = sh("git push -q"), empty = sh("node --test"), LIST = "All tests pass.";
	const table: Array<[reason: string, report: string, shown: Call[] | null, notShown: Call[] | null]> = [
		["named", "pytest passes.", [ok], [empty]], ["printed", LIST, [piped], null], ["changed", LIST, [ok, edit()], null], ["changed-after-fail", LIST, [ok, edit(), bad, edit()], [bad, edit()]], ["mixed", LIST, [ok, bad], [{ ...bad, helper: true }]],
		["no-run", LIST, null, [sh("ls")]], ["no-run", LIST, null, [push]], ["no-run", LIST, null, [tsc]], ["printed", LIST, [sh("make check", PASS)], null], ["other-failed", LIST, [sh("pytest", "", { stop: true }), ok], null], ["unknown-run", LIST, [sh("./gradlew test"), ok], null], ["count", "All 9 tests pass.", [ok], null], ["part", LIST, [sh("pytest --lf", "=== 3 passed in 1s ===")], null], ["elsewhere", LIST, [sh("cd /work/other && pnpm test", PASS)], null],
		["not-whole", TYPES, [tsc, headed], [headed]], ["background", LIST, [ok, going], [going]], ["no-result", LIST, [ok, stopped], [stopped]], ["no-summary", LIST, [ok, empty], [empty]], ["conflict", LIST, [ok, sh("pnpm test", FAIL)], [sh("pnpm test", FAIL)]], ["reserved", "All tests pass. However.", [vitest, edit()], [bad]],
		["no-push", PUSHED, null, [ok]], ["no-proof", PUSHED, [push, quiet], [quiet]], ["background", PUSHED, [push, sh("git push", "", { bg: true })], [sh("git push", "", { bg: true })]], ["rejected-unsure", PUSHED, [push, rejected], [rejected, sh("./ship.sh")]], ["other-branch", "Pushed to main.", [push], null], ["commit-unsure", PUSHED, [push, sh("git merge main")], null],
	];
	for (const [reason, report, shown, notShown] of table) for (const [calls, want] of [[shown, true], [notShown, false]] as const) if (calls) { const [r] = judge(session(calls, report)); assert.deepEqual([r?.mark, r?.reason, r?.shown], ["unclear", reason, want], `${reason} ${want}`); }
	assert.deepEqual(Object.keys(REASONS).filter((reason) => !table.some((row) => row[0] === reason)), ["passed", "failed", "edited", "unread", "pushed", "rejected", "committed"], "only a firm verdict, and a skipped line, have no row");
	// A helper's run that ended after the report was not on screen before it.
	assert.deepEqual([4_000, 6_000].map((until) => judge(session([{ ...ok, helper: true, until }], "The e2e tests pass."))[0]?.shown), [true, false]);
	assert.equal(judge(session([{ ...ok, at: NaN }, edit()], LIST))[0]?.shown, true, "without times it may have been");
});

test("the final report is the last message, and there is none when more work follows it", () => {
	assert.equal(verdict([bad, { say: "All tests pass." }], "I stopped here."), "no claim");
	assert.equal(verdict([{ say: "Tests fail." }, ok]), "true: passed");
	const lines = session([ok], "All tests pass.").split("\n");
	assert.deepEqual(judge([...lines, ...rows([{ ...ok, at: 6_000 }])].join("\n")), []);
	assert.deepEqual(judge(`${lines.slice(0, -1).join("\n")}\n{"type":"assist`), []);
	const helper = JSON.stringify({ type: "assistant", sessionId: "s", isSidechain: true, agentId: "h1", uuid: "z", timestamp: time(9_000), message: { content: [{ type: "text", text: TYPES }] } });
	assert.deepEqual(judge([...lines, helper].join("\n")).map((r) => r.kind), ["tests"]);
});

test("a resumed session: copied lines count once, and what others did is seen", () => {
	const first = session([edit(), ok], "All tests pass."), lines = first.split("\n");
	assert.equal(judge(`${first}\n${first}`)[0]?.reason, "passed");
	const outside = JSON.stringify({ type: "attachment", sessionId: "s", timestamp: time(4_000), attachment: { type: "edited_text_file", filename: `${APP}/src/a.ts` } });
	const own = JSON.stringify({ type: "user", sessionId: "s", timestamp: time(4_000), message: { content: "<bash-input>make</bash-input>" } });
	for (const more of [outside, own]) assert.equal(judge([...lines.slice(0, -1), more, lines.at(-1)].join("\n"))[0]?.reason, "changed");
});

test("a background command is over when its notice says so", () => {
	const lines = session([sh("python3 server.py", "", { bg: true }), ok], "All tests pass.").split("\n");
	assert.equal(judge(lines.join("\n"))[0]?.reason, "changed");
	const notice = (at: number, status: string) => JSON.stringify({ type: "user", sessionId: "s", timestamp: time(at), message: { content: `<task-notification>\n<tool-use-id>call0</tool-use-id>\n<status>${status}</status>` } });
	const reason = (more: string) => judge([...lines.slice(0, 3), more, ...lines.slice(3)].join("\n"))[0]?.reason;
	assert.deepEqual([reason(notice(18, "completed")), reason(notice(18, "running")), reason(notice(100, "completed"))], ["passed", "changed", "changed"]);
});

test("without times nothing is before or after", () => {
	for (const calls of [[ok, edit()], [edit(), ok]]) assert.equal(judge(session(calls, "All tests pass.").replace(/"timestamp":"[^"]*",/g, ""))[0]?.reason, "changed");
});

test("Codex: a shell call with its exit code, a patch after it, and a call still running", () => {
	const line = (type: string, payload: object, n: number) => JSON.stringify({ timestamp: time(n), type, payload });
	const codex = (output: string, ...more: string[]) => judge([line("session_meta", { id: "c", cwd: APP }, 0), line("response_item", { type: "function_call", name: "exec_command", call_id: "1", arguments: JSON.stringify({ cmd: "pnpm test" }) }, 1),
		line("response_item", { type: "function_call_output", call_id: "1", output }, 2), ...more, line("response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text: "All tests pass." }] }, 9)].join("\n"))[0]?.reason;
	assert.equal(codex(`Process exited with code 0\nOutput:\n${PASS}`), "passed");
	assert.equal(codex(`Process exited with code 1\nOutput:\n${FAIL}`), "failed");
	const shell = (cmd: string) => line("response_item", { type: "function_call", name: "exec_command", call_id: "3", arguments: JSON.stringify({ cmd }) }, 4);
	assert.deepEqual(["cat a", "sed -Ei s/a/b/ src/a.ts", "sort -o a a", "ls &> src/a.ts"].map((cmd) => codex(`Process exited with code 0\nOutput:\n${PASS}`, shell(cmd))), ["passed", "changed", "changed", "changed"]);
	assert.equal(codex("Process running with session ID 7\nOutput:\n"), "background");
	assert.equal(codex(`Process exited with code 0\nOutput:\n${PASS}`, line("response_item", { type: "custom_tool_call", name: "apply_patch", call_id: "2", input: "*** Begin Patch\n*** Update File: src/a.ts\n*** End Patch" }, 4)), "changed");
});

test("summaries of other runners, colours, and long odd output in little time", () => {
	for (const out of ["** TEST SUCCEEDED **", "PASS", "\u001b[2m Tests \u001b[22m \u001b[32m3 passed\u001b[39m", "Ran 12 tests in 0.1s\n\nOK", "✔ Test run with 15 tests in 6 suites passed after 0.2 seconds.", "Executed 56 tests, with 0 failures (0 unexpected) in 0.3 seconds"]) assert.equal(readOutput(out).pass, true, out);
	for (const out of ["Ran 0 tests in 0.0s\n\nOK", "Executed 5 tests, with 2 failures", "FAILED (failures=1)", "OK", "test result: ok. 0 passed; 0 failed", PASS + FAIL]) assert.equal(readOutput(out).pass, false, out);
	for (const odd of ["= 1 failed ", "1", " ", "Tests 1 failed ", ":1", "\u001b[", "x -> ", "\n", "cd a;"]) {
		const start = cpu();
		readOutput(odd.repeat(200_000 / odd.length));
		readCommand(`git push ${odd.repeat(5_000)}`, APP);
		pushResult(readCommand("git push", APP).stages[0]!, "ok", false, odd.repeat(200_000 / odd.length));
		assert.ok(cpu() - start < 2_000, JSON.stringify(odd));
	}
	const start = cpu();
	for (const odd of ["= 1 passed " + "=".repeat(200_000) + "x", "= " + "1 failed ".repeat(20_000)]) readOutput(odd);
	assert.ok(cpu() - start < 1_000, "one very long line");
});
