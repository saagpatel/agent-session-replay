/**
 * What each Codex rollout record may hold, and where. See `shape.ts`.
 *
 * The parser reads more leniently than this; a line that does not fit is still read, and counted as
 * skipped, so nothing is called clean over it.
 */

import { byType, either, every, fields, filled, flag, isObject, list, nothing, num, object, oneOf, passed, quiet, says, text, time, unread, type Shape } from "./shape.ts";

const TEXT = fields({ type: text, text });
const IMAGE = fields({ type: text, image_url: text, ...passed("detail") });
const INPUT = byType({ input_text: TEXT, text: TEXT, input_image: IMAGE });
const ANSWER = byType({ output_text: fields({ type: text, text, ...passed("annotations logprobs") }), text: TEXT });
const BETWEEN_AGENTS = byType({ input_text: TEXT, encrypted_content: fields({ type: text, encrypted_content: text }) });

const CHUNK = fields({ chunk_id: text, wall_time_seconds: num, output: text, "exit_code?": num, "session_id?": either(num, text) }, unread);

/** The command result a text holds: the record, `null` for a broken one, `undefined` for other text. */
function resultRecord(printed: string): Record<string, unknown> | null | undefined {
	const body = printed.trim();
	if (!body.startsWith("{") || !(body.includes('"chunk_id"') || body.includes('"wall_time_seconds"'))) return undefined;
	let value: unknown;
	try {
		value = JSON.parse(body);
	} catch {
		return null;
	}
	return isObject(value) && ("chunk_id" in value || "wall_time_seconds" in value) ? value : undefined;
}

const SHELL_FAILED = /Process exited with code [1-9]|Process running with session ID/;

/** A part that prints a command's result has to be the whole result: the parser drops any other. */
const PRINTED: Shape = (value) => {
	if (typeof value !== "string" || failedEnvelope(value)) return false;
	const record = resultRecord(value);
	// A shell header is read only in an output that is one string. In a part, a failed or unfinished one is not.
	if (record === undefined) return !SHELL_FAILED.test((value.split(/\nOutput:/)[0] ?? "").slice(0, 400));
	// It ended with a code, or it is still running under a number. Never both, never neither.
	return record !== null && CHUNK(record) && ("exit_code" in record) !== ("session_id" in record);
};
const PRINTED_PART = fields({ type: text, text: PRINTED });
/** An older shell result: `{"output": …, "metadata": {"exit_code": …}}`. The parser reads no code from it. */
function failedEnvelope(printed: string): boolean {
	if (!printed.trimStart().startsWith("{")) return false;
	try {
		const value: unknown = JSON.parse(printed);
		const metadata = isObject(value) ? value["metadata"] : undefined;
		return isObject(metadata) && "exit_code" in metadata && metadata["exit_code"] !== 0;
	} catch {
		return false;
	}
}

/** The parser looks for results in parts only, so one written as the whole output is not read. */
const PLAIN: Shape = (value) => typeof value === "string" && resultRecord(value) === undefined && !failedEnvelope(value);
const OUTPUT = either(PLAIN, every(byType({ input_text: PRINTED_PART, output_text: PRINTED_PART, text: PRINTED_PART, input_image: IMAGE })));

const ARGUMENTS: Shape = (value) => {
	if (typeof value !== "string") return false;
	try {
		JSON.parse(value);
		return true;
	} catch {
		return false;
	}
};

const EXTRAS = { ...passed("id namespace encrypted_content"), "internal_chat_message_metadata_passthrough?": fields({}, unread) };
const item = (spec: Record<string, Shape>): Shape => fields({ type: text, ...EXTRAS, ...spec });
/** Older and newer files name a call by `call_id`, by `id`, or by both. */
const named = (shape: Shape): Shape => (value) =>
	shape(value) && isObject(value) && (filled(value["call_id"]) || filled(value["id"]));

const SAID = item({ role: oneOf("user", "developer", "system", "assistant"), content: unread, "status?": oneOf("completed"), ...passed("phase") });
const MESSAGE: Shape = (value) => {
	if (!SAID(value) || !isObject(value)) return false;
	const part = value["role"] === "assistant" ? ANSWER : INPUT;
	return either(filled, every(part, 1))(value["content"]);
};

const ITEMS = byType({
	message: MESSAGE,
	agent_message: item({ content: every(BETWEEN_AGENTS, 1), ...passed("author recipient") }),
	reasoning: item({ "content?": nothing, "summary?": list }),
	// A status that is not "completed" is one the parser does not carry to the step.
	function_call: item({ call_id: filled, name: filled, arguments: ARGUMENTS, "status?": oneOf("completed") }),
	function_call_output: item({ call_id: filled, output: OUTPUT, ...passed("name") }),
	custom_tool_call: item({ call_id: filled, name: filled, input: text, status: filled }),
	custom_tool_call_output: item({ call_id: filled, output: OUTPUT, ...passed("name") }),
	// Of a call, the parser carries "incomplete" to the step as a failure; of its output, "failed" too.
	local_shell_call: named(item({ "call_id?": filled, action: object, status: oneOf("completed", "incomplete") })),
	local_shell_call_output: named(item({ "call_id?": filled, output: OUTPUT, status: oneOf("completed", "incomplete", "failed") })),
	web_search_call: item({ status: filled, action: object, ...passed("call_id") }),
	additional_tools: item(passed("role tools")),
	configuration_update: item(passed("reasoning")),
});

const event = (spec: Record<string, Shape>): Shape => fields({ type: text, ...spec });

const EVENTS = byType({
	token_count: event({
		info: either(object, nothing),
		"rate_limits?": either(nothing, fields({ "rate_limit_reached_type?": says("quota"), "spend_control_reached?": says("quota") }, unread)),
	}),
	context_compacted: event({}),
	task_started: event({
		"turn_attribution?": fields({ "parent_turn_id?": either(text, nothing), "turn_trigger?": text }, unread),
		...passed("turn_id root_turn_id started_at model_context_window collaboration_mode_kind"),
	}),
	// An error here would be shown as a run that completed.
	task_complete: event({
		last_agent_message: either(text, nothing),
		"error?": nothing,
		...passed("turn_id root_turn_id started_at completed_at duration_ms time_to_first_token_ms"),
	}),
	// Read as the outcome while it is the last turn; said once a later turn has finished.
	turn_aborted: event({ type: says("aborted"), ...passed("turn_id root_turn_id reason started_at completed_at duration_ms") }),
	user_message: event({ message: text, ...passed("images local_images text_elements kind client_id") }),
	agent_message: event({ message: text, ...passed("phase memory_citation") }),
	agent_reasoning: event({ text }),
	thread_settings_applied: event(passed("thread_id thread_settings")),
	// Described here, and still counted by the parser: nothing reads what is inside.
	item_completed: event({ item: object, ...passed("thread_id turn_id started_at_ms completed_at_ms content_token_count") }),
});

const PAYLOADS: Record<string, Shape> = {
	session_meta: fields({
		id: filled,
		"cwd?": text,
		"cli_version?": text,
		"originator?": text,
		...passed(
			"account_scoped agent_nickname agent_path agent_role base_instructions context_window creator_account_id creator_user_id " +
			"dynamic_tools forked_from_id git history_base history_mode memory_mode model_provider multi_agent_version parent_thread_id " +
			"runtime_workspace_roots session_id source subagent_history_start_ordinal thread_source timestamp",
		),
	}),
	turn_context: fields({
		model: text,
		approval_policy: text,
		sandbox_policy: fields({ type: text }, unread),
		"collaboration_mode?": fields({ mode: text }, unread),
		...passed(
			"active_permission_profile approvals_reviewer comp_hash current_date cwd cyber_access_program disabled_plugin_ids effort " +
			"file_system_sandbox_policy multi_agent_mode multi_agent_version permission_profile personality realtime_active " +
			"root_turn_id summary timezone turn_id workspace_roots",
		),
	}),
	compacted: fields({
		message: text,
		...quiet("guardian_history"),
		...passed(
			"compaction_response_id first_window_id latest_token_usage_record mcp_resource_origins previous_window_id " +
			"replacement_history replacement_history_metadata resume_metadata retained_context window_id window_number",
		),
	}),
	response_item: ITEMS,
	event_msg: EVENTS,
	token_usage_record: fields(passed("model response_id root_turn_id session_id thread_id thread_token_usage turn_id turn_token_usage usage")),
	world_state: fields({ "full?": flag, ...passed("state") }),
	inter_agent_communication_metadata: fields(passed("trigger_turn")),
};

const ENVELOPE = fields({ timestamp: time, type: text, payload: object, "ordinal?": num, "metadata?": fields({}, unread) });

export function fitsCodexLine(line: Record<string, unknown>): boolean {
	const type = line["type"];
	return ENVELOPE(line) && typeof type === "string" && Object.hasOwn(PAYLOADS, type) && PAYLOADS[type]!(line["payload"]);
}
