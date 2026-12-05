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
import { hasTestFailures, hasTestPasses } from "../test-signal.ts";
import {
	ATTR,
	type Run,
	type Step,
	type StepStatus,
	type Trace,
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
	if (!(name === "Bash" && input["run_in_background"] === true)) step.status = "ok";
	step.attributes = attrs;
	return step;
}

function recordTestSummary(step: Step, output: string | undefined): void {
	if (output && hasTestFailures(output)) step.attributes[ATTR.TEST_FAILURES] = true;
	else if (output && hasTestPasses(output)) step.attributes[ATTR.TEST_PASSES] = true;
}

// TaskOutput can render a tagged header alongside the structured metadata.
// Match from the start so tags printed by the task are data.
function taskOutputEnvelope(text: string | undefined): Json {
	let rest = text?.trim() ?? "";
	const fields: Json = {};
	const header = /^<(retrieval_status|task_id|task_type|status|exit_code)>([^<]*)<\/\1>/;
	for (let match; (match = header.exec(rest));) {
		const [, key, value] = match;
		if (!key || !value || key in fields) return {};
		if (key === "exit_code" && !/^-?\d+$/.test(value)) return {};
		fields[key] = key === "exit_code" ? Number(value) : value;
		rest = rest.slice(match[0].length).trimStart();
	}
	if (rest) {
		const body = /^<(output|stdout|stderr)>([\s\S]*?)<\/\1>(?:\s*<stderr>([\s\S]*)<\/stderr>)?$/.exec(rest);
		if (!body) return {};
		fields["output"] = [body[2], body[3]].filter(Boolean).join("\n");
	}
	return fields;
}

interface BackgroundReceipt {
	subagentId: Step["subagent_id"];
	status: StepStatus;
	code?: number;
	output?: string;
	endedAt?: string;
}

interface BackgroundTasks {
	launches: Map<string, Step | null>;
	receipts: Map<string, BackgroundReceipt[]>;
}

function terminalStatus(status: unknown, code: unknown): StepStatus | undefined {
	if (status === "failed" || status === "error") return "error";
	if (status === "killed" || status === "stopped" || status === "interrupted") return "interrupted";
	if (status === "completed" || status === "success" || (status == null && code != null))
		return code != null && code !== 0 ? "error" : "ok";
	return undefined;
}

function collectBackgroundReceipt(
	receipts: BackgroundTasks["receipts"], poll: Step, result: Json, output: string | undefined, endedAt: string | undefined,
): void {
	const args = asObj(poll.attributes[ATTR.TOOL_ARGS]);
	if (result["retrieval_status"] && result["retrieval_status"] !== "success") return;
	const task = result["task"] !== undefined ? asObj(result["task"]) : result;
	const envelope = taskOutputEnvelope(output);
	if (envelope["retrieval_status"] && envelope["retrieval_status"] !== "success") return;
	const ids = [args["task_id"], args["bash_id"], task["task_id"], task["bash_id"], task["taskId"],
		task["shellId"], task["backgroundTaskId"], task["id"], envelope["task_id"]].filter(id => id !== undefined);
	const id = str(ids[0]);
	if (!id || !ids.every(value => value === id)) return;
	let status: StepStatus | undefined;
	let code: number | undefined;
	for (const source of [task, envelope]) {
		const exit = source["exitCode"] ?? source["exit_code"];
		if (source["status"] == null && exit == null) continue;
		const terminal = terminalStatus(source["status"], exit);
		if (!terminal || (status && terminal !== status)) return;
		if (exit != null) {
			if (typeof exit !== "number" || !Number.isInteger(exit) || (code !== undefined && exit !== code)) return;
			code = exit;
		}
		status = terminal;
	}
	if (!status) return;
	const logSource = task["status"] != null || task["exitCode"] != null || task["exit_code"] != null ? task : envelope;
	const log = str(logSource["output"]) ?? [str(logSource["stdout"]), str(logSource["stderr"])].filter(Boolean).join("\n");
	const matches = receipts.get(id) ?? [];
	matches.push({ subagentId: poll.subagent_id, status, code, output: log || str(envelope["output"]) || output, endedAt });
	receipts.set(id, matches);
}

function settleBackgroundTasks({ launches, receipts }: BackgroundTasks): void {
	for (const [id, launch] of launches) {
		if (!launch || launch.status) continue;
		let latest: BackgroundReceipt | undefined;
		let latestTime = -Infinity;
		for (const receipt of receipts.get(id) ?? []) {
			if (receipt.subagentId !== launch.subagent_id) continue;
			const parsed = Date.parse(receipt.endedAt ?? "");
			const time = Number.isNaN(parsed) ? -Infinity : parsed;
			if (time < latestTime) continue;
			latest = receipt;
			latestTime = time;
		}
		if (!latest) continue;
		launch.status = latest.status;
		launch.ended_at = latest.endedAt ?? null;
		launch.attributes[ATTR.CLAUDE_TASK_RESULT] = { task_id: id, ...(latest.code !== undefined ? { exit_code: latest.code } : {}) };
		recordTestSummary(launch, latest.output);
	}
}

function mergeResult(
	toolSteps: Map<string, Step>,
	backgroundTasks: BackgroundTasks,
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
	const name = step.attributes[ATTR.TOOL_NAME];
	const text = resultText(block["content"]);
	const structuredId = soleResult ? str(result["backgroundTaskId"]) : undefined;
	const launchText = text ?? (soleResult ? str(result["stdout"]) : undefined);
	const ackId = name === "Bash"
		? /^Command running in background with ID:\s*(\S+)/.exec(launchText?.trim() ?? "")?.[1]?.replace(/\.$/, "")
		: undefined;
	// A Bash call starts without status when explicitly backgrounded, or loses
	// its provisional status when the first result identifies a background task.
	const background = name === "Bash" && (
		structuredId || ackId || step.status === undefined || asObj(step.attributes[ATTR.TOOL_ARGS])["run_in_background"] === true
	);
	const interrupted = soleResult && result["interrupted"];
	if (background && !block["is_error"] && !interrupted) {
		if (step.status === "error" || step.status === "interrupted") return;
		delete step.status;
		delete step.ended_at;
		const id = structuredId ?? ackId;
		if (id && (!ackId || ackId === id)) {
			// An ID claimed by two launches does not identify either one.
			const existing = backgroundTasks.launches.get(id);
			backgroundTasks.launches.set(id, existing === undefined || existing === step ? step : null);
		}
		return;
	}
	if ((name === "TaskOutput" || name === "BashOutput") && !block["is_error"] && !interrupted) {
		collectBackgroundReceipt(backgroundTasks.receipts, step, soleResult ? result : {}, text, str(ev["timestamp"]));
	}
	let status: StepStatus = "ok";
	if (result["interrupted"] && !(background && block["is_error"])) status = "interrupted";
	else if (block["is_error"] || (
		soleResult && step.attributes[ATTR.TOOL_RESULT_KIND] === "bash" &&
		Number.isInteger(result["exitCode"]) && result["exitCode"] !== 0
	)) status = "error";
	step.status = status;
	step.ended_at = str(ev["timestamp"]) ?? step.ended_at ?? null;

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
	const output = text ?? str(result["stdout"]);
	const successful =
		step.status === "ok" &&
		(typeof result["exitCode"] !== "number" || result["exitCode"] === 0);
	const commitMatch =
		successful && step.attributes[ATTR.TOOL_RESULT_KIND] === "bash" && isCommitCommand(asObj(step.attributes[ATTR.TOOL_ARGS]), str(step.attributes[ATTR.TOOL_NAME]) ?? "")
			? output && commitHeader(output)
			: null;
	if (commitMatch && !step.attributes[ATTR.GIT_COMMIT])
		step.attributes[ATTR.GIT_COMMIT] = commitMatch;
	recordTestSummary(step, output);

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

/** Normalize a list of raw Claude Code events (main + merged subagents) into a Trace. */
export function parseClaudeCodeEvents(rawEvents: readonly unknown[]): Trace {
	const events = rawEvents.map(asObj);
	const run = buildRun(events);
	const steps: Step[] = [];
	const toolSteps = new Map<string, Step>();
	let lastTs = run.started_at;
	let lastMode: string | null = null;
	let modeSeq = 0;

	events.forEach((ev, idx) => {
		const firstStep = steps.length;
		const ts = str(ev["timestamp"]) ?? lastTs;
		if (str(ev["timestamp"])) lastTs = ev["timestamp"] as string;
		const subId = ev["isSidechain"] ? (str(ev["agentId"]) ?? null) : null;
		const etype = str(ev["type"]);

		if (etype === "assistant") {
			steps.push(llmStep(ev, subId, ts, idx));
			contentBlocks(ev).forEach((block, j) => {
				if (block["type"] === "tool_use") {
					const blockId = str(block["id"]) ?? `ev${idx}_tu${j}`;
					const step = toolStep(ev, block, subId, ts, blockId);
					steps.push(step);
					if (str(block["id"])) toolSteps.set(block["id"] as string, step);
				}
			});
		} else if (etype === "system") {
			const step = systemStep(ev, subId, ts, idx);
			if (step) steps.push(step);
		} else if (etype === "permission-mode" || etype === "mode") {
			modeSeq += 1;
			const { step, to } = modeStep(ev, etype, lastMode, modeSeq, ts);
			lastMode = to;
			steps.push(step);
		}
		if (str(ev["timestamp"]) === undefined) {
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
	const backgroundTasks: BackgroundTasks = { launches: new Map(), receipts: new Map() };
	// Resolve results only after every tool call is indexed, regardless of input
	// order. Result events are causal evidence, never ordinary user context.
	for (const event of events) {
		const id = str(event["uuid"]);
		const kind = event["type"];
		const results = kind === "user"
			? contentBlocks(event).filter((block) => block["type"] === "tool_result")
			: [];
		for (const block of results) mergeResult(toolSteps, backgroundTasks, block, event, results.length === 1);
		if (!id || stepIds.has(id)) continue;
		if (results.length) {
			if (results.some((block) => !toolSteps.has(str(block["tool_use_id"]) ?? ""))) {
				omittedEventKinds.set(id, "unmatched-tool-result");
			}
		} else if (kind === "user" || kind === "system" || kind === "summary") {
			omittedEventKinds.set(id, kind);
		}
	}
	settleBackgroundTasks(backgroundTasks);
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
