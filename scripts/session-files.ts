import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { mainFirst } from "../src/core/parse.ts";

/** A session's files, the main thread first. Claude Code keeps helper transcripts in `<session>/subagents/*.jsonl`; a missing directory is expected. */
export function readSession(path: string): { main: string; helpers: string[] } {
	const dir = join(path.replace(/\.jsonl$/, ""), "subagents");
	const names = existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".jsonl")).sort().map((name) => join(dir, name)) : [];
	const [main, ...helpers] = mainFirst([path, ...names].map((file) => ({ text: readFileSync(file, "utf8") }))).map((file) => file.text);
	return { main: main!, helpers };
}
