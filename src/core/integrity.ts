/**
 * The one place that knows whether a transcript was read whole.
 *
 * A skipped line can hold the very failure that was not found. The session screen asks here before it
 * calls a run clean or finished. Claims and Run Diff do not ask yet.
 */

import type { Note, Trace } from "./types.ts";

type Counts = Pick<Trace, "malformed_lines" | "unsupported_records" | "unknown_lines">;

/** Lines that did not parse, that the parser could not represent, or that are of a kind it does not know. */
export function linesSkipped(trace: Counts): number {
	return (trace.malformed_lines ?? 0) + (trace.unsupported_records ?? 0) + (trace.unknown_lines ?? 0);
}

/** Every line of every one of these transcripts was read and understood. */
export function readWhole(...traces: Counts[]): boolean {
	return traces.every((trace) => linesSkipped(trace) === 0);
}

/** To put after a result that stands only for the lines that were read. Empty when that is all of them. */
export function scope(...traces: Counts[]): "" | " in what was read" {
	return readWhole(...traces) ? "" : " in what was read";
}

/** How a run's ending may be told. A good ending is not told over a skipped line: what that line says
 * about it is not known. */
export function endingTold(trace: Counts & Pick<Trace, "run">): { value: string; sub: string } {
	const outcome = trace.run.outcome?.status ?? "unknown";
	const within = scope(trace);
	return outcome === "completed" && within ? { value: "can't tell", sub: `completed${within}` } : { value: outcome, sub: within.trim() };
}

/** One and several of each thing a transcript reports and the viewer repeats. */
const REPORTED: Record<Note, [string, string]> = {
	servers: ["server not connected", "servers not connected"],
	denied: ["tool call denied or stopped", "tool calls denied or stopped"],
	hooks: ["hook that blocked or failed", "hooks that blocked or failed"],
	diagnostics: ["set of editor diagnostics", "sets of editor diagnostics"],
	quota: ["note on a usage limit", "notes on a usage limit"],
	screened: ["tool result screened", "tool results screened"],
	aborted: ["turn aborted", "turns aborted"],
	background: ["command left running in the background", "commands left running in the background"],
	trimmed: ["command output kept outside the file", "command outputs kept outside the file"],
	nonzero: ["nonzero exit read as no failure", "nonzero exits read as no failure"],
};

/** The line that stands beside every verdict on the session screen, or "" when there is nothing to add. */
export function alsoReports(trace: Pick<Trace, "reports">): string {
	const said = (Object.keys(REPORTED) as Note[]).flatMap((kind) => {
		const count = trace.reports?.[kind] ?? 0;
		return count ? [`${count} ${REPORTED[kind][count === 1 ? 0 : 1]}`] : [];
	});
	return said.length ? `This session also reports: ${said.join(", ")}.` : "";
}

/*
 * The sentences that say a run went well. A reader of another program's format, which changes, cannot
 * know that a run was clean. It can only say what it looked at, so each of these does, and nothing else
 * in the code says such a thing.
 */

/** What to say when there are no findings. */
export function noFindings(trace: Counts & Pick<Trace, "records">): string {
	if (!readWhole(trace)) return "No findings in what was read. Some lines were skipped, so this cannot call the run clean.";
	const records = trace.records === undefined ? "records" : trace.records === 1 ? "1 record" : `${trace.records} records`;
	return `No failure found in the ${records} read.`;
}

/** For the edits inside a project, all of which the result says were kept. */
export const everyEditLanded = (count: number): string =>
	`${count === 1 ? "The one edit" : `All ${count} edits`} this viewer could follow inside a project came to the default branch.`;

export const sameWork = (left: Pick<Trace, "records">, right: Pick<Trace, "records">): string =>
	`Same work in what could be read on both sides (${left.records ?? "?"} and ${right.records ?? "?"} records).`;

export const sameSteps = (left: string, right: string, count: number): string =>
	`In what was read, ${left} and ${right} took the same ${count} steps in the same order, so there is no divergence to flag.`;
