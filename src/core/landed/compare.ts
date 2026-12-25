import { squash } from "./edits.ts";

/** One version of a file without its spaces. */
export interface Version {
	/** How often each line stands in it. */
	lines: ReadonlyMap<string, number>;
	order: readonly string[];
	text: string;
	/** Lines the version before it did not have. */
	fresh: readonly string[];
	/** The part of the text that differs from the version before it. */
	changed: readonly [from: number, to: number];
}

export function version(raw: string, older?: Version): Version {
	const order = raw.split("\n").map(squash).filter(Boolean), text = order.join(""), lines = new Map<string, number>();
	for (const line of order) lines.set(line, (lines.get(line) ?? 0) + 1);
	const before = older?.text ?? "";
	let from = 0, to = text.length, end = before.length;
	while (from < to && from < end && text[from] === before[from]) from++;
	while (to > from && end > from && text[to - 1] === before[end - 1]) { to--; end--; }
	return { lines, order, text, fresh: [...lines.keys()].filter((line) => !older?.lines.has(line)), changed: [from, to] };
}

/** What a version may hold of a line that the version before it did not. */
const news = ({ text, changed: [from, to] }: Version, line: string) => text.slice(Math.max(0, from - line.length), to + line.length);

/** Shorter lines are only compared whole: inside another line they prove nothing. */
const LONG = 40;
/** Whether a formatter may have wrapped this line in one of these versions. */
export const maybeWrapped = (line: string, versions: readonly Version[]) => line.length >= LONG && versions.some((v) => news(v, line).includes(line));

/** Whether several whole lines of this version add up to exactly this one. */
export function wrapped({ order, text }: Version, line: string): boolean {
	if (!text.includes(line)) return false;
	const starts = new Set([text.length]);
	let length = 0;
	for (const part of order) { starts.add(length); length += part.length; }
	for (let at = text.indexOf(line); at >= 0; at = text.indexOf(line, at + 1)) if (starts.has(at) && starts.has(at + line.length)) return true;
	return false;
}

/** Shares of a line that make another one look like it. */
const ALIKE = 0.6;
const MIN_PIECE = 8;
/** Character comparisons spent on one line, so that a file of one repeated sign cannot stall. */
const MAX_STEPS = 1_000_000;

/** The same start and end, with something put in or changed between them. */
export function alike(line: string, other: string): boolean {
	const most = Math.min(line.length, other.length);
	let start = 0, end = 0;
	while (start < most && line[start] === other[start]) start++;
	while (end < most - start && line[line.length - end - 1] === other[other.length - end - 1]) end++;
	return start + end >= Math.max(MIN_PIECE, line.length * ALIKE);
}

/** Most of a line in one piece that was not there before. True as well when the search gets too long to tell. */
function piece(line: string, body: string, old: string): boolean {
	const size = Math.min(line.length, Math.max(MIN_PIECE, Math.ceil(line.length * ALIKE)));
	// A piece that long always covers the middle, so look only there and grow to both sides.
	const from = line.length - size, middle = line.slice(from, size) || line;
	let steps = 0;
	for (let at = body.indexOf(middle); at >= 0; at = body.indexOf(middle, at + 1)) {
		let left = 0, right = 0;
		while (left < from && body[at - left - 1] === line[from - left - 1]) left++;
		while (size + right < line.length && body[at + middle.length + right] === line[size + right]) right++;
		if (left + middle.length + right >= size && !old.includes(line.slice(from - left, size + right))) return true;
		steps += left + right + 1;
		if (steps > MAX_STEPS) return true;
	}
	return false;
}

/** Whether something new in these versions looks like a reworked form of the line. It never proves that the line landed. */
export function reworked(line: string, versions: readonly Version[], old: Version): boolean {
	// Where the line itself still stands or stood, it is no other form of itself.
	const without = (text: string, { lines }: Version) => (lines.has(line) ? text.replaceAll(line, "\n") : text);
	const before = without(old.text, old);
	return versions.some((v) => v.fresh.some((other) => other !== line && !old.lines.has(other) && alike(line, other)) || piece(line, without(news(v, line), v), before));
}
