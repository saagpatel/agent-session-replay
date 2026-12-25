import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from "node:fs";
import { resolve, join } from "node:path";
import { mainFirst, parseTranscript } from "../src/core/parse.ts";
import { toWaitTrace } from "../src/core/wait-anatomy/export.ts";
import { measureSession } from "../src/core/wait-anatomy/time-strip.ts";

/** Claude Code keeps subagent transcripts in `<session>/subagents/*.jsonl`; a missing directory is expected. */
function readSidechains(sessionPath: string): string[] {
	const subDir = join(sessionPath.replace(/\.jsonl$/, ""), "subagents");
	if (!existsSync(subDir)) return [];
	return readdirSync(subDir)
		.filter((name) => name.endsWith(".jsonl"))
		.sort()
		.map((name) => readFileSync(join(subDir, name), "utf8"));
}

const args = process.argv.slice(2);
if (args.length !== 3 || args[1] !== "--out" || !args[0] || !args[2]) {
	console.error("Usage: node --experimental-strip-types scripts/wait-anatomy.ts <session.jsonl> --out <dir>");
	process.exit(1);
}
// The same file order as the app: the main thread first, then the helper files.
const [main, ...helpers] = mainFirst([readFileSync(args[0], "utf8"), ...readSidechains(args[0])].map((text) => ({ text })));
const { trace } = parseTranscript(main!.text, helpers.map((file) => file.text));
const { strip, analysis, path } = measureSession(trace);
console.log(strip.sentence);
if (!strip.measurable || !analysis) process.exit(0);
for (const block of strip.blocks) console.log(`${block.label.padEnd(20)} ${block.text.padStart(10)}  ${(block.share * 100).toFixed(1).padStart(5)}%`);
for (const note of [...strip.caveats, ...strip.notes]) console.log(`Note: ${note}`);
const out = resolve(args[2]);
mkdirSync(out, { recursive: true });
const plain = (value: unknown) => JSON.stringify(value, (_key, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n";
// Fails if the files already exist, so an earlier result is never overwritten.
writeFileSync(join(out, "wait-trace.json"), JSON.stringify(toWaitTrace(trace).waitTrace, null, 2) + "\n", { flag: "wx" });
writeFileSync(join(out, "time-strip.json"), plain({ strip, window_ns: analysis.window_ns, critical_path: path, totals_ns: analysis.totals_ns }), { flag: "wx" });
console.log(`Wrote wait-trace.json and time-strip.json to ${out}`);
