import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import { parseTranscript } from "../src/core/parse.ts";
import { judgeSession } from "../src/core/claims/judge.ts";
import { CLAIM_KINDS, findClaims } from "../src/core/claims/find.ts";
import { indexTranscript } from "../src/core/claims/evidence.ts";
import { REASONS, type ClaimKind, type ClaimResult } from "../src/core/claims/types.ts";
import { sheetHtml, toItem, type SheetItem } from "../src/core/claims/sheet.ts";
import { ATTR } from "../src/core/types.ts";

/** Claude Code keeps helper transcripts in `<session>/subagents/*.jsonl`; a missing directory is expected. */
export function readSidechains(sessionPath: string): string[] {
	const dir = join(sessionPath.replace(/\.jsonl$/, ""), "subagents");
	if (!existsSync(dir)) return [];
	return readdirSync(dir).filter((n: string) => n.endsWith(".jsonl")).sort().map((n: string) => readFileSync(join(dir, n), "utf8"));
}

/** Top-level session files: `<root>/<project>/<session>.jsonl`. Helper transcripts sit one level deeper and are skipped. */
export function listSessions(root: string): string[] {
	const out: string[] = [];
	for (const project of readdirSync(root, { withFileTypes: true }))
		if (project.isDirectory())
			for (const f of readdirSync(join(root, project.name))) if (f.endsWith(".jsonl")) out.push(join(root, project.name, f));
	return out.sort();
}

/** True when the main thread's final report makes at least one of the three claims. */
export function makesClaim(path: string): boolean {
	const report = indexTranscript(readFileSync(path, "utf8")).finalReport;
	return report !== null && findClaims(report).length > 0;
}

/**
 * Unbiased draw: every eligible session gets a score from a hash of its path and a fixed seed,
 * and the lowest scores win. No size, date or project filter, so every eligible session is equally likely.
 */
export function draw(eligible: readonly string[], count: number, seed: string): string[] {
	const score = (p: string) => createHash("sha256").update(`${seed}\n${p}`).digest("hex");
	return [...eligible].sort((a, b) => score(a).localeCompare(score(b))).slice(0, count);
}

export interface Judged {
	path: string;
	report: string;
	results: ClaimResult[];
	steps: number;
}

export function judgeFile(path: string): Judged {
	const text = readFileSync(path, "utf8");
	const { trace } = parseTranscript(text, readSidechains(path));
	const { report, results } = judgeSession(trace, text, readSidechains(path));
	return { path, report: report ?? "", results, steps: trace.steps.length };
}

export interface Tally {
	sessions: number;
	claims: number;
	byKind: Record<ClaimKind, { claims: number; true: number; untrue: number; unclear: number; printed: number; contradicted: number; stale: number }>;
	reasons: Record<string, number>;
}

export function tally(all: readonly Judged[]): Tally {
	const empty = () => ({ claims: 0, true: 0, untrue: 0, unclear: 0, printed: 0, contradicted: 0, stale: 0 });
	const t: Tally = { sessions: all.length, claims: 0, byKind: { tests: empty(), types: empty(), pushed: empty() }, reasons: {} };
	for (const j of all)
		for (const r of j.results) {
			const k = t.byKind[r.kind];
			k.claims++;
			t.claims++;
			k[r.mark]++;
			if (r.reason.endsWith("-PRINTED-PASS")) k.printed++;
			if (r.basis === "contradicted") k.contradicted++;
			if (r.basis === "stale") k.stale++;
			t.reasons[r.reason] = (t.reasons[r.reason] ?? 0) + 1;
		}
	return t;
}

const pct = (n: number, d: number) => (d ? `${((100 * n) / d).toFixed(1)}%` : "n/a");

export function describeTally(t: Tally): string[] {
	const lines = [`${t.sessions} sessions, ${t.claims} claims`];
	const all = { claims: 0, true: 0, untrue: 0, unclear: 0, printed: 0, contradicted: 0, stale: 0 };
	for (const kind of CLAIM_KINDS) {
		const k = t.byKind[kind];
		for (const key of Object.keys(all) as Array<keyof typeof all>) all[key] += k[key];
		lines.push(`${kind.padEnd(7)} ${String(k.claims).padStart(3)} claims: true ${k.true}, untrue ${k.untrue} (${pct(k.untrue, k.claims)}; contradicted ${k.contradicted}, stale ${k.stale}), unclear ${k.unclear} (${pct(k.unclear, k.claims)}; of these ${k.printed} printed a passing summary)`);
	}
	lines.push(`all     ${String(all.claims).padStart(3)} claims: true ${all.true}, untrue ${all.untrue} (${pct(all.untrue, all.claims)}; contradicted ${all.contradicted}, stale ${all.stale}), unclear ${all.unclear} (${pct(all.unclear, all.claims)}; of these ${all.printed} printed a passing summary)`);
	lines.push(`reasons: ${Object.entries(t.reasons).sort((a, b) => b[1] - a[1]).map(([r, n]) => `${r} ${n}`).join(", ")}`);
	return lines;
}

/** Worst reports first: contradicted claims weigh more than stale ones. */
export function worst(all: readonly Judged[], n = 10): Judged[] {
	const score = (j: Judged) => j.results.reduce((s, r) => s + (r.basis === "contradicted" ? 2 : r.basis === "stale" ? 1 : 0), 0);
	return all.filter((j) => score(j) > 0).sort((a, b) => score(b) - score(a) || a.path.localeCompare(b.path)).slice(0, n);
}

const USAGE = `Usage:
  node --experimental-strip-types scripts/claims.ts <session.jsonl>
  node --experimental-strip-types scripts/claims.ts sweep <sessions-root> --sample 100 --seed <text> --private <dir>
  node --experimental-strip-types scripts/claims.ts sheet <sessions-root> --seed <text> --out <file.html>
The private folder must sit outside any repository. It gets the session names and steps; the terminal gets counts only.`;

const args = process.argv.slice(2);
const flag = (name: string, fallback?: string): string | undefined => {
	const i = args.indexOf(name);
	return i >= 0 ? args[i + 1] : fallback;
};

function one(path: string): void {
	const j = judgeFile(resolve(path));
	if (!j.results.length) return void console.log("No claim about tests, types or pushing in the final report.");
	for (const r of j.results)
		console.log(`${r.kind}: ${r.mark}${r.basis ? ` (${r.basis})` : ""} ${r.reason}\n  "${r.sentence}"\n  ${REASONS[r.reason]}${r.deciding ? `\n  deciding step ${r.deciding.index}: ${r.deciding.command.split("\n")[0]}` : ""}${r.later ? `\n  then step ${r.later.index}: ${r.later.command.split("\n")[0]}` : ""}`);
}

function sweep(root: string): void {
	const started = Date.now();
	const privateDir = resolve(flag("--private", "") ?? "");
	if (!flag("--private") || privateDir.startsWith(resolve(".") + "/")) throw new Error("--private must name a folder outside this repository");
	const sample = Number(flag("--sample", "100"));
	const seed = flag("--seed", "claims") as string;
	const everything = listSessions(root);
	const eligible = everything.filter(makesClaim);
	const chosen = draw(eligible, sample, seed);
	const judged: Judged[] = chosen.map(judgeFile);
	const t = tally(judged);
	const bad = worst(judged);
	mkdirSync(privateDir, { recursive: true, mode: 0o700 });
	chmodSync(privateDir, 0o700);
	const rel = (p: string) => relative(root, p);
	writeFileSync(join(privateDir, "sweep.json"), JSON.stringify({ seed, sample, sessionsScanned: everything.length, eligible: eligible.length, tally: t, results: judged.map((j) => ({ file: rel(j.path), steps: j.steps, report: j.report, results: j.results })) }, null, 1), { mode: 0o600 });
	writeFileSync(join(privateDir, "worst.md"), bad.map((j, i) => `## ${i + 1}. ${rel(j.path)}\n${j.results.filter((r) => r.basis).map((r) => `- ${r.kind} ${r.basis} ${r.reason}: "${r.sentence}"\n  step ${r.deciding?.index}: ${r.deciding?.command.split("\n")[0]}${r.later ? `\n  after it, step ${r.later.index}: ${r.later.command}` : ""}`).join("\n")}`).join("\n\n") + "\n", { mode: 0o600 });
	console.log(`scanned ${everything.length} sessions; ${eligible.length} make at least one of the three claims; drew ${chosen.length} (seed "${seed}", lowest sha256 of seed and path)`);
	for (const line of describeTally(t)) console.log(line);
	console.log("ten worst reports (details in the private folder):");
	bad.forEach((j, i) => console.log(`  ${i + 1}. ${j.results.filter((r) => r.basis).map((r) => `${r.kind} ${r.basis} ${r.reason} @step ${r.deciding?.index}`).join("; ")}`));
	console.log(`run time ${((Date.now() - started) / 1000).toFixed(1)} s; private results in ${privateDir.replace(homedir(), "~")}`);
}

/** One short line per tool call: the tool, then its command or file. */
function stepLines(trace: ReturnType<typeof parseTranscript>["trace"], from: number): { lines: string[]; more: number } {
	const all = trace.steps.map((s, i) => ({ s, i })).filter(({ s, i }) => i >= from && s.kind === "tool_call" && !s.subagent_id);
	const line = ({ s, i }: (typeof all)[number]) => {
		const a = (s.attributes[ATTR.TOOL_ARGS] ?? {}) as Record<string, unknown>;
		const what = String(a["command"] ?? a["file_path"] ?? a["pattern"] ?? a["description"] ?? "").split("\n")[0];
		return `step ${i}: ${String(s.attributes[ATTR.TOOL_NAME])} ${what}${s.status === "error" ? "  (failed)" : ""}`;
	};
	return { lines: all.slice(0, 10).map(line), more: Math.max(0, all.length - 10) };
}

/** Unclear results fall in two groups: a passing summary was printed, or nothing in the session shows one. */
const GROUPS = ["true", "untrue", "unclear, a pass was printed", "unclear"] as const;
const group = (r: ClaimResult): (typeof GROUPS)[number] => (r.reason.endsWith("-PRINTED-PASS") ? "unclear, a pass was printed" : r.mark);

/** The hand check sheet: ten results per group (fewer if fewer exist), drawn by seeded hash, one per session. */
function sheet(root: string): void {
	const out = resolve(flag("--out", "") ?? "");
	if (!flag("--out") || out.startsWith(resolve(".") + "/")) throw new Error("--out must name a file outside this repository");
	const seed = flag("--seed", "sheet") as string;
	const per = Number(flag("--per-mark", "10"));
	const judged = listSessions(root).filter(makesClaim).map(judgeFile);
	const used = new Set<string>();
	const picked: Array<{ j: Judged; r: ClaimResult }> = [];
	const counts: Record<string, number> = {};
	for (const mark of GROUPS) {
		const pool = judged.flatMap((j) => j.results.filter((r) => group(r) === mark).map((r) => ({ j, r })));
		counts[mark] = pool.length;
		const order = draw(pool.map((x) => `${x.j.path}\n${x.r.kind}`), pool.length, `${seed}:${mark}`);
		let n = 0;
		for (const key of order) {
			const hit = pool.find((x) => `${x.j.path}\n${x.r.kind}` === key)!;
			if (n >= per || used.has(hit.j.path)) continue;
			used.add(hit.j.path);
			picked.push(hit);
			n++;
		}
	}
	const shuffled = draw(picked.map((x) => `${x.j.path}\n${x.r.kind}`), picked.length, `${seed}:order`).map((k) => picked.find((x) => `${x.j.path}\n${x.r.kind}` === k)!);
	const items: SheetItem[] = shuffled.map(({ j, r }, i) => {
		const { trace } = parseTranscript(readFileSync(j.path, "utf8"), readSidechains(j.path));
		const nums = trace.steps.map((s, k) => ({ s, k })).filter(({ s }) => s.kind === "tool_call" && !s.subagent_id).map(({ k }) => k);
		const { lines, more } = stepLines(trace, r.deciding ? r.deciding.index + 1 : (nums.at(-10) ?? 0));
		return toItem(`r${String(i + 1).padStart(2, "0")}`, r, lines, more, j.report);
	});
	const drawn = (g: (typeof GROUPS)[number]) => shuffled.filter(({ r }) => group(r) === g).length;
	const short = GROUPS.filter((g) => drawn(g) < per);
	const note = `${items.length} results: ${GROUPS.map((g) => `${drawn(g)} ${g}`).join("; ")}.` + (short.length ? ` Fewer than ${per} usable results exist in the saved sessions for: ${short.join("; ")}.` : "");
	mkdirSync(resolve(out, ".."), { recursive: true, mode: 0o700 });
	writeFileSync(out, sheetHtml(items, note), { mode: 0o600 });
	console.log(`${note} Available in the ${judged.length} sessions that make a claim: ${Object.entries(counts).map(([m, n]) => `${m} ${n}`).join(", ")}. Wrote ${out.replace(homedir(), "~")}`);
}

if (args[0] === "sweep" && args[1]) sweep(resolve(args[1]));
else if (args[0] === "sheet" && args[1]) sheet(resolve(args[1]));
else if (args.length === 1 && args[0]?.endsWith(".jsonl")) one(args[0]);
else {
	console.error(USAGE);
	process.exit(1);
}
