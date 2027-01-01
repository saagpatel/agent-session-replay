import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { judgeSession } from "./claims/judge.ts";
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
	line({ timestamp: at, type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Done." }] } }),
];

/** One line of each kind that a parser can pass by without reading it. */
const SKIPPED: Record<string, Array<[kind: string, row: string]>> = {
	claude: [
		["unparsed", "{cut"],
		["unknown kind", line({ type: "brand-new-kind", sessionId: "s" })],
		["unknown block", line({ type: "assistant", sessionId: "s", uuid: "x", timestamp: at, message: { id: "mx", content: [{ type: "brand_new_block" }] } })],
		["result with no call", line({ type: "user", sessionId: "s", uuid: "y", timestamp: at, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "gone", content: "boom", is_error: true }] } })],
	],
	codex: [
		["unparsed", "{cut"],
		["unknown kind", line({ timestamp: at, type: "brand_new_kind", payload: {} })],
		["unknown item", line({ timestamp: at, type: "response_item", payload: { type: "new_call" } })],
		["unknown event", line({ timestamp: at, type: "event_msg", payload: { type: "new_event" } })],
		["unknown block", line({ timestamp: at, type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "brand_new_block" }] } })],
		["unsupported record", line({ timestamp: at, type: "event_msg", payload: { type: "item_completed", item: { exit_code: 1 } } })],
		["result with no call", line({ timestamp: at, type: "response_item", payload: { type: "function_call_output", call_id: "gone", output: "Process exited with code 1\nOutput:\nboom" } })],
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
