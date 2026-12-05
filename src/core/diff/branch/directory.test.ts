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
function localPwd(readFile = "y.ts") {
	return parseCodexEvents([
		{ type: "session_meta", payload: { id: "fixture", cwd: root } },
		{ type: "response_item", timestamp: time(1), payload: {
			type: "local_shell_call", id: "pwd", action: { command: ["pwd"] },
		} },
		{ type: "response_item", timestamp: time(2), payload: {
			type: "local_shell_call_output", id: "pwd", status: "completed", output: "Process exited with code 0\nOutput:\n/work/other\n",
		} },
		{ type: "response_item", timestamp: time(3), payload: {
			type: "local_shell_call", id: "read", action: { command: ["cat", readFile] },
		} },
		{ type: "response_item", timestamp: time(4), payload: {
			type: "local_shell_call_output", id: "read", status: "completed", output: "Process exited with code 0\nOutput:\n",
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

function assertRead(graph: ReturnType<typeof buildBranchGraph>, target: string, id = "read") {
	const nodes = graph.nodes.filter((n) => n.stepId === id && n.action === "read");
	assert.deepEqual(nodes.map((n) => [n.target, n.status]), [[target, "ok"]]);
}

test("cd in a previous call does not locate a read, but the read's own workdir does", () => {
	const [call, receipt] = bash("move", "cd sub", 1);
	const move = [call, { ...receipt, toolUseResult: { exitCode: 0 } }];
	assertRead(graphFor(...move, ...bash("read", "cat x.ts", 3)), "x.ts");
	assertRead(graphFor(...move, ...bash("read", "cat x.ts", 3, "", { workdir: "sub" })), "sub/x.ts");
	const read = bash("read", "cat x.ts", 3).map((event) => ({ ...event, cwd: root }));
	assertRead(graphFor(...move, ...read), "x.ts");
});

test("an anonymous sidechain cd cannot redirect a main-run read", () => {
	const sidechain = bash("move", "cd sub", 1).map((event) => ({ ...event, isSidechain: true }));
	assertRead(graphFor(...sidechain, ...bash("read", "cat x.ts", 3)), "x.ts");
});

test("a directory call without successful completion cannot redirect a later read", () => {
	const [move, receipt] = bash("move", "cd sub", 1);
	const read = bash("read", "cat x.ts", 3);
	for (const events of [
		[move],
		[move, receipt], // Receipt without an exit code.
		[move, { ...receipt, toolUseResult: { exitCode: 1 } }],
		[move, { ...receipt, toolUseResult: { interrupted: true } }],
	]) assertRead(graphFor(...events, ...read), "x.ts");
});

test("conflicting command and cmd keys cannot supply a later call's directory", () => {
	const move = bash("move", "cd sub", 1, "", { cmd: "pwd" });
	assertRead(graphFor(...move, ...bash("read", "cat x.ts", 3)), "x.ts");
});

test("a shell wrapper's cd locates its own read only", () => {
	const graph = graphFor(...bash("wrapped", "bash -lc 'cd sub && cat x.ts'", 1), ...bash("read", "cat x.ts", 3));
	assertRead(graph, "sub/x.ts", "wrapped");
	assertRead(graph, "x.ts");
});

test("a successful pwd receipt cannot redirect a later Claude or Codex read", () => {
	assertRead(graphFor(...bash("pwd", "pwd", 1, "/work/other\n"), ...bash("read", "cat y.ts", 3)), "y.ts");
	assertRead(buildBranchGraph(localPwd(), {}), "y.ts");
});

test("an argv filename containing spaces is exactly one read target", () => {
	assertRead(buildBranchGraph(localPwd("two words.ts"), {}), "two words.ts");
});

test("a Codex exec cell's pwd receipt cannot redirect the next inner call", () => {
	const input = [
		'text(await tools.exec_command({cmd:"cd stale"}));',
		'text(await tools.exec_command({cmd:"pwd"}));',
		'text(await tools.exec_command({cmd:"cat x.ts"}));',
	].join(" ");
	const trace = parseCodexEvents([
		{ type: "session_meta", payload: { id: "fixture", cwd: root } },
		{ type: "response_item", timestamp: time(1), payload: {
			type: "function_call", name: "exec", call_id: "cell", arguments: JSON.stringify({ input }),
		} },
		{ type: "response_item", timestamp: time(2), payload: {
			type: "function_call_output", call_id: "cell", output: [
				{ type: "text", text: "Script completed\n" },
				{ type: "text", text: JSON.stringify({ chunk_id: "move", exit_code: 0, output: "" }) },
				{ type: "text", text: JSON.stringify({ chunk_id: "pwd", exit_code: 0, output: "/work/other\n" }) },
				{ type: "text", text: JSON.stringify({ chunk_id: "read", exit_code: 0, output: "fixture" }) },
			],
		} },
	]);
	assertRead(buildBranchGraph(trace, {}), "x.ts", "cell");
});
