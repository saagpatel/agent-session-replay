import assert from "node:assert/strict";
import { test } from "node:test";

import { detect } from "../detect/engine.ts";
import { linesSkipped } from "../integrity.ts";
import { parseTranscript } from "../parse.ts";
import { ATTR, type Trace } from "../types.ts";
import { changes, SESSIONS } from "./mutate.ts";

const read = (text: string): Trace => parseTranscript(text).trace;
const held = (trace: Trace): string => {
	const { unknown_lines: _a, unsupported_records: _b, malformed_lines: _c, ...rest } = trace;
	// A failed call keeps the printed words; that they are there is what is judged.
	return JSON.stringify(rest, (key, value) => (key === ATTR.TOOL_ERROR ? true : value));
};
/** What the screen judges by. */
const judged = (trace: Trace): string => JSON.stringify([
	detect(trace).map((finding) => [finding.kind, finding.severity]),
	trace.run.outcome?.status ?? null,
	trace.steps.map((step) => [step.kind, step.status ?? null]),
]);

/** Where one damaged field may give another result with nothing counted: the format itself writes the
 * record both ways, or the field is only shown. */
const ALLOWED: ReadonlyArray<[why: string, change: RegExp]> = [
	["the first line of a thread follows nothing", /^claude \S+ null parentUuid$/],
	["a message still being written has no stop reason", /^claude \S+ null message\.stop_reason$/],
	["which model a helper ran is only shown", /^claude \S+ drop toolUseResult\.resolvedModel$/],
	["the size after compaction is only shown", /^claude \S+ (?:drop|rename) compactMetadata\.postTokens$/],
	["run details are only shown", /^codex session_meta drop payload\.(?:cwd|cli_version|originator)$/],
];

for (const [tool, lines] of Object.entries(SESSIONS)) {
	test(`${tool}: the made-up session is read whole`, () => {
		const trace = read(lines.map((line) => JSON.stringify(line)).join("\n"));
		assert.equal(linesSkipped(trace), 0);
		assert.equal(trace.run.outcome?.status, "completed");
		for (const [index, line] of lines.entries()) {
			const rows = tool === "codex" && index > 0 ? [lines[0], line] : [line];
			assert.equal(read(rows.map((row) => JSON.stringify(row)).join("\n")).unknown_lines ?? 0, 0, `line ${index}`);
		}
	});

	test(`${tool}: a damaged line is counted, or changes nothing`, (t) => {
		const whole = read(lines.map((line) => JSON.stringify(line)).join("\n"));
		const tally = { changes: 0, counted: 0, same: 0, allowed: 0 };
		const wrong = new Map<string, string>();
		const used = new Set<string>();
		for (const change of changes(lines)) {
			const trace = read(change.text);
			tally.changes++;
			if (linesSkipped(trace) > 0) tally.counted++;
			else if (held(trace) === held(whole)) tally.same++;
			else {
				const why = ALLOWED.find(([, pattern]) => pattern.test(`${tool} ${change.path}`))?.[0];
				if (why === undefined) wrong.set(change.path, judged(trace) === judged(whole) ? "" : " (judged differently)");
				else {
					tally.allowed++;
					used.add(why);
					// Even these never make a run look better: nothing it was accused of goes, and it ends no better.
					const outcome = trace.run.outcome?.status;
					assert.ok(outcome === "unknown" || judged(trace) === judged(whole), `${change.name}: judged differently`);
				}
			}
		}
		t.diagnostic(`${tool}: ${JSON.stringify(tally)}`);
		assert.deepEqual([...wrong].map(([path, how]) => path + how), []);
		assert.deepEqual([...used].sort(), ALLOWED.filter(([, pattern]) => pattern.source.startsWith(`^${tool} `)).map(([why]) => why).sort(), "no allowance is left over");
	});
}

test("an item is read only when the file shows that it repeats another record", () => {
	const kinds = new Map<string, number>();
	for (const [index, line] of SESSIONS.codex.entries()) {
		const held = (line["payload"] as { type?: string; item?: { type: string } });
		if (held.type === "item_completed") kinds.set(held.item!.type, index);
	}
	assert.deepEqual([...kinds.keys()].sort(), ["AgentMessage", "ContextCompaction", "Reasoning", "SubAgentActivity", "UserMessage"]);
	const skipped = (rows: unknown[]) => linesSkipped(read(rows.map((row) => JSON.stringify(row)).join("\n")));
	for (const [kind, index] of kinds) {
		// Alone with the session's first line, there is nothing for it to repeat.
		assert.equal(skipped([SESSIONS.codex[0], SESSIONS.codex[index]]), 1, kind);
	}
	// A kind that says something nothing else says stays skipped, beside a call of the same id or not.
	const command = { timestamp: "2027-01-01T00:00:59Z", type: "event_msg", payload: { type: "item_completed", item: { type: "CommandExecution", id: "f4", exit_code: 1 } } };
	assert.equal(skipped([...SESSIONS.codex, command]), 1);
	// What the other agents' states say is in no other record, so this one stays skipped beside its call.
	const states = { ...command, payload: { type: "item_completed", item: {
		type: "CollabAgentToolCall", id: "f4", status: "completed", tool: "send_input", sender_thread_id: "a",
		receiver_thread_ids: ["b"], receiver_agents: [], agents_states: { b: "failed" },
	} } };
	assert.equal(skipped([...SESSIONS.codex, states]), 1);
});
