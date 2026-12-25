import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
	analyze, BUCKETS, CATEGORIES, compareIds, criticalPath, declaredGapOverlaps, parseTraceJson, splitGaps, traceFromObject,
	type Analysis, type DeclaredGap, type PathPart, type Segment, type Span, type Trace,
} from "./critical-path.ts";

const DIR = "fixtures/wait-anatomy";
const names = readdirSync(DIR).filter((name) => name.endsWith(".json")).sort();
/** Integer literals become bigint, so values beyond 2^53 stay exact. */
const exactJson = (text: string): unknown => JSON.parse(text, (_k, v, context?: { source?: string }) =>
	typeof v === "number" && context?.source !== undefined && /^-?\d+$/.test(context.source) ? BigInt(context.source) : v);
const load = (name: string) => readFileSync(join(DIR, name), "utf8");

/** Same keys and bigint values as the reference engine's JSON output. */
function plain(a: Analysis): unknown {
	return JSON.parse(JSON.stringify(a, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
}

test("there are 25 worked examples", () => assert.equal(names.length, 25));

test("all 25 examples match their expected critical path, totals and path ids, to the nanosecond", () => {
	for (const name of names) {
		const expected = (exactJson(load(name)) as { expected: { critical_path: unknown[]; totals_ns: Record<string, bigint>; path_span_ids: string[] } }).expected;
		const result = analyze(parseTraceJson(load(name)));
		assert.deepEqual(result.critical_path.map((p) => ({ span_id: p.span_id, bucket: p.bucket, start_ns: p.start_ns, end_ns: p.end_ns, ...(p.span_id === null ? { reason: p.reason } : {}), ...(p.gap_id ? { gap_id: p.gap_id } : {}) })), expected.critical_path, name);
		assert.deepEqual(result.totals_ns, expected.totals_ns, name);
		assert.deepEqual(result.path_span_ids, expected.path_span_ids, name);
	}
});

test("buckets sum exactly to the wall clock on every example", () => {
	for (const name of names) {
		const result = analyze(parseTraceJson(load(name)));
		assert.equal(BUCKETS.reduce((sum, bucket) => sum + result.totals_ns[bucket], 0n), result.wall_clock_ns, name);
		assert.equal(result.attributed_ns, result.wall_clock_ns - result.totals_ns.unattributed, name);
	}
});

const EPOCH_SHIFT = 1_767_000_000_123_456_789n;
function shifted(text: string, by: bigint): Trace {
	const trace = parseTraceJson(text);
	return {
		...trace, window_ns: [trace.window_ns[0] + by, trace.window_ns[1] + by],
		spans: trace.spans.map((s) => ({ ...s, start_ns: s.start_ns + by, end_ns: s.end_ns + by })),
		declared_gaps: trace.declared_gaps.map((g) => ({ ...g, start_ns: g.start_ns + by, end_ns: g.end_ns + by })),
	};
}

test("epoch-scale nanoseconds (beyond 2^53) give the same answer, shifted", () => {
	assert.ok(EPOCH_SHIFT > BigInt(Number.MAX_SAFE_INTEGER));
	for (const name of names) {
		const base = analyze(parseTraceJson(load(name)));
		const big = analyze(shifted(load(name), EPOCH_SHIFT));
		assert.deepEqual(big.critical_path.map((p) => [p.span_id, p.bucket, p.start_ns - EPOCH_SHIFT, p.end_ns - EPOCH_SHIFT]), base.critical_path.map((p) => [p.span_id, p.bucket, p.start_ns, p.end_ns]), name);
		assert.deepEqual(big.totals_ns, base.totals_ns, name);
	}
});

test("ids compare by code point, not UTF-16 unit", () => {
	// U+FF5E sorts before U+1F600 by code point, but after it by UTF-16 units.
	assert.ok(compareIds("\uFF5E", "\u{1F600}") < 0);
	assert.ok("\uFF5E" > "\u{1F600}");
	assert.ok(compareIds("a", "ab") < 0 && compareIds("b", "a") > 0 && compareIds("a", "a") === 0);
});

test("a trace that cannot tile or is malformed is refused", () => {
	const base = JSON.parse(load(names[0]!)) as { spans: Array<Record<string, unknown>> };
	const bad = (mutate: (t: typeof base) => void) => { const t = structuredClone(base); mutate(t); return JSON.stringify(t); };
	assert.throws(() => parseTraceJson(bad((t) => { t.spans[0]!.parent_id = "missing"; })), /missing parent/);
	assert.throws(() => parseTraceJson(bad((t) => { t.spans[0]!.end_ns = 99_000_000_000; })), /outside window/);
	assert.throws(() => parseTraceJson(bad((t) => { t.spans[0]!.category = "magic"; })), /category/);
	assert.throws(() => parseTraceJson(bad((t) => { t.spans[1]!.id = t.spans[0]!.id as string; })), /duplicate/);

	const span = (id: string, start: number, end: number, parent: string | null = null): Span => ({ id, parent_id: parent, name: "n", category: "execution", start_ns: BigInt(start), end_ns: BigInt(end) });
	const gap = (id: string, start: number, end: number, reason = "loss"): DeclaredGap => ({ id, start_ns: BigInt(start), end_ns: BigInt(end), reason });
	const good: Trace = { origin: "o", trace_id: "t", window_ns: [0n, 10n], spans: [span("a", 0, 10), span("b", 1, 9, "a")], declared_gaps: [gap("g", 0, 2), gap("h", 2, 4)], notes: [] };
	analyze(good);
	const chain = (length: number) => Array.from({ length }, (_, i) => span(`d${i}`, 0, 10, i ? `d${i - 1}` : null));
	analyze({ ...good, spans: chain(65) });
	const refused: Array<[Partial<Trace>, RegExp]> = [
		[{ window_ns: [10n, 10n] }, /window interval/], [{ trace_id: " " }, /empty trace id or origin/], [{ origin: "" }, /empty trace id or origin/],
		[{ spans: [span(" ", 0, 1)] }, /empty span id or name/], [{ spans: [{ ...span("a", 0, 1), name: "" }] }, /empty span id or name/],
		[{ spans: [span("a", 5, 4)] }, /outside window or reversed/], [{ spans: [span("a", 2, 8), span("b", 1, 5, "a")] }, /child outside parent/],
		[{ spans: [span("a", 2, 8), span("b", 5, 9, "a")] }, /child outside parent/], [{ spans: [span("a", 0, 5, "b"), span("b", 0, 5, "a")] }, /span cycle/],
		[{ spans: chain(66) }, /span depth limit/], [{ spans: chain(66).reverse() }, /span depth limit/],
		[{ declared_gaps: [gap("", 0, 1)] }, /empty gap id or reason/], [{ declared_gaps: [gap("g", 0, 1, " ")] }, /empty gap id or reason/],
		[{ declared_gaps: [gap("g", 0, 1), gap("g", 2, 3)] }, /duplicate gap id/], [{ declared_gaps: [gap("g", 3, 3)] }, /gap outside window/],
		[{ declared_gaps: [gap("g", 9, 11)] }, /gap outside window/], [{ declared_gaps: [gap("h", 2, 5), gap("g", 0, 3)] }, /overlapping declared gaps/],
	];
	for (const [change, why] of refused) assert.throws(() => analyze({ ...good, ...change }), why, String(why));
	assert.throws(() => traceFromObject({ ...JSON.parse(traceText("[0, 1]", "0", "1")) as object, format: "other/0.1" }), /trace format/);
});

test("the whole answer for one trace with nesting, a gap over nothing and a gap over a span", () => {
	const at = (start_ns: bigint, end_ns: bigint) => ({ start_ns, end_ns });
	const spans: Span[] = [
		{ id: "call", parent_id: null, name: "agent", category: "nested_call", ...at(0n, 6n) },
		{ id: "work", parent_id: "call", name: "think", category: "execution", ...at(1n, 4n) },
		{ id: "aside", parent_id: null, name: "tool", category: "tool_wait", ...at(2n, 5n) },
	];
	const declared_gaps: DeclaredGap[] = [{ id: "g1", ...at(3n, 5n), reason: "loss" }, { id: "g2", ...at(7n, 9n), reason: "sleep" }];
	assert.deepEqual(analyze({ origin: "made up", trace_id: "t", window_ns: [0n, 10n], spans, declared_gaps, notes: ["n"] }), {
		trace_id: "t", origin: "made up", window_ns: [0n, 10n], wall_clock_ns: 10n, naive_span_sum_ns: 12n, attributed_ns: 6n,
		critical_path: [
			{ span_id: "call", bucket: "waiting_nested", ...at(0n, 1n) }, { span_id: "work", bucket: "useful_execution", ...at(1n, 4n) },
			{ span_id: "call", bucket: "waiting_nested", ...at(4n, 6n) }, { span_id: null, bucket: "unattributed", ...at(6n, 7n), reason: "unexplained" },
			{ span_id: null, bucket: "unattributed", ...at(7n, 9n), reason: "declared:sleep", gap_id: "g2" }, { span_id: null, bucket: "unattributed", ...at(9n, 10n), reason: "unexplained" },
		],
		path_span_ids: ["call", "work"],
		totals_ns: { useful_execution: 3n, waiting_tool: 0n, waiting_queue: 0n, waiting_nested: 3n, unattributed: 4n },
		unattributed: [{ ...at(6n, 7n), reason: "unexplained" }, { ...at(7n, 9n), reason: "declared:sleep", gap_id: "g2" }, { ...at(9n, 10n), reason: "unexplained" }],
		declared_gap_overlaps: [{ gap_id: "g1", reason: "loss", span_ids: ["work", "call"], overlap_ns: 2n }],
		declared_gaps, notes: ["n"],
		spans: [
			{ ...spans[0]!, depth: 0, on_critical_path: true, critical_ns: 3n }, { ...spans[1]!, depth: 1, on_critical_path: true, critical_ns: 3n },
			{ ...spans[2]!, depth: 0, on_critical_path: false, critical_ns: 0n },
		],
	});
});

test("a file beyond what the JSON engine can hold is refused in words", () => {
	const deep = (inside: string) => traceText("[0, 1]", "0", "1").replace('"notes"', `"extra":${inside},"notes"`);
	assert.throws(() => parseTraceJson(deep("[".repeat(200_000) + "]".repeat(200_000))), /nested too deeply or holds a value that is too long/);
	assert.equal(parseTraceJson(deep("9".repeat(400_000))).trace_id, "7");
});

const traceText = (window: string, start: string, end: string) => `{"format":"traceglass-wait/0.1","origin":"a \\"quoted\\" 1.5","trace_id":"7","window_ns":${window},
	"spans":[{"id":"s","parent_id":null,"name":"12 3e4 \\\\","category":"execution","start_ns":${start},"end_ns":${end}}],"declared_gaps":[],"notes":["9"]}`;

test("epoch times one nanosecond apart stay exact without JSON.parse source support", (t) => {
	// Older WebKit calls the reviver without its third argument.
	const parse = JSON.parse.bind(JSON);
	t.mock.method(JSON, "parse", (text: string, reviver?: (key: string, value: unknown) => unknown) => parse(text, reviver && ((key: string, value: unknown) => reviver(key, value))));
	const trace = parseTraceJson(traceText("[1767000000123456788, 1767000000123456790]", "1767000000123456789", "1767000000123456790"));
	assert.deepEqual([trace.origin, trace.trace_id, trace.spans[0]!.name, trace.notes], ['a "quoted" 1.5', "7", "12 3e4 \\", ["9"]]);
	const result = analyze(trace);
	assert.deepEqual([result.wall_clock_ns, result.totals_ns.useful_execution, result.totals_ns.unattributed], [2n, 1n, 1n]);
});

test("a time that is not a whole number is refused, even when rounding would hide it", () => {
	assert.equal(0.99999999999999999, 1);
	for (const end of ["0.99999999999999999", "1.0", "1e0", "10E-1", '"1"', "null", "true"]) {
		assert.throws(() => parseTraceJson(traceText(`[0, ${end}]`, "0", "1")), /integer nanoseconds required/, end);
		assert.throws(() => parseTraceJson(traceText("[0, 1]", "0", end)), /integer nanoseconds required/, end);
	}
	for (const end of ["01", "1.", "+1", "--1", "1 2", "NaN"]) assert.throws(() => parseTraceJson(traceText("[0, 1]", "0", end)), SyntaxError, end);
	assert.equal(parseTraceJson(traceText("[-0, 1]", "0", "1")).window_ns[0], 0n);
	const object = JSON.parse(traceText("[0, 1]", "0", "1")) as { window_ns: unknown[] };
	assert.equal(traceFromObject(object).window_ns[1], 1n);
	object.window_ns[1] = 2 ** 53;
	assert.throws(() => traceFromObject(object), /integer nanoseconds required/);
});

/** The rules as written at the top of critical-path.ts, applied by looking at every sibling at every step. Slow, and easy to check. */
function pathByTheRules(trace: Trace): Segment[] {
	const parts: Segment[] = [];
	const walk = (owner: Span | null, lo: bigint, hi: bigint): void => {
		const own = (start_ns: bigint, end_ns: bigint) => { if (end_ns > start_ns) parts.unshift({ span_id: owner?.id ?? null, category: owner?.category ?? null, start_ns, end_ns }); };
		let t = hi;
		while (t > lo) {
			const cap = (span: Span) => (span.end_ns < t ? span.end_ns : t);
			const [best] = trace.spans.filter((span) => span.parent_id === (owner?.id ?? null) && span.start_ns < t && span.end_ns > lo && span.end_ns > span.start_ns)
				.sort((a, b) => Number(cap(b) - cap(a)) || Number(b.start_ns - a.start_ns) || compareIds(a.id, b.id));
			if (!best) { own(lo, t); return; }
			const end = cap(best);
			own(end, t);
			walk(best, best.start_ns, end);
			t = best.start_ns;
		}
	};
	walk(null, ...trace.window_ns);
	return parts.reduce<Segment[]>((joined, part) => {
		const last = joined.at(-1);
		if (last && last.span_id === part.span_id) last.end_ns = part.end_ns; else joined.push({ ...part });
		return joined;
	}, []);
}

/** Label every single nanosecond, then join neighbours that carry the same label. */
function gapsByTheNanosecond(segments: readonly Segment[], gaps: readonly DeclaredGap[]): PathPart[] {
	const parts: PathPart[] = [];
	for (const segment of segments) {
		for (let at = segment.start_ns; at < segment.end_ns; at++) {
			const gap = segment.span_id === null ? gaps.find((g) => g.start_ns <= at && at < g.end_ns) : undefined;
			const reason = segment.span_id !== null ? undefined : gap ? `declared:${gap.reason}` : "unexplained";
			const last = parts.at(-1);
			if (last && last.span_id === segment.span_id && last.reason === reason && last.gap_id === gap?.id) { last.end_ns = at + 1n; continue; }
			parts.push({ span_id: segment.span_id, bucket: "unattributed", start_ns: at, end_ns: at + 1n, ...(reason ? { reason } : {}), ...(gap ? { gap_id: gap.id } : {}) });
		}
	}
	return parts;
}

function randomTrace(random: (below: number) => number): Trace {
	const size = 4 + random(30);
	const spans: Span[] = [];
	for (let i = random(14); i > 0; i--) {
		const parent = random(3) ? undefined : spans[random(spans.length || 1)];
		const [lo, hi] = parent ? [Number(parent.start_ns), Number(parent.end_ns)] : [0, size];
		const start = lo + random(hi - lo + 1);
		spans.push({ id: `${"zyxab"[random(5)]}${i}`, parent_id: parent?.id ?? null, name: "n", category: CATEGORIES[random(4)]!, start_ns: BigInt(start), end_ns: BigInt(start + random(hi - start + 1)) });
	}
	const gaps: DeclaredGap[] = [];
	for (let at = random(6); at < size;) {
		const end = Math.min(size, at + 1 + random(5));
		gaps.push({ id: `g${at}`, start_ns: BigInt(at), end_ns: BigInt(end), reason: ["loss", "sleep"][random(2)]! });
		at = end + random(4);
	}
	return { origin: "made up", trace_id: "t", window_ns: [0n, BigInt(size)], spans, declared_gaps: random(2) ? gaps : gaps.reverse(), notes: [] };
}

test("3,000 made-up traces give what the written rules give", () => {
	let seed = 11;
	const random = (below: number) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return Math.floor(seed / 2147483648 * below); };
	let ties = 0;
	for (let round = 0; round < 3000; round++) {
		const trace = randomTrace(random);
		const about = `round ${round}`;
		const segments = criticalPath(trace);
		assert.deepEqual(segments, pathByTheRules(trace), about);
		const bare = splitGaps(segments, trace.declared_gaps).map((part) => ({ ...part, bucket: "unattributed" }));
		assert.deepEqual(bare, gapsByTheNanosecond(segments, trace.declared_gaps), about);
		const overlaps = trace.declared_gaps.flatMap((gap) => {
			const inside = segments.filter((s) => s.span_id !== null && s.start_ns < gap.end_ns && s.end_ns > gap.start_ns);
			const ns = inside.reduce((sum, s) => { for (let at = s.start_ns; at < s.end_ns; at++) if (gap.start_ns <= at && at < gap.end_ns) sum++; return sum; }, 0n);
			return inside.length ? [{ gap_id: gap.id, reason: gap.reason, span_ids: [...new Set(inside.map((s) => s.span_id))], overlap_ns: ns }] : [];
		});
		assert.deepEqual(declaredGapOverlaps(segments, trace.declared_gaps), overlaps, about);
		analyze(trace);
		ties += Number(trace.spans.some((a, i) => trace.spans.some((b, j) => i < j && a.parent_id === b.parent_id && a.start_ns === b.start_ns && a.end_ns === b.end_ns && a.end_ns > a.start_ns)));
	}
	assert.ok(ties > 150, `only ${ties} rounds had an exact tie`);
});

test("twice the spans or gaps is about twice the work, not four times", () => {
	const shapes: Record<string, (n: number) => [Array<[number, number]>, Array<[number, number]>]> = {
		"one after another": (n) => [Array.from({ length: n }, (_, i) => [2 * i, 2 * i + 1]), []],
		"all overlapping": (n) => [Array.from({ length: n }, (_, i) => [i, 2 * n]), []],
		"nested decoys": (n) => [Array.from({ length: n }, (_, i) => [i, 2 * n - i]), []],
		"all at once": (n) => [Array.from({ length: n }, () => [0, 2 * n]), []],
		"gaps over nothing": (n) => [[], Array.from({ length: n }, (_, i) => [2 * i, 2 * i + 1])],
		"gaps between spans": (n) => [Array.from({ length: n }, (_, i) => [2 * i, 2 * i + 1]), Array.from({ length: n }, (_, i) => [2 * i + 1, 2 * i + 2])],
		"gaps over spans": (n) => [Array.from({ length: n }, (_, i) => [2 * i, 2 * i + 2]), Array.from({ length: n }, (_, i) => [2 * i + 1, 2 * i + 2])],
	};
	for (const [name, shape] of Object.entries(shapes)) {
		// Counting how often a time is read gives the same answer on every machine, unlike a stopwatch.
		const work = (n: number) => {
			let reads = 0;
			const timed = <T extends object>(item: T, [start, end]: [number, number]) => Object.defineProperties(item, {
				start_ns: { enumerable: true, get: () => { reads++; return BigInt(start); } }, end_ns: { enumerable: true, get: () => { reads++; return BigInt(end); } },
			}) as T & { start_ns: bigint; end_ns: bigint };
			const [spans, gaps] = shape(n);
			const result = analyze({
				origin: "o", trace_id: "t", window_ns: [0n, BigInt(2 * n)], notes: [],
				spans: spans.map((at, i) => timed({ id: `s${i}`, parent_id: null, name: "n", category: "execution" as const }, at)),
				declared_gaps: gaps.map((at, i) => timed({ id: `g${i}`, reason: "r" }, at)),
			});
			assert.equal(result.wall_clock_ns, BigInt(2 * n));
			return reads;
		};
		const ratio = work(4000) / work(2000);
		assert.ok(ratio < 2.5, `${name}: ${ratio.toFixed(2)} times the reads`);
	}
});

// Optional full parity check against the reference engine (private repo, so only when a checkout is given).
// The reference engine's file also carries `format` and `limits`, two constants that describe the file. This engine returns only what it computes.
test("every computed field equals the Python engine for all 25 examples, plain and epoch-shifted; format and limits are left to the file writer", { skip: !process.env.TRACEGLASS_ROOT }, () => {
	const out = realpathSync(mkdtempSync(join(tmpdir(), "wait-parity-")));
	try {
		for (const by of [0n, EPOCH_SHIFT]) {
			for (const name of names) {
				const trace = shifted(load(name), by);
				const file = join(out, `${by}-${name}`);
				const doc = JSON.parse(load(name)) as Record<string, unknown>;
				const text = JSON.stringify({ ...doc, expected: undefined, window_ns: trace.window_ns.map(String), spans: trace.spans.map((s) => ({ ...s, start_ns: s.start_ns.toString(), end_ns: s.end_ns.toString() })), declared_gaps: trace.declared_gaps.map((g) => ({ ...g, start_ns: g.start_ns.toString(), end_ns: g.end_ns.toString() })) })
					.replace(/"(start_ns|end_ns)":"(\d+)"/g, '"$1":$2').replace(/"window_ns":\["(\d+)","(\d+)"\]/, '"window_ns":[$1,$2]');
				writeFileSync(file, text);
				const result = spawnSync(process.env.TRACEGLASS_PYTHON ?? "python3", ["-m", "traceglass.wait_anatomy", "analyze", file, "--json", file + ".out"], { cwd: process.env.TRACEGLASS_ROOT, env: { ...process.env, PYTHONPATH: process.env.TRACEGLASS_ROOT }, encoding: "utf8" });
				assert.equal(result.status, 0, `${name}: ${result.stderr}`);
				const python = exactJson(readFileSync(file + ".out", "utf8")) as Record<string, unknown>;
				assert.ok(typeof python.format === "string" && Array.isArray(python.limits));
				delete python.format; delete python.limits;
				for (const span of python.spans as Array<{ depth: unknown }>) span.depth = Number(span.depth);
				assert.deepEqual(plain(analyze(parseTraceJson(text))), JSON.parse(JSON.stringify(python, (_k, v) => (typeof v === "bigint" ? v.toString() : v))), `${name} shift ${by}`);
			}
		}
	} finally { rmSync(out, { recursive: true, force: true }); }
});
