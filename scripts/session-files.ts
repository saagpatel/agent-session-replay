import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { mainFirst } from "../src/core/parse.ts";

/** The helper transcripts below a folder. Links are left alone: Node's own recursive reading walks into them, round and round. */
function transcripts(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return transcripts(path);
		return entry.isFile() && /^agent-.+\.jsonl$/.test(entry.name) ? [path] : [];
	});
}

/** A session's files, the main thread first. Claude Code keeps helper transcripts as `agent-*.jsonl` in `<session>/subagents`, those of a
 * workflow in `workflows/<id>` below it, beside a journal that is no transcript. A missing directory is expected; a link or a file in its place is left alone, too. */
export function readSession(path: string): { main: string; helpers: string[] } {
	const dir = join(path.replace(/\.jsonl$/, ""), "subagents"), names = lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() ? transcripts(dir).sort() : [];
	const [main, ...helpers] = mainFirst([path, ...names].map((file) => ({ text: readFileSync(file, "utf8") }))).map((file) => file.text);
	return { main: main!, helpers };
}
