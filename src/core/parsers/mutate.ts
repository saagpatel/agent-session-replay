/**
 * For tests only: made-up sessions that hold each kind of record, and every small way to damage one
 * line of them.
 */

type Row = Record<string, unknown>;

export interface Change {
	/** Line, what was done, and where: `codex 7 drop payload.status`. */
	name: string;
	/** The field, without line numbers or list positions: `user drop isMeta`. */
	path: string;
	text: string;
}

const at = (second: number) => `2027-01-01T00:00:${String(second).padStart(2, "0")}Z`;

const claude = (second: number, type: string, rest: Row): Row => ({
	type, uuid: `u${second}`, parentUuid: `u${second - 1}`, timestamp: at(second), isSidechain: false, sessionId: "s",
	version: "1", entrypoint: "cli", cwd: "/work", gitBranch: "main", userType: "external", ...rest,
});
const said = (second: number, block: Row, stop: string | null = "tool_use"): Row => claude(second, "assistant", {
	message: {
		role: "assistant", type: "message", id: `m${second}`, model: "made-up-model", content: [block], stop_reason: stop, stop_sequence: null,
		usage: { input_tokens: 3, output_tokens: 4, cache_read_input_tokens: 5, cache_creation_input_tokens: 6, service_tier: "t" },
	},
});
const came = (second: number, id: string, content: unknown, rest: Row, failed?: boolean): Row => claude(second, "user", {
	message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, ...(failed === undefined ? {} : { is_error: failed }) }] },
	...rest,
});
const bash = (second: number, id: string): Row => said(second, { type: "tool_use", id, name: "Bash", input: { command: "node --test" } });
const helper = { isSidechain: true, agentId: "a1" };

const CLAUDE: Row[] = [
	{ type: "permission-mode", permissionMode: "default", sessionId: "s" },
	claude(1, "user", { parentUuid: null, origin: { kind: "human" }, message: { role: "user", content: "Run the tests." } }),
	said(2, { type: "thinking", thinking: "made up", signature: "x" }, null),
	said(3, { type: "text", text: "Running." }),
	bash(4, "t1"),
	claude(5, "user", {
		message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ℹ pass 2\nℹ fail 0", is_error: false }, { type: "text", text: "made up note" }] },
		toolUseResult: { interrupted: false, stdout: "ℹ pass 2", stderr: "", isImage: false },
	}),
	bash(6, "t2"),
	came(7, "t2", "Exit code 1\nboom", { toolUseResult: "Error: Exit code 1" }, true),
	bash(8, "t3"),
	came(9, "t3", [{ type: "text", text: "stopped" }], { toolUseResult: { interrupted: true, stdout: "", stderr: "" } }),
	said(10, { type: "tool_use", id: "t4", name: "Agent", input: { subagent_type: "helper", prompt: "look" } }),
	came(11, "t4", [{ type: "text", text: "Looked." }], {
		toolUseResult: { status: "completed", agentId: "a1", totalTokens: 500_000, totalDurationMs: 5, resolvedModel: "made-up-model", prompt: "look", content: [] },
	}),
	{ ...bash(12, "t5"), ...helper },
	{ ...came(13, "t5", "ok", {}), ...helper },
	claude(14, "system", {
		subtype: "stop_hook_summary", hookInfos: [{ command: "true", durationMs: 1 }], hookErrors: [], preventedContinuation: false,
		hookCount: 1, level: "info", toolUseID: "t5",
	}),
	claude(15, "system", { subtype: "compact_boundary", compactMetadata: { trigger: "auto", preTokens: 10, postTokens: 2 }, content: "Compacted" }),
	claude(16, "system", { subtype: "turn_duration", durationMs: 9, isMeta: false }),
	{ type: "attachment", uuid: "x1", timestamp: at(17), sessionId: "s", attachment: { kind: "made-up" }, isSidechain: false },
	{ type: "file-history-snapshot", messageId: "m1", isSnapshotUpdate: false, snapshot: { files: 0 } },
	{ type: "queue-operation", operation: "enqueue", content: "later", sessionId: "s", timestamp: at(18) },
	said(19, { type: "text", text: "All tests pass." }, "end_turn"),
];

const codex = (second: number, type: string, payload: Row): Row => ({ timestamp: at(second), type, payload });
const item = (second: number, payload: Row) => codex(second, "response_item", payload);
const event = (second: number, payload: Row) => codex(second, "event_msg", payload);
const done = (second: number, held: Row) => event(second, { type: "item_completed", thread_id: "t", turn_id: "n1", completed_at_ms: 1, item: held });
const turn = (second: number, model: string) => codex(second, "turn_context", {
	model, approval_policy: "never", sandbox_policy: { type: "read-only" }, collaboration_mode: { mode: "default" }, cwd: "/work", turn_id: "n1",
});
const chunk = JSON.stringify({ chunk_id: "c1", wall_time_seconds: 1, exit_code: 1, original_token_count: 3, output: "ℹ fail 1" });

const CODEX: Row[] = [
	codex(0, "session_meta", { id: "s", cwd: "/work", cli_version: "1", originator: "made-up", source: "cli" }),
	turn(1, "made-up-model"),
	event(2, { type: "task_started", turn_id: "n1", started_at: 1, turn_attribution: { turn_trigger: "user" } }),
	event(3, { type: "user_message", message: "Run the tests.", images: [] }),
	item(4, { type: "message", role: "user", content: [{ type: "input_text", text: "Run the tests." }] }),
	item(5, { type: "message", role: "developer", content: [{ type: "input_text", text: "Be brief." }] }),
	item(6, { type: "reasoning", id: "r1", summary: [], encrypted_content: "x" }),
	done(6, { type: "Reasoning", id: "r1", raw_content: [], summary_text: [] }),
	done(6, { type: "UserMessage", id: "um1", content: [{ type: "text", text: "Run the tests.", text_elements: [] }] }),
	item(7, { type: "function_call", call_id: "f1", name: "exec_command", arguments: "{\"cmd\":\"node --test\"}", status: "completed" }),
	item(8, { type: "function_call_output", call_id: "f1", output: "Process exited with code 1\nOutput:\nboom" }),
	item(9, { type: "custom_tool_call", call_id: "f2", name: "exec", input: "await tools.exec_command({cmd: \"node --test\"})", status: "completed" }),
	item(10, { type: "custom_tool_call_output", call_id: "f2", output: [{ type: "input_text", text: "Script completed\n" }, { type: "input_text", text: chunk }] }),
	item(11, { type: "local_shell_call", id: "l1", call_id: "f3", status: "completed", action: { type: "exec", command: ["true"] } }),
	item(12, { type: "local_shell_call_output", call_id: "f3", output: "ok", status: "failed" }),
	item(13, { type: "web_search_call", status: "failed", action: { query: "made up" } }),
	item(14, { type: "agent_message", author: "a", recipient: "b", content: [{ type: "encrypted_content", encrypted_content: "x" }] }),
	event(15, { type: "token_count", info: { total_token_usage: { input_tokens: 9, output_tokens: 2 } }, rate_limits: null }),
	codex(16, "compacted", { message: "Compacted" }),
	event(17, { type: "context_compacted" }),
	codex(18, "world_state", { full: true, state: {} }),
	codex(19, "token_usage_record", { response_id: "r1", usage: {} }),
	event(20, { type: "turn_aborted", turn_id: "n1", reason: "made-up" }),
	turn(21, "another-model"),
	event(22, { type: "agent_reasoning", text: "made up" }),
	event(23, { type: "agent_message", message: "All tests pass." }),
	item(24, { type: "message", id: "am1", role: "assistant", content: [{ type: "output_text", text: "All tests pass.", annotations: [] }] }),
	done(24, { type: "AgentMessage", id: "am1", phase: "final", content: [{ type: "Text", text: "All tests pass." }] }),
	item(24, { type: "function_call", call_id: "f4", name: "send_input", arguments: "{}" }),
	item(24, { type: "function_call_output", call_id: "f4", output: "ok" }),
	done(24, {
		type: "CollabAgentToolCall", id: "f4", status: "completed", tool: "send_input", sender_thread_id: "a",
		receiver_thread_ids: ["b"], receiver_agents: [], agents_states: {},
	}),
	done(24, { type: "SubAgentActivity", id: "f4", kind: "interacted", agent_path: "/a", agent_thread_id: "b" }),
	done(24, { type: "ContextCompaction", id: "cc1" }),
	event(25, { type: "task_complete", turn_id: "n1", last_agent_message: "All tests pass.", duration_ms: 1 }),
];

export const SESSIONS: Record<"claude" | "codex", Row[]> = { claude: CLAUDE, codex: CODEX };

/** What the format holds for a tool or a model to read. Only its type is described. */
const OPAQUE = new Set(["input", "action", "info"]);

const isObject = (value: unknown): value is Row => typeof value === "object" && value !== null && !Array.isArray(value);

const otherType = (value: unknown): unknown =>
	typeof value === "string" ? 7 : typeof value === "number" ? "7" : typeof value === "boolean" ? String(value)
		: value === null ? "x" : Array.isArray(value) ? {} : [];

type Edit = { done: string; path: string[]; value: Row | unknown };

/** Every copy of `value` with one thing in it damaged. */
function* damage(value: unknown, path: string[]): Generator<Edit> {
	if (Array.isArray(value)) {
		for (const [index, entry] of value.entries()) {
			const put = (next: unknown) => value.map((old, i) => (i === index ? next : old));
			if (entry !== null) yield { done: "null", path: [...path, "[]"], value: put(null) };
			yield { done: "retype", path: [...path, "[]"], value: put(otherType(entry)) };
			for (const edit of damage(entry, [...path, "[]"])) yield { ...edit, value: put(edit.value) };
		}
		return;
	}
	if (!isObject(value)) return;
	for (const [key, entry] of Object.entries(value)) {
		const here = [...path, key];
		const { [key]: _gone, ...rest } = value;
		yield { done: "drop", path: here, value: rest };
		yield { done: "rename", path: here, value: { ...rest, [`${key}_x`]: entry } };
		if (entry !== null) yield { done: "null", path: here, value: { ...value, [key]: null } };
		yield { done: "retype", path: here, value: { ...value, [key]: otherType(entry) } };
		if (OPAQUE.has(key)) continue;
		// A command's result is a record of its own, written as text.
		if (typeof entry === "string" && entry.startsWith("{") && entry.includes("\"chunk_id\"")) {
			for (const edit of damage(JSON.parse(entry), here)) yield { ...edit, value: { ...value, [key]: JSON.stringify(edit.value) } };
		} else {
			for (const edit of damage(entry, here)) yield { ...edit, value: { ...value, [key]: edit.value } };
		}
	}
}

const body = (row: Row): Row => (isObject(row["payload"]) ? row["payload"] : isObject(row["message"]) ? row["message"] : {});
const kindOf = (row: Row): string =>
	[row["type"], row["subtype"] ?? body(row)["type"] ?? "", body(row)["role"] ?? ""].filter((part) => part !== "" && part !== "message").join("/");

/** Whether a block of this type belongs in this record, so that finding it there proves nothing. */
function belongs(block: string, row: Row): boolean {
	const kind = kindOf(row);
	if (row["payload"] === undefined) {
		const type = row["type"];
		if (block === "text") return type === "user" || type === "assistant";
		return block === "tool_result" ? type === "user" : type === "assistant";
	}
	if (/_output$/.test(kind)) return block === "input_text";
	if (block === "output_text") return kind.endsWith("/assistant");
	if (block === "encrypted_content") return kind.endsWith("agent_message");
	return /\/(?:user|developer|system)$/.test(kind) || kind === "response_item/agent_message";
}

/** Every copy of `rows` with one block taken out of its record and put in a record that has no use for it. */
function* moves(rows: Row[]): Generator<{ done: string; from: number; block: string; rows: Row[] }> {
	for (const [from, source] of rows.entries()) {
		for (const key of ["content", "output"]) {
			const held = body(source)[key];
			if (!Array.isArray(held)) continue;
			for (const [index, block] of held.entries()) {
				const type = String((block as Row)["type"]);
				const holder = source["payload"] === undefined ? "message" : "payload";
				const without = { ...source, [holder]: { ...body(source), [key]: held.filter((_, i) => i !== index) } };
				for (const [to, target] of rows.entries()) {
					if (to === from || belongs(type, target)) continue;
					const into = source["payload"] === undefined ? "message" : "payload";
					const slot = /_output$/.test(kindOf(target)) ? "output" : "content";
					const there = body(target)[slot];
					const list = Array.isArray(there) ? [...there, block] : [block];
					const moved = { ...target, [into]: { ...body(target), [slot]: list } };
					yield { done: `move ${type} to line ${to} (${kindOf(target)})`, from, block: type, rows: rows.map((row, i) => (i === from ? without : i === to ? moved : row)) };
				}
			}
		}
	}
}

export function* changes(rows: Row[]): Generator<Change> {
	const text = (all: unknown[]) => all.map((row) => JSON.stringify(row)).join("\n");
	for (const [index, row] of rows.entries()) {
		for (const edit of damage(row, [])) {
			const path = edit.path.filter((part) => part !== "[]").join(".");
			yield { name: `line ${index} ${edit.done} ${path}`, path: `${kindOf(row)} ${edit.done} ${path}`, text: text(rows.map((old, i) => (i === index ? edit.value : old))) };
		}
	}
	for (const move of moves(rows)) {
		yield { name: `line ${move.from} ${move.done}`, path: `${kindOf(rows[move.from]!)} move ${move.block}`, text: text(move.rows) };
	}
}
