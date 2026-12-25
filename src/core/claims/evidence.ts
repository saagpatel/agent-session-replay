import { parseJsonl } from "../jsonl.ts";
import { ATTR, type Step, type Trace } from "../types.ts";
import { normalizeTrace } from "../diff/normalize.ts";
import type { DiffStep } from "../diff/types.ts";
import { splitWithSeps } from "../diff/normalize.ts";
import type { StepRef } from "./types.ts";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : {});

/** What the raw transcript says that the trace does not keep: tool output text and the final report. */
export interface RawIndex {
	results: Map<string, { text: string; isError: boolean }>;
	finalReport: string | null;
}

function blockText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map(obj).map((b) => (typeof b["text"] === "string" ? (b["text"] as string) : "")).filter(Boolean).join("\n");
}

/** Index tool output by tool_use id (main and helper transcripts) and find the main thread's last text message. */
export function indexTranscript(main: string, sidechains: readonly string[] = []): RawIndex {
	const results = new Map<string, { text: string; isError: boolean }>();
	let finalReport: string | null = null;
	[main, ...sidechains].forEach((text, which) => {
		for (const rec of parseJsonl(text)) {
			const ev = obj(rec);
			const content = obj(ev["message"])["content"];
			if (!Array.isArray(content)) continue;
			if (ev["type"] === "assistant" && which === 0 && ev["isSidechain"] !== true) {
				const t = blockText(content.filter((b) => obj(b)["type"] === "text")).trim();
				if (t) finalReport = t;
			}
			if (ev["type"] !== "user") continue;
			const extra = obj(ev["toolUseResult"]);
			for (const b of content.map(obj)) {
				if (b["type"] !== "tool_result" || typeof b["tool_use_id"] !== "string") continue;
				const own = blockText(b["content"]);
				const text = own || [extra["stdout"], extra["stderr"]].filter((x) => typeof x === "string" && x).join("\n");
				results.set(b["tool_use_id"], { text: text.slice(-200_000), isError: b["is_error"] === true });
			}
		}
	});
	return { results, finalReport };
}

const WRAPPER = /^(?:[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\S*)\s+|(?:npx|bunx|command|exec|nohup|env|time|sudo)\s+(?:-\S+\s+)*|timeout\s+\S+\s+|(?:pnpm|yarn)\s+(?:exec|dlx)\s+|uv\s+run\s+(?:--(?:group|extra|with|python|project|directory|env-file|only-group)\s+\S+\s+|--\S+\s+)*|poetry\s+run\s+)/;

/**
 * The program a stage starts: first pipeline segment, without env words, wrappers (`npx`, `uv run`,
 * `timeout 60`) or the directory of the program (`.venv/bin/pytest` reads as `pytest`).
 */
export function leading(stage: string): string {
	let s = (stage.trim().split(/(?<!\|)\|(?!\|)/)[0] ?? "").trim();
	for (let m = WRAPPER.exec(s); m; m = WRAPPER.exec(s)) s = s.slice(m[0].length);
	return s.replace(/^\S*\//, "");
}

/** A shell command the agent ran, with its recorded result. */
export interface Run {
	step: Step;
	index: number;
	main: boolean;
	command: string;
	output: string;
	/** "none": no result was recorded. */
	state: "ok" | "error" | "interrupted" | "none";
	background: boolean;
	/** Command stages after dropping `cd`, and whether any `|` or non-`&&` joiner is involved. */
	stages: string[];
	plain: boolean;
}

export interface CodeEdit extends StepRef {
	main: boolean;
}

export interface Evidence {
	runs: Run[];
	edits: CodeEdit[];
	tests: Map<string, DiffStep>;
	trace: Trace;
}

/** Docs, data and scratch files are not code: a later edit to them never makes a claim stale. Settings that change a build are. */
export function isCodePath(path: string): boolean {
	if (/\.(?:md|mdx|markdown|txt|rst|log|jsonl|lock|csv|tsv|html|svg|png)$/i.test(path)) return false;
	if (/\.json$/i.test(path) && !/(?:^|\/)(?:package|[\w.-]*config[\w.-]*|deno|biome|turbo|nx)\.json$/i.test(path)) return false;
	if (/(?:^|\/)(?:private\/)?tmp\//.test(path) || /\/\.claude\/|(?:^|\/)scratch(?:pad)?\//.test(path)) return false;
	return true;
}

const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

function tail(text: string, n = 1200): string {
	return text.length > n ? `…${text.slice(-n)}` : text;
}

export function refOf(step: Step, index: number, command: string, output: string): StepRef {
	return { stepId: step.step_id, index, at: step.started_at, command, outputTail: tail(output) };
}

/** Programs that only look, move files or talk to git. Anything else may have run the tests. */
const HARMLESS = new Set(["", "awk", "basename", "cat", "chmod", "cmp", "cp", "date", "df", "diff", "dirname", "du", "echo", "export", "file", "find", "gh", "git", "grep", "head", "jq", "ln", "ls", "mkdir", "mv", "nl", "open", "printf", "ps", "pwd", "readlink", "rg", "rm", "sed", "shasum", "sleep", "sort", "stat", "tail", "test", "touch", "tr", "true", "uniq", "wc", "which"]);

/** False only when every stage of the command is a harmless program. */
export function mayHaveTested(run: Run): boolean {
	return run.stages.some((s) => !HARMLESS.has(/^[\w./-]*/.exec(leading(s))![0]) || /\$\(|`|\|\s*(?:ba|z)?sh\b|\|\s*(?:xargs|python)/.test(s));
}

const home = (p: string): string => p.replace(/^\/(?:Users|home)\/[^/]+/, "~").replace(/\/$/, "");

/** Whether an edit surely belongs to the folder a command ran in. Paths that hold a shell variable never do. */
export function sameFolder(edit: CodeEdit, run: Run, cwd: string | null | undefined): boolean {
	if (/[$`()]/.test(edit.command)) return false;
	if (!/^[~/]/.test(edit.command)) return true;
	const cd = /^\s*cd\s+(["']?)([^"'&;|\n]+?)\1\s*(?:&&|;|\n|$)/.exec(run.command)?.[2];
	const dir = cd ? (/^[~/]/.test(cd) ? cd : `${cwd ?? ""}/${cd}`) : cwd;
	return !!dir && !/[$`]/.test(dir) && home(edit.command).startsWith(`${home(dir)}/`);
}

export function buildEvidence(trace: Trace, raw: RawIndex): Evidence {
	const runs: Run[] = [];
	const edits: CodeEdit[] = [];
	// The normalizer reads runners at the command position; `.venv/bin/pytest` is the same runner as `pytest`.
	const plain: Trace = { ...trace, steps: trace.steps.map((st) => {
		const a = obj(st.attributes[ATTR.TOOL_ARGS]);
		if (st.attributes[ATTR.TOOL_NAME] !== "Bash" || typeof a["command"] !== "string") return st;
		const command = a["command"].replace(/(^|[\s;&|(])(?:[~.\w-]*\/)+((?:python3?(?:\.\d+)?\s+-m\s+(?:pytest|unittest))|pytest|vitest|jest|mocha)(?=\s|$)/g, "$1$2")
			.replace(/(^|[\s;&|(])(?:[~.\w-]*\/)+(python3?)(?=\s+-m\s)/g, "$1$2")
			.replace(/\bpython(3)\.\d+(?=\s+-m\s)/g, "python$1")
			.replace(/\buv\s+run\s+(?:--(?:group|extra|with|python|project|directory|env-file|only-group)\s+\S+\s+|--\S+\s+)+/g, "uv run ");
		return { ...st, attributes: { ...st.attributes, [ATTR.TOOL_ARGS]: { ...a, command } } };
	}) };
	const diff = normalizeTrace(plain);
	const tests = new Map<string, DiffStep>();
	for (const d of diff) {
		if (d.action === "test") tests.set(d.stepId, d);
		if ((d.action === "edit" || d.action === "write") && d.target && isCodePath(d.target)) {
			const i = trace.steps.findIndex((s) => s.step_id === d.stepId);
			const s = trace.steps[i];
			// A file the same command writes and removes again was never part of the project.
			const cmd = String(obj(s?.attributes[ATTR.TOOL_ARGS])["command"] ?? "");
			if (/(?:^|[\s;&|])rm\s/.test(cmd) && cmd.split(/(?:^|[\s;&|])rm\s/).slice(1).some((x) => x.includes(d.target!.split("/").at(-1)!))) continue;
			if (s && d.status !== "error" && d.status !== "interrupted" && !EDIT_TOOLS.has(String(s.attributes[ATTR.TOOL_NAME])))
				edits.push({ ...refOf(s, i, d.target, ""), main: true });
		}
	}
	trace.steps.forEach((step, index) => {
		if (step.kind !== "tool_call") return;
		const name = String(step.attributes[ATTR.TOOL_NAME] ?? "");
		const args = obj(step.attributes[ATTR.TOOL_ARGS]);
		const result = raw.results.get(step.step_id);
		if (EDIT_TOOLS.has(name)) {
			const path = String(args["file_path"] ?? args["notebook_path"] ?? "");
			if (path && isCodePath(path) && step.status === "ok" && result && !result.isError)
				edits.push({ ...refOf(step, index, path, ""), main: !step.subagent_id });
			return;
		}
		if (name !== "Bash" || typeof args["command"] !== "string") return;
		const command = args["command"];
		const { stages, seps } = splitWithSeps(command);
		const real = stages.filter((s) => !/^\s*cd(?:\s|$)/.test(s));
		const piped = stages.some((s) => /(?:^|[^|])\|(?!\|)/.test(s.replace(/(["'])(?:\\.|(?!\1).)*\1/g, "")));
		runs.push({
			step, index, main: !step.subagent_id, command, output: result?.text ?? "",
			state: !result ? "none" : step.status === "interrupted" ? "interrupted" : step.status === "error" || result.isError ? "error" : "ok",
			background: args["run_in_background"] === true,
			stages: real,
			plain: !piped && (real.length <= 1 || seps.every((s) => s === "&&")),
		});
	});
	edits.sort((a, b) => a.index - b.index);
	return { runs, edits, tests, trace };
}
