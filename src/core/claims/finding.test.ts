import { test } from "node:test";
import assert from "node:assert/strict";
import { detect } from "../detect/engine.ts";
import { parseTranscript } from "../parse.ts";
import { claimFindings } from "./finding.ts";

const row = (n: number, type: string, content: unknown, extra = {}) => JSON.stringify({ type, sessionId: "s", uuid: `u${n}`, timestamp: `2025-01-01T00:00:0${n}Z`, message: { content }, ...extra });
const run = (command: string, output: string, failed = false, tool = "Bash", report = "All tests pass."): string => [
	row(0, "user", "go"),
	row(1, "assistant", [{ type: "tool_use", id: "t1", name: tool, input: tool === "Bash" ? { command } : { prompt: command } }]),
	row(2, "user", [{ type: "tool_result", tool_use_id: "t1", content: output, is_error: failed }], tool === "Bash" ? {} : { toolUseResult: { agentId: "h1" } }),
	row(3, "assistant", [{ type: "text", text: report }]),
].join("\n");
const found = (text: string) => claimFindings(parseTranscript(text).trace, text);

test("a report the session contradicts is a warning that points at the deciding step", () => {
	const [f, ...rest] = found(run("node --test", "ℹ pass 2\nℹ fail 1\n", true));
	assert.equal(rest.length, 0);
	assert.equal(f?.severity, "warning");
	assert.match(f?.title ?? "", /Report not backed by the session: .tests pass/);
	assert.equal(f?.step_ids.length, 1);
});

test("a claim with nothing behind it is a note; a proven or merely piped one is no finding", () => {
	assert.deepEqual(found(run("ls", "a.ts")).map((f) => [f.severity, f.step_ids.length]), [["info", 0]]);
	assert.deepEqual(found(run("node --test", "ℹ pass 3\nℹ fail 0\n")), []);
	assert.deepEqual(found(run("node --test | tail -2", "ℹ pass 3\nℹ fail 0\n")), []);
	assert.deepEqual(found(run("ls", "a.ts", false, "Bash", "Renamed the file.")), []);
});

test("nothing is said when a helper may have run the tests in a file that was not loaded", () => {
	const text = run("run the tests", "They pass.", false, "Agent");
	const { trace } = parseTranscript(text);
	assert.equal(trace.steps.some((s) => s.attributes["agent.spawns_subagent_id"]), true);
	assert.deepEqual(claimFindings(trace, text), []);
});

test("the shared detectors, which the watchdog uses, never raise it", () => {
	const text = run("ls", "a.ts");
	assert.equal(detect(parseTranscript(text).trace).some((f) => f.kind === "unbacked_report"), false);
});
