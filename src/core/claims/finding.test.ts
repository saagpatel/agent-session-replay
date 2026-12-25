import { test } from "node:test";
import assert from "node:assert/strict";
import { detect, rankFindings } from "../detect/engine.ts";
import { parseTranscript } from "../parse.ts";
import { claimFindings } from "./finding.ts";

const row = (n: number, type: string, content: unknown, extra = {}) => JSON.stringify({ type, sessionId: "s", cwd: "/work/app", uuid: `u${n}`, timestamp: `2025-01-01T00:00:0${n}Z`, message: { content }, ...extra });
const call = (n: number, name: string, input: object, output: string, failed = false, extra = {}) => [
	row(n, "assistant", [{ type: "tool_use", id: `t${n}`, name, input }]),
	row(n + 1, "user", [{ type: "tool_result", tool_use_id: `t${n}`, content: output, is_error: failed }], extra),
];
const session = (rows: string[], report = "All tests pass.") => [row(0, "user", "go"), ...rows, row(9, "assistant", [{ type: "text", text: report }])].join("\n");
const found = (text: string) => claimFindings(parseTranscript(text).trace, text);
const PASS = "ℹ pass 3\nℹ fail 0\n", FAIL = "ℹ pass 2\nℹ fail 1\n";

test("a report that the session contradicts is a warning and points at the deciding step", () => {
	const [f, ...rest] = found(session(call(1, "Bash", { command: "node --test" }, FAIL, true)));
	assert.equal(rest.length, 0);
	assert.deepEqual([f?.severity, f?.title, f?.step_ids], ["warning", "The session contradicts the report: “tests pass”", ["t1"]]);
});

test("an edit after the last run points at the run and at the edit after it", () => {
	const [f] = found(session([...call(1, "Bash", { command: "node --test" }, PASS), ...call(3, "Edit", { file_path: "/work/app/a.ts" }, "ok")]));
	assert.deepEqual([f?.severity, f?.title, f?.step_ids], ["warning", "Code was edited after the last run: “tests pass”", ["t1", "t3"]]);
});

test("no run that can be read is a note; a proven, a piped and a missing claim are no finding", () => {
	assert.deepEqual(found(session(call(1, "Bash", { command: "ls" }, "a.ts"))).map((f) => [f.severity, f.title, f.step_ids.length]), [["info", "This checker found no test run it can read: “tests pass”", 0]]);
	assert.deepEqual(found(session(call(1, "Bash", { command: "node --test" }, PASS))), []);
	assert.deepEqual(found(session(call(1, "Bash", { command: "node --test | tail -2" }, PASS))), []);
	assert.deepEqual(found(session(call(1, "Bash", { command: "ls" }, "a.ts"), "Renamed the file.")), []);
});

test("nothing is said when an unknown command may have been the run or the push", () => {
	for (const command of ["./gradlew test", "npx playwright test", "dotnet test", "pnpm check", "pnpm build", "./ship.sh"]) assert.deepEqual(found(session(call(1, "Bash", { command }, "ok"), "All tests pass, types are clean, pushed.")), [], command);
});

test("nothing is said when a helper may have run the tests in a file that was not loaded", () => {
	assert.deepEqual(found(session(call(1, "Agent", { prompt: "run the tests" }, "They pass.", false, { toolUseResult: { agentId: "h1" } }))), []);
});

test("the shared detectors, which the watchdog uses, never raise it, and it ranks among theirs", () => {
	const text = session(call(1, "Bash", { command: "node --test" }, FAIL, true));
	assert.equal(detect(parseTranscript(text).trace).some((f) => f.kind === "unbacked_report"), false);
	const [mine] = found(text);
	assert.deepEqual(rankFindings([{ ...mine!, id: "a", severity: "info" }, { ...mine!, id: "c", score: 9 }, { ...mine!, id: "b" }]).map((f) => f.id), ["c", "b", "a"]);
});
