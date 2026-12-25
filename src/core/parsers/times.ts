/** The time a line gives itself, if it can be read. Never the time of another line. */
export function ownTime(line: Record<string, unknown>): string | undefined {
	const at = line["timestamp"];
	return typeof at === "string" && Number.isFinite(Date.parse(at)) ? at : undefined;
}
