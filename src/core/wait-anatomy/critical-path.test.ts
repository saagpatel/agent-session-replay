import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { analyze, BUCKETS, compareIds, parseTraceJson, type Analysis, type Trace } from "./critical-path.ts";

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
});

// Optional full parity check against the reference engine (private repo, so only when a checkout is given).
test("full output equals the Python engine for all 25 examples, plain and epoch-shifted", { skip: !process.env.TRACEGLASS_ROOT }, () => {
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
				delete python.format; delete python.limits;
				for (const span of python.spans as Array<{ depth: unknown }>) span.depth = Number(span.depth);
				assert.deepEqual(plain(analyze(parseTraceJson(text))), JSON.parse(JSON.stringify(python, (_k, v) => (typeof v === "bigint" ? v.toString() : v))), `${name} shift ${by}`);
			}
		}
	} finally { rmSync(out, { recursive: true, force: true }); }
});
