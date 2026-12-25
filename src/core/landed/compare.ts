import { squash } from "./edits.ts";

/** One version of a file without its spaces. */
export interface Version {
	/** How often each line stands in it. */
	lines: ReadonlyMap<string, number>;
	order: readonly string[];
	text: string;
	/** Where in the order the lines stand that the version before it did not have. */
	fresh: readonly number[];
	/** Where each line starts in the text, and its end. Only worked out when a wrapped line is looked for. */
	starts?: ReadonlySet<number>;
}

/** What is left of the work that one edit may cost, in steps: about one compared character each. Below zero nobody can tell. */
export interface Budget { left: number }
/** One whole edit, all its lines and all versions together: a second or two of work. */
export const editBudget = (): Budget => ({ left: 250_000_000 });
/** Looking through text costs far less for each character than comparing two lines. */
const SCANNED = 16;
/** Pays for one search through a text. False when nothing is left for it. */
const pay = (budget: Budget, text: string) => (budget.left -= 1 + text.length / SCANNED) > 0;

export function version(raw: string, older?: Version): Version {
	const order = raw.split("\n").map(squash).filter(Boolean), lines = new Map<string, number>();
	for (const line of order) lines.set(line, (lines.get(line) ?? 0) + 1);
	return { lines, order, text: order.join(""), fresh: [...order.keys()].filter((i) => !older?.lines.has(order[i]!)) };
}

/** Whether several whole lines of this version add up to exactly this one. */
export function wrapped(version: Version, line: string, budget: Budget): boolean {
	const { order, text, lines } = version;
	if (lines.has(line)) return true;
	if (!pay(budget, text) || !text.includes(line)) return false;
	if (!version.starts) {
		const starts = new Set([text.length]);
		let length = 0;
		for (const part of order) { starts.add(length); length += part.length; }
		version.starts = starts;
	}
	for (let at = text.indexOf(line); at >= 0 && pay(budget, line); at = text.indexOf(line, at + 1)) if (version.starts.has(at) && version.starts.has(at + line.length)) return true;
	return false;
}

/** Shorter lines are only compared whole: inside another line they prove nothing. */
const LONG = 40;
/** The share of a line that makes another one look like it. */
const ALIKE = 0.6;
const MIN_PIECE = 8;
/** What one line may cost across all versions, in compared characters or lines. Beyond it nobody can tell. */
const MAX_STEPS = 1_000_000;
/** New text that one edit is compared with, in characters. */
const MAX_NEWS = 8_000_000;

/** For doubt only: a formatter may change the quote signs, and put in or leave out these two. */
const loose = (text: string) => text.replace(/["'`]/g, '"').replace(/[;,]/g, "");

/** The same start and end, with something put in or changed between them. */
function alike(line: string, other: string, budget: Budget): boolean {
	const most = Math.min(line.length, other.length);
	let start = 0, end = 0;
	while (start < most && line[start] === other[start]) start++;
	while (end < most - start && line[line.length - end - 1] === other[other.length - end - 1]) end++;
	budget.left -= start + end + 1;
	return start + end >= Math.max(MIN_PIECE, line.length * ALIKE);
}

/** Most of a line in one piece that was not there before. Null when the search gets too long to tell. */
function piece(line: string, body: string, old: string, limit: number, budget: Budget): boolean | null {
	const size = Math.min(line.length, Math.max(MIN_PIECE, Math.ceil(line.length * ALIKE)));
	// A piece that long always covers the middle, so look only there and grow to both sides.
	const from = line.length - size, middle = line.slice(from, size) || line;
	let steps = 0;
	if (!pay(budget, body)) return null;
	for (let at = body.indexOf(middle); at >= 0; at = body.indexOf(middle, at + 1)) {
		let left = 0, right = 0;
		while (left < from && body[at - left - 1] === line[from - left - 1]) left++;
		while (size + right < line.length && body[at + middle.length + right] === line[size + right]) right++;
		if (left + middle.length + right >= size && pay(budget, old) && !old.includes(line.slice(from - left, size + right))) return true;
		steps += left + right + 1;
		budget.left -= left + right + 1;
		if (steps > limit || budget.left <= 0) return null;
	}
	return false;
}

/** Lines that something new in these versions looks like, and long ones that a formatter may have wrapped in one of them.
 * Once the budget is used up, every line left counts as reworked. */
export function traces(own: readonly string[], versions: readonly Version[], old: Version, budget: Budget): { reworked: Set<string>; maybeWrapped: Set<string> } {
	const mine = new Set(own), margin = own.reduce((most, line) => Math.max(most, line.length), 0);
	// Where a line itself still stands or stood, it is no other form of itself.
	const text = (order: readonly string[]) => order.map((line) => (mine.has(line) ? "\n" : line)).join("");
	const fresh = new Set<string>(), parts: string[] = [];
	let size = 0;
	for (const { order, fresh: places } of versions) {
		// Each run of new lines, with as much around it as a wrapped line can reach.
		let from = 0, to = 0;
		const close = () => { parts.push(text(order.slice(from, to))); size += parts.at(-1)!.length; };
		for (const at of places) {
			if (size > MAX_NEWS) break;
			if (!mine.has(order[at]!)) fresh.add(order[at]!);
			let left = at;
			for (let room = margin; left > to && room > 0;) room -= order[--left]!.length;
			if (left > to) { close(); from = left; }
			to = Math.max(to, at + 1);
			for (let next = at + 1, room = margin; next < order.length && room > 0; next++) { room -= order[next]!.length; to = Math.max(to, next + 1); }
		}
		close();
	}
	const raw = parts.join("\n"), limit = (MAX_STEPS - fresh.size) / 2;
	// As written and loosely: leaving a sign out can also hide what is new about a piece.
	const forms = [(line: string) => line, loose].map((form) => {
		const before = new Set(old.order.map(form)), others = [...new Set([...fresh].map(form))].filter((line) => !before.has(line)), news = form(raw), was = form(text(old.order));
		return (raw: string) => { const line = form(raw); return others.some((other) => budget.left <= 0 || alike(line, other, budget)) || piece(line, news, was, limit, budget) !== false; };
	});
	const maybeWrapped = new Set(own.filter((line) => line.length >= LONG && pay(budget, raw) && raw.includes(line)));
	const looks = (line: string) => budget.left <= 0 || size > MAX_NEWS || limit < 0 || forms.some((form) => form(line));
	return { reworked: new Set(own.filter(looks)), maybeWrapped };
}
