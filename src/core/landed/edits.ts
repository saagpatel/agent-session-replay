import { ATTR, type Trace } from "../types.ts";

/** One file change an agent asked for: the lines it put in and the lines it took out. */
export interface SessionEdit {
	stepId: string;
	/** Position among the session's edits, from 1. */
	number: number;
	/** When the call was made. Null when the session does not say. */
	at: string | null;
	/** As the tool call gave it, usually an absolute path. */
	file: string;
	added: string[];
	removed: string[];
	/** How many copies of a line it put in, or took out when negative. A line can stand twice. */
	copies: Array<[line: string, change: number]>;
	/** For a Write: the whole new file, so it can be told what it threw away. */
	whole: string | null;
	/** Whether the session holds a result of the call. Without one nobody knows if the file changed. */
	answered: boolean;
}

type Args = Record<string, unknown>;
const text = (value: unknown) => (typeof value === "string" ? value : "");
/** Whitespace never counts, so a formatter that re-indents or re-wraps does not hide a line. */
export const squash = (line: string) => line.replace(/\s+/g, "");

/** Shorter lines, such as a lone bracket, appear everywhere and prove nothing. */
const MIN_PROOF_CHARS = 8;

function proofLines(from: string, not: string): string[] {
	const other = new Set(not.split("\n").map(squash));
	return [...new Set(from.split("\n").map(squash))].filter((line) => line.length >= MIN_PROOF_CHARS && !other.has(line));
}

interface Pair { before: string; after: string; all?: boolean }

/** Replacing every match puts in or takes out any number of copies, more than single edits ever undo. */
const MANY = 1_000_000_000;

function copies(changes: readonly Pair[]): Array<[string, number]> {
	const counts = new Map<string, number>();
	for (const { before, after, all } of changes) {
		const change = new Map<string, number>();
		for (const [text, sign] of [[after, 1], [before, -1]] as const) for (const line of text.split("\n").map(squash)) change.set(line, (change.get(line) ?? 0) + sign);
		for (const [line, count] of change) counts.set(line, (counts.get(line) ?? 0) + (all ? count * MANY : count));
	}
	return [...counts].filter(([line, count]) => count !== 0 && line.length >= MIN_PROOF_CHARS);
}

function pairs(name: string, args: Args): Pair[] | null {
	if (name === "Write") return typeof args.content === "string" ? [{ before: "", after: args.content }] : null;
	if (name === "Edit") return typeof args.new_string === "string" ? [{ before: text(args.old_string), after: args.new_string, all: args.replace_all === true }] : null;
	if (name !== "MultiEdit" || !Array.isArray(args.edits)) return null;
	return args.edits.map((edit: Args) => ({ before: text(edit?.old_string), after: text(edit?.new_string), all: edit?.replace_all === true }));
}

/** Edit, MultiEdit and Write calls in order, helper agents included. Failed calls changed nothing and are left out.
 * Some sessions record a helper's call in the main file and in the helper's own: that is one edit. */
export function sessionEdits(trace: Trace): SessionEdit[] {
	const edits: SessionEdit[] = [], calls = new Set<string>();
	// The parser gives a step its end, or null, only when a result comes, and only one of two copies of a call gets it.
	const results = new Map(trace.steps.filter((step) => step.ended_at !== undefined).map((step) => [step.step_id, step]));
	for (const step of trace.steps) {
		if (step.kind !== "tool_call" || calls.has(step.step_id) || (results.get(step.step_id) ?? step).status !== "ok") continue;
		const args = (step.attributes[ATTR.TOOL_ARGS] ?? {}) as Args;
		const changes = pairs(text(step.attributes[ATTR.TOOL_NAME]), args);
		if (!changes || !text(args.file_path)) continue;
		calls.add(step.step_id);
		edits.push({
			stepId: step.step_id, number: edits.length + 1,
			at: step.attributes[ATTR.CLAUDE_TIMESTAMP_INFERRED] || Number.isNaN(Date.parse(step.started_at)) ? null : step.started_at,
			file: text(args.file_path),
			added: [...new Set(changes.flatMap(({ before, after }) => proofLines(after, before)))],
			removed: [...new Set(changes.flatMap(({ before, after }) => proofLines(before, after)))],
			copies: copies(changes),
			whole: text(step.attributes[ATTR.TOOL_NAME]) === "Write" ? squash(text(args.content)) : null,
			answered: results.has(step.step_id),
		});
	}
	return edits;
}
