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
import { ATTR, type Trace, type TurnEvent } from "../types.ts";
import { analyze, type Analysis, type PathPart, type Span } from "./critical-path.ts";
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
interface Stretch { agent: string | null; from: number; to: number }

/**
 * One pass over each thread's events, oldest first; the file's order settles equal times.
 * Working runs from an input to the outputs of the response that follows it, and nothing else
 * starts it. A wait runs from a turn end to a prompt with no other input or output in between;
 * one "start" in between is the prompt's own turn opening, unless something else follows it first.
 */
export function readThreads(events: readonly TurnEvent[]): { working: Stretch[]; waits: Stretch[]; modes: Map<string, string | null> } {
	const threads = new Map<string | null, Array<{ event: TurnEvent; at: number }>>();
	for (const event of events) {
		const at = Date.parse(event.at), agent = event.agent ?? null;
		if (!Number.isFinite(at)) continue;
		const list = threads.get(agent);
		if (list) list.push({ event, at }); else threads.set(agent, [{ event, at }]);
	}
	const working: Stretch[] = [], waits: Stretch[] = [];
	const modes = new Map<string, string | null>();
	for (const [agent, list] of threads) {
		let from: number | undefined; // the model has been working since then, as far as the file shows
		let answered = false; // an output has followed the last input
		let response: string | undefined;
		let ended: number | undefined; // the turn's end, while nothing has followed it
		let opened = false; // a turn has opened and nothing has said for whom
		let mode: string | null = null;
		for (const { event, at } of list.sort((a, b) => a.at - b.at)) {
			if (event.kind === "mode") mode = event.mode ?? null;
			else if (event.kind === "output") {
				if (event.step !== undefined) modes.set(event.step, mode);
				const continues = answered && event.response === response;
				if (from !== undefined && (continues || !answered)) {
					if (at > from) working.push({ agent, from, to: at });
					from = at;
				} else from = undefined;
				// A late line of the message that ended the turn moves the end; any other output undoes it.
				ended = continues && ended !== undefined ? at : undefined;
				answered = true;
				opened = false;
				response = event.response;
			} else if (event.kind === "end") {
				ended = at;
				opened = false;
				if (!answered || event.response === undefined || event.response !== response) from = undefined;
				answered = true;
			} else {
				if (event.kind === "prompt" && agent === null && ended !== undefined && at > ended) waits.push({ agent, from: ended, to: at });
				if (event.kind === "prompt" || event.kind === "input" || (event.kind === "start" && opened)) ended = undefined;
				if (event.kind !== "context") opened = event.kind === "start";
				from = at;
				answered = false;
			}
		}
	}
	return { working, waits, modes };
}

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
	// so working spans come from the threads below.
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

	const { working, waits, modes } = readThreads(trace.turn_events ?? []);
	const spans: Span[] = [...kept.values()];
	working.forEach(({ agent, from, to }, index) => {
		const start_ns = offset(from), end_ns = offset(to);
		// Inside its helper's span when it fits there. A background helper outlives its own
		// span; then the work stays at top level, as in the export.
		const helper = agent === null ? undefined : spawnedBy.get(agent);
		const parent_id = helper && start_ns >= helper.start_ns && end_ns <= helper.end_ns ? helper.id : null;
		spans.push({ id: `work:${index}`, parent_id, name: "working", category: "execution", start_ns, end_ns });
	});
	const declared_gaps = waits.map(({ from, to }, index) => ({ id: `wait-${index}`, start_ns: offset(from), end_ns: offset(to), reason: "waiting on you" }));

	let analysis: Analysis;
	try {
		analysis = analyze({ origin: waitTrace.origin, trace_id: waitTrace.trace_id, window_ns: [BigInt(waitTrace.window_ns[0]), BigInt(waitTrace.window_ns[1])], spans, declared_gaps, notes: [] });
	} catch (error) { return cannot(error, notes); }

	const spanById = new Map(spans.map((span) => [span.id, span]));
	const totals = Object.fromEntries(BLOCKS.map((kind) => [kind, 0n])) as Record<BlockKind, bigint>;
	const unknownMode = new Set<string>();
	const path = analysis.critical_path.map((part) => {
		let block: BlockKind;
		const span = part.span_id === null ? undefined : spanById.get(part.span_id);
		const step = span ? stepById.get(span.id) : undefined;
		if (!span) block = part.reason?.startsWith("declared:") ? "waiting_you" : "unexplained";
		else if (!step) block = working[Number(span.id.slice(5))]?.agent ? "helpers" : "working";
		else if (step.kind === "agent" || step.subagent_id) block = "helpers";
		else if (step.kind === "tool_call") {
			const name = String(step.attributes[ATTR.TOOL_NAME] ?? "");
			const mode = modes.get(step.step_id);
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
	const untimed = trace.untimed_lines ?? 0;
	const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;
	const caveats = [
		...(unknownMode.size ? [`The file does not say which permission mode applied to ${count(unknownMode.size, "tool call")}, so their time is shown as tool or permission.`] : []),
		...(untimed ? [`${count(untimed, "line")} without a time of ${untimed === 1 ? "its" : "their"} own ${untimed === 1 ? "is" : "are"} left out.`] : []),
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
