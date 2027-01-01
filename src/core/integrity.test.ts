import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { endingTold, linesSkipped, noFindings, readWhole, scope } from "./integrity.ts";
import { parseTranscript } from "./parse.ts";

const at = "2027-01-01T00:00:00Z";
const line = (value: unknown) => JSON.stringify(value);

/** One Claude Code line with everything a real one carries, so that a row below has one fault only. */
const said = (uuid: string, content: unknown, extra: object = {}) => line({
	type: "assistant", sessionId: "s", uuid, parentUuid: null, isSidechain: false, timestamp: at,
	message: { role: "assistant", id: `m-${uuid}`, model: "made-up", content, stop_reason: "tool_use",
		usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, ...extra },
});
const got = (uuid: string, content: unknown) => line({
	type: "user", sessionId: "s", uuid, parentUuid: null, isSidechain: false, cwd: "/work", timestamp: at,
	message: { role: "user", content }, ...(Array.isArray(content) ? { toolUseResult: { interrupted: false, stdout: "", stderr: "" } } : {}),
});
const result = (id: string, content: unknown) => ({ type: "tool_result", tool_use_id: id, content });

const claude = [
	got("u0", "go"),
	said("u1", [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "node --test" } }]),
	got("u2", [result("t1", "ℹ pass 2\nℹ fail 0\n")]),
	said("u3", [{ type: "text", text: "All tests pass." }], { stop_reason: "end_turn" }),
];
const row = (type: string, payload: object) => line({ timestamp: at, type, payload });
const answered = (output: unknown, call = "f1") => row("response_item", { type: "function_call_output", call_id: call, output });
const codex = [
	row("session_meta", { id: "s", cwd: "/work" }),
	row("response_item", { type: "web_search_call", call_id: "c1", status: "completed", action: { query: "made up" } }),
	row("response_item", { type: "function_call", call_id: "f1", name: "exec_command", arguments: "{\"cmd\":\"true\"}" }),
	answered("Process exited with code 0\nOutput:\n"),
	row("response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text: "Done." }] }),
];

/** One line of each kind that a parser can pass by without reading it. */
const SKIPPED: Record<string, Array<[kind: string, row: string]>> = {
	claude: [
		["unparsed", "{cut"],
		["unknown kind", line({ type: "brand-new-kind", sessionId: "s" })],
		["unknown block", said("x", [{ type: "brand_new_block" }])],
		["result with no call", got("y", [result("gone", "boom")])],
		["result that is no text and no list", got("o", [result("t1", { type: "brand_new_part", exit_code: 1 })])],
		["message that is no text and no list", said("o2", { type: "brand_new_block" })],
		["text part whose text is no string", got("t", [result("t1", [{ type: "text", text: { summary: "fail 1" } }])])],
		["text part with no text", got("t2", [result("t1", [{ type: "text", text: "ℹ pass 1" }, { type: "text", data: "ℹ fail 1" }])])],
		["text part whose text is null", got("t3", [result("t1", [{ type: "text", text: null }])])],
		["message that is not an object", line({ type: "user", sessionId: "s", uuid: "m", timestamp: at, message: [result("gone", "boom")] })],
		["unknown result part", got("z", [result("t1", [{ type: "brand_new_part" }])])],
		["result in the model's line", said("p1", [{ ...result("gone", "boom"), is_error: true }])],
		["record of a result with no result block", got("r0", [{ type: "text", text: "made up" }])],
		["reply that reports an API error", line({ ...JSON.parse(said("e1", [{ type: "text", text: "API Error: 500" }])), isApiErrorMessage: true })],
		["reply with an error status", line({ ...JSON.parse(said("e2", [{ type: "text", text: "made up" }])), apiErrorStatus: 500 })],
		["reply cut off", said("e3", [{ type: "text", text: "made up" }], { stop_reason: "max_tokens" })],
		["hook that blocked", line({ type: "attachment", uuid: "h", timestamp: at, attachment: { type: "hook_blocking_error" } })],
		["system line that warns", line({ type: "system", uuid: "w1", parentUuid: null, isSidechain: false, timestamp: at, subtype: "away_summary", level: "warning" })],
		["call in the user's line", got("p2", [{ type: "tool_use", id: "t9", name: "Bash", input: {} }])],
		// Two reasons to skip one line still make one skipped line.
		["unknown block beside a result with no call", got("w", [{ type: "brand_new_block" }, result("gone", "boom")])],
	],
	codex: [
		["unparsed", "{cut"],
		["unknown kind", row("brand_new_kind", {})],
		["unknown item", row("response_item", { type: "new_call" })],
		["unknown event", row("event_msg", { type: "new_event" })],
		["unknown block", row("response_item", { type: "message", role: "assistant", content: [{ type: "brand_new_block" }] })],
		["unsupported record", row("event_msg", { type: "item_completed", item: { exit_code: 1 } })],
		["result with no call", answered("Process exited with code 1\nOutput:\nboom", "gone")],
		["output that is no text and no list", answered({ type: "brand_new_part", exit_code: 1 })],
		["message that is no text and no list", row("response_item", { type: "message", role: "assistant", content: { type: "brand_new_block" } })],
		["text part whose text is no string", answered([{ type: "input_text", text: { chunk_id: "c", exit_code: 1 } }])],
		["text part with no text", answered([{ type: "input_text", text: "ℹ pass 1" }, { type: "input_text", data: "ℹ fail 1" }])],
		["result cut in the middle", answered([{ type: "input_text", text: "{\"chunk_id\":\"c\",\"exit_code\":1" }])],
		["shell call that failed", row("response_item", { type: "local_shell_call", call_id: "l9", status: "failed", action: {} })],
		["command result written as plain text", answered(JSON.stringify({ chunk_id: "c", wall_time_seconds: 1, exit_code: 1, output: "boom" }))],
		["message that failed", row("response_item", { type: "message", role: "assistant", status: "failed", content: [{ type: "output_text", text: "made up" }] })],
		["message left incomplete", row("response_item", { type: "message", role: "assistant", status: "incomplete", content: [{ type: "output_text", text: "made up" }] })],
		["failed shell header inside a part", answered([{ type: "input_text", text: "Process exited with code 1\nOutput:\nboom" }])],
		["usage limit reached", row("event_msg", { type: "token_count", info: null, rate_limits: { rate_limit_reached_type: "primary" } })],
		["run that ended in an error", row("event_msg", { type: "task_complete", last_agent_message: null, error: { message: "made up" } })],
		["unknown result part", answered([{ type: "brand_new_part", exit_code: 1 }])],
		["unknown result part with no call", row("response_item", { type: "custom_tool_call_output", call_id: "gone", output: [{ type: "brand_new_part" }] })],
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

test("result parts that real sessions hold are read, not counted as skipped", () => {
	const source = { type: "base64" };
	const parts = [{ type: "text", text: "t" }, { type: "image", source }, { type: "document", source }, { type: "tool_reference", tool_name: "t" }];
	assert.equal(linesSkipped(parseTranscript([...claude, got("p", [result("t1", parts)])].join("\n")).trace), 0);
	const output = answered([{ type: "input_text", text: "t" }, { type: "input_image", image_url: "made-up" }]);
	assert.equal(linesSkipped(parseTranscript([...codex, output].join("\n")).trace), 0);
});

test("a result that reports its own failure is not read as a success", () => {
	const skipped = (name: string, record: object) => linesSkipped(parseTranscript([
		...claude,
		said("c9", [{ type: "tool_use", id: "t9", name, input: {} }]),
		line({ type: "user", sessionId: "s", uuid: "r9", parentUuid: null, isSidechain: false, timestamp: at,
			message: { role: "user", content: [result("t9", "made up")] }, toolUseResult: record }),
	].join("\n")).trace);
	const helper = { agentId: "a1", status: "completed", totalTokens: 1, totalDurationMs: 1 };
	assert.equal(skipped("Agent", helper), 0);
	for (const more of [{ status: "failed" }, { success: false }]) assert.equal(skipped("Agent", { ...helper, ...more }), 1);
	assert.equal(skipped("Skill", { success: true }), 0);
	for (const record of [{ success: false }, { status: "failed" }, { status: "error" }]) assert.equal(skipped("Skill", record), 1);
});

test("a shell header that says all went well, or one printed further down, costs nothing", () => {
	for (const text of ["Process exited with code 0\nOutput:\nok", "Script completed\nOutput:\nProcess exited with code 1"]) {
		assert.equal(linesSkipped(parseTranscript([...codex, answered([{ type: "input_text", text }])].join("\n")).trace), 0, text);
	}
});

test("an ending is told the same way wherever it is told", () => {
	const whole = parseTranscript(claude.join("\n")).trace;
	assert.deepEqual(endingTold(whole), { value: "completed", sub: "" });
	assert.deepEqual(endingTold(parseTranscript([...claude, "{cut"].join("\n")).trace), { value: "can't tell", sub: "completed in what was read" });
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
