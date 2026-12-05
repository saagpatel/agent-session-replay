import assert from "node:assert/strict";
import test from "node:test";
import { parseClaudeCodeEvents } from "../../parsers/claude-code.ts";
import { parseCodexEvents } from "../../parsers/codex.ts";
import { checkArtifacts } from "./artifact-check.ts";
import { buildBranchGraph } from "./model.ts";
import { branchReport, renderBranchReport } from "./report.ts";

const root = "/work/fixture";
const session = { type: "user", cwd: root, message: { content: "Synthetic task" } };
const time = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
function bash(id: string, command: string, second: number, output = "", args = {}) {
	return [
		{ type: "assistant", timestamp: time(second), message: { content: [
			{ type: "tool_use", id, name: "Bash", input: { command, ...args } },
		] } },
		{ type: "user", timestamp: time(second + 1), message: { content: [
			{ type: "tool_result", tool_use_id: id, content: output },
		] } },
	];
}
const graphFor = (...events: unknown[]) => buildBranchGraph(parseClaudeCodeEvents([session, ...events]), {});
function localPwd(workdir?: string, readFile = "y.ts") {
	return parseCodexEvents([
		{ type: "session_meta", payload: { id: "fixture", cwd: root } },
		{ type: "response_item", timestamp: time(1), payload: {
			type: "local_shell_call", id: "pwd", action: { command: ["pwd"], ...(workdir ? { working_directory: workdir } : {}) },
		} },
		{ type: "response_item", timestamp: time(2), payload: {
			type: "local_shell_call_output", id: "pwd", status: "completed", output: "Process exited with code 0\nOutput:\n/work/other\n",
		} },
		{ type: "response_item", timestamp: time(3), payload: {
			type: "local_shell_call", id: "read", action: { command: ["cat", readFile] },
		} },
	]);
}

test("an argv pwd gets exactly one run node with a note", () => {
	for (const graph of [buildBranchGraph(localPwd(), {}), graphFor(...bash("pwd", "pwd", 1))]) {
		const nodes = graph.nodes.filter((n) => n.stepId === "pwd");
		assert.equal(nodes.length, 1);
		assert.equal(nodes[0]?.action, "run");
		assert.equal(nodes[0]?.target, null);
		assert.ok(nodes[0]?.note);
	}
});

test("unfamiliar Claude records are counted in the branch report with both neighbouring calls intact", () => {
	const trace = parseClaudeCodeEvents([session, ...bash("before", "cat a.ts", 1),
		{ type: "future-event", timestamp: time(3) }, ...bash("after", "cat b.ts", 4)]);
	const graph = buildBranchGraph(trace, {});
	assert.deepEqual(graph.nodes.filter((n) => n.action === "read").map((n) => n.stepId), ["before", "after"]);
	assert.equal(trace.unsupported_records, 1);
	const report = branchReport(graph, checkArtifacts(graph, { commits: [] }), trace);
	assert.match(renderBranchReport(report), /1 unsupported record/i);
});

test("a successful literal cd carries the session-relative directory to the next read", () => {
	const graph = graphFor(...bash("move", "cd sub", 1), ...bash("read", "cat x.ts", 3));
	assert.deepEqual(graph.nodes.filter((n) => n.stepId === "read").map((n) => n.target), ["sub/x.ts"]);
});

test("a single absolute pwd result locates the next read outside the workspace", () => {
	for (const graph of [graphFor(...bash("pwd", "pwd", 1, "/work/other\n"), ...bash("read", "cat y.ts", 3)),
		buildBranchGraph(localPwd(), {})]) {
		assert.deepEqual(graph.nodes.filter((n) => n.stepId === "read").map((n) => n.target), ["/work/other/y.ts"]);
	}
});

test("a conflicting call directory and pwd receipt leave a single unresolved read", () => {
	for (const graph of [graphFor(...bash("pwd", "pwd", 1, "/work/other", { workdir: root }), ...bash("read", "cat y.ts", 3)),
		buildBranchGraph(localPwd(root), {}), buildBranchGraph(localPwd(root, "two words.ts"), {})]) {
		assert.deepEqual(graph.nodes.filter((n) => n.stepId === "read").map((n) => [n.action, n.target]), [["read", null]]);
	}
});

test("cd agrees with its receipt before its destination can locate later reads", () => {
	const [call, receipt] = bash("move", "cd sub", 1);
	for (const events of [
		[call, { ...receipt, cwd: "/work/other" }],
		[{ ...call, cwd: root }, { ...receipt, cwd: root, toolUseResult: { cwd: root } }],
		bash("move", "cd sub", 1, "/work/other"),
		[{ ...call, cwd: root }, { ...receipt, cwd: "/work/other" }],
	]) {
		const graph = graphFor(...events, ...bash("read", "cat x.ts", 3));
		assert.deepEqual(graph.nodes.filter((n) => n.stepId === "read").map((n) => n.target), [null]);
	}
});

test("directory evidence stays in its sidechain and requires a successful single-path receipt", () => {
	const failed = bash("failed", "cd wrong", 7);
	const graph = graphFor(
		...bash("move", "cd sub", 1).map((ev) => ({ ...ev, isSidechain: true, agentId: "helper" })),
		...bash("child", "cat child.ts", 3).map((ev) => ({ ...ev, isSidechain: true, agentId: "helper" })),
		...bash("noisy", "pwd", 5, "/outside\n/second\n"),
		failed[0], { ...failed[1], toolUseResult: { exitCode: 1 } },
		...bash("main", "cat main.ts", 9),
	);
	assert.deepEqual(graph.nodes.filter((n) => n.action === "read").map((n) => n.target), ["sub/child.ts", "main.ts"]);
});
