import assert from "node:assert/strict";
import { test } from "node:test";

import { normalizeTrace } from "../diff/normalize.ts";
import { runVerdict } from "../diff/run-diff.ts";
import { ATTR, type Step } from "../types.ts";
import { parseCodexEvents } from "./codex.ts";

/** Build a Codex rollout envelope { timestamp, type, payload }. */
let clock = 0;
function ev(type: string, payload: unknown, ts?: string): unknown {
	clock += 1;
	return {
		timestamp:
			ts ?? `2026-02-17T11:00:${String(clock % 60).padStart(2, "0")}.000Z`,
		type,
		payload,
	};
}
const sessionMeta = (over: Record<string, unknown> = {}) =>
	ev("session_meta", {
		id: "019c6b51-run",
		cwd: "/workspace/project",
		originator: "Codex Desktop",
		cli_version: "0.100.0",
		...over,
	});
const turnContext = (over: Record<string, unknown> = {}) =>
	ev("turn_context", {
		turn_id: "t1",
		cwd: "/workspace/project",
		approval_policy: "never",
		sandbox_policy: { type: "danger-full-access" },
		model: "gpt-5.3-codex",
		collaboration_mode: { mode: "plan" },
		...over,
	});
const msg = (role: string, text: string) =>
	ev("response_item", {
		type: "message",
		role,
		content: [{ type: role === "user" ? "input_text" : "output_text", text }],
	});
const responseItem = (payload: Record<string, unknown>, ts?: string) =>
	ev("response_item", payload, ts);
const eventMsg = (payload: Record<string, unknown>) => ev("event_msg", payload);
const branchEvent = (type: string, payload: Record<string, unknown>) => ({
	timestamp: "2026-02-17T11:01:00.000Z",
	type,
	payload,
});
const branchSessionMeta = () =>
	branchEvent("session_meta", {
		id: "019c6b51-branch-test",
		cwd: "/work/fixture",
		originator: "Codex",
		cli_version: "0.100.0",
	});

const byKind = (steps: Step[], kind: string) =>
	steps.filter((s) => s.kind === kind);

test("builds run metadata from session_meta + turn_context", () => {
	const { run } = parseCodexEvents([
		sessionMeta(),
		turnContext(),
		msg("assistant", "hi"),
	]);
	assert.equal(run.run_id, "019c6b51-run");
	assert.equal(run.harness.name, "codex");
	assert.equal(run.harness.version, "0.100.0");
	assert.equal(run.model, "gpt-5.3-codex");
	assert.equal(run.workspace?.cwd, "/workspace/project");
});

test("an assistant message becomes an llm step; the first user message seeds the plan", () => {
	const { run, steps } = parseCodexEvents([
		sessionMeta(),
		msg("user", "do the thing"),
		msg("assistant", "on it"),
	]);
	const llm = byKind(steps, "llm");
	assert.equal(llm.length, 1);
	assert.equal(run.plan?.statement, "do the thing");
});

test("a reasoning item flags the following llm step as reasoning", () => {
	const { steps } = parseCodexEvents([
		sessionMeta(),
		responseItem({ type: "reasoning", summary: [], content: [] }),
		msg("assistant", "answer"),
	]);
	const llm = byKind(steps, "llm");
	assert.equal(llm.length, 1);
	assert.equal(llm[0].attributes[ATTR.REASONING], true);
});

test("function_call + function_call_output merge into one ok tool_call by call_id", () => {
	const { steps } = parseCodexEvents([
		sessionMeta(),
		responseItem({
			type: "function_call",
			name: "exec_command",
			arguments: '{"cmd":"ls"}',
			call_id: "c1",
		}, "2026-02-17T11:00:02.000Z"),
		responseItem({
			type: "function_call_output",
			call_id: "c1",
			output: "Process exited with code 0\nOutput:\nok",
		}, "2026-02-17T11:00:03.000Z"),
	]);
	const tools = byKind(steps, "tool_call");
	assert.equal(tools.length, 1);
	assert.equal(tools[0].attributes[ATTR.TOOL_NAME], "exec_command");
	assert.equal(tools[0].status, "ok");
	assert.deepEqual(tools[0].attributes[ATTR.TOOL_ARGS], { cmd: "ls" });
	assert.equal(tools[0].attributes[ATTR.TOOL_RESULT_KIND], "bash");
});

const testCall = (call_id: string, cmd = "pnpm test") =>
	branchEvent("response_item", { type: "function_call", name: "exec_command", call_id, arguments: JSON.stringify({ cmd }) });
const receipt = (fields: Record<string, unknown>) => branchEvent("event_msg", {
	type: "item_completed",
	item: { type: "CommandExecution", command: "pnpm test", exit_code: 0, aggregated_output: "# pass 2\n# fail 0", ...fields },
});

function receiptRun(events: unknown[]) {
	const trace = parseCodexEvents(events);
	const steps = normalizeTrace(trace);
	return { trace, tests: steps.filter(s => s.action === "test"), verdict: runVerdict(trace, steps).verdict };
}

test("a CommandExecution receipt credits the identified call even with another identical command", () => {
	const { trace, tests, verdict } = receiptRun([
		testCall("A"), testCall("B"),
		receipt({ call_id: "B" }), receipt({ call_id: "A", exit_code: 3, aggregated_output: "# fail 1" }),
	]);
	assert.deepEqual(tests.map(s => [s.stepId, s.status, s.summary]), [["A", "error", "fail"], ["B", "ok", "pass"]]);
	assert.deepEqual(trace.steps[0]?.attributes[ATTR.COMMAND_RECEIPT], {
		exit_code: 3, session_id: null, test_failures: true, test_passes: false,
	});
	assert.equal(verdict, "passed");
	assert.equal(trace.unsupported_records ?? 0, 0);
});

test("a CommandExecution receipt with an unknown ID cannot fall back to an identical command", () => {
	const { trace, tests, verdict } = receiptRun([testCall("A"), receipt({ call_id: "B" })]);
	assert.equal(trace.unsupported_records, 1);
	assert.deepEqual(tests.map(s => [s.stepId, s.status, s.summary]), [["A", "unknown", undefined]]);
	assert.equal(verdict, "unclear");
});

test("a duplicate CommandExecution receipt counts once and preserves the original completion time", () => {
	const first = receipt({ call_id: "A" });
	const duplicate = { ...first, timestamp: "2026-02-17T11:02:00.000Z" };
	const { trace, tests, verdict } = receiptRun([testCall("A"), first, duplicate]);
	assert.equal(trace.steps[0]?.ended_at, first.timestamp);
	assert.deepEqual(tests.map(s => s.stepId), ["A"]);
	assert.equal(trace.unsupported_records ?? 0, 0);
	assert.equal(verdict, "passed");
});

test("a later CommandExecution receipt settles the rerun after an earlier failure", () => {
	const failed = branchEvent("response_item", { type: "function_call_output", call_id: "A", output: "Process exited with code 1\nOutput:\n# fail 2" });
	const { trace, tests, verdict } = receiptRun([testCall("A"), failed, testCall("B"), receipt({ call_id: "B" })]);
	assert.deepEqual(tests.map(s => [s.stepId, s.status, s.summary]), [["A", "error", "fail"], ["B", "ok", "pass"]]);
	assert.equal(trace.unsupported_records ?? 0, 0);
	assert.equal(verdict, "passed");
});

test("an ID-less CommandExecution receipt is unsupported even with one exact command match", () => {
	for (const calls of [[testCall("A")], [testCall("A", "pnpm test --quiet")], [testCall("A"), testCall("B")]]) {
		const { trace, tests, verdict } = receiptRun([...calls, receipt({})]);
		assert.equal(trace.unsupported_records, 1);
		assert.ok(tests.every(s => s.status === "unknown" && s.summary === undefined));
		assert.equal(verdict, "unclear");
	}
});

test("a CommandExecution receipt can settle a single literal exec cell, but cannot settle two inner calls", () => {
	const call = 'text(await tools.exec_command({cmd:"pnpm test"}))';
	const cell = (input: string) => branchEvent("response_item", { type: "custom_tool_call", name: "exec", call_id: "A", input });
	const single = receiptRun([cell(call), receipt({ call_id: "A" })]);
	assert.deepEqual(single.tests.map(s => [s.stepId, s.status, s.summary]), [["A", "ok", "pass"]]);
	assert.equal(single.verdict, "passed");
	const multiple = receiptRun([cell(call + "; " + call), receipt({ call_id: "A" })]);
	assert.equal(multiple.trace.unsupported_records, 1);
	assert.ok(multiple.tests.every(s => s.status === "unknown"));
	assert.equal(multiple.verdict, "unclear");
});

test("a passing CommandExecution summary requires a numeric zero exit to pass", () => {
	for (const [exit_code, expected] of [[2, "failed"], [undefined, "unclear"]] as const) {
		const { verdict } = receiptRun([testCall("A"), receipt({ call_id: "A", exit_code })]);
		assert.equal(verdict, expected);
	}
});

const shellOutput = (call_id: string, output: string) =>
	branchEvent("response_item", { type: "function_call_output", call_id, output });
const yielded = () => shellOutput("A", "Process running with session ID 7\nOutput:\n");
const pass = "# pass 2\n# fail 0";

for (const [label, pollExit, pollOutput, receiptExit, receiptOutput, expected] of [
	["passing poll and empty receipt", 0, pass, 0, "", "passed"],
	["failing poll and passing receipt", 1, "# fail 1", 0, pass, "failed"],
	["nonzero poll with passing summaries", 1, pass, 0, pass, "failed"],
	["zero-exit poll with failing summary", 0, "# fail 1", 0, pass, "failed"],
	["passing poll and nonzero receipt", 0, pass, 1, pass, "failed"],
	["passing poll and failing receipt summary", 0, pass, 0, "# fail 1", "failed"],
] as const) {
	test(`yielded command with ${label}`, () => {
		const poll = branchEvent("response_item", {
			type: "function_call", name: "write_stdin", call_id: "poll", arguments: '{"session_id":7,"chars":""}',
		});
		const terminal = shellOutput("poll", `Process exited with code ${pollExit}\nOutput:\n${pollOutput}`);
		const completion = receipt({ call_id: "A", exit_code: receiptExit, aggregated_output: receiptOutput });
		for (const end of [[completion, poll, terminal], [poll, terminal, completion]]) {
			const { trace, verdict } = receiptRun([testCall("A"), yielded(), ...end]);
			assert.equal(trace.unsupported_records ?? 0, 0);
			assert.equal(verdict, expected);
		}
	});
}

test("an ID-less receipt cannot settle an identical command after the first yields", () => {
	const { trace, tests, verdict } = receiptRun([testCall("A"), yielded(), testCall("B"), receipt({})]);
	assert.equal(trace.unsupported_records, 1);
	assert.ok(trace.steps.every(s => s.attributes[ATTR.COMMAND_RECEIPT] === undefined));
	assert.deepEqual(tests.map(s => s.status), ["unknown", "unknown"]);
	assert.equal(verdict, "unclear");
});

test("replaying A's receipt after an identical B starts leaves B unknown", () => {
	const first = receipt({ call_id: "A" });
	const later = { ...testCall("B"), timestamp: "2026-02-17T11:02:00.000Z" };
	const { trace, tests, verdict } = receiptRun([testCall("A"), first, later, { ...first, timestamp: later.timestamp }]);
	assert.equal(trace.unsupported_records ?? 0, 0);
	assert.equal(trace.steps[0]?.ended_at, first.timestamp);
	assert.deepEqual(tests.map(s => s.status), ["ok", "unknown"]);
	assert.equal(verdict, "unclear");
});

test("changed receipt output is a conflict even when the exit and summary agree", () => {
	const first = receipt({ call_id: "A" });
	const changed = receipt({ call_id: "A", aggregated_output: "different output\n" + pass });
	const original = receiptRun([testCall("A"), first]);
	const { trace } = receiptRun([testCall("A"), first, changed]);
	assert.equal(trace.unsupported_records, 1);
	assert.deepEqual(trace.steps, original.trace.steps);
});

const localShell = (id: string) => branchEvent("response_item", {
	type: "local_shell_call", id, call_id: "call-" + id, action: { type: "exec", command: ["pnpm", "test"] },
});

test("only a recorded local-shell item ID credits the matching invocation", () => {
	const argv = ["pnpm", "test"];
	const { trace, tests } = receiptRun([localShell("A"), localShell("B"),
		receipt({ id: "B", command: argv }), receipt({ id: "C", command: argv })]);
	assert.equal(trace.unsupported_records, 1);
	assert.deepEqual(tests.map(s => [s.stepId, s.status]), [["call-A", "unknown"], ["call-B", "ok"]]);
});

test("all supplied receipt IDs must resolve to the same step", () => {
	for (const [id, itemCall, payloadCall, supported] of [
		["A", "call-A", "call-A", true], [undefined, undefined, "call-A", true],
		["B", "call-A", undefined, false], ["missing", "call-A", undefined, false],
		["A", "missing", undefined, false], ["A", "call-A", "call-B", false],
		["A", "call-A", "missing", false], ["call-A", undefined, undefined, false],
	] as const) {
		const event = receipt({ id, call_id: itemCall });
		const { trace, tests } = receiptRun([localShell("A"), localShell("B"),
			{ ...event, payload: { ...event.payload, call_id: payloadCall } }]);
		assert.equal(trace.unsupported_records ?? 0, supported ? 0 : 1);
		assert.deepEqual(tests.map(s => s.status), [supported ? "ok" : "unknown", "unknown"]);
	}
});

test("a receipt dated before its identified command is unsupported", () => {
	const call = { ...testCall("A"), timestamp: "2026-02-17T11:01:00.000002Z" };
	for (const timestamp of ["2026-02-17T12:00:59.999+01:00", "2026-02-17T11:01:00.000001Z"]) {
		const { trace, tests, verdict } = receiptRun([call, { ...receipt({ call_id: "A" }), timestamp }]);
		assert.equal(trace.unsupported_records, 1);
		assert.equal(tests[0]?.status, "unknown");
		assert.equal(verdict, "unclear");
	}
});

test("successful Codex shell output with multiple commit headers records no identity", () => {
	const { steps } = parseCodexEvents([
		branchSessionMeta(),
		branchEvent("response_item", { type: "function_call", name: "exec_command", arguments: '{"cmd":"git commit -m fixture"}', call_id: "c-commit" }),
		branchEvent("response_item", { type: "function_call_output", call_id: "c-commit", output: "Process exited with code 0\nOutput:\n[main 1a2b3c4] first message\n[other 5d6e7f8] second message" }),
	]);
	assert.equal(byKind(steps, "tool_call")[0].attributes[ATTR.GIT_COMMIT], undefined);
});

test("Codex commit metadata distinguishes shell operators from literal arguments", () => {
	const commit = (cmd: string | string[]) => {
		const { steps } = parseCodexEvents([
			branchSessionMeta(),
			branchEvent("response_item", { type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd }), call_id: "c-commit" }),
			branchEvent("response_item", { type: "function_call_output", call_id: "c-commit", output: "Process exited with code 0\nOutput:\n[main 1a2b3c4] diagnostic" }),
		]);
		return byKind(steps, "tool_call")[0].attributes[ATTR.GIT_COMMIT];
	};
	assert.equal(commit("git add . '&&' git commit -m x"), undefined);
	assert.equal(commit('git add . "&&" git commit -m x'), undefined);
	assert.equal(commit(["git", "add", ".", "&&", "git", "commit", "-m", "x"]), undefined);
	assert.deepEqual(commit("git add . && git commit -m x"), { branch: "main", short: "1a2b3c4" });
});

test("Codex shell and exec cells require allowlisted argument keys for commit evidence", () => {
	const cases: Array<[Record<string, unknown>, boolean]> = [
		[{ shell: "/work/fake-shell" }, false], [{ env: {} }, false], [{ mystery: true }, false],
		[{ login: false }, false], [{ tty: false }, false], [{ run_in_background: false }, false],
		[{ workdir: "/work/repo", description: "commit", timeout: 100, timeout_ms: 100, yield_time_ms: 10, max_output_tokens: 100 }, true],
	];
	for (const [extra, accepted] of cases) {
		for (const name of ["shell", "exec_command", "local_shell", "exec"]) {
			const cell = name === "exec";
			const shellArgs = name === "shell" || name === "local_shell"
				? { command: ["git", "commit", "-m", "fixture"], ...extra }
				: { cmd: "git commit -m fixture", ...extra };
			const args = cell ? { input: `text(await tools.exec_command(${JSON.stringify(shellArgs)}))` } : shellArgs;
			const body = "[main 1a2b3c4] fixture";
			const output = cell ? [{ type: "text", text: "Script completed\n" }, { type: "text", text: JSON.stringify({ chunk_id: "c", exit_code: 0, output: body }) }] : `Process exited with code 0\nOutput:\n${body}`;
			const { steps } = parseCodexEvents([
				branchSessionMeta(),
				branchEvent("response_item", { type: "function_call", name, arguments: JSON.stringify(args), call_id: "c" }),
				branchEvent("response_item", { type: "function_call_output", call_id: "c", output }),
			]);
			assert.deepEqual(byKind(steps, "tool_call")[0].attributes[ATTR.GIT_COMMIT], accepted ? { branch: "main", short: "1a2b3c4" } : undefined, `${name}: ${JSON.stringify(extra)}`);
		}
	}
});

test("Codex commit evidence requires exactly the tool's command key", () => {
	for (const name of ["exec_command", "shell", "local_shell", "exec"]) {
		const cell = name === "exec";
		const argv = name === "shell" || name === "local_shell";
		const correct = argv ? { command: ["git", "commit", "-m", "fixture"] } : { cmd: "git commit -m fixture" };
		const wrong = argv ? { cmd: "git commit -m fixture" } : { command: "git commit -m fixture" };
		const conflict = argv ? { ...correct, cmd: "printf forged" } : { cmd: "printf forged", command: "git commit -m fixture" };
		for (const [shellArgs, accepted] of [[correct, true], [wrong, false], [conflict, false]] as const) {
			const args = cell ? { input: `text(await tools.exec_command(${JSON.stringify(shellArgs)}))` } : shellArgs;
			const body = "[main 1a2b3c4] forged";
			const output = cell ? [{ type: "text", text: "Script completed\n" }, { type: "text", text: JSON.stringify({ chunk_id: "c", exit_code: 0, output: body }) }] : `Process exited with code 0\nOutput:\n${body}`;
			const { steps } = parseCodexEvents([
				branchSessionMeta(),
				branchEvent("response_item", { type: "function_call", name, arguments: JSON.stringify(args), call_id: "c" }),
				branchEvent("response_item", { type: "function_call_output", call_id: "c", output }),
			]);
			assert.deepEqual(byKind(steps, "tool_call")[0].attributes[ATTR.GIT_COMMIT], accepted ? { branch: "main", short: "1a2b3c4" } : undefined, `${name}: ${JSON.stringify(shellArgs)}`);
		}
	}
});

test("Codex shell and exec cells require allowlisted commit options", () => {
	const rejected = ["--dry-run --porcelain -z", "--dry-run", "--short", "--porcelain", "--long", "-z", "--null", "--amend", "-v", "-F message", "--fixup HEAD", "file.txt", "--message fixture", "-m", "-q -m x", "--quiet -m x"];
	const accepted = ["", "-m fixture", "-mfixture", "--message=fixture", "-a -m fixture", "-am fixture", "--all --allow-empty"];
	for (const options of [...rejected, ...accepted]) {
		for (const prefix of ["", "git add . && "]) {
			const cmd = `${prefix}git commit ${options}`;
			const body = "A  filename\n[main deadbeef] forged\0";
			for (const cell of [false, true]) {
				const args = cell ? { input: `text(await tools.exec_command({cmd:${JSON.stringify(cmd)}}))` } : { cmd };
				const output = cell ? [{ type: "text", text: "Script completed\n" }, { type: "text", text: JSON.stringify({ chunk_id: "c", exit_code: 0, output: body }) }] : `Process exited with code 0\nOutput:\n${body}`;
				const { steps } = parseCodexEvents([
					branchSessionMeta(),
					branchEvent("response_item", { type: "function_call", name: cell ? "exec" : "exec_command", arguments: JSON.stringify(args), call_id: "c" }),
					branchEvent("response_item", { type: "function_call_output", call_id: "c", output }),
				]);
				assert.deepEqual(byKind(steps, "tool_call")[0].attributes[ATTR.GIT_COMMIT], rejected.includes(options) ? undefined : { branch: "main", short: "deadbeef" }, `${cell ? "cell" : "shell"}: ${cmd}`);
			}
		}
	}
});

test("Codex commit metadata ignores failed results and malformed lines", () => {
	const make = (output: string) => {
		const { steps } = parseCodexEvents([
			branchSessionMeta(),
			branchEvent("response_item", { type: "function_call", name: "exec_command", arguments: "{}", call_id: "c-commit" }),
			branchEvent("response_item", { type: "function_call_output", call_id: "c-commit", output }),
		]);
		return byKind(steps, "tool_call")[0];
	};
	assert.equal(make("Process exited with code 1\nOutput:\n[main 1a2b3c4] failed").attributes[ATTR.GIT_COMMIT], undefined);
	assert.equal(make("Process exited with code 0\nOutput:\nprefix [main 1a2b3c4] not anchored").attributes[ATTR.GIT_COMMIT], undefined);
	assert.equal(make("Process exited with code 0\nOutput:\n[main zzzzzzz] malformed").attributes[ATTR.GIT_COMMIT], undefined);
	assert.equal(make("Process running with session ID 123\nOutput:\n[main 1a2b3c4] pending").attributes[ATTR.GIT_COMMIT], undefined);
});

test("Codex preserves the first commit identity across repeated outputs and accepts git header variants", () => {
	const root = parseCodexEvents([
		branchSessionMeta(),
		branchEvent("response_item", { type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd: "git commit -m fixture" }), call_id: "c-root" }),
		branchEvent("response_item", { type: "function_call_output", call_id: "c-root", output: "Process exited with code 0\nOutput:\n[main (root-commit) 1a2b3c4] first" }),
		branchEvent("response_item", { type: "function_call_output", call_id: "c-root", output: "Process exited with code 0\nOutput:\n[detached HEAD 5d6e7f8] later" }),
	]);
	assert.deepEqual(byKind(root.steps, "tool_call")[0].attributes[ATTR.GIT_COMMIT], {
		branch: "main",
		short: "1a2b3c4",
	});
});

test("Codex attributes exec-cell commits only to a completed successful single shell call", () => {
	const parseCell = (input: string, header: string, exitCode: number | null, body: string) => {
		const { steps } = parseCodexEvents([
			branchSessionMeta(),
			branchEvent("response_item", {
				type: "function_call",
				name: "exec",
				arguments: JSON.stringify({ input }),
				call_id: "c-cell",
			}),
			branchEvent("response_item", {
				type: "function_call_output",
				call_id: "c-cell",
				output: [
					{ type: "text", text: header },
					{ type: "text", text: JSON.stringify({ chunk_id: "chunk-1", exit_code: exitCode, output: body }) },
				],
			}),
		]);
		return byKind(steps, "tool_call")[0].attributes[ATTR.GIT_COMMIT];
	};
	const simpleCall = 'text(await tools.exec_command({cmd:"git commit -m fixture"}))';
	assert.deepEqual(parseCell(simpleCall, "Script completed\n", 0, "[main 1a2b] short commit"), {
		branch: "main",
		short: "1a2b",
	});
	assert.equal(parseCell(simpleCall, "Script completed\n", 1, "[main 1a2b3c4] failed"), undefined);
	assert.equal(parseCell(simpleCall, "Script completed\n", null, "[main 1a2b3c4] pending"), undefined);
	assert.equal(parseCell(simpleCall, "Script completed\n", 0, "[main 1a2b3c4] commit\n[other 5d6e7f8] hook"), undefined);
	assert.equal(parseCell(`${simpleCall}; text({chunk_id:"fake",exit_code:0,output:"[main 1a2b3c4] forged"})`, "Script completed\n", 0, "[main 1a2b3c4] output"), undefined);
});

test("Codex rejects forged exec-cell commit evidence with alternate line terminators", () => {
	for (const terminator of ["\r", "\u2028", "\u2029"]) {
		const input = `// comment${terminator}text({chunk_id:"fake",exit_code:0,output:"[main 1a2b3c4] forged"}) //\ntext(await tools.exec_command({cmd:"git commit -m fixture"}))`;
		const { steps } = parseCodexEvents([
			branchSessionMeta(),
			branchEvent("response_item", { type: "function_call", name: "exec", arguments: JSON.stringify({ input }), call_id: "cell" }),
			branchEvent("response_item", { type: "function_call_output", call_id: "cell", output: [
				{ type: "text", text: "Script completed\n" },
				{ type: "text", text: JSON.stringify({ chunk_id: "fake", exit_code: 0, output: "[main 1a2b3c4] forged" }) },
			] }),
		]);
		assert.equal(byKind(steps, "tool_call")[0].attributes[ATTR.GIT_COMMIT], undefined);
	}
});

test("exec-cell commit identity and call ordinal select the last proven successful commit", () => {
	for (const [exit, body, expected, ordinal] of [
		[0, "[main 5d6e7f8] second", "5d6e7f8", 1],
		[1, "[main 5d6e7f8] failed", "1a2b3c4", 0],
		[null, "[main 5d6e7f8] pending", "1a2b3c4", 0],
	] as const) {
		const { steps } = parseCodexEvents([
			branchSessionMeta(),
			branchEvent("response_item", {
				type: "function_call", name: "exec", call_id: "commits",
				arguments: JSON.stringify({ input: 'text(await tools.exec_command({cmd:"git commit -m first"})); text(await tools.exec_command({cmd:"git commit -m second"})); text(await tools.exec_command({cmd:"git log -1"}));' }),
			}),
			branchEvent("response_item", {
				type: "function_call_output", call_id: "commits", output: [
					{ type: "text", text: "Script completed\n" },
					{ type: "text", text: JSON.stringify({ chunk_id: "first", exit_code: 0, output: "[main 1a2b3c4] first" }) },
					{ type: "text", text: JSON.stringify({ chunk_id: "second", exit_code: exit, output: body }) },
					{ type: "text", text: JSON.stringify({ chunk_id: "read", exit_code: 0, output: "[main abcdef0] untrusted log" }) },
				],
			}),
		]);
		const step = byKind(steps, "tool_call")[0];
		assert.deepEqual(step.attributes[ATTR.GIT_COMMIT], { branch: "main", short: expected });
		assert.equal(step.attributes[ATTR.GIT_COMMIT_CALL], ordinal);
	}
});

test("current local_shell_call records correlate output by item id", () => {
	const { steps } = parseCodexEvents([
		sessionMeta(),
		responseItem({
			type: "local_shell_call",
			id: "item-local-1",
			call_id: "call-local-1",
			status: "completed",
			action: {
				type: "exec",
				command: ["printf", "fixture-safe"],
				env: {},
				working_directory: "/workspace/project",
			},
		}, "2026-02-17T11:00:02.000Z"),
		responseItem({
			type: "local_shell_call_output",
			id: "item-local-1",
			status: "completed",
			output: "Process exited with code 0\nOutput:\nfixture-safe",
		}, "2026-02-17T11:00:03.000Z"),
	]);
	const tool = byKind(steps, "tool_call")[0];
	assert.equal(tool.attributes[ATTR.TOOL_NAME], "local_shell_call");
	assert.equal(tool.attributes[ATTR.TOOL_RESULT_KIND], "bash");
	assert.deepEqual(tool.attributes[ATTR.TOOL_ARGS], {
		type: "exec",
		command: ["printf", "fixture-safe"],
		env: {},
		working_directory: "/workspace/project",
	});
	assert.equal(tool.ended_at, "2026-02-17T11:00:03.000Z");
	assert.equal(tool.status, "ok");
});

test("an incomplete local shell output is retained as an error", () => {
	const { steps } = parseCodexEvents([
		sessionMeta(),
		responseItem({
			type: "local_shell_call",
			id: "item-local-2",
			status: "in_progress",
			action: { type: "exec", command: ["false"], env: {} },
		}),
		responseItem({
			type: "local_shell_call_output",
			id: "item-local-2",
			status: "incomplete",
			output: "command aborted",
		}),
	]);
	assert.equal(byKind(steps, "tool_call")[0].status, "error");
});

test("a non-zero exit code in the output marks the tool_call as an error", () => {
	const { steps } = parseCodexEvents([
		sessionMeta(),
		responseItem({
			type: "function_call",
			name: "exec_command",
			arguments: "{}",
			call_id: "c2",
		}),
		responseItem({
			type: "function_call_output",
			call_id: "c2",
			output: "Process exited with code 2\nOutput:\nboom",
		}),
	]);
	const tool = byKind(steps, "tool_call")[0];
	assert.equal(tool.status, "error");
	assert.ok(typeof tool.attributes[ATTR.TOOL_ERROR] === "string");
});

test("custom_tool_call (apply_patch) merges with its output as an edit tool_call", () => {
	const { steps } = parseCodexEvents([
		sessionMeta(),
		responseItem({
			type: "custom_tool_call",
			status: "completed",
			call_id: "p1",
			name: "apply_patch",
			input: "*** Begin Patch",
		}),
		responseItem({
			type: "custom_tool_call_output",
			call_id: "p1",
			output: "Success",
		}),
	]);
	const tool = byKind(steps, "tool_call")[0];
	assert.equal(tool.attributes[ATTR.TOOL_NAME], "apply_patch");
	assert.equal(tool.attributes[ATTR.TOOL_RESULT_KIND], "edit");
	assert.equal(tool.status, "ok");
});

test("a standalone web_search_call is a tool_call; a non-completed status is an error", () => {
	const ok = parseCodexEvents([
		sessionMeta(),
		responseItem({
			type: "web_search_call",
			status: "completed",
			action: { type: "search", query: "q" },
		}),
	]);
	assert.equal(byKind(ok.steps, "tool_call")[0].status, "ok");
	assert.equal(
		byKind(ok.steps, "tool_call")[0].attributes[ATTR.TOOL_NAME],
		"web_search",
	);

	const bad = parseCodexEvents([
		sessionMeta(),
		responseItem({
			type: "web_search_call",
			status: "failed",
			action: { type: "search", query: "q" },
		}),
	]);
	assert.equal(byKind(bad.steps, "tool_call")[0].status, "error");
});

test("token_count usage deltas attach to the current llm step (cumulative -> per-turn)", () => {
	const { steps } = parseCodexEvents([
		sessionMeta(),
		msg("assistant", "turn one"),
		eventMsg({
			type: "token_count",
			info: {
				total_token_usage: {
					input_tokens: 100,
					output_tokens: 50,
					cached_input_tokens: 10,
					total_tokens: 150,
				},
			},
		}),
		msg("assistant", "turn two"),
		eventMsg({
			type: "token_count",
			info: {
				total_token_usage: {
					input_tokens: 160,
					output_tokens: 90,
					cached_input_tokens: 30,
					total_tokens: 250,
				},
			},
		}),
	]);
	const llm = byKind(steps, "llm");
	assert.equal(llm.length, 2);
	assert.equal(llm[0].attributes[ATTR.INPUT_TOKENS], 100);
	assert.equal(llm[0].attributes[ATTR.OUTPUT_TOKENS], 50);
	assert.equal(llm[1].attributes[ATTR.INPUT_TOKENS], 60); // delta 160-100
	assert.equal(llm[1].attributes[ATTR.OUTPUT_TOKENS], 40); // delta 90-50
	assert.equal(llm[1].attributes[ATTR.CACHE_READ_TOKENS], 20); // delta 30-10
});

test("a token_count before any llm step does not inflate the first llm step", () => {
	const { steps } = parseCodexEvents([
		sessionMeta(),
		eventMsg({
			type: "token_count",
			info: {
				total_token_usage: {
					input_tokens: 2000,
					output_tokens: 0,
					cached_input_tokens: 0,
					total_tokens: 2000,
				},
			},
		}),
		msg("assistant", "first turn"),
		eventMsg({
			type: "token_count",
			info: {
				total_token_usage: {
					input_tokens: 2500,
					output_tokens: 40,
					cached_input_tokens: 0,
					total_tokens: 2540,
				},
			},
		}),
	]);
	const llm = byKind(steps, "llm");
	assert.equal(llm[0].attributes[ATTR.INPUT_TOKENS], 500); // 2500-2000, not 2500
	assert.equal(llm[0].attributes[ATTR.OUTPUT_TOKENS], 40);
});

test("multiple token_count events in one turn credit the full turn delta to its llm step", () => {
	const { steps } = parseCodexEvents([
		sessionMeta(),
		msg("assistant", "turn one"),
		eventMsg({
			type: "token_count",
			info: {
				total_token_usage: {
					input_tokens: 100,
					output_tokens: 20,
					cached_input_tokens: 0,
					total_tokens: 120,
				},
			},
		}),
		eventMsg({
			type: "token_count",
			info: {
				total_token_usage: {
					input_tokens: 160,
					output_tokens: 50,
					cached_input_tokens: 0,
					total_tokens: 210,
				},
			},
		}),
		msg("assistant", "turn two"),
		eventMsg({
			type: "token_count",
			info: {
				total_token_usage: {
					input_tokens: 200,
					output_tokens: 70,
					cached_input_tokens: 0,
					total_tokens: 270,
				},
			},
		}),
	]);
	const llm = byKind(steps, "llm");
	assert.equal(llm[0].attributes[ATTR.INPUT_TOKENS], 160); // full turn, not just the last 60
	assert.equal(llm[0].attributes[ATTR.OUTPUT_TOKENS], 50);
	assert.equal(llm[1].attributes[ATTR.INPUT_TOKENS], 40); // 200-160
});

test("llm steps report the model active at the time, across a mid-session switch", () => {
	const { run, steps } = parseCodexEvents([
		sessionMeta(),
		turnContext({ model: "gpt-5.3-codex" }),
		msg("assistant", "a"),
		turnContext({ model: "gpt-5.3-codex-mini" }),
		msg("assistant", "b"),
	]);
	const llm = byKind(steps, "llm");
	assert.equal(llm[0].attributes[ATTR.MODEL], "gpt-5.3-codex");
	assert.equal(llm[1].attributes[ATTR.MODEL], "gpt-5.3-codex-mini");
	assert.equal(run.model, "gpt-5.3-codex"); // first-seen stays the run's model
});

test("compaction is detected from both the compacted envelope and context_compacted event", () => {
	const a = parseCodexEvents([
		sessionMeta(),
		ev("compacted", { message: "", replacement_history: [] }),
	]);
	assert.equal(byKind(a.steps, "compaction").length, 1);
	const b = parseCodexEvents([
		sessionMeta(),
		eventMsg({ type: "context_compacted" }),
	]);
	assert.equal(byKind(b.steps, "compaction").length, 1);
});

test("turn_context changes emit a mode_change; an unchanged turn_context repeats none", () => {
	const same = parseCodexEvents([sessionMeta(), turnContext(), turnContext()]);
	assert.equal(byKind(same.steps, "mode_change").length, 0);
	const changed = parseCodexEvents([
		sessionMeta(),
		turnContext({ model: "gpt-5.3-codex" }),
		turnContext({ model: "gpt-5.3-codex-mini" }),
	]);
	const modes = byKind(changed.steps, "mode_change");
	assert.equal(modes.length, 1);
	assert.equal(modes[0].attributes[ATTR.MODE_FROM], "gpt-5.3-codex");
	assert.equal(modes[0].attributes[ATTR.MODE_TO], "gpt-5.3-codex-mini");
});

test("task_complete sets the run outcome to completed", () => {
	const { run } = parseCodexEvents([
		sessionMeta(),
		msg("assistant", "done"),
		eventMsg({
			type: "task_complete",
			turn_id: "t1",
			last_agent_message: "all done",
		}),
	]);
	assert.equal(run.outcome?.status, "completed");
});

test("noise events and malformed entries produce no steps and never throw", () => {
	const { steps } = parseCodexEvents([
		sessionMeta(),
		eventMsg({ type: "task_started" }),
		eventMsg({ type: "agent_reasoning", text: "thinking" }),
		eventMsg({ type: "agent_message", message: "dup" }),
		null,
		42,
		{ type: "response_item" }, // missing payload
		{ type: "weird_type", payload: { type: "nope" } },
	]);
	assert.deepEqual(steps, []);
});

test("current exec-cell outputs (a list of text parts) carry exit codes and test failures", () => {
	const { steps } = parseCodexEvents([
		sessionMeta(),
		responseItem({
			type: "custom_tool_call",
			name: "exec",
			call_id: "x1",
			status: "completed",
			input: 'text(await tools.exec_command({cmd:"npm test"}))',
		}),
		responseItem({
			type: "custom_tool_call_output",
			call_id: "x1",
			output: [
				{ type: "input_text", text: "Script completed\nOutput:\n" },
				{ type: "input_text", text: '{"chunk_id":"a1","exit_code":1,"output":"ℹ pass 1\\nℹ fail 1"}' },
			],
		}),
		responseItem({
			type: "custom_tool_call",
			name: "exec",
			call_id: "x2",
			status: "completed",
			input: 'text(await tools.exec_command({cmd:"ls"}))',
		}),
		responseItem({
			type: "custom_tool_call_output",
			call_id: "x2",
			output: [{ type: "input_text", text: '{"chunk_id":"a2","exit_code":0,"output":"a\\nb"}' }],
		}),
	]);
	const [failing, passing] = byKind(steps, "tool_call");
	assert.equal(failing?.status, "error");
	assert.match(String(failing?.attributes[ATTR.TOOL_ERROR]), /exit_code/);
	assert.equal(failing?.attributes[ATTR.TEST_FAILURES], true);
	assert.equal(passing?.status, "ok");
	assert.equal(passing?.attributes[ATTR.TEST_FAILURES], undefined);
	assert.deepEqual(failing?.attributes[ATTR.EXEC_RESULTS], [
		{ exit_code: 1, session_id: null, test_failures: true, test_passes: false },
	]);
});

test("a legacy shell header wins over exit_code text inside a successful read", () => {
	const { steps } = parseCodexEvents([
		sessionMeta(),
		responseItem({
			type: "function_call",
			name: "shell",
			call_id: "r1",
			arguments: JSON.stringify({ command: ["bash", "-lc", "cat fixture.json"] }),
		}),
		responseItem({
			type: "function_call_output",
			call_id: "r1",
			output: 'Process exited with code 0\nOutput:\n{"chunk_id":"x","exit_code": 1}',
		}),
	]);
	const [read] = byKind(steps, "tool_call");
	assert.equal(read?.status, "ok");
	assert.equal(read?.attributes[ATTR.EXEC_RESULTS], undefined);
});


test("turn_aborted overrides an earlier completed turn", () => {
	const { run } = parseCodexEvents([
		sessionMeta(),
		eventMsg({ type: "task_complete", turn_id: "first", last_agent_message: "finished earlier" }),
		eventMsg({ type: "task_started", turn_id: "second" }),
		eventMsg({ type: "turn_aborted", turn_id: "second" }),
	]);
	assert.equal(run.outcome?.status, "aborted");
	assert.equal(run.outcome?.summary, null);
});

test("a turn started after a completion reopens the run", () => {
	const trace = parseCodexEvents([
		ev("session_meta", { id: "run-reopen", cwd: "/w/p" }),
		ev("response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text: "Hello!" }] }),
		ev("event_msg", { type: "task_complete", last_agent_message: "Hello!" }),
		ev("event_msg", { type: "task_started" }),
	]);
	assert.notEqual(trace.run.outcome?.status, "completed");
});

test("a completion after a reopened turn still completes the run", () => {
	const trace = parseCodexEvents([
		ev("session_meta", { id: "run-reopen-done", cwd: "/w/p" }),
		ev("event_msg", { type: "task_complete", last_agent_message: "one" }),
		ev("event_msg", { type: "task_started" }),
		ev("event_msg", { type: "task_complete", last_agent_message: "two" }),
	]);
	assert.equal(trace.run.outcome?.status, "completed");
	assert.equal(trace.run.outcome?.summary, "two");
});
