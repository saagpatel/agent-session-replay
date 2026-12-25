import type { Step } from "../types.ts";

/** The time a line gives itself, if it can be read. Never the time of another line. */
export function ownTime(line: Record<string, unknown>): string | undefined {
	const at = line["timestamp"];
	return typeof at === "string" && Number.isFinite(Date.parse(at)) ? at : undefined;
}

/** Remember the step a call became, for its result. A copy without a time never replaces the timed one. */
export function keepCall(calls: Map<string, Step>, id: string, step: Step, timed: boolean): void {
	if (timed || !calls.has(id)) calls.set(id, step);
}
