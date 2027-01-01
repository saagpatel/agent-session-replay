import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { claimFindings } from "./claims/finding.ts";
import { judgeSession } from "./claims/judge.ts";
import { detect } from "./detect/engine.ts";
import { linesSkipped, noFindings, readWhole, scope } from "./integrity.ts";
import { parseTranscript } from "./parse.ts";

const at = "2027-01-01T00:00:00Z";
const line = (value: unknown) => JSON.stringify(value);

const claude = [
	line({ type: "user", sessionId: "s", uuid: "u0", cwd: "/work", timestamp: at, message: { role: "user", content: "go" } }),
	line({ type: "assistant", sessionId: "s", uuid: "u1", timestamp: at, message: { id: "m1", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "node --test" } }] } }),
	line({ type: "user", sessionId: "s", uuid: "u2", timestamp: at, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ℹ pass 2\nℹ fail 0\n" }] } }),
	line({ type: "assistant", sessionId: "s", uuid: "u3", timestamp: at, message: { id: "m2", content: [{ type: "text", text: "All tests pass." }], stop_reason: "end_turn" } }),
];
const codex = [
	line({ timestamp: at, type: "session_meta", payload: { id: "s", cwd: "/work" } }),
	line({ timestamp: at, type: "response_item", payload: { type: "web_search_call", call_id: "c1", status: "completed", action: { query: "made up" } } }),
	line({ timestamp: at, type: "response_item", payload: { type: "function_call", call_id: "f1", name: "exec_command", arguments: "{\"cmd\":\"true\"}" } }),
	line({ timestamp: at, type: "response_item", payload: { type: "function_call_output", call_id: "f1", output: "Process exited with code 0\nOutput:\n" } }),
	line({ timestamp: at, type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Done." }] } }),
];

/** One line of each kind that a parser can pass by without reading it. */
const SKIPPED: Record<string, Array<[kind: string, row: string]>> = {
	claude: [
		["unparsed", "{cut"],
		["unknown kind", line({ type: "brand-new-kind", sessionId: "s" })],
		["unknown block", line({ type: "assistant", sessionId: "s", uuid: "x", timestamp: at, message: { id: "mx", content: [{ type: "brand_new_block" }] } })],
		["result with no call", line({ type: "user", sessionId: "s", uuid: "y", timestamp: at, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "gone", content: "boom", is_error: true }] } })],
		["result that is no text and no list", line({ type: "user", sessionId: "s", uuid: "o", timestamp: at, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: { type: "brand_new_part", exit_code: 1 } }] } })],
		["message that is no text and no list", line({ type: "assistant", sessionId: "s", uuid: "o2", timestamp: at, message: { id: "mo", content: { type: "brand_new_block" } } })],
		["text part whose text is no string", line({ type: "user", sessionId: "s", uuid: "t", timestamp: at, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: { summary: "fail 1" } }] }] } })],
		["message that is not an object", line({ type: "user", sessionId: "s", uuid: "m", timestamp: at, message: [{ type: "tool_result", tool_use_id: "gone", content: "boom", is_error: true }] })],
		["unknown result part", line({ type: "user", sessionId: "s", uuid: "z", timestamp: at, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "brand_new_part" }] }] } })],
		// Two reasons to skip one line still make one skipped line.
		["unknown block beside a result with no call", line({ type: "user", sessionId: "s", uuid: "w", timestamp: at, message: { role: "user", content: [{ type: "brand_new_block" }, { type: "tool_result", tool_use_id: "gone", content: "boom" }] } })],
	],
	codex: [
		["unparsed", "{cut"],
		["unknown kind", line({ timestamp: at, type: "brand_new_kind", payload: {} })],
		["unknown item", line({ timestamp: at, type: "response_item", payload: { type: "new_call" } })],
		["unknown event", line({ timestamp: at, type: "event_msg", payload: { type: "new_event" } })],
		["unknown block", line({ timestamp: at, type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "brand_new_block" }] } })],
		["unsupported record", line({ timestamp: at, type: "event_msg", payload: { type: "item_completed", item: { exit_code: 1 } } })],
		["result with no call", line({ timestamp: at, type: "response_item", payload: { type: "function_call_output", call_id: "gone", output: "Process exited with code 1\nOutput:\nboom" } })],
		["output that is no text and no list", line({ timestamp: at, type: "response_item", payload: { type: "function_call_output", call_id: "f1", output: { type: "brand_new_part", exit_code: 1 } } })],
		["message that is no text and no list", line({ timestamp: at, type: "response_item", payload: { type: "message", role: "assistant", content: { type: "brand_new_block" } } })],
		["text part whose text is no string", line({ timestamp: at, type: "response_item", payload: { type: "function_call_output", call_id: "f1", output: [{ type: "input_text", text: { chunk_id: "c", exit_code: 1 } }] } })],
		["unknown result part", line({ timestamp: at, type: "response_item", payload: { type: "function_call_output", call_id: "f1", output: [{ type: "brand_new_part", exit_code: 1 }] } })],
		["unknown result part with no call", line({ timestamp: at, type: "response_item", payload: { type: "custom_tool_call_output", call_id: "gone", output: [{ type: "brand_new_part" }] } })],
	],
};
const BASE: Record<string, string[]> = { claude, codex };

for (const [tool, rows] of Object.entries(SKIPPED)) {
	const whole = BASE[tool]!;

	test(`a ${tool} session read whole may be called clean`, () => {
		const { trace } = parseTranscript(whole.join("\n"));
		assert.equal(linesSkipped(trace), 0);
		assert.equal(readWhole(trace), true);
		assert.equal(scope(trace), "");
		assert.equal(noFindings(trace), "No findings — this run looks clean.");
	});

	for (const [kind, row] of rows) {
		test(`one skipped ${tool} line (${kind}) takes away the word clean`, () => {
			const { trace } = parseTranscript([...whole, row].join("\n"));
			assert.equal(linesSkipped(trace), 1);
			assert.equal(readWhole(trace), false);
			assert.equal(scope(trace), " in what was read");
			assert.doesNotMatch(noFindings(trace), /looks clean/);
			assert.match(noFindings(trace), /^No findings in what was read\./);
		});
	}
}

test("a report is not called true when part of its session was skipped", () => {
	const marks = (rows: string[]) => {
		const text = rows.join("\n");
		return judgeSession(parseTranscript(text).trace, text).results.map((r) => [r.mark, r.reason]);
	};
	assert.deepEqual(marks(claude), [["true", "passed"]]);
	assert.deepEqual(marks([...claude, line({ type: "brand-new-kind", sessionId: "s" })]), [["unclear", "unread"]]);
});

test("result parts that real sessions hold are read, not counted as skipped", () => {
	const claudeParts = ["text", "image", "document", "tool_reference"].map((type) => ({ type, text: "t" }));
	const result = line({ type: "user", sessionId: "s", uuid: "p", timestamp: at, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: claudeParts }] } });
	assert.equal(linesSkipped(parseTranscript([...claude, result].join("\n")).trace), 0);
	const output = line({ timestamp: at, type: "response_item", payload: { type: "function_call_output", call_id: "f1", output: [{ type: "input_text", text: "t" }, { type: "input_image" }] } });
	assert.equal(linesSkipped(parseTranscript([...codex, output].join("\n")).trace), 0);
});

// A skipped line may be the later success that answers an earlier failure.
test("a report is not called untrue over a skipped line either, and the app still says what it saw", () => {
	const call = (n: number, content: string, isError: boolean) => [
		line({ type: "assistant", sessionId: "s", uuid: `c${n}`, timestamp: at, message: { id: `m${n}`, content: [{ type: "tool_use", id: `t${n}`, name: "Bash", input: { command: "node --test" } }] } }),
		line({ type: "user", sessionId: "s", uuid: `r${n}`, timestamp: at, message: { role: "user", content: [{ type: "tool_result", tool_use_id: `t${n}`, content, is_error: isError }] } }),
	];
	const failedOnly = [claude[0]!, ...call(1, "ℹ pass 1\nℹ fail 1\n", true), claude[3]!].join("\n");
	const withSkipped = `${failedOnly}\n${line({ type: "brand-new-kind", sessionId: "s" })}`;
	const judged = (text: string) => judgeSession(parseTranscript(text).trace, text).results.map((r) => [r.mark, r.reason]);
	assert.deepEqual(judged(failedOnly), [["untrue", "failed"]]);
	assert.deepEqual(judged(withSkipped), [["unclear", "unread"]]);

	const [finding] = claimFindings(parseTranscript(withSkipped).trace, withSkipped);
	assert.equal(finding?.severity, "info");
	assert.match(finding!.title, /^In what was read, the session does not bear out the report/);
	assert.ok(finding!.step_ids.length > 0, "the failed run stays cited");
});

test("a run with skipped lines is not accused of having made no tool call", () => {
	const quiet = [codex[0]!, codex.at(-1)!, line({ timestamp: at, type: "event_msg", payload: { type: "task_complete" } })];
	const stalls = (rows: string[]) => detect(parseTranscript(rows.join("\n")).trace).filter((f) => f.kind === "silent_stall").length;
	assert.equal(stalls(quiet), 1);
	assert.equal(stalls([...quiet, line({ timestamp: at, type: "response_item", payload: { type: "new_call" } })]), 0);
	assert.equal(stalls([...quiet, "{cut"]), 0);
});

test("only one place in the code can call a run clean", () => {
	const roots = [new URL("../", import.meta.url), new URL("../../scripts/", import.meta.url)];
	const sayers = roots.flatMap((root) =>
		(readdirSync(root, { recursive: true }) as string[])
			.filter((name) => /\.tsx?$/.test(name) && !/(?:\.test\.ts|test-ui\.tsx)$/.test(name))
			.filter((name) => /looks clean|clean run/.test(readFileSync(new URL(name, root), "utf8")))
			.map((name) => name.split("/").at(-1)),
	);
	assert.deepEqual(sayers, ["integrity.ts"]);
});
