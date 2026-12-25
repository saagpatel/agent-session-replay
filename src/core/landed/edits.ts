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
	/** For a Write: the whole new file, so it can be told what it threw away. */
	whole: string | null;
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

function pairs(name: string, args: Args): Array<{ before: string; after: string }> | null {
	if (name === "Write") return typeof args.content === "string" ? [{ before: "", after: args.content }] : null;
	if (name === "Edit") return typeof args.new_string === "string" ? [{ before: text(args.old_string), after: args.new_string }] : null;
	if (name !== "MultiEdit" || !Array.isArray(args.edits)) return null;
	return args.edits.map((edit: Args) => ({ before: text(edit?.old_string), after: text(edit?.new_string) }));
}

/** Successful Edit, MultiEdit and Write calls in order, helper agents included. Failed calls changed nothing.
 * Some sessions record a helper's call in the main file and in the helper's own: that is one edit. */
export function sessionEdits(trace: Trace): SessionEdit[] {
	const edits: SessionEdit[] = [], calls = new Set<string>();
	for (const step of trace.steps) {
		if (step.kind !== "tool_call" || step.status !== "ok" || calls.has(step.step_id)) continue;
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
			whole: text(step.attributes[ATTR.TOOL_NAME]) === "Write" ? squash(text(args.content)) : null,
		});
	}
	return edits;
}
