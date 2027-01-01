/**
 * Which `item_completed` records only say again what another record of the same file says.
 *
 * Such a record costs nothing to pass over. Every other one is counted as skipped, including kinds
 * that carry something nothing reads yet: a command's exit code, an MCP call, a changed file.
 */

import { byType, every, fields, filled, isObject, list, object, oneOf, passed, text, type Shape } from "./shape.ts";

const SAID = fields({ type: text, text, ...passed("text_elements") });

const ITEM: Shape = byType({
	Reasoning: fields({ type: text, id: filled, ...passed("raw_content summary_text") }),
	// `delivery` and `questions` are not listed: no other record holds them.
	AgentMessage: fields({ type: text, id: filled, content: every(SAID, 1), ...passed("phase memory_citation") }),
	UserMessage: fields({ type: text, id: filled, content: every(SAID, 1), ...passed("client_id") }),
	CollabAgentToolCall: fields({
		type: text, id: filled, status: oneOf("completed"), tool: text,
		sender_thread_id: text, receiver_thread_ids: list, receiver_agents: list, agents_states: object,
	}),
	SubAgentActivity: fields({
		type: text, id: filled, kind: oneOf("started", "interacted", "completed"),
		...passed("agent_path agent_thread_id model reasoning_effort"),
	}),
	ContextCompaction: fields({ type: text, id: filled }),
});

/** The texts of a message's parts as one value, to compare whole. */
const words = (content: unknown): string =>
	JSON.stringify((Array.isArray(content) ? content : []).map((part) => (isObject(part) ? part["text"] : part)));

/** Answers for one file, record by record. Ask in file order: each compaction line covers one item. */
export function repeatedItems(events: readonly Record<string, unknown>[]): (item: unknown) => boolean {
	const reasoning = new Set<unknown>();
	const answers = new Map<unknown, string>();
	const prompts = new Set<string>();
	const calls = new Set<unknown>();
	const outputs = new Set<unknown>();
	let compactions = 0;
	for (const event of events) {
		if (event["type"] === "compacted") compactions++;
		const p = event["payload"];
		if (event["type"] !== "response_item" || !isObject(p)) continue;
		if (p["type"] === "reasoning") reasoning.add(p["id"]);
		if (p["type"] === "function_call" || p["type"] === "custom_tool_call") calls.add(p["call_id"]);
		if (p["type"] === "function_call_output" || p["type"] === "custom_tool_call_output") outputs.add(p["call_id"]);
		if (p["type"] !== "message") continue;
		if (p["role"] === "assistant") answers.set(p["id"], words(p["content"]));
		if (p["role"] === "user") prompts.add(words(p["content"]));
	}
	return (item) => {
		if (!ITEM(item) || !isObject(item)) return false;
		const id = item["id"];
		switch (item["type"]) {
			case "Reasoning":
				return reasoning.has(id);
			case "AgentMessage":
				return answers.get(id) === words(item["content"]);
			case "UserMessage":
				return prompts.has(words(item["content"]));
			case "ContextCompaction":
				return compactions-- > 0;
			default:
				// A call between agents: the call and what came back are both in the file.
				return calls.has(id) && outputs.has(id);
		}
	};
}
