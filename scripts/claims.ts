import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseTranscript } from "../src/core/parse.ts";
import { CLAIM_KINDS } from "../src/core/claims/find.ts";
import { judgeSession } from "../src/core/claims/judge.ts";
import { GROUPS, groupOf, sheetHtml, toItem } from "../src/core/claims/sheet.ts";
import type { ClaimResult } from "../src/core/claims/types.ts";
import { ATTR, type Trace } from "../src/core/types.ts";
import { readSession } from "./session-files.ts";

/** The terminal gets marks, reasons, step numbers and counts. Text from a session goes only into the sheet. */
const USAGE = `Usage:
  node --experimental-strip-types scripts/claims.ts <session.jsonl>
  node --experimental-strip-types scripts/claims.ts count <sessions-folder>
  node --experimental-strip-types scripts/claims.ts sheet <sessions-folder> --out <file.html>
<sessions-folder> holds one folder per project with session files in it. The sheet holds text from your sessions, so its file must be new and outside any repository.`;

interface Judged { path: string; report: string; results: ClaimResult[]; trace: Trace }

function judgeFile(path: string): Judged {
	const { main, helpers } = readSession(path);
	const { trace } = parseTranscript(main, helpers);
	const { report, results } = judgeSession(trace, [main, ...helpers].join("\n"));
	return { path, report: report ?? "", results, trace };
}

/** Every session that makes a claim, handed on one at a time so that a large folder fits in memory. */
function eachClaim(root: string, use: (session: Judged) => void): void {
	let read = 0, failed = 0, claiming = 0;
	for (const project of readdirSync(root, { withFileTypes: true })) {
		if (!project.isDirectory()) continue;
		for (const file of readdirSync(join(root, project.name), { withFileTypes: true })) {
			if (!file.isFile() || !file.name.endsWith(".jsonl")) continue;
			try {
				const session = judgeFile(join(root, project.name, file.name));
				read++;
				if (session.results.length) { claiming++; use(session); }
			} catch { failed++; }
		}
	}
	console.log(`${read} sessions read, ${claiming} make at least one of the three claims.${failed ? ` ${failed} could not be read.` : ""}`);
}

const tally = (names: readonly string[]) => [...new Set(names)].map((name) => [name, names.filter((n) => n === name).length] as const).sort((a, b) => b[1] - a[1]).map(([name, n]) => `${name} ${n}`).join(", ");

function count(root: string): void {
	const all: ClaimResult[] = [];
	eachClaim(root, ({ results }) => all.push(...results));
	for (const kind of [...CLAIM_KINDS, undefined]) {
		const some = all.filter((r) => !kind || r.kind === kind), of = (test: (r: ClaimResult) => boolean) => some.filter(test).length;
		console.log(`${(kind ?? "all").padEnd(7)}${String(some.length).padStart(5)} claims: true ${of((r) => r.mark === "true")}, untrue ${of((r) => r.mark === "untrue")} (contradicted ${of((r) => r.basis === "contradicted")}, edited or committed after ${of((r) => r.basis === "stale")}), unclear ${of((r) => r.mark === "unclear")} (a good result is shown for ${of((r) => groupOf(r) === GROUPS[2])})`);
	}
	if (all.length) console.log(`reasons: ${tally(all.map((r) => r.reason))}`);
}

/** The main agent's next calls, one short line each. */
function stepsAfter(trace: Trace, from: number): { lines: string[]; more: number } {
	const all = trace.steps.flatMap((s, i) => (i > from && s.kind === "tool_call" && !s.subagent_id ? [{ s, i }] : []));
	const lines = all.slice(0, 10).map(({ s, i }) => {
		const a = (s.attributes[ATTR.TOOL_ARGS] ?? {}) as Record<string, unknown>;
		return `step ${i}: ${String(s.attributes[ATTR.TOOL_NAME])} ${String(a["command"] ?? a["cmd"] ?? a["file_path"] ?? a["pattern"] ?? a["description"] ?? "").split("\n")[0]}${s.status === "error" ? "  (failed)" : ""}`;
	});
	return { lines, more: Math.max(0, all.length - 10) };
}

const PER_GROUP = 10;
/** Up to ten results per group, drawn by a hash of the path, so size, date and project play no part. */
function sheet(root: string, out: string): void {
	const file = resolve(out);
	let folder = dirname(file);
	while (!existsSync(folder)) folder = dirname(folder);
	for (let at = realpathSync(folder); ; at = dirname(at)) {
		if (existsSync(join(at, ".git"))) throw new Error("--out must name a file outside any repository");
		if (at === dirname(at)) break;
	}
	const pools = new Map(GROUPS.map((group) => [group, [] as Array<{ score: string; item: ReturnType<typeof toItem> }>]));
	eachClaim(root, ({ path, report, results, trace }) => {
		for (const r of results) {
			const { lines, more } = r.deciding ? stepsAfter(trace, r.deciding.index) : { lines: [], more: 0 }, pool = pools.get(groupOf(r))!;
			pool.push({ score: createHash("sha256").update(`${path}\n${r.kind}`).digest("hex"), item: toItem("", r, lines, more, report) });
			pool.sort((a, b) => (a.score < b.score ? -1 : 1)).splice(PER_GROUP);
		}
	});
	const items = [...pools.values()].flat().sort((a, b) => (a.score.slice(8) < b.score.slice(8) ? -1 : 1)).map(({ item }, i) => ({ ...item, id: `r${String(i + 1).padStart(2, "0")}` }));
	const note = `${items.length} results: ${GROUPS.map((group) => `${pools.get(group)!.length} ${group}`).join("; ")}.`;
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	writeFileSync(file, sheetHtml(items, note), { mode: 0o600, flag: "wx" });
	console.log(`${note} The sheet is written.`);
}

const args = process.argv.slice(2);
try {
	if (args.length === 2 && args[0] === "count") count(resolve(args[1]!));
	else if (args.length === 4 && args[0] === "sheet" && args[2] === "--out") sheet(resolve(args[1]!), args[3]!);
	else if (args.length === 1 && args[0]!.endsWith(".jsonl")) {
		const { results } = judgeFile(resolve(args[0]!));
		if (!results.length) console.log("The final report makes no plain claim about tests, types or a push.");
		for (const r of results) console.log(`${r.kind}: ${r.mark}${r.basis ? ` (${r.basis === "stale" ? "edited or committed after" : r.basis})` : ""}. ${r.why}${r.deciding && r.deciding.index >= 0 ? ` Deciding step: ${r.deciding.index}.` : ""}${r.later && r.later.index >= 0 ? ` Then step ${r.later.index}.` : ""}`);
	} else throw new Error(USAGE);
} catch (error) {
	// A system error's text holds a path, so only its code is shown.
	const { code, message } = error as NodeJS.ErrnoException;
	console.error(code === "EEXIST" ? "The file for --out exists already." : code ? `Cannot read or write: ${code}` : message);
	process.exit(1);
}
