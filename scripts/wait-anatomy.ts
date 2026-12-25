import { writeFileSync, mkdirSync, openSync, rmSync } from "node:fs";
import { resolve, join } from "node:path";
import { parseTranscript } from "../src/core/parse.ts";
import { toWaitTrace } from "../src/core/wait-anatomy/export.ts";
import { measureSession } from "../src/core/wait-anatomy/time-strip.ts";
import { readSession } from "./session-files.ts";

const args = process.argv.slice(2);
if (args.length !== 3 || args[1] !== "--out" || !args[0] || !args[2]) {
	console.error("Usage: node --experimental-strip-types scripts/wait-anatomy.ts <session.jsonl> --out <dir>");
	process.exit(1);
}
const { main, helpers } = readSession(args[0]);
const { trace } = parseTranscript(main, helpers);
const { strip, analysis, path } = measureSession(trace);
console.log(strip.sentence);
if (!strip.measurable || !analysis) {
	for (const note of strip.notes) if (!strip.sentence.includes(note)) console.log(`Note: ${note}`);
	process.exit(0);
}
for (const block of strip.blocks) console.log(`${block.label.padEnd(20)} ${block.text.padStart(10)}  ${(block.share * 100).toFixed(1).padStart(5)}%`);
for (const note of [...strip.caveats, ...strip.notes]) console.log(`Note: ${note}`);
const out = resolve(args[2]);
mkdirSync(out, { recursive: true });
const results: Array<[string, string]> = [
	["wait-trace.json", JSON.stringify(toWaitTrace(trace).waitTrace, null, 2) + "\n"],
	["time-strip.json", JSON.stringify({ strip, window_ns: analysis.window_ns, critical_path: path, totals_ns: analysis.totals_ns }, (_key, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n"],
];
// Both names are taken before anything is written. "wx" fails on a file that exists, so an
// earlier result stays as it was, and a failed run leaves neither file of its own.
const taken: Array<{ file: string; handle: number }> = [];
try {
	for (const [name] of results) taken.push({ file: join(out, name), handle: openSync(join(out, name), "wx") });
	results.forEach(([, text], index) => writeFileSync(taken[index]!.handle, text));
} catch (error) {
	for (const { file } of taken) rmSync(file);
	console.error(`Nothing was written to ${out}. ${error instanceof Error ? error.message : String(error)}`);
	process.exit(1);
}
console.log(`Wrote wait-trace.json and time-strip.json to ${out}`);
