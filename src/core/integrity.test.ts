import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { alignEquivalent } from "./diff/equiv/align.ts";
import { alsoReports, endingTold, everyEditLanded, linesSkipped, noFindings, readWhole, sameWork, scope } from "./integrity.ts";
import { parseTranscript } from "./parse.ts";
import type { Trace } from "./types.ts";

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
		["system line that warns", line({ type: "system", uuid: "w1", parentUuid: null, isSidechain: false, timestamp: at, subtype: "away_summary", level: "warning" })],
		["background task that failed, as a message", got("n1", "<task-notification>\n<status>failed</status>\n</task-notification>")],
		["background task that was killed, queued", line({ type: "attachment", uuid: "n2", timestamp: at, attachment: { type: "queued_command", prompt: "<task-notification>\n<status>killed</status>" } })],
		["background task that failed, not yet delivered", line({ type: "queue-operation", operation: "enqueue", content: "<task-notification>\n<status>failed</status>" })],
		["command that timed out and was stopped", line({ ...JSON.parse(got("n3", [result("t1", "made up")])), toolUseResult: { interrupted: false, stdout: "", stderr: "", timedOutAfterMs: 5 } })],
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
		assert.equal(noFindings(trace), `No failure found in the ${whole.length} records read.`);
	});

	for (const [kind, row] of rows) {
		test(`one skipped ${tool} line (${kind}) takes away the word clean`, () => {
			const { trace } = parseTranscript([...whole, row].join("\n"));
			assert.equal(linesSkipped(trace), 1);
			assert.equal(readWhole(trace), false);
			assert.equal(scope(trace), " in what was read");
			assert.doesNotMatch(noFindings(trace), /No failure found/);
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

/** Each thing that is said rather than counted as skipped: one line holding it, and what the screen adds. */
const attached = (attachment: object) => line({ type: "attachment", uuid: "att", timestamp: at, attachment });
const refused = (more: object, failed = true) => line({
	...JSON.parse(got("r5", [{ ...result("t1", "made up"), is_error: failed }])), ...more,
});
const ran = (more: object) => line({
	...JSON.parse(got("r6", [result("t1", "made up")])), toolUseResult: { interrupted: false, stdout: "", stderr: "", ...more },
});
const SAID: Array<[tool: "claude" | "codex", what: string, row: string, says: string]> = [
	["claude", "servers that did not connect", attached({ type: "deferred_tools_delta", failedMcpServers: ["a", "b", "c"] }), "3 servers not connected"],
	["claude", "a denied call", refused({ toolDenialKind: "permission-rule", permissionDecision: { decision: "reject", source: "made-up" } }), "1 tool call denied or stopped"],
	["claude", "a stopped call", refused({ toolCallEnded: "stopped_during_run" }), "1 tool call denied or stopped"],
	["claude", "a blocking hook", attached({ type: "hook_blocking_error", blockingError: { error: "made up" } }), "1 hook that blocked or failed"],
	["claude", "a hook that exited badly", attached({ type: "async_hook_response", exitCode: 2 }), "1 hook that blocked or failed"],
	["claude", "editor diagnostics", attached({ type: "diagnostics", files: [] }), "1 set of editor diagnostics"],
	["claude", "a usage limit", said("q1", [{ type: "text", text: "made up" }], { stop_reason: "end_turn" }).replace('"isSidechain":false', '"isSidechain":false,"quotaLimits":{"window":"made-up"}'), "1 note on a usage limit"],
	["claude", "a screened result", refused({ toolResultScreened: true }, false), "1 tool result screened"],
	["claude", "a turn that was stopped", got("s1", "[Request interrupted by user]").replace('"cwd":"/work",', '"cwd":"/work","interruptedMessageId":"m1",'), "1 turn aborted"],
	["claude", "a command left running", ran({ backgroundTaskId: "b1", timedOutAfterMs: 5 }), "1 command left running in the background"],
	["claude", "output kept elsewhere", ran({ persistedOutputPath: "made-up", persistedOutputSize: 9 }), "1 command output kept outside the file"],
	["claude", "a nonzero exit read as fine", ran({ returnCodeInterpretation: "No matches found" }), "1 nonzero exit read as no failure"],
	["codex", "a turn that was stopped", row("event_msg", { type: "turn_aborted", reason: "interrupted" }), "1 turn aborted"],
	["codex", "a usage limit", row("event_msg", { type: "token_count", info: null, rate_limits: { rate_limit_reached_type: "primary" } }), "1 note on a usage limit"],
];

for (const [tool, what, extra, says] of SAID) {
	test(`${tool}: ${what} is said beside the verdict, and the run can still be clean`, () => {
		// Before the last line, so that the session still ends as it did.
		const whole = BASE[tool]!;
		const { trace } = parseTranscript([...whole.slice(0, -1), extra, whole.at(-1)!].join("\n"));
		assert.equal(linesSkipped(trace), 0);
		assert.equal(noFindings(trace), `No failure found in the ${whole.length + 1} records read.`);
		assert.equal(alsoReports(trace), `This session also reports: ${says}.`);
	});
}

test("nothing is repeated where there is nothing to say, or for a line that was skipped", () => {
	for (const rows of Object.values(BASE)) assert.equal(alsoReports(parseTranscript(rows.join("\n")).trace), "");
	// A denial on a call that reads as gone well is not understood.
	const odd = parseTranscript([...claude, refused({ toolDenialKind: "user-rejected" }, false)].join("\n")).trace;
	assert.equal(linesSkipped(odd), 1);
	assert.equal(alsoReports(odd), "");
	// A line that is skipped for another reason is not read in part.
	const mixed = parseTranscript([...claude, line({ ...JSON.parse(attached({ type: "diagnostics" })), newKey: 1 })].join("\n")).trace;
	assert.equal(linesSkipped(mixed), 1);
	assert.equal(alsoReports(mixed), "");
	// A later turn may finish: the run reads completed, and the abort is still said.
	const resumed = parseTranscript([...codex, row("event_msg", { type: "turn_aborted" }), row("event_msg", { type: "task_started" }), row("event_msg", { type: "task_complete", last_agent_message: "Done." })].join("\n")).trace;
	assert.equal(resumed.run.outcome?.status, "completed");
	assert.equal(alsoReports(resumed), "This session also reports: 1 turn aborted.");
});

test("a copied line is said once, and another line under the same id is said too", () => {
	const denied = refused({ toolDenialKind: "user-rejected" });
	const hooked = attached({ type: "hook_cancelled" }), seen = attached({ type: "diagnostics" });
	const { trace } = parseTranscript([...claude, denied, denied, hooked, seen].join("\n"));
	assert.equal(alsoReports(trace), "This session also reports: 1 tool call denied or stopped, 1 hook that blocked or failed, 1 set of editor diagnostics.");
});

test("a run whose comparison input has an unknown line is never called the same work", () => {
	const repeat = row("event_msg", { type: "item_completed", item: { type: "UserMessage", id: "um", content: [{ type: "text", text: "go" }] } });
	const asked = row("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "go" }] });
	const whole = [codex[0]!, asked, ...codex.slice(2)];
	const cut = [...whole, repeat, row("response_item", { type: "new_call", name: "write_file" })];
	const [left, right] = [whole, cut].map((rows) => parseTranscript(rows.join("\n")).trace) as [Trace, Trace];
	for (const pair of [[left, right], [right, left]] as const) {
		const alignment = alignEquivalent(...pair);
		assert.equal(alignment.equivalent, false);
		assert.ok(alignment.incompleteReasons.includes("unknown-lines"));
	}
});

test("an edit call that does not say what it changed is not read", () => {
	const edit = (name: string, input: object) => linesSkipped(parseTranscript([...claude, said("e9", [{ type: "tool_use", id: "t9", name, input }])].join("\n")).trace);
	const file_path = "/work/a.ts";
	for (const [name, input] of [["Write", { file_path, content: "x" }], ["Edit", { file_path, old_string: "a", new_string: "b" }], ["MultiEdit", { file_path, edits: [{ old_string: "a", new_string: "b" }] }]] as const) {
		assert.equal(edit(name, input), 0, name);
		for (const key of Object.keys(input)) {
			const { [key]: gone, ...rest } = input as Record<string, unknown>;
			assert.equal(edit(name, rest), 1, `${name} without ${key}`);
			assert.equal(edit(name, { ...rest, [key]: 7 }), 1, `${name} with a mistyped ${key}`);
		}
	}
	assert.equal(edit("MultiEdit", { file_path, edits: [{ old_string: "a" }] }), 1);
});

test("a shell envelope that reports a failing code is not read as ordinary output", () => {
	const envelope = (code: number) => JSON.stringify({ output: "boom", metadata: { exit_code: code, duration_seconds: 1 } });
	const skipped = (output: unknown) => linesSkipped(parseTranscript([...codex, answered(output)].join("\n")).trace);
	for (const output of [envelope(1), [{ type: "input_text", text: envelope(1) }]]) assert.equal(skipped(output), 1);
	assert.equal(skipped(envelope(0)), 0);
	// Output that only quotes such a field stays output.
	assert.equal(skipped(JSON.stringify({ exit_code: 1 })), 0);
	assert.equal(skipped('the log said {"metadata":{"exit_code":1}}'), 0);
});

test("a record that says it did not succeed is never harmless", () => {
	const hook = parseTranscript([...claude, attached({ type: "async_hook_response", exitCode: 0, success: false })].join("\n")).trace;
	assert.equal(alsoReports(hook), "This session also reports: 1 hook that blocked or failed.");
});

test("a timeout is a background run only when it names the task", () => {
	const skipped = (more: object) => linesSkipped(parseTranscript([...claude, ran({ timedOutAfterMs: 5, ...more })].join("\n")).trace);
	assert.equal(skipped({ backgroundTaskId: "b1" }), 0);
	for (const id of [null, "", 7]) assert.equal(skipped({ backgroundTaskId: id }), 1, String(id));
});

test("a result is said once, and not at all when its line is not read", () => {
	const left = ran({ backgroundTaskId: "b1" });
	assert.equal(alsoReports(parseTranscript([...claude, left, left].join("\n")).trace), "This session also reports: 1 command left running in the background.");
	const orphan = parseTranscript([...claude, line({ ...JSON.parse(got("o9", [result("gone", "made up")])), toolResultScreened: true })].join("\n")).trace;
	assert.equal(linesSkipped(orphan), 1);
	assert.equal(alsoReports(orphan), "");
});

test("the sentences that say a run went well say what was looked at", () => {
	const { trace } = parseTranscript(claude.join("\n"));
	assert.equal(noFindings(trace), "No failure found in the 4 records read.");
	assert.equal(everyEditLanded(3), "All 3 edits this viewer could follow inside a project came to the default branch.");
	assert.equal(everyEditLanded(1), "The one edit this viewer could follow inside a project came to the default branch.");
	assert.equal(sameWork(trace, trace), "Same work in what could be read on both sides (4 and 4 records).");
});

test("only one place in the code says a run went well", () => {
	const roots = [new URL("../", import.meta.url), new URL("../../scripts/", import.meta.url)];
	const sayers = roots.flatMap((root) =>
		(readdirSync(root, { recursive: true }) as string[])
			.filter((name) => /\.tsx?$/.test(name) && !/(?:\.test\.ts|test-ui\.tsx)$/.test(name))
			.filter((name) => /looks clean|clean run|No failure found|could follow|Same work in|These runs do the same/.test(readFileSync(new URL(name, root), "utf8")))
			.map((name) => name.split("/").at(-1)),
	);
	assert.deepEqual(sayers, ["integrity.ts"]);
});
