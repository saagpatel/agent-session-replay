/**
 * Critical-path engine: where did the wall clock go?
 *
 * Pure TypeScript, no file, network or process access. All times are bigint
 * nanoseconds so epoch-scale values stay exact (they exceed Number.MAX_SAFE_INTEGER).
 *
 * Rules, over half-open intervals [start, end):
 * - Walk back from the end of the window. At each moment pick, among sibling
 *   spans still running, the one that finished last (capped at the walk time).
 * - Ties go to the later start, then to the smallest id in code point order.
 * - Inside the chosen span, walk its children the same way. Time no child
 *   covers belongs to the span itself.
 * - Time no span covers belongs to nobody (unattributed). A declared gap can
 *   label such time, but never takes time from a span.
 * - Zero-length spans never own time.
 */

export const CATEGORIES = ["execution", "tool_wait", "queue_wait", "nested_call"] as const;
export type Category = typeof CATEGORIES[number];
export const BUCKETS = ["useful_execution", "waiting_tool", "waiting_queue", "waiting_nested", "unattributed"] as const;
export type Bucket = typeof BUCKETS[number];

const BUCKET_OF: Record<Category, Bucket> = {
	execution: "useful_execution", tool_wait: "waiting_tool", queue_wait: "waiting_queue", nested_call: "waiting_nested",
};

export interface Span {
	id: string; parent_id: string | null; name: string; category: Category; start_ns: bigint; end_ns: bigint;
}
export interface DeclaredGap { id: string; start_ns: bigint; end_ns: bigint; reason: string }
export interface Trace {
	origin: string; trace_id: string; window_ns: [bigint, bigint]; spans: Span[]; declared_gaps: DeclaredGap[]; notes: string[];
}
export interface Segment { span_id: string | null; category: Category | null; start_ns: bigint; end_ns: bigint }
export interface PathPart {
	span_id: string | null; bucket: Bucket; start_ns: bigint; end_ns: bigint; reason?: string; gap_id?: string;
}
export interface Analysis {
	trace_id: string; origin: string; window_ns: [bigint, bigint]; wall_clock_ns: bigint; naive_span_sum_ns: bigint;
	critical_path: PathPart[]; path_span_ids: string[]; totals_ns: Record<Bucket, bigint>; attributed_ns: bigint;
	unattributed: Array<{ start_ns: bigint; end_ns: bigint; reason: string; gap_id?: string }>;
	declared_gap_overlaps: Array<{ gap_id: string; reason: string; span_ids: string[]; overlap_ns: bigint }>;
	declared_gaps: DeclaredGap[]; notes: string[];
	spans: Array<Span & { depth: number; on_critical_path: boolean; critical_ns: bigint }>;
}

const MAX_DEPTH = 64;

/** Python str order: by Unicode code point (JS `<` compares UTF-16 units, which differs for astral characters). */
export function compareIds(a: string, b: string): number {
	const x = Array.from(a), y = Array.from(b);
	for (let i = 0; i < Math.min(x.length, y.length); i++) {
		const d = x[i]!.codePointAt(0)! - y[i]!.codePointAt(0)!;
		if (d) return d;
	}
	return x.length - y.length;
}

function spanDepths(spans: readonly Span[]): Map<string, number> {
	const byId = new Map(spans.map((span) => [span.id, span]));
	if (byId.size !== spans.length) throw new Error("duplicate span id");
	const depths = new Map<string, number>();
	for (const span of spans) {
		const chain: string[] = [];
		const seen = new Set<string>();
		let current = span, depth: number;
		for (;;) {
			const known = depths.get(current.id);
			if (known !== undefined) { depth = known; break; }
			if (seen.has(current.id)) throw new Error("span cycle");
			seen.add(current.id);
			chain.push(current.id);
			if (chain.length > MAX_DEPTH + 1) throw new Error("span depth limit");
			if (current.parent_id === null) { depth = -1; break; }
			const parent = byId.get(current.parent_id);
			if (!parent) throw new Error("missing parent");
			if (!(parent.start_ns <= current.start_ns && current.start_ns <= current.end_ns && current.end_ns <= parent.end_ns)) throw new Error("child outside parent");
			current = parent;
		}
		for (const id of chain.reverse()) {
			if (++depth > MAX_DEPTH) throw new Error("span depth limit");
			depths.set(id, depth);
		}
	}
	return depths;
}

/** Check a trace the way the reference engine does: window, span bounds, parents, declared gaps. */
export function validateTrace(trace: Trace): void {
	const [lo, hi] = trace.window_ns;
	if (lo >= hi) throw new Error("window interval");
	for (const span of trace.spans) {
		if (!span.id.trim() || !span.name.trim()) throw new Error("empty span id or name");
		if (!CATEGORIES.includes(span.category)) throw new Error("span category");
		if (!(lo <= span.start_ns && span.start_ns <= span.end_ns && span.end_ns <= hi)) throw new Error("span outside window or reversed");
	}
	spanDepths(trace.spans);
	const gapIds = new Set<string>();
	for (const gap of trace.declared_gaps) {
		if (gapIds.has(gap.id)) throw new Error("duplicate gap id");
		gapIds.add(gap.id);
		if (!(lo <= gap.start_ns && gap.start_ns < gap.end_ns && gap.end_ns <= hi)) throw new Error("gap outside window or reversed/empty");
	}
	const ordered = [...trace.declared_gaps].sort((a, b) => (a.start_ns < b.start_ns ? -1 : a.start_ns > b.start_ns ? 1 : 0));
	for (let i = 1; i < ordered.length; i++) if (ordered[i - 1]!.end_ns > ordered[i]!.start_ns) throw new Error("overlapping declared gaps");
}

export function criticalPath(trace: Trace): Segment[] {
	const children = new Map<string | null, Span[]>();
	for (const span of trace.spans) {
		const list = children.get(span.parent_id) ?? [];
		list.push(span);
		children.set(span.parent_id, list);
	}
	const reverse: Segment[] = [];
	const emit = (owner: Span | null, lo: bigint, hi: bigint) => {
		if (hi > lo) reverse.push({ span_id: owner?.id ?? null, category: owner?.category ?? null, start_ns: lo, end_ns: hi });
	};
	const min = (a: bigint, b: bigint) => (a < b ? a : b);
	const max = (a: bigint, b: bigint) => (a > b ? a : b);
	const walk = (owner: Span | null, lo: bigint, hi: bigint, depth: number): void => {
		if (depth > MAX_DEPTH + 1) throw new Error("span depth limit");
		const siblings = children.get(owner?.id ?? null) ?? [];
		let t = hi;
		while (t > lo) {
			let best: Span | undefined;
			let bestEnd = 0n;
			for (const child of siblings) {
				if (!(child.start_ns < t && child.end_ns > lo && child.end_ns > child.start_ns)) continue;
				const end = min(child.end_ns, t);
				if (!best || end > bestEnd || (end === bestEnd && (child.start_ns > best.start_ns || (child.start_ns === best.start_ns && compareIds(child.id, best.id) < 0)))) {
					best = child; bestEnd = end;
				}
			}
			if (!best) { emit(owner, lo, t); return; }
			const start = max(best.start_ns, lo);
			emit(owner, bestEnd, t);
			walk(best, start, bestEnd, depth + 1);
			t = start;
		}
	};
	walk(null, ...trace.window_ns, 0);
	const result: Segment[] = [];
	for (const segment of reverse.reverse()) {
		const last = result[result.length - 1];
		if (last && last.end_ns === segment.start_ns && last.span_id === segment.span_id && last.category === segment.category) {
			result[result.length - 1] = { ...segment, start_ns: last.start_ns };
		} else result.push(segment);
	}
	return result;
}

const bucketOf = (category: Category | null): Bucket => (category === null ? "unattributed" : BUCKET_OF[category]);

/** Split unowned time by declared gaps; spans keep their time even where a gap overlaps. */
export function splitGaps(segments: readonly Segment[], gaps: readonly DeclaredGap[]): PathPart[] {
	const result: PathPart[] = [];
	const sameLabel = (a: PathPart, b: PathPart) => a.span_id === b.span_id && a.bucket === b.bucket && a.reason === b.reason && a.gap_id === b.gap_id;
	for (const segment of segments) {
		const row: PathPart = { span_id: segment.span_id, bucket: bucketOf(segment.category), start_ns: segment.start_ns, end_ns: segment.end_ns };
		if (segment.span_id !== null) { result.push(row); continue; }
		const overlapping = gaps.filter((gap) => gap.start_ns < segment.end_ns && gap.end_ns > segment.start_ns);
		const points = new Set<bigint>([segment.start_ns, segment.end_ns]);
		for (const gap of overlapping) {
			points.add(gap.start_ns > segment.start_ns ? gap.start_ns : segment.start_ns);
			points.add(gap.end_ns < segment.end_ns ? gap.end_ns : segment.end_ns);
		}
		const bounds = [...points].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
		for (let i = 0; i + 1 < bounds.length; i++) {
			const start = bounds[i]!, end = bounds[i + 1]!;
			const gap = overlapping.find((g) => g.start_ns <= start && start < g.end_ns);
			const part: PathPart = { ...row, start_ns: start, end_ns: end, reason: gap ? "declared:" + gap.reason : "unexplained" };
			if (gap) part.gap_id = gap.id;
			const last = result[result.length - 1];
			if (last && last.end_ns === start && sameLabel(last, part)) last.end_ns = end;
			else result.push(part);
		}
	}
	return result;
}

export function declaredGapOverlaps(segments: readonly Segment[], gaps: readonly DeclaredGap[]): Analysis["declared_gap_overlaps"] {
	const result: Analysis["declared_gap_overlaps"] = [];
	for (const gap of gaps) {
		const ids: string[] = [];
		let overlapNs = 0n;
		for (const segment of segments) {
			const overlap = (segment.end_ns < gap.end_ns ? segment.end_ns : gap.end_ns) - (segment.start_ns > gap.start_ns ? segment.start_ns : gap.start_ns);
			if (overlap > 0n && segment.span_id !== null) {
				overlapNs += overlap;
				if (!ids.includes(segment.span_id)) ids.push(segment.span_id);
			}
		}
		if (overlapNs) result.push({ gap_id: gap.id, reason: gap.reason, span_ids: ids, overlap_ns: overlapNs });
	}
	return result;
}

/** Decompose the window into buckets. Throws if the parts do not tile the window exactly. */
export function analyze(trace: Trace): Analysis {
	validateTrace(trace);
	const depths = spanDepths(trace.spans);
	const segments = criticalPath(trace);
	const path = splitGaps(segments, trace.declared_gaps);
	const totals = Object.fromEntries(BUCKETS.map((bucket) => [bucket, 0n])) as Record<Bucket, bigint>;
	for (const segment of segments) totals[bucketOf(segment.category)] += segment.end_ns - segment.start_ns;
	const wall = trace.window_ns[1] - trace.window_ns[0];
	const attributed = wall - totals.unattributed;
	const criticalNs = new Map(trace.spans.map((span) => [span.id, 0n]));
	const pathIds: string[] = [];
	for (const segment of segments) {
		if (segment.span_id === null) continue;
		criticalNs.set(segment.span_id, criticalNs.get(segment.span_id)! + segment.end_ns - segment.start_ns);
		if (!pathIds.includes(segment.span_id)) pathIds.push(segment.span_id);
	}
	let cursor = trace.window_ns[0];
	for (const part of path) {
		if (part.start_ns !== cursor || part.end_ns <= cursor) throw new Error("critical path does not tile window");
		cursor = part.end_ns;
	}
	if (cursor !== trace.window_ns[1]) throw new Error("critical path does not tile window");
	const sum = (values: Iterable<bigint>) => [...values].reduce((a, b) => a + b, 0n);
	if (sum(Object.values(totals)) !== wall || sum(criticalNs.values()) !== attributed ||
		trace.spans.some((span) => criticalNs.get(span.id)! > span.end_ns - span.start_ns)) throw new Error("wall-clock accounting invariant");
	return {
		trace_id: trace.trace_id, origin: trace.origin, window_ns: trace.window_ns, wall_clock_ns: wall,
		naive_span_sum_ns: sum(trace.spans.map((span) => span.end_ns - span.start_ns)),
		critical_path: path, path_span_ids: pathIds, totals_ns: totals, attributed_ns: attributed,
		unattributed: path.filter((part) => part.span_id === null).map((part) => ({
			start_ns: part.start_ns, end_ns: part.end_ns, reason: part.reason ?? "unexplained", ...(part.gap_id ? { gap_id: part.gap_id } : {}),
		})),
		declared_gap_overlaps: declaredGapOverlaps(segments, trace.declared_gaps),
		declared_gaps: trace.declared_gaps, notes: trace.notes,
		spans: trace.spans.map((span) => ({ ...span, depth: depths.get(span.id)!, on_critical_path: criticalNs.get(span.id)! > 0n, critical_ns: criticalNs.get(span.id)! })),
	};
}

/**
 * Read a trace JSON text with exact integers: every integer literal becomes a
 * bigint, so nanosecond epoch values beyond 2^53 survive. Shape errors throw.
 */
export function parseTraceJson(text: string): Trace {
	const raw = JSON.parse(text, (_key, value, context?: { source?: string }) =>
		typeof value === "number" && context?.source !== undefined && /^-?\d+$/.test(context.source) ? BigInt(context.source) : value) as unknown;
	return traceFromObject(raw);
}

export function traceFromObject(raw: unknown): Trace {
	const fail = (reason: string): never => { throw new Error(reason); };
	const obj = (v: unknown): Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : fail("Expected object");
	const arr = (v: unknown): unknown[] => Array.isArray(v) ? v : fail("Expected array");
	const text = (v: unknown): string => typeof v === "string" ? v : fail("Expected string");
	const time = (v: unknown): bigint => typeof v === "bigint" ? v : typeof v === "number" && Number.isSafeInteger(v) ? BigInt(v) : fail("integer nanoseconds required");
	const root = obj(raw);
	if (root.format !== "traceglass-wait/0.1") fail("trace format");
	const window = arr(root.window_ns);
	if (window.length !== 2) fail("window interval");
	const trace: Trace = {
		origin: text(root.origin), trace_id: text(root.trace_id), window_ns: [time(window[0]), time(window[1])],
		spans: arr(root.spans).map((value) => {
			const s = obj(value);
			const category = text(s.category) as Category;
			return { id: text(s.id), parent_id: s.parent_id === null ? null : text(s.parent_id), name: text(s.name), category, start_ns: time(s.start_ns), end_ns: time(s.end_ns) };
		}),
		declared_gaps: arr(root.declared_gaps).map((value) => {
			const g = obj(value);
			return { id: text(g.id), start_ns: time(g.start_ns), end_ns: time(g.end_ns), reason: text(g.reason) };
		}),
		notes: root.notes === undefined ? [] : arr(root.notes).map(text),
	};
	validateTrace(trace);
	return trace;
}
