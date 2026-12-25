/**
 * Where the time went: one strip, six blocks that sum exactly to wall clock.
 *
 *   working             the model was producing its next step
 *   tools               a tool call under a mode that does not usually ask
 *   helper agents       a helper agent was running (any time inside one)
 *   waiting on you      from the recorded end of an agent turn to your next prompt, or
 *                       a tool whose job is to ask you (AskUserQuestion, ExitPlanMode, request_user_input)
 *   tool or permission  a tool call that may include a permission prompt
 *   unexplained         time no event in the file accounts for
 *
 * The rule for every choice: never claim more than the file shows. The README states each
 * block's rule in full ("Waiting on you", "Tool or permission", "Limits").
 */
import { ATTR, type Step, type Trace } from "../types.ts";
import { analyze, type Analysis, type PathPart, type Span, type Trace as WaitTrace } from "./critical-path.ts";
import { timedSteps, toWaitTrace } from "./export.ts";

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
const ASKS_PERSON = new Set(["AskUserQuestion", "ExitPlanMode", "request_user_input", "request_user_input_async"]);
/** Tools with no file, shell, network or account effect: no mode ever asks about them. */
const NEVER_ASKS = new Set(["ToolSearch", "TodoWrite", "ScheduleWakeup", "TaskStop", "ListAgents", "ReadNotifications", "MarkChapter", "SendMessage"]);
/** Modes (Claude Code) and approval policies (Codex) that do not usually ask. */
const QUIET_MODES = new Set(["bypassPermissions", "dontAsk", "never"]);
const FILE_EDITS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

/** Plain duration: 850 ms, 12 s, 41 min, 1 h 12 min. */
export function fmtSpan(ms: number): string {
	if (ms <= 0) return "0 s";
	if (ms < 1_000) return `${Math.round(ms)} ms`;
	if (ms < 59_500) { const s = ms / 1_000; return s < 10 ? `${s.toFixed(1)} s` : `${Math.round(s)} s`; }
	const minutes = Math.round(ms / 60_000);
	return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}
/** A share as the legend and the screen reader text both say it. */
export const fmtShare = (share: number): string => (share === 0 ? "0%" : share < 0.001 ? "<0.1%" : `${(share * 100).toFixed(1)}%`);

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
/** Times are whole milliseconds, so "at or before" is "before the next millisecond". */
const lastAtOrBefore = (times: readonly number[], at: number): number | undefined => lastBefore(times, at + 1);

/** The permission mode in force at a moment: a word, null when the file gives none usable, undefined before any mark. */
function modeLookup(trace: Trace): (ms: number) => string | null | undefined {
	const seen = (trace.permission_marks ?? []).flatMap((mark) => { const at = Date.parse(mark.at); return Number.isFinite(at) ? [{ at, mode: mark.mode }] : []; }).sort((a, b) => a.at - b.at);
	const times = seen.map((mark) => mark.at);
	return (ms) => seen[countBefore(times, ms + 1) - 1]?.mode;
}

/** True when this tool call's time may include a permission prompt (see the rule above). */
function mayHavePrompted(mode: string | null | undefined, tool: string): boolean {
	if (NEVER_ASKS.has(tool)) return false;
	if (mode != null && QUIET_MODES.has(mode)) return false;
	return !(mode === "acceptEdits" && FILE_EDITS.has(tool));
}

function unmeasurable(reason: string, notes: string[] = []): TimeStrip {
	return { measurable: false, wallMs: 0, blocks: [], longest: null, sentence: reason, textAlternative: reason, caveats: [], notes };
}

const NS_PER_MS = 1_000_000n;
type Moments = Map<string | null, number[]>;

/** Run the critical path over a session and return both the strip and the full analysis. */
export function measureSession(trace: Trace): { strip: TimeStrip; analysis: Analysis | null; path: Array<PathPart & { block: BlockKind }> } {
	const none = (reason: string, notes?: string[]) => ({ strip: unmeasurable(reason, notes), analysis: null, path: [] });
	const cannot = (error: unknown, notes?: string[]) => none(`This session's time cannot be measured. ${error instanceof Error ? error.message : String(error)}`, notes);
	let exported: ReturnType<typeof toWaitTrace>;
	try { exported = toWaitTrace(trace); } catch (error) { return cannot(error); }
	const { waitTrace, earliestMs } = exported;
	const notes = exported.notes.filter((note) => !note.startsWith("No measurable time"));
	if (waitTrace.window_ns[1] <= waitTrace.window_ns[0]) return none("No measurable time in this session.", notes);
	const offset = (ms: number) => BigInt(Math.round(ms - earliestMs)) * NS_PER_MS;
	const steps = timedSteps(trace);
	const stepById = new Map(steps.map((step) => [step.step_id, step]));

	// Tool and helper spans come from the existing export. Model turns are instants there,
	// so working spans are rebuilt below from the gap before each model output.
	const kept = new Map<string, Span>();
	for (const span of waitTrace.spans) {
		if (stepById.get(span.id)?.kind === "llm") continue;
		kept.set(span.id, { ...span, start_ns: BigInt(span.start_ns), end_ns: BigInt(span.end_ns) });
	}
	for (const span of kept.values()) if (span.parent_id !== null && !kept.has(span.parent_id)) span.parent_id = null;
	const spawnedBy = new Map<string, Span>();
	for (const step of steps) {
		const spawned = step.attributes[ATTR.AGENT_SPAWNS];
		const span = kept.get(step.step_id);
		if (step.kind === "agent" && typeof spawned === "string" && span) spawnedBy.set(spawned, span);
	}

	// Per agent context (null: the main thread): what it did or received (marks), what
	// started its model work (inputs), and where the file says its turn ended.
	const marks: Moments = new Map(), inputs: Moments = new Map(), ends: Moments = new Map();
	const add = (lists: Moments, context: string | null, ms: number) => {
		if (!Number.isFinite(ms)) return;
		const list = lists.get(context);
		if (list) list.push(ms); else lists.set(context, [ms]);
	};
	const prompts: number[] = [];
	for (const event of trace.turn_events ?? []) {
		const ms = Date.parse(event.at), context = event.agent ?? null;
		if (event.kind === "end") { add(ends, context, ms); continue; }
		add(inputs, context, ms);
		add(marks, context, ms);
		if (event.kind === "prompt" && context === null && Number.isFinite(ms)) prompts.push(ms);
	}
	// Model outputs: a message, and a tool or helper call (the model's own output, so model time ends at its start).
	const outputs = steps.filter((step) => step.kind === "llm" || step.kind === "tool_call" || step.kind === "agent");
	const mainOutputs: number[] = [];
	for (const step of outputs) {
		const context = step.subagent_id ?? null;
		add(marks, context, Date.parse(step.started_at));
		if (context === null) mainOutputs.push(Date.parse(step.started_at));
		if (step.kind !== "llm" && step.ended_at) add(marks, context, Date.parse(step.ended_at));
	}
	for (const list of [prompts, mainOutputs, ...marks.values(), ...inputs.values(), ...ends.values()]) list.sort((a, b) => a - b);

	const spans: Span[] = [...kept.values()];
	const worked = new Set<string>();
	for (const step of outputs) {
		const at = Date.parse(step.started_at);
		const context = step.subagent_id ?? null;
		if (worked.has(`${context}|${at}`)) continue;
		worked.add(`${context}|${at}`);
		let before = lastBefore(marks.get(context) ?? [], at);
		const agent = context === null ? undefined : spawnedBy.get(context);
		if (before === undefined && agent) before = Number(agent.start_ns / NS_PER_MS) + earliestMs;
		const input = lastAtOrBefore(inputs.get(context) ?? [], at);
		const end = lastBefore(ends.get(context) ?? [], at);
		// No work reaches back over a quiet stretch: an output at the very moment of an input, or
		// after a recorded turn end with no input since, is not model work.
		if (before === undefined || !(before < at) || (input !== undefined && input >= at) || (end !== undefined && (input === undefined || input <= end))) continue;
		let start = offset(before);
		const finish = offset(at);
		let parent: string | null = null;
		// Inside its helper's span when it fits there; a helper that outlived its own
		// span (a background agent) stays at top level, as in the export.
		if (agent && finish >= agent.start_ns && finish <= agent.end_ns) { parent = agent.id; if (start < agent.start_ns) start = agent.start_ns; }
		if (start >= finish) continue;
		spans.push({ id: `work:${step.step_id}`, parent_id: parent, name: "working", category: "execution", start_ns: start, end_ns: finish });
	}

	// Waiting on you: from the last recorded turn end before a prompt, if the agent did nothing
	// and no other prompt came in between.
	const declared_gaps: WaitTrace["declared_gaps"] = [];
	const windowEnd = BigInt(waitTrace.window_ns[1]);
	prompts.forEach((prompt, index) => {
		const end = lastBefore(ends.get(null) ?? [], prompt);
		if (end === undefined || prompt === prompts[index - 1] || (lastBefore(prompts, prompt) ?? -Infinity) >= end || (lastBefore(mainOutputs, prompt) ?? -Infinity) > end) return;
		if (end >= earliestMs && offset(prompt) <= windowEnd) declared_gaps.push({ id: `wait-${index}`, start_ns: offset(end), end_ns: offset(prompt), reason: "waiting on you" });
	});

	let analysis: Analysis;
	try {
		analysis = analyze({ origin: waitTrace.origin, trace_id: waitTrace.trace_id, window_ns: [BigInt(waitTrace.window_ns[0]), windowEnd], spans, declared_gaps, notes: [] });
	} catch (error) { return cannot(error, notes); }

	const modeAt = modeLookup(trace);
	const spanById = new Map(spans.map((span) => [span.id, span]));
	const totals = Object.fromEntries(BLOCKS.map((kind) => [kind, 0n])) as Record<BlockKind, bigint>;
	const unknownMode = new Set<string>();
	const path = analysis.critical_path.map((part) => {
		let block: BlockKind;
		const span = part.span_id === null ? undefined : spanById.get(part.span_id);
		const step = span ? stepById.get(span.id) : undefined;
		if (!span) block = part.reason?.startsWith("declared:") ? "waiting_you" : "unexplained";
		else if (!step) block = stepById.get(span.id.slice(5))?.subagent_id ? "helpers" : "working";
		else if (step.kind === "agent" || step.subagent_id) block = "helpers";
		else if (step.kind === "tool_call") {
			const name = String(step.attributes[ATTR.TOOL_NAME] ?? "");
			const mode = modeAt(Date.parse(step.started_at));
			if (ASKS_PERSON.has(name)) block = "waiting_you";
			else if (mayHavePrompted(mode, name)) { block = "tool_or_permission"; if (mode == null) unknownMode.add(step.step_id); }
			else block = "tools";
		} else block = "tools";
		totals[block] += part.end_ns - part.start_ns;
		return { ...part, block };
	});
	const wallMs = Number(analysis.wall_clock_ns / NS_PER_MS);
	const blocks: StripBlock[] = BLOCKS.map((kind) => {
		const ms = Number(totals[kind] / NS_PER_MS);
		return { kind, label: BLOCK_LABELS[kind], ms, share: ms / wallMs, text: fmtSpan(ms) };
	});
	if (blocks.reduce((sum, block) => sum + block.ms, 0) !== wallMs) return none("This session's blocks do not add up to its wall clock time.", notes);
	const longest = blocks.reduce((best, block) => (block.ms > best.ms ? block : best));
	const tied = blocks.filter((block) => block.ms === longest.ms);
	const isTimed = (step: Step) => Number.isFinite(Date.parse(step.started_at)) && !step.attributes[ATTR.CLAUDE_TIMESTAMP_INFERRED];
	const untimed = trace.steps.filter((step) => (step.kind === "llm" || step.kind === "tool_call" || step.kind === "agent") && !isTimed(step)).length;
	const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;
	const caveats = [
		...(unknownMode.size ? [`The file does not say which permission mode applied to ${count(unknownMode.size, "tool call")}, so their time is shown as tool or permission.`] : []),
		...(untimed ? [`${count(untimed, "step")} without a time of ${untimed === 1 ? "its" : "their"} own ${untimed === 1 ? "is" : "are"} left out.`] : []),
	];
	const sentence = tied.length === 1 ? `Longest block: ${longest.label}, ${longest.text}` : `Longest blocks, tied: ${tied.map((block) => block.label).join(" and ")}, ${longest.text} each`;
	return {
		strip: {
			measurable: true, wallMs, blocks, longest, sentence, caveats, notes,
			textAlternative: `Where the time went, ${fmtSpan(wallMs)} in all. ${blocks.map((b) => `${b.label} ${b.text}, ${fmtShare(b.share)}`).join("; ")}. ${sentence}.`,
		},
		analysis, path,
	};
}

export function buildTimeStrip(trace: Trace): TimeStrip {
	return measureSession(trace).strip;
}
