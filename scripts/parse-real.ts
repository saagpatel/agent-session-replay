/**
 * Read-only smoke: auto-detect the harness (Claude Code or Codex), parse a real
 * transcript, and print a derived summary + ranked findings. Never mutates the
 * transcript; reads only. Verifies the parsers survive the messy reality of a
 * full session before we trust them.
 *
 *   npm run parse:real -- ~/.claude/projects/<encoded>/<session>.jsonl
 *   npm run parse:real -- ~/.codex/archived_sessions/rollout-*.jsonl
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { detect } from "../src/core/detect/engine.ts";
import { alsoReports, endingTold, linesSkipped, noFindings } from "../src/core/integrity.ts";
import { parseTranscript } from "../src/core/parse.ts";
import { ATTR, type Step } from "../src/core/types.ts";

const path = process.argv[2];
if (!path) {
	console.error("usage: npm run parse:real -- <transcript.jsonl>");
	process.exit(1);
}

const mainText = readFileSync(path, "utf8");
const subDir = join(path.replace(/\.jsonl$/, ""), "subagents");
const subTexts = existsSync(subDir)
	? readdirSync(subDir)
			.filter((f) => f.endsWith(".jsonl"))
			.map((f) => readFileSync(join(subDir, f), "utf8"))
	: [];

const { harness, trace } = parseTranscript(mainText, subTexts);

const num = (s: Step, k: string): number =>
	typeof s.attributes[k] === "number" ? (s.attributes[k] as number) : 0;
const tally = <T extends string | undefined>(
	items: T[],
): Record<string, number> => {
	const out: Record<string, number> = {};
	for (const i of items) if (i) out[i] = (out[i] ?? 0) + 1;
	return out;
};

const byKind = tally(trace.steps.map((s) => s.kind));
const guardTrips = trace.steps.filter((s) => s.attributes[ATTR.GUARD_TRIPPED]);
const staleReads = trace.steps.filter(
	(s) => s.attributes[ATTR.STALE_READ],
).length;
const hookDenies = trace.steps.filter(
	(s) => s.kind === "hook" && s.attributes[ATTR.HOOK_VERDICT] === "deny",
).length;
const errors = trace.steps.filter((s) => s.status === "error").length;
const subagents = new Set(trace.steps.map((s) => s.subagent_id).filter(Boolean))
	.size;

let inTok = 0;
let outTok = 0;
let cacheRead = 0;
for (const s of trace.steps) {
	if (s.kind !== "llm") continue;
	inTok += num(s, ATTR.INPUT_TOKENS);
	outTok += num(s, ATTR.OUTPUT_TOKENS);
	cacheRead += num(s, ATTR.CACHE_READ_TOKENS);
}

const total = [mainText, ...(harness === "codex" ? [] : subTexts)]
	.flatMap((text) => text.split("\n"))
	.filter((line) => line.trim()).length;
const notUnderstood = linesSkipped(trace);

console.log("=== Agent Session Replay :: real transcript smoke ===");
console.log(
	"lines          :",
	`${total} non-blank, ${total - notUnderstood} read, ${notUnderstood} not understood`,
	`(${trace.malformed_lines ?? 0} unparsed, ${trace.unsupported_records ?? 0} unsupported, ${trace.unknown_lines ?? 0} unknown kind)`,
);
console.log("file           :", path.split("/").slice(-2).join("/"));
console.log("harness sniff  :", harness);
console.log("run_id         :", trace.run.run_id);
console.log(
	"harness/version:",
	trace.run.harness.name,
	trace.run.harness.version,
);
console.log("model          :", trace.run.model);
console.log("span           :", trace.run.started_at, "->", trace.run.ended_at);
const ending = endingTold(trace);
console.log("outcome        :", ending.value, ending.sub ? `(${ending.sub})` : "");
console.log("total steps    :", trace.steps.length);
console.log("steps by kind  :", JSON.stringify(byKind));
console.log("subagents      :", subagents);
console.log("tool errors    :", errors);
console.log(
	"guard trips    :",
	guardTrips.length,
	JSON.stringify(
		tally(guardTrips.map((s) => String(s.attributes[ATTR.GUARD_NAME]))),
	),
);
console.log("stale reads    :", staleReads);
console.log("hook denials   :", hookDenies);
console.log(
	"tokens in/out  :",
	inTok.toLocaleString(),
	"/",
	outTok.toLocaleString(),
);
console.log("cache-read tok :", cacheRead.toLocaleString());

const findings = detect(trace);
console.log("\n=== ranked findings (where it went wrong) ===");
if (alsoReports(trace)) console.log(alsoReports(trace));
if (findings.length === 0) {
	console.log(noFindings(trace));
} else {
	const mark = {
		critical: "[CRIT]",
		warning: "[WARN]",
		info: "[INFO]",
	} as const;
	for (const f of findings) {
		console.log(
			`${mark[f.severity]} ${f.title}  (${f.step_ids.length} step${f.step_ids.length === 1 ? "" : "s"})`,
		);
	}
}
