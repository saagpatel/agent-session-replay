/**
 * Where the time went: one strip, six blocks that sum exactly to wall clock.
 *
 *   working             the model was producing its next step
 *   tools               a tool call that cannot have waited for a person
 *   helper agents       a helper agent was running (any time inside one)
 *   waiting on you      from the end of an agent turn to your next prompt, or
 *                       a tool whose job is to ask you (AskUserQuestion, ExitPlanMode)
 *   tool or permission  a tool call that may include a permission prompt
 *   unexplained         time no event in the file accounts for
 *
 * "Tool or permission" rule. A permission prompt sits inside a tool call's own
 * time and the file cannot separate the two. A tool call is shown as "tool or
 * permission" when the permission mode in force at its start could have asked a
 * person to approve it, or when the file does not say which mode was in force.
 * It is shown as "tools" only when the mode never asks (bypassPermissions,
 * plan, dontAsk, Codex approval policy "never"), or the tool never asks in any
 * mode, or the mode is acceptEdits and the tool is a file edit. There is no
 * duration cutoff: nothing in the file tells a short prompt from a short run,
 * so nothing is guessed. Inside a helper agent the time stays "helper agents".
 *
 * Waiting on you needs an agent turn to have ended since the last human prompt: the
 * start of a file, or two prompts in a row, is not waiting. A tool still running when
 * a prompt arrives keeps its own time. Quiet time before a message nobody typed (a
 * background notice, a scheduled wakeup) is not model work and not you: unexplained.
 */
import { ATTR, type Step, type Trace } from "../types.ts";
import { analyze, type Analysis, type PathPart, type Span, type Trace as WaitTrace } from "./critical-path.ts";
import { toWaitTrace } from "./export.ts";

export const BLOCKS = ["working", "tools", "helpers", "waiting_you", "tool_or_permission", "unexplained"] as const;
export type BlockKind = typeof BLOCKS[number];
export const BLOCK_LABELS: Record<BlockKind, string> = {
	working: "working", tools: "tools", helpers: "helper agents", waiting_you: "waiting on you",
	tool_or_permission: "tool or permission", unexplained: "unexplained",
};

export interface StripBlock { kind: BlockKind; label: string; ms: number; share: number; text: string }
export interface TimeStrip {
	measurable: boolean;
	wallMs: number;
	blocks: StripBlock[];
	longest: StripBlock | null;
	sentence: string;
	/** One plain sentence for screen readers: every block with its time. */
	textAlternative: string;
	/** What a reader of the strip should know, in plain words. */
	caveats: string[];
	/** Technical remarks with step ids, for the command line. */
	notes: string[];
}

/** Tools that ask the person by design, so their time is waiting on you. */
const ASKS_PERSON = new Set(["AskUserQuestion", "ExitPlanMode"]);
/** Tools with no file, shell, network or account effect: no mode ever asks about them. */
const NEVER_ASKS = new Set(["ToolSearch", "TodoWrite", "ScheduleWakeup", "TaskStop", "ListAgents", "ReadNotifications", "MarkChapter", "SendMessage"]);
/** Modes (Claude Code) and approval policies (Codex) under which no tool call asks. */
const NEVER_PROMPT_MODES = new Set(["bypassPermissions", "plan", "dontAsk", "never"]);
const FILE_EDITS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

/** Plain duration: 850 ms, 12 s, 41 min, 1 h 12 min. */
export function fmtSpan(ms: number): string {
	if (ms < 1_000) return `${Math.round(ms)} ms`;
	if (ms < 59_500) { const s = ms / 1_000; return s < 10 ? `${s.toFixed(1)} s` : `${Math.round(s)} s`; }
	const minutes = Math.round(ms / 60_000);
	return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** How many of the sorted times lie before `at`, by halving, so long sessions stay fast. */
function countBefore(times: readonly number[], at: number): number {
	let low = 0, high = times.length;
	while (low < high) {
		const middle = (low + high) >> 1;
		if (times[middle]! < at) low = middle + 1; else high = middle;
	}
	return low;
}
const lastBefore = (times: readonly number[], at: number): number | undefined => times[countBefore(times, at) - 1];

function permissionMode(trace: Trace, atMs: number): string | undefined {
	const marks = trace.permission_marks ?? [];
	let low = 0, high = marks.length;
	while (low < high) {
		const middle = (low + high) >> 1;
		if (Date.parse(marks[middle]!.at) <= atMs) low = middle + 1; else high = middle;
	}
	return marks[low - 1]?.mode;
}

/** True when this tool call's time may include a permission prompt (see the rule above). */
export function mayHavePrompted(trace: Trace, step: Step): boolean {
	const name = typeof step.attributes[ATTR.TOOL_NAME] === "string" ? step.attributes[ATTR.TOOL_NAME] as string : "";
	if (NEVER_ASKS.has(name)) return false;
	const mode = permissionMode(trace, Date.parse(step.started_at));
	if (mode !== undefined && NEVER_PROMPT_MODES.has(mode)) return false;
	if (mode === "acceptEdits" && FILE_EDITS.has(name)) return false;
	return true;
}

function unmeasurable(reason: string, notes: string[] = []): TimeStrip {
	return { measurable: false, wallMs: 0, blocks: [], longest: null, sentence: reason, textAlternative: reason, caveats: [], notes };
}

const NS_PER_MS = 1_000_000n;

/** Run the critical path over a session and return both the strip and the full analysis. */
export function measureSession(trace: Trace): { strip: TimeStrip; analysis: Analysis | null; path: Array<PathPart & { block: BlockKind }> } {
	const none = (reason: string, notes?: string[]) => ({ strip: unmeasurable(reason, notes), analysis: null, path: [] });
	let exported: ReturnType<typeof toWaitTrace>;
	try { exported = toWaitTrace(trace); } catch (error) { return none(`This session's time cannot be measured: ${error instanceof Error ? error.message : String(error)}`); }
	const { waitTrace, earliestMs } = exported;
	const notes = exported.notes.filter((note) => !note.startsWith("No measurable time"));
	if (waitTrace.window_ns[1] <= waitTrace.window_ns[0]) return none("No measurable time in this session.", notes);
	const offset = (ms: number) => BigInt(Math.round(ms - earliestMs)) * NS_PER_MS;
	const stepById = new Map(trace.steps.map((step) => [step.step_id, step]));

	// Tool and helper spans come from the existing export. Model turns are instants there,
	// so working spans are rebuilt below from the gap before each model event.
	const kept = new Map<string, Span>();
	for (const span of waitTrace.spans) {
		if (stepById.get(span.id)?.kind === "llm") continue;
		kept.set(span.id, { ...span, start_ns: BigInt(span.start_ns), end_ns: BigInt(span.end_ns) });
	}
	for (const span of kept.values()) if (span.parent_id !== null && !kept.has(span.parent_id)) span.parent_id = null;
	const spawnedBy = new Map<string, Span>();
	for (const step of trace.steps) {
		const spawned = step.attributes[ATTR.AGENT_SPAWNS];
		const span = kept.get(step.step_id);
		if (step.kind === "agent" && typeof spawned === "string" && span) spawnedBy.set(spawned, span);
	}

	// Moments an agent context did something or received something, oldest first.
	const marks = new Map<string | null, number[]>();
	const addMark = (context: string | null, ms: number) => {
		if (!Number.isFinite(ms)) return;
		const list = marks.get(context) ?? [];
		list.push(ms);
		marks.set(context, list);
	};
	const prompts = (trace.human_prompt_times ?? []).map((at) => Date.parse(at)).filter(Number.isFinite).sort((a, b) => a - b);
	for (const ms of prompts) addMark(null, ms);
	// Injected messages (background task notices, wakeups) start a model turn too; the
	// quiet before one is not model work, so it stays unexplained.
	for (const at of trace.input_times ?? []) addMark(null, Date.parse(at));
	const agentMoments: number[] = [];
	for (const step of trace.steps) {
		const context = step.subagent_id ?? null;
		if (step.kind === "llm") { addMark(context, Date.parse(step.started_at)); agentMoments.push(Date.parse(step.started_at)); }
		else if ((step.kind === "tool_call" || step.kind === "agent") && step.ended_at) { addMark(context, Date.parse(step.ended_at)); agentMoments.push(Date.parse(step.ended_at)); }
	}
	for (const list of marks.values()) list.sort((a, b) => a - b);

	const spans: Span[] = [...kept.values()];
	for (const step of trace.steps) {
		if (step.kind !== "llm") continue;
		const at = Date.parse(step.started_at);
		const context = step.subagent_id ?? null;
		let before = lastBefore(marks.get(context) ?? [], at);
		const agent = context === null ? undefined : spawnedBy.get(context);
		if (before === undefined && agent) before = Number(agent.start_ns / NS_PER_MS) + earliestMs;
		if (before === undefined || !(before < at)) continue;
		let start = offset(before);
		const end = offset(at);
		let parent: string | null = null;
		// Inside its helper's span when it fits there; a helper that outlived its own
		// span (a background agent) stays at top level, as in the export.
		if (agent && end >= agent.start_ns && end <= agent.end_ns) { parent = agent.id; if (start < agent.start_ns) start = agent.start_ns; }
		if (start >= end) continue;
		spans.push({ id: `work:${step.step_id}`, parent_id: parent, name: "working", category: "execution", start_ns: start, end_ns: end });
	}

	// Waiting on you: after the last agent moment before each prompt, until the prompt.
	// Declared gaps only label time no span owns, so a still-running tool keeps its time.
	agentMoments.sort((a, b) => a - b);
	const declared_gaps: WaitTrace["declared_gaps"] = [];
	let previousPrompt = -Infinity;
	prompts.forEach((prompt, index) => {
		// Needs an agent turn to have ended since the last prompt: the start of a file, or
		// two prompts in a row with the agent silent between them, is not waiting on you.
		const lastAgent = lastBefore(agentMoments, prompt);
		const from = lastAgent === undefined || lastAgent <= previousPrompt ? undefined : lastAgent;
		previousPrompt = Math.max(previousPrompt, prompt);
		if (from !== undefined) declared_gaps.push({ id: `wait-${index}`, start_ns: offset(from), end_ns: offset(prompt), reason: "waiting on you" });
	});

	let analysis: Analysis;
	try {
		analysis = analyze({ origin: waitTrace.origin, trace_id: waitTrace.trace_id, window_ns: [BigInt(waitTrace.window_ns[0]), BigInt(waitTrace.window_ns[1])], spans, declared_gaps, notes: [] });
	} catch (error) { return none(`This session's time cannot be measured: ${error instanceof Error ? error.message : String(error)}`, notes); }

	const spanById = new Map(spans.map((span) => [span.id, span]));
	const totals = Object.fromEntries(BLOCKS.map((kind) => [kind, 0n])) as Record<BlockKind, bigint>;
	const unknownMode = new Set<string>();
	const path = analysis.critical_path.map((part) => {
		let block: BlockKind;
		const span = part.span_id === null ? undefined : spanById.get(part.span_id);
		const step = span ? stepById.get(span.id) : undefined;
		if (!span) block = part.reason?.startsWith("declared:") ? "waiting_you" : "unexplained";
		else if (span.id.startsWith("work:")) {
			block = stepById.get(span.id.slice(5))?.subagent_id ? "helpers" : "working";
		} else if (!step) block = "unexplained";
		else if (step.kind === "agent" || step.subagent_id) block = "helpers";
		else if (step.kind === "tool_call") {
			const name = String(step.attributes[ATTR.TOOL_NAME] ?? "");
			if (ASKS_PERSON.has(name)) block = "waiting_you";
			else if (mayHavePrompted(trace, step)) { block = "tool_or_permission"; if (permissionMode(trace, Date.parse(step.started_at)) === undefined) unknownMode.add(step.step_id); }
			else block = "tools";
		} else block = "tools";
		totals[block] += part.end_ns - part.start_ns;
		return { ...part, block };
	});
	const wallMs = Number((analysis.wall_clock_ns) / NS_PER_MS);
	const blocks: StripBlock[] = BLOCKS.map((kind) => {
		const ms = Number(totals[kind] / NS_PER_MS);
		return { kind, label: BLOCK_LABELS[kind], ms, share: ms / wallMs, text: fmtSpan(ms) };
	});
	if (blocks.reduce((sum, block) => sum + block.ms, 0) !== wallMs) return none("This session's blocks do not add up to its wall clock time.", notes);
	const longest = blocks.reduce((best, block) => (block.ms > best.ms ? block : best));
	const untimed = trace.steps.filter((step) => !Number.isFinite(Date.parse(step.started_at)) || step.attributes[ATTR.CLAUDE_TIMESTAMP_INFERRED]).length;
	const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;
	const caveats = [
		...(unknownMode.size ? [`The file does not say which permission mode applied to ${count(unknownMode.size, "tool call")}, so their time is shown as tool or permission.`] : []),
		...(untimed ? [`${count(untimed, "step")} without a time of ${untimed === 1 ? "its" : "their"} own ${untimed === 1 ? "is" : "are"} left out.`] : []),
	];
	const sentence = `Longest block: ${longest.label}, ${longest.text}`;
	return {
		strip: {
			measurable: true, wallMs, blocks, longest, sentence, caveats, notes,
			textAlternative: `Where the time went, ${fmtSpan(wallMs)} in all. ${blocks.map((b) => `${b.label} ${b.text}, ${(b.share * 100).toFixed(1)} percent`).join("; ")}. ${sentence}.`,
		},
		analysis, path,
	};
}

export function buildTimeStrip(trace: Trace): TimeStrip {
	return measureSession(trace).strip;
}
