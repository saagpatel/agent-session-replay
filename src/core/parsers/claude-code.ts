/**
 * Parse a Claude Code session transcript into a plumbline-compatible Trace.
 *
 * Input is the raw event stream of a `<session>.jsonl` transcript, optionally
 * merged with its subagent sidechains (`<session>/subagents/agent-*.jsonl`).
 * The parser captures the observable execution layer (llm turns, tool calls
 * merged with their results by `tool_use_id`, subagent dispatch, hook/guard
 * verdicts, mode transitions, compaction boundaries) and enriches it with the
 * forensic signals real transcripts carry: guard-trip names, stale-read hints,
 * cache-token usage, and subagent telemetry.
 *
 * Real transcripts vary in shape and occasionally contain partial events, so the
 * parser is defensive throughout: a single malformed event never aborts the run.
 *
 * Logic is adapted from plumbline's `recorders/claude_code.py`; the schema and
 * `tool.result.kind` taxonomy are kept compatible on purpose.
 */

import { commitHeader, isCommitCommand } from "../shell-evidence.ts";
import { parseJsonlWithStats } from "../jsonl.ts";
import { keepCall, ownTime } from "./times.ts";
import { hasTestFailures, hasTestPasses } from "../test-signal.ts";
import {
	ATTR,
	type Run,
	type Step,
	type StepStatus,
	type Trace,
	type TurnEvent,
} from "../types.ts";

const PLUMBLINE_VERSION = "0.1.0";
const HARNESS_NAME = "claude-code";
const EPOCH = "1970-01-01T00:00:00Z";
const SUMMARY_MAX = 600;
const PLAN_MAX = 2000;
const ERROR_MAX = 500;
const REASON_MAX = 300;

/** Final-turn stop_reason -> outcome status; only end_turn is a claimed completion. */
const STOP_REASON_STATUS: Record<string, string> = { end_turn: "completed" };

/** Tool name -> coarse result kind (typed detail lives in tool.arguments). */
const RESULT_KIND: Record<string, string> = {
	Read: "read",
	Write: "write",
	Edit: "edit",
	MultiEdit: "edit",
	Bash: "bash",
	Agent: "agent",
	Glob: "glob",
	Grep: "grep",
};

/** A guard/hook denial surfaces as a tool_result error of this shape. */
const GUARD_RE = /^Blocked \(([^)]+)\):\s*([\s\S]*)$/;

/** Line kinds this parser reads, and the bookkeeping kinds it passes over on purpose. A line of any
 * other kind, or of none, is counted: a new kind must not look like a session with nothing in it. */
const KNOWN_LINES = new Set([
	"assistant", "user", "system", "summary", "permission-mode", "mode",
	"agent-name", "ai-title", "api-request", "api-request-blob", "api-request-route", "api-request-shape",
	"artifact-autoreact-ledger", "artifact-comment-monitor", "atis-latch", "attachment", "bridge-session",
	"call-started", "continued-in", "cost-state", "custom-title", "data-flow-incomplete",
	"data-flow-records", "derived-from", "file-history-delta", "file-history-snapshot", "frame-link",
	"last-prompt", "launched", "pr-link", "progress", "queue-operation", "relocated", "result",
	"session-owner", "started", "tools-used", "worktree-state",
]);

/** Content block types this parser reads or passes over on purpose. A line with any other is counted. */
const KNOWN_BLOCKS = new Set(["text", "thinking", "redacted_thinking", "tool_use", "tool_result", "image", "document"]);
/** The same for the parts inside a tool result. */
const KNOWN_PARTS = new Set(["text", "image", "document", "tool_reference"]);

type Json = Record<string, unknown>;

function asObj(v: unknown): Json {
	return typeof v === "object" && v !== null && !Array.isArray(v)
		? (v as Json)
		: {};
}
function asArr(v: unknown): unknown[] {
	return Array.isArray(v) ? v : [];
}
function str(v: unknown): string | undefined {
	return typeof v === "string" ? v : undefined;
}
function truncate(s: string, n: number): string {
	return s.length > n ? s.slice(0, n) : s;
}

function contentBlocks(ev: Json): Json[] {
	const content = asObj(ev["message"])["content"];
	return Array.isArray(content) ? content.map(asObj) : [];
}

/** Content is read as a string or a list; anything else there holds something this parser passes over. */
const unreadable = (value: unknown): boolean => value != null && typeof value !== "string" && !Array.isArray(value);

/** A text block or part is read as a string. */
const unreadText = (block: Json): boolean => block["type"] === "text" && block["text"] != null && typeof block["text"] !== "string";

function unknownBlock(block: Json): boolean {
	const type = str(block["type"]) ?? "";
	if (!KNOWN_BLOCKS.has(type) || unreadText(block)) return true;
	return type === "tool_result" && (unreadable(block["content"]) ||
		asArr(block["content"]).some((part) => !KNOWN_PARTS.has(str(asObj(part)["type"]) ?? "") || unreadText(asObj(part))));
}

/** A message is an object; anything else there is passed over whole. */
const unreadMessage = (message: unknown): boolean => message != null && (typeof message !== "object" || Array.isArray(message));

/** Joined text of a turn whether message.content is a plain string or block list. */
function contentText(ev: Json): string | undefined {
	const content = asObj(ev["message"])["content"];
	if (typeof content === "string") return content || undefined;
	const parts = (Array.isArray(content) ? content : [])
		.map(asObj)
		.filter((b) => b["type"] === "text" && typeof b["text"] === "string")
		.map((b) => b["text"] as string);
	return parts.length ? parts.join("\n") : undefined;
}

/** Text of a tool_result block, whose `content` is a string or a block list. */
function resultText(content: unknown): string | undefined {
	if (typeof content === "string") return content || undefined;
	const parts = (Array.isArray(content) ? content : [])
		.map(asObj)
		.map((b) => str(b["text"]))
		.filter((t): t is string => Boolean(t));
	return parts.length ? parts.join("\n") : undefined;
}

/** Launch receipts are control messages, not the child agent's output. */
function agentResultKind(block: Json, result: Json): "completed" | "launched" | "unknown" {
	const text = resultText(block["content"])?.trim();
	const status = str(result["status"]);
	if (result["isAsync"] === true || status === "async_launched" || status === "launched" ||
		/^(?:(?:an?|the)\s+)?(?:(?:async(?:hronous)?|background)\s+)?agent\s+(?:(?:has\s+been|was)\s+)?(?:launched|started)\b/i.test(text ?? "")) {
		return "launched";
	}
	if (block["is_error"] || result["interrupted"] ||
		(status !== undefined && status !== "completed") ||
		(result["isAsync"] !== undefined && result["isAsync"] !== false)) return "unknown";
	// A successful, nonempty ordinary Agent response carries synchronous output.
	// Missing output and unrecognized structured states do not prove completion.
	return text ? "completed" : "unknown";
}

function attribution(ev: Json): Step["attribution"] | undefined {
	const pairs: Array<[keyof NonNullable<Step["attribution"]>, string]> = [
		["skill", "attributionSkill"],
		["mcp_server", "attributionMcpServer"],
		["mcp_tool", "attributionMcpTool"],
		["agent", "attributionAgent"],
	];
	const out: Record<string, string> = {};
	for (const [key, src] of pairs) {
		const value = str(ev[src]);
		if (value !== undefined) out[key] = value;
	}
	return Object.keys(out).length ? out : undefined;
}

function baseStep(
	stepId: string,
	kind: Step["kind"],
	ev: Json,
	subId: string | null,
	ts: string,
): Step {
	const step: Step = {
		step_id: stepId,
		parent_step_id: str(ev["parentUuid"]) ?? null,
		subagent_id: subId,
		kind,
		started_at: ts,
		attributes: {},
	};
	const attr = attribution(ev);
	if (attr) step.attribution = attr;
	return step;
}

function llmStep(
	ev: Json,
	subId: string | null,
	ts: string,
	idx: number,
): Step {
	const msg = asObj(ev["message"]);
	const usage = asObj(msg["usage"]);
	const attrs: Json = {};
	if (str(msg["model"])) attrs[ATTR.MODEL] = msg["model"];
	for (const [key, src] of [
		[ATTR.INPUT_TOKENS, "input_tokens"],
		[ATTR.OUTPUT_TOKENS, "output_tokens"],
		[ATTR.CACHE_READ_TOKENS, "cache_read_input_tokens"],
		[ATTR.CACHE_CREATION_TOKENS, "cache_creation_input_tokens"],
	] as const) {
		if (typeof usage[src] === "number") attrs[key] = usage[src];
	}
	if (str(msg["stop_reason"]))
		attrs[ATTR.FINISH_REASONS] = [msg["stop_reason"]];
	if (contentBlocks(ev).some((b) => b["type"] === "thinking"))
		attrs[ATTR.REASONING] = true;
	const step = baseStep(str(ev["uuid"]) ?? `ev${idx}`, "llm", ev, subId, ts);
	step.ended_at = str(ev["timestamp"]) ?? null;
	step.status = "ok";
	step.attributes = attrs;
	return step;
}

function toolStep(
	ev: Json,
	block: Json,
	subId: string | null,
	ts: string,
	blockId: string,
): Step {
	const name = str(block["name"]) ?? "";
	const input = asObj(block["input"]);
	let kind: Step["kind"];
	let attrs: Json;
	if (name === "Agent") {
		kind = "agent";
		attrs = {
			[ATTR.AGENT_TYPE]: str(input["subagent_type"]) ?? "unknown",
			[ATTR.CLAUDE_AGENT_RESULT_KIND]: "unknown",
		};
		if (str(input["name"])) attrs[ATTR.AGENT_NAME] = input["name"];
		if (str(input["model"])) attrs[ATTR.AGENT_MODEL] = input["model"];
	} else {
		kind = "tool_call";
		attrs = {
			[ATTR.TOOL_NAME]: name,
			[ATTR.TOOL_CALL_ID]: blockId,
			[ATTR.TOOL_ARGS]: input,
			[ATTR.TOOL_RESULT_KIND]: RESULT_KIND[name] ?? "other",
		};
	}
	const step = baseStep(blockId, kind, ev, subId, ts);
	step.status = "ok";
	step.attributes = attrs;
	return step;
}

function mergeResult(
	toolSteps: Map<string, Step>,
	block: Json,
	ev: Json,
	soleResult: boolean,
): void {
	const step = toolSteps.get(str(block["tool_use_id"]) ?? "");
	if (!step) return;
	const eventUuid = str(ev["uuid"]);
	if (eventUuid) {
		const uuids = (step.attributes[ATTR.CLAUDE_RESULT_EVENT_UUIDS] ?? []) as string[];
		if (!uuids.includes(eventUuid)) uuids.push(eventUuid);
		step.attributes[ATTR.CLAUDE_RESULT_EVENT_UUIDS] = uuids;
	}
	const result = asObj(ev["toolUseResult"]);
	let status: StepStatus = "ok";
	if (result["interrupted"]) status = "interrupted";
	else if (block["is_error"] || (
		soleResult && step.attributes[ATTR.TOOL_RESULT_KIND] === "bash" &&
		Number.isInteger(result["exitCode"]) && result["exitCode"] !== 0
	)) status = "error";
	step.status = status;
	step.ended_at = ownTime(ev) ?? step.ended_at ?? null;

	if (block["is_error"]) {
		const msg = resultText(block["content"]);
		if (msg) {
			step.attributes[ATTR.TOOL_ERROR] = truncate(msg, ERROR_MAX);
			const m = GUARD_RE.exec(msg.trim());
			if (m) {
				step.attributes[ATTR.GUARD_TRIPPED] = true;
				step.attributes[ATTR.GUARD_NAME] = m[1];
				step.attributes[ATTR.GUARD_REASON] = truncate(
					(m[2] ?? "").trim(),
					REASON_MAX,
				);
			}
		}
	}
	if (result["staleReadFileStateHint"]) step.attributes[ATTR.STALE_READ] = true;
	const output = resultText(block["content"]) ?? str(result["stdout"]);
	const successful =
		step.status === "ok" &&
		(typeof result["exitCode"] !== "number" || result["exitCode"] === 0);
	const commitMatch =
		successful && step.attributes[ATTR.TOOL_RESULT_KIND] === "bash" && isCommitCommand(asObj(step.attributes[ATTR.TOOL_ARGS]), str(step.attributes[ATTR.TOOL_NAME]) ?? "")
			? output && commitHeader(output)
			: null;
	if (commitMatch && !step.attributes[ATTR.GIT_COMMIT])
		step.attributes[ATTR.GIT_COMMIT] = commitMatch;
	if (output && hasTestFailures(output))
		step.attributes[ATTR.TEST_FAILURES] = true;
	else if (output && hasTestPasses(output))
		step.attributes[ATTR.TEST_PASSES] = true;

	if (step.kind === "agent") {
		// A single merged timestamp/kind cannot identify which of multiple result
		// events conveyed completion. Keep those ambiguous references unresolved.
		const uuids = step.attributes[ATTR.CLAUDE_RESULT_EVENT_UUIDS] as string[] | undefined;
		step.attributes[ATTR.CLAUDE_AGENT_RESULT_KIND] = (uuids?.length ?? 0) > 1
			? "unknown" : agentResultKind(block, result);
		if (str(result["agentId"]))
			step.attributes[ATTR.AGENT_SPAWNS] = result["agentId"];
		if (str(result["resolvedModel"]))
			step.attributes[ATTR.AGENT_MODEL] = result["resolvedModel"];
		if (typeof result["totalTokens"] === "number")
			step.attributes[ATTR.AGENT_TOTAL_TOKENS] = result["totalTokens"];
		if (typeof result["totalDurationMs"] === "number")
			step.attributes[ATTR.AGENT_DURATION_MS] = result["totalDurationMs"];
	}
}

function systemStep(
	ev: Json,
	subId: string | null,
	ts: string,
	idx: number,
): Step | null {
	const subtype = str(ev["subtype"]) ?? "";
	if (
		subtype.includes("compact") ||
		ev["isCompactSummary"] ||
		ev["compactMetadata"]
	) {
		const meta = asObj(ev["compactMetadata"]);
		const attrs: Json = {
			[ATTR.COMPACT_REASON]: str(meta["trigger"]) ?? "unknown",
		};
		if (typeof meta["preTokens"] === "number")
			attrs[ATTR.COMPACT_BEFORE] = meta["preTokens"];
		if (typeof meta["postTokens"] === "number")
			attrs[ATTR.COMPACT_AFTER] = meta["postTokens"];
		const step = baseStep(
			str(ev["uuid"]) ?? `sys${idx}`,
			"compaction",
			ev,
			subId,
			ts,
		);
		step.attributes = attrs;
		return step;
	}

	const hookInfos = asArr(ev["hookInfos"]);
	const hookErrors = asArr(ev["hookErrors"]);
	const hasHook =
		hookInfos.length > 0 ||
		ev["preventedContinuation"] != null ||
		hookErrors.length > 0 ||
		subtype.includes("hook");
	if (hasHook) {
		const prevented = Boolean(ev["preventedContinuation"]);
		const verdict = prevented || hookErrors.length > 0 ? "deny" : "allow";
		const attrs: Json = {
			[ATTR.HOOK_EVENT]: subtype || "unknown",
			[ATTR.HOOK_VERDICT]: verdict,
			[ATTR.HOOK_PREVENTED]: prevented,
		};
		const commands = hookInfos
			.map((h) => str(asObj(h)["command"]))
			.filter((c): c is string => Boolean(c));
		if (commands.length) attrs[ATTR.HOOK_COMMANDS] = commands;
		const step = baseStep(
			str(ev["uuid"]) ?? `sys${idx}`,
			"hook",
			ev,
			subId,
			ts,
		);
		step.caused_by = str(ev["toolUseID"]) ?? null;
		step.attributes = attrs;
		return step;
	}
	return null;
}

function modeStep(
	ev: Json,
	etype: string,
	lastMode: string | null,
	seq: number,
	ts: string,
): { step: Step; to: string } {
	const to =
		etype === "permission-mode"
			? (str(ev["permissionMode"]) ?? "unknown")
			: (str(ev["mode"]) ?? "unknown");
	const kind = etype === "permission-mode" ? "permission_mode" : "mode";
	const attrs: Json = { [ATTR.MODE_KIND]: kind, [ATTR.MODE_TO]: to };
	if (lastMode !== null) attrs[ATTR.MODE_FROM] = lastMode;
	const step: Step = {
		step_id: `mode_${seq}`,
		parent_step_id: null,
		subagent_id: null,
		kind: "mode_change",
		started_at: ts,
		attributes: attrs,
	};
	return { step, to };
}

function buildRun(events: Json[]): Run {
	let runId = "unknown";
	let version: string | undefined;
	let entrypoint: string | undefined;
	let cwd: string | undefined;
	let gitBranch: string | undefined;
	let model: string | undefined;
	let planText: string | undefined;
	let outSummary: string | undefined;
	let outStop: string | undefined;
	// Min/max of all event timestamps, not first/last in array order: subagent
	// sidechains are concatenated in arbitrary (size-sorted) order, so the
	// chronologically latest event is often not last in the stream.
	let started: string | undefined;
	let ended: string | undefined;
	let startMs: number | undefined;
	let endMs: number | undefined;

	for (const ev of events) {
		if (runId === "unknown" && str(ev["sessionId"]))
			runId = ev["sessionId"] as string;
		version ??= str(ev["version"]);
		entrypoint ??= str(ev["entrypoint"]);
		cwd ??= str(ev["cwd"]);
		gitBranch ??= str(ev["gitBranch"]);
		const ts = str(ev["timestamp"]);
		if (ts) {
			const t = Date.parse(ts);
			if (!Number.isNaN(t)) {
				if (startMs === undefined || t < startMs) {
					startMs = t;
					started = ts;
				}
				if (endMs === undefined || t > endMs) {
					endMs = t;
					ended = ts;
				}
			}
		}
		if (ev["type"] === "assistant" && !ev["isSidechain"]) {
			const msg = asObj(ev["message"]);
			model ??= str(msg["model"]);
			outSummary = contentText(ev) ?? outSummary;
			outStop = str(msg["stop_reason"]) ?? outStop;
		}
		if (planText === undefined && ev["type"] === "user" && !ev["isSidechain"]) {
			planText = contentText(ev);
		}
	}

	const run: Run = {
		run_id: runId,
		harness: {
			name: HARNESS_NAME,
			version: version ?? null,
			entrypoint: entrypoint ?? null,
		},
		started_at: started ?? EPOCH,
		ended_at: ended ?? null,
		model: model ?? null,
	};
	if (cwd || gitBranch)
		run.workspace = { cwd: cwd ?? null, git_branch: gitBranch ?? null };
	if (planText)
		run.plan = {
			source: "user_prompt",
			statement: truncate(planText, PLAN_MAX),
		};
	if (outStop !== undefined || outSummary !== undefined) {
		run.outcome = {
			status: STOP_REASON_STATUS[outStop ?? ""] ?? "unknown",
			summary: outSummary ? truncate(outSummary, SUMMARY_MAX) : null,
		};
	}
	return run;
}

/** Text that Claude Code injects as a user event but a person did not type. */
const INJECTED_TEXT =
	/^(?:<(?:system-reminder|local-command-\w+|bash-input|bash-stdout|bash-stderr|task-notification|teammate-message|ci-monitor-event|user-prompt-submit-hook|command-stdout)\b|\[Request interrupted)/;
/** Commands that a person ran on this machine, and their output. */
const LOCAL_TEXT = /^<(?:local-command-\w+|bash-input|bash-stdout|bash-stderr)\b/;
/** The note before a local command, in the tag of today or as the plain meta line of older versions. */
const isCaveat = (ev: Json, text: string): boolean =>
	text.startsWith("<local-command-caveat>") || (Boolean(ev["isMeta"]) && text.startsWith("Caveat: The messages below were generated"));
const LEADING_REMINDERS = /^(?:<system-reminder>[\s\S]*?<\/system-reminder>\s*)+/;
/** Final stop reasons: the model stopped and nothing more happens until a person acts. */
const END_REASONS = new Set(["end_turn", "stop_sequence", "max_tokens", "refusal"]);
/** System lines that close a stretch of the machine's own time: hooks, compaction, a failed request, the turn's bookkeeping. */
const MACHINE_LINES = new Set(["stop_hook_summary", "compact_boundary", "api_error", "turn_duration"]);

/** A user event's text. Reminders that Claude Code put before a person's own words are cut off; with no words after them they stay. */
function userText(ev: Json): string | undefined {
	const text = contentText(ev)?.trimStart();
	if (ev["isMeta"] || asObj(ev["origin"])["kind"] !== "human") return text;
	return text?.replace(LEADING_REMINDERS, "") || text;
}

/** A `!` shell line in the newer form: command and output in one line that a person sent, which the model answers.
 * The older form has the output on a line of its own and names no sender. */
const isShellPrompt = (ev: Json, text: string): boolean =>
	asObj(ev["origin"])["kind"] === "human" && /^<bash-input>[\s\S]*?<\/bash-input>\s*<bash-std(?:out|err)>/.test(text);

/** A main-thread user event that carries what a person typed or pasted, or a slash command or newer `!` line
 * they ran. Not: tool results, meta or compact events, those of another producer (`origin.kind`), a reminder with nothing after it, hook and command-output text, sidechain messages. */
export function isHumanPrompt(ev: Json): boolean {
	if (ev["type"] !== "user" || ev["isSidechain"] || ev["isMeta"] || ev["isCompactSummary"]) return false;
	const origin = asObj(ev["origin"])["kind"];
	if (origin !== undefined && origin !== "human") return false;
	const blocks = contentBlocks(ev);
	if (blocks.some((block) => block["type"] === "tool_result")) return false;
	const text = userText(ev);
	if (text === undefined) return blocks.some((block) => block["type"] === "image");
	return !INJECTED_TEXT.test(text) || isShellPrompt(ev, text);
}

/** Main-thread user events that run a local command (/model, /clear): a command whose output follows at once. */
function localCommands(events: Json[]): Set<Json> {
	const local = new Set<Json>();
	let pending: Json | undefined;
	for (const ev of events) {
		if (ev["type"] !== "user" || ev["isSidechain"]) continue;
		const text = userText(ev) ?? "";
		if (text.startsWith("<command-name>")) pending = ev;
		else if (/^<local-command-std(?:out|err)>/.test(text) && pending) { local.add(pending); pending = undefined; }
		else if (!isCaveat(ev, text)) pending = undefined;
	}
	return local;
}

/** What a line is to the conversation, or undefined when it is nothing to it. */
function turnKind(ev: Json, local: boolean): TurnEvent["kind"] | undefined {
	if (ev["type"] === "system") return MACHINE_LINES.has(str(ev["subtype"]) ?? "") ? "machine" : undefined;
	// Claude Code writes placeholders in the model's name, for a failed request or a resumed session.
	if (ev["type"] === "assistant") return ev["isApiErrorMessage"] || asObj(ev["message"])["model"] === "<synthetic>" ? "machine" : "output";
	if (ev["type"] !== "user") return undefined;
	const text = userText(ev) ?? "";
	if (local || (LOCAL_TEXT.test(text) && !isHumanPrompt(ev)) || isCaveat(ev, text)) return undefined;
	if (text.startsWith("[Request interrupted")) return "end";
	if (isHumanPrompt(ev)) return "prompt";
	if (ev["isCompactSummary"]) return "machine";
	if (!/^<(?:system-reminder|user-prompt-submit-hook)\b/.test(text)) return "input";
	return ev["isMeta"] && asObj(ev["origin"])["kind"] === undefined ? undefined : "context";
}

/** A helper's line that does not say which helper. It never belongs to the main thread. */
const UNKNOWN_HELPER = "unknown-helper";

/** Normalize a list of raw Claude Code events (main + merged subagents) into a Trace. */
export function parseClaudeCodeEvents(rawEvents: readonly unknown[]): Trace {
	const events = rawEvents.map(asObj);
	const run = buildRun(events);
	const steps: Step[] = [];
	const toolSteps = new Map<string, Step>();
	let lastTs = run.started_at;
	let lastMode: string | null = null;
	let modeSeq = 0;
	const turns: TurnEvent[] = [];
	const seen = new Set<string>();
	let untimedLines = 0;
	const local = localCommands(events);
	const unknown = new Set(events.filter((ev) => !KNOWN_LINES.has(str(ev["type"]) ?? "") ||
		unreadMessage(ev["message"]) || unreadable(asObj(ev["message"])["content"]) || contentBlocks(ev).some(unknownBlock)));
	let unsupportedRecords = 0;

	events.forEach((ev, idx) => {
		const firstStep = steps.length;
		const own = ownTime(ev);
		const ts = own ?? lastTs;
		lastTs = ts;
		const subId = ev["isSidechain"] ? (str(ev["agentId"]) ?? UNKNOWN_HELPER) : null;
		const etype = str(ev["type"]);
		const thread = subId ? { agent: subId } : {};
		// A mode line often has no time: it applies from its place in the file.
		const mode = etype === "permission-mode" || etype === "user" ? str(ev["permissionMode"]) : undefined;
		const uuid = str(ev["uuid"]), repeated = uuid !== undefined && seen.has(uuid);
		if (uuid && own) seen.add(uuid);
		if (!subId && mode && !repeated) turns.push({ at: ts, kind: "mode", mode });
		// A message arrives as several lines with one id: one response.
		const msg = asObj(ev["message"]), response = str(msg["id"]) ?? uuid ?? `ev${idx}`;
		const kind = repeated ? undefined : turnKind(ev, local.has(ev));
		if (kind && own) turns.push({ at: ts, kind, ...thread, ...(kind === "output" ? { response } : {}), ...(kind === "machine" && typeof ev["retryInMs"] === "number" ? { delay: ev["retryInMs"] } : {}) });
		else if (kind) untimedLines++;
		const speaks = own && kind === "output";

		if (etype === "assistant") {
			steps.push(llmStep(ev, subId, ts, idx));
			contentBlocks(ev).forEach((block, j) => {
				if (block["type"] === "tool_use") {
					const blockId = str(block["id"]) ?? `ev${idx}_tu${j}`;
					const step = toolStep(ev, block, subId, ts, blockId);
					steps.push(step);
					if (str(block["id"])) keepCall(toolSteps, block["id"] as string, step, own !== undefined);
					if (speaks) turns.push({ at: ts, kind: "output", ...thread, response, step: blockId });
				}
			});
			if (speaks && END_REASONS.has(str(msg["stop_reason"]) ?? "")) turns.push({ at: ts, kind: "end", ...thread, response });
		} else if (etype === "system") {
			const step = systemStep(ev, subId, ts, idx);
			if (step) steps.push(step);
		} else if (etype === "permission-mode" || etype === "mode") {
			modeSeq += 1;
			const { step, to } = modeStep(ev, etype, lastMode, modeSeq, ts);
			lastMode = to;
			steps.push(step);
		}
		if (own === undefined) {
			for (let index = firstStep; index < steps.length; index++) {
				steps[index]!.attributes[ATTR.CLAUDE_TIMESTAMP_INFERRED] = true;
			}
		}
	});

	// Stable sort: equal timestamps keep insertion (~event) order.
	steps.sort((a, b) =>
		a.started_at < b.started_at ? -1 : a.started_at > b.started_at ? 1 : 0,
	);
	const stepIds = new Set(steps.map((step) => step.step_id));
	const omittedEventKinds = new Map<string, "user" | "system" | "summary" | "unmatched-tool-result">();
	// Resolve results only after every tool call is indexed, regardless of input
	// order. Result events are causal evidence, never ordinary user context.
	for (const event of events) {
		const id = str(event["uuid"]);
		const kind = event["type"];
		const results = kind === "user"
			? contentBlocks(event).filter((block) => block["type"] === "tool_result")
			: [];
		for (const block of results) mergeResult(toolSteps, block, event, results.length === 1);
		// A result whose call is not in these files has nowhere to go, failed or not.
		// One line is counted once: one with an unknown part is already among the unknown.
		if (!unknown.has(event) && results.some((block) => !toolSteps.has(str(block["tool_use_id"]) ?? ""))) unsupportedRecords++;
		if (!id || stepIds.has(id)) continue;
		if (results.length) {
			if (results.some((block) => !toolSteps.has(str(block["tool_use_id"]) ?? ""))) {
				omittedEventKinds.set(id, "unmatched-tool-result");
			}
		} else if (kind === "user" || kind === "system" || kind === "summary") {
			omittedEventKinds.set(id, kind);
		}
	}
	for (const step of steps) {
		const kind = step.parent_step_id ? omittedEventKinds.get(step.parent_step_id) : undefined;
		if (kind) step.attributes[ATTR.CLAUDE_PARENT_EVENT_KIND] = kind;
	}
	const externalParents = [...new Set(events.flatMap((event) => {
		const id = str(event["uuid"]);
		return id && !stepIds.has(id) ? [id] : [];
	}))];
	return { plumbline_version: PLUMBLINE_VERSION, run, steps,
		...(externalParents.length ? { external_parent_ids: externalParents } : {}),
		...(turns.length ? { turn_events: turns } : {}),
		...(untimedLines ? { untimed_lines: untimedLines } : {}),
		...(unknown.size ? { unknown_lines: unknown.size } : {}),
		...(unsupportedRecords ? { unsupported_records: unsupportedRecords } : {}),
	};
}

/** Parse raw transcript text (main + optional subagent sidechain texts) into a Trace. */
export function parseClaudeCodeTranscript(
	mainText: string,
	subagentTexts: readonly string[] = [],
): Trace {
	const main = parseJsonlWithStats(mainText);
	const events = [...main.records];
	let malformed = main.malformed;
	for (const sub of subagentTexts) {
		const s = parseJsonlWithStats(sub);
		// Not push(...records): a large sidechain would exceed the argument limit.
		for (const record of s.records) events.push(record);
		malformed += s.malformed;
	}
	return { ...parseClaudeCodeEvents(events), malformed_lines: malformed };
}
