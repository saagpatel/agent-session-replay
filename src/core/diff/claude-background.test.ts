import assert from "node:assert/strict";
import { test } from "node:test";

import { parseClaudeCodeEvents } from "../parsers/claude-code.ts";
import { ATTR } from "../types.ts";
import { normalizeTrace } from "./normalize.ts";
import { runVerdict } from "./run-diff.ts";

const pass = "===== 2 passed in 0.1s =====";
const fail = "===== 1 failed in 0.1s =====";

function call(id: string, name: string, input: Record<string, unknown>) {
	return { type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } };
}

function result(id: string, second: number, content: string, metadata = {}, is_error = false) {
	return {
		type: "user", timestamp: `2026-10-01T00:00:0${second}Z`, toolUseResult: metadata,
		message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error }] },
	};
}

const launch = call("launch-a", "Bash", { command: "pytest -q", run_in_background: true });
const ack = result("launch-a", 1, "Started", { backgroundTaskId: "A", exitCode: 0 });

function assertPending(events: unknown[]) {
	const trace = parseClaudeCodeEvents(events);
	const raw = trace.steps.find(s => s.step_id === "launch-a")!;
	assert.equal(raw.status ?? "unknown", "unknown");
	assert.equal(raw.ended_at ?? null, null);
	assert.equal(raw.attributes[ATTR.TEST_PASSES], undefined);
	assert.equal(raw.attributes[ATTR.TEST_FAILURES], undefined);
	const steps = normalizeTrace(trace);
	const testStep = steps.find(s => s.stepId === "launch-a")!;
	assert.deepEqual([testStep.status, testStep.summary], ["unknown", undefined]);
	assert.equal(runVerdict(trace, steps).verdict, "unclear");
}

test("background tests settle by task ID when B finishes before A", () => {
	const doneB = result("poll-b", 3, pass, { task: { task_id: "B", status: "completed", exitCode: 0, output: pass } });
	const doneA = result("poll-a", 4, fail, { shellId: "A", status: "failed", exitCode: 3 });
	const trace = parseClaudeCodeEvents([
		launch, ack,
		call("launch-b", "Bash", { command: "npm test" }),
		result("launch-b", 2, "Command running in background with ID: B. Output is being written to: B.output"),
		call("poll-b", "TaskOutput", { task_id: "B" }), doneB,
		call("poll-a", "BashOutput", { bash_id: "A" }), doneA,
	]);
	const steps = normalizeTrace(trace).filter(s => s.action === "test");
	assert.deepEqual(steps.map(s => [s.stepId, s.summary, runVerdict(trace, [s]).verdict]), [
		["launch-a", "fail", "failed"], ["launch-b", "pass", "passed"],
	]);
	const launches = trace.steps.filter(s => s.step_id.startsWith("launch-"));
	assert.deepEqual(launches.map(s => s.ended_at), [doneA.timestamp, doneB.timestamp]);
	assert.deepEqual(launches.map(s => s.attributes[ATTR.CLAUDE_TASK_RESULT]), [
		{ task_id: "A", exit_code: 3 }, { task_id: "B", exit_code: 0 },
	]);
});

test("background launches stay pending with no result or only a launch acknowledgement", () => {
	assertPending([launch]);
	assertPending([launch, result("launch-a", 1, pass, { exitCode: 0 })]);
	assertPending([call("launch-a", "Bash", { command: "pytest" }), result("launch-a", 1, fail, { backgroundTaskId: "A", exitCode: 7 })]);
	assertPending([call("launch-a", "Bash", { command: "pytest" }), ack, result("launch-a", 2, pass, { exitCode: 0 })]);
});

test("reading a background log cannot settle the test", () => {
	assertPending([launch, ack, call("log", "Bash", { command: "cat A.output" }), result("log", 2, pass, { exitCode: 0 })]);
});

test("nonterminal, errored or mismatched background polls leave the launch pending", () => {
	const poll = call("poll", "TaskOutput", { task_id: "A" });
	for (const receipt of [
		result("poll", 2, pass, { task: { task_id: "A", status: "running" } }),
		result("poll", 2, pass, { task: { task_id: "B", exitCode: 0 } }),
		result("poll", 2, "<task_id>A</task_id><status>running</status><output><status>completed</status></output>"),
		result("poll", 2, "poll failed", { exitCode: 1 }, true),
	]) assertPending([launch, ack, poll, receipt]);
});

test("background polls can settle from a final status or an exit code alone", () => {
	const poll = call("poll", "TaskOutput", { task_id: "A" });
	for (const [receipt, expected] of [
		[result("poll", 2, pass, { exitCode: 4 }), "failed"],
		[{ ...result("poll", 2, pass, { exitCode: 0 }), timestamp: undefined }, "passed"],
		[result("poll", 2, `<status>completed</status>\n<stdout>${pass}</stdout>`), "passed"],
		[result("poll", 2, "finished", { task: { task_id: "A", status: "completed", output: pass } }), "passed"],
		[result("poll", 2, `<task_id>A</task_id>\n<status>completed</status>\n<output>\n${pass}\n</output>`), "passed"],
	] as const) {
		const trace = parseClaudeCodeEvents([launch, ack, poll, receipt]);
		assert.equal(runVerdict(trace, normalizeTrace(trace)).verdict, expected);
	}
});

test("a running poll stays pending despite an exit code and a passing summary", () => {
	const poll = call("poll", "TaskOutput", { task_id: "A" });
	const running = result("poll", 2, `<status>running</status><output>${pass}</output>`, { exitCode: 0 });
	assertPending([launch, ack, poll, running]);
	const failed = result("poll", 3, fail, { status: "failed", exitCode: 1 });
	const trace = parseClaudeCodeEvents([launch, ack, poll, running, failed]);
	assert.equal(runVerdict(trace, normalizeTrace(trace)).verdict, "failed");
});

test("conflicting structured and tagged terminal results leave the launch pending", () => {
	const poll = call("poll", "TaskOutput", { task_id: "A" });
	assertPending([launch, ack, poll, result("poll", 2, `<status>failed</status><output>${fail}</output>`,
		{ status: "success", exitCode: 0 })]);
});

test("the latest terminal poll supplies the verdict, summary and end time together", () => {
	const poll = call("poll", "TaskOutput", { task_id: "A" });
	for (const [first, last, verdict] of [
		[result("poll", 2, fail, { exitCode: 1 }), result("poll", 3, pass, { exitCode: 0 }), "passed"],
		[result("poll", 2, pass, { exitCode: 0 }), result("poll", 3, fail, { exitCode: 1 }), "failed"],
	] as const) {
		for (const receipts of [[first, last], [last, first]]) {
			const trace = parseClaudeCodeEvents([launch, ack, poll, ...receipts]);
			const raw = trace.steps.find(s => s.step_id === "launch-a")!;
			assert.equal(raw.ended_at, last.timestamp);
			assert.equal(raw.attributes[verdict === "passed" ? ATTR.TEST_FAILURES : ATTR.TEST_PASSES], undefined);
			assert.equal(runVerdict(trace, normalizeTrace(trace)).verdict, verdict);
		}
	}
});

test("a terminal receipt settles the launch even when read before the acknowledgement", () => {
	const poll = call("poll", "TaskOutput", { task_id: "A" });
	const failed = result("poll", 3, fail, { exitCode: 1 });
	for (const receipts of [[ack, failed], [failed, ack]]) {
		const trace = parseClaudeCodeEvents([launch, poll, ...receipts]);
		assert.equal(trace.steps.find(s => s.step_id === "launch-a")?.ended_at, failed.timestamp);
		assert.equal(runVerdict(trace, normalizeTrace(trace)).verdict, "failed");
	}
});

test("shell background tests cannot inherit a shell exit or summary", () => {
	for (const command of ["pytest -q &", "pytest -q& echo launched", "pytest -n $((3 & 1)) &"]) {
		const trace = parseClaudeCodeEvents([call("shell", "Bash", { command }), result("shell", 1, pass, { exitCode: 0 })]);
		const steps = normalizeTrace(trace);
		assert.deepEqual([steps[0]?.status, steps[0]?.summary], ["unknown", undefined], command);
		assert.equal(runVerdict(trace, steps).verdict, "unclear");
	}
});

test("foreground tests keep their results across literal ampersands and redirects", () => {
	for (const command of ["pytest -k 'a&b'", "pytest -k a\\&b", "pytest 2>&1", "pytest &>test.log", "cd src && pytest",
		"pytest -n $((3 & 1))", "pytest -n $(((2 + 1) & 1))"]) {
		const trace = parseClaudeCodeEvents([call("shell", "Bash", { command }), result("shell", 1, pass, { exitCode: 0 })]);
		assert.equal(runVerdict(trace, normalizeTrace(trace)).verdict, "passed", command);
	}
});

test("an interrupted background launch keeps its own status and receipt time", () => {
	const interrupted = result("launch-a", 1, "interrupted", { interrupted: true });
	const trace = parseClaudeCodeEvents([launch, interrupted]);
	const raw = trace.steps.find(s => s.step_id === "launch-a")!;
	assert.deepEqual([raw.status, raw.ended_at], ["interrupted", interrupted.timestamp]);
	assert.equal(normalizeTrace(trace).find(s => s.stepId === "launch-a")?.status, "interrupted");
});

test("an errored background launch ends at its own error", () => {
	const error = result("launch-a", 1, "cannot start", { backgroundTaskId: "A" }, true);
	const trace = parseClaudeCodeEvents([launch, error]);
	const raw = trace.steps.find(s => s.step_id === "launch-a")!;
	assert.deepEqual([raw.status, raw.ended_at, raw.attributes[ATTR.TOOL_ERROR]], ["error", error.timestamp, "cannot start"]);
});
